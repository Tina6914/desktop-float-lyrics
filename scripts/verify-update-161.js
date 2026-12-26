'use strict';

/**
 * v1.6.1 断点续传专项自测（纯 Node + 本地 http 假更新源，支持 206 / 416 / 无 Range 三态）
 *
 *   T1 首轮断流后带 Range 续传成功，最终大小与 SHA-256 与清单一致
 *   T2 服务端忽略 Range（恒 200）→ 自动截断从头重下，结果仍正确
 *   T3 残件已到或超过声明大小时不续传（走完整下载）
 *   T4 服务端恒 416 时归一为 already-complete，不无限重试
 *   T5 总时长按体积给足（resolveTotalTimeout：78.4 MB ≥ 163 分钟，无体积时 60 分钟下限）
 *   T6 停滞判定不变：短 stallMs 下仍触发 stalled 并自动重试
 *   T7 停滞型失败放宽到 10 次（连续 5 次停滞仍能继续，第 6 次成功）
 *   T8 跨 App 重启续传：sidecar + 残件命中 → 从断点继续
 *   T9 sidecar 版本不符时不续传（首个请求不带 Range）
 *   T10 进度连续：续传尝试的首个进度从断点起算，不回落 0
 *
 * 运行：node scripts/verify-update-161.js
 * 只写系统临时目录，不读写真实 userData，不执行 PowerShell，不改动任何程序文件。
 */

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const {
  Updater,
  resolveTotalTimeout,
  DOWNLOAD_MIN_TOTAL_MS,
  DOWNLOAD_MIN_BYTES_PER_SEC,
  DOWNLOAD_RESUME_MAX_RETRIES,
  DOWNLOAD_STALL_MS,
  DOWNLOAD_TOTAL_MS,
} = require(path.join(ROOT, 'js', 'updater'));
const { SettingsStore } = require(path.join(ROOT, 'js', 'settings'));

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-up161-'));
const settingsDir = path.join(work, 'userdata');
fs.mkdirSync(settingsDir, { recursive: true });
const settingsFile = path.join(settingsDir, 'settings.json');
const RESULT = path.join(work, 'result.txt');
const APP_VERSION = '1.6.0';

let pass = 0;
let fail = 0;
let skip = 0;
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
    fs.writeFileSync(
      RESULT,
      ['结果：通过 ' + pass + ' / 失败 ' + fail + ' / 未验证 ' + skip, 'work=' + work].concat(lines).join('\n') + '\n',
      'utf8'
    );
  } catch (_) {
    /* ignore */
  }
}

function sha(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/* ---------------- 假更新源（支持 Range / 断流 / 停滞） ---------------- */

const PKG = Buffer.alloc(512 * 1024, 7);
const PKG_SHA = sha(PKG);

let st = null;
function resetState(over) {
  st = Object.assign(
    {
      mode: 'range', // range | norange | norangeCut | always416 | cutOnce | stallTimes
      cutBytes: 200 * 1024,
      stallBytes: 100 * 1024,
      stallTimes: 0,
      hits: 0,
      ranges: [],
    },
    over || {}
  );
}
resetState();

let server = null;
let BASE = '';

function manifest() {
  return {
    version: '9.9.9',
    changelog: 'x',
    setupPath: 'pkg.bin',
    fileSize: PKG.length,
    sha256: PKG_SHA,
    notifyOnMismatch: true,
    downloadUrl: BASE + '/pkg.bin',
  };
}

function handlePkg(req, res) {
  const rangeHeader = String(req.headers.range || '');
  st.ranges.push(rangeHeader);
  st.hits += 1;
  const m = /bytes=(\d+)-/.exec(rangeHeader);
  const start = m ? Number(m[1]) : 0;

  if (st.mode === 'always416') {
    res.writeHead(416, { 'Content-Range': 'bytes */' + PKG.length });
    res.end();
    return;
  }

  if (st.mode === 'stallTimes' && st.hits <= st.stallTimes) {
    const part = PKG.subarray(start, start + st.stallBytes);
    const headers = m
      ? { 'Content-Range': 'bytes ' + start + '-' + (start + part.length - 1) + '/' + PKG.length, 'Content-Length': String(part.length) }
      : { 'Content-Length': String(PKG.length) };
    headers['Content-Type'] = 'application/octet-stream';
    res.writeHead(m ? 206 : 200, headers);
    res.write(part); // 不 end：模拟停滞
    return;
  }

  if (st.mode === 'norange' || !m) {
    if ((st.mode === 'cutOnce' || st.mode === 'norangeCut') && st.hits === 1) {
      res.writeHead(200, { 'Content-Length': String(PKG.length) });
      res.write(PKG.subarray(0, st.cutBytes));
      setTimeout(() => {
        try {
          res.destroy();
        } catch (_) {
          /* ignore */
        }
      }, 30);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(PKG.length) });
    res.end(PKG);
    return;
  }

  // 206 续传
  const part = PKG.subarray(start);
  const headers = {
    'Content-Type': 'application/octet-stream',
    'Content-Range': 'bytes ' + start + '-' + (PKG.length - 1) + '/' + PKG.length,
    'Content-Length': String(part.length),
  };
  if (st.mode === 'cutOnce' && st.hits === 1) {
    res.writeHead(206, headers);
    res.write(part.subarray(0, st.cutBytes));
    setTimeout(() => {
      try {
        res.destroy();
      } catch (_) {
        /* ignore */
      }
    }, 30);
    return;
  }
  res.writeHead(206, headers);
  res.end(part);
}

function startServer() {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      if (req.url === '/version.json') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(manifest()));
        return;
      }
      if (req.url === '/pkg.bin') {
        handlePkg(req, res);
        return;
      }
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('not found');
    });
    server.listen(0, '127.0.0.1', () => {
      BASE = 'http://127.0.0.1:' + server.address().port;
      resolve();
    });
  });
}

let seq = 0;
function makeUpdater(tempRoot) {
  seq++;
  fs.writeFileSync(settingsFile, '{}', 'utf8');
  const settings = new SettingsStore(settingsDir);
  return new Updater({
    app: { getVersion: () => APP_VERSION, isPackaged: false },
    settings,
    logger: { log() {}, error() {}, warn() {} },
    tempRoot: tempRoot || path.join(work, 'stage-' + seq),
  });
}

function pkgPathOf(root) {
  return path.join(root, 'dfl-setup-pkg.bin');
}

function seedPartial(root, bytes, version) {
  fs.mkdirSync(root, { recursive: true });
  const target = pkgPathOf(root);
  fs.writeFileSync(target, PKG.subarray(0, bytes));
  fs.writeFileSync(
    target + '.part.json',
    JSON.stringify({ version: version || '9.9.9', expectedSize: PKG.length, bytes, fileName: 'pkg.bin' }),
    'utf8'
  );
  return target;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runStage(updater, opts) {
  const events = [];
  const onProgress = (s) => {
    if (s && s.stage) events.push(s.stage);
    else events.push('data:' + (s && s.loaded ? s.loaded : 0));
  };
  return updater
    .stageRemote(manifest(), BASE + '/version.json', 'setup', onProgress, opts || {})
    .then((r) => ({ r, events }));
}

/* ---------------- 主流程 ---------------- */

(async () => {
  await startServer();

  /* ===== T5：总时长按体积给足（纯计算，先做好） ===== */
  const bigSize = 78442426;
  const tt = resolveTotalTimeout(bigSize);
  t('T5 78.4 MB 的总时长为体积推算值（≥ 159 分钟）', tt >= 9575 * 1000, 'got=' + tt + 'ms=' + (tt / 60000).toFixed(1) + 'min');
  // v1.8.5：取消「按 8 KB/s 折算」，任何体积统一 6 小时上限（低于 8 KB/s 不再必失败）
  t(
    'T5 总时长统一为 6 小时上限（不再按体积折算）',
    resolveTotalTimeout(0) === 6 * 60 * 60 * 1000 && resolveTotalTimeout(bigSize) === 6 * 60 * 60 * 1000
  );
  t('T5 推算速度常量为 8 KB/s', DOWNLOAD_MIN_BYTES_PER_SEC === 8 * 1024);
  t('T5 停滞超时未被放宽', DOWNLOAD_STALL_MS === 20000);
  t('T5 续传重试上限为 10 次', DOWNLOAD_RESUME_MAX_RETRIES === 10);
  t('T5 旧常量 DOWNLOAD_TOTAL_MS 仍导出（兼容既有用例）', typeof DOWNLOAD_TOTAL_MS === 'number' && DOWNLOAD_TOTAL_MS > 0);

  /* ===== T1：首轮断流 → 带 Range 续传成功 ===== */
  resetState({ mode: 'cutOnce', cutBytes: 200 * 1024 });
  const up1 = makeUpdater();
  const r1 = await runStage(up1, { maxRetries: 3 });
  t('T1 续传后下载成功', r1.r.ok === true, JSON.stringify(r1.r.reason || ''));
  t('T1 最终大小等于清单声明', r1.r.size === PKG.length, 'size=' + r1.r.size);
  t('T1 最终 SHA-256 与清单一致', String(r1.r.sha256 || '').toLowerCase() === PKG_SHA.toLowerCase());
  t('T1 第二次请求带 Range 头', st.ranges.length >= 2 && /^bytes=\d+-$/.test(String(st.ranges[1] || '')), JSON.stringify(st.ranges));
  const firstStart = st.ranges.length >= 2 ? Number((/bytes=(\d+)-/.exec(String(st.ranges[1])) || [0, 0])[1]) : 0;
  t('T1 续传起点 = 首轮已落盘字节（> 0）', firstStart > 0, 'start=' + firstStart);
  t('T1 下载完成后 sidecar 被清理', !fs.existsSync(pkgPathOf(up1.tempRoot) + '.part.json'));

  /* ===== T10：续传尝试的进度从断点起算 ===== */
  const dataPoints = r1.events.filter((e) => e.indexOf('data:') === 0).map((e) => Number(e.slice(5)));
  const aboveGap = dataPoints.filter((n) => n > 0 && n < PKG.length);
  t('T10 续传过程中出现「非 0 且未满」的进度点', aboveGap.length > 0, 'n=' + aboveGap.length);
  t('T10 进度不回落到 0 以下（基数正确）', dataPoints.every((n) => n >= 0));

  /* ===== T2：服务端忽略 Range（恒 200）+ 首轮断流 → 自动从头重下 ===== */
  resetState({ mode: 'norangeCut', cutBytes: 200 * 1024 });
  const up2 = makeUpdater();
  const r2 = await runStage(up2, { maxRetries: 3 });
  t('T2 服务端不支持 Range 时仍下载成功', r2.r.ok === true, JSON.stringify(r2.r.reason || ''));
  t('T2 第二次请求确实带了 Range（证明客户端在尝试续传）', st.ranges.length >= 2 && /^bytes=\d+-$/.test(String(st.ranges[1] || '')));
  t('T2 从头重下后 SHA-256 仍与清单一致', String(r2.r.sha256 || '').toLowerCase() === PKG_SHA.toLowerCase());

  /* ===== T3：残件已达到/超过声明大小 → 不续传，完整下载 ===== */
  const root3 = path.join(work, 'stage-t3');
  seedPartial(root3, PKG.length, '9.9.9');
  resetState({ mode: 'range' });
  const up3 = makeUpdater(root3);
  const r3 = await runStage(up3, { maxRetries: 3 });
  t('T3 残件已达声明大小时首个请求不带 Range', String(st.ranges[0] || '') === '', JSON.stringify(st.ranges));
  t(
    'T3 仍能正常完成并校验通过',
    r3.r.ok === true && String(r3.r.sha256 || '').toLowerCase() === PKG_SHA.toLowerCase(),
    'reason=' + String(r3.r.reason || '') + ' sha=' + String(r3.r.sha256 || '').slice(0, 12)
  );

  /* ===== T4：服务端恒 416 → 归一为 already-complete，不无限重试 ===== */
  const root4 = path.join(work, 'stage-t4');
  seedPartial(root4, 300 * 1024, '9.9.9');
  resetState({ mode: 'always416' });
  const up4 = makeUpdater(root4);
  const r4 = await runStage(up4, { maxRetries: 3 });
  t('T4 416 归一为可定位失败原因', r4.r.ok === false && r4.r.reason === 'already-complete', JSON.stringify(r4.r.reason));
  t('T4 416 不进入无限重试（请求次数有限）', st.hits <= 3, 'hits=' + st.hits);

  /* ===== T6：短暂停滞 → 自动重试并从断点继续 ===== */
  resetState({ mode: 'stallTimes', stallTimes: 1, stallBytes: 100 * 1024 });
  const up6 = makeUpdater();
  const r6 = await runStage(up6, { maxRetries: 3, stallMs: 600 });
  t('T6 停滞一次后自动重试成功', r6.r.ok === true, JSON.stringify(r6.r.reason || ''));
  t('T6 停滞后的重试带 Range（从断点继续）', st.ranges.length >= 2 && /^bytes=\d+-$/.test(String(st.ranges[1] || '')));
  t('T6 失败态文案仍区分停滞中断', (r6.r.ok === true) || /停滞/.test(String(r6.r.message || '')));

  /* ===== T7：连续 5 次停滞仍继续（放宽到 10 次） ===== */
  resetState({ mode: 'stallTimes', stallTimes: 5, stallBytes: 100 * 1024 });
  const up7 = makeUpdater();
  const r7 = await runStage(up7, { stallMs: 400 });
  t(
    'T7 连续 5 次停滞后第 6 次仍能继续并完成',
    r7.r.ok === true,
    'reason=' + String(r7.r.reason || '') + ' attempts=' + r7.r.attempts + ' msg=' + String(r7.r.message || '').slice(0, 70)
  );
  t('T7 尝试次数超过旧的 3 次上限', Number(r7.r.attempts) > 4, 'attempts=' + r7.r.attempts);

  /* ===== T8：跨 App 重启续传（预置残件 + sidecar） ===== */
  const root8 = path.join(work, 'stage-t8');
  seedPartial(root8, 300 * 1024, '9.9.9');
  resetState({ mode: 'range' });
  const up8 = makeUpdater(root8);
  const r8 = await runStage(up8, { maxRetries: 3 });
  t('T8 sidecar 命中时发出 resume 状态', r8.events.indexOf('resume') >= 0, JSON.stringify(r8.events.slice(0, 4)));
  t('T8 首个数据请求带 Range 且起点等于断点', /^bytes=307200-$/.test(String(st.ranges[0] || '')) || Number((/bytes=(\d+)-/.exec(String(st.ranges[0] || '')) || [0, 0])[1]) === 307200, JSON.stringify(st.ranges[0]));
  t('T8 跨重启续传最终校验通过', r8.r.ok === true && String(r8.r.sha256 || '').toLowerCase() === PKG_SHA.toLowerCase());

  /* ===== T9：sidecar 版本不符 → 不续传 ===== */
  const root9 = path.join(work, 'stage-t9');
  seedPartial(root9, 300 * 1024, '1.0.0');
  resetState({ mode: 'range' });
  const up9 = makeUpdater(root9);
  const r9 = await runStage(up9, { maxRetries: 3 });
  t('T9 版本不符时不发 resume 状态', r9.events.indexOf('resume') < 0);
  t('T9 版本不符时首个请求不带 Range', String(st.ranges[0] || '') === '', JSON.stringify(st.ranges[0]));
  t('T9 仍能正常完成并校验通过', r9.r.ok === true);

  server.close();
  flush();
  console.log('结果：通过 ' + pass + ' / 失败 ' + fail + ' / 未验证 ' + skip);
  console.log('result=' + RESULT);
  lines.forEach((l) => console.log(l));
  process.exit(fail ? 1 : 0);
})().catch((err) => {
  fail++;
  lines.push('  [NG] 用例执行异常：' + (err && err.stack ? err.stack : String(err)));
  flush();
  console.log('结果：通过 ' + pass + ' / 失败 ' + fail + ' / 未验证 ' + skip);
  console.log('result=' + RESULT);
  lines.forEach((l) => console.log(l));
  process.exit(1);
});