'use strict';

/**
 * 阶段 4：缓存歌词编辑窗口（独立单栏）
 * - 只加载当前歌曲已缓存歌词，支持修改文本 / 删除条目 / 通过【新增】弹窗新增
 * - 底部【确认】把全部改动序列化为标准文本，交由主进程复用现有 importer + 缓存写入统一提交
 * - 时间解析、粘贴校验与双栏编辑弹窗保持一致；识别导入弹窗（prompt）不受影响
 */

const api = window.lyricsAPI;
const els = {
  title: document.getElementById('editTitle'),
  artist: document.getElementById('editArtist'),
  count: document.getElementById('editCount'),
  list: document.getElementById('editList'),
  errors: document.getElementById('editErrors'),
  btnAdd: document.getElementById('btnAdd'),
  btnConfirm: document.getElementById('btnConfirm'),
  btnCancel: document.getElementById('btnCancel'),
  btnClose: document.getElementById('btnClose'),
  addModal: document.getElementById('addModal'),
  addRole: document.getElementById('addRole'),
  addStart: document.getElementById('addStart'),
  addEnd: document.getElementById('addEnd'),
  addText: document.getElementById('addText'),
  addHint: document.getElementById('addHint'),
  btnAddConfirm: document.getElementById('btnAddConfirm'),
  btnAddCancel: document.getElementById('btnAddCancel'),
  swapHint: document.getElementById('swapHint'),
  importText: document.getElementById('importText'),
  importHint: document.getElementById('importHint'),
  btnImport: document.getElementById('btnImport'),
};

let rowSeq = 1;
// 编辑中的行：{ id, group, role:'main'|'sub', startMs, endMs, text }
let rows = [];

/* ---------------- 时间工具（与双栏编辑一致） ---------------- */

function pad2(value) {
  return String(Math.floor(value)).padStart(2, '0');
}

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

function makeId() {
  return rowSeq++;
}

// 标准时间标记 [hh:mm:ss] / [hh:mm:ss.xx]：粘贴校验用，含时间标记即判格式错误（与双栏一致）
const PASTE_TIME_TOKEN_RE = /\[\s*\d{1,3}:\d{2}:\d{2}(?:[.:]\d{1,3})?\s*\]/;

/* ---------------- 缓存单元 <-> 可编辑行 ---------------- */

// 缓存歌词单元反解为可编辑行（与双栏 unitsToRows 规则一致）
function unitsToRows(units) {
  const out = [];
  let gid = 0;
  (units || []).forEach((u) => {
    if (!u || typeof u !== 'object') return;
    const hasGroup = u.mainTrack != null || (Array.isArray(u.subTracks) && u.subTracks.length > 0);
    if (hasGroup) {
      const group = gid++;
      const mt = u.mainTrack;
      if (mt && Number.isFinite(Number(mt.startMs))) {
        const startMs = Math.round(Number(mt.startMs));
        const endMs =
          mt.endExplicit === true && Number.isFinite(Number(mt.endMs)) ? Math.round(Number(mt.endMs)) : null;
        out.push({ id: makeId(), group, role: 'main', startMs, endMs, text: String(mt.text == null ? '' : mt.text), startText: formatClockMs(startMs), endText: endMs != null ? formatClockMs(endMs) : '' });
      }
      const subs = Array.isArray(u.subTracks) ? u.subTracks : [];
      for (const s of subs) {
        if (!s || !Number.isFinite(Number(s.startMs))) continue;
        const startMs = Math.round(Number(s.startMs));
        const endMs = Number.isFinite(Number(s.endMs)) ? Math.round(Number(s.endMs)) : startMs;
        out.push({ id: makeId(), group, role: 'sub', startMs, endMs, text: String(s.text == null ? '' : s.text), startText: formatClockMs(startMs), endText: formatClockMs(endMs) });
      }
      return;
    }
    // 单音轨单元视为一条主音轨
    if (!Number.isFinite(Number(u.startMs))) return;
    const group = gid++;
    const startMs = Math.round(Number(u.startMs));
    const endRaw = Number(u.endMs);
    const endMs = Number.isFinite(endRaw) && endRaw > startMs ? Math.round(endRaw) : null;
    out.push({ id: makeId(), group, role: 'main', startMs, endMs, text: String(u.text == null ? '' : u.text), startText: formatClockMs(startMs), endText: endMs != null ? formatClockMs(endMs) : '' });
  });
  return out;
}

// 重新分组：按起始时间排序，主音轨开启新组、副音轨归属最近主音轨（与双栏一致）
function regroup(list) {
  const sorted = [...list].sort((a, b) => {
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
    if (currentMainGroup === null) {
      gid += 1;
      currentMainGroup = gid;
    }
    return { ...r, group: currentMainGroup };
  });
}

// 序列化为标准文本（主音轨可带结束时间、副音轨必须带；组间空行；与双栏一致）
function serializeRows(list) {
  if (!list.length) return '';
  const groups = new Map();
  for (const r of list) {
    if (!groups.has(r.group)) groups.set(r.group, { main: null, subs: [] });
    const g = groups.get(r.group);
    if (r.role === 'main') g.main = r;
    else g.subs.push(r);
  }
  // 按组内最早的起始时间排序输出，保证被拆成独立组的行仍落在正确的时间位置（组号本身不再代表时间顺序）
  const groupStartMs = (g) => {
    const times = [];
    if (g.main && Number.isFinite(g.main.startMs)) times.push(g.main.startMs);
    for (const s of g.subs) if (Number.isFinite(s.startMs)) times.push(s.startMs);
    return times.length ? Math.min.apply(null, times) : Number.MAX_SAFE_INTEGER;
  };
  const keys = Array.from(groups.keys()).sort((a, b) => groupStartMs(groups.get(a)) - groupStartMs(groups.get(b)) || a - b);
  const blocks = [];
  for (const k of keys) {
    const g = groups.get(k);
    const out = [];
    if (g.main) {
      const mainEnd = g.main.endMs != null ? ` [${formatClockMs(g.main.endMs)}]` : '';
      out.push(`主音轨 [${formatClockMs(g.main.startMs)}] ${g.main.text}${mainEnd}`);
    }
    g.subs.sort((a, b) => a.startMs - b.startMs);
    for (const s of g.subs) {
      out.push(`副音轨 [${formatClockMs(s.startMs)}] ${s.text} [${formatClockMs(s.endMs)}]`);
    }
    if (out.length) blocks.push(out.join('\n'));
  }
  return blocks.join('\n\n');
}

// 校验最终行（与双栏 validateRows 一致）
function validateRows(list) {
  const messages = [];
  if (!list.length) {
    messages.push('列表中没有歌词行，无法确认');
    return messages;
  }
  list.forEach((r, i) => {
    const label = `第 ${i + 1} 行（${r.role === 'main' ? '主音轨' : '副音轨'}）`;
    if (!r.text || !r.text.trim()) messages.push(`${label}缺少歌词文本`);
    if (!Number.isFinite(r.startMs) || r.startMs < 0) messages.push(`${label}起始时间非法`);
    if (r.role === 'sub') {
      if (!Number.isFinite(r.endMs) || r.endMs <= r.startMs) messages.push(`${label}结束时间必须大于起始时间`);
    } else if (r.endMs != null && (!Number.isFinite(r.endMs) || r.endMs <= r.startMs)) {
      messages.push(`${label}结束时间必须大于起始时间`);
    }
  });
  return messages;
}

/* ---------------- 渲染 ---------------- */

// v1.9.9（r9-2）：行首序号与识别预览页同一套规则——1–20 ①–⑳、21–35 ㉑–㉟、36–50 ㊱–㊿、51 起 (51)…
function editIndexLabel(n) {
  if (n >= 1 && n <= 20) return String.fromCharCode(0x2460 + n - 1);
  if (n >= 21 && n <= 35) return String.fromCharCode(0x3251 + n - 21);
  if (n >= 36 && n <= 50) return String.fromCharCode(0x32b1 + n - 36);
  return `(${n})`;
}

function updateCount() {
  els.count.textContent = `${rows.length} 行`;
}

function showErrors(list) {
  if (!list || !list.length) {
    els.errors.textContent = '';
    return;
  }
  els.errors.textContent = list.join('\n');
}

function renderList() {
  updateCount();
  els.list.replaceChildren();
  if (!rows.length) {
    const empty = document.createElement('div');
    empty.className = 'edit-empty';
    empty.textContent = '暂无歌词，点击下方「新增」添加';
    els.list.appendChild(empty);
    return;
  }
  rows.forEach((row, rowIndex) => {
    const div = document.createElement('div');
    div.className = `edit-row ${row.role}`;
    div.dataset.id = String(row.id);

    // v1.9.9（r9-2）：按当前列表顺序显示序号；renderList 每次重建 DOM，增删 / 导入 / 换轨后自然重排
    const index = document.createElement('span');
    index.className = 'edit-index';
    index.textContent = editIndexLabel(rowIndex + 1);
    div.appendChild(index);

    const role = document.createElement('span');
    role.className = 'edit-role';
    role.textContent = row.role === 'main' ? '主' : '副';
    div.appendChild(role);

    const startInput = document.createElement('input');
    startInput.className = 'edit-time-input';
    startInput.type = 'text';
    startInput.spellcheck = false;
    startInput.placeholder = '00:00:00.00';
    startInput.value = row.startText != null ? row.startText : formatClockMs(row.startMs);
    startInput.addEventListener('input', () => {
      const target = rows.find((r) => r.id === row.id);
      if (!target) return;
      target.startText = startInput.value;
      const ms = parseClockMs(startInput.value);
      if (ms !== null) target.startMs = ms;
    });
    div.appendChild(startInput);

    const endInput = document.createElement('input');
    endInput.className = 'edit-time-input';
    endInput.type = 'text';
    endInput.spellcheck = false;
    endInput.placeholder = row.role === 'sub' ? '结束 00:00:00.00' : '结束(可空)';
    endInput.value = row.endText != null ? row.endText : row.endMs != null ? formatClockMs(row.endMs) : '';
    endInput.addEventListener('input', () => {
      const target = rows.find((r) => r.id === row.id);
      if (!target) return;
      target.endText = endInput.value;
      const trimmed = endInput.value.trim();
      if (!trimmed) {
        target.endMs = null;
      } else {
        const ms = parseClockMs(trimmed);
        if (ms !== null) target.endMs = ms;
      }
    });
    div.appendChild(endInput);

    const input = document.createElement('input');
    input.className = 'edit-text';
    input.type = 'text';
    input.value = row.text;
    input.spellcheck = false;
    input.addEventListener('paste', (e) => onRowTextPaste(e, row.id));
    input.addEventListener('input', () => {
      const target = rows.find((r) => r.id === row.id);
      if (target) target.text = input.value;
    });
    div.appendChild(input);

    const swap = document.createElement('button');
    swap.className = 'edit-swap';
    swap.type = 'button';
    swap.title = row.role === 'main' ? '切换为副音轨' : '切换为主音轨';
    swap.textContent = '⇄';
    swap.addEventListener('click', () => toggleRowRole(row.id));
    div.appendChild(swap);

    const del = document.createElement('button');
    del.className = 'edit-del';
    del.type = 'button';
    del.title = '删除该行';
    del.textContent = '✕';
    del.addEventListener('click', () => {
      rows = rows.filter((r) => r.id !== row.id);
      renderList();
    });
    div.appendChild(del);

    els.list.appendChild(div);
  });
}

/* ---------------- v1.5：一键切换主 / 副音轨 ---------------- */

function showSwapHint(message) {
  if (!els.swapHint) return;
  els.swapHint.textContent = message || '';
}

// 副音轨必须同时有起止时间：切换后缺结束时间时按同组下一条起始时间兜底，其次 +4 秒
function ensureSubEndTime(row) {
  const hasEnd = Number.isFinite(Number(row.endText == null ? '' : row.endText.trim() ? row.endMs : '')) && String(row.endText || '').trim();
  if (hasEnd && Number.isFinite(row.endMs) && row.endMs > row.startMs) return false;
  const next = rows
    .filter((r) => r.group === row.group && r.id !== row.id && Number.isFinite(r.startMs) && r.startMs > row.startMs)
    .sort((a, b) => a.startMs - b.startMs)[0];
  const fallback = next && Number.isFinite(next.startMs) && next.startMs > row.startMs ? next.startMs : row.startMs + 4000;
  row.endMs = fallback;
  row.endText = formatClockMs(fallback);
  return true;
}

// 当前最大组号（用于把某行拆成独立组，不与其他行同组）
function maxGroupOf(list) {
  return list.reduce((max, r) => (Number.isFinite(r.group) && r.group > max ? r.group : max), -1);
}

/**
 * 切换单行音轨标记（主 ↔ 副）——v1.5.1 修复：严格只改被点击的这一行。
 * - 主 → 副：仅改本行标记并留在原组（该组可以没有主音轨，importer 实测支持），不触发全表 regroup；
 * - 副 → 主：仅改本行标记，并把本行拆成独立分组，避免与同组原主音轨互相挤占而牵连其他行；
 * - 其他行的 role / 起止时间 / 文本一律不读写。
 * 真正写缓存仍由底部【确认】走既有序列化 + importer 解析 + 备份原子替换链路。
 */
function toggleRowRole(id) {
  const target = rows.find((r) => r.id === id);
  if (!target) return;
  let filled = false;
  if (target.role === 'main') {
    target.role = 'sub';
    filled = ensureSubEndTime(target);
  } else {
    target.role = 'main';
    target.group = maxGroupOf(rows) + 1;
  }
  renderList();
  showErrors([]);
  const label = target.role === 'main' ? '主音轨' : '副音轨';
  let hint = `仅该行已标记为${label}，其他歌词行不受影响；点击底部「确认」后写入歌词缓存，播放显示随之变化。`;
  if (filled) hint += '副音轨需要结束时间，已为本行补全，可在时间框内调整。';
  showSwapHint(hint);
}

/* ---------------- 新增弹窗 ---------------- */

function showAddModal() {
  els.addRole.value = 'main';
  els.addStart.value = '';
  els.addEnd.value = '';
  els.addText.value = '';
  els.addHint.textContent = '';
  els.addModal.hidden = false;
  els.addStart.focus();
}

function hideAddModal() {
  els.addModal.hidden = true;
  els.addHint.textContent = '';
}

function setAddHint(msg) {
  els.addHint.textContent = msg || '';
}

// 统一粘贴校验：仅接受单行纯歌词文本；含 [hh:mm:ss] 时间标记 / 空内容 / 多行一律拒绝
// 供新增弹窗歌词框与单栏列表文本行共用（返回 { ok:true, text } 或 { ok:false, message }）
function validatePastedLyric(rawText) {
  const normalized = String(rawText == null ? '' : rawText).replace(/\r\n?/g, '\n');
  const nonEmpty = normalized.split('\n').filter((line) => line.trim() !== '');
  if (nonEmpty.length > 1) return { ok: false, message: '粘贴内容为多行，仅支持单行歌词文本' };
  const line = (nonEmpty[0] != null ? nonEmpty[0] : normalized).trim();
  if (!line) return { ok: false, message: '粘贴内容为空' };
  if (PASTE_TIME_TOKEN_RE.test(line)) {
    return { ok: false, message: '粘贴内容包含时间标记，仅支持纯歌词文本（时间请用时间输入框）' };
  }
  return { ok: true, text: line };
}

// v1.1.3（r11）：粘贴按选区处理——空框或整段选中时替换，未全选时在光标处插入，绝不整段覆盖
// 返回 { text, caret }：text 为插入后的完整值，caret 为新的光标位置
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

// 新增弹窗歌词框粘贴
function onAddTextPaste(e) {
  const clipboard = e.clipboardData || window.clipboardData;
  const res = validatePastedLyric(clipboard ? clipboard.getData('text') : '');
  if (!res.ok) {
    e.preventDefault();
    setAddHint(res.message);
    return;
  }
  e.preventDefault();
  const el = els.addText;
  const merged = composePastedValue(el.value, el.selectionStart, el.selectionEnd, res.text);
  el.value = merged.text;
  if (typeof el.setSelectionRange === 'function') el.setSelectionRange(merged.caret, merged.caret);
  setAddHint('');
}

// 单栏列表文本行粘贴：同一套校验，纯歌词文本才允许；未全选则在光标处插入
function onRowTextPaste(e, rowId) {
  const clipboard = e.clipboardData || window.clipboardData;
  const res = validatePastedLyric(clipboard ? clipboard.getData('text') : '');
  if (!res.ok) {
    e.preventDefault();
    showErrors([res.message]);
    return;
  }
  e.preventDefault();
  const el = e.target;
  const merged = composePastedValue(el.value, el.selectionStart, el.selectionEnd, res.text);
  const target = rows.find((r) => r.id === rowId);
  if (target) target.text = merged.text;
  el.value = merged.text;
  if (typeof el.setSelectionRange === 'function') el.setSelectionRange(merged.caret, merged.caret);
  showErrors([]);
}

// 校验并加入一条新行：角色 / 时间 / 文本规则与双栏新增行一致
function addRowFromModal() {
  const role = els.addRole.value === 'sub' ? 'sub' : 'main';
  const startMs = parseClockMs(els.addStart.value);
  if (startMs === null) {
    setAddHint('起始时间格式非法，需形如 00:00:00.00');
    return;
  }
  const endRaw = els.addEnd.value.trim();
  let endMs = null;
  if (role === 'sub') {
    if (!endRaw) {
      setAddHint('副音轨必须提供结束时间');
      return;
    }
    endMs = parseClockMs(endRaw);
    if (endMs === null) {
      setAddHint('结束时间格式非法，需形如 00:00:00.00');
      return;
    }
    if (endMs <= startMs) {
      setAddHint('副音轨结束时间必须大于起始时间');
      return;
    }
  } else if (endRaw) {
    endMs = parseClockMs(endRaw);
    if (endMs === null) {
      setAddHint('结束时间格式非法，需形如 00:00:00.00');
      return;
    }
    if (endMs <= startMs) {
      setAddHint('主音轨结束时间必须大于起始时间');
      return;
    }
  }
  const text = els.addText.value.trim();
  if (!text) {
    setAddHint('缺少歌词文本');
    return;
  }
  rows.push({ id: makeId(), group: 0, role, startMs, endMs, text, startText: formatClockMs(startMs), endText: endMs != null ? formatClockMs(endMs) : '' });
  rows = regroup(rows);
  hideAddModal();
  renderList();
}

/* ---------------- v1.8.0：导入 / 修正片段（与识别预览窗右栏同形态） ---------------- */

// 解析规则对齐识别预览窗 parseFragment：空行分组、主音轨结束可选、副音轨必须带结束时间
const IMPORT_TIME = '(\\d{1,3}):(\\d{2}):(\\d{2})(?:[.:](\\d{1,3}))?';
const IMPORT_LINE_RE = new RegExp('^\\s*(主音轨|副音轨)\\s*\\[\\s*' + IMPORT_TIME + '\\s*\\]\\s*(.*)$');
// 末尾任意 [....] 均视为结束时间标记，内容必须能解析为 hh:mm:ss(.xx)，否则该行报错跳过
const IMPORT_TRAIL_ANY_RE = /^(.*?)\s*\[\s*([^\]]*?)\s*\]\s*$/;

function parseImportTime(h, m, s, frac) {
  const hh = Number(h);
  const mm = Number(m);
  const ss = Number(s);
  if (!Number.isFinite(hh) || !Number.isFinite(mm) || !Number.isFinite(ss) || mm > 59 || ss > 59) return null;
  const ms = frac ? Math.round(Number('0.' + frac) * 1000) : 0;
  return (hh * 3600 + mm * 60 + ss) * 1000 + ms;
}

// 解析导入框文本为标准行：逐行容错，失败行跳过并记入 errors（带行号）
function parseStandardText(text) {
  const lines = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  const errors = [];
  let groupId = 0;
  let groupHasMain = false;

  lines.forEach((raw, idx) => {
    const lineNo = idx + 1;
    const line = raw.trim();
    if (!line) {
      if (out.length) groupId += 1;
      groupHasMain = false;
      return;
    }

    const match = line.match(IMPORT_LINE_RE);
    if (!match) {
      errors.push({
        line: lineNo,
        message: '无法识别该行，需形如：主音轨 [00:00:00.00] 文本 [00:00:03.00]（结束时间可选） / 副音轨 [00:00:01.00] 文本 [00:00:04.00]',
      });
      return;
    }

    const roleLabel = match[1];
    const startMs = parseImportTime(match[2], match[3], match[4], match[5]);
    const rest = match[6] || '';
    if (startMs === null) {
      errors.push({ line: lineNo, message: '起始时间格式非法' });
      return;
    }

    if (roleLabel === '主音轨') {
      let endMs = null;
      let content = rest.trim();
      const mainTrail = rest.trim().match(IMPORT_TRAIL_ANY_RE);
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
      out.push({ id: makeId(), group: groupId, role: 'main', startMs, endMs, text: content, startText: formatClockMs(startMs), endText: endMs != null ? formatClockMs(endMs) : '' });
      groupHasMain = true;
      return;
    }

    const trail = rest.trim().match(IMPORT_TRAIL_ANY_RE);
    if (!trail) {
      errors.push({ line: lineNo, message: '副音轨必须提供结束时间' });
      return;
    }
    const subEndMs = parseClockMs(trail[2]);
    const subContent = (trail[1] || '').trim();
    if (subEndMs === null) {
      errors.push({ line: lineNo, message: '结束时间格式非法' });
      return;
    }
    if (!subContent) {
      errors.push({ line: lineNo, message: '缺少歌词文本' });
      return;
    }
    if (subEndMs <= startMs) {
      errors.push({ line: lineNo, message: '副音轨结束时间必须大于起始时间' });
      return;
    }
    out.push({ id: makeId(), group: groupId, role: 'sub', startMs, endMs: subEndMs, text: subContent, startText: formatClockMs(startMs), endText: formatClockMs(subEndMs) });
  });

  if (!errors.length && out.length === 0) {
    errors.push({ line: 0, message: '没有可导入的歌词行' });
  }
  return { rows: out, errors };
}

function setImportHint(msg) {
  if (els.importHint) els.importHint.textContent = msg || '';
}

// 点「导入」：解析导入框文本 → 追加为新的独立组块（不 regroup，避免影响已有的手工拆组）→ 刷新列表
function importFromText() {
  const raw = els.importText ? els.importText.value : '';
  if (!String(raw || '').trim()) {
    setImportHint('导入框为空，请先粘贴标准格式歌词');
    showErrors([]);
    return;
  }
  const parsed = parseStandardText(raw);
  if (parsed.errors.length) {
    showErrors(parsed.errors.map((e) => (e.line ? `第 ${e.line} 行：${e.message}` : e.message)));
    setImportHint('');
    return;
  }
  if (!parsed.rows.length) {
    setImportHint('没有可导入的歌词行');
    showErrors([]);
    return;
  }
  const base = maxGroupOf(rows) + 1;
  rows = rows.concat(parsed.rows.map((r) => Object.assign({}, r, { group: base + r.group })));
  renderList();
  showErrors([]);
  setImportHint(`已导入 ${parsed.rows.length} 行，共 ${rows.length} 行`);
  if (els.importText) {
    els.importText.value = '';
    els.importText.focus();
  }
}

/* ---------------- 提交 ---------------- */

// 保存前校验：把时间输入框文本按现有解析规则还原为 ms，并校验格式与起止逻辑
function validateRowTimes(list) {
  const messages = [];
  list.forEach((r, i) => {
    const label = `第 ${i + 1} 行（${r.role === 'main' ? '主音轨' : '副音轨'}）`;
    const startText = r.startText != null ? r.startText : formatClockMs(r.startMs);
    const startMs = parseClockMs(startText);
    if (startMs === null) {
      messages.push(`${label}起始时间格式非法，需形如 00:00:00.00`);
      return;
    }
    r.startMs = startMs;
    const endText = (r.endText != null ? r.endText : r.endMs != null ? formatClockMs(r.endMs) : '').trim();
    if (r.role === 'sub') {
      if (!endText) {
        messages.push(`${label}副音轨必须提供结束时间`);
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
    } else if (endText) {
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
    } else {
      r.endMs = null;
    }
  });
  return messages;
}

function confirmAll() {
  const timeMessages = validateRowTimes(rows);
  if (timeMessages.length) {
    showErrors(timeMessages);
    return;
  }
  const messages = validateRows(rows);
  if (messages.length) {
    showErrors(messages);
    return;
  }
  // v1.5.1：此处不再 regroup，否则会把切换拆出的独立组重新按时间合并，导致相邻行被牵连换组
  const text = serializeRows(rows);
  if (!text.trim()) {
    showErrors(['没有可提交的歌词行']);
    return;
  }
  showErrors([]);
  api.cacheEdit.save(text);
}

/* ---------------- 数据加载 / 事件 ---------------- */

function loadData(data) {
  if (!data) return;
  els.title.textContent = '缓存歌词编辑';
  const track = [data.title || '未知歌曲', data.artist || '未知歌手'].join(' - ');
  els.artist.textContent = track;
  rowSeq = 1;
  rows = unitsToRows(data.units || []);
  showErrors([]);
  showSwapHint('');
  setImportHint('');
  if (els.importText) els.importText.value = '';
  renderList();
}

els.btnAdd.addEventListener('click', showAddModal);
els.btnImport.addEventListener('click', importFromText);
els.btnAddCancel.addEventListener('click', hideAddModal);
els.btnAddConfirm.addEventListener('click', addRowFromModal);
els.addText.addEventListener('paste', onAddTextPaste);
els.btnConfirm.addEventListener('click', confirmAll);
els.btnCancel.addEventListener('click', () => api.cacheEdit.close());
els.btnClose.addEventListener('click', () => api.cacheEdit.close());

api.cacheEdit.onData(loadData);
api.cacheEdit.onSaveResult((result) => {
  if (result && result.ok) {
    api.cacheEdit.close();
    return;
  }
  if (result && result.errors && result.errors.length) {
    showErrors(result.errors.map((e) => (e.line ? `第 ${e.line} 行：${e.message}` : e.message)));
  } else {
    showErrors([(result && result.message) || '提交失败']);
  }
});

api.cacheEdit.ready();