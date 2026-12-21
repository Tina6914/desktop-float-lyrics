'use strict';

/**
 * v1.6.0 专项（纯 Node，不拉起真实 powershell）
 *
 * 覆盖三件容易被「看起来成功」掩盖的事：
 *   1) spawnHelper 的四条路径都要给出明确失败原因——同步抛错 / error 事件 / 提前退出 /
 *      日志里始终没有 `helper start` 回执；1.5.9 现场就是第四条静默失败。
 *   2) 助手脚本内容：启动回执首行、装完复测 FileVersion、版本不符走 exit 4、BOM 仍在、
 *      安装前解锁片段未被误删。
 *   3) 升级意图文件：写入 / 读回 / 清理，字段齐备，落 tempRoot。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const {
  Updater,
  HELPER_START_TIMEOUT_MS,
  HELPER_START_POLL_MS,
  HELPER_START_MARKER,
  UPDATE_INTENT_FILE,
  UPDATE_INTENT_TTL_MS,
} = require(path.join(ROOT, 'js', 'updater'));

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-up160-'));
const RESULT = path.join(work, 'result.txt');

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

function makeFakeChild() {
  const handlers = {};
  return {
    pid: 4242,
    on(ev, cb) {
      (handlers[ev] = handlers[ev] || []).push(cb);
      return this;
    },
    once(ev, cb) {
      return this.on(ev, cb);
    },
    removeListener() {},
    unref() {},
    emit(ev, ...args) {
      (handlers[ev] || []).slice().forEach((fn) => fn(...args));
    },
  };
}

function makeUpdater(spawnImpl, dirName) {
  const app = { getVersion: () => '1.5.9' };
  const settings = { get: () => '', set: () => {}, save: () => {} };
  const logger = { log() {}, error() {}, warn() {} };
  const tempRoot = path.join(work, dirName);
  fs.mkdirSync(tempRoot, { recursive: true });
  return new Updater({ app, settings, logger, tempRoot, spawn: spawnImpl });
}

const installOpts = (up) => ({
  tempPath: path.join(work, 'dfl-installer-1-floatlyrics-1.6.0-setup.exe'),
  installDir: path.join(work, 'app dir'),
  exeName: '桌面悬浮歌词.exe',
  pid: 12345,
  expectedVersion: '1.6.0',
});

(async () => {
  lines.push('--- v1.6.0 升级失败可感知专项 ---');

  /* ===== A 同步抛错（安全软件拦截 powershell 的典型形态） ===== */
  const upA = makeUpdater(() => {
    const err = new Error('spawn EACCES');
    err.code = 'EACCES';
    throw err;
  }, 'A');
  const resA = upA.commitInstaller(installOpts(upA));
  const startA = await resA.started;
  t('A spawn 同步抛错 → spawn-error（不再静默）', startA.ok === false && startA.reason === 'spawn-error', startA.message);
  t('A 抛错仍返回 helperPath 供取证', typeof resA.helperPath === 'string' && fs.existsSync(resA.helperPath));
  const bytesA = fs.readFileSync(resA.helperPath);
  t('A 助手脚本仍带 UTF-8 BOM（中文路径不乱码）', bytesA.slice(0, 3).toString('hex') === 'efbbbf', bytesA.slice(0, 3).toString('hex'));
  t('A 脚本首行之后紧跟 helper start 回执', fs.readFileSync(resA.helperPath, 'utf8').indexOf('helper start pid=$PID mode=installer expected=$expected') >= 0);

  /* ===== B error 事件 ===== */
  const childB = makeFakeChild();
  const upB = makeUpdater(() => childB, 'B');
  const resB = upB.commitInstaller(installOpts(upB));
  setTimeout(() => childB.emit('error', new Error('EACCES: access denied')), 20);
  const startB = await resB.started;
  t('B child error 事件 → spawn-error', startB.ok === false && startB.reason === 'spawn-error', startB.message);

  /* ===== C 提前退出（非零码） ===== */
  const childC = makeFakeChild();
  const upC = makeUpdater(() => childC, 'C');
  const resC = upC.commitInstaller(installOpts(upC));
  setTimeout(() => childC.emit('exit', 1, null), 20);
  const startC = await resC.started;
  t('C 助手提前退出（code=1）→ helper-exit', startC.ok === false && startC.reason === 'helper-exit', startC.message);

  /* ===== D 正常启动（日志出现回执） ===== */
  const upD = makeUpdater(() => makeFakeChild(), 'D');
  const resD = upD.commitInstaller(installOpts(upD));
  setTimeout(() => {
    fs.writeFileSync(resD.logPath, '2026-12-21 21:00:00 helper start pid=4242 mode=installer expected=1.6.0\r\n', 'utf8');
  }, 200);
  const t0 = Date.now();
  const startD = await resD.started;
  const dtD = Date.now() - t0;
  t('D 日志出现 helper start → started', startD.ok === true && startD.reason === 'started', dtD + 'ms');
  t('D 判定发生在轮询窗口内（未拖到超时）', dtD < HELPER_START_TIMEOUT_MS, dtD + 'ms');
  t('D 启动成功不误判为失败（reason 明确）', startD.message === '安装助手已启动', startD.message);

  /* ===== E 日志始终无回执（1.5.9 现场形态） ===== */
  const upE = makeUpdater(() => makeFakeChild(), 'E');
  const resE = upE.commitInstaller(installOpts(upE));
  const t1 = Date.now();
  const startE = await resE.started;
  const dtE = Date.now() - t1;
  t('E 始终无回执 → helper-not-started', startE.ok === false && startE.reason === 'helper-not-started', startE.message);
  t('E 超时窗口与常量一致（约 3 秒）', dtE >= HELPER_START_TIMEOUT_MS - 200 && dtE <= HELPER_START_TIMEOUT_MS + 1500, dtE + 'ms');
  t('E 失败信息提示可能被安全软件拦截', String(startE.message).indexOf('安全软件') >= 0, startE.message);

  /* ===== F 安装版脚本内容 ===== */
  const psInst = fs.readFileSync(resA.helperPath, 'utf8');
  t('F 装完复测 FileVersion', psInst.indexOf('VersionInfo.FileVersion') >= 0 && psInst.indexOf('installed version=$actual expected=$expected') >= 0);
  t('F 版本不符写 mismatch 并 exit 4', /install version mismatch actual=\$actual expected=\$expected[\s\S]{0,80}exit 4/.test(psInst));
  t('F 版本归一函数 In place（三段比较）', psInst.indexOf('function Norm-Ver($v)') >= 0 && psInst.indexOf('[char]46') >= 0);
  t('F 保留安装前解锁：结束同名实例 + 轮询解锁', psInst.indexOf('Stop-Process -Name $exeName') >= 0 && psInst.indexOf('Test-FileLocked') >= 0);
  t('F 保留静默安装参数 /S 与 /D=', psInst.indexOf("'/S',") >= 0 && psInst.indexOf("/D=") >= 0);
  t('F 保留三处日志埋点（begin / exit / installed）', psInst.indexOf('installer begin exitWaiting') >= 0 && psInst.indexOf('installer exit=') >= 0 && psInst.indexOf('installed version=') >= 0);

  /* ===== G 便携版脚本内容 ===== */
  const upG = makeUpdater(() => makeFakeChild(), 'G');
  const resG = upG.commitPortable({
    tempPath: path.join(work, 'dfl-portable-1-floatlyrics-1.6.0-portable.exe'),
    originalExe: path.join(work, '便携目录', '桌面悬浮歌词.exe'),
    pid: 54321,
    expectedVersion: '1.6.0',
  });
  const psPor = fs.readFileSync(resG.helperPath, 'utf8');
  t('G 便携版脚本含启动回执', psPor.indexOf('helper start pid=$PID mode=portable expected=$expected') >= 0);
  t('G 便携版替换后核对版本', psPor.indexOf('portable version=$actual expected=$expected') >= 0);
  t('G 便携版版本不符时重启旧版并 exit 4', /portable version mismatch[\s\S]{0,160}exit 4/.test(psPor));
  t('G 便携版成功路径仍清理临时件', psPor.indexOf('Remove-Item -LiteralPath $staged') >= 0);
  t('G 便携版复制失败仍回退重启旧版', psPor.indexOf('portable copy fail') >= 0 && psPor.indexOf('exit 2') >= 0);

  /* ===== H 升级意图文件 ===== */
  const upH = makeUpdater(() => makeFakeChild(), 'H');
  t('H 无文件时返回 intent-missing', upH.readUpdateIntent().reason === 'intent-missing');
  const written = upH.writeUpdateIntent({
    expectedVersion: '1.6.0',
    installerPath: 'C:/tmp/setup.exe',
    logPath: 'C:/tmp/dfl-update.log',
    installDir: 'D:/desktop-float-lyrics',
    mode: 'installer',
  });
  t('H 写入成功且落 tempRoot', written.ok === true && written.intentPath.indexOf(UPDATE_INTENT_FILE) >= 0 && written.intentPath.indexOf(upH.tempRoot) === 0, written.intentPath);
  const read = upH.readUpdateIntent();
  t(
    'H 读回字段完整（版本/路径/时间/未提示）',
    read.ok === true &&
      read.intent.expectedVersion === '1.6.0' &&
      read.intent.installerPath === 'C:/tmp/setup.exe' &&
      read.intent.mode === 'installer' &&
      read.intent.notified === false &&
      typeof read.intent.committedAt === 'number' &&
      read.intent.committedAt > 0
  );
  t('H 清理后不再可读', upH.clearUpdateIntent().ok === true && upH.readUpdateIntent().ok === false);

  /* ===== I 常量与导出 ===== */
  t('I 启动窗口/轮询/意图常量导出且取值正确',
    HELPER_START_TIMEOUT_MS === 3000 && HELPER_START_POLL_MS === 150 && UPDATE_INTENT_TTL_MS === 600000 && HELPER_START_MARKER === 'helper start');

  flush();
  try {
    fs.rmSync(work, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
  console.log(lines.join('\n'));
  console.log('最终结果：通过 ' + pass + ' / 失败 ' + fail + ' / 未验证 ' + skip);
  process.exit(fail ? 1 : 0);
})().catch((err) => {
  t('整体流程异常', false, err && err.stack ? err.stack : String(err));
  flush();
  console.log(lines.join('\n'));
  console.log('最终结果：通过 ' + pass + ' / 失败 ' + fail + ' / 未验证 ' + skip);
  process.exit(1);
});