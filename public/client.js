/* Shared browser helpers. Private content is never cached by this module. */
globalThis.ClipboardClient = (() => {
  async function json(path, options = {}) {
    const { timeout = 30000, ...init } = options;
    let response;
    try {
      response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...init,
        signal: AbortSignal.timeout(timeout) });
      const data = await response.json();
      if (!response.ok) throw Object.assign(new Error(data.error || '请求失败，请重试。'), { status: response.status });
      return data;
    } catch (error) {
      if (error.name === 'TimeoutError' || error.name === 'AbortError')
        throw new Error('请求超时，内容仍保留。请检查网络后重试。');
      if (error instanceof TypeError) throw new Error('连接中断，内容仍保留。请联网后重试。');
      if (error instanceof SyntaxError) throw Object.assign(new Error('服务响应异常，请稍后重试。'), { status: response?.status });
      throw error;
    }
  }
  async function thumbnail(file) {
    if (!/^image\/(png|jpeg|gif|webp|avif)$/.test(file.type) || !globalThis.createImageBitmap) return null;
    let bitmap;
    try {
      bitmap = await createImageBitmap(file);
      const ratio = Math.min(1, 640 / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bitmap.width * ratio));
      canvas.height = Math.max(1, Math.round(bitmap.height * ratio));
      const context = canvas.getContext('2d');
      context.fillStyle = '#ffffff'; context.fillRect(0, 0, canvas.width, canvas.height);
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      for (const quality of [0.75, 0.5, 0.3]) {
        const value = canvas.toDataURL('image/jpeg', quality).split(',')[1];
        const size = value.length * 3 / 4;
        if (size <= 96 * 1024 && size < file.size) return value;
      }
    } catch { /* Unsupported or damaged images still upload as original files. */ }
    finally { bitmap?.close(); }
    return null;
  }
  const nextDelay = (current, changed = false) => changed ? 5000 : Math.min(60000, Math.max(5000, current * 2));
  return { json, thumbnail, nextDelay };
})();
