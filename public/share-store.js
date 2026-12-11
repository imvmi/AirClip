/* Shared by the service worker and receiver page; no clipboard API response is stored here. */
globalThis.ShareStore = (() => {
  const MAX_FILE = 20 * 1024 * 1024, MAX_TOTAL = 50 * 1024 * 1024;
  const MAX_TEXT = 64 * 1024, MAX_DRAFTS = 3, LIFETIME = 60 * 60 * 1000;
  const validID = id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);
  function failure(code) { return Object.assign(new Error(code), { code }); }

  function parse(form) {
    const parts = [];
    for (const key of ['title', 'text', 'url']) {
      const value = form.get(key);
      if (typeof value === 'string' && value.trim() && !parts.includes(value.trim())) parts.push(value.trim());
    }
    const text = parts.join('\n\n');
    const textBytes = new TextEncoder().encode(text).length;
    if (textBytes > MAX_TEXT) throw failure('text-large');
    const files = form.getAll('files').filter(value => typeof value !== 'string' && value.name);
    if (files.length > 10) throw failure('too-many-files');
    if (files.some(file => !file.size)) throw failure('empty-file');
    if (files.some(file => file.size > MAX_FILE)) throw failure('file-large');
    const bytes = textBytes + files.reduce((sum, file) => sum + file.size, 0);
    if (bytes > MAX_TOTAL) throw failure('total-large');
    if (!text && !files.length) throw failure('empty');
    return { text, files: files.map(file => ({ name: file.name, type: file.type, size: file.size, blob: file.slice() })), bytes };
  }

  async function database() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open('shijian-share-inbox', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('drafts', { keyPath: 'id' });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(failure('storage'));
    });
  }
  async function transaction(change) {
    const db = await database();
    try {
      return await new Promise((resolve, reject) => {
        const tx = db.transaction('drafts', 'readwrite');
        const store = tx.objectStore('drafts');
        const request = store.getAll();
        let result, error;
        request.onsuccess = () => {
          try {
            const current = request.result.filter(draft => {
              if (draft.expiresAt > Date.now()) return true;
              store.delete(draft.id); return false;
            });
            result = change(store, current);
          } catch (cause) { error = cause; tx.abort(); }
        };
        tx.oncomplete = () => resolve(result);
        tx.onerror = tx.onabort = () => reject(error || failure('storage'));
      });
    } finally { db.close(); }
  }
  async function create(form) {
    const data = parse(form);
    const draft = { ...data, id: crypto.randomUUID(), expiresAt: Date.now() + LIFETIME, sent: 0 };
    return transaction((store, drafts) => {
      if (drafts.length >= MAX_DRAFTS || drafts.reduce((sum, item) => sum + item.bytes, 0) + draft.bytes > 60 * 1024 * 1024) throw failure('inbox-full');
      store.add(draft); return draft.id;
    });
  }
  async function get(id) {
    return transaction((_store, drafts) => validID(id) ? drafts.find(draft => draft.id === id) : undefined);
  }
  async function save(draft) {
    return transaction((store, drafts) => {
      if (!drafts.some(item => item.id === draft.id)) throw failure('expired');
      draft.bytes = new TextEncoder().encode(draft.text).length + draft.files.reduce((sum, file) => sum + file.size, 0);
      store.put(draft);
    });
  }
  async function remove(id) { return transaction(store => { if (validID(id)) store.delete(id); }); }
  async function list() { return transaction((_store, drafts) => drafts.map(({ id, text, files, expiresAt, sent }) => ({ id, hasText: !!text, fileCount: files.length, expiresAt, sent }))); }
  return { create, get, save, remove, list, parse, MAX_TOTAL, failure };
})();
