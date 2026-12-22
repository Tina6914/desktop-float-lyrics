'use strict';

/**
 * v1.6.5 专项：下载速度与剩余时间
 *
 * 覆盖两件事：
 *   1) `js/rate.js` 的纯函数口径（速率、ETA、格式化、样本窗口）——含容易出错的边界：
 *      跨度不足、进度停滞、续传回退、总量未知、极慢网导致 ETA 超长。
 *   2) 渲染层真的接上了这套计算（html 引入顺序 + renderProgress 文案拼装），
 *      避免「函数写好了但界面没显示」。
 *
 * 纯 Node，无 DOM、无网络。
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const RATE = require(path.join(ROOT, 'js', 'rate.js'));

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'dfl-up165-'));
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
    fs.writeFileSync(
      RESULT,
      ['结果：通过 ' + pass + ' / 失败 ' + fail].concat(lines).join('\n') + '\n',
      'utf8'
    );
  } catch (_) {
    /* ignore */
  }
}

const MB = 1024 * 1024;

(function main() {
  lines.push('--- v1.6.5 下载速度与剩余时间专项 ---');

  /* ===== A 模块形态与常量 ===== */
  const keys = ['WINDOW_MS', 'MIN_SPAN_MS', 'LONG_ETA_SEC', 'computeRate', 'formatSpeed', 'formatEta', 'pushSample'];
  t('A 模块导出 7 个成员', keys.every((k) => RATE[k] !== undefined), keys.filter((k) => RATE[k] === undefined).join(','));
  t(
    'A 常量口径：窗口 3 s / 最小跨度 800 ms / 长 ETA 3600 s',
    RATE.WINDOW_MS === 3000 && RATE.MIN_SPAN_MS === 800 && RATE.LONG_ETA_SEC === 3600,
    [RATE.WINDOW_MS, RATE.MIN_SPAN_MS, RATE.LONG_ETA_SEC].join('/')
  );

  /* ===== B computeRate 边界 ===== */
  t('B 单样本不出速度', RATE.computeRate([{ t: 0, loaded: 0 }], 1000, 10 * MB, 1000) === null);
  t(
    'B 跨度不足 800 ms 不出速度（首帧不乱跳）',
    RATE.computeRate([{ t: 0, loaded: 0 }, { t: 500, loaded: MB }], 500, 10 * MB, MB) === null
  );

  const s2 = [{ t: 0, loaded: 0 }, { t: 2000, loaded: 2 * MB }];
  const r2 = RATE.computeRate(s2, 2000, 8 * MB, 2 * MB);
  t('B 2 s 涨 2 MB → 约 1.0 MB/s', r2 && Math.abs(r2.bps - MB) < 2, r2 ? r2.bps : 'null');
  t('B 剩余 6 MB @1 MB/s → 6 秒', r2 && r2.etaSec === 6, r2 ? r2.etaSec : 'null');

  t(
    'B 进度停滞（Δ=0）不出速度',
    RATE.computeRate([{ t: 0, loaded: MB }, { t: 2000, loaded: MB }], 2000, 8 * MB, MB) === null
  );
  t(
    'B 进度回退（Δ<0）不出速度',
    RATE.computeRate([{ t: 0, loaded: 2 * MB }, { t: 2000, loaded: MB }], 2000, 8 * MB, MB) === null
  );

  const rNoTotal = RATE.computeRate(s2, 2000, 0, 2 * MB);
  t('B 总量未知：给速度、不给 ETA', rNoTotal && rNoTotal.bps > 0 && rNoTotal.etaSec === null, JSON.stringify(rNoTotal));

  const rSlow = RATE.computeRate([{ t: 0, loaded: 0 }, { t: 2000, loaded: 1 }], 2000, 60 * MB, 1);
  t('B 极慢网速度仍为正数（0.5 B/s）', rSlow && Math.abs(rSlow.bps - 0.5) < 0.001, rSlow ? rSlow.bps : 'null');
  t('B 极慢网 ETA 落到「剩余时间较长」', RATE.formatEta(rSlow.etaSec) === '剩余时间较长', RATE.formatEta(rSlow.etaSec));

  /* ===== C pushSample 窗口维护 ===== */
  let acc = [];
  acc = RATE.pushSample(acc, 1000, 0).samples;
  acc = RATE.pushSample(acc, 1500, MB).samples;
  t('C 正常递增不重置窗口', acc.length === 2 && acc[1].loaded === MB, acc.length + '/' + acc[1].loaded);

  const back = RATE.pushSample(acc, 1800, Math.round(MB / 2));
  t('C 进度回退 → 重置窗口且只留新样本', back.reset === true && back.samples.length === 1, JSON.stringify(back.samples));

  const stale = RATE.pushSample([{ t: 0, loaded: 0 }, { t: 100, loaded: 10 }], 5000, 20);
  t('C 距末样本超 3 s → 重置窗口', stale.reset === true && stale.samples.length === 1, JSON.stringify(stale.samples));

  const trimmed = RATE.pushSample([{ t: 0, loaded: 0 }, { t: 2000, loaded: 1 }, { t: 4000, loaded: 2 }], 4200, 3);
  t('C 窗口只保留最近 3 s 样本（丢掉 t=0）', trimmed.samples.length === 3 && trimmed.samples[0].t === 2000, JSON.stringify(trimmed.samples));

  /* ===== D formatSpeed ===== */
  t('D 512 B/s 用小单位', RATE.formatSpeed(512) === '512 B/s', RATE.formatSpeed(512));
  t('D 2048 B/s → 2 KB/s', RATE.formatSpeed(2048) === '2 KB/s', RATE.formatSpeed(2048));
  t('D 5 MB/s 保留一位小数', RATE.formatSpeed(5 * MB) === '5.0 MB/s', RATE.formatSpeed(5 * MB));
  t('D 非法值返回空串', RATE.formatSpeed(0) === '' && RATE.formatSpeed(-1) === '' && RATE.formatSpeed(NaN) === '');

  /* ===== E formatEta ===== */
  t('E ≤1 s → 即将完成', RATE.formatEta(0) === '即将完成' && RATE.formatEta(1) === '即将完成');
  t('E 30 s → 剩余 30 秒', RATE.formatEta(30) === '剩余 30 秒', RATE.formatEta(30));
  t('E 90 s → 剩余 1 分 30 秒', RATE.formatEta(90) === '剩余 1 分 30 秒', RATE.formatEta(90));
  t('E 120 s → 剩余 2 分', RATE.formatEta(120) === '剩余 2 分', RATE.formatEta(120));
  t('E 7200 s → 剩余时间较长', RATE.formatEta(7200) === '剩余时间较长', RATE.formatEta(7200));
  t('E 非法值返回空串', RATE.formatEta(NaN) === '' && RATE.formatEta(-5) === '');

  /* ===== F 渲染层接线 ===== */
  const html = fs.readFileSync(path.join(ROOT, 'renderer', 'update.html'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'renderer', 'update.js'), 'utf8');
  const rateIdx = html.indexOf('../js/rate.js');
  const updIdx = html.indexOf('update.js');
  t('F 更新窗在 update.js 之前引入 rate.js', rateIdx > 0 && updIdx > rateIdx, rateIdx + '/' + updIdx);
  t(
    'F 渲染层调用 pushSample/computeRate/formatSpeed/formatEta',
    js.indexOf('RATE.pushSample') >= 0 && js.indexOf('RATE.computeRate') >= 0 && js.indexOf('RATE.formatSpeed') >= 0 && js.indexOf('RATE.formatEta') >= 0
  );
  t('F 进度文案拼装含 rateNote（速度与 ETA 同一行）', js.indexOf('${rateNote}${retryNote}') >= 0, '');
  t('F 隐藏进度条时清空采样窗口', /hideProgress\(\)\s*\{[\s\S]{0,200}resetRate\(\)/.test(js), '');

  /* ===== G 助手拉起通道（与 160 协同的静态证据） ===== */
  const upSrc = fs.readFileSync(path.join(ROOT, 'js', 'updater.js'), 'utf8');
  t('G 主路径为 wscript（不再首选 cmd 中继）', /const primary = launchWscriptRelay\(\);/.test(upSrc), '');
  t('G wscript 失败时退 cmd 中继', /tag === 'wscript' && !triedCmd/.test(upSrc), '');
  t('G cmd 兜底仍保留 start /b 中继实现', upSrc.indexOf("'/c', 'start', '', '/b', 'powershell.exe'") >= 0, '');

  flush();
  try {
    fs.rmSync(work, { recursive: true, force: true });
  } catch (_) {
    /* ignore */
  }
  console.log(lines.join('\n'));
  console.log('\n结果：通过 ' + pass + ' / 失败 ' + fail);
  process.exitCode = fail > 0 ? 1 : 0;
})();