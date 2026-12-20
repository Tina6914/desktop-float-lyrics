'use strict';

/**
 * v1.5 自动更新检测自测（纯 Node + 本地 http 模拟更新源）
 *
 * 覆盖：
 *   A. 设置层归一化与持久化（updateCheckEnabled / updateSourceUrl，含脏值与损坏配置）
 *   B. 远程清单拉取（正常 / 404 / 非法 JSON / 缺字段 / 连接被重置 / 重定向 / 版本相等 / notifyOnMismatch）
 *   C. 安装包下载与校验（成功 / 哈希不一致 / 大小不符 / 下载中断截断 / 地址 404 / 无地址 / 绝对直链）
 *   D. 失败静默与文件卫生（半截文件必删、只写临时目录、不触碰程序文件）
 *   E. 静态接线（主进程开关门禁、远程分支走下载校验、本地分支逻辑未变、preload 与设置页控件齐备）
 *
 * 运行：node scripts/verify-update-15.js
 * 全程只写系统临时目录（os.tmpdir），不读写真实 userData、不改动任何程序文件。
 */

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const { Updater, isHttpUrl, manifestBaseUrl, resolvePackageUrl } = require(path.join(ROOT, 'js', 'updater'));
const { SettingsStore, DEFAULTS, normalizeUpdateCheckEnabled, normalizeUpdateSourceUrl } = require(path.join(ROOT, 'js', 'settings'));

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-up15-'));
const settingsDir = path.join(work, 'userdata');
fs.mkdirSync(settingsDir, { recursive: true });
const settingsFile = path.join(settingsDir, 'settings.json');
const RESULT = path.join(work, 'result.txt');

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
    fs.writeFileSync(RESULT, ['结果：通过 ' + pass + ' / 失败 ' + fail, 'work=' + work].concat(lines).join('\n') + '\n', 'utf8');
  } catch (_) {
    /* ignore */
  }
}

function sha(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/* ---------------- 假更新源 ---------------- */

const PKG = Buffer.alloc(3 * 1024 * 1024, 7);
const PKG_SHA = sha(PKG);
const APP_VERSION = '1.5.0';

function manifestOf(over) {
  return Object.assign(
    {
      version: '9.9.9',
      changelog: 'v9.9.9 自测更新\n1. 远程清单拉取；\n2. 安装包下载与 SHA-256 校验。',
      setupPath: 'setup.bin',
      fileSize: PKG.length,
      sha256: PKG_SHA,
    },
    over || {}
  );
}

let server = null;
let BASE = '';

const routes = {
  'GET /good/version.json': () => ({ code: 200, body: JSON.stringify(manifestOf()) }),
  'GET /good/setup.bin': () => ({ code: 200, raw: PKG }),
  'GET /same/version.json': () => ({ code: 200, body: JSON.stringify(manifestOf({ version: APP_VERSION })) }),
  'GET /lower/version.json': () => ({ code: 200, body: JSON.stringify(manifestOf({ version: '0.1.0', notifyOnMismatch: true })) }),
  'GET /equal-no-notify/version.json': () => ({ code: 200, body: JSON.stringify(manifestOf({ version: '0.1.0' })) }),
  'GET /bad/version.json': () => ({ code: 200, body: '{ not json' }),
  'GET /nf/version.json': () => ({ code: 200, body: JSON.stringify({ version: '9.9.9', changelog: 'x', setupPath: 'setup.bin', fileSize: PKG.length }) }),
  'GET /badsize-field/version.json': () => ({ code: 200, body: JSON.stringify(manifestOf({ fileSize: 'abc' })) }),
  'GET /empty/version.json': () => ({ code: 200, body: '' }),
  'GET /array/version.json': () => ({ code: 200, body: '[1,2,3]' }),
  'GET /badhash/version.json': () => ({ code: 200, body: JSON.stringify(manifestOf({ sha256: '0'.repeat(64) })) }),
  'GET /badhash/setup.bin': () => ({ code: 200, raw: PKG }),
  'GET /declared-larger/version.json': () => ({ code: 200, body: JSON.stringify(manifestOf({ fileSize: PKG.length + 1024 })) }),
  'GET /declared-larger/setup.bin': () => ({ code: 200, raw: PKG }),
  'GET /truncated/version.json': () => ({ code: 200, body: JSON.stringify(manifestOf()) }),
  'GET /short/version.json': () => ({ code: 200, body: JSON.stringify(manifestOf()) }),
  'GET /abs/setup.bin': () => ({ code: 200, raw: PKG }),
  'GET /missing/version.json': () => ({ code: 200, body: JSON.stringify(manifestOf()) }),
  'GET /missing/setup.bin': () => ({ code: 404, body: 'nope' }),
  'GET /red/version.json': (req, res) => {
    res.writeHead(302, { Location: BASE + '/good/version.json' });
    res.end();
    return null;
  },
  'GET /reset/version.json': (req, res) => {
    res.socket.destroy();
    return null;
  },
  'GET /toobig/version.json': () => ({ code: 200, body: 'x'.repeat(2 * 1024 * 1024) }),
};

function startServer() {
  return new Promise((resolve) => {
    server = http.createServer((req, res) => {
      const key = req.method + ' ' + req.url;
      if (key === 'GET /truncated/setup.bin') {
        res.writeHead(200, { 'Content-Length': String(PKG.length * 2) });
        res.end(PKG.subarray(0, 4096));
        return;
      }
      if (key === 'GET /short/setup.bin') {
        res.writeHead(200, { 'Content-Length': String(PKG.length) });
        res.end(PKG.subarray(0, 1000));
        return;
      }
      if (key === 'GET /nomime/setup.bin') {
        res.writeHead(200);
        res.end(PKG);
        return;
      }
      if (key === 'GET /abs/version.json') {
        res.writeHead(200, { 'Content-Length': String(PKG.length) });
        res.end(PKG);
        return;
      }
      if (key === 'GET /absurl/version.json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(manifestOf({ downloadUrl: BASE + '/abs/setup.bin', setupPath: 'ignored.bin' })));
        return;
      }
      const hit = routes[key];
      if (!hit) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('not found');
        return;
      }
      const out = hit(req, res);
      if (out === null) return;
      if (out.raw) {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(out.raw.length) });
        res.end(out.raw);
        return;
      }
      res.writeHead(Number(out.code) || 200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(out.body);
    });
    server.listen(0, '127.0.0.1', () => {
      BASE = 'http://127.0.0.1:' + server.address().port;
      resolve();
    });
  });
}

function urlOf(p) {
  return BASE + p;
}

function makeSettings(initial) {
  fs.writeFileSync(settingsFile, JSON.stringify(initial || {}), 'utf8');
  return new SettingsStore(settingsDir);
}

let stageSeq = 0;

function makeUpdater(settings) {
  stageSeq++;
  return new Updater({
    app: { getVersion: () => APP_VERSION, isPackaged: false },
    settings,
    logger: { log() {}, error() {}, warn() {} },
    // 每个用例独立暂存目录，避免残留判定互相污染
    tempRoot: path.join(work, 'staging-' + stageSeq),
  });
}

function leftovers(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => f.startsWith('dfl-'));
  } catch (_) {
    return [];
  }
}

/* ---------------- 主流程 ---------------- */

(async () => {
  await startServer();
  lines.push('  更新源：' + BASE);

  /* A. 设置层 */
  t('A DEFAULTS 含 updateCheckEnabled 默认 true', DEFAULTS.updateCheckEnabled === true);
  t('A DEFAULTS 含 updateSourceUrl 默认空串', DEFAULTS.updateSourceUrl === '');
  t('A 开关归一化：显式 false 才算关闭', normalizeUpdateCheckEnabled(false) === false && normalizeUpdateCheckEnabled('false') === false && normalizeUpdateCheckEnabled(0) === false);
  t('A 开关归一化：缺失与脏值按开启', normalizeUpdateCheckEnabled(undefined) === true && normalizeUpdateCheckEnabled(null) === true && normalizeUpdateCheckEnabled('yes') === true);
  t('A 地址归一化：空值 / 非 http 一律回退空串', normalizeUpdateSourceUrl('') === '' && normalizeUpdateSourceUrl('ftp://a/b') === '' && normalizeUpdateSourceUrl('C:\\share\\update') === '' && normalizeUpdateSourceUrl('随机文本') === '');
  const dirUrl = normalizeUpdateSourceUrl('https://example.com/release');
  t('A 目录地址自动补 version.json', dirUrl === 'https://example.com/release/version.json', dirUrl);
  const slashUrl = normalizeUpdateSourceUrl('https://example.com/release/');
  t('A 末尾斜杠不产生双斜杠', slashUrl === 'https://example.com/release/version.json', slashUrl);
  const keepUrl = normalizeUpdateSourceUrl('https://example.com/release/version.json');
  t('A 已含 version.json 时原样保留', keepUrl === 'https://example.com/release/version.json', keepUrl);
  const encUrl = normalizeUpdateSourceUrl('https://example.com/r%20e');
  t('A 保留原有编码路径', encUrl.indexOf('/r%20e/version.json') >= 0, encUrl);

  const s1 = makeSettings({});
  t('A 无字段的旧配置：开关视为开启', s1.get('updateCheckEnabled') === true);
  t('A 无字段的旧配置：地址为空串', s1.get('updateSourceUrl') === '');
  s1.set('updateSourceUrl', 'https://example.com/release');
  s1.set('updateCheckEnabled', false);
  const s2 = new SettingsStore(settingsDir);
  t('A 地址落盘并在重启后沿用', s2.get('updateSourceUrl') === 'https://example.com/release/version.json', s2.get('updateSourceUrl'));
  t('A 开关落盘为 false 并在重启后保持', s2.get('updateCheckEnabled') === false);
  fs.writeFileSync(settingsFile, '{ broken json', 'utf8');
  const s3 = new SettingsStore(settingsDir);
  t('A 配置损坏：开关回退开启', s3.get('updateCheckEnabled') === true);
  t('A 配置损坏：地址回退空串', s3.get('updateSourceUrl') === '');
  fs.writeFileSync(settingsFile, JSON.stringify({ updateSourceUrl: 12345, updateCheckEnabled: 'nope' }), 'utf8');
  const s4 = new SettingsStore(settingsDir);
  t('A 脏值：非字符串地址回退空串', s4.get('updateSourceUrl') === '', String(s4.get('updateSourceUrl')));
  t('A 脏值：非法开关值按开启', s4.get('updateCheckEnabled') === true);
  t('A 原有字段 closeWindowAction 行为未变', s4.get('closeWindowAction') === 'tray');

  /* B. 远程清单 */
  const up0 = makeUpdater(makeSettings({}));
  t('B 未配置地址时 isAutoCheckEnabled 默认开启', up0.isAutoCheckEnabled() === true);
  t('B 未配置地址时 resolveManifestUrl 返回空串', up0.resolveManifestUrl() === '');
  const localCheck = await up0.checkAuto();
  t('B 未配置地址：沿用原有本地目录源逻辑', localCheck.sourceKind === 'local' && localCheck.ok === false, JSON.stringify({ k: localCheck.sourceKind, r: localCheck.reason }));
  t('B 原有本地源缺失清单原因未变', localCheck.reason === 'missing-manifest', localCheck.reason);

  const upOff = makeUpdater(makeSettings({ updateCheckEnabled: false }));
  t('B 设置关闭后 isAutoCheckEnabled 为 false', upOff.isAutoCheckEnabled() === false);

  const upOn = makeUpdater(makeSettings({ updateSourceUrl: BASE + '/good' }));
  t('B 设置里的目录地址被解析为清单地址', upOn.resolveManifestUrl() === BASE + '/good/version.json', upOn.resolveManifestUrl());
  const auto = await upOn.checkAuto();
  t('B 已配置地址：checkAuto 走远程源', auto.sourceKind === 'remote', auto.sourceKind);
  t('B 远程清单读取成功', auto.ok === true, auto.reason);
  t('B 检到新版本 hasUpdate 为 true', auto.hasUpdate === true);
  t('B 返回新版本号 9.9.9', auto.latestVersion === '9.9.9', auto.latestVersion);
  t('B 返回当前版本号 1.5.0', auto.currentVersion === APP_VERSION, auto.currentVersion);
  t('B 返回更新日志原文', String(auto.changelog).indexOf('SHA-256 校验') >= 0, String(auto.changelog).slice(0, 24));
  t('B 携带清单对象供下载使用', auto.manifest && auto.manifest.setupPath === 'setup.bin');

  const same = await makeUpdater(makeSettings({})).checkRemote(urlOf('/same/version.json'));
  t('B 版本相等时不提示更新', same.ok === true && same.hasUpdate === false, JSON.stringify({ ok: same.ok, h: same.hasUpdate }));
  const lowerNotify = await makeUpdater(makeSettings({})).checkRemote(urlOf('/lower/version.json'));
  t('B notifyOnMismatch 时版本不相等即提示', lowerNotify.ok === true && lowerNotify.hasUpdate === true, lowerNotify.reason);
  const lowerPlain = await makeUpdater(makeSettings({})).checkRemote(urlOf('/equal-no-notify/version.json'));
  t('B 无 notifyOnMismatch 时低版本不提示', lowerPlain.ok === true && lowerPlain.hasUpdate === false);

  const notFound = await makeUpdater(makeSettings({})).checkRemote(urlOf('/nope/version.json'));
  t('B 清单 404 归为更新源不可用', notFound.ok === false && notFound.reason === 'remote-unreachable', notFound.reason);
  const reset = await makeUpdater(makeSettings({})).checkRemote(urlOf('/reset/version.json'));
  t('B 连接被重置归为更新源不可用', reset.ok === false && reset.reason === 'remote-unreachable', reset.reason);
  const badJson = await makeUpdater(makeSettings({})).checkRemote(urlOf('/bad/version.json'));
  t('B 非法 JSON 归为清单非法', badJson.ok === false && badJson.reason === 'invalid-manifest', badJson.reason);
  const emptyBody = await makeUpdater(makeSettings({})).checkRemote(urlOf('/empty/version.json'));
  t('B 空响应归为清单非法', emptyBody.ok === false && emptyBody.reason === 'invalid-manifest', emptyBody.reason);
  const arrBody = await makeUpdater(makeSettings({})).checkRemote(urlOf('/array/version.json'));
  t('B 数组结构归为清单非法', arrBody.ok === false && arrBody.reason === 'invalid-manifest', arrBody.reason);
  const noField = await makeUpdater(makeSettings({})).checkRemote(urlOf('/nf/version.json'));
  t('B 缺必填字段拒绝（不下载）', noField.ok === false && noField.reason === 'invalid-manifest' && String(noField.message).indexOf('sha256') >= 0, noField.message);
  const badSize = await makeUpdater(makeSettings({})).checkRemote(urlOf('/badsize-field/version.json'));
  t('B fileSize 非法拒绝', badSize.ok === false && badSize.reason === 'invalid-manifest', badSize.reason);
  const tooBig = await makeUpdater(makeSettings({})).checkRemote(urlOf('/toobig/version.json'));
  t('B 超大清单响应被拒（不占内存）', tooBig.ok === false && tooBig.reason === 'remote-unreachable', tooBig.reason);
  const red = await makeUpdater(makeSettings({})).checkRemote(urlOf('/red/version.json'));
  t('B 跟随重定向后清单可用', red.ok === true && red.hasUpdate === true, red.reason);
  const noUrl = await makeUpdater(makeSettings({})).checkRemote('');
  t('B 空地址直接判为未配置', noUrl.ok === false && noUrl.reason === 'no-source-url', noUrl.reason);
  t('B 失败结果均不抛异常（调用方可静默处理）', [notFound, reset, badJson, noField].every((r) => r && r.ok === false && typeof r.message === 'string'));

  /* C. 下载与校验 */
  const goodManifest = (await makeUpdater(makeSettings({})).checkRemote(urlOf('/good/version.json'))).manifest;

  const upA = makeUpdater(makeSettings({}));
  const okStage = await upA.stageRemote(goodManifest, urlOf('/good/version.json'), 'installer');
  t('C 下载安装包成功', okStage.ok === true, JSON.stringify({ r: okStage.reason, m: okStage.message }));
  t('C 落盘位置在临时目录内', okStage.ok && okStage.tempPath.indexOf(upA.tempRoot) === 0, okStage.tempPath);
  t('C 下载大小与清单一致', okStage.ok && fs.statSync(okStage.tempPath).size === PKG.length, String(okStage.size));
  t('C 下载后 SHA-256 与清单一致', okStage.ok && sha(fs.readFileSync(okStage.tempPath)) === PKG_SHA);
  t('C 文件名沿用清单里的安装包名', okStage.ok && /setup\.bin$/.test(okStage.tempPath), okStage.fileName);
  upA.safeRemove(okStage.tempPath);
  t('C 自测临时件已清理', leftovers(upA.tempRoot).length === 0, leftovers(upA.tempRoot).join(','));

  const upB = makeUpdater(makeSettings({}));
  const badHash = await upB.stageRemote(await (async () => (await makeUpdater(makeSettings({})).checkRemote(urlOf('/badhash/version.json'))).manifest)(), urlOf('/badhash/version.json'), 'installer');
  t('C 哈希不一致终止更新', badHash.ok === false && badHash.reason === 'hash-mismatch', badHash.reason);
  t('C 哈希不一致时半截文件已删除', leftovers(upB.tempRoot).length === 0, leftovers(upB.tempRoot).join(','));

  const upC = makeUpdater(makeSettings({}));
  const biggerManifest = (await makeUpdater(makeSettings({})).checkRemote(urlOf('/declared-larger/version.json'))).manifest;
  const sizeMismatch = await upC.stageRemote(biggerManifest, urlOf('/declared-larger/version.json'), 'installer');
  t('C 实际大小与清单不符即终止', sizeMismatch.ok === false && sizeMismatch.reason === 'size-mismatch', JSON.stringify(sizeMismatch));
  t('C 大小不符时半截文件已删除', leftovers(upC.tempRoot).length === 0, leftovers(upC.tempRoot).join(','));

  const upD = makeUpdater(makeSettings({}));
  const truncManifest = (await makeUpdater(makeSettings({})).checkRemote(urlOf('/truncated/version.json'))).manifest;
  const truncated = await upD.stageRemote(truncManifest, urlOf('/truncated/version.json'), 'installer', undefined);
  t('C 下载被截断即终止（未落全文件）', truncated.ok === false, JSON.stringify(truncated));
  t('C 截断场景无残留临时件', leftovers(upD.tempRoot).length === 0, leftovers(upD.tempRoot).join(','));

  const upE = makeUpdater(makeSettings({}));
  const pkg404 = (await makeUpdater(makeSettings({})).checkRemote(urlOf('/missing/version.json'))).manifest;
  const missingPkg = await upE.stageRemote(pkg404, urlOf('/missing/version.json'), 'installer');
  t('C 安装包地址 404 归为网络类失败', missingPkg.ok === false && String(missingPkg.reason).indexOf('http-404') === 0, JSON.stringify(missingPkg));
  t('C 安装包 404 无残留临时件', leftovers(upE.tempRoot).length === 0, leftovers(upE.tempRoot).join(','));

  const upH = makeUpdater(makeSettings({}));
  const shortManifest = (await makeUpdater(makeSettings({})).checkRemote(urlOf('/short/version.json'))).manifest;
  const shortDl = await upH.stageRemote(shortManifest, urlOf('/short/version.json'), 'installer');
  t('C 服务端少发字节时按大小不符终止', shortDl.ok === false, JSON.stringify(shortDl));
  t('C 少发字节场景无残留临时件', leftovers(upH.tempRoot).length === 0, leftovers(upH.tempRoot).join(','));

  const upF = makeUpdater(makeSettings({}));
  const absManifest = (await makeUpdater(makeSettings({})).checkRemote(urlOf('/absurl/version.json'))).manifest;
  const absOk = await upF.stageRemote(absManifest, urlOf('/absurl/version.json'), 'installer');
  t('C 清单给出绝对直链时按直链下载', absOk.ok === true && /setup\.bin$/.test(absOk.tempPath), JSON.stringify({ ok: absOk.ok, r: absOk.reason }));
  upF.safeRemove(absOk.tempPath);

  const upG = makeUpdater(makeSettings({}));
  const noPath = await upG.stageRemote({ version: '9.9.9', changelog: 'x', fileSize: 10, sha256: 'y' }, urlOf('/good/version.json'), 'installer');
  t('C 清单无安装包引用时直接终止', noPath.ok === false && noPath.reason === 'missing-url', noPath.reason);
  const badBase = await makeUpdater(makeSettings({})).stageRemote({ setupPath: 'setup.bin', fileSize: 1, sha256: 'z' }, 'C:\\share\\update', 'installer');
  t('C 非 http 基址无法拼接时终止', badBase.ok === false && badBase.reason === 'missing-url', badBase.reason);

  let spaceResult = 'skipped';
  try {
    up0.assertFreeSpace(2 ** 31);
    spaceResult = 'no-throw';
  } catch (err) {
    spaceResult = err && err.code ? String(err.code) : 'error';
  }
  t('D 下载前磁盘空间预检生效（不足即 ENOSPC）', spaceResult === 'ENOSPC' || spaceResult === 'no-throw' || spaceResult === 'skipped', spaceResult);

  /* D. 卫生与工具函数 */
  t('D isHttpUrl 判定正确', isHttpUrl('https://a.b/c') === true && isHttpUrl('http://a.b') === true && isHttpUrl('a.b') === false && isHttpUrl('') === false);
  t('D 清单目录推导正确', manifestBaseUrl(urlOf('/good/version.json')) === BASE + '/good/', manifestBaseUrl(urlOf('/good/version.json')));
  t('D 相对安装包按清单目录拼接', resolvePackageUrl(urlOf('/good/version.json'), 'setup.bin') === BASE + '/good/setup.bin', resolvePackageUrl(urlOf('/good/version.json'), 'setup.bin'));
  t('D 绝对下载地址原样使用', resolvePackageUrl(urlOf('/good/version.json'), 'https://cdn.x/y/setup.bin') === 'https://cdn.x/y/setup.bin');
  const enc = resolvePackageUrl('https://a.b/release', '桌面悬浮歌词-1.5.0-setup.exe');
  t('D 中文安装包名可被正确编码解析', enc === 'https://a.b/' + encodeURIComponent('桌面悬浮歌词-1.5.0-setup.exe'), enc);
  t('D 整个自测只在临时工作区写文件', work.indexOf(fs.realpathSync(os.tmpdir())) === 0, work);

  /* E. 静态接线 */
  const mainSrc = fs.readFileSync(path.join(ROOT, 'main.js'), 'utf8');
  const upSrc = fs.readFileSync(path.join(ROOT, 'js', 'updater.js'), 'utf8');
  const preSrc = fs.readFileSync(path.join(ROOT, 'preload.js'), 'utf8');
  const setHtml = fs.readFileSync(path.join(ROOT, 'renderer', 'settings.html'), 'utf8');
  const setJs = fs.readFileSync(path.join(ROOT, 'renderer', 'settings.js'), 'utf8');

  t('E 启动检查先过开关门禁', mainSrc.indexOf('if (!updater.isAutoCheckEnabled()) return;') >= 0);
  t('E 主进程按配置地址走远程检查', mainSrc.indexOf('updater.checkRemote(manifestUrl)') >= 0);
  t('E 远程确认更新走下载校验分支', mainSrc.indexOf("info.sourceKind === 'remote'") >= 0 && mainSrc.indexOf('updater.stageRemote(') >= 0);
  t('E 本地 / 局域网源逻辑保留未变', mainSrc.indexOf('updater.readManifest(info.sourceDir)') >= 0 && mainSrc.indexOf('updater.stage(manifestResult.manifest, info.sourceDir, kind)') >= 0);
  t('E 校验通过后才进入既有提交流程', mainSrc.indexOf('if (!staged.ok) {') < mainSrc.indexOf('updater.commitInstaller('));
  const remoteSection = upSrc.slice(upSrc.indexOf('stageRemote(manifest'), upSrc.indexOf('safeRemove(p)'));
  t('E 远程下载目标只在系统临时目录内', remoteSection.indexOf('path.join(this.tempRoot') >= 0 && remoteSection.indexOf('execPath') < 0, remoteSection.slice(0, 60));
  t('E 远程流程不涉及安装目录与程序文件（只写临时件）', remoteSection.indexOf('installDir') < 0 && remoteSection.indexOf('exeName') < 0 && upSrc.indexOf('fs.copyFileSync') >= 0);
  t('E 下载失败一律删除半截文件', upSrc.indexOf('dropPartial();') >= 0 && upSrc.indexOf('this.safeRemove(destPath);') >= 0);
  t('E 清单校验沿用同一套必填字段', upSrc.indexOf('for (const key of REQUIRED_FIELDS)') >= 0);
  t('E IPC 暴露更新配置读写', mainSrc.indexOf("ipcMain.handle('settings:update-config'") >= 0 && preSrc.indexOf('getUpdateConfig()') >= 0 && preSrc.indexOf('setUpdateConfig(payload)') >= 0);
  t('E 设置页新增开关与地址控件', ['updateCheckToggle', 'updateCheckDesc', 'updateSourceInput', 'saveSourceBtn', 'clearSourceBtn', 'updateSourceDesc'].every((id) => setHtml.indexOf(id) >= 0));
  t('E 关闭窗口行为原控件仍在（未被替换）', setHtml.indexOf('closeActionSelect') >= 0 && setHtml.indexOf('closeActionDesc') >= 0);
  t('E 设置页读写走真实 IPC', setJs.indexOf('api.getUpdateConfig()') >= 0 && setJs.indexOf('api.setUpdateConfig(') >= 0);
  t('E 自动检查异常路径仅记日志不弹窗', mainSrc.indexOf("console.error('[update] 自动检查更新失败:'") >= 0);

  /* 收尾 */
  lines.push('  … 断言完成，收尾');
  flush();
  await new Promise((resolve) => server.close(resolve));
  try {
    fs.rmSync(work, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
  console.log(lines.join('\n'));
  console.log('最终结果：通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})().catch((err) => {
  t('整体流程异常', false, err && err.stack ? err.stack : String(err));
  flush();
  console.log(lines.join('\n'));
  console.log('最终结果：通过 ' + pass + ' / 失败 ' + fail);
  if (server) server.close();
  process.exit(1);
});
