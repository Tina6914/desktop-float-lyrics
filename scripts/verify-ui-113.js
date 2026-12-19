'use strict';

/**
 * v1.1.3 界面与联动验证（r8 覆盖确认视图 / r9 拖动后即时重绘）
 *
 * 在独立临时 userData 下用 Electron 加载真实 renderer 页面，不启动真实 SMTC 桥、不读写真实 %APPDATA%：
 *   - confirm 视图 save-overwrite 模式：标题 / 问句 / 按钮文案 / 「仅获取歌词」隐藏 / 按钮回传值
 *   - confirm 视图 align 模式回归：原文案与三按钮回传值不变
 *   - 排版完整性：文字不截断、不溢出，元素完整落在 540x250 视口内，无 console error
 *   - 拖动进度条（位置跳变）后当前歌词行在 60ms 内切换，不等 200ms 渲染定时器
 *
 * 运行（需清除全局 ELECTRON_RUN_AS_NODE）：
 *   env -u ELECTRON_RUN_AS_NODE ./node_modules/electron/dist/electron.exe scripts/verify-ui-113.js
 */

const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-ui113-userdata-'));
const tempWork = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-ui113-'));
app.setPath('userData', tempUserData);
app.commandLine.appendSwitch('disable-gpu');

let pass = 0;
let fail = 0;
const shotDir = path.join(tempWork, 'shots');
fs.mkdirSync(shotDir, { recursive: true });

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

/** 写入测试专用 preload：把 prompt 窗口的回传值转成 test:confirm 供主进程捕获 */
function writePromptPreload() {
  const file = path.join(tempWork, 'prompt-preload.js');
  const code = [
    "const { contextBridge, ipcRenderer } = require('electron');",
    'const dataHandlers = [];',
    'const importHandlers = [];',
    "ipcRenderer.on('prompt:data', (_e, d) => { for (const cb of dataHandlers) cb(d); });",
    "ipcRenderer.on('prompt:import-result', (_e, d) => { for (const cb of importHandlers) cb(d); });",
    "contextBridge.exposeInMainWorld('lyricsAPI', {",
    '  prompt: {',
    '    onData(cb) { dataHandlers.push(cb); },',
    '    onImportResult(cb) { importHandlers.push(cb); },',
    '    ready() { ipcRenderer.send("test:ready"); },',
    '    confirm(v) { ipcRenderer.send("test:confirm", typeof v === "string" ? v : String(v)); },',
    '    close() { ipcRenderer.send("test:close"); },',
    '    submitImport(t) { ipcRenderer.send("test:submit", String(t || "")); },',
    '  },',
    '  cache: { has: () => Promise.resolve({ ok: true, has: false }), list: () => Promise.resolve({ ok: true, entries: [] }), openEdit() {}, close() {} },',
    '});',
    '',
  ].join('\n');
  fs.writeFileSync(file, code, 'utf8');
  return file;
}

function evalIn(win, code) {
  return win.webContents.executeJavaScript(code, true);
}

/** 通用排版断言：元素完整可见、不裁切、不溢出视口 */
function layoutProbe(selector) {
  return `(() => {
    const el = document.querySelector('${selector}');
    if (!el) return { missing: true };
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return {
      missing: false,
      visible: r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && el.offsetParent !== null,
      left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom),
      vw: window.innerWidth, vh: window.innerHeight,
      clippedX: el.scrollWidth > el.clientWidth + 1,
      clippedY: el.scrollHeight > el.clientHeight + 1,
      textOverflow: cs.textOverflow,
      whiteSpace: cs.whiteSpace,
      text: (el.textContent || '').trim(),
    };
  })()`;
}

async function main() {
  await app.whenReady();

  const confirmValues = [];
  let readyCount = 0;
  ipcMain.on('test:confirm', (_e, v) => confirmValues.push(v));
  ipcMain.on('test:ready', () => {
    readyCount++;
  });
  ipcMain.on('test:close', () => confirmValues.push('__close__'));

  /* ================= 1. confirm 视图（save-overwrite / align） ================= */
  const PRELOAD = writePromptPreload();
  const pWin = new BrowserWindow({
    width: 540,
    height: 250,
    useContentSize: true,
    show: true,
    frame: false,
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });
  const pErrors = [];
  pWin.webContents.on('console-message', (_e, level, message) => {
    if (level === 3) pErrors.push(message);
  });
  await pWin.loadFile(path.join(ROOT, 'renderer', 'prompt.html'));
  await delay(200);

  console.log('确认弹窗（r8 复用 confirm 视图）');

  const OVERWRITE_DATA = {
    mode: 'confirm',
    confirmKind: 'save-overwrite',
    title: '执念',
    artist: '未知歌手',
    cachedCount: 8,
    newCount: 3,
    source: 'kugou',
  };

  await scenario('save-overwrite：标题 / 问句 / 按钮文案正确，仅两按钮可用', async () => {
    pWin.webContents.send('prompt:data', OVERWRITE_DATA);
    await delay(120);
    const title = await evalIn(pWin, layoutProbe('#windowTitle'));
    const q = await evalIn(pWin, layoutProbe('#confirmQuestion'));
    const no = await evalIn(pWin, layoutProbe('#btnNo'));
    const yes = await evalIn(pWin, layoutProbe('#btnYes'));
    assert(title.text === '是否覆盖已有歌词？', `标题错误：${title.text}`);
    assert(/已有 8 句/.test(q.text) && /识别得到 3 句/.test(q.text), `问句缺少句数对比：${q.text}`);
    assert(no.text === '保留原缓存', `左按钮文案错误：${no.text}`);
    assert(yes.text === '覆盖并保存', `右按钮文案错误：${yes.text}`);
    const lyricsOnlyHidden = await evalIn(
      pWin,
      `(() => getComputedStyle(document.querySelector('#btnLyricsOnly')).display)()`
    );
    assert(lyricsOnlyHidden === 'none', `覆盖确认下「仅获取歌词」应隐藏，实际 display=${lyricsOnlyHidden}`);
    const track = await evalIn(pWin, layoutProbe('#confirmTrack'));
    assert(track.text.includes('执念') && track.text.includes('未知歌手'), `曲目行错误：${track.text}`);
  });

  await scenario('save-overwrite：排版无裁切，全部元素落在 540x250 视口内', async () => {
    for (const sel of ['#confirmQuestion', '#confirmTrack', '#confirmPath', '#btnNo', '#btnYes', '#confirmHint']) {
      const r = await evalIn(pWin, layoutProbe(sel));
      if (r.missing) throw new Error(`元素缺失：${sel}`);
      assert(r.visible, `元素不可见：${sel}`);
      assert(!r.clippedX || sel === '#confirmHint' || sel === '#confirmQuestion', `文字被横向裁切：${sel} ${r.text}`);
      assert(!r.clippedY, `文字被纵向裁切：${sel} ${r.text}`);
      assert(r.left >= -1 && r.right <= r.vw + 1 && r.top >= -1 && r.bottom <= r.vh + 1, `元素溢出视口：${sel} ${JSON.stringify(r)}`);
    }
  });

  await scenario('save-overwrite：点「覆盖并保存」回传 overwrite', async () => {
    confirmValues.length = 0;
    await evalIn(pWin, `document.querySelector('#btnYes').click()`);
    await delay(80);
    assert(confirmValues.length === 1 && confirmValues[0] === 'overwrite', `回传值错误：${JSON.stringify(confirmValues)}`);
  });

  await scenario('save-overwrite：点「保留原缓存」回传 keep', async () => {
    confirmValues.length = 0;
    await evalIn(pWin, `document.querySelector('#btnNo').click()`);
    await delay(80);
    assert(confirmValues.length === 1 && confirmValues[0] === 'keep', `回传值错误：${JSON.stringify(confirmValues)}`);
  });

  await scenario('align 模式回归：原文案与三按钮齐全', async () => {
    pWin.webContents.send('prompt:data', {
      mode: 'confirm',
      title: '另一首歌',
      artist: '某歌手',
      audioPath: 'D:/曲库/另一首歌.mp3',
    });
    await delay(120);
    const title = await evalIn(pWin, layoutProbe('#windowTitle'));
    const q = await evalIn(pWin, layoutProbe('#confirmQuestion'));
    const no = await evalIn(pWin, layoutProbe('#btnNo'));
    const yes = await evalIn(pWin, layoutProbe('#btnYes'));
    const hint = await evalIn(pWin, layoutProbe('#confirmHint'));
    assert(title.text === '生成对齐歌词？', `标题未还原：${title.text}`);
    assert(q.text === '是否为本曲生成对齐歌词？', `问句未还原：${q.text}`);
    assert(no.text === '否' && yes.text === '是', `按钮未还原：${no.text} / ${yes.text}`);
    assert(/仅获取歌词/.test(hint.text), `提示未还原：${hint.text}`);
    const lyricsOnly = await evalIn(pWin, layoutProbe('#btnLyricsOnly'));
    assert(lyricsOnly.visible, 'align 模式下「仅获取歌词」必须可见');
    const path = await evalIn(pWin, layoutProbe('#confirmPath'));
    assert(path.text.includes('另一首歌.mp3'), `路径行错误：${path.text}`);
  });

  await scenario('align 模式回归：三按钮回传 no / lyrics-only / full', async () => {
    confirmValues.length = 0;
    await evalIn(pWin, `document.querySelector('#btnNo').click()`);
    await evalIn(pWin, `document.querySelector('#btnLyricsOnly').click()`);
    await evalIn(pWin, `document.querySelector('#btnYes').click()`);
    await delay(120);
    assert(
      JSON.stringify(confirmValues) === JSON.stringify(['no', 'lyrics-only', 'full']),
      `回传序列错误：${JSON.stringify(confirmValues)}`
    );
  });

  await scenario('prompt 窗口 console 无 error', async () => {
    assert(pErrors.length === 0, `存在控制台错误：${JSON.stringify(pErrors.slice(0, 3))}`);
    assert(readyCount >= 1, 'prompt:ready 未触发，说明页面脚本未跑通');
  });

  await pWin.webContents.capturePage().then((img) => {
    fs.writeFileSync(path.join(shotDir, 'prompt-save-overwrite.png'), img.toPNG());
  });
  pWin.webContents.send('prompt:data', OVERWRITE_DATA);
  await delay(100);
  await pWin.webContents.capturePage().then((img) => {
    fs.writeFileSync(path.join(shotDir, 'prompt-confirm-overwrite.png'), img.toPNG());
  });
  pWin.close();

  /* ================= 2. 悬浮窗：位置跳变后即时切换歌词（r9 渲染链路） ================= */
  const mWin = new BrowserWindow({
    width: 430,
    height: 190,
    useContentSize: true,
    show: true,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'test-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });
  const mErrors = [];
  mWin.webContents.on('console-message', (_e, level, message) => {
    if (level === 3) mErrors.push(message);
  });
  await mWin.loadFile(path.join(ROOT, 'renderer', 'index.html'));
  await delay(250);

  console.log('\n悬浮窗：拖动进度条（位置跳变）后的歌词同步（r9）');

  const UNITS = Array.from({ length: 12 }, (_, i) => ({
    index: i,
    text: `第${i + 1}句歌词`,
    startMs: i * 3000,
    endMs: i * 3000 + 2900,
    charCount: 6,
    matchedChars: 6,
  }));

  function stateAt(positionMs, status, sampleTime) {
    return {
      hasSession: true,
      title: '测试歌曲',
      artist: '测试歌手',
      album: '',
      status,
      positionMs,
      durationMs: 36000,
      sampleTime: sampleTime || Date.now(),
      errorMessage: '',
    };
  }

  const readActive = `(() => {
    const row = document.querySelector('.lyric-row.main.active') || document.querySelector('.lyric-row.main');
    return row ? (row.textContent || '').trim() : '';
  })()`;

  await scenario('位置跳变后 60ms 内切换当前句（不等 200ms 定时器）', async () => {
    mWin.webContents.send('test:state', stateAt(1500, 'playing'));
    mWin.webContents.send('test:lyrics', { mode: 'single', units: UNITS });
    await delay(300);
    const before = await evalIn(mWin, readActive);
    assert(before === '第1句歌词', `初始当前句应为第 1 句，实际：${before}`);

    // 模拟用户在播放器里把进度条拖到 21 秒（位置跳变，签名不变，标题与歌手相同）
    mWin.webContents.send('test:state', stateAt(21000, 'playing'));
    let waited = 0;
    let now = before;
    while (waited < 400) {
      await delay(10);
      waited += 10;
      now = await evalIn(mWin, readActive);
      if (now !== before) break;
    }
    assert(now === '第8句歌词', `拖动后应切到第 8 句（21s），实际：${now}`);
    assert(waited <= 60, `切换耗时 ${waited}ms，超过 60ms 说明未走 onState 即时重绘`);
  });

  await scenario('暂停态拖动进度条同样即时切换（positionMs 直接生效）', async () => {
    mWin.webContents.send('test:state', stateAt(21000, 'playing'));
    await delay(120);
    mWin.webContents.send('test:state', stateAt(3000, 'paused', Date.now()));
    let waited = 0;
    let now = '';
    for (let i = 0; i < 40; i++) {
      await delay(10);
      waited += 10;
      now = await evalIn(mWin, readActive);
      if (now === '第2句歌词') break;
    }
    assert(now === '第2句歌词', `暂停拖动后应切到第 2 句（3s），实际：${now}（${waited}ms）`);
    assert(waited <= 60, `暂停态切换耗时 ${waited}ms，超过 60ms`);
  });

  await scenario('悬浮窗渲染层 console 无新增 error', async () => {
    assert(mErrors.length === 0, `控制台错误：${JSON.stringify(mErrors.slice(0, 3))}`);
  });

  await mWin.webContents.capturePage().then((img) => {
    fs.writeFileSync(path.join(shotDir, 'seek-jump.png'), img.toPNG());
  });
  mWin.close();

  console.log(`\n截图目录：${shotDir}`);
  console.log(`\n================= 汇总 =================`);
  console.log(`通过 ${pass} 项，失败 ${fail} 项`);
  console.log(`真实 userData 未被使用：${tempUserData}`);
  await app.exit(fail ? 1 : 0);
}

main().catch((err) => {
  console.error('验证脚本异常：', err);
  app.exit(1);
});
