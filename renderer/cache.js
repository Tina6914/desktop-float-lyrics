'use strict';

/**
 * 阶段 4-1：本地歌词缓存列表页
 * 只做展示（基础缓存查询），删除 / 批量编辑等留待后续子阶段。
 * 数据来源：主进程 ipcMain.handle('cache:list') -> LyricsCache.list()
 */

const api = window.lyricsAPI;
const els = {
  refreshBtn: document.getElementById('refreshBtn'),
  closeBtn: document.getElementById('closeBtn'),
  cacheCount: document.getElementById('cacheCount'),
  cacheBody: document.getElementById('cacheBody'),
  emptyState: document.getElementById('emptyState'),
};

function pad2(value) {
  return String(value).padStart(2, '0');
}

// ISO 时间 -> YYYY-MM-DD HH:mm（解析失败时原样返回）
function formatSavedAt(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(
    d.getMinutes()
  )}`;
}

function renderEntries(entries) {
  const body = els.cacheBody;
  body.replaceChildren();

  if (!entries || !entries.length) {
    els.cacheCount.textContent = '共 0 条';
    els.emptyState.textContent = '暂无本地歌词缓存';
    els.emptyState.hidden = false;
    return;
  }

  els.emptyState.hidden = true;
  els.cacheCount.textContent = `共 ${entries.length} 条`;

  for (const e of entries) {
    const tr = document.createElement('tr');

    const title = document.createElement('td');
    title.className = 'col-title';
    title.textContent = e.title || '未知歌曲';
    title.title = e.title || '';

    const artist = document.createElement('td');
    artist.className = 'col-artist';
    artist.textContent = e.artist || '未知歌手';
    artist.title = e.artist || '';

    const num = document.createElement('td');
    num.className = 'col-num';
    num.textContent = String(e.unitCount || 0);

    const source = document.createElement('td');
    source.className = 'col-source';
    source.textContent = e.source || '—';

    const time = document.createElement('td');
    time.className = 'col-time';
    time.textContent = formatSavedAt(e.savedAt);

    tr.append(title, artist, num, source, time);
    body.appendChild(tr);
  }
}

async function loadList() {
  els.cacheCount.textContent = '加载中…';
  try {
    const res = await api.cache.list();
    if (!res || res.ok === false) {
      els.cacheCount.textContent = `读取缓存失败：${(res && res.message) || '未知错误'}`;
      els.cacheBody.replaceChildren();
      els.emptyState.textContent = '缓存目录读取失败';
      els.emptyState.hidden = false;
      return;
    }
    renderEntries(res.entries || []);
  } catch (err) {
    els.cacheCount.textContent = `读取缓存失败：${err && err.message ? err.message : String(err)}`;
    els.cacheBody.replaceChildren();
    els.emptyState.textContent = '缓存目录读取失败';
    els.emptyState.hidden = false;
  }
}

els.refreshBtn.addEventListener('click', loadList);
els.closeBtn.addEventListener('click', () => {
  if (api.cache && typeof api.cache.close === 'function') api.cache.close();
  else window.close();
});

loadList();