// background/service-worker.js
// 检测引擎：并发限流 + 超时 + 失效重试 + 进度持久化 + alarm 兜底续跑。
// 为何放 Service Worker：MV3 后台只有 SW，能调 bookmarks 权限且 fetch 受 host_permissions 保护绕过 CORS。

import { classify, isCheckable, STATUS, describeNetError } from '../shared/utils.js';

const DEFAULT_CONCURRENCY = 10;  // 并发默认值：浏览器对同一主机的 HTTP/1.1 连接上限为 6，天然限制单站点压力
const DEFAULT_TIMEOUT_MS = 5000; // 单请求超时默认值（用户可设 1~60 秒）
const DEFAULT_RETRY_COUNT = 1;   // 失效后重试默认 1 次（用户可设 0~5 次）
const RETRY_DELAY_MS = 4000;   // 重试延迟：避开瞬时网络抖动导致的误判
const SAVE_INTERVAL_MS = 1500; // 结果落盘节流间隔：state 全量序列化较贵，没必要每个结果都写
const ALARM_NAME = 'check-tick';
const STORAGE_KEY = 'checkState';
// net 错误缓存有效期：fetch 抛错后按 URL 回查 webRequest 记录的细节错误
const NET_ERROR_TTL_MS = 10000;

let runningNow = false;   // 防重入：同一时刻只允许一个检测循环（防 alarm 与手动触发重叠）
let stopRequested = false; // 停止信号：runLoop 持有内存状态，需用它同步通知停止

// ---------- 网络错误捕获（webRequest） ----------
// fetch 失败时 JS 只能拿到 "Failed to fetch"，分不清 DNS 失败/连接被拒/证书错误。
// 用 webRequest.onErrorOccurred 按 URL 记录具体 net 错误（如 net::ERR_NAME_NOT_RESOLVED），
// checkOne 捕获到 fetch 异常时回查并翻译成中文原因。
// 只记录 tabId === -1 的请求：扩展 Service Worker 发起的探测请求没有所属标签页，
// 借此忽略用户正常浏览产生的网络错误，避免串号。
const netErrors = new Map(); // url -> { error, ts }
chrome.webRequest.onErrorOccurred.addListener((d) => {
  if (d.tabId !== -1) return;
  if (d.error === 'net::ERR_ABORTED') return; // 我们主动 abort（超时）也会触发，别污染错误原因
  const now = Date.now();
  netErrors.set(d.url, { error: d.error, ts: now });
  // 防无限增长：条目过多时清掉过期记录
  if (netErrors.size > 200) {
    for (const [k, v] of netErrors) if (now - v.ts > NET_ERROR_TTL_MS) netErrors.delete(k);
  }
}, { urls: ['http://*/*', 'https://*/*'] });

function takeNetError(url) {
  const rec = netErrors.get(url);
  if (!rec) return null;
  netErrors.delete(url); // 一次错误只消费一次，避免影响后续同名 URL 的判定
  return Date.now() - rec.ts <= NET_ERROR_TTL_MS ? rec.error : null;
}

// ---------- 用户设置 ----------
// 设置存 storage.local 的 `settings`：{ timeoutMs: 5000 }（默认 5 秒）。
// 内存缓存一份 + storage.onChanged 刷新：检测中途在页面改设置也能立刻生效。
let cachedSettings = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings) cachedSettings = changes.settings.newValue || null;
});

async function getSettings() {
  if (!cachedSettings) {
    const obj = await chrome.storage.local.get('settings');
    cachedSettings = obj.settings || {};
  }
  const s = cachedSettings;
  // 兜底与夹紧：非法值回落到默认值
  const t = Number(s.timeoutMs);
  const timeoutMs = (Number.isFinite(t) && t > 0) ? Math.min(Math.max(t, 1000), 60000) : DEFAULT_TIMEOUT_MS;
  const concurrency = clampInt(s.concurrency, 1, 30, DEFAULT_CONCURRENCY);
  const retryCount = clampInt(s.retryCount, 0, 5, DEFAULT_RETRY_COUNT);
  return { timeoutMs, concurrency, retryCount };
}

function clampInt(v, min, max, dflt) {
  const n = Number(v);
  if (v === undefined || v === null || v === '' || !Number.isFinite(n)) return dflt;
  return Math.min(Math.max(Math.round(n), min), max);
}

// 点插件图标 → 打开独立管理页。
// 为何不用 default_popup：popup 一旦声明，onClicked 就不触发；这里需要「点图标开标签页」。
chrome.action.onClicked.addListener(() => {
  chrome.tabs.create({ url: chrome.runtime.getURL('pages/manager.html') });
});

// alarm 兜底：SW 被系统在空闲 30s 后终止时，靠 alarm 拉起续跑。
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === ALARM_NAME) run();
});

// 页面消息入口。返回 true 保持通道，等待异步 sendResponse。
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  handleMessage(msg).then(sendResponse).catch((e) => sendResponse({ error: String(e) }));
  return true;
});

async function handleMessage(msg) {
  switch (msg && msg.type) {
    case 'startCheck': return startCheck(msg.ids || null);
    case 'stopCheck': return stopCheck();
    case 'getProgress': return getProgress();
    case 'getResults': return getResults();
    case 'clearResults': return clearResults();
    default: return { error: '未知消息类型: ' + (msg && msg.type) };
  }
}

// ---------- 任务入口 ----------
async function startCheck(ids) {
  const tree = await chrome.bookmarks.getTree();
  const all = flatten(tree);
  // ids 为空或空数组 = 全量；否则只测指定书签（「检测选中」）
  const targets = (ids && ids.length) ? all.filter((b) => ids.includes(b.id)) : all;

  const prev = await loadState();
  // 为何继承旧结果：增量检测（选中重测）时保留其余书签已测结果，避免被清空
  const results = (prev && prev.results) || {};

  const state = {
    running: true,
    startedAt: Date.now(),
    finishedAt: null,
    queue: [],
    results,
    stats: { total: targets.length, checked: 0, ok: 0, suspicious: 0, dead: 0, unknown: 0 },
  };

  for (const b of targets) {
    if (isCheckable(b.url)) {
      state.queue.push({ id: b.id, url: b.url, attempt: 0, nextTryAt: 0 });
    } else {
      // 特殊协议(chrome:// 等)无法检测，直接标记 unknown，不进队列
      state.results[b.id] = { status: STATUS.UNKNOWN, statusCode: null, error: '特殊协议，跳过检测', checkedAt: Date.now() };
      state.stats.checked += 1;
      state.stats.unknown += 1;
    }
  }
  await saveState(state);
  await chrome.alarms.create(ALARM_NAME, { periodInMinutes: 1 });
  run(); // 后台执行，不阻塞消息响应
  return { started: true, total: targets.length };
}

async function stopCheck() {
  stopRequested = true; // 通知正在跑的循环停止
  const state = await loadState();
  if (state) {
    state.running = false;
    await saveState(state);
  }
  await chrome.alarms.clear(ALARM_NAME);
  return { stopped: true };
}

async function getProgress() {
  const state = await loadState();
  if (!state) return { running: false, stats: { total: 0, checked: 0, ok: 0, suspicious: 0, dead: 0, unknown: 0 } };
  return { running: state.running, startedAt: state.startedAt, finishedAt: state.finishedAt, stats: state.stats };
}

async function getResults() {
  const state = await loadState();
  return { results: (state && state.results) || {}, stats: (state && state.stats) || {} };
}

async function clearResults() {
  await chrome.storage.local.remove(STORAGE_KEY);
  await chrome.alarms.clear(ALARM_NAME);
  return { cleared: true };
}

// ---------- 检测循环 ----------
async function run() {
  if (runningNow) return; // 已有循环在跑，直接返回（防重入）
  runningNow = true;
  stopRequested = false;
  try {
    await runLoop();
  } catch (e) {
    console.error('[bookmark-doctor] 检测循环异常:', e);
  } finally {
    runningNow = false;
  }
}

async function runLoop() {
  // 为何整个循环只 load 一次、在内存维护 state：
  // 1) 避免每个结果都 load/save 造成大量 storage 写；
  // 2) 若逐批 save 而每轮又 load，中间未落盘的结果会被旧快照覆盖丢失。
  const state = await loadState();
  if (!state || !state.running) return;

  // 工作池：每个在途项一个 promise，谁先结束谁立刻补位。
  // 旧实现用 Promise.all(一批 5 个)：一个卡超时的会让其余槽位干等，
  // 队列里死链多时整体吞吐被拖到极低。工作池下单条慢请求只占它自己一个槽。
  const inFlight = new Map(); // `${id}:${attempt}` -> promise
  let lastSave = Date.now();
  const keyOf = (it) => `${it.id}:${it.attempt}`;

  const startOne = (item) => {
    const key = keyOf(item);
    const p = (async () => {
      // 每次现取设置：用户中途改超时/重试次数立即生效
      const { timeoutMs, retryCount } = await getSettings();
      const out = await checkOne(item.url, timeoutMs);
      inFlight.delete(key);
      handleOutcome(state, item, out, retryCount);
      if (Date.now() - lastSave >= SAVE_INTERVAL_MS) {
        lastSave = Date.now();
        await saveState(state);
      }
    })();
    inFlight.set(key, p);
  };

  while (true) {
    if (stopRequested) {
      state.running = false;
      state.finishedAt = Date.now();
      await saveState(state);
      await chrome.alarms.clear(ALARM_NAME);
      return;
    }

    // 并发数每次现取，用户中途调整立即生效
    const { concurrency } = await getSettings();

    // 填满并发槽：挑「到时间且不在检测中」的项。为何不先出队：
    // 若 SW 在 fetch 期间被终止，这些项仍留在队列里，重启后能重新检测，不会丢。
    while (inFlight.size < concurrency) {
      const now = Date.now();
      const item = state.queue.find((it) => it.nextTryAt <= now && !inFlight.has(keyOf(it)));
      if (!item) break;
      startOne(item);
    }

    if (inFlight.size === 0) {
      if (state.queue.length === 0) {
        // 全部完成
        state.running = false;
        state.finishedAt = Date.now();
        await saveState(state);
        await chrome.alarms.clear(ALARM_NAME);
        return;
      }
      // 队列只剩等待重试的项：小睡后再找
      await sleep(300);
      continue;
    }

    // 等任意一个在途任务结束（而不是等最慢的那一批）
    await Promise.race([...inFlight.values()]);
  }
}

// 处理单个检测结果：出队 + 写结果 / 安排重试
function handleOutcome(state, item, out, retryCount) {
  const status = classify({ error: out.error, status: out.status, finalUrl: out.finalUrl, originalUrl: item.url });

  // 按 id+attempt 精确出队，避免误删同 id 的重试项
  const idx = state.queue.findIndex((x) => x.id === item.id && x.attempt === item.attempt);
  if (idx >= 0) state.queue.splice(idx, 1);

  if (status === STATUS.DEAD && item.attempt < retryCount) {
    // 判失效且还有重试额度 → 安排下一次延迟重试，最终确认后再落定
    state.queue.push({ id: item.id, url: item.url, attempt: item.attempt + 1, nextTryAt: Date.now() + RETRY_DELAY_MS });
  } else {
    state.results[item.id] = {
      status,
      statusCode: out.status,
      error: out.error,
      netError: out.netError || null, // 原始 net 错误码（如 net::ERR_NAME_NOT_RESOLVED），供 tooltip 展示
      finalUrl: out.finalUrl,
      checkedAt: Date.now(),
    };
    state.stats.checked += 1;
    state.stats[status] += 1;
  }
}

// 探测单个 URL，只关心「能否访问」，不读取正文。
async function checkOne(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, {
      method: 'GET',        // GET 更通用；HEAD 部分站点支持差，易误判
      redirect: 'follow',   // 跟随重定向，用 resp.url 判断是否换了域名
      credentials: 'omit',  // 不带 cookie：判定「匿名可达性」，也避免携带用户登录态隐私
      signal: controller.signal,
      // 不设任何自定义 header，避免触发 CORS preflight
    });
    // fetch 在收到响应头时就 resolve，此时 body 仍在后台下载。
    // 立刻取消 body：我们只关心状态码/落地 URL，不下载整页（省带宽，也避免拖慢其他请求）。
    try { if (resp.body) resp.body.cancel().catch(() => {}); } catch { /* 忽略 */ }
    return { status: resp.status, finalUrl: resp.url || url, error: null, netError: null };
  } catch (err) {
    if (err && err.name === 'AbortError') {
      return { status: null, finalUrl: url, error: '超时', netError: null };
    }
    // 回查 webRequest 记下的具体网络错误；事件通常先于 fetch reject 到达，
    // 但留一次短暂等待兜底事件晚到的情况。
    let netErr = takeNetError(url);
    if (!netErr) {
      await sleep(100);
      netErr = takeNetError(url);
    }
    const error = netErr ? describeNetError(netErr) : '无法连接';
    return { status: null, finalUrl: url, error, netError: netErr || null };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- 工具 ----------
// 拍平书签树，只取带 url 的节点（文件夹无 url）
function flatten(nodes, acc = []) {
  for (const n of nodes) {
    if (n.url) acc.push(n);
    if (n.children) flatten(n.children, acc);
  }
  return acc;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function loadState() {
  const obj = await chrome.storage.local.get(STORAGE_KEY);
  return obj[STORAGE_KEY] || null;
}

async function saveState(state) {
  await chrome.storage.local.set({ [STORAGE_KEY]: state });
}
