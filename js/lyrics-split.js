'use strict';

/* v1.9.9 修复：整份规则用一个 IIFE 包住，只暴露 window.LyricsSplit 与 module.exports。
   顶层 `var api` 会与 renderer/prompt.js 的 `const api = window.lyricsAPI` 在浏览器全局作用域撞名，
   导致 prompt 窗口整页脚本报 Identifier 'api' has already been declared（预览序号 / 按钮全失效）。
   内部逻辑保持原样不重排，仅用闭包隔离，避免任何内部标识符泄漏到全局。 */
(function () {
  'use strict';

/**
 * v1.9.9：长句拆分（「识别歌词分割逻辑」）
 *
 * 现场问题：识别出来的歌词会出现一整行很长的句子（ASR 分段本身很长、或来源纯文本一行很长），
 * 预览页与悬浮窗都难读，也不方便逐句校对。
 *
 * 规则（只按「可视字符」计数，空白与标点不计数）：
 * 1) 不超过 MAX_LINE_CHARS 的行原样返回，一个字都不动；
 * 2) 超长时先按句内标点（，。！？、,.!?;；）切，再按累计字数装箱，尽量贴着标点断；
 * 3) 仍是超长片段（中途没有标点）：优先在空格处断，没有空格就按字数硬切；
 * 4) 拆出来的每一段按「字符数比例」摊掉原来的 [startMs, endMs]，时间单调、不越界。
 *
 * 同时供主进程（pipeline）与渲染层（prompt 预览）使用：浏览器里挂到 window.LyricsSplit。
 */

var PUNCT_RE = /[\s，。！？、,.!?;；:：'"“”‘’（）()《》〈〉【】\[\]{}<>\-—…~·`@#$%^&*+=|\\/]/;
var BREAK_PUNCT_RE = /[，。！？、,.!?;；]/;
var MAX_LINE_CHARS = 20;

function countChars(text) {
  var n = 0;
  var s = String(text == null ? '' : text).normalize('NFKC');
  for (var i = 0; i < s.length; i += 1) {
    if (!PUNCT_RE.test(s[i])) n += 1;
  }
  return n;
}

function splitLongText(text, maxChars) {
  var src = String(text == null ? '' : text).trim();
  var max = Math.max(4, Number(maxChars) || MAX_LINE_CHARS);
  if (!src) return [];
  if (countChars(src) <= max) return [src];

  // ① 按标点粗切（标点留在前一段）
  var chunks = [];
  var buf = '';
  for (var i = 0; i < src.length; i += 1) {
    buf += src[i];
    if (BREAK_PUNCT_RE.test(src[i])) {
      chunks.push(buf);
      buf = '';
    }
  }
  if (buf.trim()) chunks.push(buf);

  // ② 贪心装箱：不超过阈值就并到当前行
  var packed = [];
  var line = '';
  for (var c = 0; c < chunks.length; c += 1) {
    var seg = chunks[c];
    if (!line.trim()) {
      line = seg;
      continue;
    }
    if (countChars(line + seg) <= max) {
      line += seg;
    } else {
      packed.push(line.trim());
      line = seg;
    }
  }
  if (line.trim()) packed.push(line.trim());

  // ③ 无标点的超长片段：先找空格，再硬切
  var out = [];
  for (var p = 0; p < packed.length; p += 1) {
    var rest = packed[p];
    while (countChars(rest) > max) {
      var seen = 0;
      var cut = rest.length;
      for (var k = 0; k < rest.length; k += 1) {
        if (!PUNCT_RE.test(rest[k].normalize('NFKC'))) {
          seen += 1;
          if (seen === max) {
            cut = k + 1;
            break;
          }
        }
      }
      var space = rest.lastIndexOf(' ', cut);
      if (space > 0 && countChars(rest.slice(0, space)) >= Math.floor(max / 2)) {
        out.push(rest.slice(0, space).trim());
        rest = rest.slice(space + 1).trim();
      } else {
        out.push(rest.slice(0, cut).trim());
        rest = rest.slice(cut).trim();
      }
    }
    if (rest) out.push(rest);
  }
  return out.filter(function (s) {
    return countChars(s) > 0;
  });
}

/** 把一条轨道按字数拆分并把 [startMs,endMs] 按字符数比例摊开 */
function splitTrack(text, startMs, endMs, maxChars) {
  var start = Number(startMs) || 0;
  var end = Number(endMs);
  var parts = splitLongText(text, maxChars);
  if (parts.length <= 1) return [{ text: String(text == null ? '' : text), startMs: start, endMs: endMs }];
  var weights = parts.map(function (s) {
    return Math.max(1, countChars(s));
  });
  var total = weights.reduce(function (a, b) {
    return a + b;
  }, 0);
  var span = Number.isFinite(end) && end > start ? end - start : 0;
  var out = [];
  var acc = 0;
  for (var i = 0; i < parts.length; i += 1) {
    var s = start + Math.round((span * acc) / total);
    acc += weights[i];
    var e = start + Math.round((span * acc) / total);
    out.push({ text: parts[i], startMs: s, endMs: i === parts.length - 1 ? endMs : e });
  }
  return out;
}

function splitGroupUnit(unit, maxChars) {
  var main = unit.mainTrack;
  var subs = Array.isArray(unit.subTracks) ? unit.subTracks : [];
  var mainParts = main ? splitTrack(main.text, main.startMs, main.endMs, maxChars) : [];
  var subParts = [];
  for (var i = 0; i < subs.length; i += 1) {
    var pieces = splitTrack(subs[i].text, subs[i].startMs, subs[i].endMs, maxChars);
    for (var j = 0; j < pieces.length; j += 1) subParts.push(pieces[j]);
  }
  var mainChanged = mainParts.length > 1;
  var subsChanged = subParts.length !== subs.length;
  if (!mainChanged && !subsChanged) return [unit];

  var explicit = !!(main && main.endExplicit === true);
  if (mainParts.length <= 1) {
    var onlyMain = mainParts.length ? mainParts[0] : null;
    return [
      {
        index: unit.index,
        text: onlyMain ? onlyMain.text : subParts.length ? subParts[0].text : '',
        startMs: onlyMain ? onlyMain.startMs : Math.min.apply(null, subParts.map(function (s) { return s.startMs; })),
        endMs: onlyMain && onlyMain.endMs != null ? onlyMain.endMs : Math.max.apply(null, subParts.map(function (s) { return s.endMs; })),
        mainTrack: onlyMain
          ? { text: onlyMain.text, startMs: onlyMain.startMs, endMs: onlyMain.endMs, endExplicit: explicit }
          : null,
        subTracks: subParts,
        groupKind: onlyMain ? 'main' : 'subs',
      },
    ];
  }

  // 主音轨被拆成多段：每段各自成组，副音轨挂到覆盖其起始时间的那段
  var groups = [];
  for (var m = 0; m < mainParts.length; m += 1) {
    var part = mainParts[m];
    var rangeEnd = part.endMs != null ? part.endMs : part.startMs + 1;
    var mine = subParts.filter(function (s) {
      return s.startMs >= part.startMs && s.startMs < rangeEnd;
    });
    groups.push({
      index: unit.index,
      text: part.text,
      startMs: part.startMs,
      endMs: part.endMs,
      mainTrack: { text: part.text, startMs: part.startMs, endMs: part.endMs, endExplicit: explicit },
      subTracks: mine,
      groupKind: 'main',
    });
  }
  var used = {};
  for (var g = 0; g < groups.length; g += 1) {
    for (var q = 0; q < groups[g].subTracks.length; q += 1) used[groups[g].subTracks[q].startMs + '|' + groups[g].subTracks[q].text] = true;
  }
  var leftovers = subParts.filter(function (s) {
    return !used[s.startMs + '|' + s.text];
  });
  if (leftovers.length) groups[groups.length - 1].subTracks = groups[groups.length - 1].subTracks.concat(leftovers);
  return groups;
}

/**
 * 把单元数组里的长句拆开；短句原样保留（引用不变，便于缓存去重判断）
 * 兼容两种单元结构：单音轨（aligner 的 {text,startMs,endMs,...}）与组结构（importer 的 mainTrack/subTracks）
 */
function splitUnits(units, maxChars) {
  if (!Array.isArray(units) || !units.length) return units;
  var out = [];
  var changed = false;
  for (var i = 0; i < units.length; i += 1) {
    var u = units[i];
    if (!u || typeof u !== 'object') {
      out.push(u);
      continue;
    }
    if (u.mainTrack != null || (Array.isArray(u.subTracks) && u.subTracks.length)) {
      var groups = splitGroupUnit(u, maxChars);
      if (groups.length !== 1 || groups[0] !== u) changed = true;
      for (var g = 0; g < groups.length; g += 1) out.push(groups[g]);
      continue;
    }
    var parts = splitTrack(u.text, u.startMs, u.endMs, maxChars);
    if (parts.length <= 1) {
      out.push(u);
      continue;
    }
    changed = true;
    var weights = parts.map(function (p) {
      return Math.max(1, countChars(p.text));
    });
    var total = weights.reduce(function (a, b) {
      return a + b;
    }, 0);
    var chars = Number(u.charCount) >= 0 ? Number(u.charCount) : countChars(u.text);
    var matched = Number(u.matchedChars) >= 0 ? Number(u.matchedChars) : 0;
    var accC = 0;
    var accM = 0;
    for (var p = 0; p < parts.length; p += 1) {
      var cPart = p === parts.length - 1 ? Math.max(0, chars - accC) : Math.round((chars * weights[p]) / total);
      var mPart = p === parts.length - 1 ? Math.max(0, matched - accM) : Math.round((matched * weights[p]) / total);
      out.push({
        index: out.length,
        text: parts[p].text,
        startMs: parts[p].startMs,
        endMs: parts[p].endMs,
        charCount: cPart,
        matchedChars: mPart,
      });
      accC += cPart;
      accM += mPart;
    }
  }
  if (!changed) return units;
  for (var n = 0; n < out.length; n += 1) {
    if (out[n] && typeof out[n] === 'object') out[n].index = n;
  }
  return out;
}

var api = {
  MAX_LINE_CHARS: MAX_LINE_CHARS,
  countChars: countChars,
  splitLongText: splitLongText,
  splitTrack: splitTrack,
  splitUnits: splitUnits,
};

if (typeof module !== 'undefined' && module.exports) module.exports = api;
if (typeof window !== 'undefined') window.LyricsSplit = api;
})();