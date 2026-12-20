'use strict';

/**
 * 本地 / 局域网简易更新（v1.2）
 *
 * 设计原则（严格约束）：
 * 1. 只从「更新源目录」读取 version.json 与安装包，不搭建外网服务器。
 * 2. 只复制 / 下载安装包到系统临时目录，绝不在发布目录里直接运行安装包。
 * 3. 复制后重新计算 SHA-256 与 version.json 对比，不一致即终止，旧版继续运行。
 * 4. 任何异常（文件缺失 / 目录不可达 / 哈希错误 / 磁盘空间不足 / 取消 / 安装失败）
 *    都不得强行替换程序，必须保留旧版正常运行。
 * 5. 更新只替换程序文件，绝不读取 / 修改 / 删除 / 清空 / 迁移 userData 下的
 *    lyrics-cache、settings.json、models、日志等用户数据。
 *
 * 说明：为便于用临时目录做单元测试，构造函数支持注入文件系统相关实现。
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const https = require('node:https');
const http = require('node:http');
const { URL } = require('node:url');

/** 版本号解析：允许前缀 v/V，忽略非数字段 */
function parseVersion(value) {
  return String(value == null ? '' : value)
    .trim()
    .replace(/^[vV]/, '')
    .split('.')
    .map((seg) => parseInt(seg, 10) || 0);
}

/** 语义化版本比较：a>b 返回 1，a<b 返回 -1，相等返回 0 */
function compareVersions(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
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

const MANIFEST_TIMEOUT_MS = 8000;
const MANIFEST_MAX_BYTES = 1024 * 1024;
const DOWNLOAD_STALL_MS = 20000;
// v1.5.7：总超时 10 分钟 → 30 分钟。实测本机到 GitHub 资产均速约 0.04 MB/s，
// 78 MB 量级的安装包在 10 分钟内必然 stall-free 但总时长耗尽（stageRemote 返回 timeout）。
// 停滞超时保持 20 秒不变：无数据仍按原策略立即失败并清理半截文件。
const DOWNLOAD_TOTAL_MS = 30 * 60 * 1000;
const DOWNLOAD_SPACE_MARGIN = 64 * 1024 * 1024;
const MAX_REDIRECTS = 3;

/** 给网络类失败打上有界的原因码，调用方据此静默处理 */
function makeError(code, message) {
  const err = new Error(message || String(code));
  err.code = String(code);
  return err;
}

/** 是否为 http(s) 绝对地址 */
function isHttpUrl(value) {
  const s = String(value == null ? '' : value).trim();
  return s.startsWith('http://') || s.startsWith('https://');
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
   * 更新源目录优先级：环境变量 UPDATE_SOURCE_DIR > settings.updateSourceDir > 默认目录
   */
  resolveSourceDir() {
    const fromEnv = process.env.UPDATE_SOURCE_DIR;
    if (fromEnv && String(fromEnv).trim()) return String(fromEnv).trim();

    if (this.settings) {
      const configured = this.settings.get('updateSourceDir');
      if (configured && String(configured).trim()) return String(configured).trim();
    }

    try {
      if (this.app.isPackaged) {
        return path.join(path.dirname(this.app.getPath('exe')), 'update');
      }
    } catch (_) {
      /* ignore */
    }
    return path.join(__dirname, '..', 'update');
  }

  /** 将清单里的相对路径按源目录解析为绝对路径 */
  resolvePackagePath(sourceDir, p) {
    const raw = String(p || '').trim();
    if (!raw) return '';
    if (isAbsoluteLike(raw)) return raw;
    return path.join(sourceDir, raw);
  }

  /** 读取并校验 version.json */
  readManifest(sourceDir) {
    const dir = sourceDir || this.resolveSourceDir();
    const manifestPath = path.join(dir, 'version.json');
    let raw;
    try {
      raw = this._readFile(manifestPath);
    } catch (err) {
      const cls = classifyError(err);
      if (cls === 'missing-file') {
        return { ok: false, reason: 'missing-manifest', message: '更新源目录未找到 version.json' };
      }
      return { ok: false, reason: 'unreachable', message: '更新源目录不可访问：' + (err && (err.message || err.code)) };
    }

    let manifest;
    try {
      manifest = JSON.parse(String(raw).replace(/^\uFEFF/, ''));
    } catch (_) {
      return { ok: false, reason: 'invalid-manifest', message: 'version.json 不是合法的 JSON' };
    }
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
      return { ok: false, reason: 'invalid-manifest', message: 'version.json 结构非法' };
    }
    for (const key of REQUIRED_FIELDS) {
      if (manifest[key] === undefined || manifest[key] === null || manifest[key] === '') {
        return { ok: false, reason: 'invalid-manifest', message: `version.json 缺少必填字段：${key}` };
      }
    }
    const size = Number(manifest.fileSize);
    if (!Number.isFinite(size) || size < 0) {
      return { ok: false, reason: 'invalid-manifest', message: 'version.json 的 fileSize 非法' };
    }
    return { ok: true, dir, manifest };
  }

  /**
   * 检查更新（只读，不下载）。
   * @returns {ok, hasUpdate, currentVersion, latestVersion, mode, sourceDir, changelog, ...}
   *          或 {ok:false, reason, message, currentVersion, mode, sourceDir}
   */
  check() {
    const sourceDir = this.resolveSourceDir();
    const currentVersion = this.getCurrentVersion();
    const mode = this.getMode();
    const base = { currentVersion, mode, sourceDir, sourceKind: 'local' };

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

    const info = Object.assign({ ok: true, hasUpdate }, base, {
      latestVersion,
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

  /** 读取「更新源地址」：未配置或非法返回空串 */
  resolveManifestUrl() {
    if (!this.settings || typeof this.settings.get !== 'function') return '';
    try {
      return String(this.settings.get('updateSourceUrl') || '').trim();
    } catch (_) {
      return '';
    }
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
        let mod;
        try {
          mod = String(target).startsWith('https:') ? https : http;
        } catch (err) {
          reject(err);
          return;
        }
        const req = mod.get(
          target,
          { timeout: timeoutMs, headers: { 'User-Agent': 'desktop-float-lyrics', Accept: 'application/json, text/plain, */*' } },
          (res) => {
            const code = Number(res.statusCode) || 0;
            const location = res.headers && res.headers.location ? String(res.headers.location) : '';
            if (code >= 300 && code < 400 && location) {
              res.resume();
              if (left <= 0) {
                reject(makeError('too-many-redirects', '重定向次数过多'));
                return;
              }
              let next = '';
              try {
                next = new URL(location, target).toString();
              } catch (_) {
                reject(makeError('bad-redirect', '重定向地址非法'));
                return;
              }
              go(next, left - 1);
              return;
            }
            if (code !== 200) {
              res.resume();
              reject(makeError('http-' + code, 'HTTP ' + code));
              return;
            }
            const chunks = [];
            let total = 0;
            let over = false;
            res.on('data', (chunk) => {
              total += chunk.length;
              if (total > maxBytes) {
                over = true;
                res.destroy();
                return;
              }
              chunks.push(chunk);
            });
            res.on('error', (err) => reject(err));
            res.on('close', () => {
              if (over) reject(makeError('too-large', '清单内容过大'));
            });
            res.on('end', () => {
              if (over) return;
              resolve(Buffer.concat(chunks).toString('utf8').replace(/^﻿/, ''));
            });
          }
        );
        req.setTimeout(timeoutMs, () => req.destroy(makeError('timeout', '请求超时')));
        req.on('error', (err) => reject(err));
      };
      go(url, startLeft);
    });
  }

  /**
   * 流式下载文件到 destPath，边写边算 SHA-256。
   * 超时 / 停滞 / HTTP 非 200 / 超出清单声明大小：一律删除半截文件并 reject，绝不留给调用方安装。
   */
  downloadFile(url, destPath, options) {
    if (this._downloadFile) return this._downloadFile(url, destPath, options);
    const opts = options || {};
    const expectedSize = Number(opts.expectedSize) > 0 ? Number(opts.expectedSize) : 0;
    const stallMs = Number(opts.stallMs) > 0 ? Number(opts.stallMs) : DOWNLOAD_STALL_MS;
    const totalMs = Number(opts.totalTimeoutMs) > 0 ? Number(opts.totalTimeoutMs) : DOWNLOAD_TOTAL_MS;
    const startLeft = Number.isFinite(Number(opts.redirects)) && Number(opts.redirects) >= 0 ? Number(opts.redirects) : MAX_REDIRECTS;
    return new Promise((resolve, reject) => {
      const hash = crypto.createHash('sha256');
      let settled = false;
      let bytes = 0;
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
        try { fs.rmSync(destPath, { force: true }); } catch (_) { /* ignore */ }
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimers();
        try { if (req) req.destroy(); } catch (_) { /* ignore */ }
        dropPartial();
        reject(err);
      };
      const kickStall = () => {
        if (stallTimer) clearTimeout(stallTimer);
        stallTimer = setTimeout(() => fail(makeError('stalled', '下载长时间无数据')), stallMs);
      };

      const go = (target, left) => {
        let mod;
        try {
          mod = String(target).startsWith('https:') ? https : http;
        } catch (err) {
          fail(err);
          return;
        }
        if (!totalTimer) totalTimer = setTimeout(() => fail(makeError('timeout', '下载超时')), totalMs);
        kickStall();
        req = mod.get(target, { timeout: stallMs, headers: { 'User-Agent': 'desktop-float-lyrics' } }, (res) => {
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
          if (code !== 200) {
            res.resume();
            fail(makeError('http-' + code, 'HTTP ' + code));
            return;
          }
          out = fs.createWriteStream(destPath);
          out.on('error', (err) => fail(err));
          res.on('data', (chunk) => {
            bytes += chunk.length;
            hash.update(chunk);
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
            resolve({ size: bytes, sha256: hash.digest('hex'), destPath });
          };
          res.on('end', () => {
            if (settled) return;
            if (out.writableFinished || out.finished) finish();
            else out.once('finish', finish);
          });
        });
        req.setTimeout(stallMs, () => req.destroy(makeError('stalled', '下载停滞')));
        req.on('error', (err) => fail(err));
      };

      go(url, startLeft);
    });
  }

  /** 从远程地址拉取并校验 version.json；任何网络与格式问题都归一为失败结果（不抛出） */
  readManifestRemote(manifestUrl) {
    const url = String(manifestUrl || '').trim();
    if (!isHttpUrl(url)) {
      return Promise.resolve({ ok: false, reason: 'no-source-url', message: '未配置更新源地址' });
    }
    return this.fetchText(url)
      .then((raw) => {
        let manifest;
        try {
          manifest = JSON.parse(String(raw).replace(/^﻿/, ''));
        } catch (_) {
          return { ok: false, reason: 'invalid-manifest', message: 'version.json 不是合法的 JSON' };
        }
        if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
          return { ok: false, reason: 'invalid-manifest', message: 'version.json 结构非法' };
        }
        for (const key of REQUIRED_FIELDS) {
          if (manifest[key] === undefined || manifest[key] === null || manifest[key] === '') {
            return { ok: false, reason: 'invalid-manifest', message: 'version.json 缺少必填字段：' + key };
          }
        }
        const size = Number(manifest.fileSize);
        if (!Number.isFinite(size) || size < 0) {
          return { ok: false, reason: 'invalid-manifest', message: 'version.json 的 fileSize 非法' };
        }
        return { ok: true, manifest, url };
      })
      .catch(() => ({ ok: false, reason: 'remote-unreachable', message: '更新源暂时不可用' }));
  }

  /** 检查远程更新源（只读，不下载） */
  checkRemote(manifestUrl) {
    const currentVersion = this.getCurrentVersion();
    const mode = this.getMode();
    const base = { currentVersion, mode, sourceKind: 'remote', sourceUrl: manifestUrl };
    return this.readManifestRemote(manifestUrl).then((res) => {
      if (!res.ok) return Object.assign({ ok: false }, base, { reason: res.reason, message: res.message });
      const manifest = res.manifest;
      const latestVersion = String(manifest.version).trim();
      const cmp = compareVersions(latestVersion, currentVersion);
      const hasUpdate = cmp > 0 || (manifest.notifyOnMismatch === true && cmp !== 0);
      const info = Object.assign({ ok: true, hasUpdate }, base, {
        latestVersion,
        changelog: String(manifest.changelog || ''),
        setupPath: String(manifest.setupPath || ''),
        fileSize: Number(manifest.fileSize),
        sha256: String(manifest.sha256 || ''),
        manifest,
      });
      if (mode === 'portable') {
        info.portablePath = manifest.portablePath ? String(manifest.portablePath) : '';
        info.portableSize = manifest.portableSize != null ? Number(manifest.portableSize) : null;
        info.portableSha256 = manifest.portableSha256 ? String(manifest.portableSha256) : '';
      }
      return info;
    });
  }

  /** 统一检查入口：配置了更新源地址走远程，未配置则完全沿用原有本地 / 局域网目录源逻辑 */
  checkAuto() {
    const url = this.resolveManifestUrl();
    if (url) return this.checkRemote(url);
    return Promise.resolve(this.check());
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
   * 从远程地址下载安装包到系统临时目录并复算大小 + SHA-256。
   * 失败（地址不可用 / 中断 / 大小或哈希不一致 / 空间不足）一律删除半截文件并返回失败结果，
   * 调用方据此终止更新：旧版继续运行，绝不替换正在使用的程序文件。
   */
  stageRemote(manifest, manifestUrl, kind, onProgress) {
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

    let fileName = 'dfl-' + kind;
    try {
      const base = decodeURIComponent(new URL(url).pathname.split('/').pop());
      if (base) fileName = base;
    } catch (_) {
      /* ignore */
    }
    const destPath = path.join(this.tempRoot, `dfl-${kind}-${Date.now()}-${fileName}`);

    return Promise.resolve()
      .then(() => {
        this._ensureDir(this.tempRoot);
        this.assertFreeSpace(expectedSize);
      })
      .then(() =>
        this.downloadFile(url, destPath, {
          expectedSize: Number.isFinite(expectedSize) && expectedSize > 0 ? expectedSize : 0,
          onProgress:
            typeof onProgress === 'function'
              ? (loaded) => {
                  try {
                    onProgress({ loaded, total: Number.isFinite(expectedSize) ? expectedSize : 0, fileName });
                  } catch (_) {
                    /* ignore */
                  }
                }
              : null,
        })
      )
      .then((res) => {
        if (expectedSha && String(res.sha256).toLowerCase() !== expectedSha.toLowerCase()) {
          this.safeRemove(destPath);
          return { ok: false, reason: 'hash-mismatch', message: '安装包校验失败（SHA-256 不一致），已终止更新' };
        }
        return { ok: true, tempPath: destPath, size: res.size, fileName, url };
      })
      .catch((err) => {
        this.safeRemove(destPath);
        const code = err && err.code ? String(err.code) : 'network';
        return { ok: false, reason: code, message: '安装包下载未完成，已终止更新' };
      });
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
    const { tempPath, installDir, exeName, pid } = opts;
    const helperPath = path.join(this.tempRoot, `dfl-install-${Date.now()}.ps1`);
    const targetExe = path.join(installDir, exeName);
    const script = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      `try { Wait-Process -Id ${Number(pid) || 0} -Timeout 30 } catch {}`,
      `Start-Process -FilePath ${psQuote(tempPath)} -ArgumentList '/S', ${psQuote('/D=' + installDir)} -Wait`,
      `Start-Process -FilePath ${psQuote(targetExe)}`,
      '',
    ].join('\r\n');
    // v1.5.7：补 UTF-8 BOM。Windows PowerShell 5.1 对无 BOM 的 .ps1 按系统 ANSI（GBK）解码，
    // 安装目录或 exe 文件名含中文时路径会被解码成乱码，导致 NSIS 静默安装不落地（实测缺陷）。
    fs.writeFileSync(helperPath, '\uFEFF' + script, 'utf8');
    this.spawnHelper(helperPath);
    return { ok: true, helperPath };
  }

  /**
   * 生成并启动「便携版」更新助手脚本：
   * 等待当前 portable 进程退出 → 用新版文件覆盖原 exe → 启动新版。
   * 原 exe 被占用 / 覆盖失败时保留旧文件并提示，不删除旧文件。
   */
  commitPortable(opts) {
    const { tempPath, originalExe, pid } = opts;
    const helperPath = path.join(this.tempRoot, `dfl-portable-${Date.now()}.ps1`);
    const script = [
      "$ErrorActionPreference = 'SilentlyContinue'",
      `try { Wait-Process -Id ${Number(pid) || 0} -Timeout 30 } catch {}`,
      `try { Copy-Item -LiteralPath ${psQuote(tempPath)} -Destination ${psQuote(originalExe)} -Force -ErrorAction Stop } catch { exit 2 }`,
      `Start-Process -FilePath ${psQuote(originalExe)}`,
      `Remove-Item -LiteralPath ${psQuote(tempPath)} -Force -ErrorAction SilentlyContinue`,
      '',
    ].join('\r\n');
    // v1.5.7：补 UTF-8 BOM。Windows PowerShell 5.1 对无 BOM 的 .ps1 按系统 ANSI（GBK）解码，
    // 安装目录或 exe 文件名含中文时路径会被解码成乱码，导致 NSIS 静默安装不落地（实测缺陷）。
    fs.writeFileSync(helperPath, '\uFEFF' + script, 'utf8');
    this.spawnHelper(helperPath);
    return { ok: true, helperPath };
  }

  spawnHelper(helperPath) {
    const spawn = this._spawn || require('node:child_process').spawn;
    const child = spawn(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', helperPath],
      { detached: true, stdio: 'ignore', windowsHide: true }
    );
    if (child && typeof child.unref === 'function') child.unref();
    return child;
  }
}

/** PowerShell 单引号字面量转义（把单引号翻倍，整体用单引号包裹） */
function psQuote(value) {
  return "'" + String(value == null ? '' : value).replace(/'/g, "''") + "'";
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
};