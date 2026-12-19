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

  closeBtn.addEventListener('click', () => {
    if (winApi && typeof winApi.close === 'function') winApi.close();
  });

  load();
})();
