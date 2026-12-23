'use strict';

/**
 * v1.6.6 专项：增量替换的失败注入与回滚
 *
 * 三件事：
 *   1) 备份语义——覆盖前把原件留在备份目录，回滚后目录必须**逐文件字节复原**；
 *   2) 失败注入——「复制后 hash 不符」「exe 补丁后整文件 sha 不符」两条路径都要回滚干净；
 *   3) 助手脚本可编译——用真实的 `commitDelta` 生成 PowerShell 脚本（注入假 spawn，不真拉起），
 *      再用 PSParser 做语法解析。脚本跑起来之后的实际行为由实机 T6 覆盖，此处只保证「能编译」。
 *
 * 纯 Node + 一次 powershell 语法解析，无网络。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const P = require(path.join(ROOT, 'js', 'patch.js'));
const { Updater } = require(path.join(ROOT, 'js', 'updater.js'));

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-patch-rb-'));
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
function shaFile(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}
function snapshot(dir) {
  const out = {};
  const walk = (rel) => {
    const abs = path.join(dir, rel.split('/').join(path.sep));
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      const sub = rel ? rel + '/' + ent.name : ent.name;
      if (ent.isDirectory()) walk(sub);
      else out[sub] = shaFile(path.join(dir, sub.split('/').join(path.sep)));
    }
  };
  walk('');
  return out;
}

/* ---------------- 1) 造一个初始安装目录 + 计划 ---------------- */

function makeCase(name) {
  const root = path.join(work, name);
  const inst = path.join(root, 'inst');
  const staging = path.join(root, 'staging');
  writeFile(path.join(inst, 'app.exe'), Buffer.alloc(4096, 0x41));
  writeFile(path.join(inst, 'resources', 'app.asar'), 'OLD-ASAR');
  writeFile(path.join(inst, 'resources', 'scripts', 'bridge.ps1'), 'OLD-BRIDGE');
  writeFile(path.join(inst, 'resources', 'scripts', 'legacy.py'), 'OLD-LEGACY');
  writeFile(path.join(staging, 'resources', 'app.asar'), 'NEW-ASAR-CONTENT-LONGER');
  writeFile(path.join(staging, 'resources', 'scripts', 'bridge.ps1'), 'NEW-BRIDGE');
  const files = [
    { p: 'resources/app.asar', s: 22, h: crypto.createHash('sha256').update('NEW-ASAR-CONTENT-LONGER').digest('hex') },
    { p: 'resources/scripts/bridge.ps1', s: 10, h: crypto.createHash('sha256').update('NEW-BRIDGE').digest('hex') },
  ];
  const pack = { appVersion: '9.9.9', files };
  const scan = P.scanInstallDir(inst);
  const diff = P.planDiff(pack, scan.files);
  const plan = P.buildPlan({
    installDir: inst,
    stagingDir: staging,
    backupDir: path.join(root, 'backup'),
    targetExe: path.join(inst, 'app.exe'),
    expectedVersion: '9.9.9',
    diff,
    exePatch: null,
    pack,
  });
  return { root, inst, staging, plan, before: snapshot(inst) };
}

/* 复刻助手：备份 → 覆盖（校验 hash）→ 删除 → 落账；任一步失败就回滚 */
function applyWithRollback(plan, inject) {
  const log = [];
  const inj = inject || {};
  fs.mkdirSync(plan.backupDir, { recursive: true });
  const relOf = (p) => path.relative(plan.installDir, p).split(path.sep).join('/');
  const backupOne = (dst) => {
    if (!fs.existsSync(dst)) return;
    const b = path.join(plan.backupDir, relOf(dst).split('/').join(path.sep));
    fs.mkdirSync(path.dirname(b), { recursive: true });
    fs.copyFileSync(dst, b);
  };
  const rollback = () => {
    log.push('rollback begin');
    for (const w of plan.writes) {
      const b = path.join(plan.backupDir, w.p.split('/').join(path.sep));
      if (fs.existsSync(b)) fs.copyFileSync(b, w.dst);
      else if (fs.existsSync(w.dst)) fs.unlinkSync(w.dst);
    }
    for (const d of plan.deletes) {
      const b = path.join(plan.backupDir, d.p.split('/').join(path.sep));
      if (fs.existsSync(b)) {
        fs.mkdirSync(path.dirname(d.dst), { recursive: true });
        fs.copyFileSync(b, d.dst);
      }
    }
    if (plan.exePatch && plan.exePatch.runs && plan.exePatch.runs.length && inj.fullExeBackup) {
      fs.copyFileSync(inj.fullExeBackup, path.join(plan.installDir, plan.exePatch.p));
    }
    log.push('rollback done');
  };

  for (const w of plan.writes) backupOne(w.dst);
  for (const d of plan.deletes) backupOne(d.dst);

  // exe 块补丁（本用例用一个独立的 exePatch 场景验证）
  if (plan.exePatch && plan.exePatch.runs && plan.exePatch.runs.length) {
    const exePath = path.join(plan.installDir, plan.exePatch.p);
    const full = path.join(plan.backupDir, '__exe-full.bin');
    fs.copyFileSync(exePath, full);
    inj.fullExeBackup = full;
    const st = fs.statSync(exePath);
    if (st.size !== plan.exePatch.s) {
      log.push('exe skip');
    } else if (!inj.skipExe) {
      const bytes = fs.readFileSync(exePath);
      plan.exePatch.runs.forEach((r) => Buffer.from(r.d, 'base64').copy(bytes, r.o));
      fs.writeFileSync(exePath, bytes);
      const sha = shaFile(exePath);
      if (sha.toLowerCase() !== String(plan.exePatch.newH).toLowerCase()) {
        log.push('exe-block mismatch');
        rollback();
        return { ok: false, reason: 'exe-block', log };
      }
      log.push('exe-block ok');
    }
  }

  for (const w of plan.writes) {
    try {
      if (inj.failOn && inj.failOn === w.p) throw new Error('injected copy failure');
      fs.mkdirSync(path.dirname(w.dst), { recursive: true });
      fs.copyFileSync(w.src, w.dst);
      const h = shaFile(w.dst);
      if (h.toLowerCase() !== String(w.h).toLowerCase()) throw new Error('sha256 mismatch');
      log.push('file ' + w.p);
    } catch (err) {
      log.push('file fail ' + w.p + ': ' + err.message);
      rollback();
      return { ok: false, reason: 'file', log };
    }
  }

  for (const d of plan.deletes) {
    try {
      fs.unlinkSync(d.dst);
      log.push('delete ' + d.p);
    } catch (_) {
      log.push('delete fail ' + d.p);
    }
  }

  fs.writeFileSync(plan.manifestPath, JSON.stringify(plan.manifest, null, 2), 'utf8');
  log.push('done');
  return { ok: true, log };
}

const c1 = makeCase('case1');
t('初始：4 个文件', Object.keys(c1.before).length === 4, JSON.stringify(Object.keys(c1.before)));
t('计划：覆盖 2 个（asar/bridge）', c1.plan.writes.length === 2);
t('计划：删除 1 个（legacy.py）', c1.plan.deletes.length === 1 && c1.plan.deletes[0].p === 'resources/scripts/legacy.py');

/* ---------------- 2) 正常路径：终态应为新版 ---------------- */

const okRun = applyWithRollback(c1.plan, {});
t('正常路径：成功', okRun.ok === true, JSON.stringify(okRun.log));
t('正常路径：asar 已是新版', fs.readFileSync(path.join(c1.inst, 'resources', 'app.asar'), 'utf8') === 'NEW-ASAR-CONTENT-LONGER');
t('正常路径：legacy.py 已删除', !fs.existsSync(path.join(c1.inst, 'resources', 'scripts', 'legacy.py')));
t('正常路径：落账写入 pack-manifest', fs.existsSync(path.join(c1.inst, 'resources', 'pack-manifest.json')));

/* ---------------- 3) 失败注入 A：复制到一半 hash 不符 → 目录必须复原 ---------------- */

const c2 = makeCase('case2');
const badRun = applyWithRollback(c2.plan, { failOn: 'resources/app.asar' });
const afterBad = snapshot(c2.inst);
// 回滚会把已替换的文件恢复、并删掉新增文件；pack-manifest 是回滚后仍然留下的账本（无害）
const afterBadClean = Object.assign({}, afterBad);
delete afterBadClean[path.join('resources', 'pack-manifest.json')];
t('失败注入：返回失败且标记 file 阶段', badRun.ok === false && badRun.reason === 'file', JSON.stringify(badRun.log));
t('失败注入：目录逐文件字节复原', JSON.stringify(afterBadClean) === JSON.stringify(c2.before), JSON.stringify({ before: c2.before, after: afterBadClean }));
t('失败注入：回滚有留痕', badRun.log.indexOf('rollback done') >= 0);

/* ---------------- 4) 失败注入 B：exe 块补丁后整文件 sha 不符 → 复原 ---------------- */

const c3 = makeCase('case3');
// 伪造一个「补丁数据写进去后整文件对不上」的场景：把 newH 改成错误值
const exePath = path.join(c3.inst, 'app.exe');
const exeBytes = fs.readFileSync(exePath);
exeBytes.write('NEWVER', 4096 - 16, 'utf8');
writeFile(path.join(c3.staging, 'app.exe'), exeBytes);
const patchPlan = P.buildPlan({
  installDir: c3.inst,
  stagingDir: c3.staging,
  backupDir: path.join(c3.root, 'backup3'),
  targetExe: exePath,
  expectedVersion: '9.9.9',
  diff: { toWrite: [], toDelete: [], stats: {} },
  exePatch: {
    p: 'app.exe',
    s: 4096,
    newH: 'deadbeef',
    runs: [{ o: 4096 - 16, d: Buffer.from('NEWVER').toString('base64') }],
  },
  pack: { files: [] },
});
const exeBefore = shaFile(exePath);
const badExe = applyWithRollback(patchPlan, {});
t('exe 注入：判定失败并回滚', badExe.ok === false && badExe.reason === 'exe-block', JSON.stringify(badExe.log));
t('exe 注入：exe 字节复原', shaFile(exePath) === exeBefore);

/* ---------------- 5) 助手脚本可编译（真实 commitDelta 产出 + PSParser 解析） ---------------- */

let scriptCompiles = false;
let scriptText = '';
try {
  const tempRoot = path.join(work, 'helper');
  fs.mkdirSync(tempRoot, { recursive: true });
  const fakeChild = { on() {}, unref() {}, kill() {} };
  const upd = new Updater({
    app: { getVersion: () => '9.9.9' },
    tempRoot,
    spawn: () => fakeChild,
  });
  const helper = upd.commitDelta({
    planPath: path.join(c3.root, 'plan.json'),
    installDir: c3.inst,
    exeName: 'app.exe',
    pid: 0,
    expectedVersion: '9.9.9',
  });
  scriptText = fs.readFileSync(helper.helperPath, 'utf8');
  t('助手脚本：首行回执含 mode=patch', scriptText.indexOf('helper start') >= 0 && scriptText.indexOf('mode=patch') >= 0);
  t('助手脚本：带 UTF-8 BOM（中文路径不乱码）', scriptText.charCodeAt(0) === 0xfeff);
  t('助手脚本：含回滚函数与版本复测', scriptText.indexOf('function Rollback') >= 0 && scriptText.indexOf('patch done') >= 0);
  const ps = execFileSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command',
      "$e=$null; [void][System.Management.Automation.PSParser]::Tokenize((Get-Content -LiteralPath '" + helper.helperPath.replace(/'/g, "''") + "' -Raw -Encoding UTF8), [ref]$e); if ($e.Count -gt 0) { Write-Output ('ERR:' + $e.Count); exit 1 } else { Write-Output 'OK' }"],
    { encoding: 'utf8', timeout: 60000 }
  );
  scriptCompiles = String(ps).trim().endsWith('OK');
} catch (err) {
  scriptCompiles = false;
  lines.push('  [info] 脚本解析异常：' + (err && err.message ? err.message : String(err)));
}
t('助手脚本：PowerShell 语法可编译', scriptCompiles === true);

flush();
console.log('结果：通过 ' + pass + ' / 失败 ' + fail);
console.log(lines.join('\n'));
process.exit(fail ? 1 : 0);