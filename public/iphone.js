(() => {
  const $ = selector => document.querySelector(selector);
  let latestID = null;
  function clearToken() { $('#token-value').value = ''; $('#token-value').type = 'password'; $('#token-reveal').textContent = '显示'; $('#new-token').hidden = true; latestID = null; }
  async function api(path, options = {}) {
    const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...options,
      headers: { ...(options.body ? { 'Content-Type': 'application/json' } : {}) } });
    const data = await response.json();
    if (!response.ok) {
      if (response.status === 401) { clearToken(); $('#token-list').replaceChildren(); $('#token-management').hidden = true; $('#iphone-login').hidden = false; }
      throw new Error(data.error || '操作失败，请重试。');
    }
    return data;
  }
  const post = (path, data) => api(path, { method: 'POST', body: JSON.stringify(data) });
  function fail(error) { $('#iphone-error').textContent = error instanceof TypeError ? '连接失败，请检查网络。' : error.message; $('#iphone-status').textContent = ''; }
  async function load() {
    const { tokens } = await api('/api/shortcuts/tokens');
    $('#iphone-login').hidden = true; $('#token-management').hidden = false;
    $('#token-list').replaceChildren(...tokens.map(token => {
      const row = document.createElement('div'); row.className = 'token-row';
      const info = document.createElement('div'), name = document.createElement('strong'), detail = document.createElement('small');
      name.textContent = `${token.name} · …${token.suffix}`;
      const date = seconds => new Date(seconds * 1000).toLocaleDateString('zh-CN');
      detail.textContent = `到期 ${date(token.expires_at)} · ${token.last_used_at ? `上次使用 ${date(token.last_used_at)}` : '尚未使用'}`;
      info.append(name, detail);
      const revoke = document.createElement('button'); revoke.className = 'text-button'; revoke.type = 'button'; revoke.textContent = '撤销'; revoke.setAttribute('aria-label', `撤销 ${token.name} 的上传令牌`);
      revoke.addEventListener('click', async () => {
        revoke.disabled = true; $('#iphone-error').textContent = '';
        try { await api(`/api/shortcuts/tokens/${token.id}`, { method: 'DELETE' }); if (latestID === token.id) clearToken(); await load(); $('#iphone-status').textContent = '已撤销，此令牌不能再上传。'; }
        catch (error) { fail(error); revoke.disabled = false; }
      });
      row.append(info, revoke); return row;
    }));
    $('#iphone-status').textContent = tokens.length ? `已配置 ${tokens.length} 个上传令牌。` : '尚未配置上传令牌。';
  }
  $('#iphone-login').addEventListener('submit', async event => {
    event.preventDefault(); const button = event.submitter; button.disabled = true; $('#iphone-error').textContent = '';
    try { await post('/api/login', { password: $('#iphone-password').value }); await load(); }
    catch (error) { fail(error); }
    finally { $('#iphone-password').value = ''; button.disabled = false; }
  });
  $('#token-create').addEventListener('submit', async event => {
    event.preventDefault(); const button = event.submitter; button.disabled = true; $('#iphone-error').textContent = ''; clearToken();
    try {
      const created = await post('/api/shortcuts/tokens', { name: $('#token-name').value });
      latestID = created.id; $('#token-value').value = created.token; $('#new-token').hidden = false;
      await load(); $('#iphone-status').textContent = '令牌已生成，请现在复制到快捷指令。';
    } catch (error) { fail(error); }
    finally { button.disabled = false; }
  });
  $('#token-reveal').addEventListener('click', () => {
    const show = $('#token-value').type === 'password'; $('#token-value').type = show ? 'text' : 'password'; $('#token-reveal').textContent = show ? '隐藏' : '显示';
  });
  async function copy(selector, message) {
    try { await navigator.clipboard.writeText($(selector).value); $('#iphone-status').textContent = message; }
    catch { $(selector).focus(); $(selector).select(); $('#iphone-status').textContent = '已选中，请长按或使用系统复制操作。'; }
  }
  $('#copy-token').addEventListener('click', () => copy('#token-value', '令牌已复制。'));
  $('#shortcut-endpoint').value = `${location.origin}/api/shortcuts/receive`;
  $('#endpoint-host').textContent = location.host;
  $('#copy-endpoint').addEventListener('click', () => copy('#shortcut-endpoint', '上传地址已复制。'));
  window.addEventListener('pagehide', clearToken);
  load().catch(error => { if ($('#iphone-login').hidden) fail(error); else $('#iphone-status').textContent = '请先解锁空间，再生成上传令牌。'; });
})();
