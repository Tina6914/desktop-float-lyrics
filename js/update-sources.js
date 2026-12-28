'use strict';

/**
 * v1.8.4：更新源候选（官方 + 国内镜像）。
 *
 * 背景：本机到 github.com 的出网链路会间歇不可达（TCP SYN 无应答 → 25s 定时器超时），
 * 检查更新直接卡死；同批 api.github.com 正常。国内 gh-proxy 类前缀代理对
 * 「1.8 KB 清单 + 0.5 MB 增量包」响应在 2–12 秒，可作并行/兜底通道。
 *
 * 本模块只做三件事，全部是纯函数（不联网、不读写文件），便于单测：
 *   1. 把官方资产地址套上镜像前缀，或从镜像地址里剥回官方地址；
 *   2. 判断某个地址属于哪个源（官方 / 某个镜像 / 第三方自建源）；
 *   3. 按优先级给出候选列表（清单候选、资产候选）。
 *
 * 设计约束（见 v1.8.4 改动清单）：
 *   - 只对 github.com / release-assets / objects 三类域做前缀化，第三方自建源原样透传；
 *   - 已包裹的地址不重复包裹；
 *   - 镜像清单中实测「大文件 403」的 ghproxy.imciel.com 不进清单。
 */

const OFFICIAL_HOSTS = [
  'github.com',
  'www.github.com',
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
];

/** 国内镜像（顺序＝实测速度顺序，越靠前越优先参与竞速） */
const MIRRORS = [
  { name: 'gh-proxy.com', label: '国内镜像 gh-proxy.com', prefix: 'https://gh-proxy.com/' },
  { name: 'gh-proxy.cn', label: '国内镜像 gh-proxy.cn', prefix: 'https://gh-proxy.cn/' },
  { name: 'ghproxy.net', label: '国内镜像 ghproxy.net', prefix: 'https://ghproxy.net/' },
];

const OFFICIAL_LABEL = '官方源';

function isHttpUrl(value) {
  const s = String(value == null ? '' : value).trim();
  return /^https?:\/\//i.test(s);
}

/** 取 host（小写，无端口）；解析失败返回空串 */
function hostOf(url) {
  try {
    return new URL(String(url)).hostname.toLowerCase();
  } catch (_) {
    return '';
  }
}

/** 该地址是否属于「可以被镜像前缀代理」的 GitHub 域 */
function isWrappable(url) {
  const host = hostOf(url);
  if (!host) return false;
  return OFFICIAL_HOSTS.indexOf(host) !== -1;
}

/** 地址是否已被某个镜像前缀包裹；返回该镜像定义或 null */
function mirrorOf(url) {
  const s = String(url == null ? '' : url).trim();
  if (!isHttpUrl(s)) return null;
  for (const m of MIRRORS) {
    if (s.indexOf(m.prefix) === 0) return m;
  }
  return null;
}

/**
 * 套镜像前缀：已包裹 / 不属于可包裹域 / 不是 http 地址 → 原样返回。
 * 例：wrap('https://gh-proxy.com/', 'https://github.com/o/r/releases/download/v1/x.zip')
 *     → 'https://gh-proxy.com/https://github.com/o/r/releases/download/v1/x.zip'
 */
function wrap(prefix, url) {
  const s = String(url == null ? '' : url).trim();
  const p = String(prefix == null ? '' : prefix).trim();
  if (!s || !p) return s;
  if (s.indexOf(p) === 0) return s;
  if (!isWrappable(s)) return s;
  return p + s;
}

/** 剥掉镜像前缀，还原官方地址；非镜像地址原样返回 */
function unwrap(url) {
  const s = String(url == null ? '' : url).trim();
  const m = mirrorOf(s);
  if (!m) return s;
  return s.slice(m.prefix.length);
}

/**
 * 清单候选：官方 + 各镜像（官方永远第一，竞速由调用方决定并发几个）。
 * @param {string} officialUrl 官方 version.json 地址
 * @param {object} [opts] { officialTimeoutMs, mirrorTimeoutMs }
 */
function buildManifestTargets(officialUrl, opts) {
  const o = opts || {};
  const officialTimeoutMs = Number(o.officialTimeoutMs) > 0 ? Number(o.officialTimeoutMs) : 0;
  const mirrorTimeoutMs = Number(o.mirrorTimeoutMs) > 0 ? Number(o.mirrorTimeoutMs) : 0;
  const list = [
    { name: 'official', label: OFFICIAL_LABEL, url: String(officialUrl || '').trim(), timeoutMs: officialTimeoutMs },
  ];
  for (const m of MIRRORS) {
    list.push({ name: m.name, label: m.label, url: wrap(m.prefix, officialUrl), timeoutMs: mirrorTimeoutMs });
  }
  return list.filter((t) => isHttpUrl(t.url));
}

/**
 * 资产候选顺序（v1.8.4 用户要求：完整安装包与小量增量包都优先走国内镜像）：
 *   1. 清单来源同源镜像（清单来自某镜像 → 该镜像最先）
 *   2. 其余镜像（按实测速度顺序）
 *   3. 官方地址（最后的兜底，官方域可能根本不通）
 * 第三方自建源（非 GitHub 域）只返回自身一条，行为与改造前完全一致。
 */
function assetCandidates(url) {
  const s = String(url == null ? '' : url).trim();
  if (!isHttpUrl(s)) return [];
  const out = [];
  const seen = new Set();
  const push = (name, label, target) => {
    if (!isHttpUrl(target) || seen.has(target)) return;
    seen.add(target);
    out.push({ name, label, url: target });
  };
  const src = mirrorOf(s);
  const base = unwrap(s);
  if (src) push(src.name, src.label, s);
  for (const m of MIRRORS) {
    if (src && src.name === m.name) continue;
    push(m.name, m.label, wrap(m.prefix, base));
  }
  push('official', OFFICIAL_LABEL, base);
  return out;
}

/** 源名转界面文案：official → 官方源 */
function sourceLabel(name) {
  if (!name || name === 'official') return OFFICIAL_LABEL;
  for (const m of MIRRORS) if (m.name === name) return m.label;
  return String(name);
}

/**
 * v1.8.7 M15：发布页地址按「本次生效源」派生。
 * 镜像生效时源地址形如 https://gh-proxy.com/https://github.com/…，取前缀拼官方 releases/latest；
 * 官方源（https://github.com 在首位）或拿不到源地址时回官方地址，不拼前缀。
 */
function releasesPageUrl(sourceUrl, officialPageUrl) {
  const page = String(officialPageUrl || '');
  const src = String(sourceUrl || '');
  const edge = 'https://github.com';
  const idx = src.indexOf(edge);
  if (idx > 0 && page.indexOf(edge) === 0) return src.slice(0, idx) + page;
  return page;
}

module.exports = {
  MIRRORS,
  OFFICIAL_HOSTS,
  OFFICIAL_LABEL,
  isHttpUrl,
  hostOf,
  isWrappable,
  mirrorOf,
  wrap,
  unwrap,
  buildManifestTargets,
  assetCandidates,
  sourceLabel,
  releasesPageUrl,
};