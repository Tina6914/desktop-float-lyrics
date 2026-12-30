'use strict';

/**
 * v1.8.8 自测（N7）：预发布版本排序 + 不一致文案口径。
 * 运行：node scripts/verify-version-188.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Updater, compareVersions, parseVersion } = require('../js/updater');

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

/* 1) parseVersion 结构 */
const p1 = parseVersion('1.8.8-rc.1');
t('parseVersion 主段 = [1,8,8]', JSON.stringify(p1.nums) === JSON.stringify([1, 8, 8]), JSON.stringify(p1));
t('parseVersion 预发布 = rc.1', Array.isArray(p1.pre) && p1.pre[0] === 'rc' && p1.pre[1] === '1', JSON.stringify(p1));
const p2 = parseVersion('v1.8.8');
t('parseVersion 正式版 pre=null', JSON.stringify(p2.nums) === JSON.stringify([1, 8, 8]) && p2.pre === null, JSON.stringify(p2));
const p3 = parseVersion('1.8.8-rc');
t('parseVersion 无数字后缀 pre=[rc]', Array.isArray(p3.pre) && p3.pre.length === 1 && p3.pre[0] === 'rc');

/* 2) compareVersions 表驱动 */
const TABLE = [
  ['1.8.8-rc.1', '1.8.8', -1, '预发布低于同主段正式版'],
  ['1.8.8', '1.8.8-rc.1', 1, '正式版高于同主段预发布'],
  ['1.8.8-beta.2', '1.8.8-rc.1', -1, 'beta < rc'],
  ['1.8.8-alpha.1', '1.8.8-beta.1', -1, 'alpha < beta'],
  ['1.8.8-rc.10', '1.8.8-rc.2', 1, 'rc 编号按数字比（10 > 2）'],
  ['1.8.8-rc', '1.8.8', -1, 'rc 无编号仍低于正式版'],
  ['1.8.8', '1.8.7', 1, '常规升版不受影响'],
  ['1.8.8-rc.1', '1.8.7', 1, '预发布高于上一个正式版'],
  ['1.8.8-rc.1', '1.8.8-rc.1', 0, '相同预发布相等'],
  ['v1.8.8', '1.8.8', 0, 'v 前缀等价'],
  ['1.8.8-x.1', '1.8.8-rc.1', 1, '未知后缀晚于 rc'],
  ['1.8.8-x.1', '1.8.8', -1, '未知后缀仍低于正式版'],
  ['1.8.8-x.2', '1.8.8-x.1', 1, '同未知后缀按数字比'],
  ['1.10.0', '1.2.0', 1, '多段数字比较不变'],
  ['1.1.0', '1.2.0', -1, '低版本比较不变'],
  ['1.8.7', '1.8.8', -1, '反序对称'],
];
for (const [a, b, want, why] of TABLE) {
  const got = compareVersions(a, b);
  t(`compareVersions(${a}, ${b}) = ${want}（${why}）`, got === want, 'got=' + got);
}

/* 3) _manifestInfo 的 mismatch 语义 */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-188-ver-'));
function mkUp(cur) {
  return new Updater({
    app: { getVersion: () => cur },
    logger: { log() {}, warn() {}, error() {} },
    fetchText: async () => '',
    tempRoot: dir,
  });
}
const up = mkUp('1.8.8');
const infoLower = up._manifestInfo({ ok: true, manifest: { version: '1.8.7', notifyOnMismatch: true, changelog: 'x' } }, 'https://example.invalid/version.json');
t('notifyOnMismatch+远端更低 → hasUpdate=true', infoLower.hasUpdate === true, JSON.stringify({ h: infoLower.hasUpdate, m: infoLower.mismatch }));
t('notifyOnMismatch+远端更低 → mismatch=true', infoLower.mismatch === true, String(infoLower.mismatch));

const infoHigher = up._manifestInfo({ ok: true, manifest: { version: '1.8.9', changelog: 'x' } }, 'https://example.invalid/version.json');
t('普通更高版本 → hasUpdate=true 且 mismatch=false', infoHigher.hasUpdate === true && infoHigher.mismatch === false, JSON.stringify({ h: infoHigher.hasUpdate, m: infoHigher.mismatch }));

const infoSame = up._manifestInfo({ ok: true, manifest: { version: '1.8.8', notifyOnMismatch: true, changelog: 'x' } }, 'https://example.invalid/version.json');
t('notifyOnMismatch+版本相同 → hasUpdate=false 且 mismatch=false', infoSame.hasUpdate === false && infoSame.mismatch === false, JSON.stringify({ h: infoSame.hasUpdate, m: infoSame.mismatch }));

const up2 = mkUp('1.8.8');
const infoMismatchHigher = up2._manifestInfo({ ok: true, manifest: { version: '1.8.9', notifyOnMismatch: true, changelog: 'x' } }, 'https://example.invalid/version.json');
t('notifyOnMismatch+远端更高 → mismatch=true（口径=版本不一致）', infoMismatchHigher.hasUpdate === true && infoMismatchHigher.mismatch === true, JSON.stringify({ h: infoMismatchHigher.hasUpdate, m: infoMismatchHigher.mismatch }));

/* 4) 文案静态断言 */
const root = path.resolve(__dirname, '..');
const rendererSrc = fs.readFileSync(path.join(root, 'renderer', 'update.js'), 'utf8');
t('renderer/update.js 含「版本不一致，是否立即更新？」', rendererSrc.indexOf('版本不一致，是否立即更新？') >= 0);
t('renderer/update.js 按 res.mismatch 分流', rendererSrc.indexOf('res.mismatch ?') >= 0);
const mainSrc = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
t('main.js 确认框按 info.mismatch 换首句', mainSrc.indexOf("(info.mismatch ? '版本不一致：远端 v' : '新版本 v')") >= 0);
const upSrc = fs.readFileSync(path.join(root, 'js', 'updater.js'), 'utf8');
const mismatchDecl = (upSrc.match(/const mismatch = manifest\.notifyOnMismatch === true && cmp !== 0;/g) || []).length;
t('updater.js 两处（本地/远程）都声明 mismatch', mismatchDecl === 2, mismatchDecl);
const mismatchInfo = (upSrc.match(/\{ ok: true, hasUpdate, mismatch \}/g) || []).length;
t('updater.js 两处 info 都带 mismatch', mismatchInfo === 2, mismatchInfo);

try {
  fs.rmSync(dir, { recursive: true, force: true });
} catch (_) {
  /* ignore */
}

console.log('结果：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);