'use strict';

/**
 * 阶段 4-1：导入编辑弹窗（双栏）
 *
 * 左侧「标准格式预览」：由本轮 ASR 识别结果生成的标准格式行（主音轨/副音轨 + 分组），
 *   支持单行文字修改、单条删除、单行粘贴歌词文本（粘贴仅覆盖该行文本，不改角色与时间轴）。
 * 右侧「导入 / 修正片段」：可 Ctrl+V 粘贴标准格式片段，用于补充 / 修正左侧内容。
 *
 * 内存流程（全部在渲染进程内存中进行，点「确认」才真正写缓存）：
 *   右侧导入 → 解析并存入内存缓冲区 → 立即合并刷新左侧预览 rows → 左侧微调 → 点「确认」写入
 *   - 导入：解析右侧文本到 buffer，并直接合并刷新到左侧预览（不落盘、不关窗）
 *   - 刷新：把 buffer 再次按时间轴合并进左侧预览并重新分组（冗余入口）
 *   - 重置：恢复为本轮识别原始结果，清空全部修改
 *   - 确认：校验左侧 rows 合法后，序列化为标准文本，复用主进程阶段 3 的 submitImport 写入缓存并关窗
 *   - 取消：丢弃全部内存修改并关窗（磁盘数据不变）
 *
 * 写入缓存完全沿用阶段 3：本文件只负责生成标准文本，最终解析与原子写/回读校验/IO 分类均由主进程完成。
 */

const api = window.lyricsAPI;
const els = {
  windowTitle: document.getElementById('windowTitle'),
  closeBtn: document.getElementById('closeBtn'),
  minBtn: document.getElementById('minBtn'),
  confirmView: document.getElementById('confirmView'),
  confirmQuestion: document.getElementById('confirmQuestion'),
  confirmTrack: document.getElementById('confirmTrack'),
  confirmPath: document.getElementById('confirmPath'),
  confirmHint: document.getElementById('confirmHint'),
  btnNo: document.getElementById('btnNo'),
  btnLyricsOnly: document.getElementById('btnLyricsOnly'),
  btnYes: document.getElementById('btnYes'),
  importView: document.getElementById('importView'),
  importMeta: document.getElementById('importMeta'),
  previewList: document.getElementById('previewList'),
  previewCount: document.getElementById('previewCount'),
  importText: document.getElementById('importText'),
  bufferHint: document.getElementById('bufferHint'),
  errors: document.getElementById('errors'),
  btnImport: document.getElementById('btnImport'),
  btnRefresh: document.getElementById('btnRefresh'),
  btnReset: document.getElementById('btnReset'),
  btnCancel: document.getElementById('btnCancel'),
  btnConfirm: document.getElementById('btnConfirm'),
  addRowForm: document.getElementById('addRowForm'),
  addRole: document.getElementById('addRole'),
  addStart: document.getElementById('addStart'),
  addEnd: document.getElementById('addEnd'),
  addText: document.getElementById('addText'),
  addHint: document.getElementById('addHint'),
  btnAddRow: document.getElementById('btnAddRow'),
  btnAddConfirm: document.getElementById('btnAddConfirm'),
  btnAddCancel: document.getElementById('btnAddCancel'),
};

let currentMode = '';
// v1.1.3（r8）：confirm 视图复用两种语义 —— align（是否生成对齐歌词）/ save-overwrite（是否覆盖已有缓存）
let confirmKind = 'align';
const DEFAULT_CONFIRM_HINT =
  '「否」不做任何处理；「仅获取歌词」只执行歌词搜索与清洗，跳过人声分离、ASR 和对齐；「是」执行完整流程（搜索 → 人声分离 → ASR → 对齐）。';
let rowSeq = 1;

// 左侧预览的内存模型：每行 { id, group, role:'main'|'sub', startMs, endMs?, text }
const editor = {
  initialRows: [], // 重置基线（本轮 ASR 识别原始结果）
  rows: [], // 当前左侧预览
  buffer: null, // 右侧导入缓冲区 { rows, rawText }
};

/* ---------------- 时间工具 ---------------- */

function pad2(value) {
  return String(Math.floor(value)).padStart(2, '0');
}

// 毫秒 -> HH:MM:SS.xx（10ms 精度，仅展示 / 序列化用）
function formatClockMs(ms) {
  const t = Math.round(Math.max(0, Number(ms) || 0));
  const cs = Math.floor((t % 1000) / 10);
  const totalSec = Math.floor(t / 1000);
  const s = totalSec % 60;
  const m = Math.floor(totalSec / 60) % 60;
  const h = Math.floor(totalSec / 3600);
  return `${pad2(h)}:${pad2(m)}:${pad2(s)}.${pad2(cs)}`;
}

const CLOCK_RE = /^\s*(\d{1,3}):(\d{2}):(\d{2})(?:[.:](\d{1,3}))?\s*$/;

// HH:MM:SS.xx -> 毫秒（非法返回 null）
function parseClockMs(str) {
  const m = String(str == null ? '' : str).match(CLOCK_RE);
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  const s = Number(m[3]);
  if (mi > 59 || s > 59) return null;
  let ms = 0;
  if (m[4]) ms = Math.round(Number('0.' + m[4]) * 1000);
  return (h * 3600 + mi * 60 + s) * 1000 + ms;
}

/* ---------------- 行构造 / 解析 / 序列化 ---------------- */

function makeId() {
  return rowSeq++;
}

// 由结构化 ASR 分段生成初始行：每句一条「主音轨」，各自一组
// v1.9.9：ASR 分段本身很长时按字数拆成多行（时间按字符数比例摊开），预览不再出现一整行长歌词；
// 拆分规则与主进程共用 js/lyrics-split.js，阈值与会话侧完全一致。
function buildInitialRows(segments) {
  const rows = [];
  let gid = 0;
  const splitter = (typeof window !== 'undefined' && window.LyricsSplit) || null;
  (segments || []).forEach((seg) => {
    const startMs = Number(seg && seg.startMs);
    const endMs = Number(seg && seg.endMs);
    const text = String(seg && seg.text != null ? seg.text : '').trim();
    if (!Number.isFinite(startMs) || startMs < 0) return;
    const parts = splitter ? splitter.splitLongText(text) : [text];
    const safeEnd = Number.isFinite(endMs) && endMs > startMs ? endMs : startMs + 4000;
    if (parts.length <= 1) {
      // v2.1.0 F1：主音轨预览行恒带结束时间
      rows.push({ id: makeId(), group: gid++, role: 'main', startMs: Math.round(startMs),
        endMs: Math.round(safeEnd), text });
      return;
    }
    const weights = parts.map((p) => Math.max(1, splitter.countChars(p)));
    const total = weights.reduce((a, b) => a + b, 0);
    const span = safeEnd - startMs;
    let acc = 0;
    parts.forEach((p, idx) => {
      const partStart = Math.round(startMs + (span * acc) / total);
      acc += Math.max(1, splitter.countChars(p));
      const partEnd = idx === parts.length - 1 ? Math.round(safeEnd) : Math.round(startMs + (span * acc) / total);
      rows.push({ id: makeId(), group: gid++, role: 'main', startMs: partStart, endMs: partEnd, text: p });
    });
  });
  return rows;
}

// 兜底：从格式化后的 asrText（形如 "1. [1.98-6.50] 文本"）反解析
function buildInitialRowsFromAsrText(asrText) {
  const rows = [];
  let gid = 0;
  String(asrText || '')
    .split('\n')
    .forEach((line) => {
      const m = line.match(/\[(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)\]\s*(.*)$/);
      if (!m) return;
      const startMs = Math.round(Number(m[1]) * 1000);
      if (!Number.isFinite(startMs) || startMs < 0) return;
      const endMs = Math.round(Number(m[2]) * 1000);
      rows.push({ id: makeId(), group: gid++, role: 'main', startMs,
        endMs: endMs > startMs ? endMs : startMs + 4000, text: String(m[3] || '').trim() });
    });
  return rows;
}

/**
 * 阶段 4-2：把缓存歌词单元反解为预览行
 * - 兼容两种单元结构：组结构（mainTrack / subTracks）与单音轨（仅 text/startMs/endMs）
 * - v2.1.0（F1）：主音轨预览行**恒带结束时间**，与副音轨一致同时展示起止时间。
 *   有效 endMs 优先；缺失/非法时取下一单元起始时间，再不济用 startMs + 4s 兜底，
 *   保证预览、序列化、校验三处口径一致（importer.js 的「主音轨结束时间可选」仍保持向后兼容）。
 * - 单音轨单元视为一条主音轨
 */
function unitsToRows(units) {
  const rows = [];
  let gid = 0;
  (units || []).forEach((u, uIndex) => {
    const next = units[uIndex + 1];
    const nextStartMs = next
      ? Number(next.startMs != null ? next.startMs : (next.mainTrack || {}).startMs)
      : NaN;
    if (!u || typeof u !== 'object') return;
    const hasGroup = u.mainTrack != null || (Array.isArray(u.subTracks) && u.subTracks.length > 0);
    if (hasGroup) {
      const group = gid++;
      const mt = u.mainTrack;
      if (mt && Number.isFinite(Number(mt.startMs))) {
        const startMs = Math.round(Number(mt.startMs));
        let endMs = Number.isFinite(Number(mt.endMs)) ? Math.round(Number(mt.endMs)) : null;
        if (endMs == null || endMs <= startMs) {
          endMs = Number.isFinite(nextStartMs) && nextStartMs > startMs
            ? Math.round(nextStartMs) : startMs + 4000;
        }
        rows.push({ id: makeId(), group, role: 'main', startMs, endMs, text: String(mt.text == null ? '' : mt.text) });
      }
      const subs = Array.isArray(u.subTracks) ? u.subTracks : [];
      for (const s of subs) {
        if (!s || !Number.isFinite(Number(s.startMs))) continue;
        const startMs = Math.round(Number(s.startMs));
        const endMs = Number.isFinite(Number(s.endMs)) ? Math.round(Number(s.endMs)) : startMs;
        rows.push({ id: makeId(), group, role: 'sub', startMs, endMs, text: String(s.text == null ? '' : s.text) });
      }
      return;
    }
    // 单音轨单元
    if (!Number.isFinite(Number(u.startMs))) return;
    const group = gid++;
    const startMs = Math.round(Number(u.startMs));
    const endRaw = Number(u.endMs);
    let endMs = Number.isFinite(endRaw) && endRaw > startMs ? Math.round(endRaw) : null;
    if (endMs == null) {
      endMs = Number.isFinite(nextStartMs) && nextStartMs > startMs
        ? Math.round(nextStartMs) : startMs + 4000;
    }
    rows.push({ id: makeId(), group, role: 'main', startMs, endMs, text: String(u.text == null ? '' : u.text) });
  });
  return rows;
}

/**
 * v2.1.0：逐句比对结果 → 预览行。每行是一条主音轨短句，恒带起止时间（F1）；
 * 识别句 / 是否回填 / 时间轴由 renderImport 的摘要区展示，预览行文本恒取歌词库标准文本。
 */
function compareRowsToRows(compareRows) {
  return (compareRows || []).map((r, i) => {
    const startMs = Math.max(0, Math.round(Number(r.startMs) || 0));
    let endMs = Math.round(Number(r.endMs) || 0);
    if (!(endMs > startMs)) endMs = startMs + 4000;
    return { id: makeId(), group: i, role: 'main', startMs, endMs, text: String(r.ref || '') };
  });
}

// 确定初始预览行：v2.1.0 优先逐句比对结果，其次本地缓存，再结构化 ASR 分段，最后 ASR 文本兜底
function buildInitialState(data) {
  if (data && Array.isArray(data.compareRows) && data.compareRows.length) {
    return compareRowsToRows(data.compareRows);
  }
  if (data && Array.isArray(data.cacheUnits) && data.cacheUnits.length) {
    const fromCache = unitsToRows(data.cacheUnits);
    if (fromCache.length) return fromCache;
  }
  if (data && data.asrSegments && data.asrSegments.length) return buildInitialRows(data.asrSegments);
  return buildInitialRowsFromAsrText(data ? data.asrText : '');
}

const FRAG_TIME = '(\\d{1,3}):(\\d{2}):(\\d{2})(?:[.:](\\d{1,3}))?';
const FRAG_LINE_RE = new RegExp('^\\s*(主音轨|副音轨)\\s*\\[\\s*' + FRAG_TIME + '\\s*\\]\\s*(.*)$');
// 末尾任意 [....] 均视为「结束时间标记」，其内容再严格按 hh:mm:ss(.xx) 校验；
// 内容不是合法时间即判定该行结束时间非法并跳过，而不是把它当成歌词文本静默吞掉。
const FRAG_TRAIL_ANY_RE = /^(.*?)\s*\[\s*([^\]]*?)\s*\]\s*$/;

function parseTimeParts(h, m, s, frac) {
  const hh = Number(h);
  const mm = Number(m);
  const ss = Number(s);
  if (!Number.isFinite(hh) || !Number.isFinite(mm) || !Number.isFinite(ss) || mm > 59 || ss > 59) return null;
  let ms = 0;
  if (frac) ms = Math.round(Number('0.' + frac) * 1000);
  return (hh * 3600 + mm * 60 + ss) * 1000 + ms;
}

/**
 * 解析右侧「导入片段」文本为标准行
 * - 空行分组；主音轨开启新组，副音轨归属当前组
 * - 逐行容错：仅当某行「结束时间存在但非法 / 早于起始时间」等时，把该行记入 errors 并跳过，
 *   其余有效行（主音轨有无结束时间均可）照常放入 rows，交由调用方合并刷新预览，不再整批拦截。
 * - 返回 { rows, errors }：rows 为全部有效行，errors 为被跳过的失败行明细（可为空）。
 */
function parseFragment(text) {
  const lines = String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  const rows = [];
  const errors = [];
  let groupId = 0;
  let groupHasMain = false;

  lines.forEach((raw, idx) => {
    const lineNo = idx + 1;
    const line = raw.trim();
    if (!line) {
      if (rows.length) groupId += 1;
      groupHasMain = false;
      return;
    }

    const match = line.match(FRAG_LINE_RE);
    if (!match) {
      errors.push({
        line: lineNo,
        message: '无法识别该行，需形如：主音轨 [00:00:00.00] 文本 [00:00:03.00]（结束时间可选） / 副音轨 [00:00:01.00] 文本 [00:00:04.00]',
      });
      return;
    }

    const role = match[1];
    const startMs = parseTimeParts(match[2], match[3], match[4], match[5]);
    const rest = match[6] || '';
    if (startMs === null) {
      errors.push({ line: lineNo, message: '起始时间格式非法' });
      return;
    }

    if (role === '主音轨') {
      // 主音轨结束时间可选：
      //   旧格式 [起始时间] 歌词            → 无结束时间，endMs = null
      //   新格式 [起始时间] 歌词 [结束时间] → 显式结束，endMs = 数值
      // 容错：末尾存在 [....] 即视为「写了结束时间」，其内容必须是合法 hh:mm:ss(.xx)
      //       且晚于起始时间，否则单独判该行异常并跳过（不整批拦截，不影响其它有效行）。
      let endMs = null;
      let content = rest.trim();
      const mainTrail = rest.trim().match(FRAG_TRAIL_ANY_RE);
      if (mainTrail) {
        endMs = parseClockMs(mainTrail[2]);
        content = (mainTrail[1] || '').trim();
        if (endMs === null) {
          errors.push({ line: lineNo, message: '结束时间格式非法' });
          return;
        }
        if (endMs <= startMs) {
          errors.push({ line: lineNo, message: '主音轨结束时间必须大于起始时间' });
          return;
        }
      }
      if (!content) {
        errors.push({ line: lineNo, message: '缺少歌词文本' });
        return;
      }
      if (groupHasMain) {
        groupId += 1;
        groupHasMain = false;
      }
      rows.push({ id: makeId(), group: groupId, role: 'main', startMs, endMs, text: content });
      groupHasMain = true;
      return;
    }

    // 副音轨：末尾必须带结束时间
    // 容错：末尾存在 [....] 但内容不是合法 hh:mm:ss(.xx) → 判该行结束时间非法并跳过。
    const trail = rest.trim().match(FRAG_TRAIL_ANY_RE);
    if (!trail) {
      errors.push({ line: lineNo, message: '副音轨必须提供结束时间' });
      return;
    }
    const endMs = parseClockMs(trail[2]);
    const content = (trail[1] || '').trim();
    if (endMs === null) {
      errors.push({ line: lineNo, message: '结束时间格式非法' });
      return;
    }
    if (!content) {
      errors.push({ line: lineNo, message: '缺少歌词文本' });
      return;
    }
    if (endMs <= startMs) {
      errors.push({ line: lineNo, message: '副音轨结束时间必须大于起始时间' });
      return;
    }
    rows.push({ id: makeId(), group: groupId, role: 'sub', startMs, endMs, text: content });
  });

  if (!errors.length && rows.length === 0) {
    errors.push({ line: 0, message: '未解析到任何歌词行' });
  }
  return { rows, errors };
}

/**
 * 把行按时间轴合并：以「起始时间 + 角色」为键，右侧内容覆盖左侧同一键（修正），
 * 其余保留并整体按时间排序；返回未重分组的行集合
 */
function mergeRows(baseRows, addRows) {
  const map = new Map();
  for (const r of baseRows) map.set(`${r.startMs}|${r.role}`, { ...r });
  for (const r of addRows) map.set(`${r.startMs}|${r.role}`, { ...r, id: makeId() });
  return Array.from(map.values());
}

/**
 * 重新分组：按起始时间排序后，每个主音轨开启新组；副音轨归属最近的主音轨组，
 * 主音轨之前的副音轨归入纯副音轨组。保证主音轨 / 副音轨 / 分组标记规范一致。
 */
function regroup(rows) {
  const sorted = [...rows].sort((a, b) => {
    if (a.startMs !== b.startMs) return a.startMs - b.startMs;
    return (a.role === 'main' ? 0 : 1) - (b.role === 'main' ? 0 : 1);
  });
  let gid = -1;
  let currentMainGroup = null;
  return sorted.map((r) => {
    if (r.role === 'main') {
      gid += 1;
      currentMainGroup = gid;
      return { ...r, group: gid };
    }
    // 副音轨
    if (currentMainGroup === null) {
      gid += 1;
      currentMainGroup = gid;
    }
    return { ...r, group: currentMainGroup };
  });
}

// 序列化为标准格式文本（按 group 分组，组内主音轨在前、副音轨在后，组间空行）
function serializeRows(rows) {
  if (!rows.length) return '';
  const groups = new Map();
  for (const r of rows) {
    if (!groups.has(r.group)) groups.set(r.group, { main: null, subs: [] });
    const g = groups.get(r.group);
    if (r.role === 'main') g.main = r;
    else g.subs.push(r);
  }
  const keys = Array.from(groups.keys()).sort((a, b) => a - b);
  const blocks = [];
  for (const k of keys) {
    const g = groups.get(k);
    const out = [];
    if (g.main) {
      // v2.1.0 F1：主音轨恒输出结束时间，与预览展示一致
      const mainEndMs = g.main.endMs != null && g.main.endMs > g.main.startMs
        ? g.main.endMs : g.main.startMs + 4000;
      out.push(`主音轨 [${formatClockMs(g.main.startMs)}] ${g.main.text} [${formatClockMs(mainEndMs)}]`);
    }
    g.subs.sort((a, b) => a.startMs - b.startMs);
    for (const s of g.subs) {
      out.push(`副音轨 [${formatClockMs(s.startMs)}] ${s.text} [${formatClockMs(s.endMs)}]`);
    }
    if (out.length) blocks.push(out.join('\n'));
  }
  return blocks.join('\n\n');
}

// 校验左侧最终行，返回错误信息字符串数组（空数组表示通过）
function validateRows(rows) {
  const messages = [];
  if (!rows.length) {
    messages.push('预览区没有歌词行，无法确定');
    return messages;
  }
  rows.forEach((r, i) => {
    const label = `第 ${i + 1} 行（${r.role === 'main' ? '主音轨' : '副音轨'}）`;
    if (!r.text || !r.text.trim()) messages.push(`${label}缺少歌词文本`);
    if (!Number.isFinite(r.startMs) || r.startMs < 0) messages.push(`${label}起始时间非法`);
    // v2.1.0（F1）：主音轨与副音轨一律要求有效结束时间，且必须大于起始时间
    if (!Number.isFinite(r.endMs) || r.endMs <= r.startMs) messages.push(`${label}结束时间必须大于起始时间`);
  });
  return messages;
}

/**
 * 确认前校验时间输入框文本：按现有解析规则还原为 ms 并校验格式 / 起止逻辑。
 * 覆盖「输入框留有非法文本」的情况，确保改动暂存（内存）与最终落库（确认）一致。
 * 校验通过后同步写回 r.startMs / r.endMs。
 */
function validateRowTimes() {
  const messages = [];
  editor.rows.forEach((r, i) => {
    const label = `第 ${i + 1} 行（${r.role === 'main' ? '主音轨' : '副音轨'}）`;
    const startText = r.startText != null ? r.startText : formatClockMs(r.startMs);
    const startMs = parseClockMs(startText);
    if (startMs === null) {
      messages.push(`${label}起始时间格式非法，需形如 00:00:00.00`);
      return;
    }
    r.startMs = startMs;
    const endText = (r.endText != null ? r.endText : r.endMs != null ? formatClockMs(r.endMs) : '').trim();
    // v2.1.0（F1）：主音轨结束时间不再可空，与副音轨同一套校验
    if (!endText) {
      messages.push(`${label}必须提供结束时间`);
      return;
    }
    const endMs = parseClockMs(endText);
    if (endMs === null) {
      messages.push(`${label}结束时间格式非法，需形如 00:00:00.00`);
      return;
    }
    if (endMs <= startMs) {
      messages.push(`${label}结束时间必须大于起始时间`);
      return;
    }
    r.endMs = endMs;
  });
  return messages;
}

/* ---------------- 渲染 ---------------- */

function showErrors(errors) {
  if (!errors || !errors.length) {
    els.errors.textContent = '';
    return;
  }
  els.errors.textContent = errors.map((e) => (e.line ? `第 ${e.line} 行：${e.message}` : e.message)).join('\n');
}

function buildSearchSummary(data) {
  const info = data.searchInfo || {};
  const parts = [];
  parts.push(info.source ? `歌词源 ${info.source}` : '无可用歌词源');
  if (info.songTitle) parts.push(`${info.songTitle} - ${info.songArtist || '未知'}`);
  if (typeof info.similarity === 'number') parts.push(`相似度 ${info.similarity}`);
  return parts.join(' · ');
}

function renderConfirm(data) {
  currentMode = 'confirm';
  els.confirmView.hidden = false;
  els.importView.hidden = true;
  const artist = data.artist ? ` - ${data.artist}` : '';
  const track = `${data.title || '未知歌曲'}${artist}`;
  const isOverwrite = data.confirmKind === 'save-overwrite';
  confirmKind = isOverwrite ? 'save-overwrite' : 'align';

  if (isOverwrite) {
    const cached = Number(data.cachedCount) || 0;
    const fresh = Number(data.newCount) || 0;
    els.windowTitle.textContent = '是否覆盖已有歌词？';
    els.confirmQuestion.textContent = `本曲已有 ${cached} 句缓存歌词，本次识别得到 ${fresh} 句新结果。`;
    els.confirmTrack.textContent = track;
    els.confirmPath.textContent = data.source ? `识别歌词源：${data.source}` : '';
    els.btnNo.textContent = '保留原缓存';
    els.btnYes.textContent = '覆盖并保存';
    els.btnLyricsOnly.style.display = 'none';
    els.confirmHint.textContent =
      '覆盖前会自动备份原缓存文件；选择「保留原缓存」或关闭本窗口都不写入任何文件，悬浮窗恢复显示原缓存。';
    return;
  }

  els.windowTitle.textContent = '生成对齐歌词？';
  els.confirmQuestion.textContent = '是否为本曲生成对齐歌词？';
  els.confirmTrack.textContent = track;
  els.confirmPath.textContent = data.audioPath || '';
  els.btnNo.textContent = '否';
  els.btnYes.textContent = '是';
  els.btnLyricsOnly.style.display = '';
  els.confirmHint.textContent = DEFAULT_CONFIRM_HINT;
}

function updatePreviewCount() {
  els.previewCount.textContent = `${editor.rows.length} 行`;
}

// 标准时间标记 [hh:mm:ss] / [hh:mm:ss.xx]：粘贴入口只录入纯歌词，出现时间标记即判格式错误
const PASTE_TIME_TOKEN_RE = /\[\s*\d{1,3}:\d{2}:\d{2}(?:[.:]\d{1,3})?\s*\]/;

/**
 * 左侧预览单行粘贴：解析剪贴板文本为「单行歌词文本」。
 * 返回 { ok:true, text } 或 { ok:false, message } / { ok:false, errors }。
 * - 仅支持单行：剪贴板含多个非空行时拒绝（提示「仅支持单行」），不新增行、不动时间轴；
 * - 含标准时间标记 [hh:mm:ss]：直接判为格式错误，不解析、不剥离、不填入（时间请走独立的时间编辑入口）；
 * - 纯歌词文本：直接作为歌词文本；
 * - 空内容 / 多行 / 其他非法内容：给出与现有表单校验一致的错误提示。
 */
function extractPastedLyricText(rawText) {
  const normalized = String(rawText == null ? '' : rawText).replace(/\r\n?/g, '\n');
  const nonEmptyLines = normalized.split('\n').filter((line) => line.trim() !== '');
  if (nonEmptyLines.length > 1) {
    return { ok: false, message: '粘贴内容为多行，仅支持单行歌词文本' };
  }
  const line = (nonEmptyLines[0] != null ? nonEmptyLines[0] : normalized).trim();
  if (!line) {
    return { ok: false, message: '粘贴内容为空' };
  }
  // 粘贴入口只录入纯歌词：一旦包含标准时间标记 [hh:mm:ss(.xx)] 即判为格式错误，
  // 不解析、不剥离时间，直接提示；时间修改请通过独立的时间编辑入口完成。
  if (PASTE_TIME_TOKEN_RE.test(line)) {
    return { ok: false, message: '粘贴内容包含时间标记，仅支持纯歌词文本（时间请通过时间编辑入口修改）' };
  }
  // 普通纯歌词文本
  return { ok: true, text: line };
}

/**
 * v1.1.3（r11）：粘贴按选区处理——空框或整段选中时替换，未全选时在光标处插入，不整段覆盖。
 * 返回 { text, caret }。
 */
function composePastedValue(current, selStart, selEnd, pasted) {
  const value = String(current == null ? '' : current);
  const insert = String(pasted == null ? '' : pasted);
  const from = Number.isFinite(selStart) ? Math.max(0, Math.min(selStart, value.length)) : value.length;
  const to = Number.isFinite(selEnd) ? Math.max(from, Math.min(selEnd, value.length)) : from;
  const fullSelect = from === 0 && to === value.length;
  if (value === '' || fullSelect) {
    return { text: insert, caret: insert.length };
  }
  const merged = value.slice(0, from) + insert + value.slice(to);
  return { text: merged, caret: from + insert.length };
}

/**
 * 把粘贴文本应用到指定预览行：只改该行歌词文本，角色与起止时间保持不变。
 * 未全选时在光标处插入（v1.1.3），全选或空行时替换；解析失败沿用 showErrors 并放弃本次粘贴。
 * @param {number} rowId 目标行
 * @param {string} rawText 剪贴板原文
 * @param {HTMLInputElement} [el] 触发粘贴的输入框；缺省时退回整行替换
 */
function applyPasteToRow(rowId, rawText, el) {
  const result = extractPastedLyricText(rawText);
  if (!result.ok) {
    showErrors(result.errors && result.errors.length ? result.errors : [{ line: 0, message: result.message }]);
    return;
  }
  const target = editor.rows.find((r) => r.id === rowId);
  if (!target) return;
  if (!el) {
    target.text = result.text;
    showErrors([]);
    renderPreview();
    return;
  }
  const merged = composePastedValue(el.value, el.selectionStart, el.selectionEnd, result.text);
  target.text = merged.text;
  el.value = merged.text;
  if (typeof el.setSelectionRange === 'function') el.setSelectionRange(merged.caret, merged.caret);
  showErrors([]);
}

/* ---------------- 左侧预览时间轴编辑 ---------------- */

// 行序号文案（基于当前预览顺序，仅用于错误提示）
function timeRowLabel(target) {
  const idx = editor.rows.findIndex((r) => r.id === target.id);
  return `第 ${idx + 1} 行（${target.role === 'main' ? '主音轨' : '副音轨'}）`;
}

function markTimeInvalid(input, target, message) {
  input.classList.add('invalid');
  showErrors([{ line: 0, message: `${timeRowLabel(target)}${message}` }]);
}

/**
 * 时间输入：合法则即时写入行模型（仅内存暂存，确认才落缓存）；非法则标红并提示、不更新原值。
 * - 格式校验：hh:mm:ss[.xxx]（parseClockMs）
 * - 起止校验：结束时间不能早于 / 等于起始时间（沿用既有 <= 规则）
 * - 本行时间输入框即预览显示，合法输入后该行时间即时刷新
 */
function onTimeInput(rowId, which, input) {
  const target = editor.rows.find((r) => r.id === rowId);
  if (!target) return;
  if (which === 'start') {
    target.startText = input.value;
    const ms = parseClockMs(input.value);
    if (ms === null) {
      markTimeInvalid(input, target, '起始时间格式非法，需形如 HH:MM:SS.xx');
      return;
    }
    if (target.endMs != null && target.endMs <= ms) {
      markTimeInvalid(input, target, '结束时间不能早于起始时间');
      return;
    }
    input.classList.remove('invalid');
    target.startMs = ms;
    showErrors([]);
    return;
  }
  // 结束时间
  target.endText = input.value;
  const trimmed = input.value.trim();
  if (!trimmed) {
    // v2.1.0（F1）：主/副音轨结束时间均不允许留空，标红提示且不改原值
    markTimeInvalid(input, target, '必须提供结束时间，需形如 HH:MM:SS.xx');
    return;
  }
  const ms = parseClockMs(trimmed);
  if (ms === null) {
    markTimeInvalid(input, target, '结束时间格式非法，需形如 HH:MM:SS.xx');
    return;
  }
  if (ms <= target.startMs) {
    markTimeInvalid(input, target, '结束时间不能早于起始时间');
    return;
  }
  input.classList.remove('invalid');
  target.endMs = ms;
  showErrors([]);
}

// 失焦：合法值归一化为标准 hh:mm:ss.xx 展示；非法保留原输入待用户修正（不更新模型）
function onTimeBlur(rowId, which, input) {
  const target = editor.rows.find((r) => r.id === rowId);
  if (!target || input.classList.contains('invalid')) return;
  if (which === 'start') {
    if (parseClockMs(input.value) !== null) {
      input.value = formatClockMs(target.startMs);
      target.startText = input.value;
    }
    return;
  }
  if (input.value.trim()) {
    if (parseClockMs(input.value.trim()) !== null) {
      input.value = formatClockMs(target.endMs);
      target.endText = input.value;
    }
  } else {
    // v2.1.0（F1）：结束时间不允许留空，失焦恢复为当前有效值
    input.value = formatClockMs(target.endMs != null ? target.endMs : target.startMs + 4000);
    target.endText = input.value;
  }
}

// 渲染左侧预览区：每行 = 角色徽标 + 可编辑起止时间 + 可编辑文本 + 删除按钮
// v1.9.10：预览行首序号统一为括号数字 (1)…(n)。
// 原四段规则（①…⑳ / ㉑…㉟ / ㊱…㊿ / (51)…）因 Unicode 带圈数字只到 50，
// 51 行起被迫换成 (51)，与修改预览页一起出现两种观感；按用户裁定统一为括号数字。
function previewIndexLabel(n) {
  return `(${n})`;
}

/** v2.1.0（F1）：保证每条主音轨行都有有效结束时间。
 *  右侧导入片段仍兼容 importer.js「主音轨结束时间可选」语义，进入预览时补齐为
 *  下一条主音轨起始时间或 +4s，使起始 / 结束时间始终同时可见。 */
function ensureMainEndMs(rows) {
  const mains = rows.filter((r) => r.role === 'main').sort((a, b) => a.startMs - b.startMs);
  rows.forEach((r) => {
    if (r.role !== 'main') return;
    if (Number.isFinite(r.endMs) && r.endMs > r.startMs) return;
    const next = mains.find((x) => x.startMs > r.startMs);
    r.endMs = next ? Math.round(next.startMs) : Math.round(r.startMs) + 4000;
  });
}

function renderPreview() {
  ensureMainEndMs(editor.rows);
  const list = els.previewList;
  list.replaceChildren();
  updatePreviewCount();

  if (!editor.rows.length) {
    const empty = document.createElement('div');
    empty.className = 'preview-empty';
    empty.textContent = '暂无歌词。请在右侧粘贴标准格式片段，点击「导入」即可合并到此处。';
    list.appendChild(empty);
    return;
  }

let lastGroup = null;
  editor.rows.forEach((row, rowIndex) => {
    const div = document.createElement('div');
    div.className = `prow ${row.role}`;
    if (lastGroup !== null && row.group !== lastGroup) div.classList.add('group-gap');
    lastGroup = row.group;
    div.dataset.id = String(row.id);

    // v1.8.0：行首显示「第几句」序号，随行增删 / 导入自动重排
    const index = document.createElement('span');
    index.className = 'prow-index';
    index.textContent = previewIndexLabel(rowIndex + 1);
    div.appendChild(index);

    const role = document.createElement('span');
    role.className = 'prow-role';
    role.textContent = row.role === 'main' ? '主' : '副';
    div.appendChild(role);

    const startInput = document.createElement('input');
    startInput.className = 'prow-time-input prow-time-start';
    startInput.type = 'text';
    startInput.spellcheck = false;
    startInput.placeholder = '起始 00:00:00.00';
    startInput.value = row.startText != null ? row.startText : formatClockMs(row.startMs);
    startInput.dataset.id = String(row.id);
    startInput.addEventListener('input', () => onTimeInput(row.id, 'start', startInput));
    startInput.addEventListener('blur', () => onTimeBlur(row.id, 'start', startInput));
    div.appendChild(startInput);

    const endInput = document.createElement('input');
    endInput.className = 'prow-time-input prow-time-end';
    endInput.type = 'text';
    endInput.spellcheck = false;
    // v2.1.0（F1）：主音轨与副音轨同样展示结束时间，不再留空
    endInput.placeholder = '结束 00:00:00.00';
    endInput.value = row.endText != null ? row.endText
      : formatClockMs(row.endMs != null && row.endMs > row.startMs ? row.endMs : row.startMs + 4000);
    endInput.dataset.id = String(row.id);
    endInput.addEventListener('input', () => onTimeInput(row.id, 'end', endInput));
    endInput.addEventListener('blur', () => onTimeBlur(row.id, 'end', endInput));
    div.appendChild(endInput);

    const input = document.createElement('input');
    input.className = 'prow-text';
    input.type = 'text';
    input.value = row.text;
    input.spellcheck = false;
    input.dataset.id = String(row.id);
    input.addEventListener('input', () => {
      const target = editor.rows.find((r) => r.id === row.id);
      if (target) target.text = input.value;
    });
    // 左侧支持单行粘贴：不改该行角色与时间轴；未全选在光标处插入，全选或空行时替换
    input.addEventListener('paste', (e) => {
      e.preventDefault();
      const clipboard = e.clipboardData || window.clipboardData;
      const pasted = clipboard ? clipboard.getData('text') : '';
      applyPasteToRow(row.id, pasted, input);
    });
    div.appendChild(input);

    const del = document.createElement('button');
    del.className = 'prow-del';
    del.type = 'button';
    del.title = '删除该行';
    del.textContent = '✕';
    del.addEventListener('click', () => {
      editor.rows = editor.rows.filter((r) => r.id !== row.id);
      renderPreview();
    });
    div.appendChild(del);

    list.appendChild(div);
  });
}

function renderImport(data) {
  const sameMode = currentMode === 'import';
  currentMode = 'import';
  els.confirmView.hidden = true;
  els.importView.hidden = false;
  // v2.1.0：带 compareRows 时本页即「逐句比对结果」视图（歌词句 / 识别句 / 是否回填 / 时间轴）
  const compareRows = Array.isArray(data.compareRows) ? data.compareRows : [];
  if (compareRows.length) {
    const replaced = compareRows.filter((r) => r.replaced !== false).length;
    const withAsr = compareRows.filter((r) => r.asr).length;
    els.windowTitle.textContent = '逐句比对结果（双栏编辑）';
    els.importMeta.textContent =
      `歌词库 ${compareRows.length} 句 · 识别 ${withAsr} 句 · 回填 ${replaced} 句｜` +
      `每行同时展示起始 / 结束时间；文本恒取歌词库标准文本（ASR 文本仅作比对信号）`;
  } else {
    els.windowTitle.textContent = '手动导入歌词（双栏编辑）';
    els.importMeta.textContent =
      `ASR ${data.asrSentenceCount} 句 / 标准文本 ${data.stdSentenceCount} 句 · ${data.reason || ''}｜` +
      buildSearchSummary(data);
  }

  // 数据重复到达（如 ready 与 open 各推一次）时不重置用户正在进行的编辑
  if (sameMode) return;

  rowSeq = 1;
  const init = buildInitialState(data);
  editor.initialRows = init;
  editor.rows = init.map((r) => ({ ...r }));
  editor.buffer = null;
  els.importText.value = '';
  els.bufferHint.textContent = '';
  els.addRowForm.hidden = true;
  els.addHint.textContent = '';
  showErrors([]);
  renderPreview();
}

function render(data) {
  if (!data) return;
  if (data.mode === 'import') renderImport(data);
  else renderConfirm(data);
}

/* ---------------- 事件 ---------------- */

els.minBtn.addEventListener('click', () => api.prompt.minimize());
els.closeBtn.addEventListener('click', () => api.prompt.close());

els.btnNo.addEventListener('click', () => api.prompt.confirm(confirmKind === 'save-overwrite' ? 'keep' : 'no'));
els.btnLyricsOnly.addEventListener('click', () => api.prompt.confirm('lyrics-only'));
els.btnYes.addEventListener('click', () => api.prompt.confirm(confirmKind === 'save-overwrite' ? 'overwrite' : 'full'));

els.btnCancel.addEventListener('click', () => api.prompt.close());

// 合并缓冲区到左侧预览并重新分组（导入后立即调用；刷新按钮作为冗余入口复用同一缓冲区）
function applyBuffer() {
  if (!editor.buffer) {
    showErrors([{ line: 0, message: '请先点击「导入」把右侧内容存入缓冲区' }]);
    return;
  }
  const added = editor.buffer.rows.length;
  const merged = mergeRows(editor.rows, editor.buffer.rows);
  editor.rows = regroup(merged);
  showErrors([]);
  els.bufferHint.textContent = `已合并 ${added} 行到左侧预览（当前共 ${editor.rows.length} 行）`;
  renderPreview();
}

// 导入：解析右侧文本存入缓冲区，并直接合并刷新左侧预览列表（不写磁盘、不关窗）
els.btnImport.addEventListener('click', () => {
  const text = els.importText.value.trim();
  if (!text) {
    showErrors([{ line: 0, message: '右侧导入内容为空' }]);
    els.bufferHint.textContent = '';
    return;
  }
  const parsed = parseFragment(text);
  // 全部失败（无任何有效行）：只提示错误，不合并
  if (!parsed.rows.length) {
    editor.buffer = null;
    showErrors(parsed.errors.length ? parsed.errors : [{ line: 0, message: '未解析到任何有效歌词行' }]);
    els.bufferHint.textContent = '';
    return;
  }
  // 逐行容错：先把有效行合并刷新到左侧预览，再单独展示失败行提示（不整批拦截）
  editor.buffer = { rows: parsed.rows, rawText: text };
  applyBuffer();
  if (parsed.errors.length) {
    showErrors(parsed.errors);
    els.bufferHint.textContent += `；另有 ${parsed.errors.length} 行结束时间非法已跳过`;
  }
});

// 刷新：把缓冲区合并进左侧预览并重新分组（冗余保留）
els.btnRefresh.addEventListener('click', () => {
  applyBuffer();
});

// 重置：恢复为本轮识别原始结果，清空全部修改
els.btnReset.addEventListener('click', () => {
  editor.rows = editor.initialRows.map((r) => ({ ...r }));
  editor.buffer = null;
  els.importText.value = '';
  els.bufferHint.textContent = '';
  showErrors([]);
  renderPreview();
});

/* ---------------- 阶段 4-2：新增歌词行 ---------------- */

function showAddForm() {
  els.addRowForm.hidden = false;
  els.addRole.value = 'main';
  els.addStart.value = '';
  els.addEnd.value = '';
  els.addText.value = '';
  els.addHint.textContent = '';
  els.addStart.focus();
}

function hideAddForm() {
  els.addRowForm.hidden = true;
  els.addHint.textContent = '';
}

function setAddHint(msg) {
  els.addHint.textContent = msg || '';
}

// 校验并加入一条新行：角色 / 时间 / 文本均沿用现有主 / 副音轨解析规则，非法给出提示且不加入
function addRowFromForm() {
  const role = els.addRole.value === 'sub' ? 'sub' : 'main';
  const startMs = parseClockMs(els.addStart.value);
  if (startMs === null) {
    setAddHint('起始时间格式非法，需形如 00:00:00.00');
    return;
  }
  const endRaw = els.addEnd.value.trim();
  // v2.1.0（F1）：主音轨与副音轨一样必须提供结束时间，预览行恒同时展示起止时间
  if (!endRaw) {
    setAddHint(`${role === 'sub' ? '副音轨' : '主音轨'}必须提供结束时间`);
    return;
  }
  const endMs = parseClockMs(endRaw);
  if (endMs === null) {
    setAddHint('结束时间格式非法，需形如 00:00:00.00');
    return;
  }
  if (endMs <= startMs) {
    setAddHint(`${role === 'sub' ? '副音轨' : '主音轨'}结束时间必须大于起始时间`);
    return;
  }
  const text = els.addText.value.trim();
  if (!text) {
    setAddHint('缺少歌词文本');
    return;
  }
  editor.rows.push({ id: makeId(), group: 0, role, startMs, endMs, text });
  editor.rows = regroup(editor.rows);
  hideAddForm();
  showErrors([]);
  renderPreview();
}

els.btnAddRow.addEventListener('click', () => {
  if (els.addRowForm.hidden) showAddForm();
  else hideAddForm();
});
els.btnAddCancel.addEventListener('click', hideAddForm);
els.btnAddConfirm.addEventListener('click', addRowFromForm);

// 确定：校验 → 序列化标准文本 → 复用主进程阶段 3 写入逻辑
els.btnConfirm.addEventListener('click', () => {
  const timeMessages = validateRowTimes();
  if (timeMessages.length) {
    showErrors(timeMessages.map((m) => ({ line: 0, message: m })));
    return;
  }
  const messages = validateRows(editor.rows);
  if (messages.length) {
    showErrors(messages.map((m) => ({ line: 0, message: m })));
    return;
  }
  // 时间编辑可能改变各行起始顺序，序列化前按时间轴重新分组，保证标准格式与分组规范一致
  const text = serializeRows(regroup(editor.rows));
  if (!text.trim()) {
    showErrors([{ line: 0, message: '没有可提交的歌词行' }]);
    return;
  }
  showErrors([]);
  api.prompt.submitImport(text);
});

els.importText.addEventListener('input', () => showErrors([]));

api.prompt.onData(render);

api.prompt.onImportResult((result) => {
  if (!result || result.ok) return;
  if (result.errors && result.errors.length) {
    showErrors(result.errors);
  } else {
    showErrors([{ line: 0, message: result.message || '导入失败' }]);
  }
});

api.prompt.ready();
