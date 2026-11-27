'use strict';

const api = window.lyricsAPI;
const els = {
  windowTitle: document.getElementById('windowTitle'),
  closeBtn: document.getElementById('closeBtn'),
  confirmView: document.getElementById('confirmView'),
  confirmTrack: document.getElementById('confirmTrack'),
  confirmPath: document.getElementById('confirmPath'),
  btnNo: document.getElementById('btnNo'),
  btnLyricsOnly: document.getElementById('btnLyricsOnly'),
  btnYes: document.getElementById('btnYes'),
  importView: document.getElementById('importView'),
  importMeta: document.getElementById('importMeta'),
  asrText: document.getElementById('asrText'),
  importText: document.getElementById('importText'),
  errors: document.getElementById('errors'),
  btnCancel: document.getElementById('btnCancel'),
  btnSubmit: document.getElementById('btnSubmit'),
};

let currentMode = '';

function pad2(value) {
  return String(value).padStart(2, '0');
}

/**
 * 秒 -> HH:MM:SS.xx（仅展示层格式化，内部仍用原始秒数）
 */
function formatClock(sec) {
  const totalCs = Math.round(Math.max(0, Number(sec) || 0) * 100);
  const cs = totalCs % 100;
  const totalSec = Math.floor(totalCs / 100);
  const s = totalSec % 60;
  const m = Math.floor(totalSec / 60) % 60;
  const h = Math.floor(totalSec / 3600);
  return `${pad2(h)}:${pad2(m)}:${pad2(s)}.${pad2(cs)}`;
}

function formatAsrPreview(text) {
  return String(text || '').replace(
    /\[(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)\]/g,
    (_match, start, end) => `[${formatClock(start)}-${formatClock(end)}]`
  );
}

function showErrors(errors) {
  if (!errors || !errors.length) {
    els.errors.textContent = '';
    return;
  }
  els.errors.textContent = errors.map((e) => `第 ${e.line} 行：${e.message}`).join('\n');
}

function renderConfirm(data) {
  currentMode = 'confirm';
  els.windowTitle.textContent = '生成对齐歌词？';
  els.confirmView.hidden = false;
  els.importView.hidden = true;
  const artist = data.artist ? ` - ${data.artist}` : '';
  els.confirmTrack.textContent = `${data.title || '未知歌曲'}${artist}`;
  els.confirmPath.textContent = data.audioPath || '';
}

function buildSearchSummary(data) {
  const info = data.searchInfo || {};
  const parts = [];
  if (info.source) parts.push(`歌词源 ${info.source}`);
  else parts.push('无可用歌词源');
  if (info.songTitle) parts.push(`${info.songTitle} - ${info.songArtist || '未知'}`);
  if (typeof info.similarity === 'number') parts.push(`相似度 ${info.similarity}`);
  const attempts = (info.attempts || [])
    .filter((a) => a.source !== 'qq')
    .map((a) => `${a.source}:hits=${a.hits},accepted=${a.accepted}`)
    .join('  ');
  if (attempts) parts.push(attempts);
  return parts.join(' · ');
}

function renderImport(data) {
  const sameMode = currentMode === 'import';
  currentMode = 'import';
  els.windowTitle.textContent = '手动导入歌词';
  els.confirmView.hidden = true;
  els.importView.hidden = false;
  els.importMeta.textContent =
    `ASR ${data.asrSentenceCount} 句 / 标准文本 ${data.stdSentenceCount} 句 · ${data.reason || ''}\n` +
    buildSearchSummary(data);
  els.asrText.textContent = formatAsrPreview(data.asrText) || '（无 ASR 结果）';
  if (!sameMode) {
    els.importText.value = '';
    showErrors([]);
  }
}

function render(data) {
  if (!data) return;
  if (data.mode === 'import') renderImport(data);
  else renderConfirm(data);
}

/* ---------------- 事件 ---------------- */

els.closeBtn.addEventListener('click', () => api.prompt.close());

els.btnNo.addEventListener('click', () => api.prompt.confirm('no'));
els.btnLyricsOnly.addEventListener('click', () => api.prompt.confirm('lyrics-only'));
els.btnYes.addEventListener('click', () => api.prompt.confirm('full'));

els.btnCancel.addEventListener('click', () => api.prompt.close());

els.btnSubmit.addEventListener('click', () => {
  const text = els.importText.value.trim();
  if (!text) {
    showErrors([{ line: 0, message: '导入内容不能为空' }]);
    return;
  }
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