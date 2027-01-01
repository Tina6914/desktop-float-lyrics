'use strict';

/**
 * v1.8.8 自测（N4）：settings 死字段剔除。
 * 旧 settings.json 含 updateSourceUrl / updateSourceDir → 加载后 get 为空、save 后两键消失、其余键不变。
 * v2.1.0（歌词库驱动识别逻辑，已批）：ASR 相似度准入门槛废弃，
 * lyricsSimilarityThreshold 成为第三个被迁移清理的死字段（load / save / set 三处），
 * DEFAULTS 由 8 键收敛为 7 键；本护栏按新口径维护，仍检查「其余键不变」。
 * 运行：node scripts/verify-settings-migrate-188.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { SettingsStore, DEFAULTS } = require('../js/settings');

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

/* 1) DEFAULTS 不含两个死字段 */
t('DEFAULTS 不含 updateSourceUrl', !Object.prototype.hasOwnProperty.call(DEFAULTS, 'updateSourceUrl'));
t('DEFAULTS 不含 updateSourceDir', !Object.prototype.hasOwnProperty.call(DEFAULTS, 'updateSourceDir'));
t('v2.1.0 DEFAULTS 不含 lyricsSimilarityThreshold', !Object.prototype.hasOwnProperty.call(DEFAULTS, 'lyricsSimilarityThreshold'));

/* 2) 旧配置含两死字段 + 正常键 + 未知历史键 */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-188-settings-'));
const file = path.join(dir, 'settings.json');
const oldData = {
  updateSourceUrl: 'https://example.invalid/v1.5.7/version.json',
  updateSourceDir: 'D:/old-update-source',
  autoPipeline: false,
  whisperModel: 'medium',
  libraryPath: 'D:/虚拟C盘/曲库',
  separateVocals: true,
  lyricsSimilarityThreshold: 0.35,
  announceUnknownLibrary: true,
  closeWindowAction: 'exitApp',
  updateCheckEnabled: true,
  legacyUnknownKey: 'keep-me',
};
fs.writeFileSync(file, JSON.stringify(oldData, null, 2), 'utf8');

const store = new SettingsStore(dir);
t('load 后 get(updateSourceUrl) 为空串', store.get('updateSourceUrl') === '');
t('load 后 get(updateSourceDir) 为空串', store.get('updateSourceDir') === '');
const all1 = store.all();
t('load 后内存里已没有两死字段', !('updateSourceUrl' in all1) && !('updateSourceDir' in all1));
t('正常键值保留：autoPipeline=false', all1.autoPipeline === false, all1.autoPipeline);
t('正常键值保留：whisperModel=medium', all1.whisperModel === 'medium', all1.whisperModel);
t('v2.1.0 废弃字段 load 后已清理', !('lyricsSimilarityThreshold' in all1), all1.lyricsSimilarityThreshold);
t('未知历史键保留', all1.legacyUnknownKey === 'keep-me', all1.legacyUnknownKey);

/* 3) save 后文件里两死字段消失，其余键值不变 */
store.save();
const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
t('save 后文件不含 updateSourceUrl', !('updateSourceUrl' in saved));
t('save 后文件不含 updateSourceDir', !('updateSourceDir' in saved));
let sameOthers = true;
const mismatches = [];
const DEAD_KEYS = ['updateSourceUrl', 'updateSourceDir', 'lyricsSimilarityThreshold'];
for (const k of Object.keys(oldData)) {
  if (DEAD_KEYS.indexOf(k) >= 0) continue;
  if (saved[k] !== oldData[k]) {
    sameOthers = false;
    mismatches.push(k + ': ' + JSON.stringify(saved[k]) + ' vs ' + JSON.stringify(oldData[k]));
  }
}
t('除三个死字段外其余键值逐一不变', sameOthers, mismatches.join('；'));
t('save 后不含废弃相似度阈值', !('lyricsSimilarityThreshold' in saved));
t('其它键数量 = 原 11 键 - 3 死键 = 8', Object.keys(saved).length === 8, Object.keys(saved).length);

/* 4) 纯正常配置：加载/保存幂等，不新增键、不改值 */
const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-188-settings2-'));
const file2 = path.join(dir2, 'settings.json');
const good = {
  autoPipeline: true,
  whisperModel: 'small',
  libraryPath: '',
  separateVocals: true,
  announceUnknownLibrary: false,
  closeWindowAction: 'tray',
  updateCheckEnabled: true,
};
fs.writeFileSync(file2, JSON.stringify(good, null, 2), 'utf8');
const store2 = new SettingsStore(dir2);
store2.save();
const saved2 = JSON.parse(fs.readFileSync(file2, 'utf8'));
t('正常配置 save 后键集合不变（v2.1.0 为 7 键）', Object.keys(saved2).length === 7 && JSON.stringify(saved2) === JSON.stringify(good));
store2.load();
t('再次 load 不产生死字段', store2.get('updateSourceUrl') === '' && !('updateSourceUrl' in store2.all()));

/* 5) set 触发 save：写盘即清死键 */
const dir3 = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-188-settings3-'));
const file3 = path.join(dir3, 'settings.json');
fs.writeFileSync(
  file3,
  JSON.stringify({ updateSourceUrl: 'https://x.invalid/version.json', updateSourceDir: 'D:/x', autoPipeline: true }, null, 2),
  'utf8'
);
const store3 = new SettingsStore(dir3);
// v2.1.0：废弃字段的写入请求应被忽略，不落盘、也不进入内存
store3.set('lyricsSimilarityThreshold', 0.5);
t('v2.1.0 set 废弃字段不进入内存', !('lyricsSimilarityThreshold' in store3.all()));
store3.set('announceUnknownLibrary', true);
const saved3 = JSON.parse(fs.readFileSync(file3, 'utf8'));
t('set 后写盘不含两死键', !('updateSourceUrl' in saved3) && !('updateSourceDir' in saved3));
t('set 的新值已落盘', saved3.announceUnknownLibrary === true);
t('v2.1.0 set 后写盘不含废弃相似度阈值', !('lyricsSimilarityThreshold' in saved3));

/* 清理 */
for (const d of [dir, dir2, dir3]) {
  try {
    fs.rmSync(d, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
}

console.log('结果：' + pass + ' 通过 / ' + fail + ' 失败');
process.exit(fail ? 1 : 0);