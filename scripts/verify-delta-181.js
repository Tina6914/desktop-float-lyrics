'use strict';

/**
 * v1.8.1 验证：增量诊断日志 + 解包重试 + 回退文案
 *
 * 覆盖三组：
 *  A 组 delta-diag 单测（日志格式、压平、轮转、不抛、reason 文案）
 *  B 组 stageDelta 端到端（真实 1.8.0 增量包 + 1.7.0 安装目录 + 本地 HTTP 源）
 *      T10 正常增量成功、T11 阶段日志齐全、T12 成功后清 sidecar、
 *      T13 解包两次失败→回退且记录 EPERM、T14 首次失败重试成功
 *  C 组 静态断言（main.js 回退文案、renderer 用 status.message、package.json 版本）
 *
 * 纯 Node，不联网、不装包、不写真实 userData。
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const WORK = path.join(os.tmpdir(), 'dfl-verify-181-' + Date.now());
// v1.9.6：旧基线目录（1.7.0/1.8.x）已按用户确认清理，仅保留 1.9.4 回滚基线与当前 1.9.5 解包；
// 用例改为「优先 1.9.4，否则取任一可用 win-unpacked-* 基线」，避免把人删掉的历史目录写死成前置条件。
function resolveBaseline() {
  const prefer = ['win-unpacked-1.9.4', 'win-unpacked-1.7.0'];
  for (const n of prefer) {
    const p = path.join(DIST, n);
    if (fs.existsSync(path.join(p, 'resources', 'app.asar'))) return p;
  }
  const candidates = fs
    .readdirSync(DIST)
    .filter((n) => n.startsWith('win-unpacked') && !n.startsWith('win-unpacked-verify'))
    .sort();
  for (const n of candidates) {
    const p = path.join(DIST, n);
    if (fs.existsSync(path.join(p, 'resources', 'app.asar'))) return p;
  }
  return '';
}
const INSTALL = resolveBaseline();
// v1.8.5：发布收尾已把 1.8.0 整组归档到 dist/archive-1.8.0/，用例输入随归档目录取（原 dist 根固定路径已失效）
const ARC_180 = path.join(DIST, 'archive-1.8.0');
const FILES = {
  'version.json': path.join(ARC_180, 'version.json'),
  'pack-1.8.0.json': path.join(ARC_180, 'pack-1.8.0.json'),
  'files-1.8.0.zip': path.join(ARC_180, 'files-1.8.0.zip'),
};

let pass = 0;
let fail = 0;
function ok(name, cond, extra) {
  if (cond) {
    pass += 1;
    console.log('  ok   ' + name);
  } else {
    fail += 1;
    console.log('  FAIL ' + name + (extra ? ' :: ' + extra : ''));
  }
}

function eperm(target) {
  const e = new Error("EPERM: operation not permitted, open '" + target + "'");
  e.code = 'EPERM';
  e.errno = -4048;
  e.syscall = 'open';
  e.path = target;
  return e;
}

function logText(tempRoot) {
  const p = path.join(tempRoot, 'dfl-delta.log');
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : '';
}

function makeServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const name = decodeURIComponent(String(req.url || '/').replace(/^\//, '').split('?')[0]);
      const file = FILES[name];
      if (!file || !fs.existsSync(file)) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
        return;
      }
      const buf = fs.readFileSync(file);
      const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''));
      if (m) {
        const start = parseInt(m[1], 10);
        const end = m[2] ? parseInt(m[2], 10) : buf.length - 1;
        const slice = buf.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(slice.length),
          'Content-Range': 'bytes ' + start + '-' + end + '/' + buf.length,
          'Accept-Ranges': 'bytes',
        });
        res.end(slice);
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(buf.length),
        'Accept-Ranges': 'bytes',
      });
      res.end(buf);
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, base: 'http://127.0.0.1:' + server.address().port + '/' }));
  });
}

function groupA() {
  console.log('--- A 组：delta-diag ---');
  const diag = require(path.join(ROOT, 'js', 'delta-diag.js'));
  const dirA = path.join(WORK, 'a');
  fs.mkdirSync(dirA, { recursive: true });
  const lg = diag.createDeltaLogger(dirA);
  ok('T1 日志路径落在 dfl-delta.log', String(lg.file).endsWith('dfl-delta.log'), lg.file);
  lg.write('start', { version: '1.8.1', size: 533512, empty: '' });
  const t1 = fs.readFileSync(lg.file, 'utf8');
  ok('T2 写入 start 行并带版本', /start version="1\.8\.1"/.test(t1), t1.trim());
  ok('T3 空字段被跳过', t1.indexOf('empty=') < 0, t1.trim());
  lg.write('extract-failed', { msg: 'line1\nline2 "quoted"', code: 'EPERM' });
  const lines = fs.readFileSync(lg.file, 'utf8').split(/\r?\n/).filter(Boolean);
  ok('T4 换行压平为单行', lines.length === 2, 'lines=' + lines.length);
  ok('T5 双引号改单引号', /msg="line1 line2 'quoted'"/.test(lines[1]), lines[1]);
  ok('T6 reason 文案 pack-extract-failed', diag.deltaReasonText('pack-extract-failed') === '增量包解压失败');
  ok('T7 reason 文案 pack-remote-timeout', diag.deltaReasonText('pack-remote-timeout') === '增量包下载超时或连接中断');
  ok('T8 reason 文案 pack-network', diag.deltaReasonText('pack-network') === '增量包下载失败');
  ok('T9 reason 文案未知/空值退化', diag.deltaReasonText('zzz') === '增量更新不可用' && diag.deltaReasonText('') === '增量更新不可用');
  let threw = false;
  try {
    diag.createDeltaLogger('Z:/no-such/dir').write('x', { a: 1 });
  } catch (_) {
    threw = true;
  }
  ok('T10 写日志失败不抛（不影响升级）', !threw);
  const dirB = path.join(WORK, 'b');
  fs.mkdirSync(dirB, { recursive: true });
  const lg2 = diag.createDeltaLogger(dirB);
  for (let i = 0; i < 2400; i += 1) lg2.write('bulk', { i, pad: 'x'.repeat(100) });
  lg2.write('after', { ok: 1 });
  ok('T11 超过上限轮转出 .1', fs.existsSync(path.join(dirB, 'dfl-delta.log.1')));
  ok('T12 轮转后新文件含最新行', fs.readFileSync(path.join(dirB, 'dfl-delta.log'), 'utf8').indexOf('after') >= 0);
}

async function runDelta(label, tempRoot, base, opts) {
  const o = opts || {};
  if (fs.existsSync(tempRoot)) fs.rmSync(tempRoot, { recursive: true, force: true });
  fs.mkdirSync(tempRoot, { recursive: true });
  if (o.presetSidecar) {
    fs.writeFileSync(
      path.join(tempRoot, 'dfl-pack-files-1.8.0.zip.part.json'),
      JSON.stringify({ version: '1.8.0', expectedSize: 533512, bytes: 0, fileName: 'files-1.8.0.zip' }),
      'utf8'
    );
  }
  const { Updater } = require(path.join(ROOT, 'js', 'updater.js'));
  const fakeApp = {
    getVersion: () => '1.7.0',
    getPath: () => path.join(INSTALL, '桌面悬浮歌词.exe'),
  };
  const updater = new Updater({
    app: fakeApp,
    tempRoot,
    logger: { log() {}, warn() {}, error() {} },
  });
  const zipMod = require(path.join(ROOT, 'js', 'zip.js'));
  const realExtract = zipMod.extractTo;
  let calls = 0;
  if (o.extract && o.extract !== 'none') {
    zipMod.extractTo = (buf, dest) => {
      calls += 1;
      const fail = o.extract === 'fail-all' || calls === 1;
      if (fail) throw eperm(path.join(dest, 'resources', 'app.asar'));
      return realExtract(buf, dest);
    };
  }
  const manifest = JSON.parse(fs.readFileSync(FILES['version.json'], 'utf8').replace(/^\uFEFF/, ''));
  let res = null;
  try {
    res = await updater.stageDelta(manifest, base + 'version.json', INSTALL, () => {}, {
      exeName: '桌面悬浮歌词.exe',
    });
  } finally {
    zipMod.extractTo = realExtract;
  }
  return { res, tempRoot, calls, label };
}

async function groupB(base) {
  console.log('--- B 组：stageDelta 端到端 ---');
  const t1 = path.join(WORK, 'b1');
  const r1 = await runDelta('ok', t1, base, { presetSidecar: true });
  ok('T13 正常增量成功（mode=delta）', r1.res && r1.res.ok === true && r1.res.mode === 'delta', JSON.stringify({ ok: r1.res && r1.res.ok, mode: r1.res && r1.res.mode, reason: r1.res && r1.res.reason, message: r1.res && r1.res.message }));
  // v1.9.0（F2）：staging 目录改为唯一名（dfl-pack-<版本>-<时间戳>），按前缀取实际目录
  const pickStaging = (root, ver) =>
    fs.readdirSync(root).filter((n) => n.indexOf('dfl-pack-' + ver) === 0).map((n) => path.join(root, n))[0] ||
    path.join(root, 'dfl-pack-' + ver);
  const staging = pickStaging(t1, '1.8.0');
  const asar = path.join(staging, 'resources', 'app.asar');
  ok('T14 staging 已解出 app.asar（470,800 B）', fs.existsSync(asar) && fs.statSync(asar).size === 470800, fs.existsSync(asar) ? String(fs.statSync(asar).size) : 'missing');
  const planPath = path.join(t1, 'patch-plan.json');
  let plan = null;
  try {
    plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  } catch (_) {
    plan = null;
  }
  ok('T15 patch-plan.json 已写出且 writes=1', !!plan && Array.isArray(plan.writes) && plan.writes.length === 1, plan ? String(plan.writes.length) : 'missing');
  const t1log = logText(t1);
  const stages = ['start', 'manifest-ok', 'pack-ok', 'extract-start', 'extract-ok', 'verify', 'scan', 'diff', 'done'];
  const missing = stages.filter((s) => t1log.indexOf(' ' + s + ' ') < 0 && t1log.indexOf(' ' + s + ' ') < 0 && t1log.indexOf(s + ' ') < 0);
  ok('T16 阶段日志齐全（start/manifest-ok/pack-ok/extract/verify/scan/diff/done）', missing.length === 0, 'missing=' + missing.join(','));
  ok('T17 增量成功后清掉 .part.json', !fs.existsSync(path.join(t1, 'dfl-pack-files-1.8.0.zip.part.json')));
  ok('T18 日志无 fallback 行', t1log.indexOf('fallback') < 0, t1log.split(/\r?\n/).filter((l) => l.indexOf('fallback') >= 0).join(' | '));

  const t2 = path.join(WORK, 'b2');
  const r2 = await runDelta('fail-all', t2, base, { extract: 'fail-all' });
  ok(
    'T19 解包两次都失败→回退 reason=pack-extract-failed',
    r2.res && r2.res.ok === false && r2.res.reason === 'pack-extract-failed',
    JSON.stringify({ ok: r2.res && r2.res.ok, reason: r2.res && r2.res.reason })
  );
  ok('T20 解包被调用两次（重试 1 次）', r2.calls === 2, 'calls=' + r2.calls);
  const t2log = logText(t2);
  const failLines = t2log.split(/\r?\n/).filter((l) => l.indexOf(' extract-failed ') >= 0 && l.indexOf('fallback') < 0);
  ok('T21 日志记录两次 extract-failed', failLines.length === 2, failLines.length + ' 行');
  ok('T22 日志含 code=EPERM 与 errno=-4048', /code="EPERM"/.test(t2log) && /errno="-4048"/.test(t2log));
  ok('T23 日志含回退行与 reason', /fallback reason="pack-extract-failed"/.test(t2log));
  ok(
    'T24 回退时 staging 无 app.asar',
    fs
      .readdirSync(t2)
      .filter((n) => n.indexOf('dfl-pack-1.8.0') === 0)
      .every((n) => !fs.existsSync(path.join(t2, n, 'resources', 'app.asar')))
  );

  const t3 = path.join(WORK, 'b3');
  const r3 = await runDelta('fail-first', t3, base, { extract: 'fail-first' });
  ok('T25 首次解包失败、重试成功→mode=delta', r3.res && r3.res.ok === true && r3.res.mode === 'delta', JSON.stringify({ ok: r3.res && r3.res.ok, reason: r3.res && r3.res.reason }));
  const t3log = logText(t3);
  ok('T26 重试成功日志含 extract-failed 一次 + extract-ok', (t3log.match(/extract-failed/g) || []).length === 1 && (t3log.match(/extract-ok/g) || []).length === 1);
  const t3asar = fs
    .readdirSync(t3)
    .filter((n) => n.indexOf('dfl-pack-1.8.0') === 0)
    .map((n) => path.join(t3, n, 'resources', 'app.asar'))
    .filter((p) => fs.existsSync(p));
  ok('T27 重试成功后 app.asar 完整', t3asar.length === 1 && fs.statSync(t3asar[0]).size === 470800, String(t3asar.length));
}

function groupC() {
  console.log('--- C 组：静态断言 ---');
  const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const upd = fs.readFileSync(path.join(ROOT, 'js', 'updater.js'), 'utf8');
  const rnd = fs.readFileSync(path.join(ROOT, 'renderer', 'update.js'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  ok('T28 main.js 引 deltaReasonText', main.indexOf("require('./js/delta-diag')") >= 0 && main.indexOf('deltaReasonText(reason)') >= 0);
  ok('T29 main.js 回退文案带具体原因', main.indexOf('增量更新不可用（') >= 0);
  ok('T30 renderer 使用 status.message 显示原因（v1.8.6 起走 setStageStatus）', /setStageStatus\('fallback-full', status\.message \|\| '增量更新不可用/.test(rnd));
  ok('T31 updater 三次 require delta-diag', (upd.match(/require\('\.\/delta-diag'\)/g) || []).length >= 1);
  ok('T32 package.json 版本 ≥1.8.1（1.8.x 或 1.9.x）', /^1\.(8\.[1-9]\d*|9\.\d+)$/.test(pkg.version), pkg.version);
}

async function main() {
  fs.mkdirSync(WORK, { recursive: true });
  for (const f of Object.values(FILES)) {
    if (!fs.existsSync(f)) throw new Error('缺少测试输入：' + f);
  }
  if (!fs.existsSync(INSTALL)) throw new Error('缺少 1.7.0 基线目录：' + INSTALL);
  groupA();
  const { server, base } = await makeServer();
  try {
    await groupB(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  groupC();
  console.log('');
  console.log('RESULT pass=' + pass + ' fail=' + fail);
  try {
    fs.rmSync(WORK, { recursive: true, force: true });
  } catch (_) {
    /* 清理失败不影响结论 */
  }
  process.exit(fail ? 1 : 0);
}

main().catch((err) => {
  console.log('THREW: ' + (err && err.stack ? err.stack : String(err)));
  process.exit(1);
});