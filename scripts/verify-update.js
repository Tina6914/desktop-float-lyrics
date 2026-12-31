'use strict';

/**
 * 本地简易更新逻辑测试（不启动真实安装、不触碰真实 %APPDATA%）
 *
 * 全部读写都在 os.tmpdir() 下的独立临时目录中完成：
 *   - 临时发布目录（模拟本地 / 局域网更新源，含 version.json + 安装包）
 *   - 临时 userData（模拟用户数据目录，用于断言“用户数据未被修改”）
 *   - 临时 tempRoot（Updater 复制安装包的目标目录）
 *
 * 运行：node scripts/verify-update.js
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const { Updater, compareVersions } = require('../js/updater');

let passed = 0;
let failed = 0;
const failures = [];

function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (err) {
    failed++;
    failures.push({ name, message: err && err.stack ? err.stack : String(err) });
    console.log(`  ✗ ${name}\n      ${err && err.message ? err.message : err}`);
  }
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function rmrf(p) {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-update-test-'));
const sourceDir = path.join(root, 'publish'); // 模拟发布 / 更新源目录
const userData = path.join(root, 'userData'); // 模拟用户数据目录
const tempRoot = path.join(root, 'temp'); // Updater 临时目录
fs.mkdirSync(sourceDir, { recursive: true });
fs.mkdirSync(userData, { recursive: true });

// 在“用户数据”里放一点仿真数据，断言更新逻辑绝不修改它
const cacheDir = path.join(userData, 'lyrics-cache');
fs.mkdirSync(cacheDir, { recursive: true });
fs.writeFileSync(path.join(cacheDir, 'song-a.json'), JSON.stringify({ key: 'song-a', units: [] }), 'utf8');
fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({ libraryPath: 'D:/music' }), 'utf8');
const userDataSnapshotBefore = snapshotDir(userData);

function snapshotDir(dir) {
  const out = {};
  const walk = (d) => {
    for (const name of fs.readdirSync(d)) {
      const full = path.join(d, name);
      const st = fs.statSync(full);
      if (st.isDirectory()) walk(full);
      else out[path.relative(dir, full)] = sha256(fs.readFileSync(full));
    }
  };
  walk(dir);
  return out;
}

function makeApp(version, opts = {}) {
  return {
    getVersion: () => version,
    isPackaged: opts.isPackaged !== undefined ? opts.isPackaged : true,
    getPath: (name) => {
      if (name === 'exe') return opts.exePath || path.join(root, 'app', '桌面悬浮歌词.exe');
      return userData;
    },
  };
}

function makeSettings(updateSourceDir) {
  const store = { updateSourceDir };
  return {
    get: (k) => store[k],
    set: (k, v) => {
      store[k] = v;
    },
    save: () => {},
  };
}

function writeManifest(overrides) {
  const base = {
    version: '1.2.0',
    changelog: '主歌词 26px；新增本地简易更新',
    setupPath: 'app-1.2.0-setup.exe',
    fileSize: 0,
    sha256: '',
  };
  return Object.assign(base, overrides);
}

function writeSource(manifest, setupContent, setupName) {
  const name = setupName || manifest.setupPath;
  const setupPath = path.isAbsolute(name) ? name : path.join(sourceDir, name);
  if (setupContent !== undefined) fs.writeFileSync(setupPath, setupContent);
  fs.writeFileSync(path.join(sourceDir, 'version.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return setupPath;
}

function clearSource() {
  for (const n of fs.readdirSync(sourceDir)) rmrf(path.join(sourceDir, n));
}

function makeUpdater(version, opts = {}) {
  // v1.5.8 纠偏（r92）：resolveSource / resolveSourceDir 不再读 settings.updateSourceDir，
  // 本地目录源只能通过开发者调试环境变量注入；逐个用例重设，保证仍指向本用例的假源目录
  process.env.UPDATE_SOURCE_DIR = opts.sourceDir || sourceDir;
  return new Updater({
    app: makeApp(version, opts),
    settings: makeSettings(opts.sourceDir || sourceDir),
    logger: { log() {}, error() {}, warn() {} },
    tempRoot,
    portableExecutableFile: opts.portableExecutableFile !== undefined ? opts.portableExecutableFile : null,
    copyFile: opts.copyFile,
    spawn: opts.spawn,
    readFile: opts.readFile,
    existsSync: opts.existsSync,
  });
}

function tempFiles() {
  try {
    return fs.readdirSync(tempRoot);
  } catch (_) {
    return [];
  }
}

console.log('本地简易更新逻辑测试');

/* ---------- 1. 版本比较 ---------- */
console.log('\n[版本比较]');
check('1.2.0 > 1.1.0', () => assert.strictEqual(compareVersions('1.2.0', '1.1.0'), 1));
check('1.10.0 > 1.2.0', () => assert.strictEqual(compareVersions('1.10.0', '1.2.0'), 1));
check('v1.2.0 == 1.2.0', () => assert.strictEqual(compareVersions('v1.2.0', '1.2.0'), 0));
check('1.1.0 < 1.2.0', () => assert.strictEqual(compareVersions('1.1.0', '1.2.0'), -1));

/* ---------- 2. 无新版本 ---------- */
console.log('\n[无新版本]');
check('当前 1.2.0，清单 1.2.0 → hasUpdate=false', () => {
  clearSource();
  const setup = Buffer.from('dummy-setup');
  const m = writeManifest({ fileSize: setup.length, sha256: sha256(setup) });
  writeSource(m, setup);
  const r = makeUpdater('1.2.0').check();
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.hasUpdate, false);
  assert.strictEqual(r.latestVersion, '1.2.0');
  assert.strictEqual(r.currentVersion, '1.2.0');
});

/* ---------- 3. 有新版本 ---------- */
console.log('\n[有新版本]');
let newSetupBuf;
check('当前 1.1.0，清单 1.2.0 → hasUpdate=true 且带更新日志', () => {
  clearSource();
  newSetupBuf = Buffer.from('this-is-new-setup-binary-v1.2.0');
  const m = writeManifest({ fileSize: newSetupBuf.length, sha256: sha256(newSetupBuf) });
  writeSource(m, newSetupBuf);
  const r = makeUpdater('1.1.0').check();
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.hasUpdate, true);
  assert.strictEqual(r.latestVersion, '1.2.0');
  assert.match(r.changelog, /26px/);
  assert.strictEqual(r.fileSize, newSetupBuf.length);
});

/* ---------- 3.5 清单版本低于当前：notifyOnMismatch（v1.1.2 新增可选字段） ---------- */
console.log('\n[版本序列修正：notifyOnMismatch]');
check('当前 1.2.0，清单 1.1.2 且 notifyOnMismatch=true → hasUpdate=true', () => {
  clearSource();
  const buf = Buffer.from('v112-setup-binary');
  const m = writeManifest({
    version: '1.1.2',
    setupPath: 'app-1.1.2-setup.exe',
    fileSize: buf.length,
    sha256: sha256(buf),
    notifyOnMismatch: true,
  });
  writeSource(m, buf);
  const r = makeUpdater('1.2.0').check();
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.hasUpdate, true);
  assert.strictEqual(r.latestVersion, '1.1.2');
  assert.strictEqual(r.currentVersion, '1.2.0');
});
check('同一清单去掉 notifyOnMismatch → 旧语义不变，hasUpdate=false', () => {
  clearSource();
  const buf = Buffer.from('v112-setup-binary');
  const m = writeManifest({
    version: '1.1.2',
    setupPath: 'app-1.1.2-setup.exe',
    fileSize: buf.length,
    sha256: sha256(buf),
  });
  writeSource(m, buf);
  const r = makeUpdater('1.2.0').check();
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.hasUpdate, false);
});
check('当前 1.1.2，清单 1.1.2 且 notifyOnMismatch=true → 版本相等不提示', () => {
  clearSource();
  const buf = Buffer.from('v112-setup-binary');
  const m = writeManifest({
    version: '1.1.2',
    setupPath: 'app-1.1.2-setup.exe',
    fileSize: buf.length,
    sha256: sha256(buf),
    notifyOnMismatch: true,
  });
  writeSource(m, buf);
  const r = makeUpdater('1.1.2').check();
  assert.strictEqual(r.hasUpdate, false);
});
check('notifyOnMismatch=true 不影响正常升级（清单更高 → hasUpdate=true）', () => {
  clearSource();
  const buf = Buffer.from('v120-setup-binary');
  const m = writeManifest({ fileSize: buf.length, sha256: sha256(buf), notifyOnMismatch: true });
  writeSource(m, buf);
  const r = makeUpdater('1.1.2').check();
  assert.strictEqual(r.hasUpdate, true);
});
check('旧清单缺该字段不得判为 invalid-manifest（向后兼容）', () => {
  clearSource();
  const buf = Buffer.from('legacy-binary');
  const m = writeManifest({ fileSize: buf.length, sha256: sha256(buf) });
  writeSource(m, buf);
  const r = makeUpdater('1.1.0').check();
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.hasUpdate, true);
});

/* ---------- 4. 以后再说（不下载、不产生临时文件） ---------- */
console.log('\n[以后再说：不下载、不退出、不替换]');
check('仅 check() 不产生任何临时安装包', () => {
  rmrf(tempRoot);
  makeUpdater('1.1.0').check();
  assert.deepStrictEqual(tempFiles(), []);
});

/* ---------- 5. 复制安装包 + 哈希校验通过 ---------- */
console.log('\n[复制安装包并校验]');
let stagedTempPath;
check('复制到临时目录成功、大小与 SHA-256 一致', () => {
  clearSource();
  const buf = Buffer.from('correct-setup-content-abc123');
  const m = writeManifest({ fileSize: buf.length, sha256: sha256(buf) });
  writeSource(m, buf);
  const updater = makeUpdater('1.1.0');
  const mr = updater.readManifest(sourceDir);
  assert.strictEqual(mr.ok, true);
  const staged = updater.stage(mr.manifest, sourceDir, 'installer');
  assert.strictEqual(staged.ok, true);
  assert.ok(fs.existsSync(staged.tempPath), '临时安装包应存在');
  assert.strictEqual(sha256(fs.readFileSync(staged.tempPath)), sha256(buf));
  stagedTempPath = staged.tempPath;
});

/* ---------- 6. 哈希错误 ---------- */
console.log('\n[安装包哈希错误]');
check('SHA-256 不一致 → 终止并删除临时文件', () => {
  rmrf(tempRoot);
  clearSource();
  const buf = Buffer.from('real-content-xxxx');
  const wrong = sha256(Buffer.from('different-content-yyyy'));
  const m = writeManifest({ fileSize: buf.length, sha256: wrong });
  writeSource(m, buf);
  const updater = makeUpdater('1.1.0');
  const mr = updater.readManifest(sourceDir);
  const staged = updater.stage(mr.manifest, sourceDir, 'installer');
  assert.strictEqual(staged.ok, false);
  assert.strictEqual(staged.reason, 'hash-mismatch');
  assert.deepStrictEqual(tempFiles(), [], '哈希错误后不得残留临时文件');
});

/* ---------- 7. 大小不符 ---------- */
console.log('\n[安装包大小不符]');
check('fileSize 与真实文件不一致 → size-mismatch', () => {
  rmrf(tempRoot);
  clearSource();
  const buf = Buffer.from('size-test');
  const m = writeManifest({ fileSize: buf.length + 999, sha256: sha256(buf) });
  writeSource(m, buf);
  const updater = makeUpdater('1.1.0');
  const mr = updater.readManifest(sourceDir);
  const staged = updater.stage(mr.manifest, sourceDir, 'installer');
  assert.strictEqual(staged.ok, false);
  assert.strictEqual(staged.reason, 'size-mismatch');
});

/* ---------- 8. 磁盘空间不足 ---------- */
console.log('\n[磁盘空间不足]');
check('复制抛 ENOSPC → reason=space，且不残留文件', () => {
  rmrf(tempRoot);
  clearSource();
  const buf = Buffer.from('space-test');
  const m = writeManifest({ fileSize: buf.length, sha256: sha256(buf) });
  writeSource(m, buf);
  const updater = makeUpdater('1.1.0', {
    copyFile: () => {
      const e = new Error('no space left on device');
      e.code = 'ENOSPC';
      throw e;
    },
  });
  const mr = updater.readManifest(sourceDir);
  const staged = updater.stage(mr.manifest, sourceDir, 'installer');
  assert.strictEqual(staged.ok, false);
  assert.strictEqual(staged.reason, 'space');
  assert.deepStrictEqual(tempFiles(), []);
});

/* ---------- 9. 文件缺失 ---------- */
console.log('\n[文件缺失]');
check('setupPath 指向不存在文件 → missing-file', () => {
  clearSource();
  const m = writeManifest({ fileSize: 10, sha256: sha256(Buffer.from('x')) });
  // 只写 version.json，不写安装包
  fs.writeFileSync(path.join(sourceDir, 'version.json'), JSON.stringify(m), 'utf8');
  const updater = makeUpdater('1.1.0');
  const mr = updater.readManifest(sourceDir);
  const staged = updater.stage(mr.manifest, sourceDir, 'installer');
  assert.strictEqual(staged.ok, false);
  assert.strictEqual(staged.reason, 'missing-file');
});

/* ---------- 10. 清单缺失 / 非法 / 字段缺失 / 源异常（v1.5.8 拆细原因码） ---------- */
console.log('\n[清单异常]');
check('源目录无 version.json → manifest-missing', () => {
  clearSource();
  const r = makeUpdater('1.1.0').check();
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'manifest-missing');
  assert.ok(String(r.message).indexOf('未找到 version.json') >= 0, r.message);
});
check('更新源文件夹不存在 → source-missing（与清单缺失区分开）', () => {
  const r = makeUpdater('1.1.0', { sourceDir: path.join(root, 'no-such-dir-42') }).check();
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'source-missing');
  assert.ok(String(r.message).indexOf('不存在') >= 0, r.message);
});
check('更新源路径是文件 → source-not-dir', () => {
  const aFile = path.join(root, 'a-file.txt');
  fs.writeFileSync(aFile, 'x', 'utf8');
  const r = makeUpdater('1.1.0', { sourceDir: aFile }).check();
  assert.strictEqual(r.reason, 'source-not-dir');
});
check('version.json 非法 JSON → manifest-parse', () => {
  clearSource();
  fs.writeFileSync(path.join(sourceDir, 'version.json'), '{ not json', 'utf8');
  const r = makeUpdater('1.1.0').check();
  assert.strictEqual(r.reason, 'manifest-parse');
});
check('缺少 sha256 字段 → manifest-invalid', () => {
  clearSource();
  const m = writeManifest({ fileSize: 1 });
  delete m.sha256;
  fs.writeFileSync(path.join(sourceDir, 'version.json'), JSON.stringify(m), 'utf8');
  const r = makeUpdater('1.1.0').check();
  assert.strictEqual(r.reason, 'manifest-invalid');
});
check('version.json 读取权限不足 → manifest-permission（不再笼统 unreachable）', () => {
  const updater = makeUpdater('1.1.0', {
    readFile: () => {
      const e = new Error('permission denied');
      e.code = 'EACCES';
      throw e;
    },
  });
  const r = updater.check();
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'manifest-permission');
  assert.ok(String(r.message).indexOf('权限') >= 0, r.message);
});

/* ---------- 11. 安装失败后旧版仍可启动（原程序文件不被触碰） ---------- */
console.log('\n[安装失败保留旧版]');
check('校验失败时原安装包 / 原程序文件保持不变', () => {
  rmrf(tempRoot);
  clearSource();
  const installDir = path.join(root, 'app');
  fs.mkdirSync(installDir, { recursive: true });
  const oldExe = path.join(installDir, '桌面悬浮歌词.exe');
  fs.writeFileSync(oldExe, 'OLD-PROGRAM-BINARY', 'utf8');
  const oldHash = sha256(fs.readFileSync(oldExe));

  const buf = Buffer.from('tampered-setup');
  const m = writeManifest({ fileSize: buf.length, sha256: sha256(Buffer.from('expected-different')) });
  writeSource(m, buf);
  const updater = makeUpdater('1.1.0', { exePath: oldExe });
  const mr = updater.readManifest(sourceDir);
  const staged = updater.stage(mr.manifest, sourceDir, 'installer');
  assert.strictEqual(staged.ok, false);
  assert.strictEqual(sha256(fs.readFileSync(oldExe)), oldHash, '旧主程序必须保持不变');
});

/* ---------- 12. 便携版 ---------- */
console.log('\n[绿色便携版]');
check('portable 模式 check 返回 portable 文件信息', () => {
  clearSource();
  const portBuf = Buffer.from('portable-new-binary');
  const setupBuf = Buffer.from('setup-binary');
  const m = writeManifest({
    fileSize: setupBuf.length,
    sha256: sha256(setupBuf),
    portablePath: 'app-1.2.0-portable.exe',
    portableSize: portBuf.length,
    portableSha256: sha256(portBuf),
  });
  const setupPath = path.join(sourceDir, m.setupPath);
  fs.writeFileSync(setupPath, setupBuf);
  const portPath = path.join(sourceDir, m.portablePath);
  fs.writeFileSync(portPath, portBuf);
  fs.writeFileSync(path.join(sourceDir, 'version.json'), JSON.stringify(m), 'utf8');

  const updater = makeUpdater('1.1.0', { portableExecutableFile: path.join(root, 'old-portable.exe') });
  const r = updater.check();
  assert.strictEqual(r.mode, 'portable');
  assert.strictEqual(r.portablePath, 'app-1.2.0-portable.exe');
  assert.strictEqual(r.portableSize, portBuf.length);
});
check('portable 文件 SHA 校验通过', () => {
  const before = fs.readdirSync(sourceDir);
  const m = JSON.parse(fs.readFileSync(path.join(sourceDir, 'version.json'), 'utf8'));
  const updater = makeUpdater('1.1.0', { portableExecutableFile: path.join(root, 'old-portable.exe') });
  const mr = updater.readManifest(sourceDir);
  const staged = updater.stage(mr.manifest, sourceDir, 'portable');
  assert.strictEqual(staged.ok, true, staged.message);
  assert.ok(fs.existsSync(staged.tempPath));
  // 源目录文件不应被修改
  assert.deepStrictEqual(fs.readdirSync(sourceDir).sort(), before.sort());
});

/* ---------- 13. 提交脚本内容正确（不真正启动进程） ---------- */
console.log('\n[准备安装：生成助手脚本]');
check('installer 助手脚本包含安装包路径、安装目录、目标 exe', () => {
  const captured = [];
  const updater = makeUpdater('1.1.0', {
    spawn: (cmd, args) => {
      captured.push({ cmd, args });
      return { unref() {} };
    },
  });
  const installDir = path.join(root, 'app');
  const res = updater.commitInstaller({
    tempPath: path.join(tempRoot, 'staged-setup.exe'),
    installDir,
    exeName: '桌面悬浮歌词.exe',
    pid: 12345,
  });
  assert.strictEqual(res.ok, true);
  const script = fs.readFileSync(res.helperPath, 'utf8');
  // v1.5.8 纠偏（r85）：不再只 Wait-Process 放行，改为 PID 入变量 → 等待 → 强制结束 → 轮询解锁后才安装
  assert.match(script, /\$mainPid = 12345/);
  // v1.9.8（F13）：等待窗口 15→30 秒（真机实测锁释放慢于 27 秒）
  assert.match(script, /Wait-Process -Id \$mainPid -Timeout 30/);
  assert.match(script, /Stop-Process -Id \$mainPid -Force/);
  assert.match(script, /function Test-FileLocked/);
  assert.match(script, /exit 3/);
  assert.ok(script.includes('staged-setup.exe'));
  assert.ok(script.includes('桌面悬浮歌词.exe'));
assert.strictEqual(captured.length, 1);
  // v1.6.5 起默认拉起通道改为 wscript + VBS（GUI 子系统 + SW_HIDE，升级重启阶段零控制台闪窗），
  // cmd/powershell 中继降为兜底；此处跟随默认通道，兜底路径由 verify-update-165 覆盖。
  assert.strictEqual(captured[0].cmd, 'wscript.exe');
});
check('portable 助手脚本等待退出后覆盖原 portable exe 再启动', () => {
  const updater = makeUpdater('1.1.0', { spawn: () => ({ unref() {} }) });
  const original = path.join(root, 'old-portable.exe');
  const res = updater.commitPortable({ tempPath: path.join(tempRoot, 'new-portable.exe'), originalExe: original, pid: 999 });
  assert.strictEqual(res.ok, true);
  const script = fs.readFileSync(res.helperPath, 'utf8');
  // v1.5.8 纠偏（r85/r86）：便携版同样先结束旧实例并等待解锁；替换失败重启旧版、保留临时件、写日志
  assert.match(script, /\$mainPid = 999/);
  assert.match(script, /Stop-Process -Name \$exeName -Force/);
  assert.match(script, /function Test-FileLocked/);
  assert.ok(script.includes('Copy-Item'));
  assert.ok(script.includes(original));
  assert.match(script, /-Force/);
  assert.ok(script.includes('portable copy fail'));
  assert.ok(script.includes('Start-Process -FilePath $original; exit 2'));
});

/* ---------- 14. 用户数据不被修改 ---------- */
console.log('\n[用户数据保护]');
check('全部操作后 userData 快照完全不变', () => {
  const after = snapshotDir(userData);
  assert.deepStrictEqual(after, userDataSnapshotBefore, 'userData 必须保持不变');
});
check('临时安装包只落在 tempRoot，不落到 userData / 源目录', () => {
  // 所有 dfl-* 临时文件应在 tempRoot；userData 中不应出现任何 dfl-*
  for (const f of fs.readdirSync(userData)) assert.ok(!/^dfl-/.test(f));
});

/* ---------- 汇总 ---------- */
console.log('\n================= 汇总 =================');
console.log(`通过 ${passed} 项，失败 ${failed} 项`);
if (failed) {
  console.log('\n失败详情：');
  for (const f of failures) console.log(`- ${f.name}\n${f.message}\n`);
}

// 清理临时目录
rmrf(root);

process.exit(failed ? 1 : 0);