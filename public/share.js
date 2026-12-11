(() => {
  const $ = selector => document.querySelector(selector);
  const params = new URLSearchParams(location.search), id = params.get('id');
  const errors = {
    'text-large': '分享的文字超过 64 KB，请另存为文件后分享。',
    'file-large': '单个文件不能超过 20 MB，请重新选择。',
    'total-large': '一次分享总大小不能超过 50 MB，请分批分享。',
    'too-many-files': '一次最多分享 10 个文件，请分批分享。',
    'empty-file': '分享中包含空文件，请重新选择。',
    empty: '没有收到可发送的内容，请从原应用重新分享。',
    'inbox-full': '暂存空间已满，请先发送或取消其他待处理分享，再试一次。',
    storage: '无法暂存分享内容，请检查浏览器存储空间后重新分享。',
    expired: '这条分享已发送、取消或超过 1 小时，请从原应用重新分享。',
    unavailable: '分享组件尚未就绪。请打开拾间，关闭所有拾间窗口后重新打开，再从原应用分享。',
    invalid: '分享格式无法识别，请从原应用重新分享。',
    receive: '未能接收分享，请从原应用重试。'
  };
  let draft, busy = false, needsLogin = false;
  function message(error) {
    if (error.name === 'TypeError' || error.name === 'TimeoutError') return '连接中断或超时，剩余内容已暂存。请先查看剪贴板中的发送结果，再重试。';
    return errors[error.code] || error.message || '连接失败，请检查网络后重试。';
  }
  function render() {
    $('#share-text').textContent = draft.text;
    $('#share-text').hidden = !draft.text;
    $('#share-files').replaceChildren(...draft.files.map(file => {
      const item = document.createElement('li');
      const name = document.createElement('span'); name.textContent = file.name;
      const size = document.createElement('small');
      size.textContent = file.size < 1024 ? `${file.size} B` : file.size < 1024 * 1024 ? `${(file.size / 1024).toFixed(1)} KB` : `${(file.size / 1024 / 1024).toFixed(1)} MB`;
      item.append(name, size); return item;
    }));
    $('#share-content').hidden = false;
    $('#share-form').hidden = false;
    $('#share-status').textContent = draft.sent ? `已发送 ${draft.sent} 条，剩余内容可继续发送。` : '确认内容后，一次发送到你的剪贴板。';
  }
  function loginRequired() {
    needsLogin = true;
    $('#share-login').hidden = false;
    $('#share-password').required = true;
    $('#share-status').textContent = '请先解锁空间，分享内容已暂存。';
  }
  async function api(path, { method = 'GET', data, body, headers = {} } = {}) {
    try {
      return await ClipboardClient.json(path, { method, body: data ? JSON.stringify(data) : body,
        headers: { ...(data ? { 'Content-Type': 'application/json' } : {}), ...headers }, timeout: body ? 300000 : 30000 });
    } catch (error) {
      if (error.status === 401) loginRequired();
      throw error;
    }
  }

  function setBusy(value) {
    busy = value;
    for (const control of $('#share-form').elements) control.disabled = value;
  }
  function done(title, status) {
    $('#share-title').textContent = title;
    $('#share-status').textContent = status;
    $('#share-form').hidden = true; $('#share-content').hidden = true; $('#share-note').hidden = true;
    $('#share-text').textContent = ''; $('#share-files').replaceChildren(); $('#share-password').value = '';
    $('#share-home').hidden = false;
    history.replaceState(null, '', '/share');
    draft = null;
  }
  async function locked(action) {
    if (!navigator.locks) throw new Error('请使用新版 Chrome 打开已安装的拾间后重试。');
    return navigator.locks.request(`shijian-share-${id}`, { ifAvailable: true }, lock => {
      if (!lock) throw new Error('这条分享正在另一个窗口处理，请稍后再试。');
      return action();
    });
  }
  $('#share-form').addEventListener('submit', async event => {
    event.preventDefault(); if (busy || !draft) return;
    setBusy(true); $('#share-error').textContent = '';
    try {
      await locked(async () => {
        draft = await ShareStore.get(id);
        if (!draft) throw ShareStore.failure('expired');
        if (needsLogin) {
          await api('/api/login', { method: 'POST', data: { password: $('#share-password').value } });
          $('#share-password').value = ''; $('#share-login').hidden = true; $('#share-password').required = false; needsLogin = false;
        }
        await api('/api/state');
        let device = '系统分享';
        try { device = localStorage.getItem('clipboard-device') || device; } catch { /* Device label is optional. */ }
        const options = { ttl: Number($('#share-ttl').value), device };
        if (draft.text) {
          $('#share-status').textContent = '正在发送文字…';
          if (!draft.textAttempt) {
            draft.textAttempt = { text: draft.text, ...options, request_id: crypto.randomUUID() };
            await ShareStore.save(draft);
          }
          try { await api('/api/items', { method: 'POST', data: draft.textAttempt }); }
          catch (error) {
            if (error.status === 410) { delete draft.textAttempt; await ShareStore.save(draft); }
            throw error;
          }
          delete draft.textAttempt;
          draft.text = ''; draft.sent++;
          await ShareStore.save(draft); render();
        }
        while (draft.files.length) {
          const file = draft.files[0];
          $('#share-status').textContent = `正在发送 ${file.name}…`;
          if (!file.attempt) {
            file.attempt = { name: file.name, size: file.size, mime: file.type, ...options,
              request_id: crypto.randomUUID(), thumbnail: await ClipboardClient.thumbnail(new Blob([file.blob], { type: file.type })) };
            await ShareStore.save(draft);
          }
          let reservation;
          try { reservation = await api('/api/uploads', { method: 'POST', data: file.attempt }); }
          catch (error) {
            if (error.status === 410) { delete file.attempt; await ShareStore.save(draft); }
            throw error;
          }
          if (reservation.status === 'uploading') throw new Error('文件仍在保存，请稍后重试；不会重复上传。');
          if (reservation.status !== 'ready') {
            try {
              await api(reservation.upload_url, { method: 'PUT', body: file.blob, headers: { 'Content-Type': 'application/octet-stream' } });
            } catch (error) {
              const result = await api(`/api/items/${reservation.id}`).catch(() => null);
              if (result?.status !== 'ready') throw error;
            }
          }
          draft.files.shift(); draft.sent++;
          await ShareStore.save(draft); render();
        }
        const count = draft.sent;
        await ShareStore.remove(id);
        done('已放进你的空间。', `已发送 ${count} 条内容，在其他设备打开拾间即可查看。`);
      });
    } catch (error) {
      if (draft) render();
      if (needsLogin) loginRequired();
      $('#share-error').textContent = message(error);
    } finally { setBusy(false); }
  });
  $('#share-cancel').addEventListener('click', async () => {
    if (busy) return;
    setBusy(true); $('#share-error').textContent = '';
    try {
      await locked(async () => { await ShareStore.remove(id); done('已取消分享。', '剩余待发送内容已从这台设备移除。'); });
    } catch (error) { $('#share-error').textContent = message(error); }
    finally { setBusy(false); }
  });
  window.addEventListener('beforeunload', event => { if (busy) { event.preventDefault(); event.returnValue = ''; } });
  (async () => {
    try {
      if (params.has('error')) throw ShareStore.failure(params.get('error'));
      if (!id) {
        const drafts = await ShareStore.list();
        $('#share-title').textContent = '待发送的分享。';
        $('#share-status').textContent = drafts.length ? '选择一条分享，继续发送或取消。' : '暂无待发送内容。在其他应用中选择“分享” → “拾间”即可开始。';
        for (const item of drafts) {
          const link = document.createElement('a'); link.className = 'share-inbox-link';
          link.href = `/share?id=${item.id}`;
          link.textContent = `${item.hasText ? '文字' : ''}${item.hasText && item.fileCount ? ' + ' : ''}${item.fileCount ? `${item.fileCount} 个文件` : ''}${!item.hasText && !item.fileCount ? '已发送，待清理' : ''} · ${Math.max(1, Math.ceil((item.expiresAt - Date.now()) / 60000))} 分钟内有效 →`;
          $('#share-inbox').append(link);
        }
        $('#share-home').hidden = false;
        return;
      }
      draft = await ShareStore.get(id);
      if (!draft) throw ShareStore.failure('expired');
      render();
      try { await api('/api/state'); }
      catch (error) { if (!needsLogin) $('#share-error').textContent = '暂时无法连接。内容已暂存，请联网后点击发送。'; }
    } catch (error) {
      $('#share-status').textContent = '暂时无法处理这条分享。'; $('#share-error').textContent = message(error);
      $('#share-home').hidden = false; $('#share-note').hidden = true;
    }
  })();
})();
