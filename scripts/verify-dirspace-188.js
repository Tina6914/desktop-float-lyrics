'use strict';

/**
 * v1.8.8 自测（N6）：安装目录含空格 → commitInstaller 直接判失败，不写 ps1、不拉起助手。
 * 运行：node scripts/verify-dirspace-188.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Updater } = require('../js/updater');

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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-188-dirspace-'));
const up = new Updater({
  app: { getVersion: () => '1.8.8' },
  logger: { log() {}, warn() {}, error() {} },
  fetchText: async () => '',
  tempRoot: dir,
});
const spawnCalls = [];
up.spawnHelper = (helperPath, logPath) => {
  spawnCalls.push({ helperPath, logPath });
  return { child: null, started: Promise.resolve({ ok: true }) };
};

function ps1Files() {
  return fs.readdirSync(dir).filter((n) => /^dfl-install-.*\.ps1$/.test(n));
}

/* 1) 含空格 → 直接失败 */
spawnCalls.length = 0;
let r = up.commitInstaller({ tempPath: 'C:/nonexistent/x.exe', installDir: 'C:/Program Files/dfl test', exeName: 'app.exe', pid: 4321, expectedVersion: '1.8.8' });
t('含空格：返回对象且 ok=false', r && r.ok === false, JSON.stringify(r));
t('含空格：reason = install-dir-space', r && r.reason === 'install-dir-space', r && r.reason);
t('含空格：文案含「安装目录含空格」', r && /安装目录含空格/.test(r.message || ''), r && r.message);
t('含空格：文案含「手动」与不含空格路径建议', r && /手动/.test(r.message || '') && /不含空格/.test(r.message || ''), r && r.message);
t('含空格：未写任何 dfl-install-*.ps1', ps1Files().length === 0, ps1Files().join(','));
t('含空格：未调用 spawnHelper', spawnCalls.length === 0, spawnCalls.length);

/* 2) 空目录 → 同样判失败 */
spawnCalls.length = 0;
r = up.commitInstaller({ tempPath: 'C:/nonexistent/x.exe', installDir: '', exeName: 'app.exe', pid: 4321, expectedVersion: '1.8.8' });
t('空安装目录：ok=false 且 reason=install-dir-space', r && r.ok === false && r.reason === 'install-dir-space', JSON.stringify(r));
t('空安装目录：文案含「未配置」', r && /未配置/.test(r.message || ''), r && r.message);
t('空安装目录：未写 ps1、未 spawn', ps1Files().length === 0 && spawnCalls.length === 0);

/* 3) 制表符/换行同样算空白 */
spawnCalls.length = 0;
r = up.commitInstaller({ tempPath: 'C:/nonexistent/x.exe', installDir: 'D:/dfl\tbad', exeName: 'app.exe', pid: 4321, expectedVersion: '1.8.8' });
t('制表符目录：判失败', r && r.ok === false && r.reason === 'install-dir-space', JSON.stringify(r));

/* 4) 无空格目录 → 通过校验，正常写 ps1 并调用 spawnHelper */
const okDir = path.join(dir, 'nospace');
fs.mkdirSync(okDir, { recursive: true });
spawnCalls.length = 0;
r = up.commitInstaller({ tempPath: 'C:/nonexistent/x.exe', installDir: okDir, exeName: 'app.exe', pid: 4321, expectedVersion: '1.8.8' });
t('无空格：通过校验 ok=true', r && r.ok === true && typeof r.helperPath === 'string', JSON.stringify({ ok: r && r.ok, reason: r && r.reason }));
t('无空格：写出一份 dfl-install-*.ps1', ps1Files().length === 1, ps1Files().join(','));
t('无空格：spawnHelper 被调用一次', spawnCalls.length === 1 && spawnCalls[0].helperPath === r.helperPath, spawnCalls.length);
if (r && r.helperPath && fs.existsSync(r.helperPath)) {
  const ps1 = fs.readFileSync(r.helperPath, 'utf8');
  t('ps1 里有 /D= 参数且带安装目录', ps1.indexOf("'/D=' + installDir") >= 0 || ps1.indexOf('/D=') >= 0);
}

/* 5) 静态：commitDelta 不用 /D=（不受益于此规则，也不受影响） */
const src = fs.readFileSync(path.join(path.resolve(__dirname, '..'), 'js', 'updater.js'), 'utf8');
const iInstaller = src.indexOf('commitInstaller(opts)');
const iDelta = src.indexOf('commitDelta(opts)');
const seg = src.slice(iDelta, iDelta + 6000);
t('commitDelta 段落里没有 /D= 拼接', seg.indexOf("'/D=' + installDir") < 0);
t('commitInstaller 已有 install-dir-space 分支', src.slice(iInstaller, iInstaller + 600).indexOf('install-dir-space') >= 0);

/* 清理 */
try {
  fs.rmSync(dir, { recursive: true, force: true });
} catch (_) {
  /* ignore */
}

console.log('结果：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);