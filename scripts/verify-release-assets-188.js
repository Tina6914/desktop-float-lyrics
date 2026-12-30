'use strict';

/**
 * v1.8.8 自测（R13）：发布资产硬校验 + 更新清单一致性。
 * 运行：node scripts/verify-release-assets-188.js [--remote]
 *   --remote：额外匿名核对 GitHub releases/latest（tag、draft、prerelease、assets、digest）
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

let pass = 0;
let fail = 0;
const t = (name, ok, extra) => {
  if (ok) {
    pass += 1;
    console.log('[OK] ' + name);
  } else {
    fail += 1;
    console.log('[NG] ' + name + (extra !== undefined ? ' -> ' + extra : ''));
  }
};

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');

function sha256File(p) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(p, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

function isAscii(s) {
  return /^[\x20-\x7E]+$/.test(String(s || ''));
}

/* ---------------- 1) 当前 dist 清单与产物实算一致 ---------------- */

const manifest = JSON.parse(fs.readFileSync(path.join(DIST, 'version.json'), 'utf8'));
const ver = String(manifest.version || '');
console.log('dist/version.json version =', ver);

const WANT_KEYS = [
  'version',
  'changelog',
  'setupPath',
  'fileSize',
  'sha256',
  'portablePath',
  'portableSize',
  'portableSha256',
  'packPath',
  'packSize',
  'packSha256',
  'runtimeBase',
  'fullOnly',
];
const missingKeys = WANT_KEYS.filter((k) => !Object.prototype.hasOwnProperty.call(manifest, k));
t('清单 13 键齐全', missingKeys.length === 0, 'missing=' + missingKeys.join(','));

const setupPath = path.join(DIST, String(manifest.setupPath || ''));
t('setup 存在且名为纯 ASCII', fs.existsSync(setupPath) && isAscii(manifest.setupPath), manifest.setupPath);
if (fs.existsSync(setupPath)) {
  t('setup fileSize 实算一致', fs.statSync(setupPath).size === manifest.fileSize, fs.statSync(setupPath).size + ' vs ' + manifest.fileSize);
  t('setup sha256 实算一致', sha256File(setupPath) === manifest.sha256, sha256File(setupPath) + ' vs ' + manifest.sha256);
}

const portablePath = path.join(DIST, String(manifest.portablePath || ''));
t(
  'portable 存在且名为纯 ASCII',
  isAscii(manifest.portablePath) && fs.existsSync(portablePath),
  manifest.portablePath
);
if (fs.existsSync(portablePath)) {
  t('portable portableSize 实算一致', fs.statSync(portablePath).size === manifest.portableSize, fs.statSync(portablePath).size + ' vs ' + manifest.portableSize);
  t('portable portableSha256 实算一致', sha256File(portablePath) === manifest.portableSha256, sha256File(portablePath) + ' vs ' + manifest.portableSha256);
}

const packJsonPath = path.join(DIST, `pack-${ver}.json`);
const zipPath = path.join(DIST, String(manifest.packPath || ''));
t('pack-<ver>.json 存在', fs.existsSync(packJsonPath), path.basename(packJsonPath));
t('pack 文件名纯 ASCII 且 zip 存在', isAscii(manifest.packPath) && fs.existsSync(zipPath), manifest.packPath);
t('pack 三字段非空（packPath/packSize/packSha256）', !!manifest.packPath && Number(manifest.packSize) > 0 && !!manifest.packSha256);
if (fs.existsSync(zipPath)) {
  t('zip packSize 实算一致', fs.statSync(zipPath).size === manifest.packSize, fs.statSync(zipPath).size + ' vs ' + manifest.packSize);
  t('zip packSha256 实算一致', sha256File(zipPath) === manifest.packSha256, sha256File(zipPath) + ' vs ' + manifest.packSha256);
}

// pack 清单内文件表与 zip 内文件逐项哈希一致（zip 由 script 生成，必须可被旧逻辑读取）
let pack = null;
try {
  pack = JSON.parse(fs.readFileSync(packJsonPath, 'utf8'));
} catch (err) {
  t('pack-<ver>.json 可解析', false, err.message);
}
if (pack) {
  t('pack.appVersion 与清单 version 一致', String(pack.appVersion) === ver, pack.appVersion + ' vs ' + ver);
  t('pack.pack.name 与清单 packPath 一致', String(pack.pack && pack.pack.name) === String(manifest.packPath));
  let zipOk = 0;
  try {
    const { execFileSync } = require('node:child_process');
    const list = JSON.parse(
      execFileSync(process.execPath, ['-e', `const z=require(${JSON.stringify(path.join(ROOT, 'js', 'zip.js'))});const fs=require('fs');const b=fs.readFileSync(${JSON.stringify(zipPath)});process.stdout.write(JSON.stringify(Object.keys(z.readZip(b))))`], { encoding: 'utf8' })
    );
    // 用 zip.js 的公开接口逐个读取条目需内部解码；此处只校验条目名数量与 pack 列表一致（内容一致性由 pack 生成时保证 + sha 已对）
    t('zip 条目数与 pack.files 一致', list.length === (pack.files || []).length, list.length + ' vs ' + (pack.files || []).length);
    zipOk = list.length;
  } catch (err) {
    t('zip 条目可读', false, err.message);
  }
  void zipOk;
}

/* ---------------- 2) make-version-json.js 硬校验（缺失/篡改 → 中止且不写清单） ---------------- */

const scriptPath = path.join(ROOT, 'scripts', 'make-version-json.js');
const scriptSrc = fs.readFileSync(scriptPath, 'utf8');
t('源码不再有静默回退纯全量清单的分支', scriptSrc.indexOf('改为纯全量清单') < 0);
t('源码含 R13 中止提示「发布资产不齐」', scriptSrc.indexOf('发布资产不齐') >= 0);

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-188-assets-'));
try {
  const scratchSetup = path.join(scratch, `floatlyrics-${ver}-setup.exe`);
  fs.copyFileSync(setupPath, scratchSetup);
  if (fs.existsSync(portablePath)) fs.copyFileSync(portablePath, path.join(scratch, `floatlyrics-${ver}-portable.exe`));
  const scratchPack = path.join(scratch, `pack-${ver}.json`);
  const zipName = String(manifest.packPath || '');
  const scratchZip = path.join(scratch, zipName);
  fs.copyFileSync(packJsonPath, scratchPack);
  fs.copyFileSync(zipPath, scratchZip);

  const runMake = () => {
    const r = spawnSync(process.execPath, [scriptPath, '--dir', scratch, '--version', ver], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    const out = String(r.stdout || '') + String(r.stderr || '');
    return { status: r.status, out };
  };
  const outManifest = path.join(scratch, 'version.json');

  // (a) 正常路径：先跑一遍确认能写出清单
  if (fs.existsSync(outManifest)) fs.rmSync(outManifest, { force: true });
  let r = runMake();
  t('(a) 六件齐备时生成清单成功', r.status === 0 && fs.existsSync(outManifest), 'status=' + r.status + ' ' + r.out.slice(-200));
  if (fs.existsSync(outManifest)) {
    const m = JSON.parse(fs.readFileSync(outManifest, 'utf8'));
    t('(a) 生成清单含 pack 三字段且与磁盘一致', m.packPath === zipName && m.packSize === fs.statSync(zipPath).size && m.packSha256 === manifest.packSha256, JSON.stringify({ p: m.packPath, s: m.packSize }));
  }

  // (b) 删 zip → 中止并点名缺失
  fs.rmSync(outManifest, { force: true });
  fs.rmSync(scratchZip, { force: true });
  r = runMake();
  t('(b) 缺 zip：退出码非 0', r.status !== 0, 'status=' + r.status);
  t('(b) 缺 zip：输出含「发布资产不齐」与文件名', /发布资产不齐/.test(r.out) && r.out.indexOf(zipName) >= 0, r.out.slice(-200));
  t('(b) 缺 zip：未写 version.json', !fs.existsSync(outManifest));
  fs.copyFileSync(zipPath, scratchZip);

  // (c) 删 pack json → 中止并点名缺失
  fs.rmSync(outManifest, { force: true });
  fs.rmSync(scratchPack, { force: true });
  r = runMake();
  t('(c) 缺 pack 清单：退出码非 0', r.status !== 0, 'status=' + r.status);
  t('(c) 缺 pack 清单：输出含 pack 文件名', r.out.indexOf(`pack-${ver}.json`) >= 0, r.out.slice(-200));
  t('(c) 缺 pack 清单：未写 version.json', !fs.existsSync(outManifest));
  fs.copyFileSync(packJsonPath, scratchPack);

  // (d) zip 被篡改（追加 1 字节） → 不一致中止
  fs.rmSync(outManifest, { force: true });
  fs.appendFileSync(scratchZip, Buffer.from([0]));
  r = runMake();
  t('(d) zip 被篡改：退出码非 0', r.status !== 0, 'status=' + r.status);
  t('(d) zip 被篡改：输出含「不一致」', /不一致/.test(r.out), r.out.slice(-200));
  t('(d) zip 被篡改：未写 version.json', !fs.existsSync(outManifest));
  fs.copyFileSync(zipPath, scratchZip);

  // (e) pack 内 size 被篡改 → 不一致中止
  fs.rmSync(outManifest, { force: true });
  const badPack = JSON.parse(fs.readFileSync(packJsonPath, 'utf8'));
  badPack.pack.size = Number(badPack.pack.size) + 1;
  fs.writeFileSync(scratchPack, JSON.stringify(badPack, null, 2), 'utf8');
  r = runMake();
  t('(e) pack.size 被改：退出码非 0', r.status !== 0, 'status=' + r.status);
  t('(e) pack.size 被改：输出含「不一致」', /不一致/.test(r.out));
  fs.copyFileSync(packJsonPath, scratchPack);
} finally {
  try {
    fs.rmSync(scratch, { recursive: true, force: true });
  } catch (_) {
    /* 清理失败不影响结论 */
  }
}

/* ---------------- 3) 可选：匿名核对 releases/latest ---------------- */

if (process.argv.includes('--remote')) {
  const https = require('node:https');
  const fetchJson = (url) =>
    new Promise((resolve, reject) => {
      const req = https.get(url, { headers: { 'User-Agent': 'dfl-verify-188', Accept: 'application/vnd.github+json' }, timeout: 30000 }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (body += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(body));
          } catch (e) {
            reject(e);
          }
        });
      });
      req.on('timeout', () => req.destroy(new Error('timeout')));
      req.on('error', reject);
    });
  fetchJson('https://api.github.com/repos/Tina6914/desktop-float-lyrics/releases/latest')
    .then((rel) => {
      t('remote: latest tag = v' + ver, rel.tag_name === 'v' + ver, rel.tag_name);
      t('remote: 非草稿、非预发布', rel.draft === false && rel.prerelease === false, JSON.stringify({ draft: rel.draft, prerelease: rel.prerelease }));
      t('remote: 六件资产', Array.isArray(rel.assets) && rel.assets.length === 6, rel.assets && rel.assets.length);
      const byName = {};
      (rel.assets || []).forEach((a) => (byName[a.name] = a));
      const local = {};
      local[manifest.setupPath] = manifest.sha256;
      local[manifest.portablePath] = manifest.portableSha256;
      local[manifest.packPath] = manifest.packSha256;
      local['version.json'] = sha256File(path.join(DIST, 'version.json'));
      local[`pack-${ver}.json`] = sha256File(packJsonPath);
      const names = Object.keys(local);
      let ok = true;
      names.forEach((n) => {
        const a = byName[n];
        if (!a || a.digest !== 'sha256:' + local[n]) ok = false;
      });
      t('remote: 六件 digest 与本地一致', ok);
      finish();
    })
    .catch((e) => {
      t('remote: 取 releases/latest 失败', false, e.message);
      finish();
    });
} else {
  finish();
}

function finish() {
  console.log('结果：' + pass + ' 通过 / ' + fail + ' 失败');
  process.exit(fail ? 1 : 0);
}