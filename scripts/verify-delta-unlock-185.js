'use strict';

/**
 * v1.8.5 自测：增量解锁（确定性才禁用）、助手日志轮转、清理与超时口径（静态断言）。
 * 纯 node 运行：node scripts/verify-delta-unlock-185.js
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

t('T1 确定性失败集合存在', hasM('const DELTA_BLOCKING_REASONS = new Set(['));
t(
  'T1 集合成员齐（解包/哈希/内容/内核/整包）',
  ['pack-extract-failed', 'pack-hash-mismatch', 'pack-content-mismatch', 'runtime-changed', 'full-only'].every((r) =>
    hasM("'" + r + "'")
  )
);
t(
  'T1 只在集合命中时置禁用标记',
  hasM("if (DELTA_BLOCKING_REASONS.has(reason)) deltaBlockedVersion = String(info.latestVersion || '');")
);
t('T2 catch 分支不再置禁用标记', !/catch \(err\) \{\r?\n\s*deltaBlockedVersion = String/.test(main) && hasM('异常多为瞬时问题'));
const applyIdx = main.indexOf("ipcMain.handle('update:apply'");
const retryIdx = main.indexOf("ipcMain.handle('update:retry'");
t(
  'T3 update:apply 入口清空禁用标记',
  applyIdx >= 0 && main.slice(applyIdx, applyIdx + 240).indexOf("deltaBlockedVersion = '';") >= 0
);
t(
  'T3 update:retry 入口清空禁用标记',
  retryIdx >= 0 && main.slice(retryIdx, retryIdx + 160).indexOf("deltaBlockedVersion = '';") >= 0
);
t('T4 助手日志改轮转（.1）且不再 unlinkSync', hasU("fs.renameSync(logPath, logPath + '.1')") && !hasU('fs.unlinkSync(logPath)'));
t('T5 pruneStaleArtifacts 定义 + 两处调用', (upd.match(/pruneStaleArtifacts\(\)/g) || []).length >= 3);
t('T6 保留计数前缀含 dfl-pack-files-', hasU("'dfl-pack-files-'"));
t('T7 resolveTotalTimeout 不再按体积折算', !hasU('bySpeed') && hasU('DOWNLOAD_MAX_TOTAL_MS'));
t('T8 readManifestAny 竞速并发 3、回退从第 4 个起', hasU('const first = list.slice(0, 3);') && hasU('const rest = list.slice(3);'));

console.log('\n最终结果：通过 ' + pass + ' / 失败 ' + fail);
process.exit(fail ? 1 : 0);