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

  /* ------- v1.5.8 纠偏（r92）：只保留「自动更新检查」开关，更新源固定为官方网络源、不可配置 ------- */
  const toggle = document.getElementById('updateCheckToggle');
  const checkDesc = document.getElementById('updateCheckDesc');
  const sourceText = document.getElementById('updateSourceText');

  const CHECK_ON = '开启后，程序启动时会自动从官方服务器检查新版本，发现新版本才弹窗提醒。';
  const CHECK_OFF = '已关闭：启动时不再检查更新。需要时仍可在托盘菜单「检查更新」手动进行。';

  let checkEnabled = true;
  let updateTimer = null;

  function renderCheck(value) {
    checkEnabled = value !== false;
    toggle.classList.toggle('on', checkEnabled);
    toggle.setAttribute('aria-checked', checkEnabled ? 'true' : 'false');
    checkDesc.textContent = checkEnabled ? CHECK_ON : CHECK_OFF;
  }

  /** v1.5.8 纠偏（r92）：只读展示当前生效的更新来源，前端不提供任何编辑入口 */
  function renderSource(info) {
    if (!sourceText) return;
    const isDebug = !!info && info.sourceFrom === 'debug';
    const kind = info && info.sourceKind === 'local'
      ? '本地调试目录'
      : '官方服务器（GitHub Releases）';
    const addr = info && info.effective ? info.effective : '';
    sourceText.textContent = '更新来源：' + kind + (addr ? ' → ' + addr : '')
      + (isDebug ? '（开发者调试通道）' : '（固定，不可修改）');
  }

  async function loadUpdateConfig() {
    if (!api || typeof api.getUpdateConfig !== 'function') {
      renderCheck(true);
      renderSource(null);
      return;
    }
    try {
      const res = await api.getUpdateConfig();
      renderCheck(!(res && res.enabled === false));
      renderSource(res);
    } catch (err) {
      renderCheck(true);
      renderSource(null);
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
    renderSource(res);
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

  // v1.5.8 纠偏（r92）：原「保存更新源 / 恢复默认 / 浏览文件夹 / 回车保存」四个入口已整体移除，
  // 用户侧只剩一个开关，更新来源由主进程回传后只读展示（见 renderSource）。

  closeBtn.addEventListener('click', () => {
    if (winApi && typeof winApi.close === 'function') winApi.close();
  });

  load();
  loadUpdateConfig();
})();
