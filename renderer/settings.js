'use strict';

/**
 * v1.4 设置面板：关闭窗口行为
 *
 * 下拉单选即时写入 settings.json 的 closeWindowAction（tray / exitApp）。
 * 主进程在每次点击关闭按钮时读取当前配置分支，因此选择后实时生效、无需重启。
 */
(function () {
  const select = document.getElementById('closeActionSelect');
  const hint = document.getElementById('closeActionHint');
  const desc = document.getElementById('closeActionDesc');
  const saveState = document.getElementById('saveState');
  const closeBtn = document.getElementById('closeBtn');
  const api = window.lyricsAPI ? window.lyricsAPI.settings : null;
  const winApi = window.lyricsAPI ? window.lyricsAPI.settingsWindow : null;

  const LABELS = { tray: '最小化到托盘', exitApp: '完全退出程序' };
  const DESCS = {
    tray: '点击关闭按钮只隐藏悬浮窗，程序保留在系统托盘，后台继续监听媒体并展示歌词。',
    exitApp: '点击关闭按钮直接完全退出：关闭全部窗口、移除托盘图标并停止媒体监听进程。',
  };

  let hintTimer = null;

  function normalize(value) {
    return value === 'exitApp' ? 'exitApp' : 'tray';
  }

  function render(value) {
    const action = normalize(value);
    select.value = action;
    hint.textContent = '当前：' + LABELS[action];
    desc.textContent = DESCS[action];
  }

  async function load() {
    if (!api || typeof api.getCloseAction !== 'function') {
      render('tray');
      saveState.textContent = '设置未就绪';
      return;
    }
    try {
      const res = await api.getCloseAction();
      render(res && res.action);
    } catch (err) {
      render('tray');
      saveState.textContent = '读取设置失败，已按默认值显示';
    }
  }

  select.addEventListener('change', async () => {
    const value = normalize(select.value);
    if (!api || typeof api.setCloseAction !== 'function') {
      saveState.textContent = '保存失败：设置未就绪';
      return;
    }
    try {
      const res = await api.setCloseAction(value);
      render(res && res.action ? res.action : value);
      saveState.textContent = '已保存，立即生效';
    } catch (err) {
      saveState.textContent = '保存失败，已恢复原选择';
      await load();
      return;
    }
    if (hintTimer) clearTimeout(hintTimer);
    hintTimer = setTimeout(() => {
      saveState.textContent = '';
    }, 2500);
  });

  /* ---------------- v1.5：自动更新检查开关与更新源地址 ---------------- */
  const toggle = document.getElementById('updateCheckToggle');
  const checkDesc = document.getElementById('updateCheckDesc');
  const sourceInput = document.getElementById('updateSourceInput');
  const saveSourceBtn = document.getElementById('saveSourceBtn');
  const clearSourceBtn = document.getElementById('clearSourceBtn');
  const sourceDesc = document.getElementById('updateSourceDesc');

  const CHECK_ON = '开启后，程序启动时会读取下方更新源地址里的 version.json，与当前版本对比，发现新版本才弹窗提醒。';
  const CHECK_OFF = '已关闭：启动时不再检查更新。需要时仍可在托盘菜单「检查更新」手动进行。';

  let checkEnabled = true;
  let updateTimer = null;

  function renderCheck(value) {
    checkEnabled = value !== false;
    toggle.classList.toggle('on', checkEnabled);
    toggle.setAttribute('aria-checked', checkEnabled ? 'true' : 'false');
    checkDesc.textContent = checkEnabled ? CHECK_ON : CHECK_OFF;
  }

  function renderUrl(value) {
    const url = String(value || '');
    if (document.activeElement !== sourceInput) sourceInput.value = url;
    sourceDesc.textContent = url ? '当前地址：' + url : '未配置更新源地址，自动检查将静默跳过，不影响其他功能。';
  }

  async function loadUpdateConfig() {
    if (!api || typeof api.getUpdateConfig !== 'function') {
      renderCheck(true);
      renderUrl('');
      return;
    }
    try {
      const res = await api.getUpdateConfig();
      renderCheck(!(res && res.enabled === false));
      renderUrl(res && res.url);
    } catch (err) {
      renderCheck(true);
      renderUrl('');
    }
  }

  async function saveUpdateConfig(payload, feedback) {
    if (!api || typeof api.setUpdateConfig !== 'function') {
      saveState.textContent = '保存失败：设置未就绪';
      return;
    }
    let res;
    try {
      res = await api.setUpdateConfig(payload);
    } catch (err) {
      saveState.textContent = '保存失败，已恢复原设置';
      await loadUpdateConfig();
      return;
    }
    if (!res || !res.ok) {
      saveState.textContent = '保存失败，已恢复原设置';
      await loadUpdateConfig();
      return;
    }
    renderCheck(res.enabled);
    renderUrl(res.url);
    saveState.textContent = feedback || '已保存，立即生效';
    if (updateTimer) clearTimeout(updateTimer);
    updateTimer = setTimeout(() => {
      saveState.textContent = '';
    }, 2500);
  }

  toggle.addEventListener('click', () => {
    const next = !checkEnabled;
    saveUpdateConfig({ enabled: next }, '已保存，自动更新检查' + (next ? '开启' : '关闭'));
  });

  saveSourceBtn.addEventListener('click', () => saveUpdateConfig({ url: sourceInput.value }, '更新源地址已保存'));

  clearSourceBtn.addEventListener('click', () => {
    sourceInput.value = '';
    saveUpdateConfig({ url: '' }, '已清除更新源地址');
  });

  sourceInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') saveUpdateConfig({ url: sourceInput.value }, '更新源地址已保存');
  });

  closeBtn.addEventListener('click', () => {
    if (winApi && typeof winApi.close === 'function') winApi.close();
  });

  load();
  loadUpdateConfig();
})();
