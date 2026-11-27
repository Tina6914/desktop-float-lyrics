'use strict';

/**
 * 手动导入解析（阶段 2 剩余优化 需求 1）
 *
 * 格式（不再识别音轨后的 A-Z 字母后缀）：
 *   主音轨 [00:00:00.00] 文本
 *   副音轨 [00:00:01.00] 文本 [00:00:04.00]
 *
 * 分组规则：
 * - 连续非空行属于同一组，遇到空行结束当前组，空行本身不生成任何条目；
 * - 一组可以以主音轨开头，也可以直接以副音轨开头；
 * - 组内出现主音轨后，本组后续副音轨全部归属该主音轨；
 * - 组内已有主音轨后又出现主音轨，视为开启新组（保证一组只有一个主唱）；
 * - 只有副音轨的组为纯副音轨组；
 * - 主音轨只能有起始时间；副音轨必须同时提供起止时间且结束大于开始；
 * - 存在任何解析错误时整体不保存（errors 非空）。
 */

const TIME_PART = '(\\d{1,3}):(\\d{2}):(\\d{2})(?:[.:](\\d{1,3}))?';
const LINE_RE = new RegExp(
  '^\\s*(主音轨|副音轨)\\s*\\[\\s*' +
    TIME_PART +
    '\\s*\\]\\s*(.*?)' +
    '(?:\\s*\\[\\s*' +
    TIME_PART +
    '\\s*\\])?\\s*$'
);

const FORMAT_HINT = '需形如：主音轨 [00:00:00.00] 文本 / 副音轨 [00:00:01.00] 文本 [00:00:04.00]';

function parseTimeMs(h, m, s, frac) {
  const hh = Number(h);
  const mm = Number(m);
  const ss = Number(s);
  if (!Number.isFinite(hh) || !Number.isFinite(mm) || !Number.isFinite(ss) || mm > 59 || ss > 59) {
    return null;
  }
  let ms = 0;
  if (frac) {
    ms = Math.round(Number(`0.${frac}`) * 1000);
  }
  return (hh * 3600 + mm * 60 + ss) * 1000 + ms;
}

function parseImportText(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const groups = [];
  const errors = [];
  let current = null;

  const openGroup = () => {
    const group = { main: null, subs: [] };
    groups.push(group);
    current = group;
    return group;
  };

  lines.forEach((raw, idx) => {
    const lineNo = idx + 1;
    const line = raw.trim();

    // 空行：结束当前组，本身不产生歌词条目
    if (!line) {
      current = null;
      return;
    }

    const match = line.match(LINE_RE);
    if (!match) {
      errors.push({ line: lineNo, message: `无法识别该行，${FORMAT_HINT}` });
      return;
    }

    const role = match[1];
    const startMs = parseTimeMs(match[2], match[3], match[4], match[5]);
    const content = (match[6] || '').trim();
    const endMs = match[7] !== undefined ? parseTimeMs(match[7], match[8], match[9], match[10]) : null;

    if (startMs === null) {
      errors.push({ line: lineNo, message: '起始时间格式非法' });
      return;
    }
    if (!content) {
      errors.push({ line: lineNo, message: '缺少歌词文本' });
      return;
    }

    if (role === '主音轨') {
      if (endMs !== null) {
        errors.push({ line: lineNo, message: '主音轨只能有起始时间，不能带结束时间' });
        return;
      }
      // 空行后开新组；组内已有主音轨时也开启新组
      if (!current || current.main) openGroup();
      current.main = { text: content, startMs };
      return;
    }

    if (endMs === null) {
      errors.push({ line: lineNo, message: '副音轨必须提供结束时间' });
      return;
    }
    if (endMs <= startMs) {
      errors.push({ line: lineNo, message: '副音轨结束时间必须大于起始时间' });
      return;
    }
    // 允许纯副音轨组的首行直接以副音轨开头
    if (!current) openGroup();
    current.subs.push({ text: content, startMs, endMs });
  });

  if (!errors.length && groups.length === 0) {
    errors.push({ line: 0, message: '未解析到任何歌词行' });
  }

  return { ok: errors.length === 0, groups, errors };
}

/**
 * 将解析结果转为渲染用的句组单元：
 * - 每个 unit 代表一个「组」，包含可选主音轨与若干副音轨；
 * - 主音轨结束时间取下一组主音轨开始时间，否则取本组最晚副音轨结束，否则 +4s；
 * - 纯副音轨组 mainTrack 为 null。
 */
function groupsToUnits(groups) {
  return groups.map((group, index) => {
    const main = group.main;
    const subs = group.subs;
    const next = groups[index + 1];
    const nextMainStart = next && next.main ? next.main.startMs : null;

    let mainEndMs = null;
    if (main) {
      const subMaxEnd = subs.reduce((acc, s) => Math.max(acc, s.endMs), 0);
      if (nextMainStart !== null && nextMainStart > main.startMs) {
        mainEndMs = nextMainStart;
      } else if (subMaxEnd > main.startMs) {
        mainEndMs = subMaxEnd;
      } else {
        mainEndMs = main.startMs + 4000;
      }
    }

    const starts = [];
    if (main) starts.push(main.startMs);
    for (const s of subs) starts.push(s.startMs);
    const groupStartMs = starts.length ? Math.min(...starts) : 0;

    const ends = [];
    if (mainEndMs !== null) ends.push(mainEndMs);
    for (const s of subs) ends.push(s.endMs);
    const groupEndMs = ends.length ? Math.max(...ends) : groupStartMs + 4000;

    return {
      index,
      text: main ? main.text : subs.length ? subs[0].text : '',
      startMs: groupStartMs,
      endMs: groupEndMs,
      mainTrack: main ? { text: main.text, startMs: main.startMs, endMs: mainEndMs } : null,
      subTracks: subs.map((s) => ({ text: s.text, startMs: s.startMs, endMs: s.endMs })),
      groupKind: main ? 'main' : 'subs',
    };
  });
}

module.exports = { parseImportText, groupsToUnits };