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
  editBtn: document.getElementById('editBtn'),
  notice: document.getElementById('noticeBar'),
  noticeText: document.getElementById('noticeText'),
  noticeActionBtn: document.getElementById('noticeActionBtn'),
};

let playerState = null;
let lyricsData = null;
let pipelineStatus = null;
let lastSignature = '';
let noticeTimer = null;
let cacheCheckKey = ''; // 已查询过缓存的曲目（title|artist），避免同曲重复查询
let editCheckSeq = 0; // 缓存查询竞态序号
let identifyPending = false; // 识别按钮点击处理中（防重复点击、驱动视觉反馈）

const STATUS_TEXT = {
  none: '未播放',
  loading: '切歌中',
  playing: '播放中',
  paused: '已暂停',
  stopped: '已停止',
  error: '异常',
};

const LEAD_IN_MS = 0;

/* ---------------- v1.1：超长歌词单行滚动（仅渲染样式，不涉及业务逻辑） ---------------- */

const SCROLL_GAP_PX = 48; // 两次循环之间的间隔
const SCROLL_SPEED_PX_PER_SEC = 70; // 滚动速度（约 70px/s，兼顾可读性与连贯）
const SCROLL_HOLD_RATIO = 0.12; // 每轮起步停留占总时长比例（与 CSS keyframes 的 12% 对应）
const SCROLL_MIN_DURATION_SEC = 3;

/**
 * 创建一行歌词：外层行节点 + 内层文本节点。
 * 内层文本节点用于测量真实文本宽度，超长时再替换为滚动轨道。
 */
function createLyricRow(className, text) {
  const row = document.createElement('div');
  row.className = className;
  const label = document.createElement('span');
  label.className = 'lyric-text';
  label.textContent = text;
  row.appendChild(label);
  return row;
}

/**
 * 测量歌词区内每一行：文本超出可用宽度时切换为单行无缝循环滚动，
 * 未超出则保持居中静止。每次重渲染都会重建节点，动画自然从头开始，无残影。
 */
function applyLyricScroll() {
  const rows = els.lines.querySelectorAll('.lyric-row');
  for (const row of rows) {
    const label = row.querySelector('.lyric-text');
    if (!label) continue;
    const available = row.clientWidth;
    const contentWidth = Math.ceil(label.getBoundingClientRect().width);
    if (!available || contentWidth <= available + 1) continue;

    const text = label.textContent;
    row.classList.add('scroll');

    const track = document.createElement('div');
    track.className = 'lyric-scroll-track';
    const first = document.createElement('span');
    first.className = 'lyric-text';
    first.textContent = text;
    const second = document.createElement('span');
    second.className = 'lyric-text';
    second.setAttribute('aria-hidden', 'true');
    second.textContent = text;
    track.appendChild(first);
    track.appendChild(second);
    row.replaceChildren(track);

    // CSS 动画位移为 -50%（= 一份文本 + 间隔），按距离与速度换算时长，并补偿起步停留
    const unit = contentWidth + SCROLL_GAP_PX;
    const duration = Math.max(
      SCROLL_MIN_DURATION_SEC,
      unit / SCROLL_SPEED_PX_PER_SEC / (1 - SCROLL_HOLD_RATIO)
    );
    row.style.setProperty('--scroll-duration', `${duration.toFixed(2)}s`);
  }
}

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
  if (kind === 'error' || kind === 'cache-permission') cls = ' error';
  else if (kind === 'warn' || kind === 'cache-error' || kind === 'cache-save-fail') cls = ' warn';
  els.notice.className = `notice-bar${cls}`;
  if (els.noticeText) els.noticeText.textContent = data.text;
  else els.notice.textContent = data.text;
  if (els.noticeActionBtn) els.noticeActionBtn.hidden = true;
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

/* ---------------- 曲库路径可视化选择 ---------------- */

/**
 * 立即关闭提示条（选择成功后调用），不影响其它状态的展示
 */
function hideNotice() {
  if (!els.notice) return;
  clearTimeout(noticeTimer);
  noticeTimer = null;
  els.notice.classList.remove('show');
  els.notice.hidden = true;
}

/**
 * 显示「未配置曲库目录」专用提示条：右侧带「选择文件夹」按钮，常驻不自动淡出，
 * 直到用户选定目录成功（提示条关闭）或点击取消（保持不变）。
 */
function showLibraryNotice(text) {
  if (!els.notice) return;
  els.notice.className = 'notice-bar error with-action';
  const message = text || '未配置曲库目录，请先设置曲库路径';
  if (els.noticeText) els.noticeText.textContent = message;
  else els.notice.textContent = message;
  if (els.noticeActionBtn) {
    els.noticeActionBtn.hidden = false;
    els.noticeActionBtn.disabled = false;
    els.noticeActionBtn.textContent = '选择文件夹';
  }
  els.notice.hidden = false;
  void els.notice.offsetWidth;
  els.notice.classList.add('show');
  clearTimeout(noticeTimer);
  noticeTimer = null; // 带操作按钮的提示常驻，避免用户来不及点击
}

/**
 * 点击「选择文件夹」：唤起系统原生目录选择器。
 * - 选定成功：主进程已持久化并实时生效，关闭提示条；
 * - 用户取消：不修改配置，提示条保持不变；
 * - 校验失败 / 接口异常：轻量错误提示，不写入配置。
 */
function onSelectLibraryClick() {
  const btn = els.noticeActionBtn;
  if (!btn || btn.disabled) return;

  if (!window.lyricsAPI || typeof window.lyricsAPI.selectLibraryPath !== 'function') {
    showLibraryNotice('选择接口不可用，请重启程序后重试');
    return;
  }

  btn.disabled = true;
  btn.textContent = '选择中…';

  const restore = () => {
    btn.disabled = false;
    btn.textContent = '选择文件夹';
  };

  let result;
  try {
    result = window.lyricsAPI.selectLibraryPath();
  } catch (err) {
    restore();
    showLibraryNotice('选择曲库目录失败，请重试');
    console.error('[library] 选择失败:', err && err.message);
    return;
  }

  Promise.resolve(result)
    .then((selected) => {
      restore();
      if (typeof selected === 'string' && selected) {
        // 选定成功：配置已由主进程写入并实时生效，关闭提示条
        hideNotice();
      }
      // 用户取消（null）：保持提示条不变
    })
    .catch((err) => {
      restore();
      showLibraryNotice('所选目录无效或不可访问，请重新选择');
      console.error('[library] 选择失败:', err && err.message);
    });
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
  if (els.editBtn) els.editBtn.disabled = busy;
}

/* ---------------- 识别按钮点击反馈与 IPC 兜底 ---------------- */

// 失败原因文案（与主进程 pipeline:trigger 返回的 reason 对应）
function identifyReasonText(reason) {
  switch (reason) {
    case 'no-track':
      return '当前没有播放中的歌曲，无法识别';
    case 'no-library':
      return '未配置曲库目录，请先设置曲库路径';
    case 'no-match':
      return '曲库未命中当前歌曲，无法识别';
    case 'busy':
      return '识别任务进行中，请稍候';
    case 'not-ready':
      return '识别服务未就绪，请稍后重试';
    default:
      return '识别触发失败，请重试';
  }
}

function restoreIdentifyButton() {
  identifyPending = false;
  updateIdentifyButton();
}

/**
 * 「识别」按钮点击处理：
 * 1) 点击立即进入「禁用 + 识别中…」视觉反馈，避免点击毫无反应；
 * 2) 经 invoke 拿到结构化结果，成功交给 pipeline:status 驱动，失败给出轻提示 + console.error，绝不静默；
 * 3) 4 秒安全兜底，防止异常情况下按钮卡在「识别中…」。
 */
function onIdentifyClick() {
  if (!els.identifyBtn || identifyPending) return;
  identifyPending = true;
  els.identifyBtn.disabled = true;
  els.identifyBtn.textContent = '识别中…';
  els.identifyBtn.title = '正在触发识别…';

  const failWith = (reason, detail) => {
    restoreIdentifyButton();
    if (reason === 'no-library') {
      // 未配置曲库：显示带「选择文件夹」按钮的常驻提示条，支持可视化配置
      showLibraryNotice();
    } else {
      showNotice({ kind: 'error', text: identifyReasonText(reason) });
    }
    console.error('[identify] 触发失败:', reason, detail || '');
  };

  // 打包环境下若 preload 未就绪，window.lyricsAPI 可能缺失：给出明确失败提示而非静默
  if (!window.lyricsAPI || typeof window.lyricsAPI.triggerRecognize !== 'function') {
    failWith('not-ready', 'lyricsAPI.triggerRecognize 不可用（preload 未加载？）');
    return;
  }

  let result;
  try {
    result = window.lyricsAPI.triggerRecognize();
  } catch (err) {
    failWith('error', err && err.message);
    return;
  }

  const safety = setTimeout(() => {
    if (identifyPending) restoreIdentifyButton();
  }, 4000);

  Promise.resolve(result)
    .then((res) => {
      clearTimeout(safety);
      if (res && res.ok) {
        // 成功进入确认/执行流程：按钮状态交由 pipeline:status 回调驱动
        identifyPending = false;
        updateIdentifyButton();
      } else {
        failWith((res && res.reason) || 'error');
      }
    })
    .catch((err) => {
      clearTimeout(safety);
      failWith('error', err && err.message);
    });
}

/**
 * 阶段 4：【修改】按钮显隐控制——仅当当前播放歌曲存在有效本地歌词缓存时显示。
 * - 未播放 / 无曲目：隐藏；同一首歌不重复查询（force=true 时强制重查，如识别完成写入缓存后）
 * - 通过主进程 cache.has(track) 精准判断（主键：歌名+歌手，复用 LyricsCache.load 校验）
 */
function refreshEditButton(force) {
  if (!els.editBtn) return;
  const track =
    playerState && playerState.hasSession && playerState.title
      ? { title: playerState.title, artist: playerState.artist || '' }
      : null;
  if (!track) {
    cacheCheckKey = '';
    els.editBtn.hidden = true;
    return;
  }
  const key = `${track.title}|${track.artist}`;
  if (!force && key === cacheCheckKey) return;
  cacheCheckKey = key;
  if (!window.lyricsAPI || !window.lyricsAPI.cache || typeof window.lyricsAPI.cache.has !== 'function') return;
  const seq = ++editCheckSeq;
  Promise.resolve(window.lyricsAPI.cache.has(track))
    .then((res) => {
      if (seq !== editCheckSeq) return; // 曲目已切换，丢弃过期结果
      els.editBtn.hidden = !(res && res.has);
    })
    .catch(() => {
      if (seq !== editCheckSeq) return;
      els.editBtn.hidden = true;
    });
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
  const row = createLyricRow(`lyric-row main${unit ? ' active' : ' future'}`, text);
  els.lines.appendChild(row);
  applyLyricScroll();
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
 * 多音轨句组渲染（v1.5.2 修正）：收集**全部**句组的主/副音轨行，每行按自身 startMs~endMs 显隐。
 * v1.5.5 补充：参与渲染的行先按「同一 startMs 内主音轨在前、副音轨在后」定序（跨句组的原有先后顺序不变），
 * 主音轨时间到期后不再以淡化行保留——副音轨单独展示时自动取主音轨高亮样式。
 * 原实现先用 findGroupIndex 挑出唯一"当前组"再渲染，导致 startMs 相同的多个句组互相顶掉、
 * 其中一行（尤其是先出现的主音轨）完全不显示。此处不再依据起始时间做任何去重或隐藏；
 * 高亮判定、主/副样式分支与淡化行逻辑均保持原样。
 */
function collectGroupTracks(units) {
  const tracks = [];
  for (const unit of units) {
    if (!unit) continue;
    if (unit.mainTrack) tracks.push(Object.assign({ role: 'main' }, unit.mainTrack));
    for (const sub of unit.subTracks || []) tracks.push(Object.assign({ role: 'sub' }, sub));
  }
  return tracks;
}

/**
 * v1.5.5：为参与渲染的行定序——同一 startMs 的行按「主音轨在前、副音轨在后」输出，
 * 使主副同时有效时主行一定排在上方；不同 startMs 的块保持缓存里的原有先后顺序。
 * 仅调整数组顺序，不做任何去重、隐藏，也不涉及布局或尺寸计算。
 */
function orderTracksByStartRole(tracks) {
  const buckets = new Map();
  for (const track of tracks) {
    const key = Number(track.startMs) || 0;
    if (!buckets.has(key)) buckets.set(key, { mains: [], subs: [] });
    const bucket = buckets.get(key);
    if (track.role === 'main') bucket.mains.push(track);
    else bucket.subs.push(track);
  }
  const ordered = [];
  const emitted = new Set();
  for (const track of tracks) {
    const key = Number(track.startMs) || 0;
    if (emitted.has(key)) continue;
    emitted.add(key);
    const bucket = buckets.get(key);
    ordered.push(...bucket.mains, ...bucket.subs);
  }
  return ordered;
}

function renderGroup(units, posMs) {
  const idx = findGroupIndex(units, posMs);
  const tracks = orderTracksByStartRole(collectGroupTracks(units));
  // 全部行里最早的起始时间，仅用于"一行都还没开始"时的淡化行兜底（不再参与任何隐藏判定）
  const earliestStart = tracks.reduce((m, t) => Math.min(m, Number(t.startMs) || 0), Number.POSITIVE_INFINITY);

  const states = tracks.map((t) => trackState(t, posMs));
  const activeIndexes = states.map((s, i) => (s === 'active' ? i : -1)).filter((i) => i >= 0);
  let highlightIndex = -1;
  if (activeIndexes.length) {
    const mainIndex = activeIndexes.find((i) => tracks[i].role === 'main');
    highlightIndex = mainIndex !== undefined ? mainIndex : activeIndexes[activeIndexes.length - 1];
  }
  // 阶段 4-2（v1.5.6）：本次高亮落在副音轨上（当前时间范围无主音轨 active）时追加 as-main 标记；
  // 该标记仅表示「该副音轨是当前高亮行」，样式上只提高文字颜色，不改字号、行高与对齐（见 style.css）
  const highlightAsMain = highlightIndex >= 0 && tracks[highlightIndex] && tracks[highlightIndex].role === 'sub';

  const allRows = tracks.map((track, i) => ({ track, state: states[i], highlighted: i === highlightIndex }));
  const activeRows = allRows.filter((row) => row.state === 'active');

  // 任务2：显式结束的主音轨到达结束时间后，以淡化行保留（副音轨仍各自独立计时，不受影响）
  const explicitPastMain = allRows.find(
    (row) => row.track.role === 'main' && row.track.endExplicit === true && row.state === 'past'
  );

  // 任务2（v1.5.5 调整）：有有效行时只渲染有效行——主音轨时间到期即移除，不再以淡化行保留；
  // 此时剩余副音轨单独展示（v1.5.6）：仍按副音轨自身字号与排版渲染，仅文字颜色改为高亮，不再升为主音轨大字
  let rows;
  if (activeRows.length) {
    rows = activeRows;
  } else if (posMs < earliestStart) {
    // 全部行都未开始时保留一条淡化行，避免悬浮窗空白
    rows = [{ track: tracks[0], state: 'future', highlighted: false }];
  } else {
    // 组内全部已过时保留一条淡化行（显式结束主音轨优先，体现淡去）
    rows = [{ track: explicitPastMain ? explicitPastMain.track : tracks[tracks.length - 1], state: 'past', highlighted: false }];
  }

  const sig = `group|${idx}|${rows
    .map((r) => `${r.track.role}:${r.track.text}:${r.state}:${r.highlighted ? 1 : 0}`)
    .join('~')}`;
  if (sig === lastSignature) return;
  lastSignature = sig;

  els.lines.className = `lyric-lines${highlightIndex >= 0 ? ' active-group' : ''}`;
  els.lines.replaceChildren();
  const nodes = rows.map((row) => {
    const classes = ['lyric-row', row.track.role, row.state];
    if (row.highlighted) {
      classes.push('active');
      // 阶段 4-2：副音轨为当前高亮行时追加 as-main（副音轨判定不变；v1.5.6 起该标记只代表高亮，不代表放大）
      if (row.track.role === 'sub' && highlightAsMain) classes.push('as-main');
    }
    return createLyricRow(classes.join(' '), row.track.text);
  });
  for (const node of nodes) els.lines.appendChild(node);
  applyLyricScroll();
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

  // v1.2：暂停时冻结超长歌词滚动动画（仅样式，不影响任何业务状态）
  if (els.card) els.card.classList.toggle('is-paused', playerState.status === 'paused');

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
    refreshEditButton();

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
      refreshEditButton(true);
    });
  }

  if (typeof window.lyricsAPI.onPipeline === 'function') {
    window.lyricsAPI.onPipeline((data) => {
      pipelineStatus = data;
      updateIdentifyButton();
      if (data && data.state === 'done') refreshEditButton(true);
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

  // v1.4：关闭按钮提示文案随「关闭窗口行为」动态适配——tray 显示「隐藏到托盘」，exitApp 显示「退出程序」
  function applyCloseWindowHint(action) {
    if (!els.hideBtn) return;
    els.hideBtn.title = action === 'exitApp' ? '退出程序' : '隐藏到托盘';
  }

  if (window.lyricsAPI.settings) {
    if (typeof window.lyricsAPI.settings.getCloseAction === 'function') {
      Promise.resolve(window.lyricsAPI.settings.getCloseAction())
        .then((res) => applyCloseWindowHint(res && res.action))
        .catch(() => applyCloseWindowHint('tray'));
    }
    if (typeof window.lyricsAPI.settings.onChanged === 'function') {
      window.lyricsAPI.settings.onChanged((data) => applyCloseWindowHint(data && data.closeWindowAction));
    }
  }

  if (els.editBtn && window.lyricsAPI.cache && typeof window.lyricsAPI.cache.openEdit === 'function') {
    els.editBtn.addEventListener('click', () => window.lyricsAPI.cache.openEdit());
  }
}

// 识别按钮独立绑定：不受 window.lyricsAPI 是否就绪影响，确保点击始终有反馈与失败兜底
if (els.identifyBtn) {
  els.identifyBtn.addEventListener('click', onIdentifyClick);
  updateIdentifyButton();
}

// 曲库提示条「选择文件夹」按钮独立绑定：点击唤起系统原生目录选择器
if (els.noticeActionBtn) {
  els.noticeActionBtn.addEventListener('click', onSelectLibraryClick);
}

setInterval(() => {
  if (playerState && playerState.hasSession) updateProgress();
  renderLyrics();
}, 200);