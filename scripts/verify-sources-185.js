'use strict';

/**
 * v1.8.5 自测：增量包清单（fetchTextAny）并发竞速 / 镜像重试 / 失败收口。
 * 纯 node 运行：node scripts/verify-sources-185.js
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Updater } = require('../js/updater');
const sources = require('../js/update-sources');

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

const wait = (ms, v) => new Promise((resolve) => setTimeout(() => resolve(v), ms));
const ASSET = 'https://github.com/Tina6914/desktop-float-lyrics/releases/download/v1.8.4/files-1.8.4.zip';

function mk(fetchText, tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-185-' + tag + '-'));
  return new Updater({
    app: { getVersion: () => '1.8.4' },
    logger: { log() {}, warn() {}, error() {} },
    fetchText,
    tempRoot: dir,
  });
}

(async () => {
  /* T1 并发竞速：慢源不再拖长总耗时 */
  const calls = [];
  const up1 = mk((url) => {
    calls.push(url);
    if (url.indexOf('gh-proxy.com') >= 0) return wait(30, '{"files":[1]}');
    return wait(600, '{"files":[1]}');
  }, 'race');
  const t0 = Date.now();
  const text = await up1.fetchTextAny(sources.assetCandidates(ASSET));
  const ms = Date.now() - t0;
  t('T1 竞速由最快的镜像胜出（不被 600ms 慢源拖住）', ms < 400, ms);
  t('T1 返回值即该源文本', text === '{"files":[1]}', text);
  t('T1 全部候选同时开跑（请求数 = 候选数）', calls.length === 4, calls.length);

  /* T2 网络类错误给镜像 1 次重试：首次超时、二次成功 */
  const seen = {};
  const up2 = mk((url) => {
    seen[url] = (seen[url] || 0) + 1;
    if (url.indexOf('gh-proxy.cn') >= 0) {
      if (seen[url] === 1) {
        const e = new Error('超时');
        e.code = 'timeout';
        return Promise.reject(e);
      }
      return wait(10, '{"files":[2]}');
    }
    const e = new Error('超时');
    e.code = 'timeout';
    return Promise.reject(e);
  }, 'retry');
  const r2 = await up2.fetchTextAny(sources.assetCandidates(ASSET));
  t('T2 镜像网络错误重试后成功', r2 === '{"files":[2]}', r2);
  const cnUrl = Object.keys(seen).find((u) => u.indexOf('gh-proxy.cn') >= 0);
  t('T2 该镜像被调用 2 次（含 1 次重试）', seen[cnUrl] === 2, seen[cnUrl]);

  /* T3 HTTP 状态码不重试 */
  const seen3 = {};
  const up3 = mk((url) => {
    seen3[url] = (seen3[url] || 0) + 1;
    const e = new Error('HTTP 404');
    e.code = 'http-404';
    return Promise.reject(e);
  }, 'no-retry');
  let err3 = null;
  try {
    await up3.fetchTextAny(sources.assetCandidates(ASSET));
  } catch (e) {
    err3 = e;
  }
  t('T3 全源 HTTP 404 → reject', !!err3);
  t(
    'T3 HTTP 状态码不重试（每候选 1 次）',
    Object.values(seen3).every((n) => n === 1) && Object.keys(seen3).length === 4,
    JSON.stringify(seen3)
  );

  /* T4 官方不重试（25s 已很长，重试只会翻倍） */
  const seen4 = {};
  const up4 = mk((url) => {
    seen4[url] = (seen4[url] || 0) + 1;
    const e = new Error('超时');
    e.code = 'timeout';
    return Promise.reject(e);
  }, 'official-once');
  let err4 = null;
  try {
    await up4.fetchTextAny(sources.assetCandidates(ASSET));
  } catch (e) {
    err4 = e;
  }
  const offUrl = Object.keys(seen4).find((u) => u.indexOf('github.com') >= 0 && !/gh-proxy|ghproxy/.test(u));
  t('T4 官方候选只发 1 次请求', seen4[offUrl] === 1, seen4[offUrl]);

  /* T5 空候选直接 reject（行为不变） */
  let err5 = null;
  try {
    await up1.fetchTextAny([]);
  } catch (e) {
    err5 = e;
  }
  t('T5 空候选 reject missing-url', !!err5 && err5.code === 'missing-url', err5 && err5.code);

  /* T6 主清单竞速并发提到 3：3 个目标同时开跑 + 第 4 个回退 */
  const seen6 = [];
  const up6 = mk((url) => {
    seen6.push(url);
    const e = new Error('x');
    e.code = 'http-500';
    return Promise.reject(e);
  }, 'manifest3');
  const targets = sources.buildManifestTargets(
    'https://github.com/Tina6914/desktop-float-lyrics/releases/latest/download/version.json',
    { officialTimeoutMs: 5000, mirrorTimeoutMs: 3000 }
  );
  await up6.readManifestAny(targets);
  t('T6 readManifestAny 4 个目标全覆盖（3 竞速 + 1 回退）', seen6.length === 4 && new Set(seen6).size === 4, seen6.length);

  console.log('\n最终结果：通过 ' + pass + ' / 失败 ' + fail);
  process.exit(fail ? 1 : 0);
})();