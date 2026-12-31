'use strict';

/**
 * v1.8.0 验证：歌词编辑窗「导入 / 修正片段」、识别预览行序号、标题栏最小化
 *
 * A. cache-edit（修改歌词界面）
 *    A1 初始渲染行数与徽标
 *    A2 parseStandardText 解析标准格式（主/副、结束可选、空行分组）
 *    A3 非法行逐行报错并带行号
 *    A4 空文本拒绝（没有可导入的歌词行）
 *    A5 serialize → parse 往返一致
 *    A6 点「导入」追加：原行零改动、行数增加、textarea 清空、提示正确
 *    A7 导入非法文本：报错且列表不变
 *    A8 空导入框提示
 *    A9 确认提交沿用手改后的序列化结果
 * B. prompt（识别预览窗）
 *    B1 行首序号 ①②③
 *    B2 删行后序号连续重排
 *    B3 序号边界 1/20/21/36/51
 *    B4 最小化按钮存在、点击回传 prompt:minimize
 *    B5 最小化真实行为：skipTaskbar 临时放开 + minimize + restore
 *
 * 运行（需清除全局 ELECTRON_RUN_AS_NODE）：
 *   env -u ELECTRON_RUN_AS_NODE ./node_modules/electron/dist/electron.exe scripts/verify-ui-180.js
 */

const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-ui180-userdata-'));
const tempWork = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-ui180-'));
app.setPath('userData', tempUserData);
app.commandLine.appendSwitch('disable-gpu');

let pass = 0;
let fail = 0;
const received = { cacheSave: [], minimize: 0, confirm: [], submit: [] };

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function scenario(name, fn) {
  try {
    await fn();
    pass++;
    console.log(`  \u2713 ${name}`);
  } catch (err) {
    fail++;
    console.log(`  \u2717 ${name}\n      ${err && err.message ? err.message : err}`);
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function writeTestPreload() {
  const file = path.join(tempWork, 'test-preload.js');
  const code = [
    "const { contextBridge, ipcRenderer } = require('electron');",
    'const cacheDataH = [];',
    'const cacheSaveH = [];',
    'const promptDataH = [];',
    'const importResH = [];',
    "ipcRenderer.on('cache-edit:data', (_e, d) => { cacheDataH.forEach((f) => f(d)); });",
    "ipcRenderer.on('cache-edit:save-result', (_e, r) => { cacheSaveH.forEach((f) => f(r)); });",
    "ipcRenderer.on('prompt:data', (_e, d) => { promptDataH.forEach((f) => f(d)); });",
    "ipcRenderer.on('prompt:import-result', (_e, r) => { importResH.forEach((f) => f(r)); });",
    "contextBridge.exposeInMainWorld('lyricsAPI', {",
    '  cacheEdit: {',
    '    onData(cb) { cacheDataH.push(cb); },',
    '    onSaveResult(cb) { cacheSaveH.push(cb); },',
    '    ready() { ipcRenderer.send("test:cache-ready"); },',
    '    save(t) { ipcRenderer.send("test:cache-save", String(t || "")); },',
    '    close() { ipcRenderer.send("test:cache-close"); },',
    '  },',
    '  prompt: {',
    '    onData(cb) { promptDataH.push(cb); },',
    '    onImportResult(cb) { importResH.push(cb); },',
    '    ready() { ipcRenderer.send("test:prompt-ready"); },',
    '    confirm(v) { ipcRenderer.send("test:confirm", String(v)); },',
    '    submitImport(t) { ipcRenderer.send("test:submit", String(t || "")); },',
    '    minimize() { ipcRenderer.send("test:minimize"); },',
    '    close() { ipcRenderer.send("test:close"); },',
    '  },',
    '  cache: { has: () => Promise.resolve({ ok: true, has: true }), list: () => Promise.resolve({ ok: true, entries: [] }), openEdit() {}, close() {} },',
    '});',
    '',
  ].join('\n');
  fs.writeFileSync(file, code, 'utf8');
  return file;
}

function evalIn(win, code) {
  return win.webContents.executeJavaScript(code, true);
}

const BASE_UNITS = [
  { mainTrack: { startMs: 1000, text: '甲' }, subTracks: [{ startMs: 500, endMs: 2000, text: '和' }] },
  { mainTrack: { startMs: 5000, text: '乙', endExplicit: true, endMs: 7000 } },
];

async function run() {
  const preload = writeTestPreload();

  ipcMain.on('test:cache-save', (_e, text) => received.cacheSave.push(text));
  ipcMain.on('test:minimize', () => {
    received.minimize += 1;
  });
  ipcMain.on('test:confirm', (_e, v) => received.confirm.push(v));
  ipcMain.on('test:submit', (_e, v) => received.submit.push(v));

  /* ---------------- A. cache-edit ---------------- */

  console.log('\nA. 修改歌词界面（cache-edit）');
  const editWin = new BrowserWindow({
    width: 560,
    height: 720,
    show: false,
    frame: false,
    webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  const editErrors = [];
  editWin.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) editErrors.push(message);
  });
  await editWin.loadFile(path.join(ROOT, 'renderer', 'cache-edit.html'));
  await delay(150);
  editWin.webContents.send('cache-edit:data', { title: '测试曲', artist: '测试歌手', units: BASE_UNITS });
  await delay(120);

  await scenario('A1 初始渲染 3 行且行数徽标正确', async () => {
    const r = await evalIn(editWin, `(() => ({
      rows: document.querySelectorAll('.edit-row').length,
      count: document.getElementById('editCount').textContent,
      hasImportBlock: !!document.getElementById('importText') && !!document.getElementById('btnImport'),
    }))()`);
    assert(r.rows === 3, `应为 3 行，实际 ${r.rows}`);
    assert(r.count === '3 行', `徽标应为「3 行」，实际「${r.count}」`);
    assert(r.hasImportBlock, '缺少导入框或导入按钮');
  });

  await scenario('A2 parseStandardText 解析主/副音轨与空行分组', async () => {
    const r = await evalIn(editWin, `(() => {
      const t = '主音轨 [00:00:01.00] 甲 [00:00:03.00]\\n副音轨 [00:00:02.00] 乙 [00:00:04.00]\\n\\n主音轨 [00:00:05.00] 丙';
      const p = parseStandardText(t);
      return {
        n: p.rows.length,
        errs: p.errors.length,
        roles: p.rows.map((x) => x.role),
        starts: p.rows.map((x) => x.startMs),
        ends: p.rows.map((x) => x.endMs),
        texts: p.rows.map((x) => x.text),
        groups: p.rows.map((x) => x.group),
      };
    })()`);
    assert(r.errs === 0, `不应有错误，实际 ${r.errs}: ${JSON.stringify(r)}`);
    assert(r.n === 3, `应解析 3 行，实际 ${r.n}`);
    assert(r.roles.join(',') === 'main,sub,main', `角色应为 main,sub,main，实际 ${r.roles}`);
    assert(r.starts.join(',') === '1000,2000,5000', `起始时间不符：${r.starts}`);
    assert(r.ends.join(',') === '3000,4000,', `结束时间不符（主音轨可空）：${r.ends}`);
    assert(r.texts.join(',') === '甲,乙,丙', `文本不符：${r.texts}`);
    assert(r.groups[0] === r.groups[1] && r.groups[2] > r.groups[0], `空行分组不符：${r.groups}`);
  });

  await scenario('A3 非法行逐行报错并带行号', async () => {
    const r = await evalIn(editWin, `(() => {
      const p = parseStandardText('主音轨 [00:00:01.00] 甲 [00:99:03.00]\\n瞎写一行');
      return { n: p.rows.length, lines: p.errors.map((e) => e.line), msgs: p.errors.map((e) => e.message) };
    })()`);
    assert(r.n === 0, `非法行不应产出有效行，实际 ${r.n}`);
    assert(r.lines.join(',') === '1,2', `错误行号应为 1,2，实际 ${r.lines}`);
    assert(r.msgs.some((m) => m.indexOf('结束时间') >= 0), `缺少结束时间类错误：${r.msgs}`);
    assert(r.msgs.some((m) => m.indexOf('无法识别') >= 0), `缺少格式识别错误：${r.msgs}`);
  });

  await scenario('A4 空文本拒绝导入', async () => {
    const r = await evalIn(editWin, `(() => {
      const p = parseStandardText('   \\n  \\n');
      return { n: p.rows.length, msgs: p.errors.map((e) => e.message) };
    })()`);
    assert(r.n === 0, '空文本不应产出行');
    assert(r.msgs.length === 1 && r.msgs[0].indexOf('没有可导入') >= 0, `空文本提示不符：${r.msgs}`);
  });

  await scenario('A5 serialize → parse 往返一致', async () => {
    const r = await evalIn(editWin, `(() => {
      const t = '主音轨 [00:00:01.00] 甲 [00:00:03.00]\\n副音轨 [00:00:02.00] 乙 [00:00:04.00]\\n\\n主音轨 [00:00:05.00] 丙';
      const back = serializeRows(parseStandardText(t).rows);
      return { same: back === t, back };
    })()`);
    assert(r.same, `往返结果不一致：\n${r.back}`);
  });

  await scenario('A6 点「导入」追加且原行零改动', async () => {
    const r = await evalIn(editWin, `(async () => {
      const before = Array.from(document.querySelectorAll('.edit-row .edit-text')).map((i) => i.value);
      const ta = document.getElementById('importText');
      ta.value = '主音轨 [00:00:09.00] 新一 [00:00:11.00]\\n副音轨 [00:00:10.00] 和声二 [00:00:12.00]';
      document.getElementById('btnImport').click();
      await new Promise((res) => setTimeout(res, 80));
      const after = Array.from(document.querySelectorAll('.edit-row .edit-text')).map((i) => i.value);
      return {
        before,
        after,
        hint: document.getElementById('importHint').textContent,
        count: document.getElementById('editCount').textContent,
        textarea: ta.value,
        errors: document.getElementById('editErrors').textContent,
      };
    })()`);
    assert(r.before.length === 3, `导入前行数应为 3，实际 ${r.before.length}`);
    assert(r.after.length === 5, `导入后行数应为 5，实际 ${r.after.length}`);
    assert(r.before.every((v, i) => r.after[i] === v), `原有行被改动：before=${r.before} after=${r.after}`);
    assert(r.after.indexOf('新一') >= 0 && r.after.indexOf('和声二') >= 0, `导入行缺失：${r.after}`);
    assert(r.hint.indexOf('已导入 2 行') >= 0, `导入提示不符：${r.hint}`);
    assert(r.count === '5 行', `导入后徽标应为「5 行」，实际「${r.count}」`);
    assert(r.textarea === '', '导入后应清空 textarea');
    assert(r.errors === '', `导入后不应有错误：${r.errors}`);
  });

  await scenario('A7 导入非法文本：报错且列表不变', async () => {
    const r = await evalIn(editWin, `(async () => {
      const before = document.querySelectorAll('.edit-row').length;
      document.getElementById('importText').value = '主音轨 00:00:01.00 甲';
      document.getElementById('btnImport').click();
      await new Promise((res) => setTimeout(res, 80));
      return {
        before,
        after: document.querySelectorAll('.edit-row').length,
        errors: document.getElementById('editErrors').textContent,
      };
    })()`);
    assert(r.after === r.before, `非法导入不应改变行数：${r.before} → ${r.after}`);
    assert(r.errors.indexOf('第 1 行') >= 0, `应报第 1 行错误：${r.errors}`);
  });

  await scenario('A8 空导入框提示且不动列表', async () => {
    const r = await evalIn(editWin, `(async () => {
      const before = document.querySelectorAll('.edit-row').length;
      document.getElementById('importText').value = '';
      document.getElementById('btnImport').click();
      await new Promise((res) => setTimeout(res, 60));
      return { before, after: document.querySelectorAll('.edit-row').length, hint: document.getElementById('importHint').textContent };
    })()`);
    assert(r.after === r.before, `空导入不应改变行数：${r.before} → ${r.after}`);
    assert(r.hint.indexOf('导入框为空') >= 0, `空导入提示不符：${r.hint}`);
  });

  await scenario('A9 确认提交沿用手改后的序列化结果', async () => {
    received.cacheSave.length = 0;
    const r = await evalIn(editWin, `(async () => {
      const inputs = document.querySelectorAll('.edit-row .edit-text');
      const first = inputs[0];
      first.value = '甲改';
      first.dispatchEvent(new Event('input'));
      document.getElementById('btnConfirm').click();
      await new Promise((res) => setTimeout(res, 80));
      return { errors: document.getElementById('editErrors').textContent };
    })()`);
    await delay(80);
    assert(r.errors === '', `提交不应报错：${r.errors}`);
    assert(received.cacheSave.length === 1, `应回传 1 次保存，实际 ${received.cacheSave.length}`);
    const text = received.cacheSave[0];
    assert(text.indexOf('甲改') >= 0, `保存文本未含手改内容：\n${text}`);
    assert(text.indexOf('新一') >= 0, `保存文本未含导入行：\n${text}`);
  });

  if (editErrors.length) {
    fail++;
    console.log(`  \u2717 A-console 渲染进程 console 报错：${editErrors.join(' | ')}`);
  } else {
    pass++;
    console.log('  \u2713 A-console 无 console 报错');
  }

  /* ---------------- B. prompt ---------------- */

  console.log('\nB. 识别预览窗（prompt）');
  const promptWin = new BrowserWindow({
    width: 1080,
    height: 700,
    show: false,
    frame: false,
    webPreferences: { preload, contextIsolation: true, nodeIntegration: false, sandbox: false },
  });
  const promptErrors = [];
  promptWin.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) promptErrors.push(message);
  });
  await promptWin.loadFile(path.join(ROOT, 'renderer', 'prompt.html'));
  await delay(150);
  const promptData = {
    mode: 'import',
    title: '测试曲',
    artist: '测试歌手',
    asrSentenceCount: 3,
    stdSentenceCount: 3,
    reason: 'test',
    cacheUnits: BASE_UNITS,
  };
  promptWin.webContents.send('prompt:data', promptData);
  await delay(150);

  await scenario('B1 预览行首序号 (1)(2)(3)', async () => {
    const r = await evalIn(promptWin, `(() => ({
      rows: document.querySelectorAll('.prow').length,
      idx: Array.from(document.querySelectorAll('.prow-index')).map((s) => s.textContent),
      role: Array.from(document.querySelectorAll('.prow-role')).map((s) => s.textContent),
    }))()`);
    assert(r.rows === 3, `预览应为 3 行，实际 ${r.rows}`);
    assert(r.idx.join('') === '(1)(2)(3)', `序号应为 (1)(2)(3)，实际 ${r.idx.join('')}`);
    assert(r.role.join('') === '主副主', `角色徽标应为 主副主，实际 ${r.role.join('')}`);
  });

  await scenario('B2 删行后序号连续重排', async () => {
    const r = await evalIn(promptWin, `(async () => {
      const rows = document.querySelectorAll('.prow');
      rows[1].querySelector('.prow-del').click();
      await new Promise((res) => setTimeout(res, 80));
      return {
        rows: document.querySelectorAll('.prow').length,
        idx: Array.from(document.querySelectorAll('.prow-index')).map((s) => s.textContent),
      };
    })()`);
    assert(r.rows === 2, `删行后应为 2 行，实际 ${r.rows}`);
    assert(r.idx.join('') === '(1)(2)', `删行后序号应重排为 (1)(2)，实际 ${r.idx.join('')}`);
  });

  await scenario('B3 序号统一为 (n)：1/20/21/35/36/50/51', async () => {
    const r = await evalIn(promptWin, `(() => [1, 20, 21, 35, 36, 50, 51].map((n) => previewIndexLabel(n)))()`);
    const want = ['(1)', '(20)', '(21)', '(35)', '(36)', '(50)', '(51)'];
    assert(r.join('|') === want.join('|'), `序号边界不符，实际 ${r.join('|')}`);
  });

  await scenario('B4 最小化按钮存在且点击回传 prompt:minimize', async () => {
    received.minimize = 0;
    const r = await evalIn(promptWin, `(async () => {
      const btn = document.getElementById('minBtn');
      const before = { exists: !!btn, text: btn ? btn.textContent : '', title: btn ? btn.getAttribute('title') : '' };
      if (btn) btn.click();
      await new Promise((res) => setTimeout(res, 60));
      return before;
    })()`);
    await delay(80);
    assert(r.exists, '缺少 #minBtn 最小化按钮');
    assert(r.title === '最小化', `按钮 title 应为「最小化」，实际「${r.title}」`);
    assert(received.minimize === 1, `应回传 1 次 prompt:minimize，实际 ${received.minimize}`);
  });

  await scenario('B5 最小化真实行为：skipTaskbar 临时放开 + minimize/restore', async () => {
    const w = new BrowserWindow({
      width: 420,
      height: 200,
      show: false,
      frame: false,
      minimizable: true,
      skipTaskbar: true,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    });
    await w.loadURL('about:blank');
    w.show();
    await delay(200);
    assert(w.isMinimized() === false, '初始不应为最小化');
    // Electron 只提供 setSkipTaskbar(bool)，无读取方法；这里验证调用不抛错且最小化/还原链路正常
    let setOk = true;
    try {
      w.setSkipTaskbar(false);
    } catch (err) {
      setOk = false;
    }
    w.minimize();
    await delay(250);
    const min = w.isMinimized();
    w.restore();
    await delay(250);
    const restored = w.isMinimized();
    let restoreOk = true;
    try {
      w.setSkipTaskbar(true);
    } catch (err) {
      restoreOk = false;
    }
    w.destroy();
    assert(setOk, 'setSkipTaskbar(false) 抛错');
    assert(restoreOk, 'setSkipTaskbar(true) 抛错');
    assert(min === true, `minimize() 后应为最小化，实际 ${min}`);
    assert(restored === false, `restore() 后应取消最小化，实际 ${restored}`);
  });

  if (promptErrors.length) {
    fail++;
    console.log(`  \u2717 B-console 渲染进程 console 报错：${promptErrors.join(' | ')}`);
  } else {
    pass++;
    console.log('  \u2713 B-console 无 console 报错');
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  fs.writeFileSync(path.join(tempWork, 'result.txt'), `${pass}/${fail}\n`, 'utf8');
  console.log(`临时目录：${tempWork}`);
  app.exit(fail ? 1 : 0);
}

app.whenReady().then(run).catch((err) => {
  console.error('运行失败：', err);
  app.exit(2);
});