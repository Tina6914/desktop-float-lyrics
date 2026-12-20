'use strict';

/**
 * v1.5「歌词编辑面板一键切换主 / 副音轨」自测
 *
 * 覆盖：
 *   A. 编辑面板真实 UI（真实 cache-edit.html + 真实 preload + 真实主进程 IPC）
 *      每行切换按钮存在、点击后行标记与提示变化、序列化文本标记正确、布局无溢出无重叠、无 console error
 *   B. 确认前不落盘 / 确认后经既有 importer + 缓存链路持久保存（备份 + 原子替换 + 主键与文件名不变）
 *   C. 播放渲染自动跟随标记（真实 renderer/index.html 渲染多音轨句组，主副归属随缓存字段变化）
 *   D. 持久性：重新载入缓存后标记保持不变（下次打开沿用）
 *
 * 分层说明（如实记录，避免误读为端到端）：
 *   - 本脚本不 require main.js：编辑面板与悬浮窗都用真实 html + 真实 preload + 真实 IPC 通道名，
 *     主进程侧由脚本内处理器承担（抓取序列化文本并按真实成功回执 reply）。
 *   - 「确认 → pipeline.saveCacheEdit → 缓存原子写」这条主进程链路本身由 verify-cache-flow.js 覆盖；
 *     本脚本用同一套 importer + LyricsCache 真实模块复算该链路的数据结果。
 *   - 有当前播放曲目时的完整端到端（悬浮窗【修改】进入面板）仍需实机手测，脚本内标为待人工验收。
 *
 * 运行（需清除全局 ELECTRON_RUN_AS_NODE）：
 *   env -u ELECTRON_RUN_AS_NODE ./node_modules/electron/dist/electron.exe scripts/verify-role-15.js
 * 全程使用独立临时 userData，不读写真实 %APPDATA%\desktop-float-lyrics。
 */

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-role15-ud-'));
const tempWork = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-role15-'));
const RESULT = path.join(tempWork, 'result.txt');

const { app, BrowserWindow, ipcMain } = require('electron');
app.setPath('userData', tempUserData);
app.commandLine.appendSwitch('disable-gpu');

let pass = 0;
let fail = 0;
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
    fs.writeFileSync(RESULT, ['结果：通过 ' + pass + ' / 失败 ' + fail, 'userData=' + tempUserData, 'work=' + tempWork].concat(lines).join('\n') + '\n', 'utf8');
  } catch (_) {
    /* ignore */
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const { LyricsCache } = require(path.join(ROOT, 'js', 'lyrics-cache'));
const importer = require(path.join(ROOT, 'js', 'importer'));

const TRACK = { title: '自测曲目', artist: '自测歌手', durationMs: 20000 };

// 两组成：组一「主 + 副」，组二「主 + 两副」，覆盖切换与同组互换两种路径
function baseUnits() {
  return [
    {
      startMs: 1000,
      mainTrack: { text: '主一', startMs: 1000, endMs: 4000, endExplicit: true },
      subTracks: [{ text: '副一', startMs: 1500, endMs: 3500 }],
    },
    {
      startMs: 5000,
      mainTrack: { text: '主二', startMs: 5000 },
      subTracks: [
        { text: '副二', startMs: 5200, endMs: 7000 },
        { text: '副三', startMs: 5600, endMs: 7200 },
      ],
    },
  ];
}

function cacheDirFiles(dir) {
  try {
    return fs.readdirSync(dir);
  } catch (_) {
    return [];
  }
}

// 写入缓存必须用 groupsToUnits 的产物：单元级 text/startMs/endMs 缺一不可，
// 否则 LyricsCache 的 validateUnits 直接拒绝（实测 reason=verify-failed）。
const BASE_TEXT = [
  '主音轨 [00:00:01.00] 主一 [00:00:04.00]',
  '副音轨 [00:00:01.50] 副一 [00:00:03.50]',
  '',
  '主音轨 [00:00:05.00] 主二',
  '副音轨 [00:00:05.20] 副二 [00:00:07.00]',
  '副音轨 [00:00:05.60] 副三 [00:00:07.20]',
].join('\n');

function unitsFromText(text) {
  const p = importer.parseImportText(text);
  return importer.groupsToUnits(p.groups || []);
}

async function runAll() {
  await delay(1200);
  let floatWindow = BrowserWindow.getAllWindows().find((w) => {
    try {
      return w.getTitle() === '桌面悬浮歌词' || String(w.webContents.getURL()).indexOf('index.html') >= 0;
    } catch (_) {
      return false;
    }
  });
  if (!floatWindow) {
    // 主进程未创建悬浮窗（如单实例锁或桥未就绪）时，用同一份真实渲染层自建窗口继续验证渲染跟随
    lines.push('  注：未找到主进程悬浮窗，改用真实 renderer/index.html + 真实 preload 自建窗口');
    floatWindow = new BrowserWindow({
      width: 430,
      height: 190,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      webPreferences: { preload: path.join(ROOT, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: false },
    });
    await floatWindow.loadFile(path.join(ROOT, 'renderer', 'index.html'));
    await delay(800);
  }
  t('D0 悬浮主窗口可用', !!floatWindow && !floatWindow.isDestroyed());

  /* ---------------- A. 编辑面板真实 UI ---------------- */
  let savedText = '';
  let saveCalls = 0;
  let closeCalls = 0;
  // 主进程同名处理器（main.js:1034）保持原样、同时生效；此处再挂一个处理器抓取
  // 序列化文本，并按真实成功回执 reply，用于断言「确认 → 成功 → 面板请求关闭」契约。
  ipcMain.on('cache-edit:save', (event, text) => {
    saveCalls++;
    savedText = String(text || '');
    event.reply('cache-edit:save-result', { ok: true, unitCount: 2 });
  });
  ipcMain.on('cache-edit:close', () => {
    closeCalls++;
  });

  const win = new BrowserWindow({
    width: 640,
    height: 560,
    show: false,
    webPreferences: {
      preload: path.join(ROOT, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  const consoleErrors = [];
  win.webContents.on('console-message', (_e, level, message) => {
    if (level >= 3) consoleErrors.push(message);
  });
  await win.loadFile(path.join(ROOT, 'renderer', 'cache-edit.html'));
  await delay(500);
  win.show();
  win.webContents.send('cache-edit:data', { title: TRACK.title, artist: TRACK.artist, units: baseUnits() });
  await delay(600);

  const probe = function () {
    const rows = Array.from(document.querySelectorAll('.edit-row'));
    return {
      rowCount: rows.length,
      swaps: document.querySelectorAll('.edit-swap').length,
      firstSwapTitle: (document.querySelector('.edit-swap') || {}).title || '',
      roles: rows.map((r) => (r.querySelector('.edit-role') || {}).textContent),
      texts: rows.map((r) => (r.querySelector('.edit-text') || {}).value),
      endTexts: Array.from(document.querySelectorAll('.edit-time-input')).map((i) => i.value),
      hint: (document.getElementById('swapHint') || {}).textContent || '',
      colHead: (document.querySelector('.col-head') || {}).textContent || '',
      innerW: window.innerWidth,
      innerH: window.innerHeight,
      scrollW: document.documentElement.scrollWidth,
      scrollH: document.documentElement.scrollHeight,
      rects: rows.map((r) => {
        const b = r.getBoundingClientRect();
        return { t: Math.round(b.top), b: Math.round(b.bottom), l: Math.round(b.left), r: Math.round(b.right) };
      }),
    };
  };

  const before = await win.webContents.executeJavaScript('(' + probe.toString() + ')()');
  t('A 载入 5 条歌词行（两组多音轨句组）', before.rowCount === 5, String(before.rowCount));
  t('A 每行都有切换按钮', before.swaps === before.rowCount, 'swaps=' + before.swaps);
  t('A 首行标记为主、次行为副', before.roles[0] === '主' && before.roles[1] === '副', JSON.stringify(before.roles));
  t('A 切换按钮提示随当前标记变化', before.firstSwapTitle === '切换为副音轨', before.firstSwapTitle);
  t('A 顶栏说明含切换用法', before.colHead.indexOf('切换主副音轨') >= 0, before.colHead.slice(0, 40));

  const cacheDir = path.join(tempUserData, 'lyrics-cache');
  t('B1 仅点击前不写入任何缓存文件', cacheDirFiles(cacheDir).length === 0, cacheDirFiles(cacheDir).join(','));

  // 点第一行（主一）的切换按钮 → 应变为副音轨并自动补全结束时间
  await win.webContents.executeJavaScript("document.querySelectorAll('.edit-swap')[0].click()");
  await delay(400);
  const afterMainToSub = await win.webContents.executeJavaScript('(' + probe.toString() + ')()');
  t('A 切换后首行标记变副', afterMainToSub.roles[0] === '副', JSON.stringify(afterMainToSub.roles));
  t('A 切换后首行按钮提示反向为「切换为主音轨」', afterMainToSub.firstSwapTitle === '切换为主音轨', afterMainToSub.firstSwapTitle);
  t('A 给出已切换的温和提示文案', afterMainToSub.hint.indexOf('副音轨') >= 0 && afterMainToSub.hint.indexOf('确认') >= 0, afterMainToSub.hint.slice(0, 60));
  t('A 未横向溢出', afterMainToSub.scrollW <= afterMainToSub.innerW, afterMainToSub.scrollW + ' > ' + afterMainToSub.innerW);
  t('A 未纵向溢出', afterMainToSub.scrollH <= afterMainToSub.innerH, afterMainToSub.scrollH + ' > ' + afterMainToSub.innerH);
  let overlap = 0;
  for (let i = 1; i < afterMainToSub.rects.length; i++) {
    if (afterMainToSub.rects[i].t < afterMainToSub.rects[i - 1].b) overlap++;
  }
  t('A 行与行之间不重叠', overlap === 0, 'overlap=' + overlap + ' rects=' + JSON.stringify(afterMainToSub.rects));
  t('A 所有行完整落在视口内', afterMainToSub.rects.every((r) => r.t >= 0 && r.b <= afterMainToSub.innerH && r.l >= 0 && r.r <= afterMainToSub.innerW), JSON.stringify(afterMainToSub.rects[0]));

  // v1.5.1 修复点：点「副二」的 ⇄ 只改这一行，同组「主二」及其余行一律不受影响
  await win.webContents.executeJavaScript("document.querySelectorAll('.edit-swap')[3].click()");
  await delay(400);
  const afterSwapPair = await win.webContents.executeJavaScript('(' + probe.toString() + ')()');
  const idxFu2 = afterSwapPair.texts.indexOf('副二');
  const idxZhu2 = afterSwapPair.texts.indexOf('主二');
  t('A 被点击的「副二」已变为主音轨', idxFu2 >= 0 && afterSwapPair.roles[idxFu2] === '主', JSON.stringify(afterSwapPair.roles));
  t('A 同组原主「主二」仍是主音轨（不再被自动降副）', idxZhu2 >= 0 && afterSwapPair.roles[idxZhu2] === '主', JSON.stringify(afterSwapPair.roles));
  ['主一', '副一', '副三'].forEach((label) => {
    const i0 = afterMainToSub.texts.indexOf(label);
    const i1 = afterSwapPair.texts.indexOf(label);
    t('A 其他行「' + label + '」标记未被联动改动', i0 >= 0 && i1 >= 0 && afterMainToSub.roles[i0] === afterSwapPair.roles[i1], label + ': ' + (afterMainToSub.roles[i0] || '-') + ' -> ' + (afterSwapPair.roles[i1] || '-'));
  });
  t('A 切换后仍为 5 行，没有丢行', afterSwapPair.rowCount === 5, String(afterSwapPair.rowCount));
  t('A 文本内容未被切换改动', afterSwapPair.texts.slice().sort().join('|') === before.texts.slice().sort().join('|'), afterSwapPair.texts.join('|'));

  // 确认 → 捕获序列化文本（标记变化进入既有序列化 / importer / 缓存写入链路）
  await win.webContents.executeJavaScript("document.getElementById('btnConfirm').click()");
  await delay(700);
  t('A 确认时提交一次序列化文本', saveCalls === 1, String(saveCalls));
  t('A 成功回执后面板请求关闭', closeCalls >= 1, String(closeCalls));
  t('C1 序列化文本把「主一」标成副音轨行', /^副音轨\s+\[00:00:01\.00\]\s+主一/m.test(savedText), savedText.split('\n').slice(0, 3).join(' / '));
  t('C1 序列化文本把「副二」标成主音轨行', /^主音轨\s+\[00:00:05\.20\]\s+副二/m.test(savedText), savedText.split('\n').filter((l) => l.indexOf('副二') >= 0).join(' / '));
  t('C1 副音轨行都带结束时间', savedText.split('\n').filter((l) => l.startsWith('副音轨')).every((l) => (l.match(/\[/g) || []).length === 2), savedText);
  t('A 渲染层无 console error', consoleErrors.length === 0, consoleErrors.join(' | '));

  /* ---------------- B. 走既有 importer + 缓存链路持久保存 ---------------- */
  const parsed = importer.parseImportText(savedText);
  const parseErrors = parsed.errors || [];
  t('B2 importer 解析无错误', parsed.ok === true && parseErrors.length === 0, JSON.stringify(parseErrors).slice(0, 200));
  const parseUnits = importer.groupsToUnits(parsed.groups || []);
  const parseRes = { units: parseUnits, errors: parseErrors };
  t('B2 importer 解析出三组句组（被点击行独立成组，其余两组保持原样）', parsed.groups.length === 3, String((parsed.groups || []).length));

  const cache = new LyricsCache(tempUserData);
  const saved = cache.save(TRACK, { mode: 'manual', units: parseRes.units, source: 'selftest' });
  t('B2 缓存写入成功', saved && saved.ok === true, JSON.stringify(saved && saved.reason));
  const files = cacheDirFiles(cacheDir);
  t('B2 缓存文件名沿用歌曲主键（未新增文件命名规则）', files.filter((f) => f.endsWith('.json')).length === 1, files.join(','));
  t('B3 首次写入无备份文件（原文件不存在）', files.filter((f) => f.includes('.bak-')).length === 0, files.join(','));
  t('B4 写入后无 .tmp 残留', files.filter((f) => f.includes('.tmp-')).length === 0, files.join(','));

  const readBack = cache.load(TRACK);
  const rbUnits = (readBack && readBack.lyrics && readBack.lyrics.units) || [];
  const unitOf = (list, text) => {
    for (const u of list) {
      if (u.mainTrack && u.mainTrack.text === text) return { u, where: 'main', row: u.mainTrack };
      for (const s of u.subTracks || []) if (s.text === text) return { u, where: 'sub', row: s };
    }
    return null;
  };
  t('B5 读回三个句组（被点击行拆为独立句组，未丢句）', rbUnits.length === 3, String(rbUnits.length));
  const fFu2 = unitOf(rbUnits, '副二');
  const fZhu2 = unitOf(rbUnits, '主二');
  const fZhu1 = unitOf(rbUnits, '主一');
  const fFu1 = unitOf(rbUnits, '副一');
  const fFu3 = unitOf(rbUnits, '副三');
  t('B5 仅被点击的「副二」成为独立句组的主音轨，且沿用自身起止时间', !!fFu2 && fFu2.where === 'main' && fFu2.row.startMs === 5200 && fFu2.row.endMs === 7000, JSON.stringify(fFu2 && fFu2.row));
  // 注：fixture 里「主二」本身没有显式结束时间，故只断言它仍是主音轨且起始时间未被改动
  t('B5 同组原主「主二」仍是主音轨且起始时间未被改动（不再被自动降副）', !!fZhu2 && fZhu2.where === 'main' && fZhu2.row.startMs === 5000, JSON.stringify(fZhu2 && [fZhu2.where, fZhu2.row.startMs, fZhu2.row.endMs]));
  t('B5 之前切换的「主一」仍是副音轨，未因第二次点击被改回', !!fZhu1 && fZhu1.where === 'sub' && fZhu1.row.startMs === 1000 && fZhu1.row.endMs === 4000, JSON.stringify(fZhu1 && [fZhu1.where, fZhu1.row.startMs, fZhu1.row.endMs]));
  t('B5 未点击的「副一」标记与起止时间零变化', !!fFu1 && fFu1.where === 'sub' && fFu1.row.startMs === 1500 && fFu1.row.endMs === 3500, JSON.stringify(fFu1 && [fFu1.where, fFu1.row.startMs, fFu1.row.endMs]));
  t('B5 未点击的「副三」标记与起止时间零变化', !!fFu3 && fFu3.where === 'sub' && fFu3.row.startMs === 5600 && fFu3.row.endMs === 7200, JSON.stringify(fFu3 && [fFu3.where, fFu3.row.startMs, fFu3.row.endMs]));
  const allSubs = [];
  rbUnits.forEach((u) => (u.subTracks || []).forEach((s) => allSubs.push(s.text)));
  const allMains = rbUnits.map((u) => (u.mainTrack ? u.mainTrack.text : '')).filter(Boolean);
  t('B5 主音轨记录恰好两条（主二 + 副二），无多余联动改写', allMains.slice().sort().join('+') === '主二+副二', allMains.join('+'));
  t('B5 未丢句（主副合计仍 5 条、每条只出现一次）', allMains.length + allSubs.length === 5 && new Set(allMains.concat(allSubs)).size === 5, 'main=' + allMains.length + ' sub=' + allSubs.length + ' uniq=' + new Set(allMains.concat(allSubs)).size);
  t('B5「主二」所在句组只少了「副二」，副三成员与顺序不变', !!fZhu2 && JSON.stringify((fZhu2.u.subTracks || []).map((x) => x.text)) === '["副三"]', JSON.stringify(fZhu2 && (fZhu2.u.subTracks || []).map((x) => x.text)));
  t('B5「主一」留在原句组成为纯副组，未被并进其他句组', !!fZhu1 && !fZhu1.u.mainTrack && JSON.stringify((fZhu1.u.subTracks || []).map((x) => x.text)) === '["主一","副一"]', JSON.stringify(fZhu1 && (fZhu1.u.subTracks || []).map((x) => x.text)));
  t('B5 第一组主音轨已清空（纯副音轨组）', !!rbUnits[0] && !rbUnits[0].mainTrack && (rbUnits[0].subTracks || []).length >= 1, JSON.stringify(rbUnits[0] || {}).slice(0, 160));

  // 二次保存 → 触发备份（沿用 v1.1.3 的备份 + 原子替换，字段与主键不变）
  const saved2 = cache.save(TRACK, { mode: 'manual', units: unitsFromText(BASE_TEXT), source: 'selftest2' });
  t('B6 二次保存成功', saved2 && saved2.ok === true, JSON.stringify(saved2 && saved2.reason));
  t('B6 二次保存前生成 .bak- 备份', !!saved2.backupPath && fs.existsSync(saved2.backupPath), String(saved2.backupPath));
  t('B6 备份份数受控（不超过 5）', cacheDirFiles(cacheDir).filter((f) => f.includes('.bak-')).length <= 5, cacheDirFiles(cacheDir).join(','));

  /* ---------------- C. 播放渲染跟随缓存标记 ---------------- */
  const cache2 = new LyricsCache(tempUserData);
  const cur = cache2.load(TRACK);
  const renderUnits = [
    {
      startMs: 1000,
      mainTrack: { text: '现在的主音轨', startMs: 1000, endMs: 4000, endExplicit: true },
      subTracks: [{ text: '现在的副音轨', startMs: 1500, endMs: 3500 }],
    },
  ];
  floatWindow.webContents.send('player:state', {
    hasSession: true,
    title: TRACK.title,
    artist: TRACK.artist,
    status: 'paused',
    positionMs: 2000,
    sampleTime: Date.now(),
    durationMs: TRACK.durationMs,
  });
  await delay(300);
  floatWindow.webContents.send('lyrics:update', {
    mode: (cur && cur.lyrics && cur.lyrics.mode) || 'manual',
    units: renderUnits,
  });
  await delay(600);
  const dom = await floatWindow.webContents.executeJavaScript(
    "(function(){var r=Array.prototype.slice.call(document.querySelectorAll('.lyric-row'));return r.map(function(x){return {c:x.className,t:(x.querySelector('.lyric-text')||{}).textContent};});})()"
  );
  const mainRow = dom.find((d) => String(d.t).indexOf('现在的主音轨') >= 0);
  const subRow = dom.find((d) => String(d.t).indexOf('现在的副音轨') >= 0);
  t('C2 悬浮窗按缓存标记渲染主音轨行（class 含 main + active）', !!mainRow && mainRow.c.indexOf('main') >= 0, JSON.stringify(dom));
  t('C2 悬浮窗按缓存标记渲染副音轨行（class 含 sub）', !!subRow && subRow.c.indexOf('sub') >= 0, JSON.stringify(dom));

  // 同一批文本、只把主副标记互换，渲染 class 必须随之互换（证明渲染跟随标记而非硬编码）
  floatWindow.webContents.send('lyrics:update', {
    mode: 'manual',
    units: [
      {
        startMs: 1000,
        mainTrack: null,
        subTracks: [
          { text: '现在的主音轨', startMs: 1000, endMs: 4000 },
          { text: '现在的副音轨', startMs: 1500, endMs: 3500 },
        ],
      },
    ],
  });
  await delay(600);
  const dom2 = await floatWindow.webContents.executeJavaScript(
    "(function(){var r=Array.prototype.slice.call(document.querySelectorAll('.lyric-row'));return r.map(function(x){return {c:x.className,t:(x.querySelector('.lyric-text')||{}).textContent};});})()"
  );
  const mainRow2 = dom2.find((d) => String(d.t).indexOf('现在的主音轨') >= 0);
  const subRow2 = dom2.find((d) => String(d.t).indexOf('现在的副音轨') >= 0);
  t('C3 标记互换后渲染 class 同步互换', !!mainRow2 && mainRow2.c.indexOf('sub') >= 0 && !!subRow2 && subRow2.c.indexOf('sub') >= 0, JSON.stringify(dom2));
  t('C3 互换后其中一条按主音轨样式高亮（as-main）', dom2.some((d) => d.c.indexOf('as-main') >= 0), JSON.stringify(dom2));
  /* ---------------- C5. 同起始时间多行共存（渲染修复：不按 startMs 去重/隐藏） ---------------- */
  const readRows = () => floatWindow.webContents.executeJavaScript(
    "(function(){var r=Array.prototype.slice.call(document.querySelectorAll('.lyric-row'));return r.map(function(x){return {c:x.className,t:(x.querySelector('.lyric-text')||{}).textContent};});})()"
  );
  const setPos = (ms) => floatWindow.webContents.send('player:state', {
    hasSession: true,
    title: TRACK.title,
    artist: TRACK.artist,
    status: 'paused',
    positionMs: ms,
    sampleTime: Date.now(),
    durationMs: TRACK.durationMs,
  });
  const UNITS_SAME_START = [
    { startMs: 2000, mainTrack: { text: '同起点主', startMs: 2000, endMs: 6000, endExplicit: true }, subTracks: [] },
    { startMs: 2000, mainTrack: null, subTracks: [{ text: '同起点副', startMs: 2000, endMs: 6000 }] },
  ];
  setPos(2500);
  await delay(250);
  floatWindow.webContents.send('lyrics:update', { mode: 'manual', units: UNITS_SAME_START });
  await delay(800);
  const domSame = await readRows();
  const rMain = domSame.find((d) => String(d.t).indexOf('同起点主') >= 0);
  const rSub = domSame.find((d) => String(d.t).indexOf('同起点副') >= 0);
  t('C5 同 startMs 的两个句组：主音轨行仍渲染（不再被后一句组顶掉）', !!rMain && rMain.c.indexOf('main') >= 0, JSON.stringify(domSame));
  t('C5 同 startMs 的两个句组：副音轨行同时渲染', !!rSub && rSub.c.indexOf('sub') >= 0, JSON.stringify(domSame));
  t('C5 同起始时间一条主 + 一条副，播放时两行都正常展示（DOM 行数=2）', domSame.length === 2, String(domSame.length));
  t('C5 主音轨行取得高亮（class 含 active）', !!rMain && rMain.c.indexOf('active') >= 0, rMain && rMain.c);
  t('C5 副音轨行未被当作主样式展示（不含 as-main）', !!rSub && rSub.c.indexOf('as-main') < 0, rSub && rSub.c);
  t('C5 两行样式类保持原语义（main 行含 main、sub 行含 sub）', !!rMain && !!rSub && rMain.c !== rSub.c, JSON.stringify([rMain && rMain.c, rSub && rSub.c]));

  // 同一句组内主副同 startMs（原有形态未回退）
  floatWindow.webContents.send('lyrics:update', {
    mode: 'manual',
    units: [{ startMs: 2000, mainTrack: { text: '组内主', startMs: 2000, endMs: 6000, endExplicit: true }, subTracks: [{ text: '组内副', startMs: 2000, endMs: 6000 }] }],
  });
  await delay(800);
  const domIn = await readRows();
  t('C5 同一句组内主副同 startMs 时两行都渲染', domIn.length === 2 && domIn.some((d) => d.c.indexOf('main') >= 0) && domIn.some((d) => d.c.indexOf('sub') >= 0), JSON.stringify(domIn));

  // 跨句组时间重叠：两行都落在各自区间内 → 共显（原实现只会显示后一个句组）
  floatWindow.webContents.send('lyrics:update', {
    mode: 'manual',
    units: [
      { startMs: 2000, mainTrack: { text: '前句主', startMs: 2000, endMs: 8000, endExplicit: true }, subTracks: [] },
      { startMs: 5000, mainTrack: { text: '后句主', startMs: 5000, endMs: 9000, endExplicit: true }, subTracks: [] },
    ],
  });
  setPos(5500);
  await delay(800);
  const domCross = await readRows();
  t('C5 跨句组区间重叠时两条主音轨行都渲染', domCross.some((d) => String(d.t).indexOf('前句主') >= 0) && domCross.some((d) => String(d.t).indexOf('后句主') >= 0), JSON.stringify(domCross));
  // 既有实现里 classes=['lyric-row',role,state]，被选为高亮的行会再追加一次 'active'，
  // 因此「active active」= 高亮行；区间内的其它行只带一个 'active'。据此判定高亮唯一性。
  const hlRows = domCross.filter((d) => /active active/.test(d.c));
  const inRangeRows = domCross.filter((d) => /\bactive\b/.test(d.c));
  t('C5 重叠场景高亮仍只给一条（沿用原规则：区间内第一条主音轨）', hlRows.length === 1 && String(hlRows[0].t).indexOf('前句主') >= 0, JSON.stringify([hlRows.map((d) => [d.t, d.c])]));
  t('C5 重叠场景两行都在区间内（都带 active 状态），未被按 startMs 隐藏', inRangeRows.length === 2, JSON.stringify(inRangeRows.map((d) => [d.t, d.c])));

  // 区间外不常显：全部过期时仍只保留一条淡化行
  setPos(20000);
  await delay(800);
  const domPast = await readRows();
  t('C5 全部行已过时仍只保留一条淡化行（past，未变成常显）', domPast.length === 1 && domPast[0].c.indexOf('past') >= 0, JSON.stringify(domPast));

  // 全部未开始时仍只保留一条 future 淡化行
  setPos(100);
  await delay(400);
  floatWindow.webContents.send('lyrics:update', { mode: 'manual', units: UNITS_SAME_START });
  await delay(800);
  const domFuture = await readRows();
  t('C5 全部行未开始时仍只保留一条淡化行（future）', domFuture.length === 1 && domFuture[0].c.indexOf('future') >= 0, JSON.stringify(domFuture));
  setPos(2000);
  await delay(300);

  /* ---------------- C6. 同起始时间多行垂直错开（v1.5.3 布局修复：不重叠、单行位置不变） ---------------- */
  const readGeom = () => floatWindow.webContents.executeJavaScript(
    "(function(){var box=document.getElementById('lyricLines');var bb=box.getBoundingClientRect();" +
      "var rows=Array.prototype.slice.call(box.querySelectorAll('.lyric-row')).map(function(x){var b=x.getBoundingClientRect();return {cls:x.className,text:(x.querySelector('.lyric-text')||{}).textContent,top:Math.round(b.top*10)/10,bottom:Math.round(b.bottom*10)/10,h:Math.round(b.height*10)/10,mt:x.style.marginTop||''};});" +
      "return {boxTop:Math.round(bb.top*10)/10,boxBottom:Math.round(bb.bottom*10)/10,boxH:Math.round(bb.height*10)/10,rows:rows};})()"
  );
  const yOverlap = (a, b) => Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
  const geomDesc = (g) => JSON.stringify(g.rows.map((r) => [r.text, r.top, r.bottom]));

  setPos(2500);
  await delay(300);
  floatWindow.webContents.send('lyrics:update', { mode: 'manual', units: UNITS_SAME_START });
  await delay(900);
  const gSame = await readGeom();
  const gMain = gSame.rows.find((d) => String(d.text).indexOf('同起点主') >= 0);
  const gSub = gSame.rows.find((d) => String(d.text).indexOf('同起点副') >= 0);
  lines.push('  C6 取证 歌词区=' + gSame.boxTop + '~' + gSame.boxBottom + '（高 ' + gSame.boxH + '）两行矩形=' + geomDesc(gSame));
  t('C6 同 startMs 一主一副两行都有几何矩形', !!gMain && !!gSub, geomDesc(gSame));
  t('C6 两行矩形垂直不相交（不再挤在同一位置）', !!gMain && !!gSub && yOverlap(gMain, gSub) <= 0.5, 'yOver=' + (gMain && gSub ? Math.round(yOverlap(gMain, gSub) * 10) / 10 : 'n/a') + ' ' + geomDesc(gSame));
  const netGap = gMain && gSub ? Math.round((gSub.top - gMain.bottom) * 10) / 10 : -1;
  t('C6 两行净间距就是 CSS 的 gap: 3px（JS 不再额外拉开，要求 4）', Math.abs(netGap - 3) <= 0.5, 'netGap=' + netGap);
  t('C6 主音轨行排在副音轨行上方', !!gMain && !!gSub && gMain.top < gSub.top, JSON.stringify([gMain && gMain.top, gSub && gSub.top]));
  t('C6 两行样式类仍是 main+active / sub+active（主副视觉区分保持）', !!gMain && gMain.cls.indexOf('main') >= 0 && gMain.cls.indexOf('active') >= 0 && !!gSub && gSub.cls.indexOf('sub') >= 0 && gSub.cls.indexOf('as-main') < 0, JSON.stringify([gMain && gMain.cls, gSub && gSub.cls]));
  const fontsSame = await floatWindow.webContents.executeJavaScript(
    "(function(){var r=Array.prototype.slice.call(document.querySelectorAll('.lyric-row'));return r.map(function(x){var cs=getComputedStyle(x);return {t:(x.querySelector('.lyric-text')||{}).textContent,fs:cs.fontSize,fw:cs.fontWeight,color:cs.color,mt:x.style.marginTop||'',ml:x.style.marginLeft||'',tr:x.style.transform||''};});})()"
  );
  const fMain = fontsSame.find((x) => String(x.t).indexOf('同起点主') >= 0) || {};
  const fSub = fontsSame.find((x) => String(x.t).indexOf('同起点副') >= 0) || {};
  t('C6 主行仍为大字高亮（24px / 700 / 纯白），副行为淡色小字（v1.5.6 起为 17px，仍小于主行）——要求 5 与自测场景', fMain.fs === '24px' && fMain.fw === '700' && fMain.color === 'rgb(255, 255, 255)' && fSub.fs === '17px' && parseFloat(fSub.fs) < parseFloat(fMain.fs) && fSub.color !== fMain.color, JSON.stringify(fontsSame));
  t('C6 全部行行内无任何 margin / transform 注入（排版完全交给 CSS 流式布局，要求 1/3）', fontsSame.length === 2 && fontsSame.every((x) => x.mt === '' && x.ml === '' && x.tr === ''), JSON.stringify(fontsSame.map((x) => [x.t, x.mt, x.ml, x.tr])));
  t('C6 两行完整落在歌词区内（未被 overflow:hidden 裁切）', gSame.rows.every((r) => r.top >= gSame.boxTop - 0.6 && r.bottom <= gSame.boxBottom + 0.6), JSON.stringify([gSame.boxTop, gSame.boxBottom]) + ' ' + geomDesc(gSame));

  // 三行场景（一主 + 两副同 startMs）：行数增多时仍错开且不溢出
  floatWindow.webContents.send('lyrics:update', {
    mode: 'manual',
    units: [
      { startMs: 2000, mainTrack: { text: '三行主', startMs: 2000, endMs: 6000, endExplicit: true }, subTracks: [{ text: '三行副一', startMs: 2000, endMs: 6000 }] },
      { startMs: 2000, mainTrack: null, subTracks: [{ text: '三行副二', startMs: 2000, endMs: 6000 }] },
    ],
  });
  await delay(900);
  const g3 = await readGeom();
  let bad3 = 0;
  for (let i = 0; i < g3.rows.length; i++) {
    for (let j = i + 1; j < g3.rows.length; j++) {
      if (yOverlap(g3.rows[i], g3.rows[j]) > 0.5) bad3++;
    }
  }
  lines.push('  C6 取证 三行矩形=' + geomDesc(g3) + ' 可用高度=' + g3.boxH);
  t('C6 三行场景两两不相交', g3.rows.length === 3 && bad3 === 0, 'bad=' + bad3 + ' ' + geomDesc(g3));
  t('C6 三行仍全部完整落在歌词区内（自适应间距不撑破容器）', g3.rows.length === 3 && g3.rows.every((r) => r.top >= g3.boxTop - 0.6 && r.bottom <= g3.boxBottom + 0.6), JSON.stringify([g3.boxTop, g3.boxBottom]) + ' ' + geomDesc(g3));

  // 普通单条歌词：位置必须与改版前一致（居中，且不带行内 marginTop）
  floatWindow.webContents.send('lyrics:update', {
    mode: 'manual',
    units: [{ startMs: 2000, mainTrack: { text: '唯一主行', startMs: 2000, endMs: 6000, endExplicit: true }, subTracks: [] }],
  });
  await delay(900);
  const g1 = await readGeom();
  const only = g1.rows[0] || {};
  const centerDiff = only.top !== undefined ? Math.round(((only.top + only.bottom) / 2 - (g1.boxTop + g1.boxBottom) / 2) * 10) / 10 : 999;
  lines.push('  C6 取证 单行矩形=' + geomDesc(g1) + ' 居中偏差=' + centerDiff);
  t('C6 普通单条歌词仍是一行', g1.rows.length === 1, String(g1.rows.length));
  t('C6 单行仍在歌词区内垂直居中（与改版前定位一致，要求 4）', Math.abs(centerDiff) <= 0.6, 'centerDiff=' + centerDiff + ' ' + geomDesc(g1));
  t('C6 单行未被加行内 marginTop（原有播放效果未被改动）', only.mt === '', 'mt=' + only.mt);
  t('C6 单行行高仍为主音轨 28.8px（字号与行高未变）', Math.abs(only.h - 28.8) <= 0.6, 'h=' + only.h);

  // 样式与判定逻辑未回退
  const cssSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'style.css'), 'utf8');
  t('C6 style.css 歌词区 gap 仍为 3px、主音轨 24px 未改（副音轨字号已在 v1.5.6 调为 17px，见 C8）', cssSrc.indexOf('gap: 3px;') >= 0 && cssSrc.indexOf('font-size: 24px;') >= 0);
  const rSrc = fs.readFileSync(path.join(ROOT, 'renderer', 'renderer.js'), 'utf8');
  t('C6 源码已彻底删除动态间距逻辑（无 applyMultiRowGap / ROW_GAP / marginTop / offsetHeight）', rSrc.indexOf('applyMultiRowGap') < 0 && rSrc.indexOf('ROW_GAP_') < 0 && rSrc.indexOf('marginTop') < 0 && rSrc.indexOf('margin-top') < 0 && rSrc.indexOf('offsetHeight') < 0, JSON.stringify([rSrc.indexOf('applyMultiRowGap'), rSrc.indexOf('ROW_GAP_'), rSrc.indexOf('marginTop'), rSrc.indexOf('offsetHeight')]));
  t('C6 多句组渲染保留（collectGroupTracks 与 earliestStart 仍在，不回退到单句组）', rSrc.indexOf('collectGroupTracks(units)') >= 0 && rSrc.indexOf('posMs < earliestStart') >= 0 && rSrc.indexOf('const unit = units[idx];') < 0);
  t('C6 DOM 构建与 appendChild 顺序保留（先建节点再逐个 append，最后滚动测量）', rSrc.indexOf('const nodes = rows.map((row) => {') >= 0 && rSrc.indexOf('for (const node of nodes) els.lines.appendChild(node);') >= 0 && rSrc.indexOf('appendChild(node);') < rSrc.indexOf('  applyLyricScroll();\n}'));
  setPos(2000);
  await delay(300);

  /* ---------------- C7. 需求 A 六场景（v1.5.5：主副行序、到期升主、纯 CSS 流式排版） ---------------- */
  const readRowInfo = () => floatWindow.webContents.executeJavaScript(
    "(function(){var box=document.getElementById('lyricLines');var bb=box.getBoundingClientRect();" +
      "var rows=Array.prototype.slice.call(box.querySelectorAll('.lyric-row')).map(function(x){var b=x.getBoundingClientRect();var cs=getComputedStyle(x);return {cls:x.className,text:(x.querySelector('.lyric-text')||{}).textContent,top:Math.round(b.top*10)/10,bottom:Math.round(b.bottom*10)/10,h:Math.round(b.height*10)/10,left:Math.round(b.left*10)/10,fs:cs.fontSize,fw:cs.fontWeight,lh:cs.lineHeight,color:cs.color,jc:cs.justifyContent,pos:cs.position,inlineMt:x.style.marginTop||'',inlineTr:x.style.transform||'',inlinePos:x.style.position||'',inlineLeft:x.style.left||''};});" +
      "return {boxTop:Math.round(bb.top*10)/10,boxBottom:Math.round(bb.bottom*10)/10,rows:rows};})()"
  );
  const rowsDesc = (g) => JSON.stringify(g.rows.map((r) => [r.text, r.cls, r.top, r.bottom, r.fs]));
  const infoOf = (g, kw) => g.rows.find((r) => String(r.text).indexOf(kw) >= 0) || null;
  async function showUnits(units, pos) {
    setPos(pos);
    await delay(260);
    floatWindow.webContents.send('lyrics:update', { mode: 'manual', units });
    await delay(900);
    return readRowInfo();
  }

  // ① 仅主音轨：单独高亮大字
  const g1a = await showUnits([{ startMs: 2000, mainTrack: { text: '仅主一行', startMs: 2000, endMs: 6000, endExplicit: true }, subTracks: [] }], 3000);
  const r1a = g1a.rows[0] || {};
  t('C7① 仅主音轨时渲染一行', g1a.rows.length === 1, rowsDesc(g1a));
  t('C7① 仅主音轨：main+active、24px/700、纯白单独高亮', r1a.cls.indexOf('main') >= 0 && r1a.cls.indexOf('active') >= 0 && r1a.fs === '24px' && r1a.fw === '700' && r1a.color === 'rgb(255, 255, 255)', JSON.stringify([r1a.cls, r1a.fs, r1a.fw, r1a.color]));

  // ② 仅副音轨：单独展示并自动升为主高亮大字
  const g2a = await showUnits([{ startMs: 2000, mainTrack: null, subTracks: [{ text: '仅副一行', startMs: 2000, endMs: 6000 }] }], 3000);
  const r2a = g2a.rows[0] || {};
  t('C7② 仅副音轨时渲染一行', g2a.rows.length === 1, rowsDesc(g2a));
  t('C7② 仅副音轨：sub+active+as-main，但保持副音轨自身 17px 仅文字高亮（v1.5.6 不再升主大字）', r2a.cls.indexOf('sub') >= 0 && r2a.cls.indexOf('active') >= 0 && r2a.cls.indexOf('as-main') >= 0 && r2a.fs === '17px' && r2a.fw === '400' && r2a.color === 'rgb(255, 255, 255)', JSON.stringify([r2a.cls, r2a.fs, r2a.fw, r2a.color]));

  // ③ 主副时间重叠：故意把副音轨句组排在数组前面，验证主行仍排上方
  const g3a = await showUnits(
    [
      { startMs: 2000, mainTrack: null, subTracks: [{ text: '重叠副行', startMs: 2000, endMs: 6000 }] },
      { startMs: 2000, mainTrack: { text: '重叠主行', startMs: 2000, endMs: 6000, endExplicit: true }, subTracks: [] },
    ],
    3000
  );
  const r3m = infoOf(g3a, '重叠主行') || {};
  const r3s = infoOf(g3a, '重叠副行') || {};
  t('C7③ 主副重叠时两行都渲染（行数=2）', g3a.rows.length === 2, rowsDesc(g3a));
  t('C7③ 主行排在副行之前（DOM 顺序即上下顺序，主在上）', g3a.rows[0] === undefined ? false : String(g3a.rows[0].text).indexOf('重叠主行') >= 0 && g3a.rows[0].top < g3a.rows[1].top, rowsDesc(g3a));
  t('C7③ 主行高亮大字（24px 纯白）、副行淡色 17px 且不带 as-main', r3m.fs === '24px' && r3m.color === 'rgb(255, 255, 255)' && r3s.fs === '17px' && r3s.cls.indexOf('as-main') < 0 && r3s.color !== r3m.color, JSON.stringify([r3m.cls, r3m.fs, r3m.color, r3s.cls, r3s.fs, r3s.color]));
  const gap3 = r3s.top !== undefined ? Math.round((r3s.top - r3m.bottom) * 10) / 10 : -1;
  t('C7③ 两行之间只有 CSS 的 gap: 3px 自然间隔（无 JS 拉开）', Math.abs(gap3 - 3) <= 0.5, 'gap=' + gap3 + ' ' + rowsDesc(g3a));
  t('C7③ 两行都是普通 flex 子元素（computed position=static，行内无 margin/transform/left）', g3a.rows.every((r) => r.pos === 'static' && r.inlineMt === '' && r.inlineTr === '' && r.inlinePos === '' && r.inlineLeft === ''), JSON.stringify(g3a.rows.map((r) => [r.text, r.pos, r.inlineMt, r.inlineTr, r.inlinePos, r.inlineLeft])));
  t('C7③ 两行矩形不相交且完整落在歌词区内', g3a.rows.length === 2 && r3s.top >= r3m.bottom - 0.5 && g3a.rows.every((r) => r.top >= g3a.boxTop - 0.6 && r.bottom <= g3a.boxBottom + 0.6), JSON.stringify([g3a.boxTop, g3a.boxBottom]) + ' ' + rowsDesc(g3a));

  // ④ 主时间到期、副仍在有效期：主行消失，副单独展示并自动升为主高亮大字
  const subOutlast = [{ startMs: 2000, mainTrack: { text: '到期主行', startMs: 2000, endMs: 4000, endExplicit: true }, subTracks: [{ text: '仍在副行', startMs: 2000, endMs: 8000 }] }];
  const g4b = await showUnits(subOutlast, 3000);
  t('C7④ 主未到期时主副两行都在（对照）', g4b.rows.length === 2 && String(g4b.rows[0].text).indexOf('到期主行') >= 0, rowsDesc(g4b));
  const g4a = await showUnits(subOutlast, 6000);
  const r4 = g4a.rows[0] || {};
  t('C7④ 主音轨到期后主行移除（不再保留淡化行，行数=1）', g4a.rows.length === 1, rowsDesc(g4a));
  t('C7④ 剩余副音轨单独展示：保持自身 17px、仅文字颜色高亮（v1.5.6 不放大）', String(r4.text).indexOf('仍在副行') >= 0 && r4.cls.indexOf('as-main') >= 0 && r4.fs === '17px' && r4.color === 'rgb(255, 255, 255)', JSON.stringify([r4.cls, r4.fs, r4.lh, r4.color]));
  t('C7④ 到期主行文本不在 DOM 中', !g4a.rows.some((r) => String(r.text).indexOf('到期主行') >= 0), rowsDesc(g4a));

  // ⑤ 一键切换主副显示格式：同一批文本互换主副标记后，渲染的行序与字号同步互换
  const g5a = await showUnits([{ startMs: 2000, mainTrack: { text: '甲', startMs: 2000, endMs: 6000, endExplicit: true }, subTracks: [{ text: '乙', startMs: 2000, endMs: 6000 }] }], 3000);
  const g5b = await showUnits([{ startMs: 2000, mainTrack: { text: '乙', startMs: 2000, endMs: 6000, endExplicit: true }, subTracks: [{ text: '甲', startMs: 2000, endMs: 6000 }] }], 3000);
  const r5aTop = g5a.rows[0] || {};
  const r5bTop = g5b.rows[0] || {};
  t('C7⑤ 切换前甲为主（在上、24px），乙为副（在下、17px）', String(r5aTop.text) === '甲' && r5aTop.fs === '24px' && (g5a.rows[1] || {}).fs === '17px', rowsDesc(g5a));
  t('C7⑤ 切换后行序与字号同步互换（乙在上 24px、甲在下 17px）', String(r5bTop.text) === '乙' && r5bTop.fs === '24px' && (g5b.rows[1] || {}).fs === '17px', rowsDesc(g5b));

  // ⑥ 单行歌词位置与原始基线一致、无跳动
  const g6a = await showUnits([{ startMs: 2000, mainTrack: { text: '基线单行', startMs: 2000, endMs: 6000, endExplicit: true }, subTracks: [] }], 3000);
  const r6 = g6a.rows[0] || {};
  const center6 = r6.top !== undefined ? Math.round(((r6.top + r6.bottom) / 2 - (g6a.boxTop + g6a.boxBottom) / 2) * 10) / 10 : 999;
  t('C7⑥ 单行位置与基线逐像素一致（top=89.9 / bottom=118.7）', Math.abs(r6.top - 89.9) <= 0.6 && Math.abs(r6.bottom - 118.7) <= 0.6, JSON.stringify([r6.top, r6.bottom]));
  t('C7⑥ 单行仍在歌词区内垂直居中且行内无任何样式（无跳动）', Math.abs(center6) <= 0.6 && r6.inlineMt === '' && r6.inlineTr === '' && r6.inlinePos === '', 'centerDiff=' + center6);

  // 静态核对：JS 层不再有任何间距/定位干预，副行无特殊贴近定位
  t('C7 静态：行序由 orderTracksByStartRole 定序（主前副后）', rSrc.indexOf('function orderTracksByStartRole(tracks)') >= 0 && rSrc.indexOf('orderTracksByStartRole(collectGroupTracks(units))') >= 0);
  t('C7 静态：有有效行时只渲染有效行（不再注入到期主音轨淡化行）', rSrc.indexOf('rows = activeRows;') >= 0 && rSrc.indexOf('rows = explicitPastMain ? [explicitPastMain, ...activeRows] : activeRows;') < 0);
  t('C7 静态：无动态间距/高度测量残留（applyMultiRowGap / ROW_GAP / marginTop / offsetHeight / clientHeight）', rSrc.indexOf('applyMultiRowGap') < 0 && rSrc.indexOf('ROW_GAP_') < 0 && rSrc.indexOf('marginTop') < 0 && rSrc.indexOf('offsetHeight') < 0 && rSrc.indexOf('clientHeight') < 0);
  t('C7 静态：JS 不对歌词行写 position / left / transform 定位', rSrc.indexOf('.style.position') < 0 && rSrc.indexOf('.style.left') < 0 && rSrc.indexOf('.style.transform') < 0 && rSrc.indexOf('translate(') < 0);
  function cssBlock(src, sel) {
    const i = src.indexOf(sel + ' {');
    if (i < 0) return null;
    const j = src.indexOf('}', i);
    return src.slice(i, j + 1);
  }
  const blocks = ['.lyric-row', '.lyric-row.main', '.lyric-row.main.active', '.lyric-row.sub', '.lyric-row.sub.active', '.lyric-row.sub.active.as-main', '.lyric-row.future', '.lyric-row.past'].map((sel) => ({ sel, body: cssBlock(cssSrc, sel) }));
  const badBlock = blocks.filter((b) => !b.body || b.body.indexOf('position:') >= 0 || b.body.indexOf('transform:') >= 0 || b.body.indexOf(': -') >= 0);
  t('C7 静态：style.css 中 8 条 .lyric-row 系列规则均为普通 flex 子元素（无 position / transform / 负 margin）', badBlock.length === 0, badBlock.map((b) => b.sel).join(','));
  t('C7 静态：歌词容器仍为 flex 列 + gap: 3px（排版交给 CSS）', cssSrc.indexOf('flex-direction: column;') >= 0 && cssSrc.indexOf('gap: 3px;') >= 0);
  t('C7 保留：提示条 .notice-bar 的 absolute 定位未被误删（阶段 3-3 原有功能）', (cssBlock(cssSrc, '.notice-bar') || '').indexOf('position: absolute;') >= 0);
  const trackBlock = cssBlock(cssSrc, '.lyric-scroll-track') || '';
  const kfIdx = cssSrc.indexOf('@keyframes lyric-marquee');
  const kfBlock = kfIdx >= 0 ? cssSrc.slice(kfIdx, cssSrc.indexOf('}', cssSrc.indexOf('translateX(-50%)', kfIdx))) : '';
  t('C7 保留：超长句滚动轨道动画与滚动时长变量未被牵连（animation + keyframes translateX + --scroll-duration）', rSrc.indexOf("'--scroll-duration'") >= 0 && trackBlock.indexOf('lyric-marquee') >= 0 && kfBlock.indexOf('translateX(-50%)') >= 0, JSON.stringify([trackBlock.indexOf('lyric-marquee'), kfBlock.indexOf('translateX(-50%)')]));
  setPos(2000);
  await delay(300);

  /* ---------------- C8. v1.5.6 副音轨样式规则（统一靠左、副字号 17px、高亮不放大） ---------------- */
  {
    // 用例① 主副重叠：主在上靠左大字高亮，副在下靠左且字号比主小
    const c8a = await showUnits(
      [
        { startMs: 2000, mainTrack: null, subTracks: [{ text: '副行靠左', startMs: 2000, endMs: 6000 }] },
        { startMs: 2000, mainTrack: { text: '主行靠左', startMs: 2000, endMs: 6000, endExplicit: true }, subTracks: [] },
      ],
      3000
    );
    const c8m = infoOf(c8a, '主行靠左') || {};
    const c8s = infoOf(c8a, '副行靠左') || {};
    const fsM = parseFloat(c8m.fs);
    const fsS = parseFloat(c8s.fs);
    t('C8① 主副共存两行都在且主在上', c8a.rows.length === 2 && String(c8a.rows[0].text).indexOf('主行靠左') >= 0 && c8a.rows[0].top < c8a.rows[1].top, rowsDesc(c8a));
    t('C8① 主 24px、副 17px，副字号严格小于主（要求 2 字号基准）', fsM === 24 && fsS === 17 && fsS < fsM, JSON.stringify([c8m.fs, c8s.fs]));
    t('C8① 主副 computed justify-content 均为 flex-start（统一左对齐，要求 1）', c8m.jc === 'flex-start' && c8s.jc === 'flex-start', JSON.stringify([c8m.jc, c8s.jc]));
    t('C8① 主副文本左边缘对齐（同一 x 起点，容差 0.6px）', Math.abs(c8m.left - c8s.left) <= 0.6, 'mainLeft=' + c8m.left + ' subLeft=' + c8s.left);
    t('C8① 主行纯白高亮、副行淡色（共存时副行不抢高亮）', c8m.color === 'rgb(255, 255, 255)' && c8s.color !== c8m.color && String(c8s.cls).indexOf('as-main') < 0, JSON.stringify([c8m.color, c8s.color, c8s.cls]));
    t('C8① 两行行内无任何样式注入（纯 CSS 流式排版，要求 4）', c8a.rows.every((r) => r.pos === 'static' && r.inlineMt === '' && r.inlineTr === '' && r.inlinePos === '' && r.inlineLeft === ''), JSON.stringify(c8a.rows.map((r) => [r.text, r.pos, r.inlineMt, r.inlineTr, r.inlinePos, r.inlineLeft])));
    t('C8① 两行净间距仍为 CSS gap 3px', Math.round((c8s.top - c8m.bottom) * 10) / 10 === 3 || Math.abs(c8s.top - c8m.bottom - 3) <= 0.5, 'gap=' + (Math.round((c8s.top - c8m.bottom) * 10) / 10));

    // 用例② 主播放完毕副继续：副字号 / 行高 / 对齐 / 宽度不变，仅文字颜色高亮
    const c8Units = [{ startMs: 2000, mainTrack: { text: '主将结束', startMs: 2000, endMs: 4000, endExplicit: true }, subTracks: [{ text: '副继续', startMs: 2000, endMs: 8000 }] }];
    const c8b1 = await showUnits(c8Units, 3000);
    const sub1 = infoOf(c8b1, '副继续') || {};
    const main1 = infoOf(c8b1, '主将结束') || {};
    const c8b2 = await showUnits(c8Units, 6000);
    const sub2 = c8b2.rows[0] || {};
    t('C8② 主结束后仅剩副行（行数=1，主行不在 DOM）', c8b2.rows.length === 1 && String(sub2.text).indexOf('副继续') >= 0 && !c8b2.rows.some((r) => String(r.text).indexOf('主将结束') >= 0), rowsDesc(c8b2));
    t('C8② 副行字号不变（17px → 17px，未放大为主音轨大字）', sub1.fs === '17px' && sub2.fs === '17px' && sub1.fs === sub2.fs, JSON.stringify([sub1.fs, sub2.fs]));
    t('C8② 副行字重、行高与矩形高度不变（排版未变，不放大）', sub1.fw === sub2.fw && sub1.lh === sub2.lh && Math.abs(sub1.h - sub2.h) <= 0.2, JSON.stringify([[sub1.fw, sub1.lh, sub1.h], [sub2.fw, sub2.lh, sub2.h]]));
    t('C8② 副行对齐方式不变且左边缘不跳动', sub1.jc === 'flex-start' && sub2.jc === 'flex-start' && Math.abs(sub1.left - sub2.left) <= 0.2, JSON.stringify([[sub1.jc, sub1.left], [sub2.jc, sub2.left]]));
    t('C8② 仅文字颜色变化（淡色 → 纯白高亮）', sub1.color !== 'rgb(255, 255, 255)' && sub2.color === 'rgb(255, 255, 255)', JSON.stringify([sub1.color, sub2.color]));
    t('C8② 副行类名保持 sub + active + as-main（高亮标记不变，仅样式语义变化）', sub2.cls.indexOf('sub') >= 0 && sub2.cls.indexOf('active') >= 0 && sub2.cls.indexOf('as-main') >= 0 && String(sub1.cls).indexOf('as-main') < 0, JSON.stringify([sub1.cls, sub2.cls]));
    const expectShift = Math.round((((main1.h || 28.8) + 3) / 2) * 10) / 10;
    const actualShift = Math.round((sub1.top - sub2.top) * 10) / 10;
    t('C8② 副行上移量恰等于 (主行高+gap)/2（硬证：位移来自 flex 居中重排，非字号或样式变化）', sub2.top < sub1.top && Math.abs(actualShift - expectShift) <= 0.6, 'expect=' + expectShift + ' actual=' + actualShift);

    // 用例③ 仅有副音轨：字号不变、高亮显示，不切换为主样式
    const c8c = await showUnits([{ startMs: 2000, mainTrack: null, subTracks: [{ text: '只有副', startMs: 2000, endMs: 6000 }] }], 3000);
    const c8cr = c8c.rows[0] || {};
    t('C8③ 仅副音轨保持 17px / 400 字重，不升为主音轨大字', c8c.rows.length === 1 && c8cr.fs === '17px' && c8cr.fw === '400', JSON.stringify([c8cr.cls, c8cr.fs, c8cr.fw, c8cr.lh]));
    t('C8③ 仅副音轨文字高亮为纯白且靠左', c8cr.color === 'rgb(255, 255, 255)' && c8cr.jc === 'flex-start', JSON.stringify([c8cr.color, c8cr.jc]));
    t('C8③ 仅副音轨行高与共存时一致（21.25px，无跳动来源）', Math.abs(parseFloat(c8cr.lh) - 21.25) <= 0.6, 'lh=' + c8cr.lh);

    // 用例④ 仅有主音轨：维持原有 24px 高亮，基线位置不变
    const c8d = await showUnits([{ startMs: 2000, mainTrack: { text: '只有主', startMs: 2000, endMs: 6000, endExplicit: true }, subTracks: [] }], 3000);
    const c8dr = c8d.rows[0] || {};
    t('C8④ 仅主音轨维持 24px / 700 / 纯白高亮且靠左', c8d.rows.length === 1 && c8dr.fs === '24px' && c8dr.fw === '700' && c8dr.color === 'rgb(255, 255, 255)' && c8dr.jc === 'flex-start', JSON.stringify([c8dr.cls, c8dr.fs, c8dr.fw, c8dr.color, c8dr.jc]));
    t('C8④ 仅主音轨单行位置与既有基线逐像素一致（top=89.9 / bottom=118.7）', Math.abs(c8dr.top - 89.9) <= 0.6 && Math.abs(c8dr.bottom - 118.7) <= 0.6, JSON.stringify([c8dr.top, c8dr.bottom]));

    // 用例⑤ 一键切换主副格式后行序与字号同步互换，两行仍统一靠左
    const c8e1 = await showUnits(
      [
        { startMs: 2000, mainTrack: { text: '丙主', startMs: 2000, endMs: 6000, endExplicit: true }, subTracks: [] },
        { startMs: 2000, mainTrack: null, subTracks: [{ text: '丁副', startMs: 2000, endMs: 6000 }] },
      ],
      3000
    );
    const c8e2 = await showUnits(
      [
        { startMs: 2000, mainTrack: null, subTracks: [{ text: '丙主', startMs: 2000, endMs: 6000 }] },
        { startMs: 2000, mainTrack: { text: '丁副', startMs: 2000, endMs: 6000, endExplicit: true }, subTracks: [] },
      ],
      3000
    );
    const e1m = infoOf(c8e1, '丙主') || {};
    const e1s = infoOf(c8e1, '丁副') || {};
    const e2m = infoOf(c8e2, '丁副') || {};
    const e2s = infoOf(c8e2, '丙主') || {};
    t('C8⑤ 切换前两行都在、主在上、字号 24/17 且左边缘对齐', c8e1.rows.length === 2 && e1m.fs === '24px' && e1s.fs === '17px' && Math.abs(e1m.left - e1s.left) <= 0.6, rowsDesc(c8e1));
    t('C8⑤ 切换后行序与字号同步互换（丁为主在上 24px、丙为副在下 17px）', c8e2.rows.length === 2 && String(c8e2.rows[0].text).indexOf('丁副') >= 0 && e2m.fs === '24px' && e2m.top < e2s.top && e2s.fs === '17px', rowsDesc(c8e2));
    t('C8⑤ 切换后两行仍统一靠左、行内无样式注入', [e2m, e2s].every((r) => r.jc === 'flex-start' && r.pos === 'static' && r.inlineMt === '' && r.inlineTr === ''), JSON.stringify([[e2m.jc, e2m.pos], [e2s.jc, e2s.pos]]));
    t('C8⑤ 切换前后副行字号恒为 17px（不存在被顶高为 24px 的窗口）', e1s.fs === '17px' && e2s.fs === '17px', JSON.stringify([e1s.fs, e2s.fs]));

    // 用例⑥ 一主两副三行共存：全部渲染、主仍在上、不相交不溢出、统一靠左
    const c8f = await showUnits(
      [
        { startMs: 2000, mainTrack: null, subTracks: [{ text: '副一', startMs: 2000, endMs: 6000 }, { text: '副二', startMs: 2000, endMs: 6000 }] },
        { startMs: 2000, mainTrack: { text: '主行', startMs: 2000, endMs: 6000, endExplicit: true }, subTracks: [] },
      ],
      3000
    );
    t('C8⑥ 一主两副三行全部渲染且主行仍在上', c8f.rows.length === 3 && String(c8f.rows[0].text).indexOf('主行') >= 0, rowsDesc(c8f));
    t('C8⑥ 三行两两不相交且完整落在歌词区内（副字号调大后仍不溢出）', c8f.rows.every((r, i) => r.top >= c8f.boxTop - 0.6 && r.bottom <= c8f.boxBottom + 0.6 && (i === 0 || r.top >= c8f.rows[i - 1].bottom - 0.5)), JSON.stringify([c8f.boxTop, c8f.boxBottom]) + ' ' + rowsDesc(c8f));
    t('C8⑥ 三行左边缘一致（统一靠左）', c8f.rows.every((r) => Math.abs(r.left - c8f.rows[0].left) <= 0.6), JSON.stringify(c8f.rows.map((r) => r.left)));
    t('C8⑥ 主行 24px 高亮、两副行 17px 且都不带 as-main', (infoOf(c8f, '主行') || {}).fs === '24px' && ['副一', '副二'].every((k) => { const r = infoOf(c8f, k) || {}; return r.fs === '17px' && String(r.cls).indexOf('as-main') < 0; }), rowsDesc(c8f));

    // 静态：CSS 语义与本版禁止项
    const subBlock = cssBlock(cssSrc, '.lyric-row.sub') || '';
    const asMainBlock = cssBlock(cssSrc, '.lyric-row.sub.active.as-main') || '';
    const mainBlock = cssBlock(cssSrc, '.lyric-row.main') || '';
    t('C8 静态：副音轨规则含 font-size: 17px 与 justify-content: flex-start', subBlock.indexOf('font-size: 17px;') >= 0 && subBlock.indexOf('justify-content: flex-start;') >= 0 && subBlock.indexOf('font-size: 11px;') < 0, subBlock.replace(/\s+/g, ' '));
    t('C8 静态：as-main 规则只改文字颜色，不含字号/字重/行高/对齐/描边/投影', asMainBlock.indexOf('color:') >= 0 && asMainBlock.indexOf('font-size') < 0 && asMainBlock.indexOf('font-weight') < 0 && asMainBlock.indexOf('line-height') < 0 && asMainBlock.indexOf('justify-content') < 0 && asMainBlock.indexOf('text-stroke') < 0 && asMainBlock.indexOf('text-shadow') < 0, asMainBlock.replace(/\s+/g, ' '));
    t('C8 静态：主音轨规则仍为 24px / 700 / flex-start（本版未改主行）', mainBlock.indexOf('font-size: 24px;') >= 0 && mainBlock.indexOf('font-weight: 700;') >= 0 && mainBlock.indexOf('justify-content: flex-start;') >= 0, mainBlock.replace(/\s+/g, ' '));
    t('C8 静态：副音轨相关三条规则无绝对定位 / transform / 负 margin', ['.lyric-row.sub', '.lyric-row.sub.active', '.lyric-row.sub.active.as-main'].every((s) => { const b = cssBlock(cssSrc, s) || ''; return b.indexOf('position:') < 0 && b.indexOf('transform:') < 0 && b.indexOf(': -') < 0; }));
    t('C8 静态：渲染层仍无任何 JS 间距与定位代码（本版只改 CSS）', rSrc.indexOf('applyMultiRowGap') < 0 && rSrc.indexOf('ROW_GAP_') < 0 && rSrc.indexOf('marginTop') < 0 && rSrc.indexOf('offsetHeight') < 0 && rSrc.indexOf('clientHeight') < 0 && rSrc.indexOf('.style.position') < 0 && rSrc.indexOf('.style.transform') < 0);
    t('C8 静态：主副排序与时间判定逻辑未被本版改动', rSrc.indexOf('function orderTracksByStartRole(tracks)') >= 0 && rSrc.indexOf('orderTracksByStartRole(collectGroupTracks(units))') >= 0 && rSrc.indexOf('rows = activeRows;') >= 0 && rSrc.indexOf('function trackState(track, posMs)') >= 0);
  }

  const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const sizeMatch = mainSrc.match(/WINDOW_WIDTH = (\d+)[\s\S]{0,120}WINDOW_HEIGHT = (\d+)/);
  t('C4 悬浮窗尺寸常量仍为 430x190（本次未动渲染层几何）', !!sizeMatch && sizeMatch[1] === '430' && sizeMatch[2] === '190', sizeMatch ? sizeMatch[1] + 'x' + sizeMatch[2] : '未匹配');

  /* ---------------- D. 持久性（下次打开沿用） ---------------- */
  cache.save(TRACK, { mode: 'manual', units: parseRes.units, source: 'selftest3' });
  const again = new LyricsCache(tempUserData).load(TRACK);
  const againUnits = (again && again.lyrics && again.lyrics.units) || [];
  t('D 重新读取缓存后「副二」仍是主音轨（持久保存）', !!unitOf(againUnits, '副二') && unitOf(againUnits, '副二').where === 'main', JSON.stringify((unitOf(againUnits, '副二') || {}).row));
  t('D 重读后「主二」仍为主音轨（持久结果同样未牵连其他行）', !!unitOf(againUnits, '主二') && unitOf(againUnits, '主二').where === 'main', JSON.stringify((unitOf(againUnits, '主二') || {}).row));
  t('D 重读后「副一」「副三」仍为副音轨（未被联动改动）', !!unitOf(againUnits, '副一') && unitOf(againUnits, '副一').where === 'sub' && !!unitOf(againUnits, '副三') && unitOf(againUnits, '副三').where === 'sub', JSON.stringify(againUnits.map((u) => (u.mainTrack ? u.mainTrack.text : '-') + '/' + (u.subTracks || []).map((s) => s.text).join('+'))));
  const win2 = new BrowserWindow({
    width: 640,
    height: 560,
    show: false,
    webPreferences: { preload: path.join(ROOT, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  await win2.loadFile(path.join(ROOT, 'renderer', 'cache-edit.html'));
  await delay(400);
  win2.webContents.send('cache-edit:data', { title: TRACK.title, artist: TRACK.artist, units: againUnits });
  await delay(600);
  const reloadRoles = await win2.webContents.executeJavaScript(
    "(function(){return Array.prototype.slice.call(document.querySelectorAll('.edit-row')).map(function(r){return (r.querySelector('.edit-role')||{}).textContent + ':' + (r.querySelector('.edit-text')||{}).value;});})()"
  );
  t('D 重开编辑面板标记保持不变（副二显示为主）', reloadRoles.some((x) => String(x).indexOf('主:副二') === 0), JSON.stringify(reloadRoles));
  if (!win.isDestroyed()) win.destroy();
  if (!win2.isDestroyed()) win2.destroy();
  await delay(300);

  const realUserDir = path.join(process.env.APPDATA || '', 'desktop-float-lyrics');
  const realFiles = fs.existsSync(realUserDir) ? fs.readdirSync(realUserDir).length : -1;
  lines.push('  真实 userData 文件数（只读核对，未写入）=' + realFiles);
  lines.push('  本次测试 userData=' + tempUserData);
}

app.whenReady().then(() => {
  runAll()
    .then(() => {
      flush();
      app.exit(fail ? 1 : 0);
    })
    .catch((err) => {
      fail++;
      lines.push('  [STOP] 用例异常中断：' + (err && err.stack ? String(err.stack).split('\n')[0] : String(err)));
      flush();
      app.exit(1);
    });
});
