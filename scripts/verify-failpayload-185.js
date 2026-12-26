'use strict';

/**
 * v1.8.5 自测：失败载荷补 phase/loadedBytes、update:source 补 sourceName（静态断言）。
 * 纯 node 运行：node scripts/verify-failpayload-185.js
 */

const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '..');
const main = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const upd = fs.readFileSync(path.join(ROOT, 'js', 'updater.js'), 'utf8');

let pass = 0;
let fail = 0;
const t = (name, ok, extra) => {
  if (ok) {
    pass += 1;
    console.log('[OK] ' + name);
  } else {
    fail += 1;
    console.log('[NG] ' + name + (extra !== undefined ? ' → ' + extra : ''));
  }
};
const hasM = (s) => main.indexOf(s) >= 0;
const hasU = (s) => upd.indexOf(s) >= 0;

t(
  'T1 failed 对象带 phase（区分清单/下载/增量）',
  hasM("phase: (staged && staged.phase) || (info.manifest ? 'download' : 'manifest')")
);
t('T1 failed 对象带 loadedBytes', hasM('loadedBytes: Number(staged && staged.loadedBytes) || 0'));
t('T1 IPC failed 载荷透传 phase', hasM('phase: failed.phase'));
t('T1 IPC failed 载荷透传 loadedBytes', hasM('loadedBytes: failed.loadedBytes'));
t(
  'T2 stageRemote 的失败回传都带 phase=download（≥4 处）',
  (upd.match(/phase: 'download'/g) || []).length >= 4,
  (upd.match(/phase: 'download'/g) || []).length
);
t('T2 stageDelta 回退带 phase=delta', hasU("return { ok: false, fallback: true, reason, message, phase: 'delta' };"));
t('T3 update:source 返回 sourceName', hasM('sourceName: srcName') && hasM('sourceLabel: srcLabel'));
t('T3 未下载过时 sourceName 缺省 official', hasM("(lastInfo && lastInfo.sourceName) || 'official'"));
t(
  'T3 sourceUrl 优先当前生效源',
  hasM("(lastInfo && lastInfo.sourceUrl) || (src.kind === 'remote' ? src.url : '')")
);
t('T4 既有字段未丢（keptPath/attempts）', hasM('keptPath: failed.keptPath') && hasM('attempts: failed.attempts'));

console.log('\n最终结果：通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail ? 1 : 0);