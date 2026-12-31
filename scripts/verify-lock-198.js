'use strict';

/**
 * v1.9.8 回归护栏（F13）：助手解锁窗口太短 + 锁源无证据。
 *
 * 背景：1.9.6→1.9.7 之前那次真机失败是 `helper` 在 11:22:22 写 `still locked` 后 exit 3
 * （15 秒等待 + 24×500ms 轮询都耗尽），而实测锁释放慢于 27 秒；旧日志只有一句 still locked，
 * 锁源只能事后猜。本用例用真实的独占句柄复现「文件被锁」，验证新逻辑会**等**而不是立刻放弃，
 * 锁一放开就继续；同时锁住「取证与补刀」这几个防回退点。
 *
 * 纯 node 运行（会拉起两个 PowerShell）：node scripts/verify-lock-198.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const updaterSrc = fs.readFileSync(path.join(ROOT, 'js', 'updater.js'), 'utf8');

let pass = 0;
let fail = 0;
const check = (name, ok, detail) => {
  if (ok) {
    pass += 1;
    console.log('  ok   ' + name);
  } else {
    fail += 1;
    console.log('  FAIL ' + name + (detail ? ' :: ' + detail : ''));
  }
};

const blockSrc = (() => {
  const i = updaterSrc.indexOf('function buildUnlockBlock');
  if (i < 0) return '';
  const j = updaterSrc.indexOf('\n}', i);
  return updaterSrc.slice(i, j > 0 ? j : i + 3000);
})();

const psLines = (() => {
  try {
    const fn = new Function('targetVar', 'logVar', blockSrc + '\n}; return buildUnlockBlock(targetVar, logVar);');
    return fn('$target', '$log');
  } catch (_) {
    return [];
  }
})();

const blockText = psLines.join('\n');

console.log('A 组 静态防回退');

check('A1 能取到解锁片段', psLines.length > 0, 'buildUnlockBlock 未按预期返回行数组');
check('A2 等待主进程从 15 秒放宽到 30 秒', blockText.includes('Wait-Process -Id $mainPid -Timeout 30'));
check('A3 轮询扩到 120×500ms（60 秒）', blockText.includes('for ($i = 0; $i -lt 120; $i++)') && blockText.includes('Start-Sleep -Milliseconds 500'));
check('A4 记「谁在锁」的占用者', blockText.includes('function Get-LockHolders') && blockText.includes('waiting lock holders='));
check('A5 每 4 秒补刀安装目录内残留进程', blockText.includes('if (($i % 8) -eq 0)') && blockText.includes('StartsWith($installDir + [string][char]92)'));
check('A6 成功也落一行 unlock ok', blockText.includes('unlock ok after'));
check('A7 失败仍写 still locked 并 exit 3', blockText.includes('still locked:') && blockText.includes('exit 3'));

console.log('');
console.log('B 组 真机语义：文件被独占时应当等待而不是立即放弃');

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-lock-198-'));
const fakeExe = path.join(work, 'fake-app.exe');
const lockLog = path.join(work, 'lock.log');
fs.writeFileSync(fakeExe, Buffer.alloc(4096, 7));

const psScript = [
  "$mainPid = 0",
  '$installDir = ' + JSON.stringify(work).replace(/\\/g, '\\\\').replace(/^"|"$/g, "'").replace(/'/g, "'"),
  ...[],
].slice(0, 0); // 占位，下面按需拼接
const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
const script = [
  '$mainPid = 0',
  '$installDir = ' + q(work),
  '$target = ' + q(fakeExe),
  '$log = ' + q(lockLog),
  ...psLines,
  'exit 0',
].join('\r\n');

const scriptPath = path.join(work, 'unlock-probe.ps1');
fs.writeFileSync(scriptPath, '\uFEFF' + script, 'utf8');

// 独占句柄的持有者：打开后按住 4 秒再放，模拟「旧进程/杀软没及时放开 exe」
const holder = spawn(
  'powershell',
  ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from([
    '$fs = [System.IO.File]::Open(' + q(fakeExe) + ", 'Open', 'ReadWrite', 'None')",
    'Start-Sleep -Seconds 4',
    '$fs.Close()',
    'exit 0',
  ].join('\r\n'), 'utf16le').toString('base64')],
  { windowsHide: true, stdio: 'ignore' }
);

const started = Date.now();
// 等持有者真拿到句柄（最多 2 秒）
for (let i = 0; i < 20; i += 1) {
  const probe = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from([
      'try { $s=[System.IO.File]::Open(' + q(fakeExe) + ", 'Open', 'ReadWrite', 'None'); $s.Close(); exit 0 } catch { exit 1 }",
    ].join('\r\n'), 'utf16le').toString('base64')], { windowsHide: true });
  if (probe.status === 1) break; // 打不开 = 持有者已锁住
  spawnSync('powershell', ['-NoProfile', '-Command', 'Start-Sleep -Milliseconds 100'], { windowsHide: true });
}

const run = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath], {
  windowsHide: true,
  encoding: 'utf8',
  timeout: 120000,
});
const elapsed = (Date.now() - started) / 1000;
const logText = fs.existsSync(lockLog) ? fs.readFileSync(lockLog, 'utf8') : '';

check('B1 解锁片段跑通（exit 0）', run.status === 0, 'status=' + run.status + ' err=' + String(run.stderr || '').slice(0, 160));
check('B2 确实等了（≥1.5 s，而不是立刻判定失败）', elapsed >= 1.5, 'elapsed=' + elapsed.toFixed(2) + 's');
check('B3 日志落下 unlock ok', /unlock ok after/.test(logText), logText.trim().slice(0, 200));
check('B4 没有误报 still locked', !/still locked/.test(logText), logText.trim().slice(0, 200));

try {
  holder.kill();
} catch (_) {}

try {
  fs.rmSync(work, { recursive: true, force: true });
} catch (_) {}

console.log('');
console.log('结果：' + pass + ' 通过 / ' + fail + ' 失败');
console.log('RESULT pass=' + pass + ' fail=' + fail);
process.exit(fail === 0 ? 0 : 1);