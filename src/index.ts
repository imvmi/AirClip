import { ensureSchema } from './schema';
interface Env {
  DB: D1Database;
  FILES: R2Bucket;
  ASSETS: Fetcher;
  PASSWORD: string;
}
interface Item {
  id: string; kind: string; text: string | null; name: string | null;
  mime: string | null; size: number; object_key: string | null;
  thumbnail_data: string | null; thumbnail_size: number;
  status: string; created_at: number; expires_at: number; updated_at: number; device: string; shared: number;
}
const FILE_LIMIT = 20 * 1024 * 1024;
const SPACE_LIMIT = 1024 * 1024 * 1024;
const TEXT_LIMIT = 64 * 1024;
const SESSION_TTL = 30 * 86400;
const CLEANUP_INTERVAL = 5 * 60;
// Best-effort per-isolate cache only. D1 remains the cross-instance authority.
let cleanupCheckAfter = 0;
const COOKIE = 'clipboard_session';
const encoder = new TextEncoder();
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif']);
const now = () => Math.floor(Date.now() / 1000);
class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
const json = (data: unknown, status = 200, headers: HeadersInit = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers } });
const hex = (buffer: ArrayBuffer) => [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, '0')).join('');
const hash = async (value: string) => hex(await crypto.subtle.digest('SHA-256', encoder.encode(value)));
function equal(a: string, b: string) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}
function configured(env: Env) {
  if (typeof env.PASSWORD !== 'string' || !env.PASSWORD || env.PASSWORD.length > 1024)
    throw new HttpError(503, '空间尚未配置登录密码，请先完成部署配置。');
}
async function sessionProof(token: string, password: string) {
  // Sign the random session token, never store the password or a password digest
  // in D1. Changing the PASSWORD secret also invalidates existing sessions.
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, encoder.encode(token)));
}
// Share links are stateless: /s/<item id><HMAC(item id, PASSWORD)>, both base64url.
// Changing the PASSWORD secret invalidates every link; unsharing an item revokes its link.
const base64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function shareSignature(id: string, password: string) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return base64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(`share:${id}`))).slice(0, 12));
}
async function shareToken(id: string, password: string) {
  const bytes = Uint8Array.from(id.replace(/-/g, '').match(/../g)!, byte => parseInt(byte, 16));
  return base64url(bytes) + await shareSignature(id, password);
}
async function sharedItem(env: Env, token: string): Promise<Item> {
  const gone = new HttpError(404, '链接已失效');
  let id: string;
  try {
    const hexId = [...atob(token.slice(0, 22).replace(/-/g, '+').replace(/_/g, '/'))].map(c => c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
    id = hexId.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  } catch { throw gone; }
  if (!/^[a-f0-9-]{36}$/.test(id) || !equal(token.slice(22), await shareSignature(id, env.PASSWORD))) throw gone;
  const item = await env.DB.prepare("SELECT * FROM items WHERE id = ? AND shared = 1 AND status = 'ready' AND expires_at > ?")
    .bind(id, now()).first<Item>();
  if (!item) throw gone;
  return item;
}
function cookie(request: Request, value: string, maxAge: number) {
  const secure = new URL(request.url).protocol === 'https:' ? '; Secure' : '';
  return `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure}`;
}
function sessionToken(request: Request) {
  return request.headers.get('Cookie')?.split(';').map(s => s.trim()).find(s => s.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) || '';
}
async function authenticate(request: Request, env: Env) {
  configured(env);
  const token = sessionToken(request);
  if (!/^[a-f0-9]{64}$/.test(token)) throw new HttpError(401, '请先解锁你的空间。');
  const session = await env.DB.prepare('SELECT auth_version FROM sessions WHERE token_hash = ? AND expires_at > ?')
    .bind(await hash(token), now()).first<{ auth_version: string }>();
  if (!session || !equal(session.auth_version, await sessionProof(token, env.PASSWORD)))
    throw new HttpError(401, '登录已过期，请重新解锁。');
}
function sameOrigin(request: Request) {
  if (['GET', 'HEAD'].includes(request.method)) return;
  if (request.headers.get('Origin') !== new URL(request.url).origin)
    throw new HttpError(403, '请求来源无效，请在本站重试。');
}
async function readJSON(request: Request, max = 400000): Promise<Record<string, unknown>> {
  if (!request.headers.get('Content-Type')?.startsWith('application/json')) throw new HttpError(415, '需要 JSON 请求。');
  if (!request.body) throw new HttpError(400, '请求内容为空。');
  const reader = request.body.getReader();
  let size = 0;
  const chunks: Uint8Array[] = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { await reader.cancel(); throw new HttpError(413, '内容太长，请缩短后重试。'); }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (!parsed || Array.isArray(parsed) || typeof parsed !== 'object') throw new Error();
    return parsed;
  } catch { throw new HttpError(400, '请求内容格式不正确。'); }
}
function ttl(value: unknown) {
  if (![3600, 86400, 604800].includes(Number(value))) throw new HttpError(400, '请选择有效的保留时间。');
  return Number(value);
}
function label(value: unknown, max: number) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) : '';
}
function publicItem(row: Item) {
  const { object_key, status, updated_at, thumbnail_data, ...item } = row;
  return item;
}
async function removeItem(env: Env, item: Pick<Item, 'id' | 'object_key'>) {
  // Keep the tombstone and quota reservation until R2 confirms deletion.
  if (item.object_key) await env.FILES.delete([item.object_key, `${item.object_key}/thumbnail`]);
  await env.DB.prepare("DELETE FROM items WHERE id = ? AND status = 'deleting'").bind(item.id).run();
}
async function cleanup(env: Env) {
  const timestamp = now();
  // Atomically claim a shared cooldown before doing any cleanup. D1 coordinates
  // concurrent page/image requests across Worker instances and devices. Keep
  // the cooldown even on failure so broken storage cannot cause a retry storm.
  const claimed = await env.DB.prepare(`UPDATE space SET cleanup_after = ?
    WHERE id = 1 AND cleanup_after <= ? RETURNING id`)
    .bind(timestamp + CLEANUP_INTERVAL, timestamp).first();
  if (!claimed) return;
  await env.DB.batch([
    env.DB.prepare("UPDATE items SET status = 'deleting' WHERE (status IN ('ready','pending') AND expires_at <= ?) OR (status IN ('pending','uploading') AND updated_at <= ?)").bind(timestamp, timestamp - 3600),
    env.DB.prepare("DELETE FROM items WHERE status = 'deleting' AND object_key IS NULL"),
    env.DB.prepare('DELETE FROM request_receipts WHERE expires_at <= ?').bind(timestamp),
    env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(timestamp),
    env.DB.prepare('DELETE FROM shortcut_tokens WHERE expires_at <= ?').bind(timestamp),
    env.DB.prepare('DELETE FROM login_attempts WHERE expires_at <= ?').bind(timestamp)
  ]);
  const rows = await env.DB.prepare("SELECT id, object_key FROM items WHERE status = 'deleting' AND object_key IS NOT NULL ORDER BY updated_at, id LIMIT 20").all<Pick<Item, 'id' | 'object_key'>>();
  // A bounded batch stays within the Workers Free subrequest budget.
  for (const row of rows.results) {
    try { await removeItem(env, row); } catch { console.error('Expired item cleanup failed; will retry.'); }
  }
}
function cleanupInBackground(env: Env, ctx: ExecutionContext) {
  const timestamp = now();
  if (timestamp < cleanupCheckAfter) return;
  // Reserve synchronously before any I/O so concurrent image requests skip D1.
  // Keep the local cooldown on a lost D1 claim or failure, too. Store no request
  // objects or promises across requests; isolate eviction merely resets this hint.
  cleanupCheckAfter = timestamp + CLEANUP_INTERVAL;
  // Cleanup is best-effort within the request's background lifetime. Tombstones
  // survive failures or interruptions so a visit after the cooldown can retry.
  ctx.waitUntil(cleanup(env).catch(() => {
    console.error('Visit cleanup failed; will retry on a visit after the cooldown.');
  }));
}
async function login(request: Request, env: Env) {
  configured(env);
  const data = await readJSON(request, 4096);
  const password = data.password;
  if (typeof password !== 'string' || password.length > 1024) throw new HttpError(400, '请输入有效密码。');
  const timestamp = now();
  const window = Math.floor(timestamp / 900);
  const key = await hash(`${request.headers.get('CF-Connecting-IP') || 'local'}:${window}`);
  const attempts = await env.DB.prepare(`INSERT INTO login_attempts (key, attempts, expires_at) VALUES (?, 1, ?)
    ON CONFLICT(key) DO UPDATE SET attempts = attempts + 1 RETURNING attempts`).bind(key, (window + 1) * 900).first<{ attempts: number }>();
  if ((attempts?.attempts || 0) > 10) return json({ error: '尝试次数过多，请稍后再试。' }, 429, { 'Retry-After': String((window + 1) * 900 - timestamp) });
  if (!equal(password, env.PASSWORD)) throw new HttpError(401, '密码不正确，请重试。');
  const token = hex(crypto.getRandomValues(new Uint8Array(32)).buffer);
  await env.DB.prepare('INSERT INTO sessions (token_hash, auth_version, expires_at) VALUES (?, ?, ?)')
    .bind(await hash(token), await sessionProof(token, env.PASSWORD), timestamp + SESSION_TTL).run();
  return json({ ok: true }, 200, { 'Set-Cookie': cookie(request, token, SESSION_TTL) });
}
// Receipt and item creation commit together. A retry can never recreate a deleted item.
async function createOnce(env: Env, data: Record<string, unknown>, payload: unknown,
  id: string, insert: (condition: string) => D1PreparedStatement): Promise<Item> {
  if (data.request_id === undefined) {
    await insert('1').run();
  } else {
    if (typeof data.request_id !== 'string' || !/^[a-f0-9-]{36}$/.test(data.request_id))
      throw new HttpError(400, '发送标识无效，请重新准备内容。');
    const digest = await hash(JSON.stringify(payload));
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO request_receipts (request_id, payload_hash, item_id, expires_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(request_id) DO NOTHING`)
        .bind(data.request_id, digest, id, now() + 8 * 86400),
      insert(`EXISTS (SELECT 1 FROM request_receipts WHERE request_id = '${data.request_id}' AND item_id = '${id}')`)
    ]);
    const receipt = await env.DB.prepare('SELECT payload_hash, item_id, expires_at FROM request_receipts WHERE request_id = ?')
      .bind(data.request_id).first<{ payload_hash: string; item_id: string; expires_at: number }>();
    if (!receipt || receipt.payload_hash !== digest) throw new HttpError(409, '同一发送标识不能用于不同内容。');
    if (receipt.expires_at <= now()) throw new HttpError(410, '原发送已过期，请重新准备内容。');
    id = receipt.item_id;
  }
  const item = await env.DB.prepare('SELECT * FROM items WHERE id = ?').bind(id).first<Item>();
  if (!item || item.status === 'deleting' || item.expires_at <= now())
    throw new HttpError(410, '原发送已删除或过期，请重新准备内容。');
  return item;
}
async function createText(env: Env, data: Record<string, unknown>): Promise<Response> {
  const seconds = ttl(data.ttl);
  if (typeof data.text !== 'string' || !data.text.trim()) throw new HttpError(400, '先写点什么再发送吧。');
  const size = encoder.encode(data.text).length;
  if (size > TEXT_LIMIT) throw new HttpError(413, '文字最多支持 64 KB，可另存为文件上传。');
  const id = crypto.randomUUID(), timestamp = now(), device = label(data.device, 40);
  const item = await createOnce(env, data, ['text', data.text, seconds, device], id, condition =>
    env.DB.prepare(`INSERT INTO items (id, kind, text, size, status, created_at, expires_at, updated_at, device)
      SELECT ?, 'text', ?, ?, 'ready', ?, ?, ?, ? WHERE ${condition}`)
      .bind(id, data.text, size, timestamp, timestamp + seconds, timestamp, device));
  return json({ id: item.id }, 201);
}
function thumbnail(value: unknown, mime: string): { data: string | null; size: number } {
  if (value == null) return { data: null, size: 0 };
  if (!imageTypes.has(mime) || typeof value !== 'string' || value.length > 131072 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value) || value.length % 4 !== 0)
    throw new HttpError(400, '缩略图格式无效。');
  let bytes: string;
  try { bytes = atob(value); } catch { throw new HttpError(400, '缩略图格式无效。'); }
  if (bytes.length > 96 * 1024 || !bytes.startsWith('\xff\xd8\xff')) throw new HttpError(400, '缩略图必须为不超过 96 KB 的 JPEG。');
  return { data: value, size: bytes.length };
}
async function reserveFile(env: Env, data: Record<string, unknown>): Promise<Response> {
  const seconds = ttl(data.ttl);
  if (typeof data.size !== 'number' || !Number.isSafeInteger(data.size) || data.size <= 0 || data.size > FILE_LIMIT)
    throw new HttpError(413, '请选择不超过 20 MB 的非空文件。');
  const name = label(data.name, 200);
  if (!name) throw new HttpError(400, '文件名不能为空。');
  const mime = typeof data.mime === 'string' && /^[\w.+-]+\/[\w.+-]+$/.test(data.mime) ? data.mime.toLowerCase() : 'application/octet-stream';
  const thumb = thumbnail(data.thumbnail, mime), device = label(data.device, 40);
  const id = crypto.randomUUID(), timestamp = now();
  let item: Item;
  try {
    item = await createOnce(env, data, ['file', name, data.size, mime, seconds, device, thumb.data], id, condition =>
      env.DB.prepare(`INSERT INTO items (id, kind, name, mime, size, object_key, status, created_at, expires_at, updated_at, device, thumbnail_data, thumbnail_size)
        SELECT ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ? WHERE ${condition}`)
        .bind(id, imageTypes.has(mime) ? 'image' : 'file', name, mime, data.size, `clips/${id}`,
          timestamp, timestamp + seconds, timestamp, device, thumb.data, thumb.size));
  } catch (error) {
    if (String(error).includes('QUOTA_EXCEEDED')) throw new HttpError(409, '空间容量不足，请删除一些文件后重试。');
    throw error;
  }
  return json({ id: item.id, status: item.status, upload_url: `/api/items/${item.id}/content` }, 201);
}
async function storeFile(request: Request, env: Env, item: Item): Promise<Response> {
  const id = item.id;
  if (item.status !== 'pending') throw new HttpError(409, '该上传已完成或正在进行。');
  if (request.headers.get('Content-Length') !== String(item.size) || !request.body)
    throw new HttpError(400, '上传长度与文件大小不一致，请重新上传。');
  const claim = await env.DB.prepare("UPDATE items SET status = 'uploading', updated_at = ? WHERE id = ? AND status = 'pending' RETURNING id").bind(now(), id).first();
  if (!claim) throw new HttpError(409, '该上传已被处理。');
  try {
    const stream = new FixedLengthStream(item.size);
    const pumping = request.body.pipeTo(stream.writable);
    const writing = env.FILES.put(item.object_key!, stream.readable, { httpMetadata: { contentType: item.mime! } });
    const results = await Promise.allSettled([pumping, writing]);
    if (results.some(result => result.status === 'rejected')) throw new Error('Upload stream failed');
    if (item.thumbnail_data) {
      const bytes = Uint8Array.from(atob(item.thumbnail_data), c => c.charCodeAt(0));
      await env.FILES.put(`${item.object_key}/thumbnail`, bytes, { httpMetadata: { contentType: 'image/jpeg' } });
    }
    const finished = await env.DB.prepare("UPDATE items SET status = 'ready', thumbnail_data = NULL, updated_at = ? WHERE id = ? AND status = 'uploading' AND expires_at > ? RETURNING id")
      .bind(now(), id, now()).first();
    if (!finished) throw new Error('Upload expired');
    return json({ id }, 201);
  } catch {
    await env.DB.prepare("UPDATE items SET status = 'deleting' WHERE id = ?").bind(id).run();
    try { await removeItem(env, item); } catch { /* A later visit will retry. */ }
    throw new HttpError(400, '上传未完成，请检查网络后重新发送。');
  }
}
async function shortcutReceive(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') throw new HttpError(405, '此接口仅用于快捷指令上传。');
  const origin = request.headers.get('Origin');
  if (origin !== null && origin !== new URL(request.url).origin) throw new HttpError(403, '不允许跨站上传。');
  configured(env);
  const token = /^Bearer (sc_[a-f0-9]{64})$/.exec(request.headers.get('Authorization') || '')?.[1];
  if (!token) throw new HttpError(401, '请在快捷指令中配置有效的上传令牌。');
  const credential = await env.DB.prepare('SELECT id, name, auth_version FROM shortcut_tokens WHERE token_hash = ? AND expires_at > ?')
    .bind(await hash(token), now()).first<{ id: string; name: string; auth_version: string }>();
  if (!credential || !equal(credential.auth_version, await sessionProof(token, env.PASSWORD)))
    throw new HttpError(401, '上传令牌已失效，请在拾间重新生成。');

  const originalContentType = request.headers.get('Content-Type') || '';
  const contentType = originalContentType.toLowerCase();
  let data: Record<string, unknown>, file: File | undefined;
  if (contentType.startsWith('application/json')) {
    data = await readJSON(request);
  } else if (contentType.startsWith('multipart/form-data') || contentType.startsWith('application/x-www-form-urlencoded')) {
    const max = contentType.startsWith('multipart/') ? FILE_LIMIT + 128 * 1024 : 400000;
    if (Number(request.headers.get('Content-Length')) > max) throw new HttpError(413, '上传过大，单个文件最多 20 MB。');
    if (!request.body) throw new HttpError(400, '请选择文字、图片或文件后分享。');
    let size = 0;
    const stream = new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        size += chunk.byteLength;
        if (size > max) throw new HttpError(413, '上传过大，单个文件最多 20 MB。');
        controller.enqueue(chunk);
      }
    });
    const results = await Promise.allSettled([
      request.body.pipeTo(stream.writable),
      new Response(stream.readable, { headers: { 'Content-Type': originalContentType } }).formData()
    ]);
    for (const result of results) if (result.status === 'rejected' && result.reason instanceof HttpError) throw result.reason;
    const parsed = results[1];
    if (results[0].status === 'rejected' || parsed.status === 'rejected') throw new HttpError(400, '表单格式不正确，请使用“表单”请求体并保留自动生成的 Content-Type。');
    const form = parsed.value as FormData;
    const values = [...form.values()].filter(value => typeof value !== 'string');
    if (values.length > 1 || form.getAll('file').length > 1 || form.getAll('text').length > 1)
      throw new HttpError(400, '每次请求发送一个项目；多个项目请在快捷指令中“重复每一项”。');
    const value = form.get('file');
    if (value !== null && !(value instanceof File)) throw new HttpError(400, 'file 字段类型需选择“文件”，不要转为文本或 Base64。');
    if (values.length && !value) throw new HttpError(400, '文件字段名必须为 file。');
    file = value instanceof File ? value : undefined;
    data = { text: form.get('text'), ttl: form.get('ttl'), device: form.get('device') };
  } else throw new HttpError(415, '请使用 JSON 或表单请求体。');
  const options = { ttl: data.ttl ?? 86400, device: label(data.device, 40) || credential.name };
  let result: { id: string }, kind = 'text';
  if (file) {
    if (typeof data.text === 'string' && data.text.trim()) throw new HttpError(400, '一次请求只能发送文字或文件，请分别发送。');
    const extension = file.name.split('.').pop()?.toLowerCase() || '';
    const known: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif' };
    const mime = !file.type || file.type === 'application/octet-stream' ? known[extension] || 'application/octet-stream' : file.type;
    kind = imageTypes.has(mime) ? 'image' : 'file';
    const reservation = await (await reserveFile(env, { ...options, name: file.name, size: file.size, mime })).json() as { id: string };
    const item = await env.DB.prepare('SELECT * FROM items WHERE id = ?').bind(reservation.id).first<Item>();
    const body = new Request(request.url, { method: 'PUT', headers: { 'Content-Length': String(file.size) }, body: file.stream() });
    result = await (await storeFile(body, env, item!)).json() as { id: string };
  } else {
    result = await (await createText(env, { ...options, text: data.text, request_id: data.request_id })).json() as { id: string };
  }
  await env.DB.prepare('UPDATE shortcut_tokens SET last_used_at = ? WHERE id = ?').bind(now(), credential.id).run();
  return json({ ok: true, id: result.id, kind, message: '已发送到拾间' }, 201);
}
async function serveFile(env: Env, item: Item, isThumbnail: boolean, preview: boolean): Promise<Response> {
  if (isThumbnail && !item.thumbnail_size) throw new HttpError(404, '暂无缩略图。');
  const object = await env.FILES.get(isThumbnail ? `${item.object_key}/thumbnail` : item.object_key!);
  if (!object) throw new HttpError(404, '文件不存在。');
  const inline = isThumbnail || (preview && imageTypes.has(item.mime!));
  const name = encodeURIComponent(item.name!).replace(/['()*]/g, c => `%${c.charCodeAt(0).toString(16)}`);
  return new Response(object.body, { headers: {
    'Content-Type': isThumbnail ? 'image/jpeg' : inline ? item.mime! : 'application/octet-stream',
    'Content-Length': String(object.size),
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="download"; filename*=UTF-8''${name}`,
    'Content-Security-Policy': "default-src 'none'; sandbox"
  } });
}
const escapeHTML = (value: string) => value.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
function sizeLabel(bytes: number) {
  const i = bytes ? Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), 3) : 0;
  return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 1).replace(/\.0$/, '')} ${['B', 'KB', 'MB', 'GB'][i]}`;
}
function sharePage(item: Item | null, token = '', status = 200) {
  const raw = `/s/${token}/raw`;
  let body = '<p class="shared-gone">链接已失效</p>';
  if (item) {
    const left = item.expires_at - now();
    const expiry = left < 3600 ? `${Math.max(1, Math.ceil(left / 60))} 分钟后过期` : left < 86400 ? `${Math.ceil(left / 3600)} 小时后过期` : `${Math.ceil(left / 86400)} 天后过期`;
    const name = escapeHTML(item.name || ''), size = sizeLabel(item.size);
    const download = `<a class="button primary" href="${raw}" download="${name}">下载</a>`;
    body = item.kind === 'text'
      ? `<pre class="clip-text expanded" id="shared-text">${escapeHTML(item.text || '')}</pre>
        <div class="shared-bottom"><span>${expiry}</span><button class="button primary" id="copy-shared" type="button">复制</button></div>`
      : item.kind === 'image'
      ? `<a class="shared-image" href="${raw}?preview=1"><img src="${raw}?preview=1" alt="${name}"></a>
        <div class="shared-bottom"><span>${name} · ${size} · ${expiry}</span>${download}</div>`
      : `<div class="file-body"><span class="file-symbol">${escapeHTML(item.name!.includes('.') ? item.name!.split('.').at(-1)!.slice(0, 5).toUpperCase() : 'FILE')}</span><div class="file-details"><strong>${name}</strong><small>${size} · ${expiry}</small></div></div>
        <div class="shared-bottom">${download}</div>`;
    body = `<article class="clip-card shared-card">${body}</article>`;
  }
  return new Response(`<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="color-scheme" content="light dark">
  <meta name="robots" content="noindex">
  <title>${item?.name ? `${escapeHTML(item.name)} · ` : ''}拾间</title>
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="/style.css">
  <script src="/theme.js"></script>
  <script src="/shared.js" defer></script>
</head>
<body class="shared-page">
  <main class="shared-main">
    <div class="brand shared-brand"><span class="brand-mark">拾</span><span>拾间</span></div>
    ${body}
  </main>
</body>
</html>`, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' } });
}
async function shareRoute(request: Request, env: Env, token: string, raw: boolean, ctx: ExecutionContext): Promise<Response> {
  if (!['GET', 'HEAD'].includes(request.method)) throw new HttpError(405, '不支持的请求。');
  configured(env);
  if (!raw) cleanupInBackground(env, ctx);
  let item: Item;
  try { item = await sharedItem(env, token); }
  catch (error) { if (!raw && error instanceof HttpError) return sharePage(null, '', 404); throw error; }
  if (!raw) return sharePage(item, token);
  if (!item.object_key) throw new HttpError(404, '链接已失效');
  return serveFile(env, item, false, new URL(request.url).searchParams.get('preview') === '1');
}
async function api(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  // This one endpoint accepts a dedicated write-only bearer token from native
  // Shortcuts. Every existing browser API retains cookie + Origin validation.
  if (path === '/api/shortcuts/receive') return shortcutReceive(request, env);
  sameOrigin(request);
  if (path === '/api/login' && method === 'POST') {
    const response = await login(request, env);
    if (response.ok) cleanupInBackground(env, ctx);
    return response;
  }
  await authenticate(request, env);
  if (path === '/api/shortcuts/tokens' && method === 'GET') {
    const tokens = await env.DB.prepare('SELECT id, name, suffix, created_at, expires_at, last_used_at FROM shortcut_tokens WHERE expires_at > ? ORDER BY created_at DESC').bind(now()).all();
    return json({ tokens: tokens.results });
  }
  if (path === '/api/shortcuts/tokens' && method === 'POST') {
    const data = await readJSON(request, 4096);
    const name = label(data.name, 40) || '我的 iPhone';
    const token = `sc_${hex(crypto.getRandomValues(new Uint8Array(32)).buffer)}`;
    const id = crypto.randomUUID(), timestamp = now(), expires = timestamp + 365 * 86400;
    const inserted = await env.DB.prepare(`INSERT INTO shortcut_tokens (id, token_hash, auth_version, name, suffix, created_at, expires_at)
      SELECT ?, ?, ?, ?, ?, ?, ? WHERE (SELECT COUNT(*) FROM shortcut_tokens WHERE expires_at > ?) < 10 RETURNING id`)
      .bind(id, await hash(token), await sessionProof(token, env.PASSWORD), name, token.slice(-4), timestamp, expires, timestamp).first();
    if (!inserted) throw new HttpError(409, '最多保留 10 个上传令牌，请先撤销不再使用的令牌。');
    return json({ id, token, name, expires_at: expires }, 201);
  }
  const tokenMatch = /^\/api\/shortcuts\/tokens\/([a-f0-9-]{36})$/.exec(path);
  if (tokenMatch && method === 'DELETE') {
    await env.DB.prepare('DELETE FROM shortcut_tokens WHERE id = ?').bind(tokenMatch[1]).run();
    return json({ ok: true });
  }
  if (path === '/api/logout' && method === 'POST') {
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await hash(sessionToken(request))).run();
    return json({ ok: true }, 200, { 'Set-Cookie': cookie(request, '', 0) });
  }
  if (path === '/api/state' && method === 'GET') {
    const timestamp = now();
    const state = await env.DB.prepare(`SELECT bytes, revision,
      (SELECT COUNT(*) FROM items WHERE status = 'ready' AND expires_at > ?) AS count,
      (SELECT COALESCE(SUM(size + thumbnail_size), 0) FROM items WHERE object_key IS NOT NULL AND status = 'ready' AND expires_at > ?) AS active_bytes,
      (SELECT COALESCE(SUM(size + thumbnail_size), 0) FROM items WHERE object_key IS NOT NULL AND
        (status = 'deleting' OR (status IN ('ready','pending') AND expires_at <= ?) OR (status IN ('pending','uploading') AND updated_at <= ?))) AS reclaimable_bytes
      FROM space WHERE id = 1`).bind(timestamp, timestamp, timestamp, timestamp - 3600)
      .first<{ bytes: number; revision: number; count: number; active_bytes: number; reclaimable_bytes: number }>();
    return json({ bytes: state!.bytes, active_bytes: state!.active_bytes, reclaimable_bytes: state!.reclaimable_bytes,
      uploading_bytes: Math.max(0, state!.bytes - state!.active_bytes - state!.reclaimable_bytes), count: state!.count, version: `${state!.revision}:${state!.count}`,
      limits: { file: FILE_LIMIT, space: SPACE_LIMIT, text: TEXT_LIMIT } });
  }
  if (path === '/api/items' && method === 'GET') {
    const kind = url.searchParams.get('kind') || 'all';
    if (!['all', 'text', 'image', 'file'].includes(kind)) throw new HttpError(400, '无效的内容类型。');
    const args: (string | number)[] = [now()];
    let where = "status = 'ready' AND expires_at > ?";
    if (kind !== 'all') { where += ' AND kind = ?'; args.push(kind); }
    const cursor = url.searchParams.get('cursor');
    if (cursor) {
      const match = /^(\d+):([a-f0-9-]{36})$/.exec(cursor);
      if (!match) throw new HttpError(400, '无效的分页位置。');
      where += ' AND (created_at < ? OR (created_at = ? AND id < ?))';
      args.push(Number(match[1]), Number(match[1]), match[2]);
    }
    const result = await env.DB.prepare(`SELECT * FROM items WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT 31`).bind(...args).all<Item>();
    const rows = result.results.slice(0, 30);
    const last = rows.at(-1);
    return json({ items: rows.map(publicItem), cursor: result.results.length > 30 && last ? `${last.created_at}:${last.id}` : null });
  }
  if (path === '/api/items' && method === 'POST') return createText(env, await readJSON(request));
  if (path === '/api/uploads' && method === 'POST') return reserveFile(env, await readJSON(request, 140000));
  const match = /^\/api\/items\/([a-f0-9-]{36})(\/(?:content|thumbnail|share))?$/.exec(path);
  if (match) {
    const [, id, content] = match;
    // Also reclaim expired files when their old download/preview URL is opened.
    if (method === 'GET' && content) cleanupInBackground(env, ctx);
    const item = await env.DB.prepare('SELECT * FROM items WHERE id = ?').bind(id).first<Item>();
    if (!item || item.status === 'deleting' || item.expires_at <= now()) throw new HttpError(404, '内容已过期或已删除。');
    if (method === 'DELETE' && !content) {
      if (item.status === 'uploading') throw new HttpError(409, '文件正在上传，请稍后再试。');
      await env.DB.prepare("UPDATE items SET status = 'deleting' WHERE id = ? AND status != 'uploading'").bind(id).run();
      // Recheck the claim: a concurrent PUT may have started since the SELECT.
      const marked = await env.DB.prepare('SELECT status FROM items WHERE id = ?').bind(id).first<{ status: string }>();
      if (marked?.status === 'uploading') throw new HttpError(409, '文件正在上传，请稍后再试。');
      await removeItem(env, item);
      return json({ ok: true });
    }
    if (method === 'PUT' && content === '/content' && item.object_key) return storeFile(request, env, item);
    if (method === 'PATCH' && !content) {
      // Reset the retention from now. Files stay within 7 days of upload so the R2 lifecycle backstop never removes live bytes.
      const seconds = ttl((await readJSON(request, 4096)).ttl);
      if (item.status !== 'ready') throw new HttpError(409, '内容尚未上传完成。');
      const expires = Math.min(now() + seconds, item.object_key ? item.created_at + 604800 : Infinity);
      await env.DB.prepare('UPDATE items SET expires_at = ? WHERE id = ?').bind(expires, id).run();
      return json({ expires_at: expires });
    }
    if (content === '/share' && (method === 'POST' || method === 'DELETE')) {
      const shared = method === 'POST' ? 1 : 0;
      if (item.status !== 'ready') throw new HttpError(409, '内容尚未上传完成。');
      if (item.shared !== shared) await env.DB.prepare('UPDATE items SET shared = ? WHERE id = ?').bind(shared, id).run();
      return json(shared ? { url: `${url.origin}/s/${await shareToken(id, env.PASSWORD)}` } : { ok: true });
    }
    if (method === 'GET' && !content) return json({ ...publicItem(item), status: item.status });
    if (method === 'GET' && content && item.object_key && item.status === 'ready')
      return serveFile(env, item, content === '/thumbnail', url.searchParams.get('preview') === '1');
  }
  throw new HttpError(404, '接口不存在。');
}
function secure(response: Response, isAPI: boolean) {
  const result = new Response(response.body, response);
  result.headers.set('X-Content-Type-Options', 'nosniff');
  result.headers.set('Referrer-Policy', 'no-referrer');
  result.headers.set('X-Frame-Options', 'DENY');
  result.headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (!result.headers.has('Content-Security-Policy')) result.headers.set('Content-Security-Policy',
    "default-src 'self'; script-src 'self'; worker-src 'self'; manifest-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  if (isAPI) result.headers.set('Cache-Control', 'no-store');
  return result;
}
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    const isAPI = pathname.startsWith('/api/');
    try {
      // A share can arrive before the share-aware SW controls the page (or after it was cleared).
      // Never ingest an unauthenticated cross-origin share on the server.
      if (pathname === '/share-target') return secure(new Response(null, { status: 303,
        headers: { Location: '/share?error=unavailable', 'Cache-Control': 'no-store' } }), false);
      // These pages all contain a login entry point. Static assets and the
      // five-second state polling do not trigger database maintenance.
      const isPage = request.method === 'GET' && ['/', '/index.html', '/share', '/share/', '/share.html', '/iphone', '/iphone/', '/iphone.html'].includes(pathname);
      // A fresh deployment creates its tables on the first page or API request.
      const share = /^\/s\/([A-Za-z0-9_-]{38})(\/raw)?$/.exec(pathname);
      if (isAPI || isPage || share) await ensureSchema(env.DB);
      if (share) return secure(await shareRoute(request, env, share[1], Boolean(share[2]), ctx), false);
      if (isPage) cleanupInBackground(env, ctx);
      const response = secure(isAPI ? await api(request, env, ctx) : await env.ASSETS.fetch(request), isAPI);
      if (pathname === '/sw.js' || pathname === '/manifest.webmanifest') response.headers.set('Cache-Control', 'no-cache');
      return response;
    }
    catch (error) {
      if (error instanceof HttpError) return secure(json({ error: error.message }, error.status), true);
      console.error('Request failed:', error instanceof Error ? error.name : 'Unknown error');
      return secure(json({ error: '服务暂时不可用，请稍后重试。' }, 500), true);
    }
  }
} satisfies ExportedHandler<Env>;
