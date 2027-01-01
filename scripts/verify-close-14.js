'use strict';

/**
 * v1.4「关闭窗口行为」自测
 *
 * 覆盖：
 *   A. 设置窗口 UI（真实 renderer/settings.html + 真实 preload + 真实 IPC 处理）
 *      标题文案、下拉两项取值与文案、默认选中 tray、来回切换写入 settings.json、
 *      提示与已保存反馈、无溢出裁切、console 无 error、截图取证
 *   B. tray 模式：关闭悬浮窗 → 隐藏而非销毁，进程不退出（后台监听保持）
 *   C. exitApp 模式：关闭悬浮窗 → 进入完整退出流程（before-quit / 窗口销毁）
 *   D. 静态断言：两处关闭入口都走配置分支；quitApp 移除托盘并 app.quit；
 *      托盘原有「显示/隐藏窗口」「退出程序」保留；新窗口三件套在打包 files 覆盖范围内
 *
 * 运行（需清除全局 ELECTRON_RUN_AS_NODE）：
 *   env -u ELECTRON_RUN_AS_NODE ./node_modules/electron/dist/electron.exe scripts/verify-close-14.js
 */

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

const ROOT = path.join(__dirname, '..');
const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-close14-ud-'));
const tempWork = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-close14-'));
const RESULT = path.join(tempWork, 'result.txt');
const SHOT = path.join(tempWork, 'settings-exitApp.png');

const { app, BrowserWindow } = require('electron');
app.setPath('userData', tempUserData);
app.commandLine.appendSwitch('disable-gpu');

let pass = 0;
let fail = 0;
let quitCalled = false;
const lines = [];

function t(name, cond, extra) {
  if (cond) {
    pass++;
    lines.push('  \u2713 ' + name);
  } else {
    fail++;
    lines.push('  \u2717 ' + name + (extra ? '  [' + extra + ']' : ''));
  }
}

function flush() {
  try {
    fs.writeFileSync(
      RESULT,
      ['结果：通过 ' + pass + ' / 失败 ' + fail, 'userData=' + tempUserData, 'work=' + tempWork].concat(lines).join('\n') + '\n',
      'utf8'
    );
  } catch (_) {
    /* ignore */
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

process.on('exit', flush);

// 看门狗：任何阶段卡住都在 120s 落盘并强制退出，避免宿主进程挂死
setTimeout(() => {
  lines.push('  ! WATCHDOG 120s 未完成，强制退出');
  flush();
  try {
    app.exit(4);
  } catch (_) {
    process.exit(4);
  }
}, 120000);
app.on('before-quit', () => {
  quitCalled = true;
  t('C exitApp 关闭触发 app 退出流程（before-quit）', true);
  flush();
});
app.on('window-all-closed', () => {
  t('C 退出时悬浮主窗口已销毁', floatWindow ? floatWindow.isDestroyed() : false);
  flush();
});
app.on('will-quit', flush);

// 真实应用入口：注册全部 IPC、悬浮窗、托盘与 SMTC 桥
require('../main.js');

const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
const settingsSrc = fs.readFileSync(path.join(ROOT, 'js', 'settings.js'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

/* ---------------- D. 静态断言 ---------------- */
const closeBlock = (mainSrc.match(/mainWindow\.on\('close'[\s\S]*?\n  \}\);/) || [''])[0];
const hideBlock = (mainSrc.match(/ipcMain\.on\('window:hide'[\s\S]*?\n  \}\);/) || [''])[0];
const quitBlock = (mainSrc.match(/function quitApp\(\)[\s\S]*?\n\}/) || [''])[0];

t('D close 事件读取 closeWindowAction 分支', /resolveCloseWindowAction\(\) === 'exitApp'/.test(closeBlock) && /quitApp\(\)/.test(closeBlock), closeBlock.trim().slice(0, 60));
t('D close 的 tray 分支仍为 hide（原逻辑未变）', /mainWindow\.hide\(\);/.test(closeBlock) && !/preventDefault\(\);\s*mainWindow\.destroy/.test(closeBlock));
t('D window:hide（✕ 按钮）同样走配置分支', /resolveCloseWindowAction\(\) === 'exitApp'/.test(hideBlock) && /mainWindow\.hide\(\);/.test(hideBlock), hideBlock.trim().slice(0, 60));
t('D quitApp 移除托盘图标并退出', /tray\.destroy\(\)/.test(quitBlock) && /app\.quit\(\)/.test(quitBlock) && /isQuitting = true/.test(quitBlock), quitBlock.trim().slice(0, 60));
t('D quitApp 销毁其余窗口（含设置窗）', ['promptWindow', 'cacheWindow', 'cacheEditWindow', 'updateWindow', 'settingsWindow'].every((w) => quitBlock.includes(w + ' && !' + w + '.isDestroyed()')));
t('D 托盘原有两项保持', /label: '显示\/隐藏窗口', click: toggleWindow/.test(mainSrc) && /label: '退出程序'/.test(mainSrc));
const trayExitBlock = (mainSrc.match(/label: '退出程序'[\s\S]*?\n    \}/) || [''])[0];
t('D 托盘退出仍是完整退出（isQuitting + app.quit）', /isQuitting = true/.test(trayExitBlock) && /app\.quit\(\)/.test(trayExitBlock), trayExitBlock.trim().slice(0, 60));
t('D 托盘新增设置入口且不删除既有条目', /label: '设置…', click: \(\) => openSettingsWindow\(\)/.test(mainSrc));
t('D settings 默认值为 tray', /closeWindowAction: 'tray'/.test(settingsSrc) && /CLOSE_ACTIONS = \['tray', 'exitApp'\]/.test(settingsSrc));
t(
  'D settings get/set 双向兜底',
  /normalizeCloseWindowAction\(this\.data\[key\]\)/.test(settingsSrc) &&
    /key === 'closeWindowAction'\) next = normalizeCloseWindowAction\(value\)/.test(settingsSrc),
  settingsSrc.slice(settingsSrc.indexOf('  set(key, value)'), settingsSrc.indexOf('  set(key, value)') + 200)
);
t('D 设置窗口三件套在打包 files 覆盖内', (pkg.build.files || []).includes('renderer/**/*') && ['settings.html', 'settings.css', 'settings.js'].every((f) => fs.existsSync(path.join(ROOT, 'renderer', f))));
const { DEFAULTS } = require('../js/settings');
t(
  // v1.5.8 纠偏（r92）：更新源不再是配置项，DEFAULTS 已删除 updateSourceUrl。
  // v2.1.0（歌词库驱动识别逻辑，已批）：ASR 文本相似度准入门槛废弃，
  // lyricsSimilarityThreshold 从 DEFAULTS 删除并在 load/save 迁移清理；既有 7 项全部保留，
  // 更新侧只剩「自动检查更新」一个开关字段，合计 7 项。
  'D 既有设置字段全部保留，更新侧只剩自动检查开关（v2.1.0 相似度阈值已迁移）',
  ['autoPipeline', 'whisperModel', 'libraryPath', 'separateVocals', 'announceUnknownLibrary', 'closeWindowAction', 'updateCheckEnabled'].every((k) => Object.prototype.hasOwnProperty.call(DEFAULTS, k)) &&
    Object.keys(DEFAULTS).length === 7 &&
    !Object.prototype.hasOwnProperty.call(DEFAULTS, 'updateSourceUrl') &&
    !Object.prototype.hasOwnProperty.call(DEFAULTS, 'lyricsSimilarityThreshold') &&
    /delete this\.data\.lyricsSimilarityThreshold;/.test(settingsSrc),
  Object.keys(DEFAULTS).join(',')
);

let floatWindow = null;
const settingsFile = path.join(tempUserData, 'settings.json');

app.whenReady().then(async () => {
  await delay(1500);
  floatWindow = BrowserWindow.getAllWindows().find((w) => {
    try {
      return w.getTitle() === '桌面悬浮歌词';
    } catch (_) {
      return false;
    }
  });
  t('B 悬浮主窗口已创建', !!floatWindow);
  lines.push('  … Part A 设置窗口开始');
  flush();

  /* ---------------- A. 设置窗口与真实 IPC ---------------- */
  // 窗口参数必须与生产一致（main.js 设置窗口为 frame:false 无边框），
  // 否则内容区被系统边框吃掉 63px，视口/裁切类断言会得到假红。
  // v1.5.8：生产窗口高度 424 → 470（更新源区新增浏览/恢复默认按钮与小字备注）
  const win = new BrowserWindow({
    width: 460,
    height: 470,
    show: false,
    frame: false,
    transparent: false,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    backgroundColor: '#10141c',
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
  await win.loadFile(path.join(ROOT, 'renderer', 'settings.html'));
  await delay(400);
  win.show();
  await delay(200);

  const probe = function () {
    const sel = document.getElementById('closeActionSelect');
    const opts = Array.from(sel.options).map((o) => ({ v: o.value, text: o.textContent.trim() }));
    const ids = ['closeBtn', 'closeActionSelect', 'closeActionHint', 'closeActionDesc', 'saveState'];
    const rects = [];
    const title = document.querySelector('.app-title');
    [title, sel, document.getElementById('closeBtn'), document.getElementById('closeActionHint'), document.querySelector('.row-label')].forEach((el) => {
      if (!el) return;
      const r = el.getBoundingClientRect();
      rects.push({ id: el.id || el.className, t: Math.round(r.top), b: Math.round(r.bottom), l: Math.round(r.left), r: Math.round(r.right) });
    });
    return {
      selected: sel.value,
      opts,
      label: (document.querySelector('.row-label') || {}).textContent,
      hint: document.getElementById('closeActionHint').textContent,
      desc: document.getElementById('closeActionDesc').textContent,
      innerW: window.innerWidth,
      innerH: window.innerHeight,
      dpr: window.devicePixelRatio,
      scrollW: document.documentElement.scrollWidth,
      scrollH: document.documentElement.scrollHeight,
      rects,
      ids: ids.map((i) => !!document.getElementById(i)),
    };
  };

  const v = await win.webContents.executeJavaScript('(' + probe.toString() + ')()');
  t('A 行标题为「关闭窗口行为」', v.label === '关闭窗口行为', v.label);
  t('A 下拉恰有两项且取值 tray / exitApp', JSON.stringify(v.opts.map((o) => o.v)) === '["tray","exitApp"]', JSON.stringify(v.opts));
  t('A 选项文案正确', v.opts[0].text === '最小化到托盘' && v.opts[1].text === '完全退出程序', JSON.stringify(v.opts.map((o) => o.text)));
  t('A 默认选中 tray', v.selected === 'tray', v.selected);
  t('A 说明文案随默认值显示托盘语义', v.desc.indexOf('托盘') >= 0 && v.hint.indexOf('最小化到托盘') >= 0, v.hint + ' / ' + v.desc.slice(0, 18));
  t('A 关键元素齐备', v.ids.every(Boolean), JSON.stringify(v.ids));
  t('A 无横向溢出', v.scrollW <= v.innerW, v.scrollW + ' > ' + v.innerW);
  t('A 无纵向溢出', v.scrollH <= v.innerH, v.scrollH + ' > ' + v.innerH);
  const bad = v.rects.filter((r) => r.t < 0 || r.l < 0 || r.b > v.innerH || r.r > v.innerW);
  t(
    'A 元素完整落在视口内不被裁切',
    v.rects.length >= 4 && bad.length === 0,
    'viewport=' + v.innerW + 'x' + v.innerH + ' dpr=' + v.dpr + ' 越界=' + JSON.stringify(bad)
  );

  // 切到 exitApp → 真实落盘
  await win.webContents.executeJavaScript("(function(){var s=document.getElementById('closeActionSelect');s.value='exitApp';s.dispatchEvent(new Event('change'));})()");
  await delay(400);
  let disk = {};
  try {
    disk = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  } catch (_) {
    /* ignore */
  }
  t('A 切到 exitApp 后写入 settings.json 的 closeWindowAction', disk.closeWindowAction === 'exitApp', JSON.stringify(disk));
  const after = await win.webContents.executeJavaScript("(function(){var s=document.getElementById('closeActionSelect');return {sel:s.value,hint:document.getElementById('closeActionHint').textContent,save:document.getElementById('saveState').textContent};})()");
  t('A 下拉保持 exitApp 选中', after.sel === 'exitApp', after.sel);
  t('A 提示更新为完全退出程序', after.hint.indexOf('完全退出程序') >= 0, after.hint);
  t('A 给出已保存反馈', after.save.indexOf('已保存') >= 0, after.save);
  const img = await win.webContents.capturePage();
  try {
    fs.writeFileSync(SHOT, img.toPNG());
    t('A 设置窗口截图取证成功', fs.existsSync(SHOT) && fs.statSync(SHOT).size > 1000, String(fs.statSync(SHOT).size));
  } catch (err) {
    t('A 设置窗口截图取证成功', false, err.message);
  }

  // 切回 tray → 真实落盘（来回切换）
  await win.webContents.executeJavaScript("(function(){var s=document.getElementById('closeActionSelect');s.value='tray';s.dispatchEvent(new Event('change'));})()");
  await delay(400);
  disk = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  t('A 来回切回 tray 落盘正确', disk.closeWindowAction === 'tray', JSON.stringify(disk));
  t('A 渲染层无 console error', consoleErrors.length === 0, consoleErrors.join(' | '));
  lines.push('  … Part A 完成，Part B 开始');
  flush();

  /* ---------------- B. tray 模式关闭 → 隐藏，不退出 ---------------- */
  floatWindow.show();
  await delay(300);
  t('B 关闭前悬浮窗可见', floatWindow.isVisible());
  floatWindow.close();
  await delay(600);
  t('B tray 模式关闭后窗口隐藏而非销毁', !floatWindow.isDestroyed() && !floatWindow.isVisible());
  t('B tray 模式未触发退出（后台继续监听）', quitCalled === false, 'quitCalled=' + quitCalled);
  disk = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  t('B tray 模式设置仍为 tray', disk.closeWindowAction === 'tray', JSON.stringify(disk));
  const hintTray = await floatWindow.webContents.executeJavaScript("document.getElementById('hideBtn').title");
  t('B tray 模式下 ✕ 提示为「隐藏到托盘」', hintTray === '隐藏到托盘', hintTray);
  lines.push('  … Part B 完成，Part C 开始');
  flush();
  floatWindow.show();
  await delay(250);

  /* ---------------- C. exitApp 模式关闭 → 完整退出 ---------------- */
  // 注意：测试自建窗口要留到此处继续驱动 IPC，直到关闭动作发出前才销毁
  await win.webContents.executeJavaScript("(function(){var s=document.getElementById('closeActionSelect');s.value='exitApp';s.dispatchEvent(new Event('change'));})()");
  await delay(400);
  disk = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
  t('C exitApp 已写入配置', disk.closeWindowAction === 'exitApp', JSON.stringify(disk));
  await delay(400);
  const hintExit = await floatWindow.webContents.executeJavaScript("document.getElementById('hideBtn').title");
  t('C 切换后 ✕ 提示实时变为「退出程序」（未重启）', hintExit === '退出程序', hintExit);
  lines.push('  → 触发 exitApp 关闭，预期进入退出流程');
  flush();
  // 测试自建窗口不在 quitApp() 的销毁清单内，先让它离场，避免干扰退出收尾
  if (!win.isDestroyed()) win.destroy();
  await delay(250);
  floatWindow.close();
  await delay(1500);
  t('C exitApp 关闭后已进入退出流程且主窗口销毁', quitCalled === true && floatWindow.isDestroyed(), 'quitCalled=' + quitCalled + ' destroyed=' + floatWindow.isDestroyed());
  flush();
  // 兜底：断言已全部落盘，强制结束宿主进程，避免托盘常驻导致无人值守挂死
  app.exit(0);
});
