// pages/manager.js — 书签管理页逻辑
// 职责：加载书签树、合并检测结果、筛选/搜索/分页渲染、批量操作、重复检测、进度展示。
// 书签数据始终从 chrome.bookmarks API 实时读取，不自己存副本，避免与原生书签不同步。

import { normalizeUrl } from '../shared/utils.js';

const PAGE_SIZE = 200; // 每页条数：2000+ 书签时避免一次性渲染过多 DOM 卡顿

const LABELS = { ok: '正常', suspicious: '可疑', dead: '失效', unknown: '未知', unchecked: '未检测' };

// 页面状态
const state = {
  tree: null,          // 原始书签树（用于渲染文件夹树）
  allBookmarks: [],    // 拍平的书签 [{id,title,url,parentId,dateAdded}]
  folderMap: new Map(),// folderId -> {title, parentId}
  results: {},         // 检测结果 {id: {status,statusCode,error,finalUrl,checkedAt}}
  running: false,
  stats: { total: 0, checked: 0, ok: 0, suspicious: 0, dead: 0, unknown: 0 },
  filter: 'all',       // all | dead | suspicious | ok | unchecked | duplicate
  folderFilter: null,  // 文件夹 id 或 null（全部）
  focusBookmarkId: null, // 树中点击的单个书签（只显示这一条）
  search: '',
  page: 0,
  selected: new Set(), // 已勾选书签 id
  dupNormSet: new Set(), // 重复组的归一化 URL 集合，用于「重复」筛选
  expanded: null,      // 展开的文件夹 id 集合（可折叠树）
  folderCounts: new Map(), // folderId -> 其下书签总数（预计算，避免每次渲染 O(N*F)）
};

// 树节点图标（内联 SVG，不依赖外部资源）
const ICON_FOLDER = '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M10 4H4a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-8l-2-2z"/></svg>';
const ICON_LINK = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>';
const ICON_BOOKMARK = '<svg viewBox="0 0 24 24" width="14" height="14" fill="currentColor"><path d="M6 2h12a1 1 0 0 1 1 1v19l-7-4-7 4V3a1 1 0 0 1 1-1z"/></svg>';

const els = {};

init();

async function init() {
  cacheEls();
  bindEvents();
  await reload();

  // 监听检测结果变化，实时刷新（SW 每完成一批就写一次 storage）
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.checkState) {
      onCheckStateChanged(changes.checkState.newValue);
    }
  });
}

function cacheEls() {
  ['search', 'btn-check-all', 'btn-check-selected', 'btn-stop', 'btn-move',
   'btn-rename', 'btn-export', 'btn-settings', 'btn-delete', 'progress-wrap', 'progress-fill',
   'progress-text', 'folder-tree', 'bookmark-list', 'pagination', 'select-all',
   'modal', 'modal-box', 'toast',
   'cnt-all', 'cnt-dead', 'cnt-suspicious', 'cnt-ok', 'cnt-unchecked', 'cnt-duplicate',
  ].forEach((id) => { els[id] = document.getElementById(id); });
}

function bindEvents() {
  // 搜索（防抖）
  let t;
  els.search.addEventListener('input', () => {
    clearTimeout(t);
    t = setTimeout(() => {
      state.search = els.search.value.trim();
      state.focusBookmarkId = null;
      state.page = 0;
      render();
    }, 250);
  });

  // 检测按钮
  els['btn-check-all'].addEventListener('click', () => startCheck(null));
  els['btn-check-selected'].addEventListener('click', () => {
    if (!state.selected.size) return toast('请先勾选要检测的书签');
    startCheck([...state.selected]);
  });
  els['btn-stop'].addEventListener('click', async () => {
    await chrome.runtime.sendMessage({ type: 'stopCheck' });
    toast('已停止检测');
  });

  // 批量操作
  els['btn-delete'].addEventListener('click', deleteSelected);
  els['btn-move'].addEventListener('click', moveSelected);
  els['btn-rename'].addEventListener('click', renameSelected);
  els['btn-export'].addEventListener('click', () => {
    exportBackup(state.allBookmarks, 'full');
    toast('已导出全部书签');
  });
  els['btn-settings'].addEventListener('click', settingsDialog);

  // 状态筛选（切换筛选时退出「单书签聚焦」，否则列表会一直被聚焦项锁死）
  document.querySelectorAll('input[name="filter"]').forEach((r) => {
    r.addEventListener('change', () => {
      state.filter = r.value;
      state.focusBookmarkId = null;
      state.page = 0;
      render();
    });
  });

  // 全选（作用于当前筛选结果，跨页）
  els['select-all'].addEventListener('change', () => {
    const list = getFilteredList();
    if (els['select-all'].checked) list.forEach((b) => state.selected.add(b.id));
    else list.forEach((b) => state.selected.delete(b.id));
    renderList();
  });

  // 点对话框遮罩关闭
  els.modal.addEventListener('click', (e) => { if (e.target === els.modal) closeModal(); });
}

// ---------- 数据加载 ----------
async function reload() {
  const tree = await chrome.bookmarks.getTree();
  state.tree = tree;

  const flat = [];
  const folderMap = new Map();
  walkTree(tree, flat, folderMap);
  state.allBookmarks = flat;
  state.folderMap = folderMap;

  state.folderCounts = computeFolderCounts(flat, folderMap);
  if (!state.expanded) state.expanded = defaultExpandedSet();
  // 若聚焦的书签已被删除，清掉聚焦，避免列表永远为空
  if (state.focusBookmarkId && !flat.some((b) => b.id === state.focusBookmarkId)) {
    state.focusBookmarkId = null;
  }

  computeDuplicates();
  await loadCheckState();
  render();
}

// 遍历树：书签进 flat（带 parentId），文件夹进 folderMap
function walkTree(nodes, flat, folderMap) {
  for (const n of nodes) {
    if (n.url) {
      flat.push({ id: n.id, title: n.title, url: n.url, parentId: n.parentId, dateAdded: n.dateAdded });
    } else {
      folderMap.set(n.id, { title: n.title, parentId: n.parentId });
    }
    if (n.children) walkTree(n.children, flat, folderMap);
  }
}

async function loadCheckState() {
  const prog = await chrome.runtime.sendMessage({ type: 'getProgress' });
  state.running = !!prog.running;
  state.stats = prog.stats || { total: 0, checked: 0, ok: 0, suspicious: 0, dead: 0, unknown: 0 };
  const res = await chrome.runtime.sendMessage({ type: 'getResults' });
  state.results = res.results || {};
}

function onCheckStateChanged(v) {
  if (!v) return;
  state.results = v.results || {};
  state.stats = v.stats || {};
  state.running = !!v.running;
  scheduleListRender(); // 只刷计数/进度/列表，不重建整棵左侧树（检测中每 1.5s 写一次 storage，重建树太卡）
}

// 重复检测：归一化后分组，count>=2 即重复组
function computeDuplicates() {
  const map = new Map();
  for (const b of state.allBookmarks) {
    const norm = normalizeUrl(b.url);
    if (!map.has(norm)) map.set(norm, []);
    map.get(norm).push(b);
  }
  state.dupNormSet = new Set();
  for (const [norm, arr] of map) {
    if (arr.length >= 2) state.dupNormSet.add(norm);
  }
}

// ---------- 筛选 ----------
function getFilteredList() {
  // 树中点了某个书签叶子：只显示这一条，忽略文件夹/状态/搜索条件
  if (state.focusBookmarkId) {
    return state.allBookmarks.filter((b) => b.id === state.focusBookmarkId);
  }

  let list = state.allBookmarks;

  if (state.folderFilter) {
    list = list.filter((b) => isUnderFolder(b.parentId, state.folderFilter));
  }

  if (state.filter !== 'all') {
    list = list.filter(matchFilter);
  }

  if (state.search) {
    const q = state.search.toLowerCase();
    list = list.filter((b) => b.title.toLowerCase().includes(q) || b.url.toLowerCase().includes(q));
  }
  return list;
}

function matchFilter(b) {
  const r = state.results[b.id];
  switch (state.filter) {
    case 'dead': return r && r.status === 'dead';
    case 'suspicious': return r && r.status === 'suspicious';
    case 'ok': return r && r.status === 'ok';
    case 'unchecked': return !r;
    case 'duplicate': return state.dupNormSet.has(normalizeUrl(b.url));
    default: return true;
  }
}

function isUnderFolder(parentId, folderId) {
  let p = parentId;
  while (p) {
    if (p === folderId) return true;
    const node = state.folderMap.get(p);
    p = node ? node.parentId : null;
  }
  return false;
}

// ---------- 渲染 ----------
let listRenderScheduled = false;
function scheduleListRender() {
  if (listRenderScheduled) return;
  listRenderScheduled = true;
  requestAnimationFrame(() => {
    listRenderScheduled = false;
    renderCounts();
    renderProgress();
    renderList();
  });
}

function render() {
  renderTree();
  renderCounts();
  renderProgress();
  renderList();
}

// ---------- 左侧树（可折叠：文件夹 = 文件夹图标 + 折叠箭头；书签 = 链接图标叶子节点） ----------
function renderTree() {
  const root = state.tree && state.tree[0];
  const container = els['folder-tree'];
  container.innerHTML = '';

  // 展开全部 / 收起全部
  const actions = document.createElement('div');
  actions.className = 'tree-actions';
  const btnExpand = document.createElement('button');
  btnExpand.className = 'link-btn';
  btnExpand.textContent = '展开全部';
  btnExpand.addEventListener('click', () => { state.expanded = allFolderIds(); renderTree(); });
  const btnCollapse = document.createElement('button');
  btnCollapse.className = 'link-btn';
  btnCollapse.textContent = '收起全部';
  btnCollapse.addEventListener('click', () => { state.expanded = new Set(); renderTree(); });
  actions.append(btnExpand, btnCollapse);
  container.appendChild(actions);

  const all = document.createElement('div');
  all.className = 'tree-row folder-item' + (state.folderFilter === null && !state.focusBookmarkId ? ' active' : '');
  all.innerHTML = `<span class="arrow blank"></span><span class="node-icon root-icon">${ICON_BOOKMARK}</span><span class="name">全部书签</span><span class="cnt">${state.allBookmarks.length}</span>`;
  all.addEventListener('click', () => {
    state.folderFilter = null;
    state.focusBookmarkId = null;
    state.page = 0;
    renderTree();
    renderList();
  });
  container.appendChild(all);

  if (root && root.children) {
    for (const child of root.children) container.appendChild(buildTreeNode(child, 0));
  }
}

// 递归渲染节点，返回 DocumentFragment（节点本身 + 展开时的子树）。
// 文件夹可折叠；书签(URL)为叶子节点，无箭头（用空占位保持缩进对齐）。
function buildTreeNode(node, depth) {
  const frag = document.createDocumentFragment();
  const indent = 8 + depth * 14;

  if (node.url) {
    const row = document.createElement('div');
    row.className = 'tree-row bookmark-item' + (state.focusBookmarkId === node.id ? ' active' : '');
    row.style.paddingLeft = `${indent}px`;
    row.title = node.url;
    row.innerHTML = `<span class="arrow blank"></span><span class="node-icon link-icon">${ICON_LINK}</span><span class="name">${escapeHtml(node.title || node.url)}</span>`;
    row.addEventListener('click', () => {
      // 点击书签叶子：右侧列表只聚焦这一条，并重置状态筛选为「全部」避免被过滤掉
      state.focusBookmarkId = node.id;
      state.folderFilter = null;
      state.filter = 'all';
      const radio = document.querySelector('input[name="filter"][value="all"]');
      if (radio) radio.checked = true;
      state.page = 0;
      renderTree();
      renderList();
    });
    frag.appendChild(row);
    return frag;
  }

  const hasChildren = node.children && node.children.length > 0;
  const expanded = state.expanded.has(node.id);
  const row = document.createElement('div');
  row.className = 'tree-row folder-item' + (state.folderFilter === node.id ? ' active' : '');
  row.style.paddingLeft = `${indent}px`;
  row.innerHTML = `
    <span class="arrow ${hasChildren ? '' : 'blank'}">${expanded ? '▾' : '▸'}</span>
    <span class="node-icon folder-icon">${ICON_FOLDER}</span>
    <span class="name">${escapeHtml(node.title || '未命名')}</span>
    <span class="cnt">${countUnder(node.id)}</span>`;
  row.addEventListener('click', () => {
    state.folderFilter = node.id;
    state.focusBookmarkId = null;
    state.page = 0;
    renderTree();
    renderList();
  });
  if (hasChildren) {
    const arrow = row.querySelector('.arrow');
    arrow.addEventListener('click', (e) => {
      e.stopPropagation(); // 点箭头只折叠/展开，不触发文件夹筛选
      if (state.expanded.has(node.id)) state.expanded.delete(node.id);
      else state.expanded.add(node.id);
      renderTree();
    });
  }
  frag.appendChild(row);

  if (expanded && hasChildren) {
    for (const c of node.children) frag.appendChild(buildTreeNode(c, depth + 1));
  }
  return frag;
}

// 默认只展开顶层文件夹（书签栏/其他书签），深层折叠：
// 2776 个书签若一进来全铺开，树会非常长且 DOM 重
function defaultExpandedSet() {
  const s = new Set();
  const root = state.tree && state.tree[0];
  if (root && root.children) {
    for (const c of root.children) if (!c.url) s.add(c.id);
  }
  return s;
}

function allFolderIds() {
  const s = new Set();
  const walk = (nodes) => {
    for (const n of nodes) {
      if (!n.url) {
        s.add(n.id);
        if (n.children) walk(n.children);
      }
    }
  };
  if (state.tree) walk(state.tree);
  return s;
}

// 预计算每个文件夹下的书签总数（沿 parentId 向上累加），避免渲染时 O(文件夹数×书签数)
function computeFolderCounts(flat, folderMap) {
  const counts = new Map();
  for (const b of flat) {
    let p = b.parentId;
    while (p) {
      counts.set(p, (counts.get(p) || 0) + 1);
      const node = folderMap.get(p);
      p = node ? node.parentId : null;
    }
  }
  return counts;
}

function countUnder(folderId) {
  return state.folderCounts.get(folderId) || 0;
}

function renderCounts() {
  let dead = 0, suspicious = 0, ok = 0, unchecked = 0;
  for (const b of state.allBookmarks) {
    const r = state.results[b.id];
    if (!r) unchecked++;
    else if (r.status === 'dead') dead++;
    else if (r.status === 'suspicious') suspicious++;
    else if (r.status === 'ok') ok++;
  }
  els['cnt-all'].textContent = state.allBookmarks.length;
  els['cnt-dead'].textContent = dead;
  els['cnt-suspicious'].textContent = suspicious;
  els['cnt-ok'].textContent = ok;
  els['cnt-unchecked'].textContent = unchecked;
  els['cnt-duplicate'].textContent = state.dupNormSet.size;
}

function renderProgress() {
  const running = state.running;
  els['progress-wrap'].hidden = !running;
  els['btn-stop'].hidden = !running;
  els['btn-check-all'].hidden = running;
  els['btn-check-selected'].hidden = running;
  if (!running) return;

  const { total, checked, dead, suspicious } = state.stats;
  const pct = total ? Math.round((checked / total) * 100) : 0;
  els['progress-fill'].style.width = pct + '%';
  els['progress-text'].textContent = `检测中 ${checked}/${total} · 失效 ${dead} · 可疑 ${suspicious}`;
}

function renderList() {
  const list = getFilteredList();
  const total = list.length;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  if (state.page >= pages) state.page = pages - 1;
  const start = state.page * PAGE_SIZE;
  const pageItems = list.slice(start, start + PAGE_SIZE);

  const container = els['bookmark-list'];
  container.innerHTML = '';
  if (pageItems.length === 0) {
    container.innerHTML = '<div class="empty">没有匹配的书签</div>';
  } else {
    const frag = document.createDocumentFragment();
    for (const b of pageItems) frag.appendChild(renderRow(b));
    container.appendChild(frag);
  }

  renderPagination(pages, total);
  updateSelectAll();
}

function renderRow(b) {
  const r = state.results[b.id];
  const row = document.createElement('div');
  row.className = 'row' + (state.selected.has(b.id) ? ' selected' : '');

  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.checked = state.selected.has(b.id);
  cb.addEventListener('change', () => {
    if (cb.checked) state.selected.add(b.id); else state.selected.delete(b.id);
    row.classList.toggle('selected', cb.checked);
    updateSelectAll();
  });

  const domain = domainOf(b.url);
  const status = r ? r.status : 'unchecked';
  const tooltip = buildTooltip(b, r);

  const titleWrap = document.createElement('div');
  titleWrap.className = 'title-wrap';
  const avatar = document.createElement('span');
  avatar.className = 'avatar';
  avatar.style.background = hashColor(domain);
  avatar.textContent = avatarLetter(domain);
  const titleDiv = document.createElement('div');
  titleDiv.style.minWidth = '0';
  const titleA = document.createElement('a');
  titleA.href = b.url;
  titleA.target = '_blank';
  titleA.rel = 'noopener noreferrer';
  titleA.textContent = b.title || b.url;
  titleA.className = 'title';
  const urlDiv = document.createElement('div');
  urlDiv.className = 'url';
  urlDiv.textContent = b.url;
  titleDiv.appendChild(titleA);
  titleDiv.appendChild(urlDiv);
  titleWrap.appendChild(avatar);
  titleWrap.appendChild(titleDiv);

  const badge = document.createElement('span');
  badge.className = 'badge badge-' + status;
  badge.textContent = LABELS[status];
  badge.title = tooltip;
  const when = document.createElement('span');
  when.className = 'when';
  when.textContent = r && r.checkedAt ? relTime(r.checkedAt) : '';
  const statusCell = document.createElement('div');
  statusCell.className = 'status-cell';
  statusCell.title = tooltip;
  statusCell.appendChild(badge);
  // 失效/可疑时在徽章旁直接显示具体原因（状态码或错误文本），不用悬停才看得到
  const detail = detailText(b, r);
  if (detail) {
    const detailEl = document.createElement('span');
    detailEl.className = 'detail detail-' + status;
    detailEl.textContent = detail;
    statusCell.appendChild(detailEl);
  }
  statusCell.appendChild(when);

  const folderCell = document.createElement('div');
  folderCell.className = 'folder';
  folderCell.textContent = folderName(b.parentId);

  row.append(cb, titleWrap, statusCell, folderCell);
  return row;
}

// 状态徽章旁的具体原因文本：失效显示状态码(404/500…)或错误(超时/域名不存在…)，可疑显示 403/429 或跳转提示。
function detailText(b, r) {
  if (!r) return '';
  if (r.status === 'dead') {
    if (r.statusCode != null) return String(r.statusCode);
    if (r.error) return r.error;
    return '';
  }
  if (r.status === 'suspicious') {
    if (r.statusCode != null && r.statusCode >= 400) return String(r.statusCode);
    if (r.finalUrl && domainOf(r.finalUrl) !== domainOf(b.url)) return '跳转其他域名';
    if (r.error) return r.error;
    return '';
  }
  return '';
}

function buildTooltip(b, r) {
  if (!r) return '未检测';
  const parts = [];
  if (r.statusCode != null) parts.push(`状态码: ${r.statusCode}`);
  if (r.error) parts.push(`原因: ${r.error}${r.netError ? ` (${r.netError})` : ''}`);
  if (r.finalUrl && r.finalUrl !== b.url) parts.push(`最终跳转: ${r.finalUrl}`);
  parts.push(`检测时间: ${new Date(r.checkedAt).toLocaleString()}`);
  return parts.join('\n');
}

function renderPagination(pages, total) {
  const el = els.pagination;
  if (total === 0) { el.innerHTML = ''; return; }
  el.innerHTML = `
    <button class="btn" id="pg-prev" ${state.page === 0 ? 'disabled' : ''}>上一页</button>
    <span class="page-info">第 ${state.page + 1}/${pages} 页 · 共 ${total} 条</span>
    <button class="btn" id="pg-next" ${state.page >= pages - 1 ? 'disabled' : ''}>下一页</button>
  `;
  el.querySelector('#pg-prev').addEventListener('click', () => { if (state.page > 0) { state.page--; renderList(); } });
  el.querySelector('#pg-next').addEventListener('click', () => { if (state.page < pages - 1) { state.page++; renderList(); } });
}

function updateSelectAll() {
  const list = getFilteredList();
  const allSelected = list.length > 0 && list.every((b) => state.selected.has(b.id));
  const someSelected = list.some((b) => state.selected.has(b.id));
  els['select-all'].checked = allSelected;
  els['select-all'].indeterminate = !allSelected && someSelected;
}

// ---------- 检测 ----------
async function startCheck(ids) {
  const resp = await chrome.runtime.sendMessage({ type: 'startCheck', ids });
  if (resp && resp.error) return toast('检测失败: ' + resp.error);
  toast(`开始检测 ${resp.total} 个书签`);
  state.running = true;
  state.stats.total = resp.total || state.stats.total; // 立即回显总数，避免进度条短暂显示 0/0
  renderProgress();
}

// ---------- 批量操作 ----------
async function deleteSelected() {
  const ids = [...state.selected];
  if (!ids.length) return toast('请先勾选要删除的书签');
  const items = state.allBookmarks.filter((b) => ids.includes(b.id));

  const ok = await confirmDialog(`确定删除选中的 <b>${ids.length}</b> 个书签？此操作不可撤销。<br><span style="color:#6b7280;font-size:13px">删除前会自动导出备份文件到下载目录。</span>`);
  if (!ok) return;

  // 先备份再删：Chrome 书签无回收站，删了不可逆
  exportBackup(items, 'delete-backup');

  let done = 0;
  for (const id of ids) {
    try { await chrome.bookmarks.remove(id); done++; } catch (e) { console.error('删除失败', id, e); }
  }
  state.selected.clear();
  toast(`已删除 ${done} 个书签`);
  await reload();
}

async function moveSelected() {
  const ids = [...state.selected];
  if (!ids.length) return toast('请先勾选要移动的书签');
  const targetId = await pickFolderDialog();
  if (!targetId) return;

  let done = 0;
  for (const id of ids) {
    try { await chrome.bookmarks.move(id, { parentId: targetId }); done++; } catch (e) { console.error('移动失败', id, e); }
  }
  state.selected.clear();
  toast(`已移动 ${done} 个书签`);
  await reload();
}

async function renameSelected() {
  const ids = [...state.selected];
  if (!ids.length) return toast('请先勾选要重命名的书签');
  const cfg = await renameDialog();
  if (!cfg) return;

  let done = 0;
  for (const id of ids) {
    const b = state.allBookmarks.find((x) => x.id === id);
    if (!b) continue;
    let title = b.title;
    if (cfg.mode === 'prefix') title = cfg.a + title;
    else if (cfg.mode === 'suffix') title = title + cfg.a;
    else if (cfg.mode === 'replace') title = title.split(cfg.a).join(cfg.b);
    try { await chrome.bookmarks.update(id, { title }); done++; } catch (e) { console.error('重命名失败', id, e); }
  }
  state.selected.clear();
  toast(`已重命名 ${done} 个书签`);
  await reload();
}

// ---------- 备份导出（Chrome 兼容 HTML） ----------
function exportBackup(items, prefix) {
  if (!items.length) return;
  const html = toNetscapeHtml(items);
  const blob = new Blob([html], { type: 'text/html' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `bookmark-backup-${prefix}-${ts()}.html`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function toNetscapeHtml(items) {
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const lines = [
    '<!DOCTYPE NETSCAPE-Bookmark-file-1>',
    '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
    '<TITLE>Bookmarks</TITLE>',
    '<H1>Bookmarks</H1>',
    '<DL><p>',
  ];
  for (const b of items) {
    const add = Math.floor((b.dateAdded || Date.now()) / 1000);
    lines.push(`    <DT><A HREF="${esc(b.url)}" ADD_DATE="${add}">${esc(b.title || b.url)}</A>`);
  }
  lines.push('</DL><p>');
  return lines.join('\n');
}

// ---------- 对话框 ----------
function openModal(html, onAction) {
  els['modal-box'].innerHTML = html;
  els.modal.hidden = false;
  els['modal-box'].onclick = (e) => {
    const btn = e.target.closest('[data-action]');
    if (btn) onAction(btn.dataset.action);
  };
}
function closeModal() { els.modal.hidden = true; els['modal-box'].innerHTML = ''; }

function confirmDialog(html) {
  return new Promise((resolve) => {
    openModal(`
      <h3>删除确认</h3>
      <p>${html}</p>
      <div class="actions">
        <button class="btn" data-action="cancel">取消</button>
        <button class="btn danger" data-action="ok">删除</button>
      </div>
    `, (action) => { closeModal(); resolve(action === 'ok'); });
  });
}

function pickFolderDialog() {
  return new Promise((resolve) => {
    const options = buildFolderOptions();
    openModal(`
      <h3>移动到文件夹</h3>
      <div class="field"><select id="dlg-target">${options}</select></div>
      <div class="actions">
        <button class="btn" data-action="cancel">取消</button>
        <button class="btn primary" data-action="ok">移动</button>
      </div>
    `, (action) => {
      if (action === 'ok') {
        const v = document.getElementById('dlg-target').value;
        closeModal();
        resolve(v || null);
      } else { closeModal(); resolve(null); }
    });
  });
}

function buildFolderOptions() {
  const out = [];
  const root = state.tree && state.tree[0];
  if (root && root.children) {
    for (const c of root.children) collectFolderOptions(c, 0, out);
  }
  return out.join('');
}

function collectFolderOptions(node, depth, out) {
  const pad = '　'.repeat(depth);
  out.push(`<option value="${escapeHtml(node.id)}">${pad}${escapeHtml(node.title || '未命名')}</option>`);
  if (node.children) for (const c of node.children) collectFolderOptions(c, depth + 1, out);
}

function renameDialog() {
  return new Promise((resolve) => {
    openModal(`
      <h3>批量重命名</h3>
      <div class="radio-row">
        <label><input type="radio" name="rmode" value="prefix" checked> 加前缀</label>
        <label><input type="radio" name="rmode" value="suffix"> 加后缀</label>
        <label><input type="radio" name="rmode" value="replace"> 查找替换</label>
      </div>
      <div class="field"><label>前缀 / 后缀文本</label><input type="text" id="rmode-a"></div>
      <div class="field" id="rmode-replace-wrap" hidden>
        <label>查找</label><input type="text" id="rmode-find">
        <label>替换为</label><input type="text" id="rmode-repl">
      </div>
      <div class="actions">
        <button class="btn" data-action="cancel">取消</button>
        <button class="btn primary" data-action="ok">确定</button>
      </div>
    `, (action) => {
      if (action === 'ok') {
        const mode = document.querySelector('input[name="rmode"]:checked').value;
        let a = document.getElementById('rmode-a').value;
        let b = document.getElementById('rmode-repl').value;
        if (mode === 'replace') {
          a = document.getElementById('rmode-find').value;
          if (!a) { toast('请填写要查找的文本'); return; }
        } else if (!a) {
          toast('请填写文本'); return;
        }
        closeModal();
        resolve({ mode, a, b });
      } else { closeModal(); resolve(null); }
    });

    // 切换模式时显示/隐藏「查找替换」输入
    document.querySelectorAll('input[name="rmode"]').forEach((r) => {
      r.addEventListener('change', () => {
        document.getElementById('rmode-replace-wrap').hidden = r.value !== 'replace';
      });
    });
  });
}

// ---------- 设置 ----------
// 存 chrome.storage.local 的 `settings`，检测引擎每次取任务时读取（改完对正在跑的检测也立即生效）。
async function settingsDialog() {
  const obj = await chrome.storage.local.get('settings');
  const s = obj.settings || {};
  const curTimeout = Math.round((Number(s.timeoutMs) || 5000) / 1000);
  const curConc = (s.concurrency !== undefined && s.concurrency !== null) ? s.concurrency : 10;
  const curRetry = (s.retryCount !== undefined && s.retryCount !== null) ? s.retryCount : 1;

  openModal(`
    <h3>设置</h3>
    <div class="field">
      <label>单个书签的请求超时（秒，1 ~ 60）</label>
      <input type="text" id="set-timeout" value="${curTimeout}">
    </div>
    <div class="field">
      <label>并发数（整数，1 ~ 30）</label>
      <input type="text" id="set-concurrency" value="${curConc}">
    </div>
    <div class="field">
      <label>失效后重试次数（整数，0 ~ 5）</label>
      <input type="text" id="set-retry" value="${curRetry}">
    </div>
    <div class="actions">
      <button class="btn" data-action="cancel">取消</button>
      <button class="btn primary" data-action="ok">保存</button>
    </div>
  `, (action) => {
    if (action !== 'ok') { closeModal(); return; }
    const secRaw = document.getElementById('set-timeout').value.trim();
    const concRaw = document.getElementById('set-concurrency').value.trim();
    const retryRaw = document.getElementById('set-retry').value.trim();
    const sec = Number(secRaw);
    const conc = Number(concRaw);
    const retry = Number(retryRaw);
    if (secRaw === '' || !Number.isFinite(sec) || sec < 1 || sec > 60) { toast('超时需为 1~60 秒'); return; }
    if (concRaw === '' || !Number.isInteger(conc) || conc < 1 || conc > 30) { toast('并发数需为 1~30 的整数'); return; }
    if (retryRaw === '' || !Number.isInteger(retry) || retry < 0 || retry > 5) { toast('重试次数需为 0~5 的整数'); return; }
    chrome.storage.local.set({ settings: {
      timeoutMs: Math.round(sec * 1000),
      concurrency: conc,
      retryCount: retry,
    } });
    closeModal();
    toast(`已保存：超时 ${sec}s · 并发 ${conc} · 重试 ${retry} 次`);
  });
}

// ---------- 小工具 ----------
function toast(msg) {
  els.toast.textContent = msg;
  els.toast.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { els.toast.hidden = true; }, 2200);
}

function folderName(id) {
  const n = state.folderMap.get(id);
  return n ? n.title : '';
}

function domainOf(url) {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}
function avatarLetter(domain) {
  return domain ? domain[0].toUpperCase() : '?';
}
function hashColor(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return `hsl(${Math.abs(h) % 360}, 55%, 42%)`;
}
function relTime(ts) {
  if (!ts) return '';
  const m = Math.floor((Date.now() - ts) / 60000);
  if (m < 1) return '刚刚';
  if (m < 60) return m + ' 分钟前';
  const h = Math.floor(m / 60);
  if (h < 24) return h + ' 小时前';
  const d = Math.floor(h / 24);
  if (d < 30) return d + ' 天前';
  const dt = new Date(ts);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}
function ts() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}
function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
