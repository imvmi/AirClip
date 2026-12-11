(() => {
  const dialog = document.querySelector('#install-dialog');
  const hint = document.querySelector('#install-hint');
  const install = document.querySelector('#install-now');
  const status = document.querySelector('#install-status');
  const displayMode = window.matchMedia('(display-mode: standalone)');
  let pendingPrompt = null;
  let installed = false;

  // Keep the main toolbar compact: the signed-in entry lives with device settings.
  const entry = document.createElement('button');
  entry.type = 'button';
  entry.className = 'text-button install-entry';
  entry.dataset.install = '';
  entry.textContent = '添加到桌面 ↗';
  entry.hidden = true;
  document.querySelector('.settings-content').append(entry);
  const entries = document.querySelectorAll('[data-install]');

  function syncInstallUI() {
    const standalone = installed || displayMode.matches || navigator.standalone === true;
    entries.forEach(button => { button.hidden = standalone; });
    install.hidden = standalone || !pendingPrompt;
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if (pendingPrompt) hint.textContent = '安装后，可以从桌面或应用列表直接打开拾间。';
    else if (ios) hint.textContent = '在 Safari 中打开此页面，点“分享” → “添加到主屏幕”；如有“作为网页 App 打开”选项，请保持开启，再点“添加”。';
    else if (/Android/.test(navigator.userAgent)) hint.textContent = '在 Chrome 或 Edge 的菜单中选择“安装应用”或“添加到主屏幕”。如果当前是应用内浏览器，请先在系统浏览器中打开。';
    else hint.textContent = '在 Chrome 或 Edge 中，点击地址栏的安装图标，或在浏览器菜单中选择安装此网站。Mac 上的 Safari 可选择“文件” → “添加到程序坞”。若没有这些选项，请使用新版 Chrome 或 Edge。';
  }
  entries.forEach(button => button.addEventListener('click', () => {
    syncInstallUI();
    dialog.showModal();
  }));
  document.querySelector('#close-install').addEventListener('click', () => dialog.close());
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    pendingPrompt = event;
    syncInstallUI();
  });
  install.addEventListener('click', async () => {
    if (!pendingPrompt) return;
    const prompt = pendingPrompt;
    pendingPrompt = null;
    install.disabled = true;
    status.textContent = '';
    try {
      await prompt.prompt();
      const choice = await prompt.userChoice;
      if (choice.outcome === 'accepted') dialog.close();
    } catch {
      status.textContent = '请通过浏览器菜单添加到桌面。';
    } finally {
      install.disabled = false;
      syncInstallUI();
    }
  });
  window.addEventListener('appinstalled', () => {
    installed = true;
    pendingPrompt = null;
    dialog.close();
    syncInstallUI();
  });
  displayMode.addEventListener('change', syncInstallUI);
  syncInstallUI();

  if ('serviceWorker' in navigator) {
    // Let an updated worker activate after existing windows close; never reload an unsent draft.
    navigator.serviceWorker.register('/sw.js', { scope: '/', updateViaCache: 'none' }).catch(() => {
      status.textContent = '离线提示暂不可用，请联网刷新后重试。';
    });
  }
})();
