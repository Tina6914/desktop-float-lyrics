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
    const base = { currentVersion, mode, sourceDir };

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
    fs.writeFileSync(helperPath, script, 'utf8');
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
    fs.writeFileSync(helperPath, script, 'utf8');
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

module.exports = { Updater, compareVersions, parseVersion, sha256File, isAbsoluteLike, classifyError };