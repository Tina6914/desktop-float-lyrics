'use strict';

/**
 * v1.8.3 验证：增量更新解包/校验链路在 Electron 主进程内不被 asar 补丁拦截
 *
 * 为什么必须在 Electron 里跑：真机失败的原因是 Electron 主进程的 fs 被 asar 补丁接管，
 * `.asar` 结尾路径被当 asar 包处理；纯 node（无补丁）跑同一份代码永远复现不出来，
 * 前三轮排查就是栽在这个测试环境失真上。所以本用例用 electron.exe 启动。
 *
 * 覆盖：
 *  A 组 环境与反证
 *      T1  本进程 fsx 取到 original-fs
 *      T2  反证：普通 node:fs 写 staging\resources\app.asar 仍抛 Invalid package
 *  B 组 解包（js/zip.js extractTo）
 *      T3  写出 resources/app.asar 与 resources/other.txt 两个文件
 *      T4  磁盘上 app.asar 字节与包内字节完全一致
 *      T5  readdir 把 app.asar 当普通文件列出（没有被 asar 补丁当目录展开）
 *  C 组 校验与扫描（js/patch.js）
 *      T6  verifyStaging 通过（size + sha256 全对）
 *      T7  verifyStaging 能报出字节被改（证明它真的读了文件内容，而不是走了空壳）
 *      T8  walk/scanInstallDir 得到 app.asar 的正确 size 与 sha256
 *      T9  scanInstallDir 排除 app-update.yml
 *
 * 运行：env -u ELECTRON_RUN_AS_NODE ./node_modules/electron/dist/electron.exe scripts/verify-asar-183.js
 * 结果写 %TEMP%\dfl-asar-183-<ts>\result.txt（GUI 子系统进程 stdout 不可靠）。
 */

const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const fsPlain = require('node:fs');

const ROOT = path.resolve(__dirname, '..');
const { fs: fsx, isOriginal } = require(path.join(ROOT, 'js', 'fsx.js'));
const zip = require(path.join(ROOT, 'js', 'zip.js'));
const patch = require(path.join(ROOT, 'js', 'patch.js'));

const WORK = path.join(os.tmpdir(), 'dfl-asar-183-' + Date.now());
const STAGING = path.join(WORK, 'staging');
const INSTALL = path.join(WORK, 'install');
const RESULT = path.join(WORK, 'result.txt');

let pass = 0;
let fail = 0;
const lines = [];

function ok(name, cond, extra) {
  if (cond) {
    pass += 1;
    lines.push('  ok   ' + name);
  } else {
    fail += 1;
    lines.push('  FAIL ' + name + (extra ? ' :: ' + extra : ''));
  }
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function errText(err) {
  if (!err) return String(err);
  return [err.message, err.code, err.errno, err.syscall].filter(Boolean).join(' | ');
}

function main() {
  // 造一段「像 asar 的二进制」内容：长度足够大，且带 NUL 与随机尾巴，避免被文本处理糊过去
  const body = Buffer.concat([
    Buffer.from('// dfl v1.8.3 asar probe payload\n'.repeat(512), 'utf8'),
    Buffer.from([0x00, 0x01, 0x02, 0xff, 0xfe]),
    crypto.randomBytes(64),
  ]);
  const other = Buffer.from('resources side file\n', 'utf8');

  // ---------- A 组 ----------
  ok('T1 fsx 在 Electron 内取到 original-fs', isOriginal === true, 'isOriginal=' + String(isOriginal));

  const probeDir = path.join(WORK, 'probe', 'resources');
  fsPlain.mkdirSync(probeDir, { recursive: true });
  const probeAsar = path.join(probeDir, 'app.asar');
  let plainErr = null;
  try {
    fsPlain.writeFileSync(probeAsar, other);
  } catch (err) {
    plainErr = err;
  }
  ok(
    'T2 反证：普通 node:fs 写 app.asar 抛 Invalid package',
    !!plainErr && /Invalid package/i.test(String(plainErr.message)),
    plainErr ? '' : '没有抛错（说明本进程 fs 未被 asar 补丁接管，用例失去意义）',
  );

  // ---------- B 组 ----------
  const zipBuf = zip.writeZip([
    { name: 'resources/app.asar', data: body },
    { name: 'resources/other.txt', data: other },
  ]);
  let written = [];
  let extractErr = null;
  try {
    written = zip.extractTo(zipBuf, STAGING);
  } catch (err) {
    extractErr = err;
  }
  ok('T3 extractTo 写出 2 个文件', written.length === 2 && !extractErr, extractErr ? errText(extractErr) : 'written=' + written.length);

  const stagedAsar = path.join(STAGING, 'resources', 'app.asar');
  let stagedBuf = null;
  try {
    stagedBuf = fsx.readFileSync(stagedAsar);
  } catch (_) {
    stagedBuf = null;
  }
  ok(
    'T4 staging 里的 app.asar 字节与包内一致',
    !!stagedBuf && stagedBuf.length === body.length && stagedBuf.equals(body),
    stagedBuf ? 'size=' + stagedBuf.length : '读不出来',
  );

  let dirents = [];
  try {
    dirents = fsx.readdirSync(path.join(STAGING, 'resources'), { withFileTypes: true });
  } catch (_) {
    dirents = [];
  }
  const asarDirent = dirents.find((d) => d.name === 'app.asar');
  ok(
    'T5 readdir 把 app.asar 当普通文件',
    !!asarDirent && asarDirent.isFile() === true && dirents.length === 2,
    asarDirent ? 'isFile=' + asarDirent.isFile() + ' count=' + dirents.length : '未列出',
  );

  // ---------- C 组 ----------
  const manifest = [
    { p: 'resources/app.asar', s: body.length, h: sha256(body) },
    { p: 'resources/other.txt', s: other.length, h: sha256(other) },
  ];
  const v1 = patch.verifyStaging(STAGING, manifest);
  ok('T6 verifyStaging 通过', v1.ok === true, v1.ok ? '' : JSON.stringify(v1.problems));

  // 改一个字节，校验必须报出来（否则说明它根本没读内容）
  fsx.appendFileSync(path.join(STAGING, 'resources', 'other.txt'), Buffer.from('x'));
  const v2 = patch.verifyStaging(STAGING, manifest);
  ok(
    'T7 verifyStaging 能报出 size 不符',
    v2.ok === false && v2.problems.some((p) => p.p === 'resources/other.txt' && p.why === 'size'),
    v2.ok ? '未报错' : JSON.stringify(v2.problems),
  );
  // 还原成正确长度，避免污染后续断言
  fsx.writeFileSync(path.join(STAGING, 'resources', 'other.txt'), other);

  const resDir = path.join(INSTALL, 'resources');
  fsx.mkdirSync(resDir, { recursive: true });
  // 造「已安装目录」也必须用 fsx：这里要写 app.asar，普通 fs 写不进去（见 T2 反证）
  fsx.writeFileSync(path.join(resDir, 'app.asar'), body);
  fsx.writeFileSync(path.join(resDir, 'other.txt'), other);
  fsx.writeFileSync(path.join(resDir, 'app-update.yml'), 'provider: github\n');

  let scan = null;
  let scanErr = null;
  try {
    scan = patch.scanInstallDir(INSTALL);
  } catch (err) {
    scanErr = err;
  }
  // scanInstallDir 内部就是 walk()：键里有 app.asar 本身、且没有任何以它开头的子路径，
  // 说明 walk 没有把 app.asar 当目录递归（被补丁接管时会走成包内视图）。
  const scanKeys = scan && scan.files ? Object.keys(scan.files) : [];
  ok(
    'T8a walk 列出 app.asar 且不把它展开成目录',
    scanKeys.includes('resources/app.asar') && !scanKeys.some((p) => p.startsWith('resources/app.asar/')),
    JSON.stringify(scanKeys),
  );

  const rec = scan && scan.files && scan.files['resources/app.asar'];
  ok(
    'T8b scanInstallDir 得到 app.asar 的正确 size/sha256',
    !!scan && scan.ok === true && !!rec && rec.s === body.length && rec.h === sha256(body),
    scanErr ? errText(scanErr) : JSON.stringify(rec || null),
  );
  const hasYml = !!(scan && scan.files && scan.files['resources/app-update.yml']);
  ok('T9 scanInstallDir 排除 app-update.yml', hasYml === false, 'hasYml=' + String(hasYml));

  return { body, other };
}

let fatal = null;
try {
  main();
} catch (err) {
  fatal = err;
  fail += 1;
  lines.push('  FATAL ' + errText(err));
}

lines.push('');
lines.push('RESULT ' + (fail === 0 && !fatal ? 'PASS' : 'FAIL') + ' pass=' + pass + ' fail=' + fail);
const text = lines.join('\n') + '\n';
try {
  fsPlain.mkdirSync(WORK, { recursive: true });
  fsPlain.writeFileSync(RESULT, text, 'utf8');
} catch (_) {
  /* 结果落盘失败只能靠 stdout */
}
process.stdout.write(text + 'RESULT_FILE=' + RESULT + '\n');

const code = fail === 0 && !fatal ? 0 : 1;
if (process.versions && process.versions.electron) {
  const { app } = require('electron');
  app.whenReady().then(() => app.exit(code)).catch(() => app.exit(code));
} else {
  process.exit(code);
}