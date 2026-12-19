'use strict';

const els = {
  closeBtn: document.getElementById('closeBtn'),
  currentVersion: document.getElementById('currentVersion'),
  modeBadge: document.getElementById('modeBadge'),
  sourcePath: document.getElementById('sourcePath'),
  chooseSourceBtn: document.getElementById('chooseSourceBtn'),
  statusText: document.getElementById('statusText'),
  updateBox: document.getElementById('updateBox'),
  curVer: document.getElementById('curVer'),
  latestVer: document.getElementById('latestVer'),
  changelog: document.getElementById('changelog'),
  pkgInfo: document.getElementById('pkgInfo'),
  errorBox: document.getElementById('errorBox'),
  recheckBtn: document.getElementById('recheckBtn'),
  laterBtn: document.getElementById('laterBtn'),
  updateBtn: document.getElementById('updateBtn'),
};

let busy = false;

function setStatus(text, kind) {
  els.statusText.textContent = text;
  els.statusText.className = `status${kind ? ' ' + kind : ''}`;
}

function showError(message) {
  els.errorBox.textContent = String(message || '');
  els.errorBox.hidden = false;
}

function hideError() {
  els.errorBox.hidden = true;
  els.errorBox.textContent = '';
}

function setBusy(value) {
  busy = value;
  els.recheckBtn.disabled = value;
  els.chooseSourceBtn.disabled = value;
  if (!value) els.updateBtn.disabled = false;
}

function formatSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function baseName(p) {
  return String(p || '').split(/[\\/]/).pop();
}

function renderSourceMeta(res) {
  if (!res) return;
  if (res.currentVersion) els.currentVersion.textContent = 'v' + res.currentVersion;
  if (res.sourceDir) {
    els.sourcePath.textContent = res.sourceDir;
    els.sourcePath.title = res.sourceDir;
  }
  if (res.mode) {
    els.modeBadge.hidden = false;
    els.modeBadge.textContent = res.mode === 'portable' ? '便携版' : '安装版';
  }
}

function resetActions() {
  els.updateBox.hidden = true;
  els.updateBtn.hidden = true;
  els.laterBtn.hidden = true;
}

function renderResult(res) {
  hideError();
  resetActions();

  if (!res || !res.ok) {
    setStatus('检查更新失败', 'error');
    showError((res && res.message) || '无法读取更新信息，请确认更新源目录可用');
    els.laterBtn.hidden = false;
    return;
  }

  renderSourceMeta(res);

  if (!res.hasUpdate) {
    setStatus('已是最新版本', 'up-to-date');
    els.laterBtn.hidden = false;
    return;
  }

  els.updateBox.hidden = false;
  els.curVer.textContent = 'v' + res.currentVersion;
  els.latestVer.textContent = 'v' + res.latestVersion;
  els.changelog.textContent = res.changelog || '（无更新日志）';

  if (res.mode === 'portable') {
    const name = baseName(res.portablePath) || baseName(res.setupPath);
    const size = res.portableSize != null ? formatSize(res.portableSize) : '';
    els.pkgInfo.textContent = `新版便携版文件：${name}${size ? '（' + size + '）' : ''}，更新时将替换当前 portable exe`;
  } else {
    els.pkgInfo.textContent = `安装包：${baseName(res.setupPath)}（${formatSize(res.fileSize)}）`;
  }

  setStatus('发现新版本，是否立即更新？', 'has-update');
  els.updateBtn.hidden = false;
  els.laterBtn.hidden = false;
}

async function loadSource() {
  try {
    if (!window.lyricsAPI || !window.lyricsAPI.update) return;
    const res = await window.lyricsAPI.update.source();
    if (res && res.ok) renderSourceMeta(res);
  } catch (_) {
    /* ignore */
  }
}

async function runCheck() {
  if (busy) return;
  if (!window.lyricsAPI || !window.lyricsAPI.update || typeof window.lyricsAPI.update.check !== 'function') {
    setStatus('更新接口不可用', 'error');
    showError('更新接口未就绪，请重启程序后重试');
    return;
  }
  setBusy(true);
  hideError();
  resetActions();
  setStatus('正在检查更新…');

  let res;
  try {
    res = await window.lyricsAPI.update.check();
  } catch (err) {
    res = { ok: false, reason: 'error', message: err && err.message ? err.message : String(err) };
  }
  setBusy(false);
  renderResult(res);
}

async function onUpdate() {
  if (busy) return;
  if (!window.lyricsAPI || !window.lyricsAPI.update || typeof window.lyricsAPI.update.apply !== 'function') {
    showError('更新接口未就绪');
    return;
  }
  setBusy(true);
  hideError();
  setStatus('正在复制并校验安装包…');
  els.updateBtn.disabled = true;
  els.updateBtn.textContent = '处理中…';

  let res;
  try {
    res = await window.lyricsAPI.update.apply();
  } catch (err) {
    res = { ok: false, reason: 'error', message: err && err.message ? err.message : String(err) };
  }

  if (!res || !res.ok) {
    setBusy(false);
    els.updateBtn.disabled = false;
    els.updateBtn.textContent = '立即更新';
    setStatus('更新未完成，旧版继续运行', 'error');
    showError((res && res.message) || '更新失败，旧版继续运行');
    return;
  }

  // 已通过校验并准备安装：主进程会在稍后保存状态、关闭程序并启动安装程序
  setStatus('准备安装…正在保存状态并关闭当前程序', 'preparing');
  els.laterBtn.hidden = true;
  els.updateBtn.hidden = true;
}

function dismiss() {
  if (window.lyricsAPI && window.lyricsAPI.update) window.lyricsAPI.update.dismiss();
}

document.addEventListener('DOMContentLoaded', () => {
  els.closeBtn.addEventListener('click', dismiss);
  els.laterBtn.addEventListener('click', dismiss);
  els.recheckBtn.addEventListener('click', runCheck);
  els.updateBtn.addEventListener('click', onUpdate);

  els.chooseSourceBtn.addEventListener('click', async () => {
    if (busy) return;
    try {
      const res = await window.lyricsAPI.update.chooseSource();
      if (res && res.ok && res.sourceDir) {
        els.sourcePath.textContent = res.sourceDir;
        els.sourcePath.title = res.sourceDir;
        await runCheck();
      }
      // 用户取消：保持原状
    } catch (_) {
      /* ignore */
    }
  });

  if (window.lyricsAPI && window.lyricsAPI.update && typeof window.lyricsAPI.update.onStatus === 'function') {
    window.lyricsAPI.update.onStatus((status) => {
      if (status && status.stage === 'error') {
        setBusy(false);
        els.updateBtn.hidden = false;
        els.updateBtn.disabled = false;
        els.updateBtn.textContent = '立即更新';
        setStatus('更新失败，旧版继续运行', 'error');
        showError(status.message || '启动安装程序失败，旧版继续运行');
      }
    });
  }

  loadSource();
  runCheck();
});