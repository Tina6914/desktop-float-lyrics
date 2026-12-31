'use strict';

/**
 * v1.9.6 回归护栏（纯 node，无需 Electron）
 *
 * 为什么加：本轮两次真实事故都是「代码退回到旧写法」导致，而原有 32 个用例一条都没拦住——
 *   - P3 装后自检用了被 asar 补丁接管的 `fs.statSync(asarPath)`，`size` 恒为 0，
 *     1.9.3 / 1.9.4 每次升级完都误弹「升级未完成」；
 *   - P2 注册表补写用 `-Command` 传中文 + `detached: true`，PowerShell 实际没执行。
 * 这里只用文本断言守住这两条底线，改动成本低、跑得快，谁改回去当场失败。
 *
 * 覆盖：
 *   A1 asar 自检必须走 fsx（original-fs），不得用被打补丁的 node:fs
 *   A2 补写注册表必须走 -EncodedCommand，且不得再出现 detached: true
 *   A3 补写里要同步 DisplayVersion 与 DisplayName（F11）
 *   A4 增量助手脚本第 6.5 步要同时同步 DisplayVersion / DisplayName / InstallLocation
 *   A5 渲染层保留「安装目录含空格」专属文案（F1）
 *   A6 失败分支不得再写回 `resourcesIntact = false`（F8 之前的旧写法）
 *
 * 运行：node scripts/verify-update-196.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const childProcess = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const updaterSrc = fs.readFileSync(path.join(ROOT, 'js', 'updater.js'), 'utf8');
const rendererSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'update.js'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

let pass = 0;
let fail = 0;

function check(name, ok, detail) {
  if (ok) {
    pass += 1;
    console.log('  ok   ' + name);
  } else {
    fail += 1;
    console.log('  FAIL ' + name + (detail ? ' :: ' + detail : ''));
  }
}

const ensureBlock = (() => {
  const i = mainSrc.indexOf('function ensureInstallLocation');
  if (i < 0) return '';
  const j = mainSrc.indexOf('\n}', i);
  return mainSrc.slice(i, j > 0 ? j : i + 2000);
})();

const verifyBlock = (() => {
  const i = mainSrc.indexOf('function verifyUpdateIntent');
  if (i < 0) return '';
  const j = mainSrc.indexOf('\n}', i);
  return mainSrc.slice(i, j > 0 ? j : i + 4000);
})();

const registryStep = (() => {
  const i = updaterSrc.indexOf('// 6.5)');
  if (i < 0) return '';
  const j = updaterSrc.indexOf('// 7) 启动新版', i);
  return updaterSrc.slice(i, j > 0 ? j : i + 2000);
})();

const intentBlock = (() => {
  const i = updaterSrc.indexOf('writeUpdateIntent(info)');
  if (i < 0) return '';
  const j = updaterSrc.indexOf('readUpdateIntent()', i);
  return updaterSrc.slice(i, j > 0 ? j : i + 1500);
})();

console.log('A 组 代码底线（防回退）');

check(
  'A1 asar 自检走 fsx.fs.statSync',
  // 注意：`fsx.fs.statSync(...)` 本身包含子串 `fs.statSync(...)`，所以要用负向后行断言排除它
  verifyBlock.includes('fsx.fs.statSync(asarPath)') && !/(?<!fsx\.)fs\.statSync\(asarPath\)/.test(verifyBlock),
  'verify 段必须用 original-fs 读真实字节数'
);
check(
  'A2 注册表补写用 -EncodedCommand 且不 detached',
  ensureBlock.includes('-EncodedCommand') && !ensureBlock.includes('detached: true'),
  '中文参数走命令行会匹配不到 DisplayName'
);
check(
  'A3 启动补写同步 DisplayVersion 与 DisplayName',
  ensureBlock.includes('-Name DisplayVersion') && ensureBlock.includes('-Name DisplayName'),
  '卸载项名字里的版本号也应刷新（F11）'
);
check(
  'A4 助手 6.5 步同步 DisplayVersion / DisplayName / InstallLocation',
  registryStep.includes('-Name DisplayVersion') &&
    registryStep.includes('-Name DisplayName') &&
    registryStep.includes('-Name InstallLocation'),
  '增量热更不跑安装器，三项都得自己同步'
);
check('A5 渲染层保留「安装目录含空格」文案', rendererSrc.includes('安装目录含空格'), 'F1 的专属文案');
check(
  'A6 失败分支不再写回 resourcesIntact = false',
  !/resourcesIntact\s*=\s*false/.test(verifyBlock),
  '旧写法会把 stat 异常/空壳判成装坏'
);

console.log('B 组 版本一致性');
check('B1 package.json 版本为 1.9.x', /^1\.9\.\d+$/.test(pkg.version), '实际 ' + pkg.version);

console.log('C 组 生成脚本可解析 / 意图文件字段（F14 / F12）');

/**
 * F14 护栏（v1.9.7）：ensureInstallLocation 的 PowerShell 脚本是用字符串拼出来的，
 * 文本断言看不出括号数——1.9.6 加 DisplayName 那段时少写一个 `}`，PowerShell 直接
 * ParserError（Missing closing '}'），整段启动补写一句都没执行，而且启动用的
 * `stdio: 'ignore'` 把 stderr 也吞了，现场只能看到「DisplayName 没变」。
 * 所以这里真的把脚本复现出来（同参数同拼接），再交给 PowerShell 解析。
 */
const builtScript = (() => {
  try {
    let captured = null;
    const fakeApp = {
      isPackaged: true,
      getPath: () => 'D:/desktop-float-lyrics/桌面悬浮歌词.exe',
      getVersion: () => '1.9.6',
    };
    const fakeRequire = (id) => {
      if (id === 'child_process') {
        return {
          spawn: (cmd, args) => {
            captured = { cmd, args };
            return { unref() {} };
          },
        };
      }
      return require(id);
    };
    const fakeProcess = { env: {} };
    const fn = new Function(
      'app',
      'path',
      'require',
      'process',
      // ensureBlock 截到函数末尾那个 "\n}" 之前（不含最后的 `}`），这里补回来再调用
      ensureBlock + '\n}' + '\n  ensureInstallLocation();'
    );
    fn(fakeApp, path, fakeRequire, fakeProcess);
    if (!captured || !Array.isArray(captured.args)) return '';
    const idx = captured.args.indexOf('-EncodedCommand');
    if (idx < 0 || !captured.args[idx + 1]) return '';
    return Buffer.from(String(captured.args[idx + 1]), 'base64').toString('utf16le');
  } catch (_) {
    return '';
  }
})();

check(
  'A7 能复现出启动补写脚本（含 DisplayName 同步）',
  builtScript.indexOf('-Name DisplayName') >= 0,
  '脚本没生成出来，或 F11 的 DisplayName 同步被删掉了'
);

const braceBalance = (() => {
  const open = (builtScript.match(/\{/g) || []).length;
  const close = (builtScript.match(/\}/g) || []).length;
  return { open, close, ok: open > 0 && open === close };
})();

check(
  'A8 补写脚本花括号平衡',
  braceBalance.ok,
  'F14：1.9.6 是 4 个 { 对 3 个 }，PowerShell 直接 ParserError。实测 ' +
    braceBalance.open +
    ' 开 / ' +
    braceBalance.close +
    ' 闭'
);

const psParse = (() => {
  if (!builtScript) return { skipped: true, reason: '脚本没生成出来' };
  try {
    const tmpFile = path.join(os.tmpdir(), 'dfl-verify-196-ensure.ps1');
    fs.writeFileSync(tmpFile, builtScript, 'utf8');
    const ps = [
      '$e=$null;$t=$null;',
      "$src=[System.IO.File]::ReadAllText('" + tmpFile.replace(/'/g, "''") + "',[System.Text.Encoding]::UTF8);",
      '[System.Management.Automation.Language.Parser]::ParseInput($src,[ref]$t,[ref]$e) | Out-Null;',
      "if($e.Count -gt 0){$e|ForEach-Object{'PARSE_ERR: ' + $_.Message};exit 1};exit 0",
    ].join('');
    const enc = Buffer.from(ps, 'utf16le').toString('base64');
    const res = childProcess.spawnSync(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', enc],
      { encoding: 'utf8', timeout: 20000 }
    );
    if (res.error) return { skipped: true, reason: String(res.error.code || res.error.message) };
    return { ok: res.status === 0, out: String(res.stdout || '') + String(res.stderr || '') };
  } catch (err) {
    return { skipped: true, reason: String((err && err.message) || err) };
  }
})();

if (psParse.skipped) {
  console.log('  skip A9 PowerShell 语法解析（跳过原因：' + psParse.reason + '）');
} else {
  check(
    'A9 补写脚本通过 PowerShell 语法解析（0 个 parse 错误）',
    psParse.ok === true,
    (psParse.out || '').trim().slice(0, 300)
  );
}

check(
  'A10 升级意图保留 backupPath（F12）',
  /backupPath:\s*String\(\(info && info\.backupPath\)/.test(intentBlock),
  '丢了 backupPath → 装失败时备份还在却提示「未找到可用备份」'
);

console.log('');
console.log('结果：' + pass + ' 通过 / ' + fail + ' 失败');
console.log('RESULT pass=' + pass + ' fail=' + fail);
process.exit(fail === 0 ? 0 : 1);