'use strict';

/**
 * v1.6.6 专项：目录模拟增量（端到端，不联网、不启动 exe）
 *
 * 造两个合成版本（prev / next），用真实的 `scripts/make-pack.js` 生成增量产物，
 * 再在 prev 的副本上走一遍「扫描 → 求差 → 解包 → 备份 → 覆盖/新增 → 删除 → 落账 → exe 块补丁」，
 * 最后逐文件比对：结果必须与 next 的业务区**字节全等**，且旧版多余文件被删掉。
 *
 * 搬运这一段由 Node 复刻助手脚本的语义（顺序与 PowerShell 版本一致）；
 * 助手脚本本身另由 verify-patch-rollback 做语法与失败路径校验。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const P = require(path.join(ROOT, 'js', 'patch.js'));
const ZIP = require(path.join(ROOT, 'js', 'zip.js'));

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-patch-dir-'));
const RESULT = path.join(work, 'result.txt');
let pass = 0;
let fail = 0;
const lines = [];
function t(name, cond, extra) {
  if (cond) {
    pass++;
    lines.push('  [OK] ' + name);
  } else {
    fail++;
    lines.push('  [NG] ' + name + (extra ? '  [' + extra + ']' : ''));
  }
}
function flush() {
  try {
    fs.writeFileSync(RESULT, ['结果：通过 ' + pass + ' / 失败 ' + fail].concat(lines).join('\n') + '\n', 'utf8');
  } catch (_) {
    /* ignore */
  }
}
function writeFile(p, data) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
}
function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

/* ---------------- 1) 造两个合成版本 ---------------- */

const prevDir = path.join(work, 'prev');
const nextDir = path.join(work, 'next');
const EXE = '桌面悬浮歌词.exe';

// 上一版：exe（尾部一块可改）+ 三个业务文件
const exePrev = Buffer.alloc(20480, 0x41);
exePrev.write('PREV-VERSION-INFO', 20480 - 32, 'utf8');
writeFile(path.join(prevDir, EXE), exePrev);
writeFile(path.join(prevDir, 'resources', 'app.asar'), 'PREV-ASAR-CONTENT');
writeFile(path.join(prevDir, 'resources', 'scripts', 'smtc-bridge.ps1'), 'PREV-BRIDGE');
writeFile(path.join(prevDir, 'resources', 'assets', 'tray.png'), 'PREV-TRAY-ASSET');
writeFile(path.join(prevDir, 'resources', 'scripts', 'old-only.py'), 'SHOULD-BE-DELETED');

// 新一版：asar 变了、bridge 变了、新增一个 pipeline 文件、tray 不要了、exe 尾部版本号变了
const exeNext = Buffer.from(exePrev);
exeNext.write('NEXT-VERSION-INFO', 20480 - 32, 'utf8');
writeFile(path.join(nextDir, EXE), exeNext);
writeFile(path.join(nextDir, 'resources', 'app.asar'), 'NEXT-ASAR-CONTENT-v2');
writeFile(path.join(nextDir, 'resources', 'scripts', 'smtc-bridge.ps1'), 'NEXT-BRIDGE-v2');
writeFile(path.join(nextDir, 'resources', 'scripts', 'pipeline', 'worker.py'), 'NEXT-WORKER');
// 注意：next 故意不放 tray.png / old-only.py

/* ---------------- 2) 用真实发布脚本生成增量产物 ---------------- */

let makeOk = true;
let out = '';
try {
  out = execFileSync(
    process.execPath,
    [
      path.join(ROOT, 'scripts', 'make-pack.js'),
      '--unpacked', nextDir,
      '--baseline-unpacked', prevDir,
      '--version', '9.9.9',
      '--out', path.join(work, 'release'),
      '--runtime-base', '31.7.7',
    ],
    { encoding: 'utf8' }
  );
} catch (err) {
  makeOk = false;
  out = String((err && (err.stdout || err.message)) || '');
}
t('发布侧：make-pack 正常退出', makeOk === true, out.slice(0, 200));
const packJsonPath = path.join(work, 'release', 'pack-9.9.9.json');
t('发布侧：生成 pack 清单', fs.existsSync(packJsonPath));
const pack = JSON.parse(fs.readFileSync(packJsonPath, 'utf8'));
t('发布侧：清单业务文件 3 个（asar/bridge/worker）', pack.files.length === 3, JSON.stringify(pack.files.map((f) => f.p)));
t('发布侧：exe 块补丁存在且很小', !!pack.exePatch && pack.exePatch.runs.length >= 1 && pack.exePatch.diffBytes < 4096, pack.exePatch && String(pack.exePatch.diffBytes));
t('发布侧：fullOnly=false', pack.fullOnly === false);

const zipBuf = fs.readFileSync(path.join(work, 'release', pack.pack.name));
const zipEntries = ZIP.readZip(zipBuf);
t('发布侧：增量包条目与清单一致', zipEntries.length === pack.files.length);
t('发布侧：增量包只有几 KB', zipBuf.length < 64 * 1024, String(zipBuf.length));

/* ---------------- 3) 在 prev 副本上应用增量 ---------------- */

const instDir = path.join(work, 'inst');
fs.mkdirSync(instDir, { recursive: true });
fs.cpSync(prevDir, instDir, { recursive: true });

const scan = P.scanInstallDir(instDir);
t('客户端：扫描出 4 个业务文件', scan.ok === true && Object.keys(scan.files).length === 4, JSON.stringify(Object.keys(scan.files || {})));

const diff = P.planDiff(pack, scan.files);
t('客户端：计划覆盖 3 个（asar/bridge/worker）', diff.toWrite.length === 3, JSON.stringify(diff.toWrite.map((w) => w.p)));
t('客户端：计划删除 2 个（tray/old-only）', diff.toDelete.length === 2, JSON.stringify(diff.toDelete.map((d) => d.p)));

const stagingDir = path.join(work, 'staging');
fs.mkdirSync(stagingDir, { recursive: true });
ZIP.extractTo(zipBuf, stagingDir);
const veri = P.verifyStaging(stagingDir, pack.files);
t('客户端：解包校验通过', veri.ok === true, JSON.stringify(veri.problems));

const plan = P.buildPlan({
  installDir: instDir,
  stagingDir,
  backupDir: path.join(work, 'backup'),
  targetExe: path.join(instDir, EXE),
  expectedVersion: '9.9.9',
  diff,
  exePatch: pack.exePatch,
  pack,
});

// 复刻助手语义：备份 → exe 块 → 覆盖/新增 → 删除 → 落账
function applyPlan(pl) {
  fs.mkdirSync(pl.backupDir, { recursive: true });
  const backup = (rel, dst) => {
    if (!fs.existsSync(dst)) return;
    const b = path.join(pl.backupDir, rel.split('/').join(path.sep));
    fs.mkdirSync(path.dirname(b), { recursive: true });
    fs.copyFileSync(dst, b);
  };
  for (const w of pl.writes) backup(w.p, w.dst);
  for (const d of pl.deletes) backup(d.p, d.dst);

  let exeApplied = false;
  if (pl.exePatch && pl.exePatch.runs && pl.exePatch.runs.length) {
    const exePath = path.join(pl.installDir, pl.exePatch.p);
    const st = fs.statSync(exePath);
    if (st.size === pl.exePatch.s) {
      const bytes = fs.readFileSync(exePath);
      pl.exePatch.runs.forEach((r) => Buffer.from(r.d, 'base64').copy(bytes, r.o));
      fs.writeFileSync(exePath, bytes);
      exeApplied = true;
    }
  }
  for (const w of pl.writes) {
    fs.mkdirSync(path.dirname(w.dst), { recursive: true });
    fs.copyFileSync(w.src, w.dst);
  }
  for (const d of pl.deletes) {
    try {
      fs.unlinkSync(d.dst);
    } catch (_) {
      /* 单个删不掉不影响运行 */
    }
  }
  fs.writeFileSync(pl.manifestPath, JSON.stringify(pl.manifest, null, 2), 'utf8');
  return { exeApplied };
}
const applied = applyPlan(plan);
t('助手语义：exe 块补丁已应用', applied.exeApplied === true);
t('助手语义：exe 整文件与新版字节相同', sha256File(path.join(instDir, EXE)) === sha256File(path.join(nextDir, EXE)));
t('助手语义：app.asar 已是新版', fs.readFileSync(path.join(instDir, 'resources', 'app.asar'), 'utf8') === 'NEXT-ASAR-CONTENT-v2');
t('助手语义：bridge 已更新', fs.readFileSync(path.join(instDir, 'resources', 'scripts', 'smtc-bridge.ps1'), 'utf8') === 'NEXT-BRIDGE-v2');
t('助手语义：新文件已加入', fs.readFileSync(path.join(instDir, 'resources', 'scripts', 'pipeline', 'worker.py'), 'utf8') === 'NEXT-WORKER');
t('助手语义：旧版多余文件已删（tray.png）', !fs.existsSync(path.join(instDir, 'resources', 'assets', 'tray.png')));
t('助手语义：旧版多余文件已删（old-only.py）', !fs.existsSync(path.join(instDir, 'resources', 'scripts', 'old-only.py')));
t('助手语义：备份里留着旧 asar', fs.readFileSync(path.join(work, 'backup', 'resources', 'app.asar'), 'utf8') === 'PREV-ASAR-CONTENT');

const manifest = JSON.parse(fs.readFileSync(path.join(instDir, 'resources', 'pack-manifest.json'), 'utf8'));
t('助手语义：落账版本 = 9.9.9', manifest.appVersion === '9.9.9');
t('助手语义：落账清单文件数 = 3', Array.isArray(manifest.files) && manifest.files.length === 3);

/* ---------------- 4) 终态与目标版逐文件比对 ---------------- */

function listBusiness(dir) {
  const res = {};
  const walk = (rel) => {
    const abs = path.join(dir, rel.split('/').join(path.sep));
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const sub = rel ? rel + '/' + ent.name : ent.name;
      if (ent.isDirectory()) walk(sub);
      else if (P.isBusinessRel(sub)) res[sub] = sha256File(path.join(dir, sub.split('/').join(path.sep)));
    }
  };
  walk('resources');
  return res;
}
const got = listBusiness(instDir);
const want = listBusiness(nextDir);
const sameKeys = Object.keys(want).sort().join('|') === Object.keys(got).sort().join('|');
t('终态：文件集合与新版完全一致', sameKeys, JSON.stringify({ want: Object.keys(want), got: Object.keys(got) }));
let mismatch = 0;
for (const k of Object.keys(want)) if (got[k] !== want[k]) mismatch++;
t('终态：逐文件 sha256 全等', mismatch === 0, String(mismatch));

/* ---------------- 5) 再跑一次：应判定「无需改动」 ---------------- */

const again = P.planDiff(pack, P.scanInstallDir(instDir).files);
t('幂等：重复检查无需再写文件', again.toWrite.length === 0, JSON.stringify(again.toWrite.map((w) => w.p)));
t('幂等：也无文件要删', again.toDelete.length === 0);

flush();
console.log('结果：通过 ' + pass + ' / 失败 ' + fail);
console.log(lines.join('\n'));
process.exit(fail ? 1 : 0);