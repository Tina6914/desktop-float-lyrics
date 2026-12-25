'use strict';

/**
 * v1.8.4 自测：更新源候选（纯函数）＋ 清单多源竞速/回退。
 * 纯 node 运行：node scripts/verify-sources-184.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sources = require('../js/update-sources');
const { Updater } = require('../js/updater');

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

const OFFICIAL = 'https://github.com/Tina6914/desktop-float-lyrics/releases/latest/download/version.json';
const MIRROR_URL = 'https://gh-proxy.com/' + OFFICIAL;
const MF = JSON.stringify({
  version: '1.8.4',
  changelog: 'x',
  setupPath: 'floatlyrics-1.8.4-setup.exe',
  fileSize: 123,
  sha256: 'a'.repeat(64),
});

const wait = (ms, v) => new Promise((resolve) => setTimeout(() => resolve(v), ms));

function mk(fetchText, tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-src-' + tag + '-'));
  return new Updater({
    app: { getVersion: () => '1.8.3' },
    logger: { log() {}, warn() {}, error() {} },
    fetchText,
    tempRoot: dir,
  });
}

/* ---------------- T1 纯函数 ---------------- */

t('T1 wrap 官方地址加上镜像前缀', sources.wrap('https://gh-proxy.com/', OFFICIAL) === MIRROR_URL);
t('T1 wrap 已包裹地址不重复包裹', sources.wrap('https://gh-proxy.com/', MIRROR_URL) === MIRROR_URL);
t(
  'T1 wrap 第三方非 GitHub 域原样返回',
  sources.wrap('https://gh-proxy.com/', 'https://example.com/a/version.json') === 'https://example.com/a/version.json'
);
t('T1 unwrap 还原官方地址', sources.unwrap(MIRROR_URL) === OFFICIAL);
t('T1 mirrorOf 识别镜像并还原', (sources.mirrorOf(MIRROR_URL) || {}).name === 'gh-proxy.com');
const targets = sources.buildManifestTargets(OFFICIAL, { officialTimeoutMs: 25000, mirrorTimeoutMs: 8000 });
t('T1 buildManifestTargets 共 1 官方 + 3 镜像', targets.length === 4, targets.length);
t(
  'T1 候选顺序：官方在前，镜像按实测速度序',
  targets[0].name === 'official' &&
    targets[1].name === 'gh-proxy.com' &&
    targets[2].name === 'gh-proxy.cn' &&
    targets[3].name === 'ghproxy.net',
  targets.map((x) => x.name).join(',')
);
t('T1 镜像目标带 8s 超时、官方带 25s 超时', targets[1].timeoutMs === 8000 && targets[0].timeoutMs === 25000);

const candsOfficial = sources.assetCandidates(OFFICIAL.replace(/version\.json$/, 'floatlyrics-1.8.4-setup.exe'));
t('T1 资产候选：镜像优先、官方最后', candsOfficial[0].name === 'gh-proxy.com' && candsOfficial[candsOfficial.length - 1].name === 'official', candsOfficial.map((x) => x.name).join(','));
t('T1 资产候选共 4 条（3 镜像 + 官方）', candsOfficial.length === 4, candsOfficial.length);
const candsMirror = sources.assetCandidates('https://ghproxy.net/https://github.com/a/b/releases/download/v1/x.zip');
t('T1 清单来自 ghproxy.net 时该镜像排第一', candsMirror[0].name === 'ghproxy.net', candsMirror.map((x) => x.name).join(','));
t('T1 资产候选无重复', new Set(candsMirror.map((x) => x.url)).size === candsMirror.length);
const candsThird = sources.assetCandidates('https://dl.example.com/setup.exe');
t('T1 第三方自建源只有自身一条（行为不变）', candsThird.length === 1 && candsThird[0].url === 'https://dl.example.com/setup.exe');
t('T1 sourceLabel 中文文案', sources.sourceLabel('official') === '官方源' && sources.sourceLabel('gh-proxy.com').indexOf('国内镜像') === 0);

/* ---------------- T2 竞速 ---------------- */

(async () => {
  const t0 = Date.now();
  const up2 = mk(
    (url) => (url.indexOf('gh-proxy.com') >= 0 ? wait(40, MF) : wait(600, MF)),
    'race'
  );
  const r2 = await up2.readManifestAny(
    sources.buildManifestTargets(OFFICIAL, { officialTimeoutMs: 5000, mirrorTimeoutMs: 5000 })
  );
  const ms2 = Date.now() - t0;
  t('T2 竞速先返回的镜像胜出', !!(r2 && r2.ok && r2.sourceName === 'gh-proxy.com'), r2 && r2.sourceName);
  t('T2 竞速总耗时不因慢源而拖长', ms2 < 400, ms2 + 'ms');
  t('T2 竞速结果保留清单内容', !!(r2.manifest && r2.manifest.version === '1.8.4'));

  /* ---------------- T3 顺序回退 ---------------- */

  const up3 = mk((url) => {
    if (url.indexOf('ghproxy.net') >= 0) return wait(30, MF);
    const err = new Error('boom');
    err.code = 'http-502';
    return Promise.reject(err);
  }, 'fallback');
  const r3 = await up3.readManifestAny(
    sources.buildManifestTargets(OFFICIAL, { officialTimeoutMs: 5000, mirrorTimeoutMs: 5000 })
  );
  t('T3 官方与镜像1 失败后回退到 ghproxy.net', !!(r3 && r3.ok && r3.sourceName === 'ghproxy.net'), r3 && r3.sourceName);
  t('T3 记录尝试过的源', !!(r3.tried && r3.tried.length >= 3), r3.tried && r3.tried.length);

  /* ---------------- T4 全源失败 ---------------- */

  const up4 = mk((url) => {
    const err = new Error('down-' + url.length);
    err.code = 'http-500';
    return Promise.reject(err);
  }, 'allfail');
  const r4 = await up4.readManifestAny(
    sources.buildManifestTargets(OFFICIAL, { officialTimeoutMs: 5000, mirrorTimeoutMs: 5000 })
  );
  t('T4 全源失败返回 ok=false', !!(r4 && r4.ok === false), r4 && r4.ok);
  t('T4 失败文案列出所有源', /所有更新源都不可用/.test(String(r4.message)), r4.message);
  t('T4 失败时记录 4 个源的尝试结果', !!(r4.tried && r4.tried.length === 4), r4.tried && r4.tried.length);

  /* ---------------- T5 非法清单跳过 ---------------- */

  const up5 = mk((url) => {
    if (url.indexOf('gh-proxy.com') >= 0) return wait(20, 'not-json');
    if (url.indexOf('gh-proxy.cn') >= 0) return wait(30, JSON.stringify({ version: '' }));
    return wait(60, MF);
  }, 'badjson');
  const r5 = await up5.readManifestAny(
    sources.buildManifestTargets(OFFICIAL, { officialTimeoutMs: 5000, mirrorTimeoutMs: 5000 })
  );
  t('T5 镜像返回非 JSON 被跳过、官方胜出', !!(r5 && r5.ok && r5.sourceName === 'official'), r5 && r5.sourceName);
  t('T5 非法清单原因记录在案', !!(r5.tried || []).some((x) => x.reason === 'manifest-parse'), JSON.stringify(r5.tried || []));

  /* ---------------- 附带：checkRemoteAny 只在默认源启用多源 ---------------- */

  let calls = 0;
  const up6 = mk((url) => {
    calls += 1;
    return wait(10, MF);
  }, 'single');
  const r6 = await up6.checkRemoteAny('https://example.com/version.json', 'debug');
  t('T6 非默认来源走单源（不多发镜像请求）', !!(r6 && r6.ok) && calls === 1, 'calls=' + calls);

  console.log('\n最终结果：通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})();