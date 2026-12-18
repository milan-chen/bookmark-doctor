// shared/utils.js
// 供 service worker（检测引擎）与 manager 页面（重复检测）复用的纯函数。
// 为何独立成文件：分类规则与 URL 归一化规则两处都要用，集中一处避免不一致。

// 检测结果状态。'unchecked'（未检测）不是检测结果，是页面层「无结果」的派生状态，故不在此定义。
export const STATUS = {
  OK: 'ok',
  SUSPICIOUS: 'suspicious',
  DEAD: 'dead',
  UNKNOWN: 'unknown',
};

export function getScheme(url) {
  try {
    return new URL(url).protocol;
  } catch {
    return '';
  }
}

// 是否可通过 fetch 检测（仅 http/https）
export function isCheckable(url) {
  const s = getScheme(url);
  return s === 'http:' || s === 'https:';
}

// 域名是否发生变化（忽略 www 前缀差异）。用于「域名易主/重定向」判定。
function hostChanged(originalUrl, finalUrl) {
  try {
    const strip = (h) => h.replace(/^www\./, '');
    return strip(new URL(originalUrl).hostname.toLowerCase()) !== strip(new URL(finalUrl).hostname.toLowerCase());
  } catch {
    return false;
  }
}

// 判定单次检测结果的分类。
// opts: { error, status, finalUrl, originalUrl }
// 返回 STATUS 之一。
// 为何分「可疑」而非一刀切：403/429/跳转/需登录这些情况网站其实还活着，
// 直接标「失效」会让用户误删，必须单独归类供人工判断。
export function classify({ error, status, finalUrl, originalUrl }) {
  if (error) return STATUS.DEAD; // 网络错误/超时/SSL 等，一律视为打不开

  if (status >= 200 && status < 400) {
    // 2xx/3xx：本身可达。但若最终落点换了域名，可能是域名易主或恶意跳转 → 可疑
    if (finalUrl && originalUrl && hostChanged(originalUrl, finalUrl)) {
      return STATUS.SUSPICIOUS;
    }
    return STATUS.OK;
  }
  if (status === 401) return STATUS.OK; // 需登录：网站活着，不算失效
  if (status === 403 || status === 429) return STATUS.SUSPICIOUS; // 反爬/限流：活着但异常
  if (status === 404 || status === 410) return STATUS.DEAD; // 内容已删除
  if (status >= 500) return STATUS.DEAD; // 服务器错误
  if (status >= 400) return STATUS.SUSPICIOUS; // 其余 4xx：活着但本次请求被拒
  return STATUS.UNKNOWN; // 兜底，理论不可达
}

// 把 Chrome 的 net 错误码（webRequest onErrorOccurred 的 error 字段，如 "net::ERR_NAME_NOT_RESOLVED"）
// 翻译成用户能看懂的中文原因。为何需要：fetch 失败时 JS 只能拿到一句 "Failed to fetch"，
// 具体是 DNS 失败还是证书错误必须靠 webRequest 事件补充。
export function describeNetError(netError) {
  if (!netError) return '';
  const code = String(netError).replace(/^net::/, '');
  const map = {
    ERR_NAME_NOT_RESOLVED: '域名不存在',
    ERR_NAME_RESOLUTION_FAILED: '域名解析失败',
    ERR_CONNECTION_REFUSED: '连接被拒绝',
    ERR_CONNECTION_TIMED_OUT: '连接超时',
    ERR_CONNECTION_RESET: '连接被重置',
    ERR_CONNECTION_CLOSED: '连接被关闭',
    ERR_CONNECTION_FAILED: '连接失败',
    ERR_EMPTY_RESPONSE: '服务器无响应',
    ERR_TOO_MANY_REDIRECTS: '重定向次数过多',
    ERR_ADDRESS_UNREACHABLE: '地址不可达',
    ERR_INTERNET_DISCONNECTED: '网络未连接',
    ERR_NETWORK_CHANGED: '网络中断',
    ERR_BLOCKED_BY_CLIENT: '被扩展拦截',
    ERR_BLOCKED_BY_RESPONSE: '被服务器拒绝',
    ERR_UNSAFE_PORT: '不安全的端口',
    ERR_INVALID_URL: '无效网址',
    ERR_SSL_PROTOCOL_ERROR: 'SSL 协议错误',
  };
  if (map[code]) return map[code];
  // 证书类错误统一归为「证书错误」，具体代码留给 tooltip
  if (code.startsWith('ERR_CERT_')) return 'SSL 证书错误';
  if (code.startsWith('ERR_SSL_')) return 'SSL 错误';
  if (code.startsWith('ERR_HTTP2_')) return 'HTTP2 错误';
  return code || '未知错误';
}

// URL 归一化：用于重复检测时判断「是否同一网址」。
// 规则：小写 host、去 www、去 fragment、去尾斜杠、去掉追踪参数、query 排序。
// 注意：刻意不把 http 与 https 混同（可能指向不同内容），也不做重定向归一（无网络）。
const TRACKING_PARAMS = [
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id',
  'ref', 'spm', 'from', 'fbclid', 'gclid', 'mc_cid', 'mc_eid', 'igshid',
];

export function normalizeUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl).trim());
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, '');
    u.hash = '';
    for (const k of TRACKING_PARAMS) u.searchParams.delete(k);
    u.searchParams.sort();
    if (u.pathname.length > 1 && u.pathname.endsWith('/')) {
      u.pathname = u.pathname.slice(0, -1);
    }
    return u.toString();
  } catch {
    return String(rawUrl); // 非法 URL 原样返回，避免崩溃
  }
}
