'use strict';

/**
 * v1.8.6「更新窗状态机与文案」自测（Electron）
 *
 * 走真实 main.js 链路：假源清单 version=9999.0.0 + packSize>0（增量）→ 自动检查 →
 * 更新窗进入「发现新版本」态，然后按 U1–U9 逐条验证状态机与文案。
 *
 *   U1  fallback-full：增量不可用静默转全量（只说正在下完整安装包，不出现互相矛盾的两句）
 *   U2  downloadErrorText 按 phase 分派 7 组入参（检查 / 增量无字节 / 增量有字节 / 安装 / 中断两种）
 *   U3  真实链路 has-update 基线（viewMode / btnIntent / 按钮文案 / 包信息）
 *   U4  await-user：校验就绪态说明常显（.error-box.info 不是红框），按钮切「立即升级」
 *   U5  staging：不确定进度条 + 「正在替换文件，不会重新下载」+ 替换文件数进包信息
 *   U6  下载中点【后台继续，稍后再看】→ 更新窗销毁、悬浮主窗仍在、无新增窗口（最后执行）
 *   U7  renderFooter 逐状态矩阵（当你看不到按钮时就是真的隐藏了）
 *   U8  来源行两段式「源名 · 域名」，完整代理 URL 只进 title，域名不重复出现
 *   U9  无更新态收尾行（statusNote）与【关闭】文案，验完恢复真实结果
 *
 * 运行：env -u ELECTRON_RUN_AS_NODE ./node_modules/electron/dist/electron.exe scripts/verify-update-ui-186.js
 * 全程独立临时 userData，不读写真实 %APPDATA%\desktop-float-lyrics。
 */

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const http = require('node:http');
const crypto = require('node:crypto');

const LATEST = '9999.0.0';
const ROOT = path.join(__dirname, '..');
const tempUserData = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-u186-ud-'));
const shotDir = path.join(ROOT, '测试文件夹', 'shots-186');
fs.mkdirSync(shotDir, { recursive: true });
const RESULT = path.join(shotDir, 'ui-186-result.txt');

const { app, BrowserWindow } = require('electron');
app.setPath('userData', tempUserData);
app.commandLine.appendSwitch('disable-gpu');

const PORT = 8801;
const PKG = Buffer.alloc(2 * 1024 * 1024, 5);
const PKG_SHA = crypto.createHash('sha256').update(PKG).digest('hex');
const PACK_SIZE = 2713;
const PACK_SHA = crypto.createHash('sha256').update(Buffer.alloc(PACK_SIZE, 9)).digest('hex');
const CHANGELOG =
  'v' + LATEST + ' 更新窗自测\n1. 状态机与文案统一由 viewMode / btnIntent 驱动；\n2. 增量准备阶段给不确定进度；\n3. 失败文案按 phase 分派。';

let pass = 0;
let fail = 0;
const lines = [];

function t(name, cond, extra) {
  if (cond) {
    pass++;
    lines.push('  [OK] ' + name);
  } else {
    fail++;
    lines.push('  [NG] ' + name + (extra ? '  [' + String(extra).slice(0, 200) + ']' : ''));
  }
  flush();
}

function flush() {
  try {
    fs.writeFileSync(
      RESULT,
      ['场景=ui-186 结果：通过 ' + pass + ' / 失败 ' + fail, 'userData=' + tempUserData, 'shots=' + shotDir]
        .concat(lines)
        .join('\n') + '\n',
      'utf8'
    );
  } catch (_) {
    /* ignore */
  }
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(fn, timeoutMs, stepMs) {
  const end = Date.now() + (Number(timeoutMs) || 15000);
  const st = Number(stepMs) || 250;
  for (;;) {
    let v = null;
    try {
      v = await fn();
    } catch (_) {
      v = null;
    }
    if (v) return v;
    if (Date.now() > end) return null;
    await delay(st);
  }
}

/* ---------------- 假更新源（增量清单） ---------------- */
const reqLog = [];
const server = http.createServer((req, res) => {
  const key = req.method + ' ' + String(req.url || '').split('?')[0];
  reqLog.push(key);
  if (key === 'GET /delta/version.json') {
    const manifest = {
      version: LATEST,
      changelog: CHANGELOG,
      summary: '增量清单自测：只下载变化部分。',
      setupPath: 'setup.bin',
      fileSize: PKG.length,
      sha256: PKG_SHA,
      packPath: 'pack-' + LATEST + '.json',
      packSize: PACK_SIZE,
      packSha256: PACK_SHA,
    };
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(manifest));
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('no route');
});

/* ---------------- 隔离设置（必须在 require main.js 之前落盘） ---------------- */
fs.mkdirSync(path.join(tempUserData, 'lyrics-cache'), { recursive: true });
fs.writeFileSync(
  path.join(tempUserData, 'settings.json'),
  JSON.stringify(
    {
      autoPipeline: false,
      whisperModel: 'small',
      libraryPath: '',
      separateVocals: false,
      lyricsSimilarityThreshold: 0.35,
      announceUnknownLibrary: false,
      closeWindowAction: 'tray',
      updateCheckEnabled: true,
    },
    null,
    2
  ),
  'utf8'
);

server.listen(PORT, '127.0.0.1', () => {
  lines.push('  假更新源已监听 127.0.0.1:' + PORT);
});
process.env.UPDATE_SOURCE_URL = 'http://127.0.0.1:' + PORT + '/delta/version.json';
require('../main.js');

function findUpdateWindow() {
  return BrowserWindow.getAllWindows().find((w) => {
    try {
      return !w.isDestroyed() && w.getTitle() === '检查更新';
    } catch (_) {
      return false;
    }
  });
}

function findFloatWindow() {
  return BrowserWindow.getAllWindows().find((w) => {
    try {
      return !w.isDestroyed() && w.getTitle() === '桌面悬浮歌词';
    } catch (_) {
      return false;
    }
  });
}

async function runAll() {
  lines.push('  本地版本(本运行环境)=' + app.getVersion() + ' 清单版本=' + LATEST);
  await delay(1500);

  const win = await waitFor(findUpdateWindow, 20000, 300);
  t('A 更新窗出现（真实 main.js + 假源清单）', !!win, 'serverRequests=' + (reqLog.length ? reqLog.join(',') : '一条都没收到'));
  if (!win) return;
  const float = findFloatWindow();
  t('A 悬浮主窗同时存在（检查更新不影响使用）', !!float);

  const exec = (code) => win.webContents.executeJavaScript(code);

  const settled = await waitFor(async () => {
    const s = await exec("(function(){var e=document.getElementById('statusText');return (e&&e.textContent)||'';})()");
    return /发现新版本/.test(String(s)) ? String(s) : null;
  }, 20000, 300);
  t('A 真实链路完成检查并进入「发现新版本」态', !!settled, settled || '未进入结果态');
  if (!settled) return;

  // 保存真实结果与来源行快照：后面的合成渲染要用它们复原，避免污染后续断言
  await exec(
    "(function(){window.__real=lastResult;var p=els.sourcePath,b=els.sourceBadge;window.__snapSrc={text:p.textContent,title:p.title,btext:b.textContent,bhidden:b.hidden};return true;})()"
  );

  /* ---------------- U3：真实 has-update 基线 ---------------- */
  const s3 = await exec(
    "(function(){return {view:viewMode,intent:btnIntent,useFull:!!pkgUseFull,status:els.statusText.textContent,pkg:els.pkgInfo.textContent,boxHidden:els.updateBox.hidden,updateText:els.updateBtn.textContent,updateHidden:els.updateBtn.hidden,updateDisabled:els.updateBtn.disabled,laterText:els.laterBtn.textContent,laterHidden:els.laterBtn.hidden,latest:els.latestVer.textContent};})()"
  );
  t('U3 状态唯一来源 viewMode=has-update、按钮语义 btnIntent=update', s3.view === 'has-update' && s3.intent === 'update', JSON.stringify({ view: s3.view, intent: s3.intent }));
  t('U3 主按钮可见可用且文案为「立即更新」', s3.updateHidden === false && s3.updateDisabled === false && s3.updateText === '立即更新', JSON.stringify({ t: s3.updateText, h: s3.updateHidden, d: s3.updateDisabled }));
  t('U3 右下按钮为「以后再说」', s3.laterHidden === false && s3.laterText === '以后再说', JSON.stringify({ t: s3.laterText, h: s3.laterHidden }));
  t('U3 包信息说明增量（只下变化部分、不再下完整安装包）',
    s3.pkg.indexOf('增量更新') >= 0 && s3.pkg.indexOf('不再下载完整安装包') >= 0 && s3.pkg.indexOf('已改用完整安装包') < 0,
    s3.pkg);
  t('U3 最新版本渲染为 v' + LATEST, s3.latest === 'v' + LATEST, s3.latest);
  t('U3 版本对比区块已展开', s3.boxHidden === false, 'boxHidden=' + s3.boxHidden);

  const shotA = path.join(shotDir, 'update-186-has-update.png');
  const imgA = await win.webContents.capturePage();
  fs.writeFileSync(shotA, imgA.toPNG());
  t('A 发现新版本态整页截图取证', fs.existsSync(shotA) && fs.statSync(shotA).size > 3000, 'bytes=' + (fs.existsSync(shotA) ? fs.statSync(shotA).size : 0));

  /* ---------------- U8：来源行两段式 ---------------- */
  const u8 = await exec(
    "(function(){function read(){var p=els.sourcePath;return {text:p.textContent,title:p.title,dup:(String(p.textContent).match(/gh-proxy\\.com/g)||[]).length};}" +
      "renderSourceMeta({currentVersion:'1.8.5',mode:'installer',sourceKind:'remote',sourceName:'gh-proxy.com',sourceLabel:'国内镜像 gh-proxy.com：',sourceUrl:'https://gh-proxy.com/https://github.com/Tina6914/desktop-float-lyrics/releases/download/v1.8.6/version.json'});" +
      "var a=read();" +
      "renderSourceMeta({currentVersion:'1.8.5',mode:'installer',sourceKind:'remote',sourceName:'ghproxy.net',sourceLabel:'国内镜像',sourceUrl:'https://ghproxy.net/https://github.com/Tina6914/desktop-float-lyrics/releases/download/v1.8.6/version.json'});" +
      "var b=read();return {a:a,b:b};})()"
  );
  t('U8 源名自带域名时剥掉后仍两段式（国内镜像 · gh-proxy.com）', u8.a.text === '国内镜像 · gh-proxy.com', JSON.stringify(u8.a.text));
  t('U8 该场景域名只出现一次', u8.a.dup === 1, 'dup=' + u8.a.dup + ' text=' + u8.a.text);
  t('U8 完整代理 URL 收进 title 供排障', typeof u8.a.title === 'string' && u8.a.title.indexOf('https://gh-proxy.com/https://github.com/') === 0, String(u8.a.title).slice(0, 80));
  t('U8 源名不含域名时两段式「源名 · 域名」', u8.b.text === '国内镜像 · ghproxy.net', JSON.stringify(u8.b.text));
  t('U8 来源行正文不再出现长 URL（单行截断问题）', String(u8.a.text).indexOf('https://') < 0 && String(u8.b.text).indexOf('https://') < 0, u8.a.text + ' | ' + u8.b.text);

  await exec(
    "(function(){var s=window.__snapSrc;els.sourcePath.textContent=s.text;els.sourcePath.title=s.title;els.sourceBadge.textContent=s.btext;els.sourceBadge.hidden=s.bhidden;return true;})()"
  );

  /* ---------------- U2：downloadErrorText 按 phase 分派 ---------------- */
  const u2 = await exec(
    "(function(){var cases=[{phase:'manifest'},{phase:'check'},{phase:'delta'},{phase:'delta',loadedBytes:2048},{phase:'install'},{phase:''},{phase:'',loadedBytes:3*1024*1024}];" +
      'var out=cases.map(function(c){var r=downloadErrorText(c);return {status:r.status,note:r.note};});' +
      'var uniq={};out.forEach(function(x){uniq[x.status]=1;});' +
      'return {out:out,uniq:Object.keys(uniq).length};})()'
  );
  const e2 = u2.out;
  t('U2 检查阶段失败不套「下载不完整」（manifest / check 同一句）',
    e2[0].status === '更新检查失败，尚未开始下载' && e2[1].status === e2[0].status,
    e2[0].status + ' | ' + e2[1].status);
  t('U2 增量阶段无字节时指向完整安装包兜底', e2[2].status === '增量准备失败，可改用完整安装包', e2[2].status);
  t('U2 增量阶段有已下字节时说明可继续并给出体积', e2[3].status.indexOf('增量准备失败，已下 2.0 KB') >= 0, e2[3].status);
  t('U2 安装阶段失败单独成句', e2[4].status === '安装没能启动，旧版继续运行', e2[4].status);
  t('U2 无 phase 无字节 → 下载中断（未收到数据）', e2[5].status === '下载中断（未收到数据）', e2[5].status);
  t('U2 无 phase 有字节 → 下载中断并给出已下体积（可继续）', e2[6].status.indexOf('下载中断，已下 3.0 MB') >= 0 && e2[6].status.indexOf('可继续') >= 0, e2[6].status);
  t('U2 七组入参至少分出 5 种不同文案（不混用一句话糊住所有失败）', u2.uniq >= 5, 'uniq=' + u2.uniq);
  t('U2 每组都带下一步说明（note 非空）', e2.every((x) => String(x.note || '').length > 8), JSON.stringify(e2.map((x) => String(x.note || '').slice(0, 12))));

  /* ---------------- U9：无更新态收尾行 + 恢复 ---------------- */
  const u9 = await exec(
    "(function(){renderResult({ok:true,hasUpdate:false,latestVersion:'9.9.9',currentVersion:'1.8.5',mode:'installer',sourceKind:'remote',sourceName:'official',sourceLabel:'官方源',sourceUrl:'https://github.com/x/version.json'});" +
      'var a={view:viewMode,status:els.statusText.textContent,note:els.statusNote.textContent,laterText:els.laterBtn.textContent,laterHidden:els.laterBtn.hidden,updateHidden:els.updateBtn.hidden,boxHidden:els.updateBox.hidden,skeletonHidden:els.skeleton.hidden};' +
      'renderResult(window.__real);' +
      'var s=window.__snapSrc;els.sourcePath.textContent=s.text;els.sourcePath.title=s.title;els.sourceBadge.textContent=s.btext;els.sourceBadge.hidden=s.bhidden;' +
      'var b={view:viewMode,boxHidden:els.updateBox.hidden,updateHidden:els.updateBtn.hidden,updateText:els.updateBtn.textContent,status:els.statusText.textContent};' +
      'return {a:a,b:b};})()'
  );
  t('U9 无更新态状态行为「已是最新版本」', u9.a.view === 'up-to-date' && u9.a.status === '已是最新版本', JSON.stringify({ v: u9.a.view, s: u9.a.status }));
  t('U9 补一行收尾信息（刚查过 + 远端版本号），不再是孤立一句', u9.a.note.indexOf('刚刚完成检查') >= 0 && u9.a.note.indexOf('9.9.9') >= 0, u9.a.note);
  t('U9 右下按钮文案为「关闭」且可见', u9.a.laterHidden === false && u9.a.laterText === '关闭', JSON.stringify({ t: u9.a.laterText, h: u9.a.laterHidden }));
  t('U9 无更新时主按钮隐藏、版本对比收起、骨架已收起', u9.a.updateHidden === true && u9.a.boxHidden === true && u9.a.skeletonHidden === true,
    JSON.stringify({ update: u9.a.updateHidden, box: u9.a.boxHidden, sk: u9.a.skeletonHidden }));
  t('U9 恢复真实结果后回到 has-update（后续用例基线不被打乱）',
    u9.b.view === 'has-update' && u9.b.boxHidden === false && u9.b.updateHidden === false && u9.b.updateText === '立即更新',
    JSON.stringify(u9.b));

  /* ---------------- U5：staging 不确定进度 ---------------- */
  win.webContents.send('update:status', { stage: 'staging', step: 'diff', files: 12, writeFiles: 12, deleteFiles: 2 });
  await delay(700);
  const s5 = await exec(
    "(function(){return {view:viewMode,status:els.statusText.textContent,note:els.statusNote.textContent,pkg:els.pkgInfo.textContent,progressHidden:els.progressWrap.hidden,indeterminate:els.progressFill.classList.contains('indeterminate'),progressText:els.progressText.textContent,laterText:els.laterBtn.textContent,laterHidden:els.laterBtn.hidden};})()"
  );
  t('U5 增量准备单独成阶段（viewMode=staging）', s5.view === 'staging', s5.view);
  t('U5 进度条改为不确定态（不再假装知道百分比）', s5.indeterminate === true && s5.progressHidden === false, JSON.stringify({ ind: s5.indeterminate, hidden: s5.progressHidden }));
  t('U5 进度行说明「正在替换文件，不会重新下载」', s5.progressText === '正在替换文件，不会重新下载', s5.progressText);
  t('U5 状态行给阶段说明（解包与替换）', s5.status.indexOf('正在准备增量文件（解包与替换）') >= 0, s5.status);
  t('U5 包信息带替换文件数、且仍说明不会再下完整包',
    s5.pkg.indexOf('正在准备增量文件') >= 0 && s5.pkg.indexOf('12') >= 0 && s5.pkg.indexOf('不会再下载完整安装包') >= 0, s5.pkg);
  t('U5 准备阶段右下按钮为「后台继续，稍后再看」', s5.laterHidden === false && s5.laterText === '后台继续，稍后再看', JSON.stringify({ t: s5.laterText, h: s5.laterHidden }));

  /* ---------------- U1：fallback-full 静默转全量 ---------------- */
  win.webContents.send('update:status', {
    stage: 'fallback-full',
    reason: 'pack-404',
    message: '增量包不可用（pack 404），正在下载完整安装包…',
  });
  await delay(700);
  const s1 = await exec(
    "(function(){return {view:viewMode,status:els.statusText.textContent,pkg:els.pkgInfo.textContent,useFull:!!pkgUseFull,progressHidden:els.progressWrap.hidden,indeterminate:els.progressFill.classList.contains('indeterminate'),progressText:els.progressText.textContent,updateText:els.updateBtn.textContent,laterText:els.laterBtn.textContent};})()"
  );
  t('U1 增量不可用不当作失败（viewMode=downloading 且状态行说明原因）', s1.view === 'downloading' && s1.status.indexOf('完整安装包') >= 0, JSON.stringify({ v: s1.view, s: s1.status }));
  t('U1 包信息改为「已改用完整安装包」', s1.pkg.indexOf('已改用完整安装包') >= 0, s1.pkg);
  t('U1 不再出现「不再下载完整安装包」这句自相矛盾的话', s1.pkg.indexOf('不再下载完整安装包') < 0, s1.pkg);
  t('U1 已切换全量标记 pkgUseFull=true', s1.useFull === true, 'useFull=' + s1.useFull);
  t('U1 切回确定性进度（不确定态被清除、进度条仍在）', s1.indeterminate === false && s1.progressHidden === false, JSON.stringify({ ind: s1.indeterminate, hidden: s1.progressHidden }));
  t('U1 下载阶段右下按钮为「后台继续，稍后再看」、主按钮为「下载中…」', s1.laterText === '后台继续，稍后再看' && s1.updateText === '下载中…', JSON.stringify({ later: s1.laterText, upd: s1.updateText }));

  /* ---------------- U4：await-user 校验就绪（说明常显） ---------------- */
  win.webContents.send('update:status', {
    stage: 'await-user',
    result: { updateMode: 'delta', size: 2713, delta: { stats: { writeFiles: 12, deleteFiles: 2 } } },
  });
  await delay(900);
  const s4 = await exec(
    "(function(){var e=els.errorBox;return {view:viewMode,intent:btnIntent,status:els.statusText.textContent,pkg:els.pkgInfo.textContent,useFull:!!pkgUseFull,errShown:e.getClientRects().length>0,errHidden:e.hidden,errCls:e.className,errText:e.textContent,updateText:els.updateBtn.textContent,updateHidden:els.updateBtn.hidden,updateDisabled:els.updateBtn.disabled,laterText:els.laterBtn.textContent,progressHidden:els.progressWrap.hidden};})()"
  );
  t('U4 就绪态 viewMode=verified、按钮语义 btnIntent=commit', s4.view === 'verified' && s4.intent === 'commit', JSON.stringify({ v: s4.view, i: s4.intent }));
  t('U4 状态行说明增量已就绪并列出改动', s4.status.indexOf('增量更新已就绪') >= 0 && s4.status.indexOf('替换 12 个文件') >= 0, s4.status);
  t('U4 「这次改了什么」的说明真的渲染出来（不是写完就藏）', s4.errShown === true && s4.errHidden === false && String(s4.errText).length > 20, 'shown=' + s4.errShown + ' len=' + String(s4.errText).length);
  t('U4 该说明用中性样式（error-box info），不是红框报错', /error-box/.test(s4.errCls) && /\binfo\b/.test(s4.errCls), s4.errCls);
  t('U4 包信息说明本次只替换、不下载完整安装包', s4.pkg.indexOf('不下载完整安装包') >= 0 && s4.pkg.indexOf('替换 12 个文件') >= 0, s4.pkg);
  t('U4 主按钮切「立即升级」且可见可用', s4.updateText === '立即升级' && s4.updateHidden === false && s4.updateDisabled === false, JSON.stringify({ t: s4.updateText, h: s4.updateHidden, d: s4.updateDisabled }));
  t('U4 右下按钮为「以后再说」', s4.laterText === '以后再说', s4.laterText);
  t('U4 就绪态进度条收起（已完成下载）', s4.progressHidden === true, 'hidden=' + s4.progressHidden);

  const shotB = path.join(shotDir, 'update-186-verified.png');
  const imgB = await win.webContents.capturePage();
  fs.writeFileSync(shotB, imgB.toPNG());
  t('A 校验就绪态整页截图取证', fs.existsSync(shotB) && fs.statSync(shotB).size > 3000, 'bytes=' + (fs.existsSync(shotB) ? fs.statSync(shotB).size : 0));

  /* ---------------- U7：renderFooter 逐状态矩阵 ---------------- */
  const u7 = await exec(
    "(function(){var states=['up-to-date','check-failed','has-update','downloading','staging','verified','failed','interrupted','preparing','checking','idle'];" +
      'var out={};states.forEach(function(v){renderFooter(v);out[v]={laterText:els.laterBtn.textContent,laterHidden:els.laterBtn.hidden,updateText:els.updateBtn.textContent,updateHidden:els.updateBtn.hidden,updateDisabled:els.updateBtn.disabled,updateCls:els.updateBtn.className,retryHidden:els.retryBtn.hidden,retryText:els.retryBtn.textContent,retryCls:els.retryBtn.className,openHidden:els.openPageBtn.hidden,copyHidden:els.copyLinkBtn.hidden,instHidden:els.openInstallerBtn.hidden};});' +
      'renderFooter(viewMode);' +
      'return {cur:viewMode,out:out,after:{laterText:els.laterBtn.textContent,laterHidden:els.laterBtn.hidden,updateText:els.updateBtn.textContent,updateHidden:els.updateBtn.hidden,retryHidden:els.retryBtn.hidden}};})()'
  );
  const m = u7.out;
  t('U7 无更新 / 检查失败 / 下载失败 / 升级未完成 → 文案「关闭」', ['up-to-date', 'check-failed', 'failed', 'interrupted'].every((k) => m[k].laterHidden === false && m[k].laterText === '关闭'),
    JSON.stringify(['up-to-date', 'check-failed', 'failed', 'interrupted'].map((k) => m[k].laterText)));
  t('U7 下载中 / 准备文件 → 文案「后台继续，稍后再看」', ['downloading', 'staging'].every((k) => m[k].laterHidden === false && m[k].laterText === '后台继续，稍后再看'),
    JSON.stringify(['downloading', 'staging'].map((k) => m[k].laterText)));
  t('U7 就绪态 → 文案「以后再说」', m.verified.laterHidden === false && m.verified.laterText === '以后再说', m.verified.laterText);
  t('U7 检查中 / 准备安装 → 右下按钮整体隐藏（不给无效出口）', m.checking.laterHidden === true && m.preparing.laterHidden === true && m.idle.laterHidden === true,
    JSON.stringify({ chk: m.checking.laterHidden, prep: m.preparing.laterHidden, idle: m.idle.laterHidden }));
  t('U7 发现新版本态：主按钮「立即更新」+ 右下「以后再说」',
    m['has-update'].updateHidden === false && m['has-update'].updateText === '立即更新' &&
      m['has-update'].laterHidden === false && m['has-update'].laterText === '以后再说',
    JSON.stringify({ upd: [m['has-update'].updateText, m['has-update'].updateHidden], later: [m['has-update'].laterText, m['has-update'].laterHidden] }));
  t('U7 主按钮显隐与文案：has-update=立即更新 / downloading=下载中…(禁用) / verified=立即升级 / failed=单主按钮（retryBtn【重试下载】primary、updateBtn 隐藏）/ 其余隐藏',
    m.downloading.updateHidden === false && m.downloading.updateText === '下载中…' && m.downloading.updateDisabled === true &&
      m.verified.updateHidden === false && m.verified.updateText === '立即升级' && m.verified.updateDisabled === false &&
      m.failed.updateHidden === true && m.failed.retryHidden === false && m.failed.retryText === '重试下载' && /primary/.test(m.failed.retryCls) &&
      ['up-to-date', 'check-failed', 'staging', 'interrupted', 'preparing', 'checking'].every((k) => m[k].updateHidden === true),
    JSON.stringify({ dl: [m.downloading.updateText, m.downloading.updateHidden, m.downloading.updateDisabled], v: [m.verified.updateText, m.verified.updateHidden], f: [m.failed.updateText, m.failed.updateHidden, m.failed.retryText, m.failed.retryCls], up: m['up-to-date'].updateHidden, st: m.staging.updateHidden }));
  t('U7 兜底入口只给走不通的路径：【打开发布页】仅检查失败 / 下载失败 / 升级未完成',
    m['check-failed'].openHidden === false && m.failed.openHidden === false && m.interrupted.openHidden === false &&
      ['up-to-date', 'downloading', 'staging', 'verified', 'preparing', 'checking', 'idle'].every((k) => m[k].openHidden === true),
    JSON.stringify(Object.keys(m).map((k) => k + ':' + m[k].openHidden)));
  t('U7 【重试下载】仅下载失败、【复制下载链接】仅下载失败、【打开安装包】仅升级未完成',
    m.failed.retryHidden === false && m.failed.copyHidden === false && m.interrupted.instHidden === false &&
      m['check-failed'].retryHidden === true && m['check-failed'].copyHidden === true && m.downloading.retryHidden === true &&
      m.failed.instHidden === true && m.interrupted.retryHidden === true,
    JSON.stringify({ failed: [m.failed.retryHidden, m.failed.copyHidden, m.failed.instHidden], chkFail: [m['check-failed'].retryHidden, m['check-failed'].copyHidden] }));
  t('U7 矩阵跑完按当前状态复原（不把界面留在某个假设状态）',
    u7.cur === 'verified' && u7.after.updateText === '立即升级' && u7.after.updateHidden === false && u7.after.laterText === '以后再说',
    JSON.stringify(u7.after));

  /* ---------------- U6：下载中点【后台继续，稍后再看】（最后执行） ---------------- */
  win.webContents.send('update:status', { stage: 'downloading', loaded: 20 * 1024 * 1024, total: 74 * 1024 * 1024, attempt: 1 });
  await delay(700);
  const s6 = await exec(
    "(function(){return {view:viewMode,laterText:els.laterBtn.textContent,laterHidden:els.laterBtn.hidden,progressText:els.progressText.textContent,progressHidden:els.progressWrap.hidden};})()"
  );
  t('U6 下载中界面显示进度与「后台继续，稍后再看」', s6.view === 'downloading' && s6.laterHidden === false && s6.laterText === '后台继续，稍后再看' && s6.progressHidden === false,
    JSON.stringify({ v: s6.view, t: s6.laterText, h: s6.laterHidden, p: s6.progressHidden }));
  t('U6 进度行按已下 / 总量渲染百分比', /27%|正在/.test(String(s6.progressText)) || String(s6.progressText).indexOf('%') >= 0, s6.progressText);

  const before = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed()).map((w) => w.getTitle());
  // 注意：click 会同步触发 update:dismiss → closeUpdateWindow() → win.destroy()，
  // 窗口一销毁 executeJavaScript 的 promise 就不再 settle，因此这里不 await（只吞掉 rejection）。
  try {
    win.webContents.executeJavaScript('(function(){els.laterBtn.click();return true;})()').catch(() => {});
  } catch (_) {
    /* 窗口已销毁时同步抛错，忽略 */
  }
  const gone = await waitFor(() => !findUpdateWindow(), 10000, 200);
  t('U6 点【后台继续，稍后再看】后更新窗按产品设计销毁（非隐藏）', !!gone, 'before=' + before.join(','));
  t('U6 悬浮主窗仍在（关窗不影响使用）', !!findFloatWindow(), BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed()).map((w) => w.getTitle()).join(','));
  const after = BrowserWindow.getAllWindows().filter((w) => !w.isDestroyed()).map((w) => w.getTitle());
  t('U6 未新增任何窗口（无原生对话框遗留）', after.length === before.length - 1 && after.every((x) => x === '桌面悬浮歌词'), before.length + ' -> ' + after.length + ' [' + after.join(',') + ']');
}

app.whenReady().then(() => {
  // 兜底：任何一步挂住都不让用例无限等待（无这一步时窗口销毁会让 promise 永不 settle）
  setTimeout(() => {
    lines.push('  [STOP] watchdog 触发：用例超过 150s 未结束');
    flush();
    app.exit(2);
  }, 150000);
  runAll()
    .then(() => {
      flush();
      try {
        server.close();
      } catch (_) {
        /* ignore */
      }
      app.exit(fail ? 1 : 0);
    })
    .catch((err) => {
      fail++;
      lines.push('  [STOP] 用例异常中断：' + (err && err.stack ? String(err.stack).split('\n').slice(0, 3).join(' | ') : String(err)));
      flush();
      app.exit(1);
    });
});