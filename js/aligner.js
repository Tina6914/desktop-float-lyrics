'use strict';

/**
 * 字粒度双指针对齐（阶段 2 需求 5 / 6）
 *
 * 规则：
 * - ASR 只提供时间轴，文字仅作匹配锚点；最终文字一律使用标准文本。
 * - 字相同：保留当前 ASR 时间戳；
 * - 字不同：先在小窗口内向前滑动 ASR 字流，命中则跳过 ASR 多余字（防漏句错位）；
 * - 仍未命中：直接填入标准字，绑定当前 ASR 段时间戳，ASR 指针不前进（禁止序号绑定）。
 */

const PUNCT_RE = /[\s，。！？、,.!?;；:：'"“”‘’（）()《》〈〉【】\[\]{}<>\-—…~·`@#$%^&*+=|\\/]/;
const PRELUDE_OUTRO_RE = /^[【\[（(]?\s*(前奏|尾声)\s*[】\]）)]?$/;

function isPreludeOrOutroLine(line) {
  const compact = String(line || '').replace(/\s+/g, '');
  if (!compact) return false;
  return PRELUDE_OUTRO_RE.test(compact) || compact === '前奏' || compact === '尾声';
}

/**
 * 过滤单独成行的「前奏」「尾声」，返回过滤后的行与过滤明细
 */
function filterPreludeOutro(lines) {
  const kept = [];
  const removed = [];
  lines.forEach((line, index) => {
    if (isPreludeOrOutroLine(line)) {
      removed.push({ index, text: String(line).trim() });
    } else {
      kept.push(String(line));
    }
  });
  return { lines: kept, removed };
}

/**
 * 拆分用于比对的字符（去掉空白与标点，保留中英文数字）
 */
function toComparableChars(text) {
  const out = [];
  for (const ch of String(text || '').normalize('NFKC')) {
    if (PUNCT_RE.test(ch)) continue;
    out.push(ch);
  }
  return out;
}

/**
 * 将纯文本切分为标准句：去空行、去前奏尾声，返回 { lines, removed }
 */
function splitStandardLines(plainText) {
  const raw = String(plainText || '').replace(/\r\n?/g, '\n').split('\n');
  const normalized = raw.map((l) => l.trim()).filter((l) => l.length > 0);
  const filtered = filterPreludeOutro(normalized);
  return {
    lines: filtered.lines.map((text, index) => ({ index, text })),
    removed: filtered.removed,
  };
}

function median(values) {
  if (!values.length) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/**
 * 主对齐函数
 * @param {Array<{index:number,text:string}>} stdLines 过滤后的标准句
 * @param {Array<{start:number,end:number,text:string}>} asrSegments ASR 分段（秒）
 * @param {{windowSize?:number,audioDurationMs?:number}} options
 */
function align(stdLines, asrSegments, options = {}) {
  const windowSize = Number.isInteger(options.windowSize) ? options.windowSize : 8;
  const audioDurationMs = Number.isFinite(options.audioDurationMs) ? options.audioDurationMs : 0;

  const asrChars = [];
  asrSegments.forEach((seg, si) => {
    const startMs = Math.max(0, Math.round(Number(seg.start) * 1000));
    const endMs = Math.max(startMs, Math.round(Number(seg.end) * 1000));
    for (const ch of toComparableChars(seg.text)) {
      asrChars.push({ ch, si, startMs, endMs });
    }
  });

  const stdChars = [];
  stdLines.forEach((line, li) => {
    for (const ch of toComparableChars(line.text)) {
      stdChars.push({ ch, li });
    }
  });

  const bindings = [];
  const log = [];
  let j = 0;
  let matchedChars = 0;

  for (let i = 0; i < stdChars.length; i++) {
    const std = stdChars[i];
    const cur = j < asrChars.length ? asrChars[j] : null;

    if (cur && cur.ch === std.ch) {
      bindings.push({ ch: std.ch, li: std.li, si: cur.si, startMs: cur.startMs, matched: true });
      matchedChars++;
      if (log.length < 400) log.push({ i, j, ch: std.ch, action: 'match', seg: cur.si });
      j++;
      continue;
    }

    let found = -1;
    for (let k = 1; k <= windowSize && j + k < asrChars.length; k++) {
      if (asrChars[j + k].ch === std.ch) {
        found = j + k;
        break;
      }
    }

    if (found >= 0) {
      const target = asrChars[found];
      bindings.push({ ch: std.ch, li: std.li, si: target.si, startMs: target.startMs, matched: true });
      matchedChars++;
      if (log.length < 400) log.push({ i, j, ch: std.ch, action: 'slide', skipped: found - j, seg: target.si });
      j = found + 1;
    } else {
      const anchor = cur || (asrChars.length ? asrChars[asrChars.length - 1] : null);
      bindings.push({
        ch: std.ch,
        li: std.li,
        si: anchor ? anchor.si : -1,
        startMs: anchor ? anchor.startMs : 0,
        matched: false,
      });
      if (log.length < 400) log.push({ i, j: Math.min(j, asrChars.length - 1), ch: std.ch, action: 'fill', seg: anchor ? anchor.si : -1 });
    }
  }

  const perLine = new Map();
  for (const b of bindings) {
    if (!perLine.has(b.li)) perLine.set(b.li, { matchedStarts: [], allStarts: [] });
    const bucket = perLine.get(b.li);
    bucket.allStarts.push(b.startMs);
    if (b.matched) bucket.matchedStarts.push(b.startMs);
  }

  const units = stdLines.map((line, li) => {
    const bucket = perLine.get(li) || { matchedStarts: [], allStarts: [] };
    const startMs = median(bucket.matchedStarts) ?? (bucket.allStarts.length ? bucket.allStarts[0] : 0);
    return {
      index: li,
      text: line.text,
      startMs: Math.max(0, startMs || 0),
      endMs: null,
      charCount: bucket.allStarts.length,
      matchedChars: bucket.matchedStarts.length,
    };
  });

  for (let i = 0; i < units.length; i++) {
    const next = units[i + 1];
    if (next && next.startMs > units[i].startMs) {
      units[i].endMs = next.startMs;
    } else {
      units[i].endMs = audioDurationMs > units[i].startMs ? audioDurationMs : units[i].startMs + 4000;
    }
  }

  const stats = {
    asrSentences: asrSegments.length,
    stdSentences: stdLines.length,
    asrChars: asrChars.length,
    stdChars: stdChars.length,
    matchedChars,
    matchRate: stdChars.length ? Number((matchedChars / stdChars.length).toFixed(4)) : 0,
    sentencesSame: asrSegments.length === stdLines.length,
  };

  return { units, stats, log };
}

module.exports = {
  align,
  splitStandardLines,
  filterPreludeOutro,
  isPreludeOrOutroLine,
  toComparableChars,
};