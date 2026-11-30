'use strict';

const els = {
  card: document.getElementById('card'),
  title: document.getElementById('trackTitle'),
  artist: document.getElementById('trackArtist'),
  lines: document.getElementById('lyricLines'),
  time: document.getElementById('timeText'),
  badge: document.getElementById('statusBadge'),
  fill: document.getElementById('progressFill'),
  hideBtn: document.getElementById('hideBtn'),
  identifyBtn: document.getElementById('identifyBtn'),
  notice: document.getElementById('noticeBar'),
};

let playerState = null;
let lyricsData = null;
let pipelineStatus = null;
let lastSignature = '';
let noticeTimer = null;

const STATUS_TEXT = {
  none: '未播放',
  loading: '切歌中',
  playing: '播放中',
  paused: '已暂停',
  stopped: '已停止',
  error: '异常',
};

const LEAD_IN_MS = 0;

function formatMs(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * 基于主进程给出的采样点做本地插值，避免 300ms 轮询导致进度跳跃
 */
function computePosition() {
  if (!playerState || !playerState.hasSession) return 0;
  const base = playerState.positionMs || 0;
  const elapsed = playerState.status === 'playing' ? Date.now() - playerState.sampleTime : 0;
  const duration = playerState.durationMs || 0;
  const pos = base + Math.max(0, elapsed);
  if (duration > 0) return Math.min(pos, duration);
  return pos;
}

function setBadge(kind, text) {
  els.badge.className = `badge ${kind}`;
  els.badge.textContent = text;
}

/**
 * 阶段 3-3：缓存相关轻量提示（缓存异常 / 保存失败 / 权限不足），数秒后淡出
 * 去重由主进程 pipeline 层负责，这里只负责单条展示
 */
function showNotice(data) {
  if (!els.notice || !data || !data.text) return;
  const kind = data.kind || '';
  let cls = '';
  if (kind === 'cache-permission') cls = ' error';
  else if (kind === 'cache-error' || kind === 'cache-save-fail') cls = ' warn';
  els.notice.className = `notice-bar${cls}`;
  els.notice.textContent = data.text;
  els.notice.hidden = false;
  void els.notice.offsetWidth;
  els.notice.classList.add('show');
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    els.notice.classList.remove('show');
    noticeTimer = setTimeout(() => {
      els.notice.hidden = true;
    }, 240);
  }, 3200);
}

function isBusyStatus(status) {
  if (!status) return false;
  return status.state === 'running' || status.state === 'confirm' || status.state === 'need-import';
}

function updateIdentifyButton() {
  if (!els.identifyBtn) return;
  const busy = isBusyStatus(pipelineStatus);
  els.identifyBtn.disabled = busy;
  els.identifyBtn.textContent = busy ? '处理中' : '识别';
  els.identifyBtn.title = busy ? '任务进行中，请等待完成' : '为当前歌曲生成歌词';
}

function placeholderText() {
  const st = pipelineStatus;
  if (st && st.state === 'running') {
    const pct = Math.round((st.percent || 0) * 100);
    return `${st.stageText || '处理中'} ${pct}%`;
  }
  if (st && st.state === 'confirm') return '等待确认…';
  if (st && st.state === 'need-import') return '句数不一致，请手动导入歌词';
  if (st && st.state === 'failed') return `识别失败：${st.message || '未知错误'}`;
  if (st && st.state === 'done' && st.message) return st.message;
  return '暂无歌词';
}

function renderPlaceholder() {
  const text = placeholderText();
  const waiting = !pipelineStatus || pipelineStatus.state !== 'done';
  const sig = `placeholder|${text}|${waiting}`;
  if (sig === lastSignature) return;
  lastSignature = sig;
  els.lines.className = 'lyric-lines';
  els.lines.replaceChildren();
  const div = document.createElement('div');
  div.className = `lyric-placeholder${waiting ? ' waiting' : ''}`;
  div.textContent = text;
  els.lines.appendChild(div);
}

function findCurrentUnit(units, posMs) {
  if (!units.length) return null;
  if (posMs < units[0].startMs) return null;
  let current = units[0];
  for (let i = 0; i < units.length; i++) {
    if (units[i].startMs <= posMs) current = units[i];
    else break;
  }
  return current;
}

function renderSingleLine(posMs) {
  const units = lyricsData && Array.isArray(lyricsData.units) ? lyricsData.units : [];
  const unit = findCurrentUnit(units, posMs);
  const text = unit ? unit.text : '…';
  const sig = `single|${text}|${unit ? 1 : 0}`;
  if (sig === lastSignature) return;
  lastSignature = sig;
  els.lines.className = `lyric-lines${unit ? ' active-group' : ''}`;
  els.lines.replaceChildren();
  const row = document.createElement('div');
  row.className = `lyric-row main${unit ? ' active' : ' future'}`;
  row.textContent = text;
  els.lines.appendChild(row);
}

function isGroupUnit(unit) {
  return unit && (unit.mainTrack !== undefined || unit.subTracks !== undefined);
}

function findGroupIndex(units, posMs) {
  let idx = 0;
  for (let i = 0; i < units.length; i++) {
    if (units[i].startMs <= posMs) idx = i;
    else break;
  }
  return idx;
}

function trackState(track, posMs) {
  const startMs = Number(track.startMs) || 0;
  const endMs = Number(track.endMs) || 0;
  if (posMs < startMs - LEAD_IN_MS) return 'future';
  if (endMs > 0 && posMs >= endMs) return 'past';
  return 'active';
}

/**
 * 多音轨句组：只渲染当前组，组内主/副音轨各自按起止时间显隐
 */
function renderGroup(units, posMs) {
  const idx = findGroupIndex(units, posMs);
  const unit = units[idx];
  const tracks = [];
  if (unit.mainTrack) tracks.push(Object.assign({ role: 'main' }, unit.mainTrack));
  for (const sub of unit.subTracks || []) tracks.push(Object.assign({ role: 'sub' }, sub));

  const states = tracks.map((t) => trackState(t, posMs));
  const activeIndexes = states.map((s, i) => (s === 'active' ? i : -1)).filter((i) => i >= 0);
  let highlightIndex = -1;
  if (activeIndexes.length) {
    const mainIndex = activeIndexes.find((i) => tracks[i].role === 'main');
    highlightIndex = mainIndex !== undefined ? mainIndex : activeIndexes[activeIndexes.length - 1];
  }

  let rows = tracks
    .map((track, i) => ({ track, state: states[i], highlighted: i === highlightIndex }))
    .filter((row) => row.state === 'active');

  // 组内全部未开始 / 全部已过时保留一条淡化行，避免悬浮窗空白
  if (!rows.length) {
    if (posMs < unit.startMs) {
      rows = [{ track: tracks[0], state: 'future', highlighted: false }];
    } else {
      rows = [{ track: tracks[tracks.length - 1], state: 'past', highlighted: false }];
    }
  }

  const sig = `group|${idx}|${rows
    .map((r) => `${r.track.role}:${r.track.text}:${r.state}:${r.highlighted ? 1 : 0}`)
    .join('~')}`;
  if (sig === lastSignature) return;
  lastSignature = sig;

  els.lines.className = `lyric-lines${highlightIndex >= 0 ? ' active-group' : ''}`;
  els.lines.replaceChildren();
  rows.forEach((row) => {
    const div = document.createElement('div');
    const classes = ['lyric-row', row.track.role, row.state];
    if (row.highlighted) classes.push('active');
    div.className = classes.join(' ');
    div.textContent = row.track.text;
    els.lines.appendChild(div);
  });
}

function renderLyrics() {
  const units = lyricsData && Array.isArray(lyricsData.units) ? lyricsData.units : [];
  if (!units.length) {
    renderPlaceholder();
    return;
  }
  const posMs = computePosition();
  const grouped = lyricsData.mode === 'manual' || units.some(isGroupUnit);
  if (grouped) renderGroup(units, posMs);
  else renderSingleLine(posMs);
}

function render() {
  if (!playerState) return;

  if (!playerState.hasSession) {
    if (playerState.status === 'error') {
      els.title.textContent = '监听异常';
      els.artist.textContent = playerState.errorMessage || 'SMTC 桥接不可用';
      setBadge('error', '异常');
    } else if (playerState.status === 'loading') {
      els.title.textContent = '切歌中…';
      els.artist.textContent = '正在读取新的媒体会话';
      setBadge('', '切歌中');
    } else {
      els.title.textContent = '等待播放';
      els.artist.textContent = '暂无播放内容';
      setBadge('', STATUS_TEXT.none);
    }
    els.time.textContent = '00:00 / 00:00';
    els.fill.style.width = '0%';
    renderLyrics();
    return;
  }

  els.title.textContent = playerState.title || '未知歌曲';
  els.artist.textContent = playerState.artist || '未知歌手';

  const kind = playerState.status === 'playing' ? 'playing' : playerState.status === 'paused' ? 'paused' : '';
  setBadge(kind, STATUS_TEXT[playerState.status] || '未知');
  updateProgress();
  renderLyrics();
}

function updateProgress() {
  if (!playerState || !playerState.hasSession) return;
  const pos = computePosition();
  const duration = playerState.durationMs || 0;
  els.time.textContent = `${formatMs(pos)} / ${duration > 0 ? formatMs(duration) : '--:--'}`;
  const percent = duration > 0 ? Math.min(100, (pos / duration) * 100) : 0;
  els.fill.style.width = `${percent.toFixed(2)}%`;
}

if (window.lyricsAPI) {
  window.lyricsAPI.onState((data) => {
    const isNewTrack =
      playerState &&
      playerState.hasSession &&
      data.hasSession &&
      (data.title !== playerState.title || data.artist !== playerState.artist);

    playerState = data;
    render();

    if (isNewTrack) {
      els.card.classList.add('flash');
      setTimeout(() => els.card.classList.remove('flash'), 420);
    }
  });

  if (typeof window.lyricsAPI.onLyrics === 'function') {
    window.lyricsAPI.onLyrics((data) => {
      lyricsData = data;
      lastSignature = '';
      renderLyrics();
    });
  }

  if (typeof window.lyricsAPI.onPipeline === 'function') {
    window.lyricsAPI.onPipeline((data) => {
      pipelineStatus = data;
      updateIdentifyButton();
      lastSignature = '';
      renderLyrics();
    });
  }

  if (typeof window.lyricsAPI.onNotice === 'function') {
    window.lyricsAPI.onNotice((data) => showNotice(data));
  }

  if (typeof window.lyricsAPI.hideWindow === 'function') {
    els.hideBtn.addEventListener('click', () => window.lyricsAPI.hideWindow());
  }

  if (els.identifyBtn && typeof window.lyricsAPI.triggerRecognize === 'function') {
    els.identifyBtn.addEventListener('click', () => window.lyricsAPI.triggerRecognize());
  }
}

setInterval(() => {
  if (playerState && playerState.hasSession) updateProgress();
  renderLyrics();
}, 200);