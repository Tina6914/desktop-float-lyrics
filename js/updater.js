'use strict';

/**
 * 更新源与升级链路（v1.5.8 重写时序与稳定性）
 *
 * 设计原则（严格约束）：
 * 1. 更新源**固定为官方网络地址**（DEFAULT_UPDATE_SOURCE_URL，GitHub Releases），用户侧不可配置：
 *    旧配置遗留的 updateSourceUrl / updateSourceDir 一律忽略，避免客户端被钉在历史版本清单上；
 *    仅保留开发者调试用的环境变量通道（UPDATE_SOURCE_URL 远程清单 / UPDATE_SOURCE_DIR 本地目录）。
 * 2. 只复制 / 下载安装包到系统临时目录，绝不在发布目录里直接运行安装包。
 * 3. 下载阶段与安装准备阶段严格分离：下载期间不关闭主程序、不弹退出提示；
 *    必须「文件完整 + 大小校验 + SHA-256 校验」全部通过，并经用户弹窗确认后，
 *    才退出程序并拉起安装 / 替换脚本（安装版与便携版同一时序）。
 * 4. 停滞与大小不符自动重试（最多 3 次）；校验失败保留临时件（仅保留最近 1 件）供用户手动重试。
 * 5. 任何失败（源不可达 / 目录或清单缺失 / 权限不足 / 中断 / 大小或哈希不符 / 空间不足 /
 *    用户取消）都不得强行替换程序，旧版继续正常运行。
 * 6. 更新只替换程序文件，绝不读取 / 修改 / 删除 / 清空 / 迁移 userData 下的
 *    lyrics-cache、settings.json、models、日志等用户数据。
 *
 * 说明：为便于用临时目录做单元测试，构造函数支持注入文件系统与网络相关实现。
 */

const fs = require('node:fs');
// v1.8.3：只用来读 isOriginal，给增量日志标出当前用的是 original-fs 还是被打补丁的 node:fs
const fsx = require('./fsx');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const https = require('node:https');
const http = require('node:http');
const { URL } = require('node:url');
// v1.5.8：内置官方更新源（固定网络源）、远程地址与调试目录判定统一取自 settings 模块，避免两处硬分叉
const { DEFAULT_UPDATE_SOURCE_URL, isRemoteSource, looksLikeLocalPath } = require('./settings');
// v1.8.4：国内镜像源——清单竞速、资产（增量包与全量安装包）按镜像优先的候选列表回退
const updateSources = require('./update-sources');

// v1.8.1：增量解包失败重试 1 次——瞬时文件占用、杀软实时扫描这类一次性原因，重解即可；
// 两次都失败才回退全量，并把最后一次的 code/errno 写进 dfl-delta.log。
const EXTRACT_ATTEMPTS = 2;
const EXTRACT_RETRY_DELAY_MS = 250;

/**
 * 版本号解析：允许前缀 v/V；主段取数字段，`-` 之后视为预发布后缀。
 * v1.8.8（N7）：返回 { nums: [主段数字], pre: ['rc', 1] | null }；
 * 例：'1.8.8-rc.1' → { nums: [1,8,8], pre: ['rc', 1] }；'1.8.8' → { nums: [1,8,8], pre: null }。
 */
function parseVersion(value) {
  const raw = String(value == null ? '' : value).trim().replace(/^[vV]/, '');
  const dash = raw.indexOf('-');
  const main = dash >= 0 ? raw.slice(0, dash) : raw;
  const preRaw = dash >= 0 ? raw.slice(dash + 1).trim() : '';
  const nums = main.split('.').map((seg) => parseInt(seg, 10) || 0);
  if (!preRaw) return { nums, pre: null };
  const pre = preRaw.split('.').map((seg) => String(seg).trim());
  return { nums, pre };
}

/** 预发布后缀的排序序位：alpha < beta < rc < 其它未知后缀 < 无后缀（正式版） */
const PRE_RANK = { alpha: 1, beta: 2, rc: 3 };

/** 预发布后缀比较（两个都是非 null 的 pre 数组）：返回 1 / -1 / 0 */
function comparePre(a, b) {
  const ra = Object.prototype.hasOwnProperty.call(PRE_RANK, a[0]) ? PRE_RANK[a[0]] : 4;
  const rb = Object.prototype.hasOwnProperty.call(PRE_RANK, b[0]) ? PRE_RANK[b[0]] : 4;
  if (ra !== rb) return ra > rb ? 1 : -1;
  if (ra === 4 && a[0] !== b[0]) return a[0] > b[0] ? 1 : -1;
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const x = a[i] == null ? 0 : a[i];
    const y = b[i] == null ? 0 : b[i];
    const nx = Number(x);
    const ny = Number(y);
    if (!Number.isNaN(nx) && !Number.isNaN(ny)) {
      if (nx !== ny) return nx > ny ? 1 : -1;
    } else {
      const sx = String(x);
      const sy = String(y);
      if (sx !== sy) return sx > sy ? 1 : -1;
    }
  }
  return 0;
}

/** 语义化版本比较：a>b 返回 1，a<b 返回 -1，相等返回 0；支持 -alpha/-beta/-rc 预发布后缀 */
function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  const len = Math.max(pa.nums.length, pb.nums.length);
  for (let i = 0; i < len; i++) {
    const x = pa.nums[i] || 0;
    const y = pb.nums[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  // 主段相等：无后缀（正式版）> 有后缀（预发布）；都有后缀按前缀序位与数字比较
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre) return 1;
  if (!pb.pre) return -1;
  return comparePre(pa.pre, pb.pre);
}

/** 判断是否为绝对路径（含 Windows 盘符与 UNC 共享路径） */
function isAbsoluteLike(p) {
  const s = String(p || '');
  return path.isAbsolute(s) || /^[a-zA-Z]:[\\/]/.test(s) || /^\\\\/.test(s);
}

/** 分块计算文件 SHA-256（避免一次性读入大文件） */
function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let bytes = 0;
    while ((bytes = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, bytes));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/** 把复制 / IO 异常归类，便于界面给出明确提示 */
function classifyError(err) {
  const code = err && err.code ? String(err.code) : '';
  if (code === 'ENOSPC') return 'space';
  if (code === 'EACCES' || code === 'EPERM') return 'permission';
  if (code === 'EBUSY') return 'busy';
  if (code === 'ENOENT') return 'missing-file';
  return 'io';
}

const REQUIRED_FIELDS = ['version', 'changelog', 'setupPath', 'fileSize', 'sha256'];

/* ---------------- v1.5：远程更新源辅助 ---------------- */

// v1.5.8 修订（用户 17:51 截图）：清单请求原先只给 8 秒且一次失败即终止。实测 GitHub 直连会抖动
// （同机 Node 原生 https 20 s 超时 + ECONNRESET，另一次 2.2 s 正常返回），8 秒对首包慢的连接必然报
// 「连接更新源超时」→ 提高到 25 秒，并对瞬时网络错自动重试（见 MANIFEST_MAX_RETRIES）。
const MANIFEST_TIMEOUT_MS = 25000;
const MANIFEST_MAX_BYTES = 1024 * 1024;
// v1.5.8 修订：清单侧自动重试。只重试「连接层」失败（超时 / DNS / 拒绝 / 中断 / 其它网络错），
// HTTP 状态码、JSON 解析失败、必填字段缺失、体积超限一律不重试（重试没有意义，还会拖慢报错）。
const MANIFEST_MAX_RETRIES = 2;
const MANIFEST_RETRY_DELAY_MS = 1200;
const MANIFEST_RETRYABLE_REASONS = ['remote-timeout', 'remote-dns', 'remote-refused', 'remote-aborted', 'remote-network'];
// v1.8.4：国内镜像单次超时。gh-proxy 类前缀代理实测 2–6 秒返回 1.8 KB 清单，8 秒足够；
// 官方仍保留 25 秒（慢网首包慢），两者竞速，先拿到合法清单的源胜出。
const MIRROR_TIMEOUT_MS = 8000;
// v1.5.8：停滞超时与总超时沿用 v1.5.7 取值，一字未动（用户明确要求保留）
const DOWNLOAD_STALL_MS = 20000;
// v1.6.1：慢网不失败。总时长不再按固定 30 分钟硬砍——78 MB 在 21 KB/s 下需 62 分钟，
// 固定上限必然在半途截断（1.6.0 实测在 48.8% 处被砍）。改为按体积给足：下限 60 分钟，
// 并按 8 KB/s 这一「最差但可持续」的速度推算，且每次续传尝试单独计时。
// 停滞 20 秒仍立即判定并重试——无数据才是真失败，慢不是。
const DOWNLOAD_MIN_BYTES_PER_SEC = 8 * 1024;
const DOWNLOAD_MIN_TOTAL_MS = 60 * 60 * 1000;
// v1.8.5：取消「按 8 KB/s 折算」的隐性下限（低于 8 KB/s 必被判超时，与「慢可接受但不能失败」冲突），
// 改为固定 6 小时上限 + 20 秒停滞判定：只要还有数据流动就继续，慢不是失败。
const DOWNLOAD_MAX_TOTAL_MS = 6 * 60 * 60 * 1000;
const DOWNLOAD_TOTAL_MS = 30 * 60 * 1000;
const DOWNLOAD_SPACE_MARGIN = 64 * 1024 * 1024;
const MAX_REDIRECTS = 3;
/* v1.5.8 新增：停滞 / 大小不符自动重试，失败件只保留最近 1 件 */
const DOWNLOAD_MAX_RETRIES = 3;
/* v1.6.1：续传型失败（停滞）放宽到 10 次——每次重试都从断点前进，不再从 0 重下 */
const DOWNLOAD_RESUME_MAX_RETRIES = 10;
const DOWNLOAD_RETRY_DELAY_MS = 1500;
const KEEP_FAILED_PACKAGES = 1;

/* ---------------- v1.6.0：升级失败可感知 ---------------- */
/**
 * 助手启动确认窗口与轮询间隔。
 * 判据是助手自己写进日志的首行 `helper start`，不是 spawn 是否返回了子进程句柄——
 * 1.5.9 现场即为「spawn 成功但脚本一行未执行」：下载与三重校验全对、日志零行、程序照退。
 */
// v1.6.3：拉起改走 cmd/wscript 中继后，中继本身秒退不再算失败，判据只剩日志回执，
// 因此窗口放宽到 5 秒，给中继 + powershell 冷启动 + 安全软件扫描留足余量。
const HELPER_START_TIMEOUT_MS = 5000;
const HELPER_START_POLL_MS = 150;
const HELPER_START_MARKER = 'helper start';
/** 升级意图文件（落 tempRoot，不往 userData 新增文件）与提示有效期 */
const UPDATE_INTENT_FILE = 'update-intent.json';
const UPDATE_INTENT_TTL_MS = 10 * 60 * 1000;

/** 给网络类失败打上有界的原因码，调用方据此静默处理 */
function makeError(code, message) {
  const err = new Error(message || String(code));
  err.code = String(code);
  return err;
}

/**
 * v1.6.1：按体积推算「本次下载尝试」的总时长上限。
 * 只要还在持续收到数据就不该被判超时——慢网用户宁可多等，也不能下到一半作废。
 * 下限 60 分钟；78,442,426 B 按 8 KB/s 推算约 163 分钟。
 */
function resolveTotalTimeout(sizeBytes) {
  // v1.8.5：不再按体积折算（原实现在网速低于 8 KB/s 时必失败）。固定 6 小时上限；失败只看 20 秒停滞。
  void sizeBytes;
  void DOWNLOAD_MIN_BYTES_PER_SEC;
  return DOWNLOAD_MAX_TOTAL_MS;
}

/** 是否为 http(s) 绝对地址 */
function isHttpUrl(value) {
  const s = String(value == null ? '' : value).trim();
  return s.startsWith('http://') || s.startsWith('https://');
}

/** 是否为本机回环地址：调试假源必须直连，不能被系统代理劫持 */
function isLoopbackHost(target) {
  let host = '';
  try {
    host = String(new URL(String(target || '')).hostname || '').toLowerCase();
  } catch (_) {
    return false;
  }
  host = host.replace(/^\[|\]$/g, '');
  return host === 'localhost' || host === '::1' || host === '0.0.0.0' || host.indexOf('127.') === 0;
}

/**
 * v1.5.8 修订：选择网络传输层。
 * 主进程里的 Node 原生 http/https **完全不跟随系统代理**；用户开着 VPN / 代理软件（只改系统代理）
 * 时，清单与安装包都取不到，检查更新必然失败。Electron 的 `net` 走 Chromium 网络栈，
 * 会自动使用系统代理，因此：
 *   - 运行在 Electron 且目标是外部主机 → 用 `net`（远程更新链路的正常通道）；
 *   - 回环地址（127.0.0.1 / localhost / ::1，开发者自测假源）→ 强制 Node 直连，避免被系统代理拦走；
 *   - 纯 Node 环境（`node scripts/verify-*.js` 跑单测，无 electron）→ 回退 Node http/https。
 * 返回 `{ kind: 'net' | 'node', mod }`，两条通道的差异在调用处适配。
 */
function pickTransport(target) {
  const s = String(target || '');
  if (!isLoopbackHost(s) && process.versions && process.versions.electron) {
    try {
      const electronNet = require('electron').net;
      if (electronNet && typeof electronNet.request === 'function') return { kind: 'net', mod: electronNet };
    } catch (_) {
      /* 取不到 net（非主进程 / 早期版本）时退回 Node 通道，不阻断更新检查 */
    }
  }
  return { kind: 'node', mod: s.startsWith('https:') ? https : http };
}

/**
 * v1.5.8：把网络与 IO 错误映射为可定位的细分原因码（不再笼统「更新源暂时不可用」）。
 * 只读 err.code / err.message，不做任何猜测性包装。
 */
function classifyFetchError(err) {
  const code = err && err.code ? String(err.code) : '';
  const text = err && err.message ? String(err.message) : '';
  if (code === 'timeout' || code === 'ETIMEDOUT') return { reason: 'remote-timeout', message: '连接更新源超时，请稍后重试' };
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return { reason: 'remote-dns', message: '无法解析更新源域名（' + code + '），请检查网络或 DNS 设置' };
  }
  if (code === 'ECONNREFUSED') return { reason: 'remote-refused', message: '更新源拒绝连接，请确认服务是否在运行' };
  if (code === 'ECONNRESET' || code === 'ECONNABORTED') {
    return { reason: 'remote-aborted', message: '与更新源的连接被中断，请检查网络后重试' };
  }
  if (code === 'CERT_HAS_EXPIRED' || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || code === 'DEPTH_ZERO_SELF_SIGNED_CERT') {
    return { reason: 'remote-tls', message: '更新源证书校验失败（' + code + '），已终止' };
  }
  if (/^http-\d+$/.test(code)) {
    const status = code.slice(5);
    return {
      reason: 'remote-http-' + status,
      message: status === '404' ? '更新源上找不到 version.json（HTTP 404）' : '更新源返回 HTTP ' + status,
    };
  }
  // v1.5.8 修订：Electron `net` 通道抛出的错误没有 Node 式 err.code，只有 message 里的 net::ERR_*。
  // 不补这层映射，走 net 的用户全部会落到最后那条兜底文案、还把英文码直接甩在脸上
  // （实测 DNS 失败原文为「无法连接更新源：net::ERR_NAME_NOT_RESOLVED」），违背报错细分要求。
  const netErr = /net::ERR_([A-Z_0-9]+)/.exec(text);
  if (netErr) {
    const tag = netErr[1];
    if (tag === 'NAME_NOT_RESOLVED' || tag === 'INTERNET_DISCONNECTED' || tag === 'ADDRESS_UNREACHABLE') {
      return { reason: 'remote-dns', message: '无法解析或连上更新源域名（' + tag + '），请检查网络、DNS 或代理设置' };
    }
    if (tag === 'TIMED_OUT' || tag === 'SOCKET_TIMEOUT' || tag === 'CONNECTION_TIMED_OUT') {
      return { reason: 'remote-timeout', message: '连接更新源超时，请稍后重试' };
    }
    if (tag === 'CONNECTION_RESET' || tag === 'CONNECTION_REFUSED' || tag === 'NETWORK_IO_FAILED' || tag === 'NETWORK_CHANGED') {
      return { reason: 'remote-aborted', message: '与更新源的连接被中断（' + tag + '），请检查网络后重试' };
    }
    if (tag.indexOf('CERT') === 0 || tag === 'SSL_PROTOCOL_ERROR' || tag === 'SSL_VERSION_FALLBACK_INCOMPATIBLE') {
      return { reason: 'remote-tls', message: '更新源证书校验失败（' + tag + '），已终止' };
    }
    if (tag.indexOf('PROXY') === 0) {
      return { reason: 'remote-proxy', message: '系统代理无法访问更新源（' + tag + '），请检查代理设置或暂时关闭代理后重试' };
    }
    return { reason: 'remote-network', message: '无法连接更新源（' + tag + '），请检查网络后重试' };
  }
  if (code === 'too-many-redirects' || code === 'bad-redirect') return { reason: 'remote-redirect', message: '更新源重定向异常，已终止' };
  if (code === 'too-large') return { reason: 'manifest-too-large', message: 'version.json 内容过大，已终止' };
  return { reason: 'remote-network', message: '无法连接更新源：' + (text || code || '未知网络错误') };
}

/** 安装包临时件的命名前缀（用于保留件计数与清理） */
const PACKAGE_PREFIXES = ['dfl-installer-', 'dfl-portable-', 'dfl-pack-files-'];

/** 定时等待（重试用） */
function delay(ms) {
  const wait = Number(ms) > 0 ? Number(ms) : 0;
  return new Promise((resolve) => setTimeout(resolve, wait));
}

/** 从临时件名里取毫秒时间戳，取不到退回 mtime */
function packageStamp(root, name) {
  const m = /-(\d{13})/.exec(String(name || ''));
  if (m) return Number(m[1]);
  try {
    return Math.floor(fs.statSync(path.join(root, name)).mtimeMs);
  } catch (_) {
    return 0;
  }
}

/**
 * v1.5.8：把下载失败原因码翻成三类可定位文案（用户明确要求区分）：
 * 网络停滞中断 / 文件大小校验不匹配 / 哈希校验失败。
 */
function describeDownloadFailure(code, err, expectedSize, attempts) {
  const retried = attempts > 1 ? '，已自动重试 ' + (attempts - 1) + ' 次' : '';
  if (code === 'stalled') {
    return '网络停滞中断：连续 ' + Math.round(DOWNLOAD_STALL_MS / 1000) + ' 秒无数据流' + retried;
  }
  if (code === 'timeout') {
    // v1.6.1：上限已按体积动态给出，文案不再写死 30 分钟，并说明会从断点继续
    return '下载超时：本次尝试超过按体积估算的总时长上限' + retried + '（下次重试从断点继续，已下部分不会作废）';
  }
  if (code === 'already-complete') {
    return '断点文件已到达清单声明的大小，正在做完整性校验';
  }
  if (code === 'range-mismatch') {
    return '服务器返回的续传区间与请求不一致，已自动从头重新下载' + retried;
  }
  if (code === 'size-mismatch') {
    const got = err && Number.isFinite(Number(err.bytes)) ? Number(err.bytes) : 0;
    return '文件大小校验不匹配：更新清单声明 ' + expectedSize + ' 字节，实际收到 ' + got + ' 字节' + retried;
  }
  if (code === 'hash-mismatch') {
    return '哈希校验失败：下载完成但 SHA-256 与更新清单不一致，文件可能已损坏';
  }
  if (/^http-\d+$/.test(String(code))) {
    return '下载安装包失败：服务器返回 ' + String(code).slice(5).toUpperCase();
  }
  if (code === 'ENOSPC') return '临时目录可用空间不足，无法下载安装包';
  if (code === 'EACCES' || code === 'EPERM') return '没有权限写入临时目录';
  if (code === 'EBUSY') return '临时文件被占用，无法写入安装包';
  const detail = err && err.message ? String(err.message) : '未知网络错误';
  return '下载安装包失败：' + detail + retried;
}

/** 清单地址所在目录（去掉末段文件名），用于拼接清单里的相对安装包路径 */
function manifestBaseUrl(manifestUrl) {
  const s = String(manifestUrl || '').trim();
  if (!isHttpUrl(s)) return '';
  const cut = s.lastIndexOf('/');
  if (cut <= 7) return s;
  return s.slice(0, cut + 1);
}

/** 清单里的安装包引用解析为可下载地址：绝对 http 地址优先，其次相对清单目录拼接 */
function resolvePackageUrl(manifestUrl, candidate) {
  const ref = String(candidate == null ? '' : candidate).trim();
  if (!ref) return '';
  if (isHttpUrl(ref)) return ref;
  const base = manifestBaseUrl(manifestUrl);
  if (!base) return '';
  try {
    return new URL(ref, base).toString();
  } catch (_) {
    return '';
  }
}

class Updater {
  constructor(options) {
    const opts = options || {};
    this.app = opts.app;
    this.settings = opts.settings || null;
    this.logger = opts.logger || console;

    // 可注入实现（测试用）
    this._copyFile = opts.copyFile || fs.copyFileSync;
    this._statFile = opts.statFile || fs.statSync;
    this._sha256 = opts.sha256File || sha256File;
    this._ensureDir = opts.ensureDir || ((dir) => fs.mkdirSync(dir, { recursive: true }));
    this._removeFile = opts.removeFile || ((p) => fs.rmSync(p, { force: true }));
    this._readFile = opts.readFile || ((p) => fs.readFileSync(p, 'utf8'));
    this._exists = opts.existsSync || ((p) => fs.existsSync(p));
    this._spawn = opts.spawn || null; // 惰性 require，避免测试环境拉起真实进程
    // v1.5：网络实现同样可注入，便于用假服务器测异常分支
    this._fetchText = opts.fetchText || null;
    this._downloadFile = opts.downloadFile || null;

    this.tempRoot = opts.tempRoot || path.join(os.tmpdir(), 'desktop-float-lyrics-update');
    this.portableExecutableFile = opts.portableExecutableFile !== undefined ? opts.portableExecutableFile : process.env.PORTABLE_EXECUTABLE_FILE;
  }

  getCurrentVersion() {
    try {
      return String(this.app.getVersion());
    } catch (_) {
      return '0.0.0';
    }
  }

  /** 运行形态：绿色便携版 portable / 安装版 installer */
  getMode() {
    return this.portableExecutableFile ? 'portable' : 'installer';
  }

  /**
   * v1.5.8 纠偏（r92/r93）：解析当前生效的更新源。真实用户侧**不可配置**，固定内置官方网络源；
   * 仅开发者可用环境变量覆盖：UPDATE_SOURCE_URL（远程清单）> UPDATE_SOURCE_DIR（本地目录）。
   * 历史配置里遗留的 updateSourceUrl / updateSourceDir 不再参与取值。
   * @returns {{kind:'remote'|'local', url:string, dir:string, from:'debug'|'default'}}
   */
  resolveSource() {
    const envUrl = String(process.env.UPDATE_SOURCE_URL || '').trim();
    if (isRemoteSource(envUrl)) {
      return { kind: 'remote', url: envUrl, dir: '', from: 'debug' };
    }

    const envDir = String(process.env.UPDATE_SOURCE_DIR || '').trim();
    if (looksLikeLocalPath(envDir)) {
      return { kind: 'local', url: '', dir: envDir, from: 'debug' };
    }

    // 真实用户路径：内置官方网络源，普通用户零配置、也没有任何修改入口
    return { kind: 'remote', url: DEFAULT_UPDATE_SOURCE_URL, dir: '', from: 'default' };
  }

  /** 内置官方默认更新源（界面「恢复默认」与回退逻辑共用同一常量） */
  getDefaultSourceUrl() {
    return DEFAULT_UPDATE_SOURCE_URL;
  }

  /**
   * 本地更新源目录：**仅开发者调试通道** UPDATE_SOURCE_DIR 生效（用户侧已无本地源能力）。
   * v1.5.8 纠偏（M6）：不再回落「程序目录旁的 update 文件夹」——便携版装在用户目录时会在其内
   * 建 update 子目录并落半截安装包，属于污染真实用户目录；未指定调试通道时返回系统临时目录。
   */
  resolveSourceDir() {
    const envDir = String(process.env.UPDATE_SOURCE_DIR || '').trim();
    if (envDir) return envDir;
    return path.join(os.tmpdir(), 'desktop-float-lyrics-update-source');
  }

  /** 将清单里的相对路径按源目录解析为绝对路径 */
  resolvePackagePath(sourceDir, p) {
    const raw = String(p || '').trim();
    if (!raw) return '';
    if (isAbsoluteLike(raw)) return raw;
    return path.join(sourceDir, raw);
  }

  /**
   * 读取并校验本地更新源的 version.json。
   * v1.5.8：按用户要求拆细为四类可定位原因，不再统一返回「更新源目录不可访问」——
   * source-missing（目录不存在）/ source-not-dir（路径不是目录）/ manifest-missing（目录内无 version.json）
   * / manifest-permission（读取权限不足）/ manifest-parse（JSON 解析失败）/ manifest-invalid（结构或必填字段非法）
   */
  readManifest(sourceDir) {
    const dir = sourceDir || this.resolveSourceDir();
    const manifestPath = path.join(dir, 'version.json');

    // 先判目录本身，才能把「目录不存在」和「目录里没有清单」区分开
    try {
      const st = fs.statSync(dir);
      if (!st.isDirectory()) {
        return { ok: false, reason: 'source-not-dir', message: '更新源路径不是文件夹：' + dir };
      }
    } catch (err) {
      const cls = classifyError(err);
      if (cls === 'permission') {
        return { ok: false, reason: 'manifest-permission', message: '没有权限访问更新源文件夹：' + dir };
      }
      return { ok: false, reason: 'source-missing', message: '更新源文件夹不存在或已移动：' + dir };
    }

    let raw;
    try {
      raw = this._readFile(manifestPath);
    } catch (err) {
      const cls = classifyError(err);
      if (cls === 'missing-file') {
        return { ok: false, reason: 'manifest-missing', message: '更新源文件夹内未找到 version.json：' + manifestPath };
      }
      if (cls === 'permission') {
        return { ok: false, reason: 'manifest-permission', message: '没有权限读取 version.json，请检查文件权限：' + manifestPath };
      }
      return { ok: false, reason: 'source-unreachable', message: '读取 version.json 失败：' + ((err && (err.message || err.code)) || '未知错误') };
    }

    let manifest;
    try {
      manifest = JSON.parse(String(raw).replace(/^\uFEFF/, ''));
    } catch (_) {
      return { ok: false, reason: 'manifest-parse', message: 'version.json 不是合法的 JSON，无法解析：' + manifestPath };
    }
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
      return { ok: false, reason: 'manifest-invalid', message: 'version.json 结构非法（应为对象）' };
    }
    for (const key of REQUIRED_FIELDS) {
      if (manifest[key] === undefined || manifest[key] === null || manifest[key] === '') {
        return { ok: false, reason: 'manifest-invalid', message: `version.json 缺少必填字段：${key}` };
      }
    }
    const size = Number(manifest.fileSize);
    if (!Number.isFinite(size) || size < 0) {
      return { ok: false, reason: 'manifest-invalid', message: 'version.json 的 fileSize 非法' };
    }
    return { ok: true, dir, manifest };
  }

  /**
   * 检查更新（只读，不下载）。
   * @returns {ok, hasUpdate, currentVersion, latestVersion, mode, sourceDir, changelog, ...}
   *          或 {ok:false, reason, message, currentVersion, mode, sourceDir}
   */
  check(sourceDirArg) {
    const sourceDir = String(sourceDirArg || '').trim() || this.resolveSourceDir();
    const currentVersion = this.getCurrentVersion();
    const mode = this.getMode();
    const base = { currentVersion, mode, sourceDir, sourceKind: 'local', sourceFrom: this.resolveSource().from };

    const result = this.readManifest(sourceDir);
    if (!result.ok) {
      return Object.assign({ ok: false }, base, { reason: result.reason, message: result.message });
    }

    const manifest = result.manifest;
    const latestVersion = String(manifest.version).trim();
    const cmp = compareVersions(latestVersion, currentVersion);
    // notifyOnMismatch 为清单可选字段（缺省 false）：置 true 时只要版本不相等即提示，
    // 用于版本号序列需要回退修正的发布场景；不带该字段的旧清单行为完全不变。
const hasUpdate = cmp > 0 || (manifest.notifyOnMismatch === true && cmp !== 0);
    // v1.8.8（N7）：notifyOnMismatch 触发的提示属「版本不一致」语义（远端未必更高），界面据此换文案
    const mismatch = manifest.notifyOnMismatch === true && cmp !== 0;

    const info = Object.assign({ ok: true, hasUpdate, mismatch }, base, {
      latestVersion,
      summary: pickSummary(manifest),
      changelog: String(manifest.changelog || ''),
      setupPath: String(manifest.setupPath || ''),
      fileSize: Number(manifest.fileSize),
      sha256: String(manifest.sha256 || ''),
    });

    if (mode === 'portable') {
      info.portablePath = manifest.portablePath ? String(manifest.portablePath) : '';
      info.portableSize = manifest.portableSize != null ? Number(manifest.portableSize) : null;
      info.portableSha256 = manifest.portableSha256 ? String(manifest.portableSha256) : '';
    }
    return info;
  }

  /**
   * 复制安装包到临时目录并校验大小 + SHA-256。
   * @param {object} manifest version.json 内容
   * @param {string} sourceDir 源目录
   * @param {'installer'|'portable'} kind
   * @returns {{ok:true, tempPath:string} | {ok:false, reason:string, message:string}}
   */
  stage(manifest, sourceDir, kind) {
    const isPortable = kind === 'portable';
    const rawPath = isPortable
      ? manifest.portablePath || manifest.setupPath
      : manifest.setupPath;
    const expectedSize = isPortable
      ? (manifest.portableSize != null ? Number(manifest.portableSize) : null)
      : Number(manifest.fileSize);
    const expectedSha = isPortable
      ? String(manifest.portableSha256 || manifest.sha256 || '')
      : String(manifest.sha256 || '');

    const srcPath = this.resolvePackagePath(sourceDir, rawPath);
    if (!srcPath) {
      return { ok: false, reason: 'missing-file', message: 'version.json 未配置安装包路径' };
    }

    let srcStat;
    try {
      srcStat = this._statFile(srcPath);
    } catch (err) {
      return { ok: false, reason: 'missing-file', message: '找不到安装包：' + srcPath };
    }
    if (!srcStat || (typeof srcStat.isFile === 'function' && !srcStat.isFile())) {
      return { ok: false, reason: 'missing-file', message: '安装包路径不是一个文件' };
    }
    if (expectedSize != null && srcStat.size !== expectedSize) {
      return {
        ok: false,
        reason: 'size-mismatch',
        message: `安装包大小与清单不一致（期望 ${expectedSize} 字节，实际 ${srcStat.size} 字节）`,
      };
    }

    try {
      this._ensureDir(this.tempRoot);
    } catch (err) {
      return { ok: false, reason: 'io', message: '无法创建临时目录：' + (err && (err.message || err.code)) };
    }

    const destPath = path.join(this.tempRoot, `dfl-${kind}-${Date.now()}-${path.basename(srcPath)}`);
    try {
      this._copyFile(srcPath, destPath);
    } catch (err) {
      const cls = classifyError(err);
      this.safeRemove(destPath);
      const msg =
        cls === 'space'
          ? '磁盘空间不足，无法复制安装包'
          : cls === 'permission'
          ? '没有权限写入临时目录'
          : '复制安装包失败：' + (err && (err.message || err.code));
      return { ok: false, reason: cls, message: msg };
    }

    let actualSize;
    let actualSha;
    try {
      actualSize = this._statFile(destPath).size;
      actualSha = this._sha256(destPath);
    } catch (err) {
      this.safeRemove(destPath);
      return { ok: false, reason: 'io', message: '读取临时安装包失败：' + (err && (err.message || err.code)) };
    }

    if (expectedSize != null && actualSize !== expectedSize) {
      this.safeRemove(destPath);
      return { ok: false, reason: 'size-mismatch', message: '复制后安装包大小与清单不一致，已丢弃' };
    }
    if (expectedSha && String(actualSha).toLowerCase() !== String(expectedSha).toLowerCase()) {
      this.safeRemove(destPath);
      return {
        ok: false,
        reason: 'hash-mismatch',
        message: '安装包校验失败（SHA-256 不一致），文件可能已损坏，已终止更新',
      };
    }

    return { ok: true, tempPath: destPath };
  }

  /* ---------------- v1.5：远程更新源（拉清单 / 下载安装包） ---------------- */

  /** 读取「自动更新检查」开关：默认开启，仅显式关闭时跳过检查 */
  isAutoCheckEnabled() {
    if (!this.settings || typeof this.settings.get !== 'function') return true;
    try {
      return this.settings.get('updateCheckEnabled') !== false;
    } catch (_) {
      return true;
    }
  }

  /**
   * v1.5.8：读取生效的远程清单地址。
   * 配置为本地目录时返回空串（走目录源逻辑）；未配置 / 值非法时回退内置官方默认源。
   */
  resolveManifestUrl() {
    const src = this.resolveSource();
    return src.kind === 'remote' ? src.url : '';
  }

  /** 当前更新源是否仍在用内置默认值（界面据此提示「未修改」） */
  isUsingDefaultSource() {
    return this.resolveSource().from === 'default';
  }

  /** 拉取文本：跟随有限次重定向、带超时与体积上限，失败即 reject（不外泄给用户） */
  fetchText(url, options) {
    if (this._fetchText) return this._fetchText(url, options);
    const opts = options || {};
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : MANIFEST_TIMEOUT_MS;
    const maxBytes = Number(opts.maxSize) > 0 ? Number(opts.maxSize) : MANIFEST_MAX_BYTES;
    const startLeft = Number.isFinite(Number(opts.redirects)) && Number(opts.redirects) >= 0 ? Number(opts.redirects) : MAX_REDIRECTS;
    return new Promise((resolve, reject) => {
      const go = (target, left) => {
        let settled = false;
        let killer = null;
        const dropTimer = () => { if (killer) { clearTimeout(killer); killer = null; } };
        const ok = (text) => { if (settled) return; settled = true; dropTimer(); resolve(text); };
        const bad = (err) => { if (settled) return; settled = true; dropTimer(); reject(err); };
        const onResponse = (res) => {
          const code = Number(res.statusCode) || 0;
          const location = res.headers && res.headers.location ? String(res.headers.location) : '';
          if (code >= 300 && code < 400 && location) {
            res.resume();
            if (left <= 0) {
              bad(makeError('too-many-redirects', '重定向次数过多'));
              return;
            }
            let next = '';
            try {
              next = new URL(location, target).toString();
            } catch (_) {
              bad(makeError('bad-redirect', '重定向地址非法'));
              return;
            }
            go(next, left - 1);
            return;
          }
          if (code !== 200) {
            res.resume();
            bad(makeError('http-' + code, 'HTTP ' + code));
            return;
          }
          const chunks = [];
          let total = 0;
          let over = false;
          res.on('data', (chunk) => {
            total += chunk.length;
            if (killer) { clearTimeout(killer); killer = setTimeout(killerFire, timeoutMs); }
            if (total > maxBytes) {
              over = true;
              try { res.destroy(); } catch (_) { /* ignore */ }
              return;
            }
            chunks.push(chunk);
          });
          res.on('error', (err) => bad(err));
          res.on('close', () => {
            if (over) bad(makeError('too-large', '清单内容过大'));
          });
          res.on('end', () => {
            if (over) return;
            ok(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, ''));
          });
        };
        const killerFire = () => bad(makeError('timeout', '请求超时'));
        const headers = { 'User-Agent': 'desktop-float-lyrics', Accept: 'application/json, text/plain, */*' };
        const tr = pickTransport(target);
        if (tr.kind === 'net') {
          // Electron net：重定向交给 Chromium（GitHub 的 releases/latest 是 302），超时用定时器兜住
          let req = null;
          killer = setTimeout(killerFire, timeoutMs);
          try {
            req = tr.mod.request({ method: 'GET', url: target, redirect: 'follow', headers }, onResponse);
          } catch (err) {
            bad(err);
            return;
          }
          req.on('error', (err) => bad(err));
          req.on('abort', () => bad(makeError('aborted', '请求已中止')));
          req.end();
          return;
        }
        const req = tr.mod.get(target, { timeout: timeoutMs, headers }, onResponse);
        req.setTimeout(timeoutMs, () => { try { req.destroy(makeError('timeout', '请求超时')); } catch (_) { /* ignore */ } });
        req.on('error', (err) => bad(err));
      };
      go(url, startLeft);
    });
  }

  /**
   * 流式下载文件到 destPath，边写边算 SHA-256。
   * v1.5.8：HTTP 非 200 / 停滞 / 总超时 / 超出或不足清单声明大小时，**默认保留半截文件**
   * （opts.keepPartial === false 或 opts.abortBox.aborted 时才删除），并把已下字节数带进错误对象，
   * 供调用方给出「网络停滞中断 / 文件大小校验不匹配」两类可定位文案。
   */
  downloadFile(url, destPath, options) {
    if (this._downloadFile) return this._downloadFile(url, destPath, options);
    const opts = options || {};
    const expectedSize = Number(opts.expectedSize) > 0 ? Number(opts.expectedSize) : 0;
    // v1.6.1：断点续传起点（已落盘字节数）。>0 时以 Range 请求续传、写流改为追加
    const resumeFrom = Number(opts.resumeFrom) > 0 ? Math.floor(Number(opts.resumeFrom)) : 0;
    const stallMs = Number(opts.stallMs) > 0 ? Number(opts.stallMs) : DOWNLOAD_STALL_MS;
    // v1.6.1：总时长按体积给足（未显式传入时用体积推算，0 体积回落到 60 分钟下限）
    const totalMs = Number(opts.totalTimeoutMs) > 0 ? Number(opts.totalTimeoutMs) : resolveTotalTimeout(expectedSize);
    const startLeft = Number.isFinite(Number(opts.redirects)) && Number(opts.redirects) >= 0 ? Number(opts.redirects) : MAX_REDIRECTS;
    const keepPartial = opts.keepPartial !== false;
    return new Promise((resolve, reject) => {
      let settled = false;
      // v1.6.1：bytes 以断点基数起算，进度条因此连续；SHA-256 改为下完后整体重算（见 finish），
      // 续传时增量哈希覆盖不到前半段，不重算就保不住校验强度。
      let bytes = resumeFrom;
      let req = null;
      let out = null;
      let totalTimer = null;
      let stallTimer = null;

      const clearTimers = () => {
        if (totalTimer) { clearTimeout(totalTimer); totalTimer = null; }
        if (stallTimer) { clearTimeout(stallTimer); stallTimer = null; }
      };
      const dropPartial = () => {
        try { if (out) out.destroy(); } catch (_) { /* ignore */ }
      };
      // 取消（用户关闭 App）不留残件；校验类失败按用户要求保留，供【重试】复用与定位
      const discardFile = () => {
        try { fs.rmSync(destPath, { force: true }); } catch (_) { /* ignore */ }
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimers();
        try { if (req) req.destroy(); } catch (_) { /* ignore */ }
        dropPartial();
        // v1.9.0（F4）：退出 App（aborted）也保留残件与 .part.json——下次开窗才能提示
        // 「上次下载未完成，已下 XX MB，可继续」并断点续传。只有显式 keepPartial=false 才整件删除。
        if (!keepPartial) discardFile();
        else if (fs.existsSync(destPath)) err.keptPath = destPath;
        err.bytes = bytes;
        err.expectedSize = expectedSize;
        reject(err);
      };
      const kickStall = () => {
        if (stallTimer) clearTimeout(stallTimer);
        stallTimer = setTimeout(() => fail(makeError('stalled', '下载长时间无数据')), stallMs);
      };
      if (opts.abortBox && typeof opts.abortBox === 'object') {
        opts.abortBox.abort = () => {
          if (settled) return;
          opts.abortBox.aborted = true;
          fail(makeError('aborted', '下载已取消'));
        };
      }

      const go = (target, left) => {
        if (!totalTimer) totalTimer = setTimeout(() => fail(makeError('timeout', '下载超时')), totalMs);
        kickStall();
        // v1.5.8 修订：传输层交给 pickTransport（Electron net 会跟随系统代理，Node 为直连），
        // 下面的响应处理两条通道共用，停滞与总超时仍由 kickStall / totalTimer 控制，语义不变。
        const onResponse = (res) => {
          const code = Number(res.statusCode) || 0;
          const location = res.headers && res.headers.location ? String(res.headers.location) : '';
          if (code >= 300 && code < 400 && location) {
            res.resume();
            if (left <= 0) {
              fail(makeError('too-many-redirects', '重定向次数过多'));
              return;
            }
            let next = '';
            try {
              next = new URL(location, target).toString();
            } catch (_) {
              fail(makeError('bad-redirect', '重定向地址非法'));
              return;
            }
            go(next, left - 1);
            return;
          }
          // v1.6.1：续传语义——206 必须落在请求的起点上；200 说明服务端不支持 Range，只能从头写
          if (code === 416) {
            res.resume();
            fail(makeError('already-complete', '断点已到文件末尾'));
            return;
          }
          if (code !== 200 && code !== 206) {
            res.resume();
            fail(makeError('http-' + code, 'HTTP ' + code));
            return;
          }
          let append = false;
          if (code === 206) {
            const cr = String((res.headers && res.headers['content-range']) || '');
            const startAt = /bytes\s+(\d+)-/.exec(cr);
            const start = startAt ? Number(startAt[1]) : -1;
            if (resumeFrom <= 0 || start < 0 || start !== resumeFrom) {
              // 起点与请求不一致：丢弃本次响应重下，绝不把错位字节接到残件后面
              res.resume();
              fail(makeError('range-mismatch', '断点起点与请求不一致'));
              return;
            }
            append = true;
            bytes = resumeFrom;
          } else if (resumeFrom > 0) {
            // 服务端忽略 Range：截断残件从 0 重写，行为与 v1.6.0 完全等价
            bytes = 0;
            try { fs.truncateSync(destPath, 0); } catch (_) { /* ignore */ }
          }
          out = fs.createWriteStream(destPath, { flags: append ? 'a' : 'w' });
          out.on('error', (err) => fail(err));
          res.on('data', (chunk) => {
            bytes += chunk.length;
            kickStall();
            if (typeof opts.onProgress === 'function') {
              try { opts.onProgress(bytes); } catch (_) { /* ignore */ }
            }
            if (expectedSize > 0 && bytes > expectedSize) {
              res.destroy();
              fail(makeError('size-mismatch', '下载内容超过清单声明的大小'));
              return;
            }
          });
          res.on('error', (err) => fail(err));
          res.on('close', () => {
            if (!settled && expectedSize > 0 && bytes !== expectedSize) {
              fail(makeError('size-mismatch', '下载中断，大小与清单不一致'));
            }
          });
          // 响应体必须真正落盘；计数与哈希在上面随 data 事件同步完成
          res.pipe(out);
          const finish = () => {
            if (settled) return;
            if (expectedSize > 0 && bytes !== expectedSize) {
              fail(makeError('size-mismatch', '下载大小与清单不一致'));
              return;
            }
            settled = true;
            clearTimers();
            // v1.6.1：续传后的文件由整体重算兜底，增量哈希无法覆盖前半段
            resolve({ size: bytes, sha256: sha256File(destPath), destPath });
          };
          res.on('end', () => {
            if (settled) return;
            if (out.writableFinished || out.finished) finish();
            else out.once('finish', finish);
          });
        };
        const headers = { 'User-Agent': 'desktop-float-lyrics' };
        // v1.6.1：断点续传请求头。服务端不支持 Range 时按 200 处理并自动从头重下
        if (resumeFrom > 0) headers.Range = 'bytes=' + resumeFrom + '-';
        const tr = pickTransport(target);
        if (tr.kind === 'net') {
          // net 通道没有 socket 级 timeout 可用，停滞判定完全靠上面的 kickStall 定时器
          let nreq = null;
          try {
            nreq = tr.mod.request({ method: 'GET', url: target, redirect: 'follow', headers }, onResponse);
          } catch (err) {
            fail(err);
            return;
          }
          req = nreq;
          nreq.on('error', (err) => fail(err));
          nreq.on('abort', () => fail(makeError('aborted', '下载已中止')));
          nreq.end();
          return;
        }
        req = tr.mod.get(target, { timeout: stallMs, headers }, onResponse);
        req.setTimeout(stallMs, () => req.destroy(makeError('stalled', '下载停滞')));
        req.on('error', (err) => fail(err));
      };

      go(url, startLeft);
    });
  }

  /** 从远程地址拉取并校验 version.json；任何网络与格式问题都归一为可定位的失败结果（不抛出） */
  readManifestRemote(manifestUrl, options) {
    const opts = options || {};
    const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : MANIFEST_TIMEOUT_MS;
    const url = String(manifestUrl || '').trim();
    if (!isHttpUrl(url)) {
      return Promise.resolve({ ok: false, reason: 'no-source-url', message: '更新源地址不是合法的 http/https 地址' });
    }
    // v1.5.8 修订（用户 17:51 截图）：GitHub 直连存在抖动，原先清单请求一次失败就终止整个检查。
    // 现对「连接层」失败自动重试至多 MANIFEST_MAX_RETRIES 次；HTTP 状态码 / JSON 解析 / 字段缺失 /
    // 体积超限一律不重试（重试没有意义，只会拖慢报错）。
    const fetchWithRetry = (attemptLeft) => this.fetchText(url, { timeoutMs }).catch((err) => {
      const cls = classifyFetchError(err);
      if (attemptLeft <= 0 || MANIFEST_RETRYABLE_REASONS.indexOf(cls.reason) < 0) throw err;
      return delay(MANIFEST_RETRY_DELAY_MS).then(() => fetchWithRetry(attemptLeft - 1));
    });
    return fetchWithRetry(MANIFEST_MAX_RETRIES)
      .then((raw) => {
        let manifest;
        try {
          manifest = JSON.parse(String(raw).replace(/^\uFEFF/, ''));
        } catch (_) {
          return { ok: false, reason: 'manifest-parse', message: '远程 version.json 不是合法的 JSON，无法解析' };
        }
        if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
          return { ok: false, reason: 'manifest-invalid', message: '远程 version.json 结构非法（应为对象）' };
        }
        for (const key of REQUIRED_FIELDS) {
          if (manifest[key] === undefined || manifest[key] === null || manifest[key] === '') {
            return { ok: false, reason: 'manifest-invalid', message: 'version.json 缺少必填字段：' + key };
          }
        }
        const size = Number(manifest.fileSize);
        if (!Number.isFinite(size) || size < 0) {
          return { ok: false, reason: 'manifest-invalid', message: 'version.json 的 fileSize 非法' };
        }
        return { ok: true, manifest, url };
      })
      .catch((err) => {
        // v1.5.8：细分远程失败原因（DNS / 连接被拒 / 超时 / HTTP 状态码 / 证书 / 体积超限）
        const cls = classifyFetchError(err);
        return { ok: false, reason: cls.reason, message: cls.message };
      });
  }

  /**
   * v1.8.4：多源清单——官方与首个国内镜像同时开跑，先拿到合法清单的源胜出；
   * 两个都失败再按顺序试其余镜像。每个目标的失败只影响它自己。
   */
  readManifestAny(targets) {
    const list = (Array.isArray(targets) ? targets : []).filter((t) => t && isHttpUrl(t.url));
    if (!list.length) {
      return Promise.resolve({ ok: false, reason: 'no-source-url', message: '没有可用的更新源地址' });
    }
    const tried = [];
    const attempt = (t) => {
      const t0 = Date.now();
      return this.readManifestRemote(t.url, { timeoutMs: t.timeoutMs }).then((res) => {
        tried.push({ name: t.name, ms: Date.now() - t0, ok: !!(res && res.ok), reason: (res && res.reason) || '' });
        return res;
      });
    };
    const decorate = (res, t) =>
      Object.assign({}, res, {
        url: (res && res.url) || t.url,
        sourceName: t.name,
        sourceLabel: t.label || updateSources.sourceLabel(t.name),
        sourceUrl: t.url,
        tried: tried.slice(),
      });
    const first = list.slice(0, 3);
    const rest = list.slice(3);
    const race = new Promise((resolve) => {
      let pending = first.length;
      let settled = false;
      first.forEach((t) => {
        attempt(t).then((res) => {
          if (res && res.ok && !settled) {
            settled = true;
            resolve({ res, t });
            return;
          }
          pending -= 1;
          if (pending === 0 && !settled) {
            settled = true;
            resolve(null);
          }
        });
      });
    });
    return race.then((win) => {
      if (win) return decorate(win.res, win.t);
      let chain = Promise.resolve(null);
      rest.forEach((t) => {
        chain = chain.then((found) => {
          if (found) return found;
          return attempt(t).then((res) => (res && res.ok ? { res, t } : null));
        });
      });
      return chain.then((found) => {
        if (found) return decorate(found.res, found.t);
        const failed = tried.filter((x) => !x.ok);
        const last = failed.length ? failed[failed.length - 1] : {};
        const names = tried
          .map((x) => updateSources.sourceLabel(x.name) + (x.ok ? '(成功)' : '(' + (x.reason || '失败') + ')'))
          .join('、');
        return {
          ok: false,
          reason: last.reason || 'remote-timeout',
          message: '所有更新源都不可用：' + names,
          tried: tried.slice(),
        };
      });
    });
  }

  /** 清单结果 → 检查信息（保留 v1.5.8–v1.6.6 全部字段，另标来源） */
  _manifestInfo(res, manifestUrl, extra) {
    const currentVersion = this.getCurrentVersion();
    const mode = this.getMode();
    const ex = extra || {};
    const base = {
      currentVersion,
      mode,
      // 注意：镜像与官方同为远程源，sourceKind 必须是 'remote'——main.js 据此决定是否走增量
      sourceKind: 'remote',
      sourceUrl: manifestUrl,
      sourceName: ex.sourceName || 'official',
      sourceLabel: ex.sourceLabel || updateSources.OFFICIAL_LABEL,
      triedSources: ex.triedSources || [],
    };
    if (!res || !res.ok) {
      return Object.assign({ ok: false }, base, {
        reason: (res && res.reason) || 'remote-network',
        message: (res && res.message) || '无法从更新源获取版本信息',
      });
    }
    const manifest = res.manifest;
    // v1.6.1：留一份最近清单，供界面【复制下载链接】取当前版本的下载地址
    this.lastManifest = manifest;
    // v1.8.7 M15：记住这份清单实际来自哪个源（镜像竞速胜出时是镜像 URL），复制链接按它拼
    this.lastSourceUrl = manifestUrl;
    const latestVersion = String(manifest.version).trim();
    const cmp = compareVersions(latestVersion, currentVersion);
    const hasUpdate = cmp > 0 || (manifest.notifyOnMismatch === true && cmp !== 0);
    // v1.8.8（N7）：notifyOnMismatch 触发的提示属「版本不一致」语义，界面据此换文案
    const mismatch = manifest.notifyOnMismatch === true && cmp !== 0;
    const info = Object.assign({ ok: true, hasUpdate, mismatch }, base, {
      latestVersion,
      summary: pickSummary(manifest),
      changelog: String(manifest.changelog || ''),
      setupPath: String(manifest.setupPath || ''),
      fileSize: Number(manifest.fileSize),
      sha256: String(manifest.sha256 || ''),
      // v1.6.6：界面据此提示「本次可增量」（旧清单没有这些字段，一律按全量展示）
      packSize: Number(manifest.packSize) || 0,
      packPath: String(manifest.packPath || ''),
      fullOnly: manifest.fullOnly === true,
      runtimeBase: String(manifest.runtimeBase || ''),
      manifest,
    });
    if (mode === 'portable') {
      info.portablePath = manifest.portablePath ? String(manifest.portablePath) : '';
      info.portableSize = manifest.portableSize != null ? Number(manifest.portableSize) : null;
      info.portableSha256 = manifest.portableSha256 ? String(manifest.portableSha256) : '';
    }
    return info;
  }

  /** 检查远程更新源（只读，不下载） */
  checkRemote(manifestUrl) {
    return this.readManifestRemote(manifestUrl).then((res) => this._manifestInfo(res, manifestUrl, {}));
  }

  /**
   * v1.8.4：内置官方源的真实用户路径——官方与国内镜像竞速，失败按序回退。
   * 开发者调试通道（UPDATE_SOURCE_URL）仍走单源，保证用例与排障可控。
   */
  checkRemoteAny(officialUrl, from) {
    // 只有「内置默认源」才启用多源；开发者注入源与其它来源保持单源，行为与改造前完全一致
    if (from !== 'default') return this.checkRemote(officialUrl);
    const targets = updateSources.buildManifestTargets(officialUrl, {
      officialTimeoutMs: MANIFEST_TIMEOUT_MS,
      mirrorTimeoutMs: MIRROR_TIMEOUT_MS,
    });
    if (targets.length <= 1) return this.checkRemote(officialUrl);
    return this.readManifestAny(targets).then((res) =>
      this._manifestInfo(res, (res && res.url) || officialUrl, {
        sourceName: (res && res.sourceName) || 'official',
        sourceLabel: (res && res.sourceLabel) || updateSources.OFFICIAL_LABEL,
        triedSources: (res && res.tried) || [],
      })
    );
  }

  /**
   * 统一检查入口：按「生效更新源」分派远程清单或本地目录清单。
   * v1.5.8：未配置任何更新源时不再回退到本地目录，而是用内置官方默认源，保证开箱即可检查更新。
   */
  checkAuto() {
    const src = this.resolveSource();
    if (src.kind === 'remote') return this.checkRemoteAny(src.url, src.from);
    return Promise.resolve(this.check(src.dir));
  }

  /**
   * v1.6.1：把当前清单里的安装包下载地址交给界面（【复制下载链接】手动兜底）——慢网用户可把
   * 链接丢进浏览器 / 下载器续传，不受本程序总时长与重试次数约束。取不到清单时返回空串。
   */
  getDownloadUrl(kind) {
    const m = this.lastManifest;
    if (!m || typeof m !== 'object') return '';
    const isPortable = kind === 'portable';
    const direct = String((isPortable ? m.portableDownloadUrl : m.downloadUrl) || '').trim();
    const ref = direct || (isPortable ? m.portablePath || m.setupPath : m.setupPath);
    // v1.8.7 M15：按「本次生效源」拼下载地址（末次清单来自镜像时用镜像前缀），回退到配置源
    const url = resolvePackageUrl(this.lastSourceUrl || this.resolveManifestUrl(), ref);
    return url || direct || '';
  }

  /**
   * v1.9.0（F2）：递归删目录并给足重试。Windows 上杀软/索引器偶发占用会让 rmSync 抛
   * EBUSY/EPERM/ENOTEMPTY，单次失败不足以判定「清不掉」。
   * @returns {boolean} 目录是否已不存在
   */
  removeDirHard(dir) {
    if (!dir) return true;
    for (let i = 0; i < 3; i += 1) {
      try {
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
        return true;
      } catch (_) {
        try {
          fs.rmdirSync(dir, { recursive: true });
          return true;
        } catch (__) {
          /* 下一轮再试 */
        }
      }
    }
    try {
      return !fs.existsSync(dir);
    } catch (_) {
      return false;
    }
  }

  /**
   * v1.9.0（F4）：找 App 退出时保留下来的半截安装包（.part.json + 同名残件）。
   * 更新窗开窗据此提示「上次下载未完成，已下 XX MB」，点【继续下载】即断点续传。
   */
  findPendingResume(appVersion) {
    const current = String(appVersion || '').trim();
    // v1.9.2（F7）：版本比较——残件目标版本 ≤ 当前版本即视为过期
    const cmpVer = (a, b) => {
      const pa = String(a || '').split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
      const pb = String(b || '').split(/[.+-]/).map((x) => parseInt(x, 10) || 0);
      for (let i = 0; i < 3; i += 1) {
        const d = (pa[i] || 0) - (pb[i] || 0);
        if (d !== 0) return d > 0 ? 1 : -1;
      }
      return 0;
    };
    try {
      const names = fs.readdirSync(this.tempRoot);
      let best = null;
      for (const n of names) {
        if (!/\.part\.json$/i.test(n)) continue;
        const sidecar = path.join(this.tempRoot, n);
        let meta = null;
        try {
          meta = JSON.parse(fs.readFileSync(sidecar, 'utf8'));
        } catch (_) {
          continue;
        }
        const file = sidecar.slice(0, -'.part.json'.length);
        let size = 0;
        try {
          size = fs.statSync(file).size;
        } catch (_) {
          continue;
        }
        const total = Number(meta && meta.expectedSize) || 0;
        const ver = String((meta && meta.version) || '');
        if (!(size > 0) || !(total > size)) continue;
        // v1.9.2（F7）：残件版本 ≤ 当前版本 = 早已装过/过期，留着只会每次启动误报
        // 「上次下载未完成」。连同名 sidecar 一起清掉，不再参与提示。
        if (current && ver && cmpVer(ver, current) <= 0) {
          this.safeRemove(file);
          this.safeRemove(sidecar);
          continue;
        }
        if (!best || size > best.loaded) {
          best = {
            ok: true,
            fileName: path.basename(file),
            loaded: size,
            total,
            version: ver,
            updatedAt: Number((meta && meta.updatedAt) || 0),
            path: file,
          };
        }
      }
      return best || { ok: false };
    } catch (_) {
      return { ok: false };
    }
  }

  /** v1.6.1：读取断点 sidecar，判定残件能否接着下（版本与声明大小都对上才算数） */
  readResumePoint(destPath, version, expectedSize) {
    const size = Number(expectedSize) > 0 ? Number(expectedSize) : 0;
    if (!size) return 0;
    let meta = null;
    try {
      meta = JSON.parse(fs.readFileSync(destPath + '.part.json', 'utf8'));
    } catch (_) {
      return 0;
    }
    if (!meta || typeof meta !== 'object') return 0;
    if (String(meta.version || '') !== String(version || '')) return 0;
    if (Number(meta.expectedSize) !== size) return 0;
    let bytes = 0;
    try {
      bytes = fs.statSync(destPath).size;
    } catch (_) {
      return 0;
    }
    if (!(bytes > 0) || bytes >= size) return 0;
    return bytes;
  }

  /** 下载前磁盘空间预检；取不到统计信息时跳过，不阻断正常流程 */
  assertFreeSpace(needBytes) {
    const need = Number(needBytes) > 0 ? Number(needBytes) : 0;
    if (!need) return;
    let st = null;
    try {
      if (typeof fs.statfsSync === 'function') st = fs.statfsSync(this.tempRoot);
    } catch (_) {
      return;
    }
    if (!st || st.bavail == null || st.bsize == null) return;
    const free = Number(st.bavail) * Number(st.bsize);
    if (!Number.isFinite(free)) return;
    if (free < need + DOWNLOAD_SPACE_MARGIN) {
      throw makeError('ENOSPC', '临时目录可用空间不足，无法下载安装包');
    }
  }

  /**
   * v1.5.8：清理 tempRoot 内的历史保留件，只保留最近 KEEP_FAILED_PACKAGES 件安装包临时件。
   * 开始新下载前调用，既满足「校验失败保留临时文件」，又不会让临时目录无限膨胀。
   * 助手脚本 .ps1 不在清理范围（命名同样带 dfl- 前缀，按扩展名排除）。
   */
  pruneKeptPackages(keepPath) {
    let names;
    try {
      names = fs.readdirSync(this.tempRoot);
    } catch (_) {
      return [];
    }
    const keep = keepPath ? path.resolve(keepPath) : '';
    const pkgs = names
      .filter((n) => {
        if (/\.ps1$/i.test(n)) return false;
        // v1.6.1：断点 sidecar 不是包体，不能被当作临时件清掉
        if (/\.part\.json$/i.test(n)) return false;
        return PACKAGE_PREFIXES.some((p) => n.indexOf(p) === 0);
      })
      .filter((n) => !keep || path.resolve(path.join(this.tempRoot, n)) !== keep);
    if (pkgs.length <= KEEP_FAILED_PACKAGES) return [];
    const sorted = pkgs.slice().sort((a, b) => packageStamp(this.tempRoot, b) - packageStamp(this.tempRoot, a));
    const removed = [];
    for (const name of sorted.slice(KEEP_FAILED_PACKAGES)) {
      try {
        fs.rmSync(path.join(this.tempRoot, name), { force: true });
        removed.push(name);
      } catch (_) {
        /* ignore */
      }
    }
    return removed;
  }

  /**
   * v1.8.5：清理陈旧事务件——staging 壳（dfl-pack-<ver>/）与超过 7 天的断点 sidecar 及其残件。
   * 现场实测 tempRoot 残留 3 个增量 zip、3 个 pack-*.json 与 1 个空 staging 壳（pruneKeptPackages 只认全量前缀）。
   */
  pruneStaleArtifacts() {
    let names;
    try {
      names = fs.readdirSync(this.tempRoot);
    } catch (_) {
      return [];
    }
    const removed = [];
    const STALE_MS = 7 * 24 * 60 * 60 * 1000;
    const now = Date.now();
    for (const n of names) {
      const p = path.join(this.tempRoot, n);
      try {
        const st = fs.statSync(p);
        if (st.isDirectory() && n.indexOf('dfl-pack-') === 0) {
          fs.rmSync(p, { recursive: true, force: true });
          removed.push(n);
          continue;
        }
        if (/\.part\.json$/i.test(n) && now - st.mtimeMs > STALE_MS) {
          const base = p.slice(0, -'.part.json'.length);
          try {
            fs.rmSync(base, { force: true });
          } catch (_) {
            /* ignore */
          }
          fs.rmSync(p, { force: true });
          removed.push(n);
        }
      } catch (_) {
        /* ignore */
      }
    }
    return removed;
  }

  /**
   * v1.6.1：带断点续传的下载。
   * 与 v1.6.0 的差别：整个会话复用同一个临时件路径（不再每次尝试换名），失败后下一次尝试
   * 带上 Range 从已落盘字节续传；只有无法续传的情形（残件超过声明大小、续传区间错位）才
   * 丢弃重下。停滞 / 超时型失败放宽到 DOWNLOAD_RESUME_MAX_RETRIES 次——每次重试都在前进，
   * 慢网因此不会「下到一半作废」。
   */
  downloadPackage(url, kind, fileName, expectedSize, onProgress, opts) {
    const o = opts || {};
    const rawMaxRetries = Number(o.maxRetries);
    const explicitRetries = Number.isFinite(rawMaxRetries) && rawMaxRetries >= 0;
    const maxRetries = explicitRetries ? rawMaxRetries : DOWNLOAD_MAX_RETRIES;
    // v1.6.1：未显式指定重试次数时，可续传类失败用放宽后的 10 次；
    // 显式传参（含 0 = 不重试）一律尊重，既有用例与调用方的意图不被改写。
    const resumeMaxRetries = explicitRetries ? maxRetries : DOWNLOAD_RESUME_MAX_RETRIES;
    const size = Number.isFinite(Number(expectedSize)) && Number(expectedSize) > 0 ? Number(expectedSize) : 0;
    // v1.6.1：固定名（不掺时间戳），跨 App 重启才能认回同一个残件继续下
    const destPath = path.join(this.tempRoot, `dfl-${kind}-${fileName}`);
    let attempt = 0;
    // v1.6.1：重试预算。基础为 maxRetries，每次「有进展」加 1，上限 resumeMaxRetries（默认 10）
    let budget = maxRetries;
    let resumeFrom = Number(o.resumeFrom) > 0 ? Math.floor(Number(o.resumeFrom)) : 0;
    let lastSidecarAt = 0;

    const readSize = () => {
      try {
        return fs.statSync(destPath).size;
      } catch (_) {
        return 0;
      }
    };
    // 断点信息落盘（sidecar）：2 秒节流，只在「残件小于声明大小」时写，供跨 App 重启续传
    const saveSidecar = () => {
      const now = Date.now();
      if (now - lastSidecarAt < 2000) return;
      lastSidecarAt = now;
      const bytesNow = readSize();
      if (!(bytesNow > 0) || (size > 0 && bytesNow >= size)) return;
      try {
        fs.writeFileSync(
          destPath + '.part.json',
          JSON.stringify({
            version: String(o.version || ''),
            expectedSize: size,
            bytes: bytesNow,
            fileName,
            updatedAt: new Date().toISOString(),
          }),
          'utf8'
        );
      } catch (_) {
        /* ignore */
      }
    };

    const once = () =>
      this.downloadFile(url, destPath, {
        expectedSize: size,
        stallMs: o.stallMs,
        totalTimeoutMs: resolveTotalTimeout(size),
        keepPartial: true,
        resumeFrom,
        abortBox: o.abortBox,
        onProgress:
          typeof onProgress === 'function'
            ? (loaded) => {
                saveSidecar();
                try {
                  onProgress({ loaded, total: size, fileName, attempt, maxRetries });
                } catch (_) {
                  /* ignore */
                }
              }
            : () => saveSidecar(),
      })
        .then((res) => ({ ok: true, res, destPath, attempt }))
        .catch((err) => ({ ok: false, err, destPath, attempt }));

    // 失败后确定下一次的起点：以实际落盘字节为准，残件过大或区间错位则从头来
    const nextResumePoint = (code) => {
      const bytesNow = readSize();
      if (size > 0 && bytesNow >= size) return 0;
      if (bytesNow <= 0) return 0;
      if (code === 'range-mismatch') return 0;
      return bytesNow;
    };

    const runNext = () =>
      once().then((r) => {
        if (r.ok) return r;
        const code = r.err && r.err.code ? String(r.err.code) : 'network';
        if (code === 'aborted') return r;
        // 416：残件已到声明大小，交给上层做大小与 SHA-256 校验，不再重复下载
        if (code === 'already-complete') {
          const bytesNow = readSize();
          if (size > 0 && bytesNow === size) {
            return { ok: true, res: { size: bytesNow, sha256: sha256File(destPath), destPath }, destPath, attempt };
          }
        }
        // v1.6.1：网络中断类同样可续传重试——慢网在真实链路上就是「连续几秒没数据然后连接被重置」，
        // 不把 ECONNRESET / EPIPE / Electron net::ERR_* 纳进来，等于「断一次就失败」。
        const netCut =
          code === 'network' ||
          /^(ECONNRESET|ECONNABORTED|EPIPE|ETIMEDOUT|ENETDOWN|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN)$/.test(code) ||
          /net::ERR_(CONNECTION_RESET|CONNECTION_CLOSED|NETWORK_IO_FAILED|NETWORK_CHANGED|TIMED_OUT|SOCKET_TIMEOUT)/.test(
            String((r.err && r.err.message) || '')
          );
        const retryable =
          code === 'stalled' || code === 'size-mismatch' || code === 'range-mismatch' || code === 'timeout' || netCut;
        if (!retryable) return r;
        // v1.6.1：「中途断开」与停滞本质相同（残件还能续），一律放宽到 10 次；
        // 只有残件已超过声明大小（重复下载也不会变好）与续传区间错位仍按 3 次收口。
        const bytesNow = readSize();
        // 本次尝试实际收到的字节（含尚未落盘的缓冲，见 downloadFile 的 err.bytes）
        const received = Number(r.err && r.err.bytes) || 0;
        const overSized = code === 'size-mismatch' && size > 0 && bytesNow > size;
        const resumable = code === 'stalled' || code === 'timeout' || code === 'size-mismatch' || netCut;
        // v1.6.1：重试预算随「有进展」增长——推进一次就多给一次机会（上限 10），原地打转仍按 3 次收口。
        // 这样慢网连续抖动也能续完，而服务器真的不回数据时不会白等 10 轮。
        const progressed = received > resumeFrom || bytesNow > resumeFrom;
        if (!overSized && progressed && budget < resumeMaxRetries) budget += 1;
        if (attempt >= budget) return r;
        resumeFrom = nextResumePoint(code);
        if (resumeFrom <= 0) this.safeRemove(destPath);
        attempt += 1;
        if (typeof onProgress === 'function') {
          try {
            onProgress({
              stage: 'retry',
              attempt,
              maxRetries: budget,
              reason: code,
              loaded: resumeFrom,
              total: size,
              fileName,
            });
          } catch (_) {
            /* ignore */
          }
        }
        return delay(DOWNLOAD_RETRY_DELAY_MS).then(runNext);
      });

    return runNext();
  }

  /**
   * v1.8.4：按候选源依次下载（镜像优先、官方兜底）。
   * 一个源失败（网络类 / HTTP 类）就换下一个，残件与 `.part.json` 保留，换源后从已落盘字节续传；
   * 用户取消与磁盘类错误（ENOSPC / EACCES / EPERM / EBUSY）不换源——换源也解决不了。
   */
  _downloadFromCandidates(candidates, kind, fileName, expectedSize, onProgress, opts) {
    const o = opts || {};
    const list = (Array.isArray(candidates) ? candidates : []).filter((c) => c && isHttpUrl(c.url));
    if (!list.length) {
      return Promise.resolve({ ok: false, reason: 'missing-url', message: '更新清单未提供可下载的安装包地址' });
    }
    const tried = [];
    const runAt = (index, resumeFrom) => {
      const cand = list[index];
      const t0 = Date.now();
      return this.downloadPackage(cand.url, kind, fileName, expectedSize, onProgress, {
        maxRetries: o.maxRetries,
        stallMs: o.stallMs,
        totalTimeoutMs: o.totalTimeoutMs,
        abortBox: o.abortBox,
        resumeFrom,
        version: o.version,
      }).then((r) => {
        const code = r && r.ok ? 'ok' : String((r && r.err && r.err.code) || 'network');
        tried.push({ name: cand.name, code, ms: Date.now() - t0 });
        if (r && r.ok) {
          return Object.assign({}, r, {
            sourceName: cand.name,
            sourceLabel: cand.label || updateSources.sourceLabel(cand.name),
            url: cand.url,
            triedSources: tried.slice(),
          });
        }
        const fatal = code === 'aborted' || /^(ENOSPC|EACCES|EPERM|EBUSY)$/.test(code);
        if (fatal || index + 1 >= list.length) {
          // v1.8.4：把所有尝试过的源与各自的失败码带上，界面与日志能直接看出卡在哪条路
          const triedTxt =
            tried.length > 1
              ? '（已尝试：' + tried.map((x) => updateSources.sourceLabel(x.name) + '：' + x.code).join('、') + '）'
              : '';
          return Object.assign({}, r, {
            sourceName: cand.name,
            url: cand.url,
            triedSources: tried.slice(),
            message: String((r && r.message) || '下载安装包失败') + triedTxt,
          });
        }
        // 换下一个源：以当前残件字节为新起点（各源内容一致，最终仍由 SHA-256 兜底）
        let nextResume = 0;
        try {
          nextResume = typeof o.resumePoint === 'function' ? Number(o.resumePoint()) || 0 : 0;
        } catch (_) {
          nextResume = 0;
        }
        return delay(300).then(() => runAt(index + 1, nextResume));
      });
    };
    return runAt(0, Number(o.resumeFrom) > 0 ? Number(o.resumeFrom) : 0);
  }

  /**
   * v1.8.5：全部候选同时竞速（镜像 8 s / 官方 25 s），先拿到合法文本的胜出；
   * 每个镜像给 1 次网络类重试，官方不重试（25 s 已很长）。
   * 现场日志曾实测 4 个源串行 8 s = 25 s 才放弃（pack-fetch-failed ms=25003）——并发后最坏约 25 s。
   */
  fetchTextAny(candidates) {
    const list = (Array.isArray(candidates) ? candidates : []).filter((c) => c && isHttpUrl(c.url));
    if (!list.length) return Promise.reject(makeError('missing-url', '没有可用的更新源地址'));
    const timeoutOf = (c) => (c.name === 'official' ? MANIFEST_TIMEOUT_MS : MIRROR_TIMEOUT_MS);
    const retryable = (err) => {
      const code = String((err && err.code) || '');
      if (/^(timeout|ETIMEDOUT|ECONNRESET|ECONNABORTED|EPIPE|EAI_AGAIN)$/.test(code)) return true;
      return /net::ERR_/.test(String((err && err.message) || ''));
    };
    const attempt = (c) => {
      const tries = c.name === 'official' ? 1 : 2;
      const go = (left) =>
        this.fetchText(c.url, { timeoutMs: timeoutOf(c) }).catch((err) => {
          if (left > 1 && retryable(err)) {
            return delay(MANIFEST_RETRY_DELAY_MS).then(() => go(left - 1));
          }
          throw err;
        });
      return go(tries);
    };
    return new Promise((resolve, reject) => {
      let pending = list.length;
      let settled = false;
      list.forEach((c) => {
        attempt(c).then(
          (text) => {
            if (!settled) {
              settled = true;
              resolve(text);
            }
          },
          (err) => {
            pending -= 1;
            if (!settled && pending === 0) {
              settled = true;
              reject(err || makeError('all-failed', '所有更新源都不可用'));
            }
          }
        );
      });
    });
  }

  /**
   * 从远程地址下载安装包到系统临时目录并复算大小 + SHA-256（v1.5.8 时序：本方法只负责下载阶段）。
   * 失败（地址不可用 / 停滞 / 大小或哈希不一致 / 空间不足）一律返回失败结果并保留临时件，
   * 调用方据此给出细分文案与【重试】入口；任何情况下都不在此处替换正在使用的程序文件。
   */
  stageRemote(manifest, manifestUrl, kind, onProgress, options) {
    const o = options || {};
    const isPortable = kind === 'portable';
    const expectedSize = isPortable
      ? (Number(manifest.portableSize) > 0 ? Number(manifest.portableSize) : Number(manifest.fileSize))
      : Number(manifest.fileSize);
    const expectedSha = String((isPortable ? manifest.portableSha256 || manifest.sha256 : manifest.sha256) || '');
    const directUrl = String((isPortable ? manifest.portableDownloadUrl : manifest.downloadUrl) || '').trim();
    const fileRef = directUrl || (isPortable ? manifest.portablePath || manifest.setupPath : manifest.setupPath);
    const url = resolvePackageUrl(manifestUrl, fileRef);
    if (!url) {
      return Promise.resolve({ ok: false, reason: 'missing-url', message: '更新清单未提供可下载的安装包地址' });
    }
    // v1.8.4：候选源（国内镜像优先、官方兜底）——完整安装包同样走镜像
    const candidates = updateSources.assetCandidates(url);

    let fileName = 'dfl-' + kind;
    try {
      const base = decodeURIComponent(new URL(url).pathname.split('/').pop());
      if (base) fileName = base;
    } catch (_) {
      /* ignore */
    }

    return Promise.resolve()
      .then(() => {
        this._ensureDir(this.tempRoot);
        // v1.6.1：先认回同一个残件（跨 App 重启也能续），再清理其它临时件
        const stablePath = path.join(this.tempRoot, `dfl-${kind}-${fileName}`);
        const version = String(manifest.version || '');
        const resumeFrom = this.readResumePoint(stablePath, version, expectedSize);
        this.pruneKeptPackages(stablePath);
        this.pruneStaleArtifacts();
        // 只申请「还差的那部分」空间，残件已占的字节不再重复计算
        this.assertFreeSpace(Math.max(0, expectedSize - resumeFrom));
        if (resumeFrom > 0 && typeof onProgress === 'function') {
          try {
            onProgress({ stage: 'resume', loaded: resumeFrom, total: expectedSize, fileName, attempt: 0, maxRetries: 0 });
          } catch (_) {
            /* ignore */
          }
        }
        return { version, resumeFrom, stablePath };
      })
      .then((ctx) =>
        this._downloadFromCandidates(candidates, kind, fileName, expectedSize, onProgress, {
          maxRetries: o.maxRetries,
          stallMs: o.stallMs,
          totalTimeoutMs: o.totalTimeoutMs,
          abortBox: o.abortBox,
          resumeFrom: ctx.resumeFrom,
          version: ctx.version,
          resumePoint: () => this.readResumePoint(ctx.stablePath, ctx.version, expectedSize),
        })
      )
      .then((r) => {
        const attempts = r.attempt + 1;
        if (!r.ok) {
          const code = r.err && r.err.code ? String(r.err.code) : 'network';
          if (code === 'aborted') {
            return { ok: false, reason: 'aborted', message: '下载已取消', attempts, keptPath: '', phase: 'download' };
          }
          return {
            ok: false,
            reason: code,
            message: describeDownloadFailure(code, r.err, expectedSize, attempts),
            attempts,
            phase: 'download',
            sourceName: r.sourceName || '',
            triedSources: r.triedSources || [],
            // v1.6.1：回传已落盘字节，界面据此说明「重试将从断点继续」
            loadedBytes: Number(r.err && r.err.bytes) || 0,
            // 校验失败不静默删除：把保留件路径回给调用方与界面
            keptPath: (r.err && r.err.keptPath) || (code === 'stalled' || code === 'size-mismatch' ? r.destPath : ''),
            fileName,
            url,
          };
        }
        // v1.6.1：完整下完就把断点信息抹掉，不留无效 sidecar
        this.safeRemove(r.destPath + '.part.json');
        const res = r.res;
        // 完整下载 + 大小校验已在 downloadFile 内收口，这里做第三重校验：SHA-256
        if (expectedSha && String(res.sha256).toLowerCase() !== expectedSha.toLowerCase()) {
          return {
            ok: false,
            reason: 'hash-mismatch',
            message: describeDownloadFailure('hash-mismatch', res, expectedSize, attempts),
            phase: 'download',
            attempts,
            keptPath: r.destPath,
            shaExpected: expectedSha,
            shaActual: String(res.sha256),
            fileName,
            url,
          };
        }
        return { ok: true, tempPath: r.destPath, size: res.size, sha256: String(res.sha256), attempts, fileName, url };
      })
      .catch((err) => {
        const code = err && err.code ? String(err.code) : 'io';
        return {
          ok: false,
          reason: code,
          message: describeDownloadFailure(code, err, expectedSize, 1),
          phase: 'download',
          attempts: 1,
          keptPath: (err && err.keptPath) || '',
          fileName,
          url,
        };
      });
  }

/**
   * v1.6.6：增量更新——只下载「本版业务文件小包」（`files-<ver>.zip`，几百 KB），
   * 解包校验后算出「该覆盖 / 该新增 / 该删除」的清单，交给安装助手执行。
   *
   * 与全量 stageRemote 的分工：本方法只**读**安装目录（扫描），不写任何文件。
   * 任何一步不成立——清单没有 pack 字段、fullOnly、Electron 基线变化、包校验不符、
   * 差异面超过安全阈值——一律返回 { ok:false, fallback:true }，调用方原样回退
   * v1.6.5 的全量链路。这条兜底路径是「升级不得失败」的底线，不因增量而削弱。
   */
  stageDelta(manifest, manifestUrl, installDir, onProgress, options) {
    const o = options || {};
    // v1.8.1：每个阶段与失败原因都落 dfl-delta.log。1.7.0→1.8.0 真机在「解包写首个文件」
    // 失败后静默回退，现场只剩空 staging 目录，OS 错误文本无从取证——从这里开始全程留痕。
    const diag = require('./delta-diag');
    const logger = diag.createDeltaLogger(this.tempRoot);
    const startedAt = Date.now();
    const fallback = (reason, message, extra) => {
      logger.write('fallback', Object.assign({ reason, message, ms: Date.now() - startedAt }, extra || {}));
      return { ok: false, fallback: true, reason, message, phase: 'delta' };
    };
    // v1.8.6：把「解包完成」「差异算清」两步上报给界面，让 staging 阶段有可见进展，
    // 不再是下载完就直接跳到校验。回调异常一律吞掉，绝不因界面出错中断更新。
    const notifyStage = (payload) => {
      if (typeof o.onStage !== 'function') return;
      try {
        o.onStage(payload);
      } catch (_) {
        /* 界面回调异常不影响更新链路 */
      }
    };
    const version = String((manifest && manifest.version) || '');
    const packName = String((manifest && manifest.packPath) || '').trim();
    const packSize = Number(manifest && manifest.packSize) || 0;
    const packSha = String((manifest && manifest.packSha256) || '').trim();
    logger.write('start', {
      version,
      pack: packName,
      size: packSize,
      sha: packSha.slice(0, 12),
      source: (updateSources.mirrorOf(manifestUrl) || { name: 'official' }).name,
      installDir,
      electron: String((process.versions && process.versions.electron) || ''),
      tempRoot: this.tempRoot,
    });

    if (!version || !packName || !packSize || !packSha) {
      return Promise.resolve(fallback('pack-missing', '更新清单没有可用的增量包信息'));
    }
    if (manifest.fullOnly === true) {
      return Promise.resolve(fallback('full-only', '本版改动面较大，需要下载完整安装包'));
    }
    const runtimeBase = String(manifest.runtimeBase || '').trim();
    const runtimeNow = String((process.versions && process.versions.electron) || '');
    if (runtimeBase && runtimeNow && runtimeBase !== runtimeNow) {
      return Promise.resolve(fallback('runtime-changed', '程序内核版本变化，需要下载完整安装包'));
    }
    const packUrl = resolvePackageUrl(manifestUrl, String(manifest.packDownloadUrl || packName));
    const metaUrl = resolvePackageUrl(manifestUrl, 'pack-' + version + '.json');
    if (!packUrl || !metaUrl) return Promise.resolve(fallback('missing-url', '增量包地址无效'));
    // v1.8.4：增量包同样走「国内镜像优先、官方兜底」的候选列表（用户要求两个包都用镜像源）
    const packCandidates = updateSources.assetCandidates(packUrl);
    const metaCandidates = updateSources.assetCandidates(metaUrl);

    const patch = require('./patch');
    const zip = require('./zip');
    // v1.9.0（F2）：staging 目录每次唯一——上一轮失败留下的 dfl-pack-<版本>\resources\app.asar
    // 会让清理/解包抛 ENOTEMPTY，增量因此整段作废并回退 74.9 MB 全量（1.8.9 真机复现）。
    const stagingDir = path.join(this.tempRoot, 'dfl-pack-' + version + '-' + Date.now().toString(36));
    const metaPath = path.join(this.tempRoot, 'pack-' + version + '.json');
    this._ensureDir(this.tempRoot);
    this.pruneStaleArtifacts();

    // 1) 拉字节级清单（几 KB）
    return this.fetchTextAny(metaCandidates)
      .then((raw) => {
        let pack = null;
        try {
          pack = JSON.parse(String(raw).replace(/^\uFEFF/, ''));
        } catch (_) {
          return fallback('pack-manifest-parse', '增量清单不是合法 JSON');
        }
        if (!pack || !Array.isArray(pack.files) || !pack.files.length) {
          return fallback('pack-manifest-invalid', '增量清单缺少文件列表');
        }
        if (String(pack.appVersion || '') !== version) {
          return fallback('pack-version-mismatch', '增量清单版本与更新清单不一致');
        }
        try {
          fs.writeFileSync(metaPath, JSON.stringify(pack), 'utf8');
        } catch (_) {
          /* 落盘失败不影响后续：内存里这份照样能用 */
        }
        logger.write('manifest-ok', {
          files: pack.files.length,
          fullOnly: pack.fullOnly === true,
          runtimeBase: String(pack.runtimeBase || ''),
          // v1.8.3：解包/校验用的文件系统实现，排障时一眼区分「是否已用 original-fs」
          fsMode: fsx.isOriginal ? 'original-fs' : 'node-fs',
        });

        // 2) 下载小包（大小由 downloadFile 卡死，SHA-256 在这里比对）
        return this._downloadFromCandidates(packCandidates, 'pack', packName, packSize, onProgress, {
          abortBox: o.abortBox,
          maxRetries: o.maxRetries,
          version,
        }).then(async (r) => {
          if (!r || !r.ok) {
            const code = (r && r.err && r.err.code) || 'network';
            return fallback('pack-' + code, '增量包下载失败（' + code + '），改用完整安装包', {
              errCode: code,
              attempts: (r && r.attempt) || 0,
            });
          }
          const actual = String((r.res && r.res.sha256) || '');
          if (actual.toLowerCase() !== packSha.toLowerCase()) {
            return fallback('pack-hash-mismatch', '增量包 SHA-256 校验不符');
          }
          logger.write('pack-ok', {
            bytes: packSize,
            attempts: (r.attempt || 0) + 1,
            source: (r && r.sourceName) || '',
            ms: Date.now() - startedAt,
          });
          // v1.8.1：包已完整落盘，断点 sidecar 不再有用（1.8.0 现场就残留过 124 B 的 .part.json）
          this.safeRemove(r.destPath + '.part.json');

          // 3) 解包到 staging（先清空，避免上一轮残件混进来）
          // v1.8.1：失败重试 1 次；两次都失败才回退，并记录最后一次的 code/errno/syscall/path
          const buf = fs.readFileSync(r.destPath);
          let written = null;
          let lastErr = null;
          for (let attempt = 1; attempt <= EXTRACT_ATTEMPTS; attempt += 1) {
            const at = Date.now();
            try {
              // v1.9.0（F2）：唯一目录 + 带重试的递归清理（占用时可重试，不再一次性 ENOTEMPTY）
              this.removeDirHard(stagingDir);
              fs.mkdirSync(stagingDir, { recursive: true });
              logger.write('extract-start', { attempt, bytes: buf.length });
              written = zip.extractTo(buf, stagingDir);
              logger.write('extract-ok', { attempt, files: written.length, ms: Date.now() - at });
              notifyStage({ stage: 'staging', step: 'extract', files: written.length });
              lastErr = null;
              break;
            } catch (err) {
              lastErr = err;
              logger.write('extract-failed', {
                attempt,
                code: (err && err.code) || '',
                errno: (err && err.errno) || '',
                syscall: (err && err.syscall) || '',
                path: (err && err.path) || '',
                ms: Date.now() - at,
                msg: err && err.message ? err.message : String(err),
              });
              if (attempt < EXTRACT_ATTEMPTS) {
                await new Promise((resolve) => setTimeout(resolve, EXTRACT_RETRY_DELAY_MS));
              }
            }
          }
          if (lastErr) {
            // v1.9.0（F2）：失败即清 staging，别把残件留给下一轮（N2 就是这么攒出来的）
            this.removeDirHard(stagingDir);
            return fallback(
              'pack-extract-failed',
              '增量包解压失败：' + (lastErr.message || String(lastErr)),
              {
                tries: EXTRACT_ATTEMPTS,
                errCode: lastErr.code || '',
                errno: lastErr.errno || '',
                written: written ? written.length : 0,
              }
            );
          }

          // 4) 校验解包内容：清单里每个文件都必须字节一致（不做「部分可用」的将就）
          const veri = patch.verifyStaging(stagingDir, pack.files);
          logger.write('verify', { ok: veri.ok, problems: (veri.problems || []).length });
          if (!veri.ok) {
            const first = veri.problems[0] || {};
            return fallback(
              'pack-content-mismatch',
              '增量包内容校验失败：' + String(first.p || '') + '（' + String(first.why || '') + '）',
              { file: String(first.p || ''), why: String(first.why || ''), problems: (veri.problems || []).length }
            );
          }

          // 5) 扫描安装目录并求差集
          const scan = patch.scanInstallDir(installDir);
          logger.write('scan', { ok: scan.ok, files: (scan.files || []).length, reason: scan.reason || '' });
          if (!scan.ok) return fallback(scan.reason || 'scan-failed', scan.message || '无法扫描安装目录');
          const diff = patch.planDiff(pack, scan.files);
          if (!diff.ok) {
            return fallback(diff.reason || 'delta-too-big', '本次差异面超过安全阈值，改用完整安装包', {
              stats: JSON.stringify(diff.stats || {}),
            });
          }
          logger.write('diff', {
            stats: JSON.stringify(diff.stats || {}),
            toWrite: (diff.toWrite || [])
              .map((x) => (x && (x.p || x.name)) || '')
              .filter(Boolean)
              .slice(0, 10)
              .join(','),
          });
          notifyStage({
            stage: 'staging',
            step: 'diff',
            files: (written && written.length) || 0,
            writeFiles: Number(diff.stats && diff.stats.writeFiles) || 0,
            deleteFiles: Number(diff.stats && diff.stats.deleteFiles) || 0,
          });
          const needExePatch = !!(pack.exePatch && Array.isArray(pack.exePatch.runs) && pack.exePatch.runs.length);
          if (!diff.toWrite.length && !diff.toDelete.length && !needExePatch) {
            logger.write('done', { mode: 'delta', noop: true, ms: Date.now() - startedAt });
            return { ok: true, mode: 'delta', noop: true, stats: diff.stats, message: '安装目录已与新版一致' };
          }

          // 6) 备份目录放 %LOCALAPPDATA%（用户可自行找到，不写 userData）
          const backupRoot = path.join(
            process.env.LOCALAPPDATA || this.tempRoot,
            'desktop-float-lyrics-update'
          );
          const backupDir = path.join(backupRoot, 'backup-' + this.getCurrentVersion() + '-' + Date.now());
          const exeName = String(o.exeName || (pack.exe && pack.exe.p) || '');
          const plan = patch.buildPlan({
            installDir,
            stagingDir,
            backupDir,
            targetExe: exeName ? path.join(installDir, exeName) : '',
            expectedVersion: version,
            diff,
            exePatch: pack.exePatch || null,
            pack,
          });
          const planPath = path.join(this.tempRoot, 'patch-plan.json');
          fs.writeFileSync(planPath, JSON.stringify(plan, null, 2), 'utf8');
          logger.write('done', {
            mode: 'delta',
            planPath,
            stats: JSON.stringify(diff.stats || {}),
            ms: Date.now() - startedAt,
          });
          return {
            ok: true,
            mode: 'delta',
            planPath,
            stagingDir,
            packPath: r.destPath,
            packMetaPath: metaPath,
            pack,
            diff,
            stats: diff.stats,
            exePatch: pack.exePatch || null,
            backupDir,
            size: packSize,
            attempts: (r.attempt || 0) + 1,
            message: '增量包已下载并通过校验',
          };
        });
      })
      .catch((err) =>
        fallback(
          (err && err.reason) || 'pack-fetch-failed',
          '读取增量清单失败：' + (err && err.message ? err.message : String(err))
        )
      );
  }

  safeRemove(p) {
    try {
      if (p) this._removeFile(p);
    } catch (_) {
      /* ignore */
    }
  }

  /**
   * 生成并启动「安装版」更新助手脚本：
   * 等待当前 App 退出 → 静默运行新版 NSIS 安装包（沿用原安装目录）→ 安装完成后启动新版。
   */
commitInstaller(opts) {
    const { tempPath, installDir, exeName, pid, expectedVersion } = opts;
    // v1.8.8（N6）：NSIS 的 /D= 参数不能加引号、只能放命令行最后，安装目录含空白字符必然解析失败。
    // 与其让助手脚本静默装坏，不如在这里直接判失败，并提示用户手动运行安装包、改到不含空格的目录。
    const dirStr = String(installDir || '').trim();
    if (!dirStr || /\s/.test(dirStr)) {
      return {
        ok: false,
        reason: 'install-dir-space',
        message:
          '安装目录' +
          (dirStr ? '含空格（' + dirStr + '）' : '未配置') +
          '，无法自动安装：请手动双击已下载的安装包，并把安装目录改到不含空格的路径（例如 D:\\desktop-float-lyrics）',
      };
    }
    const helperPath = path.join(this.tempRoot, `dfl-install-${Date.now()}.ps1`);
    const targetExe = path.join(installDir, exeName);
    const logPath = path.join(this.tempRoot, 'dfl-update.log');
    const expected = String(expectedVersion || '');
    const script = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      `$target = ${psQuote(targetExe)}`,
      `$installDir = ${psQuote(installDir)}`,
      `$mainPid = ${Number(pid) || 0}`,
      `$log = ${psQuote(logPath)}`,
      `$expected = ${psQuote(expected)}`,
      // 归一为三段 x.y.z 再比，规避 1.6.0 与 1.6.0.0 的形态差异
      'function Norm-Ver($v) {',
      '  $p = ([string]$v).Split([char]46)',
      '  if ($p.Length -ge 3) { return (($p[0..2]) -join [char]46) }',
      '  return [string]$v',
      '}',
      // v1.6.0：助手自证已启动。主进程据此判断「脚本真的在跑」，写不出这行即视为拉起失败
      `Add-Content -LiteralPath $log -Value "$([datetime]::Now) ${HELPER_START_MARKER} pid=$PID mode=installer expected=$expected ps=$($PSVersionTable.PSVersion) host=$($host.Name)" -Encoding UTF8`,
      // v1.5.8 纠偏（r85）：旧实例没关干净 → NSIS 覆盖安装被文件占用中止（用户实测「无法更新」）
      ...buildUnlockBlock('$target', '$log'),
      `Add-Content -LiteralPath $log -Value "$([datetime]::Now) installer begin exitWaiting" -Encoding UTF8`,
      `$proc = Start-Process -FilePath ${psQuote(tempPath)} -ArgumentList '/S', ${psQuote('/D=' + installDir)} -Wait -PassThru`,
      `if ($proc -and $proc.ExitCode -ne 0) { Add-Content -LiteralPath $log -Value "$([datetime]::Now) installer exit=$($proc.ExitCode)" -Encoding UTF8 }`,
      // v1.6.0：装完复测 FileVersion。版本没变就不算升级成功，写 mismatch 后 exit 4，不拿旧版冒充新版拉起来
      `$actual = ''`,
      `try { $actual = [string]((Get-Item -LiteralPath $target).VersionInfo.FileVersion) } catch {}`,
      `Add-Content -LiteralPath $log -Value "$([datetime]::Now) installed version=$actual expected=$expected" -Encoding UTF8`,
      `if (-not $actual) { Add-Content -LiteralPath $log -Value "$([datetime]::Now) install version mismatch: FileVersion unreadable" -Encoding UTF8; exit 4 }`,
      `if (((Norm-Ver $actual)) -ne ((Norm-Ver $expected))) { Add-Content -LiteralPath $log -Value "$([datetime]::Now) install version mismatch actual=$actual expected=$expected" -Encoding UTF8; exit 4 }`,
      `Start-Process -FilePath $target`,
      '',
    ].join('\r\n');
    // v1.5.7：补 UTF-8 BOM。Windows PowerShell 5.1 对无 BOM 的 .ps1 按系统 ANSI（GBK）解码，
    // 安装目录或 exe 文件名含中文时路径会被解码成乱码，导致 NSIS 静默安装不落地（实测缺陷）。
    // v1.6.3：先清空历史日志。日志是跨版本累积的，里头残留的 `helper start` 会让本次握手
    // 在脚本一行未跑的情况下误判成功（表现为「程序退了、版本没变、还没有任何报错」）。
    // v1.8.5：改轮转——保留上一次安装日志为 dfl-update.log.1，跨版本证据不再被直接抹掉
    try {
      if (fs.existsSync(logPath)) fs.renameSync(logPath, logPath + '.1');
    } catch (_) {
      /* 不存在属正常 */
    }
    fs.writeFileSync(helperPath, '\uFEFF' + script, 'utf8');
    const helper = this.spawnHelper(helperPath, logPath);
    return { ok: true, helperPath, logPath, expectedVersion: expected, child: helper.child, started: helper.started };
  }

  /**
   * 生成并启动「便携版」更新助手脚本：
   * 等待当前 portable 进程退出 → 用新版文件覆盖原 exe → 启动新版。
   * 原 exe 被占用 / 覆盖失败时保留旧文件并提示，不删除旧文件。
   */
commitPortable(opts) {
    const { tempPath, originalExe, pid, expectedVersion } = opts;
    const helperPath = path.join(this.tempRoot, `dfl-portable-${Date.now()}.ps1`);
    const logPath = path.join(this.tempRoot, 'dfl-update.log');
    const expected = String(expectedVersion || '');
    const script = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      `$original = ${psQuote(originalExe)}`,
      `$staged = ${psQuote(tempPath)}`,
      `$installDir = Split-Path -Parent $original`,
      `$mainPid = ${Number(pid) || 0}`,
      `$log = ${psQuote(logPath)}`,
      `$expected = ${psQuote(expected)}`,
      'function Norm-Ver($v) {',
      '  $p = ([string]$v).Split([char]46)',
      '  if ($p.Length -ge 3) { return (($p[0..2]) -join [char]46) }',
      '  return [string]$v',
      '}',
      // v1.6.0：与安装版同一套启动自证
      `Add-Content -LiteralPath $log -Value "$([datetime]::Now) ${HELPER_START_MARKER} pid=$PID mode=portable expected=$expected ps=$($PSVersionTable.PSVersion) host=$($host.Name)" -Encoding UTF8`,
      // v1.5.8 纠偏（r85）：便携版同样先结束旧实例并等待 exe 解锁，替换失败时重启旧版不清临时件
      ...buildUnlockBlock('$original', '$log'),
      `try { Copy-Item -LiteralPath $staged -Destination $original -Force -ErrorAction Stop; Add-Content -LiteralPath $log -Value "$([datetime]::Now) portable copy ok" -Encoding UTF8 } catch { Add-Content -LiteralPath $log -Value "$([datetime]::Now) portable copy fail: $($_.Exception.Message)" -Encoding UTF8; Start-Process -FilePath $original; exit 2 }`,
      // v1.6.0：替换后复测 exe 版本；不符则重启旧版并 exit 4（旧版可用优先于假装成功）
      `$actual = ''`,
      `try { $actual = [string]((Get-Item -LiteralPath $original).VersionInfo.FileVersion) } catch {}`,
      `Add-Content -LiteralPath $log -Value "$([datetime]::Now) portable version=$actual expected=$expected" -Encoding UTF8`,
      `if (-not $actual) { Add-Content -LiteralPath $log -Value "$([datetime]::Now) portable version mismatch: FileVersion unreadable" -Encoding UTF8; Start-Process -FilePath $original; exit 4 }`,
      `if (((Norm-Ver $actual)) -ne ((Norm-Ver $expected))) { Add-Content -LiteralPath $log -Value "$([datetime]::Now) portable version mismatch actual=$actual expected=$expected" -Encoding UTF8; Start-Process -FilePath $original; exit 4 }`,
      `Start-Process -FilePath $original`,
      `Remove-Item -LiteralPath $staged -Force -ErrorAction SilentlyContinue`,
      '',
    ].join('\r\n');
    // v1.5.7：补 UTF-8 BOM。Windows PowerShell 5.1 对无 BOM 的 .ps1 按系统 ANSI（GBK）解码，
    // 安装目录或 exe 文件名含中文时路径会被解码成乱码，导致 NSIS 静默安装不落地（实测缺陷）。
    // v1.6.3：先清空历史日志。日志是跨版本累积的，里头残留的 `helper start` 会让本次握手
    // 在脚本一行未跑的情况下误判成功（表现为「程序退了、版本没变、还没有任何报错」）。
    // v1.8.5：改轮转——保留上一次安装日志为 dfl-update.log.1，跨版本证据不再被直接抹掉
    try {
      if (fs.existsSync(logPath)) fs.renameSync(logPath, logPath + '.1');
    } catch (_) {
      /* 不存在属正常 */
    }
    fs.writeFileSync(helperPath, '\uFEFF' + script, 'utf8');
const helper = this.spawnHelper(helperPath, logPath);
    return { ok: true, helperPath, logPath, expectedVersion: expected, child: helper.child, started: helper.started };
  }

  /**
   * v1.6.6：生成并启动「增量替换」助手脚本。
   *
   * 与全量助手的关键区别：这里不跑安装器，而是按 `patch-plan.json` 逐文件搬：
   *   备份 → exe 块补丁（可选）→ 覆盖/新增（app.asar 最后）→ 删除旧版多余文件 → 落账 → 校验 → 启动。
   * 任何一步失败都按备份反向恢复并启动旧版（exit 3/4/5），绝不留「半新半旧」的目录。
   *
   * 助手脚本必须保持「无控制台窗口」：仍由 wscript+VBS 隐藏拉起，日志首行仍是 helper start。
   */
  commitDelta(opts) {
    const { planPath, installDir, exeName, pid, expectedVersion } = opts;
    const helperPath = path.join(this.tempRoot, `dfl-patch-${Date.now()}.ps1`);
    const logPath = path.join(this.tempRoot, 'dfl-update.log');
    const targetExe = path.join(installDir, exeName);
    const expected = String(expectedVersion || '');
    const script = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      `$planPath = ${psQuote(planPath)}`,
      `$installDir = ${psQuote(installDir)}`,
      `$target = ${psQuote(targetExe)}`,
      `$mainPid = ${Number(pid) || 0}`,
      `$log = ${psQuote(logPath)}`,
      `$expected = ${psQuote(expected)}`,
      'function Norm-Ver($v) {',
      '  $p = ([string]$v).Split([char]46)',
      '  if ($p.Length -ge 3) { return (($p[0..2]) -join [char]46) }',
      '  return [string]$v',
      '}',
      `Add-Content -LiteralPath $log -Value "$([datetime]::Now) ${HELPER_START_MARKER} pid=$PID mode=patch expected=$expected ps=$($PSVersionTable.PSVersion) host=$($host.Name)" -Encoding UTF8`,
      // 旧实例没退干净就动文件 = 复制到被占用的 app.asar 上，必然失败；沿用全量同一套解锁逻辑
      ...buildUnlockBlock('$target', '$log'),
      // 读计划：助手不做任何判断，只按这份 JSON 搬文件
      '$plan = $null',
      'try { $plan = (Get-Content -LiteralPath $planPath -Raw -Encoding UTF8) | ConvertFrom-Json } catch { }',
      'if ($null -eq $plan) { Add-Content -LiteralPath $log -Value "$([datetime]::Now) patch fail: plan unreadable" -Encoding UTF8; Start-Process -FilePath $target; exit 6 }',
      'Add-Content -LiteralPath $log -Value "$([datetime]::Now) patch begin version=$($plan.appVersion) writes=$($plan.writes.Count) deletes=$($plan.deletes.Count)" -Encoding UTF8',
      'New-Item -ItemType Directory -Force -Path $plan.backupDir | Out-Null',
      // 回滚：把备份里的文件拷回原位；原本不存在的（新增文件）删掉；exe 块写回原字节
      'function Rollback {',
      '  Add-Content -LiteralPath $log -Value "$([datetime]::Now) patch rollback begin" -Encoding UTF8',
      '  foreach ($w in $plan.writes) {',
      "    $b = Join-Path $plan.backupDir ($w.p -replace '/', '\\')",
      '    if (Test-Path -LiteralPath $b) { Copy-Item -LiteralPath $b -Destination $w.dst -Force -ErrorAction SilentlyContinue }',
      '    else { Remove-Item -LiteralPath $w.dst -Force -ErrorAction SilentlyContinue }',
      '  }',
      '  foreach ($d in $plan.deletes) {',
      "    $b = Join-Path $plan.backupDir ($d.p -replace '/', '\\')",
      '    if (Test-Path -LiteralPath $b) { Copy-Item -LiteralPath $b -Destination $d.dst -Force -ErrorAction SilentlyContinue }',
      '  }',
      '  $i = 0',
      '  foreach ($r in $plan.exePatch.runs) {',
      '    $bf = Join-Path $plan.backupDir ("__exe-block-" + $i + ".bin")',
      '    if (Test-Path -LiteralPath $bf) {',
      '      $exePath2 = Join-Path $installDir $plan.exePatch.p',
      "      $fs2 = [System.IO.File]::Open($exePath2, 'Open', 'ReadWrite', 'None')",
      '      try { $fs2.Seek([int64]$r.o, \'Begin\') | Out-Null; $ob = [System.IO.File]::ReadAllBytes($bf); $fs2.Write($ob, 0, $ob.Length) } finally { $fs2.Close() }',
      '    }',
      '    $i++',
      '  }',
      '  Add-Content -LiteralPath $log -Value "$([datetime]::Now) patch rollback done" -Encoding UTF8',
      '}',
      // 1) 先备份所有将被覆盖/删除的文件（新增文件本来不存在，回滚时按「删掉」处理）
      'foreach ($w in $plan.writes) {',
      '  if (Test-Path -LiteralPath $w.dst) {',
      "    $b = Join-Path $plan.backupDir ($w.p -replace '/', '\\')",
      '    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $b) | Out-Null',
      '    Copy-Item -LiteralPath $w.dst -Destination $b -Force -ErrorAction SilentlyContinue',
      '  }',
      '}',
      'foreach ($d in $plan.deletes) {',
      '  if (Test-Path -LiteralPath $d.dst) {',
      "    $b = Join-Path $plan.backupDir ($d.p -replace '/', '\\')",
      '    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $b) | Out-Null',
      '    Copy-Item -LiteralPath $d.dst -Destination $b -Force -ErrorAction SilentlyContinue',
      '  }',
      '}',
      // 2) exe 块补丁：只改版本资源那几百字节，写完回验整文件 SHA-256；不符立即回滚
      'if (($null -ne $plan.exePatch) -and ($plan.exePatch.runs.Count -gt 0)) {',
      '  $exePath = Join-Path $installDir $plan.exePatch.p',
      '  $len = 0',
      '  try { $len = (Get-Item -LiteralPath $exePath).Length } catch { }',
      '  if ([int64]$len -ne [int64]$plan.exePatch.s) {',
      '    Add-Content -LiteralPath $log -Value "$([datetime]::Now) patch exe skip size=$len expected=$($plan.exePatch.s)" -Encoding UTF8',
      '  } else {',
      '    $fs = $null',
      '    try {',
      "      $fs = [System.IO.File]::Open($exePath, 'Open', 'ReadWrite', 'None')",
      '      $i = 0',
      '      foreach ($r in $plan.exePatch.runs) {',
      "        $bytes = [Convert]::FromBase64String($r.d)",
      "        $fs.Seek([int64]$r.o, 'Begin') | Out-Null",
      '        $orig = New-Object byte[] $bytes.Length',
      '        $got = $fs.Read($orig, 0, $bytes.Length)',
      '        $bf = Join-Path $plan.backupDir ("__exe-block-" + $i + ".bin")',
      '        [System.IO.File]::WriteAllBytes($bf, $orig)',
      "        $fs.Seek([int64]$r.o, 'Begin') | Out-Null",
      '        $fs.Write($bytes, 0, $bytes.Length)',
      '        $i++',
      '      }',
      '    } finally { if ($fs) { $fs.Close() } }',
      "    $sha = ''",
      '    try { $sha = (Get-FileHash -LiteralPath $exePath -Algorithm SHA256).Hash.ToLower() } catch { }',
      '    if ($sha -ne ([string]$plan.exePatch.newH).ToLower()) {',
      '      Add-Content -LiteralPath $log -Value "$([datetime]::Now) patch exe-block mismatch sha=$sha" -Encoding UTF8',
      '      Rollback',
      '      Start-Process -FilePath $target',
      '      exit 5',
      '    }',
      '    Add-Content -LiteralPath $log -Value "$([datetime]::Now) patch exe-block ok" -Encoding UTF8',
      '  }',
      '}',
      // 3) 逐文件覆盖/新增（app.asar 在计划里已排最后 = 版本切换点）
      '$failed = $false',
      'foreach ($w in $plan.writes) {',
      '  try {',
      '    $dir = Split-Path -Parent $w.dst',
      '    if ($dir) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }',
      '    Copy-Item -LiteralPath $w.src -Destination $w.dst -Force -ErrorAction Stop',
      '    $h = (Get-FileHash -LiteralPath $w.dst -Algorithm SHA256).Hash.ToLower()',
      '    if ($h -ne ([string]$w.h).ToLower()) { throw "sha256 mismatch" }',
      '    Add-Content -LiteralPath $log -Value "$([datetime]::Now) patch file $($w.p)" -Encoding UTF8',
      '  } catch {',
      '    Add-Content -LiteralPath $log -Value "$([datetime]::Now) patch file fail $($w.p): $($_.Exception.Message)" -Encoding UTF8',
      '    $failed = $true',
      '    break',
      '  }',
      '}',
      'if ($failed) { Rollback; Start-Process -FilePath $target; exit 3 }',
      // 4) 删除新版已不要的旧文件（单个删不掉只留痕：残留不影响运行）
      'foreach ($d in $plan.deletes) {',
      '  try { Remove-Item -LiteralPath $d.dst -Force -ErrorAction Stop; Add-Content -LiteralPath $log -Value "$([datetime]::Now) patch delete $($d.p)" -Encoding UTF8 }',
      '  catch { Add-Content -LiteralPath $log -Value "$([datetime]::Now) patch delete fail $($d.p): $($_.Exception.Message)" -Encoding UTF8 }',
      '}',
      // 5) 落账：写 resources/pack-manifest.json，供装后复测与下次增量比对
      'try {',
      '  $json = $plan.manifest | ConvertTo-Json -Depth 6',
      "  [System.IO.File]::WriteAllText($plan.manifestPath, $json, (New-Object System.Text.UTF8Encoding($false)))",
      '} catch { }',
      // 6) 启动前校验版本（启动后再回滚会出现两个实例，故把校验放在启动前）
      "  $manifestVer = ''",
      'try { $manifestVer = [string]((Get-Content -LiteralPath $plan.manifestPath -Raw -Encoding UTF8) | ConvertFrom-Json).appVersion } catch { }',
      "  $exeVer = ''",
      'try { $exeVer = [string]((Get-Item -LiteralPath $target).VersionInfo.FileVersion) } catch { }',
      'Add-Content -LiteralPath $log -Value "$([datetime]::Now) patch done version=$manifestVer exe=$exeVer expected=$expected" -Encoding UTF8',
      'if ((Norm-Ver $manifestVer) -ne (Norm-Ver $expected)) { Rollback; Start-Process -FilePath $target; exit 4 }',
      // 6.5) v1.9.3（P2 补充）：增量补丁不跑安装器，卸载项不会自己更新——这里同步
      //      DisplayVersion 与 InstallLocation，避免「程序已是新版本、卸载项还写旧版本」
      'try {',
      "  $unKey = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall'",
      '  $targetDir = Split-Path -Parent $target',
      '  foreach ($k in (Get-ChildItem $unKey -ErrorAction SilentlyContinue)) {',
      '    $p = Get-ItemProperty $k.PSPath -ErrorAction SilentlyContinue',
      "    if ($p.DisplayName -like '*桌面悬浮歌词*') {",
      '      if ($manifestVer) { Set-ItemProperty -Path $k.PSPath -Name DisplayVersion -Value $manifestVer -ErrorAction SilentlyContinue }',
      // v1.9.6（F11）：名字里的版本号同样刷新（只动尾部版本段，保留「桌面悬浮歌词」前缀）
      "      if ($manifestVer -and ([string]$p.DisplayName -match '[0-9]+([.][0-9]+)+$')) { Set-ItemProperty -Path $k.PSPath -Name DisplayName -Value ($p.DisplayName -replace '[0-9]+([.][0-9]+)+$', $manifestVer) -ErrorAction SilentlyContinue }",
      '      if ($targetDir) { Set-ItemProperty -Path $k.PSPath -Name InstallLocation -Value $targetDir -ErrorAction SilentlyContinue }',
      '      Add-Content -LiteralPath $log -Value "$([datetime]::Now) registry sync version=$manifestVer dir=$targetDir" -Encoding UTF8',
      '    }',
      '  }',
      '} catch { }',
      // 7) 启动新版并清理备份（成功才清；失败路径的备份留给用户/日志定位）
      'Start-Process -FilePath $target',
      'Remove-Item -LiteralPath $plan.backupDir -Recurse -Force -ErrorAction SilentlyContinue',
      'exit 0',
      '',
    ].join('\r\n');
    // v1.6.3 教训：先清历史日志，避免上次残留的 helper start 让本次握手误判成功
    // v1.8.5：改轮转——保留上一次安装日志为 dfl-update.log.1，跨版本证据不再被直接抹掉
    try {
      if (fs.existsSync(logPath)) fs.renameSync(logPath, logPath + '.1');
    } catch (_) {
      /* 不存在属正常 */
    }
    fs.writeFileSync(helperPath, '\uFEFF' + script, 'utf8');
    const helper = this.spawnHelper(helperPath, logPath);
    return { ok: true, helperPath, logPath, expectedVersion: expected, child: helper.child, started: helper.started };
  }

/**
   * v1.6.0：拉起助手脚本，并给出「脚本真的跑起来了」的回执。
   *
   * 1.5.9 现场：`spawn` 返回了子进程、`app.quit()` 正常执行，但助手脚本一行未跑（日志零行、
   * 安装目录零写入），用户看到「点了升级、程序关闭、版本没变」。原实现只看 spawn 有没有抛错，
   * 无 `error` 监听、无回执 → 必然静默。
   *
   * @returns {{child:*, started:Promise<{ok:boolean,reason:string,message:string}>}}
   */
  spawnHelper(helperPath, logPath) {
    const spawn = this._spawn || require('node:child_process').spawn;
    const started = this._waitHelperStarted(logPath);
    const self = this;
    let child = null;
    let triedWscript = false;
    let triedCmd = false;
    const psArgs = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', helperPath];

    /**
     * v1.6.5 主路径：wscript 中继。写一个 VBS（`sh.Run …, 0, False`：隐藏窗口、不等它结束），
     * 由 GUI 子系统程序 wscript.exe 去拉 powershell——它不依赖控制台，也不会在脚本运行的
     * 任何时刻露出控制台窗口（1.6.4 实机「重启弹出终端时闪一下」即 cmd 中继遗留的控制台）。
     * 成功返回子进程，失败（准备或拉起抛错）返回 null，由 cmd 中继兜底。
     */
    const launchWscriptRelay = () => {
      let vbsPath = '';
      try {
        vbsPath = path.join(this.tempRoot, 'dfl-launch-' + Date.now() + '.vbs');
        const quoted = psArgs.map((a, i) => (i === psArgs.length - 1 ? '"' + a + '"' : a));
        // VBS 字符串内的双引号需写成两个双引号
        const argLine = ('powershell.exe ' + quoted.join(' ')).replace(/"/g, '""');
        const vbs = ['Set sh = CreateObject("WScript.Shell")', 'sh.Run "' + argLine + '", 0, False'].join('\r\n');
        // UTF-16LE + BOM：wscript 读无 BOM 文本按系统 ANSI 解码，含中文的路径会乱码
        fs.writeFileSync(
          vbsPath,
          Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(vbs + '\r\n', 'utf16le')])
        );
      } catch (err) {
        this._note('[updater] wscript 中继准备失败：' + (err && err.message ? err.message : String(err)));
        return null;
      }
      try {
        const c = spawn('wscript.exe', [vbsPath], { detached: true, stdio: 'ignore', windowsHide: true });
        triedWscript = true;
        this._note('[updater] 已改用 wscript 中继拉起助手：' + vbsPath);
        return c;
      } catch (err) {
        this._note('[updater] wscript 中继拉起抛错：' + (err && err.message ? err.message : String(err)));
        return null;
      }
    };

    const watch = (c, tag) => {
      if (!c || typeof c.on !== 'function') return c;
      c.on('error', (err) => {
        const msg = err && err.message ? err.message : String(err);
        // v1.6.5：wscript 主路径起不来（组策略禁用 / ENOENT）→ 先退 cmd 中继再判失败
        if (tag === 'wscript' && !triedCmd) {
          self._note('[updater] wscript 中继拉起失败（' + msg + '），改用 cmd 中继兜底');
          let relay = null;
          try {
            relay = launchCmdRelay();
          } catch (err2) {
            self._note('[updater] cmd 中继兜底抛错：' + (err2 && err2.message ? err2.message : String(err2)));
          }
          if (relay) {
            child = watch(relay, 'cmd');
            return;
          }
        }
        if (typeof started.abort === 'function') {
          started.abort('spawn-error', '无法启动安装助手进程（' + tag + '）：' + msg);
        }
      });
      // v1.6.3：exit 只留痕，**不再作失败判据**。中继进程 60–80 ms 就会正常退出，
      // 沿用会把新拉法立刻误报成「安装助手进程提前退出（code=0）」。助手是否真在跑只看日志回执。
      c.on('exit', (code, signal) => {
        self._note('[updater] 拉起中继退出 via=' + tag + ' code=' + code + ' signal=' + signal + '（中继退出属正常，助手状态以日志回执为准）');
      });
      if (typeof c.unref === 'function') c.unref();
      return c;
    };

    /**
     * v1.6.5 兜底：cmd 中继。detached 直拉 powershell 时它是「控制台子系统程序」，
     * 无控制台即约 160 ms 内 code=0 空退、脚本一行不执行（1.6.1/1.6.2 实机失败的真正原因），
     * 所以保留 `start /b` 中继作为 wscript 不可用时的退路——但它会在会话里留下控制台，
     * 应用退出、桌面暴露时可能闪一下，因此不再首选。
     */
    const launchCmdRelay = () => {
      const c = spawn('cmd.exe', ['/c', 'start', '', '/b', 'powershell.exe'].concat(psArgs), {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
      triedCmd = true;
      return c;
    };

    const primary = launchWscriptRelay();
    if (primary) {
      child = watch(primary, 'wscript');
      return { child, started };
    }
    this._note('[updater] wscript 主路径不可用，改用 cmd 中继');
    try {
      child = watch(launchCmdRelay(), 'cmd');
    } catch (err) {
      this._note('[updater] cmd 中继兜底也抛错：' + (err && err.message ? err.message : String(err)));
      if (typeof started.abort === 'function') {
        started.abort('spawn-error', '无法启动安装助手进程：wscript 与 cmd 中继均不可用');
      }
      return { child: null, started };
    }
    return { child, started };
  }

  /** 内部诊断留痕：统一走注入的 logger，缺省静默（不污染测试输出） */
  _note(msg) {
    try {
      if (this.logger && typeof this.logger.log === 'function') this.logger.log(msg);
    } catch (_) {
      /* ignore */
    }
  }

  /**
   * 轮询助手日志直到出现首行 `helper start`，或超时 / 被提前判失败。
   * 返回的 Promise 额外挂 `abort(reason, message)`，供 spawn 异常与进程退出立刻终结等待。
   */
  _waitHelperStarted(logPath) {
    const self = this;
    let settled = false;
    let timer = null;
    let abortFn = null;
    const promise = new Promise((resolve) => {
      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        timer = null;
        resolve(result);
      };
      abortFn = (reason, message) => finish({ ok: false, reason, message });
      const deadline = Date.now() + HELPER_START_TIMEOUT_MS;
      const tick = () => {
        if (settled) return;
        if (self._helperLogHasStart(logPath)) {
          return finish({ ok: true, reason: 'started', message: '安装助手已启动' });
        }
        if (Date.now() >= deadline) {
          return finish({
            ok: false,
            reason: 'helper-not-started',
            message:
              '安装助手未在 ' +
              Math.round(HELPER_START_TIMEOUT_MS / 1000) +
              ' 秒内启动（可能被安全软件拦截或系统策略阻止）',
          });
        }
        timer = setTimeout(tick, HELPER_START_POLL_MS);
      };
      tick();
    });
    promise.abort = (reason, message) => {
      if (abortFn) abortFn(reason, message);
    };
    return promise;
  }

  _helperLogHasStart(logPath) {
    if (!logPath) return false;
    try {
      if (!this._exists(logPath)) return false;
      return String(this._readFile(logPath)).indexOf(HELPER_START_MARKER) >= 0;
    } catch (_) {
      return false;
    }
  }

  /**
   * v1.6.0：记录本次升级意图，供下次启动自检「到底升上了没有」。
   * 落 tempRoot（与下载件同目录），不在 userData 新增任何文件。
   */
  writeUpdateIntent(info) {
    try {
      this._ensureDir(this.tempRoot);
      const intentPath = path.join(this.tempRoot, UPDATE_INTENT_FILE);
      // v1.9.7（F12）：这里以前只写 6 个字段的白名单，把 commitUpdate 传进来的 backupPath 静默丢了——
      // 装后核对失败时 restoreInstallDir 拿不到备份路径，明明备份还在却提示「未找到可用备份」。
      const payload = {
        expectedVersion: String((info && info.expectedVersion) || ''),
        installerPath: String((info && info.installerPath) || ''),
        logPath: String((info && info.logPath) || ''),
        installDir: String((info && info.installDir) || ''),
        backupPath: String((info && info.backupPath) || ''),
        mode: String((info && info.mode) || 'installer'),
        committedAt: Date.now(),
        notified: false,
      };
      fs.writeFileSync(intentPath, JSON.stringify(payload, null, 2), 'utf8');
      return { ok: true, intentPath, intent: payload };
    } catch (err) {
      return {
        ok: false,
        reason: 'intent-write-failed',
        message: '无法记录升级意图：' + (err && err.message ? err.message : String(err)),
      };
    }
  }

  readUpdateIntent() {
    const intentPath = path.join(this.tempRoot, UPDATE_INTENT_FILE);
    try {
      if (!this._exists(intentPath)) return { ok: false, reason: 'intent-missing' };
      const data = JSON.parse(this._readFile(intentPath));
      if (!data || !data.expectedVersion) return { ok: false, reason: 'intent-invalid' };
      return { ok: true, intentPath, intent: data };
    } catch (err) {
      return {
        ok: false,
        reason: 'intent-invalid',
        message: '升级意图文件无法解析：' + (err && err.message ? err.message : String(err)),
      };
    }
  }

  clearUpdateIntent() {
    try {
      this._removeFile(path.join(this.tempRoot, UPDATE_INTENT_FILE));
      return { ok: true };
    } catch (_) {
      return { ok: false };
    }
  }
}

/** PowerShell 单引号字面量转义（把单引号翻倍，整体用单引号包裹） */
function psQuote(value) {
  return "'" + String(value == null ? '' : value).replace(/'/g, "''") + "'";
}

/**
 * v1.5.8 纠偏（r85）：助手脚本的「结束旧实例 + 等待文件解锁」公共片段。
 *
 * 现场缺陷：用户在旧版本仍在运行时点升级，NSIS 静默安装与便携版 Copy-Item 都会因
 * exe / app.asar 被占用而中止，表现为「未关闭旧版本而无法更新」。原脚本只有
 * `Wait-Process -Timeout 30`（被动等待，主进程异常退出或子进程残留时直接超时放行）。
 *
 * 现逻辑：等待本进程 → 按 PID 与按 exe 名强制结束 → 结束仍挂着安装目录文件的 python
 * 识别子进程 → 轮询目标 exe 是否可写 → 仍占用则写日志并 exit 3（旧版继续可用）。
 *
 * v1.9.8（F13）：1.9.6→1.9.7 之前那次真机失败（11:22:22 `still locked` → exit 3）说明原来的
 * 「15 秒等待 + 24×500ms（12 秒）轮询」不够——实测锁释放慢于 27 秒，且旧日志只有一句 still locked，
 * 锁源只能事后猜。现在：等待 30 秒、轮询扩到 120×500ms（60 秒），每 4 秒记一次占用者
 * （Get-LockHolders，只读，拿不到 ExecutablePath 就跳过）并顺手清掉仍常驻在安装目录下的进程，
 * 成功也落一行 `unlock ok after Xs`，便于下次直接看出等了多久。
 * 前置条件：调用方脚本里已定义 $mainPid / $installDir / $log，并把本进程 PID 传入。
 *
 * @param {string} targetVar 目标 exe 的 PowerShell 变量表达式（如 '$target'）
 * @param {string} logVar    日志路径的 PowerShell 变量表达式（如 '$log'）
 * @returns {string[]} 逐行脚本片段
 */
function buildUnlockBlock(targetVar, logVar) {
  return [
    'function Test-FileLocked($p) {',
    "  try { $s = [System.IO.File]::Open($p, 'Open', 'ReadWrite', 'None'); $s.Close(); $s.Dispose(); return $false } catch { return $true }",
    '}',
    // v1.9.8（F13）：只读地列出「谁在锁安装目录」——ExecutablePath 拿不到（跨权限）就跳过，
    // 不因取证失败影响解锁主流程。反斜杠用 [char]92 拼，避免引号转义埋坑。
    'function Get-LockHolders($dir) {',
    '  $out = @()',
    '  try {',
    '    Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | ForEach-Object {',
    '      $pth = $null',
    '      try { $pth = $_.ExecutablePath } catch {}',
    "      if ($pth -and $dir -and ($pth.StartsWith($dir + [string][char]92))) { $out += ($_.ProcessId.ToString() + ':' + $_.Name) }",
    '    }',
    '  } catch {}',
    "  return ($out -join ' / ')",
    '}',
    'if ($mainPid -gt 0) {',
    '  try { Wait-Process -Id $mainPid -Timeout 30 } catch {}',
    '  try { Stop-Process -Id $mainPid -Force -ErrorAction SilentlyContinue } catch {}',
    '}',
    '$exeName = [System.IO.Path]::GetFileNameWithoutExtension(' + targetVar + ')',
    'if ($exeName) { try { Stop-Process -Name $exeName -Force -ErrorAction SilentlyContinue } catch {} }',
    // 识别流水线残留的 python 子进程：仅结束命令行落在安装目录内的，避免误杀用户其它 python
    'try {',
    '  Get-CimInstance Win32_Process -Filter "Name=\'python.exe\' OR Name=\'python3.exe\'" | ForEach-Object {',
    '    if ($_.CommandLine -and $installDir -and $_.CommandLine -like ("*" + $installDir + "*")) {',
    '      Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue',
    '    }',
    '  }',
    '} catch {}',
    '$unlocked = $false',
    'for ($i = 0; $i -lt 120; $i++) {',
    '  if (-not (Test-FileLocked ' + targetVar + ')) { $unlocked = $true; break }',
    // 每 4 秒取证一次 + 补刀：常驻安装目录里的残留进程（含识别子进程的孙子进程）仍会咬住 exe
    '  if (($i % 8) -eq 0) {',
    '    $holders = Get-LockHolders $installDir',
    '    if ($holders) { Add-Content -LiteralPath ' + logVar + ' -Value "$([datetime]::Now) waiting lock holders=$holders" -Encoding UTF8 }',
    '    try {',
    '      Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | ForEach-Object {',
    '        $pth = $null',
    '        try { $pth = $_.ExecutablePath } catch {}',
    '        if ($pth -and $installDir -and ($pth.StartsWith($installDir + [string][char]92)) -and ($_.ProcessId -ne $PID)) {',
    '          Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue',
    '        }',
    '      }',
    '    } catch {}',
    '  }',
    '  Start-Sleep -Milliseconds 500',
    '}',
    'if ($unlocked) {',
    '  Add-Content -LiteralPath ' + logVar + ' -Value "$([datetime]::Now) unlock ok after $(0.5 * $i)s" -Encoding UTF8',
    '}',
    'if (-not $unlocked) {',
    '  Add-Content -LiteralPath ' + logVar + ' -Value "$([datetime]::Now) still locked: ' + targetVar + ' holders=$(Get-LockHolders $installDir)" -Encoding UTF8',
    '  exit 3',
    '}',
  ];
}

/**
 * v1.5.8 纠偏（r83/r84）：提取**简略更新内容**供弹窗展示——弹窗只给「新版本号 + 一句话说明」，
 * 不再把整段更新日志塞进弹窗。取值顺序：清单 summary 字段 > changelog 首条有效正文
 * （跳过 `## v1.5.8` 版本标题与 `### 小节` 标题、剥掉 Markdown 记号）> 兜底文案。
 * 旧清单没有 summary 也能拿到内容，不会出现空弹窗；限长避免撑破 580×480 的更新窗。
 */
function pickSummary(manifest) {
  const direct = String((manifest && manifest.summary) || '').trim();
  if (direct) return direct.slice(0, 200);

  const lines = String((manifest && manifest.changelog) || '').split(/\r?\n/);
  for (const line of lines) {
    const head = line.trim();
    if (!head) continue;
    if (/^#{1,6}\s/.test(head)) continue; // 版本标题与小节标题都不当作更新内容
    // 纯版本号开头的标题行（如「v1.5.8 更新窗自测」）同样不作为简略内容，与清单生成端口径一致
    if (/^v?\d+(\.\d+){1,3}(\s|$|[:：】、，,])/.test(head)) continue;
    const text = head.replace(/^[-*•]\s*/, '').replace(/\*\*/g, '').replace(/`/g, '').trim();
    if (!text) continue;
    return text.length > 120 ? text.slice(0, 120) + '…' : text;
  }
  return '修复若干问题并优化使用体验';
}

module.exports = {
  Updater,
  compareVersions,
  parseVersion,
  sha256File,
  isAbsoluteLike,
  classifyError,
  isHttpUrl,
  manifestBaseUrl,
  resolvePackageUrl,
  pickSummary,
  // v1.5.8：内置官方默认源、下载常量与失败文案（供设置页与自测用例复用）
  DEFAULT_UPDATE_SOURCE_URL,
  // v1.5.8 修订：清单超时/重试参数与传输层选择（供自测用例复用）
  MANIFEST_TIMEOUT_MS,
  MANIFEST_MAX_RETRIES,
  MANIFEST_RETRY_DELAY_MS,
  MANIFEST_RETRYABLE_REASONS,
  pickTransport,
  isLoopbackHost,
  DOWNLOAD_MAX_RETRIES,
  DOWNLOAD_RETRY_DELAY_MS,
  KEEP_FAILED_PACKAGES,
  DOWNLOAD_STALL_MS,
  DOWNLOAD_TOTAL_MS,
  // v1.6.1：按体积给足总时长 + 续传重试次数（供自测用例复用）
  DOWNLOAD_MIN_BYTES_PER_SEC,
  DOWNLOAD_MIN_TOTAL_MS,
  DOWNLOAD_RESUME_MAX_RETRIES,
  resolveTotalTimeout,
  describeDownloadFailure,
  classifyFetchError,
  // v1.6.0：助手启动回执与升级意图（供自测用例复用）
  HELPER_START_TIMEOUT_MS,
  HELPER_START_POLL_MS,
  HELPER_START_MARKER,
  UPDATE_INTENT_FILE,
  UPDATE_INTENT_TTL_MS,
};