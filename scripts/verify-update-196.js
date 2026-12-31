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
const path = require('node:path');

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

console.log('');
console.log('结果：' + pass + ' 通过 / ' + fail + ' 失败');
console.log('RESULT pass=' + pass + ' fail=' + fail);
process.exit(fail === 0 ? 0 : 1);