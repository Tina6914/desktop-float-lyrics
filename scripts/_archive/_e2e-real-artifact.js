'use strict';

/* 临时：用真实发布产物（dist/version.json + 1.2.0 安装包）作为更新源，
 * 模拟旧版 1.1.0 检查更新并复制校验，验证真实产物可通过 SHA-256 校验。 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');
const crypto = require('node:crypto');

const { Updater } = require('../js/updater');

const distDir = path.resolve('dist');
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-e2e-temp-'));

function sha(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

const manifest = JSON.parse(fs.readFileSync(path.join(distDir, 'version.json'), 'utf8'));

function makeUpdater(version, portable) {
  // v1.5.8 纠偏（r92）：本地目录源改由调试环境变量注入（settings.updateSourceDir 已被忽略）
  process.env.UPDATE_SOURCE_DIR = distDir;
  return new Updater({
    app: {
      getVersion: () => version,
      isPackaged: true,
      getPath: (n) => (n === 'exe' ? path.join(distDir, 'win-unpacked', '桌面悬浮歌词.exe') : tempRoot),
    },
    settings: { get: () => undefined, save() {} },
    logger: { log() {}, error() {}, warn() {} },
    tempRoot,
    portableExecutableFile: portable ? path.join(tempRoot, 'old-portable.exe') : null,
    spawn: () => ({ unref() {} }),
  });
}

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass++;
    console.log('  ✓', name);
  } catch (e) {
    fail++;
    console.log('  ✗', name, '=>', e.message);
  }
}

console.log('真实产物端到端校验');
console.log('  发布目录:', distDir);
console.log('  清单版本:', manifest.version);

check('旧版 1.1.0 检查到 1.2.0 更新，大小与 SHA 与清单一致', () => {
  const r = makeUpdater('1.1.0', false).check();
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.hasUpdate, true);
  assert.strictEqual(r.latestVersion, '1.2.0');
  assert.strictEqual(r.fileSize, manifest.fileSize);
  assert.strictEqual(r.sha256, manifest.sha256);
});

check('安装版：复制到临时目录并 SHA-256 校验通过', () => {
  const updater = makeUpdater('1.1.0', false);
  const mr = updater.readManifest(distDir);
  assert.strictEqual(mr.ok, true);
  const staged = updater.stage(mr.manifest, distDir, 'installer');
  assert.strictEqual(staged.ok, true, staged.message);
  assert.strictEqual(sha(staged.tempPath), manifest.sha256, '复制后的 SHA 应与清单一致');
  fs.rmSync(staged.tempPath, { force: true });
});

check('便携版：识别 portable 清单并 SHA-256 校验通过', () => {
  const updater = makeUpdater('1.1.0', true);
  const r = updater.check();
  assert.strictEqual(r.mode, 'portable');
  assert.strictEqual(r.portableSize, manifest.portableSize);
  const mr = updater.readManifest(distDir);
  const staged = updater.stage(mr.manifest, distDir, 'portable');
  assert.strictEqual(staged.ok, true, staged.message);
  assert.strictEqual(sha(staged.tempPath), manifest.portableSha256);
  fs.rmSync(staged.tempPath, { force: true });
});

check('当前已是最新 1.2.0 时 hasUpdate=false', () => {
  const r = makeUpdater('1.2.0', false).check();
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.hasUpdate, false);
});

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
fs.rmSync(tempRoot, { recursive: true, force: true });
process.exit(fail ? 1 : 0);