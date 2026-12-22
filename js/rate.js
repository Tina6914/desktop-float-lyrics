'use strict';

/**
 * v1.6.5：下载速度与预计剩余时间（纯函数，渲染层与 Node 测试共用）。
 *
 * 设计约束：
 * - 滑动窗口 3 s；首末样本跨度不足 800 ms 不报速度，避免首帧数字乱跳。
 * - 速率取「窗口内首个样本 → 当前 loaded」的平均值，天然抗抖动。
 * - 样本回退（续传重置 / 重试从 0 起）或超窗由 pushSample 判定并重建窗口，
 *   保证不会算出负速度或虚高速度。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.DFLRate = api;
  }
})(typeof self !== 'undefined' ? self : this, function () {
  const WINDOW_MS = 3000;
  const MIN_SPAN_MS = 800;
  const LONG_ETA_SEC = 3600;

  /**
   * 计算平均速率与剩余时间。
   * @param {Array<{t:number, loaded:number}>} samples 升序样本
   * @param {number} now 当前时间戳
   * @param {number} total 总字节（0/未知时只给速率）
   * @param {number} [loaded] 当前已下载字节（缺省取最后样本）
   * @returns {{bps:number, etaSec:(number|null)}|null} 不足一次有效采样则返回 null
   */
  function computeRate(samples, now, total, loaded) {
    if (!Array.isArray(samples) || samples.length < 2) return null;
    const first = samples[0];
    const lastLoaded = Number.isFinite(Number(loaded))
      ? Number(loaded)
      : Number(samples[samples.length - 1].loaded);
    const spanMs = Number(now) - Number(first.t);
    if (!(spanMs >= MIN_SPAN_MS)) return null;
    const deltaBytes = lastLoaded - Number(first.loaded);
    if (!(deltaBytes > 0)) return null;
    const bps = (deltaBytes * 1000) / spanMs;
    if (!(bps > 0) || !Number.isFinite(bps)) return null;
    const totalNum = Number(total) > 0 ? Number(total) : 0;
    const etaSec = totalNum > 0 ? Math.max(0, Math.round((totalNum - lastLoaded) / bps)) : null;
    return { bps: bps, etaSec: etaSec };
  }

  function formatSpeed(bps) {
    const n = Number(bps);
    if (!(n > 0) || !Number.isFinite(n)) return '';
    if (n < 1024) return Math.round(n) + ' B/s';
    if (n < 1024 * 1024) return Math.round(n / 1024) + ' KB/s';
    return (n / 1024 / 1024).toFixed(1) + ' MB/s';
  }

  function formatEta(sec) {
    const n = Number(sec);
    if (!Number.isFinite(n) || n < 0) return '';
    if (n <= 1) return '即将完成';
    if (n < 60) return '剩余 ' + n + ' 秒';
    if (n < LONG_ETA_SEC) {
      const m = Math.floor(n / 60);
      const s = n % 60;
      return s ? '剩余 ' + m + ' 分 ' + s + ' 秒' : '剩余 ' + m + ' 分';
    }
    return '剩余时间较长';
  }

  /**
   * 追加一个样本，必要时重建窗口。
   * @returns {{samples:Array, reset:boolean}}
   */
  function pushSample(samples, now, loaded) {
    const list = Array.isArray(samples) ? samples.slice() : [];
    const loadedNum = Number(loaded);
    const last = list[list.length - 1];
    let reset = false;
    if (last && (loadedNum < Number(last.loaded) || Number(now) - Number(last.t) > WINDOW_MS)) {
      list.length = 0;
      reset = true;
    }
    list.push({ t: Number(now), loaded: loadedNum });
    while (list.length && Number(now) - Number(list[0].t) > WINDOW_MS) list.shift();
    return { samples: list, reset: reset };
  }

  return {
    WINDOW_MS: WINDOW_MS,
    MIN_SPAN_MS: MIN_SPAN_MS,
    LONG_ETA_SEC: LONG_ETA_SEC,
    computeRate: computeRate,
    formatSpeed: formatSpeed,
    formatEta: formatEta,
    pushSample: pushSample,
  };
});