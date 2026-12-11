import { before, after, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const origin = 'https://clipboard.test';
const password = 'integration-test-password';
let mf, db, bucket;
let workerTime = Math.floor(Date.now() / 1000);
before(async () => {
  // Drain real waitUntil work in the test harness so assertions and the next
  // test's fixtures cannot race background cleanup. Production returns first.
  const result = await build({ stdin: { contents: `
    import worker from './src/index.ts';
    let time = Date.now(), claims = 0;
    Date.now = () => time;
    export default { async fetch(request, env, ctx) {
      // Test-only clock and query instrumentation, absent from production.
      const path = new URL(request.url).pathname;
      if (path === '/__test/clock') {
        time = (await request.json()).time * 1000;
        return new Response(null);
      }
      if (path === '/__test/metrics') return Response.json({ claims });
      const trackedDB = new Proxy(env.DB, { get(target, key) {
        if (key === 'prepare') return sql => {
          if (sql.startsWith('UPDATE space SET cleanup_after')) claims++;
          return target.prepare(sql);
        };
        const value = Reflect.get(target, key);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
      const tasks = [];
      const response = await worker.fetch(request, { ...env, DB: trackedDB }, {
        waitUntil(task) { tasks.push(task); ctx.waitUntil(task); }
      });
      await Promise.all(tasks);
      return response;
    } };
  `, resolveDir: process.cwd() }, bundle: true, format: 'esm', write: false, platform: 'browser', loader: { '.sql': 'text' } });
  mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: result.outputFiles[0].text,
    compatibilityDate: '2026-10-01', d1Databases: ['DB'], r2Buckets: ['FILES'],
    bindings: { PASSWORD: password },
    serviceBindings: { ASSETS: () => new Response('<!doctype html><title>Clipboard</title>', { headers: { 'Content-Type': 'text/html' } }) }
  }));
  db = await mf.getD1Database('DB'); bucket = await mf.getR2Bucket('FILES');
  // The worker creates its own schema on the first page or API request.
  assert.equal((await mf.dispatchFetch(`${origin}/api/state`)).status < 500, true);
});
after(async () => { if (mf) await mf.dispose(); });
beforeEach(async () => {
  await allowCleanup();
  await db.batch(['DELETE FROM items', 'DELETE FROM sessions', 'DELETE FROM login_attempts', 'DELETE FROM shortcut_tokens', 'DELETE FROM request_receipts', 'UPDATE space SET cleanup_after = 0'].map(sql => db.prepare(sql)));
  const objects = await bucket.list();
  if (objects.objects.length) await bucket.delete(objects.objects.map(object => object.key));
});
async function allowCleanup(seconds = 301) {
  // Advance both real cooldown paths without sleeping or exposing reset hooks.
  workerTime += seconds;
  await mf.dispatchFetch(`${origin}/__test/clock`, { method: 'POST',
    body: JSON.stringify({ time: workerTime }) });
}
async function cleanupClaims() {
  return (await (await mf.dispatchFetch(`${origin}/__test/metrics`)).json()).claims;
}
async function request(path, { method = 'GET', data, cookie, headers = {}, body } = {}) {
  return mf.dispatchFetch(`${origin}${path}`, { method, headers: {
    Origin: origin, ...(data ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers
  }, body: data ? JSON.stringify(data) : body });
}
async function login() {
  const response = await request('/api/login', { method: 'POST', data: { password } });
  assert.equal(response.status, 200, await response.clone().text());
  const cookie = response.headers.get('Set-Cookie');
  assert.match(cookie, /HttpOnly/); assert.match(cookie, /Secure/); assert.match(cookie, /SameSite=Strict/);
  return cookie.split(';')[0];
}
async function reserve(cookie, extra = {}) {
  const response = await request('/api/uploads', { method: 'POST', cookie,
    data: { name: '笔记.txt', size: 5, mime: 'text/plain', ttl: 86400, device: '电脑 A', ...extra } });
  assert.equal(response.status, 201, await response.clone().text()); return response.json();
}
async function upload(cookie, extra = {}, body = 'hello') {
  const reservation = await reserve(cookie, extra);
  const response = await request(reservation.upload_url, { method: 'PUT', cookie, body,
    headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(Buffer.byteLength(body)) } });
  assert.equal(response.status, 201, await response.clone().text()); return reservation;
}
test('private APIs reject anonymous access; static shell has a restrictive CSP', async () => {
  for (const path of ['/api/items', '/api/state', '/api/items/00000000-0000-0000-0000-000000000000/content']) {
    const response = await request(path); assert.equal(response.status, 401); assert.equal(response.headers.get('Cache-Control'), 'no-store');
  }
  const response = await request('/'); assert.equal(response.status, 200);
  assert.match(response.headers.get('Content-Security-Policy'), /frame-ancestors 'none'/);
  assert.match(response.headers.get('Content-Security-Policy'), /worker-src 'self'/);
  for (const path of ['/sw.js', '/manifest.webmanifest']) {
    assert.equal((await request(path)).headers.get('Cache-Control'), 'no-cache');
  }
});
test('login validates passwords, limits guesses, and rejects cross-origin writes', async () => {
  assert.equal((await request('/api/login', { method: 'POST', data: { password }, headers: { Origin: 'https://evil.test' } })).status, 403);
  for (let i = 0; i < 10; i++) assert.equal((await request('/api/login', { method: 'POST', data: { password: 'incorrect' } })).status, 401);
  const limited = await request('/api/login', { method: 'POST', data: { password } });
  assert.equal(limited.status, 429); assert.ok(Number(limited.headers.get('Retry-After')) > 0);
});
test('share-target without a controlling service worker redirects without ingesting data or authenticating', async () => {
  const response = await mf.dispatchFetch(`${origin}/share-target`, { method: 'POST', redirect: 'manual', body: 'sensitive incoming text', headers: { Origin: 'https://other.test' } });
  assert.equal(response.status, 303);
  assert.equal(response.headers.get('Location'), '/share?error=unavailable');
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.has('Set-Cookie'), false);
  assert.equal(await response.text(), '');
});
test('two independent sessions share text and deletions without modifying text', async () => {
  const a = await login(), b = await login();
  const text = '  第一行\n<script>alert("xss")</script>\nhttps://example.com  ';
  const created = await request('/api/items', { method: 'POST', cookie: a, data: { text, ttl: 86400, device: '电脑 A' } });
  assert.equal(created.status, 201); const { id } = await created.json();
  const { items } = await (await request('/api/items', { cookie: b })).json();
  assert.equal(items[0].text, text); assert.equal(items[0].device, '电脑 A'); assert.ok(!('object_key' in items[0]));
  assert.equal((await request(`/api/items/${id}`, { method: 'DELETE', cookie: b })).status, 200);
  assert.equal((await (await request('/api/items', { cookie: a })).json()).items.length, 0);
});
test('invalid TTL, oversized text and oversized file reservations are rejected', async () => {
  const cookie = await login();
  for (const data of [{ text: 'hi', ttl: 0 }, { text: ' ', ttl: 86400 }, { text: 'hi', ttl: 'forever' }])
    assert.equal((await request('/api/items', { method: 'POST', cookie, data })).status, 400);
  assert.equal((await request('/api/items', { method: 'POST', cookie, data: { text: '中'.repeat(22000), ttl: 3600 } })).status, 413);
  assert.equal((await request('/api/uploads', { method: 'POST', cookie, data: { name: 'huge', size: 20971521, ttl: 3600 } })).status, 413);
});
test('pending uploads are hidden, file bytes round-trip, and deletion releases space', async () => {
  const cookie = await login(); const reservation = await reserve(cookie);
  assert.equal((await (await request('/api/items', { cookie })).json()).items.length, 0);
  assert.equal((await request(reservation.upload_url, { cookie })).status, 404);
  assert.equal((await request(reservation.upload_url, { method: 'PUT', cookie, body: 'hello', headers: { 'Content-Length': '5' } })).status, 201);
  const response = await request(reservation.upload_url, { cookie }); assert.equal(await response.text(), 'hello');
  assert.match(response.headers.get('Content-Disposition'), /attachment/); assert.equal(response.headers.get('Content-Type'), 'application/octet-stream');
  assert.equal((await request(reservation.upload_url, { method: 'PUT', cookie, body: 'hello', headers: { 'Content-Length': '5' } })).status, 409);
  assert.equal((await (await request('/api/state', { cookie })).json()).bytes, 5);
  assert.equal((await request(`/api/items/${reservation.id}`, { method: 'DELETE', cookie })).status, 200);
  assert.equal((await (await request('/api/state', { cookie })).json()).bytes, 0);
  assert.equal(await bucket.get(`clips/${reservation.id}`), null);
});
test('safe images preview inline while SVG always downloads', async () => {
  const cookie = await login();
  const png = await upload(cookie, { name: '截图.png', mime: 'image/png' });
  const preview = await request(`${png.upload_url}?preview=1`, { cookie });
  assert.equal(preview.headers.get('Content-Type'), 'image/png'); assert.match(preview.headers.get('Content-Disposition'), /^inline/);
  const svg = await upload(cookie, { name: 'untrusted.svg', mime: 'image/svg+xml' });
  const download = await request(`${svg.upload_url}?preview=1`, { cookie });
  assert.equal(download.headers.get('Content-Type'), 'application/octet-stream'); assert.match(download.headers.get('Content-Disposition'), /^attachment/);
});
test('upload length mismatch is rejected and can be retried correctly', async () => {
  const cookie = await login(), reservation = await reserve(cookie);
  const response = await request(reservation.upload_url, { method: 'PUT', cookie, body: 'bad', headers: { 'Content-Length': '3' } });
  assert.equal(response.status, 400);
  assert.equal((await request(reservation.upload_url, { method: 'PUT', cookie, body: 'hello', headers: { 'Content-Length': '5' } })).status, 201);
});
test('concurrent reservations cannot exceed the 1 GB quota', async () => {
  const cookie = await login();
  const timestamp = workerTime;
  await db.prepare(`INSERT INTO items (id, kind, size, object_key, status, created_at, expires_at, updated_at)
    VALUES ('fixture', 'file', ?, 'fixture', 'pending', ?, ?, ?)`).bind(1073741824 - 5, timestamp, timestamp + 3600, timestamp).run();
  const results = await Promise.all([1, 2].map(() => request('/api/uploads', { method: 'POST', cookie, data: { name: 'last.txt', size: 5, ttl: 3600 } })));
  assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
  assert.equal((await (await request('/api/state', { cookie })).json()).bytes, 1073741824);
});
test('expired file access returns 404 and triggers cleanup of R2 and abandoned uploads', async () => {
  const cookie = await login(), file = await upload(cookie);
  await db.prepare('UPDATE items SET expires_at = 1 WHERE id = ?').bind(file.id).run();
  const abandoned = await reserve(cookie);
  await db.prepare('UPDATE items SET updated_at = 1 WHERE id = ?').bind(abandoned.id).run();
  await allowCleanup();
  assert.equal((await request(file.upload_url, { cookie })).status, 404);
  assert.equal((await (await request('/api/items', { cookie })).json()).items.length, 0);
  assert.equal(await bucket.get(`clips/${file.id}`), null);
  assert.equal((await (await request('/api/state', { cookie })).json()).bytes, 0);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM items').first()).n, 0);
});
test('the cooldown never extends expired content visibility or download access', async () => {
  const cookie = await login(), file = await upload(cookie);
  await db.prepare('UPDATE items SET expires_at = 1 WHERE id = ?').bind(file.id).run();
  assert.equal((await request(file.upload_url, { cookie })).status, 404);
  assert.equal((await (await request('/api/items', { cookie })).json()).items.length, 0);
  // Login already claimed the window, so physical deletion is deferred.
  assert.ok(await bucket.get(`clips/${file.id}`));
  assert.equal((await db.prepare('SELECT bytes FROM space').first()).bytes, 5);
  await allowCleanup();
  assert.equal((await request(file.upload_url, { cookie })).status, 404);
  assert.equal(await bucket.get(`clips/${file.id}`), null);
});
test('login pages reclaim expired text, sessions, tokens and login attempts without authentication', async () => {
  for (const path of ['/', '/index.html', '/share', '/share/', '/share.html', '/iphone', '/iphone/', '/iphone.html']) {
    const cookie = await login();
    await shortcutToken(cookie);
    await request('/api/items', { method: 'POST', cookie, data: { text: 'expired', ttl: 3600 } });
    await db.batch(['items', 'sessions', 'shortcut_tokens', 'login_attempts'].map(table => db.prepare(`UPDATE ${table} SET expires_at = 1`)));
    await allowCleanup();
    assert.equal((await request(path)).status, 200);
    for (const table of ['items', 'sessions', 'shortcut_tokens', 'login_attempts'])
      assert.equal((await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n, 0, `${path}: ${table}`);
  }
});
test('successful login cleans up, but polling, assets, failed login and anonymous downloads do not', async () => {
  const cookie = await login(), file = await upload(cookie);
  await db.prepare('UPDATE items SET expires_at = 1 WHERE id = ?').bind(file.id).run();
  await allowCleanup();
  for (const path of ['/api/state', '/api/items', '/style.css', '/app.js', '/sw.js']) await request(path, { cookie });
  assert.equal((await request(file.upload_url)).status, 401);
  assert.equal((await request('/api/login', { method: 'POST', data: { password: 'wrong' } })).status, 401);
  assert.ok(await bucket.get(`clips/${file.id}`));
  assert.equal((await db.prepare('SELECT bytes FROM space').first()).bytes, 5);
  await login();
  assert.equal(await bucket.get(`clips/${file.id}`), null);
  assert.equal((await db.prepare('SELECT bytes FROM space').first()).bytes, 0);
});
test('concurrent pages and previews share one cleanup batch; later eligible visits drain the backlog', async () => {
  const cookie = await login(), live = await upload(cookie, { name: 'live.png', mime: 'image/png' });
  const timestamp = workerTime;
  for (let i = 0; i < 23; i++) {
    const key = `clips/expired-${i}`;
    await bucket.put(key, 'old');
    await db.prepare(`INSERT INTO items (id, kind, size, object_key, status, created_at, expires_at, updated_at)
      VALUES (?, 'file', 3, ?, 'ready', ?, 1, ?)`).bind(`expired-${i}`, key, timestamp, timestamp).run();
  }
  await allowCleanup();
  const claimsBefore = await cleanupClaims();
  const responses = await Promise.all([
    ...Array.from({ length: 12 }, () => request(`${live.upload_url}?preview=1`, { cookie })),
    ...['/', '/share', '/iphone'].map(path => request(path))
  ]);
  for (const response of responses) assert.equal(response.status, 200);
  assert.equal(await cleanupClaims(), claimsBefore + 1);
  assert.equal(await responses[0].text(), 'hello');
  assert.equal((await bucket.list()).objects.length, 4);
  assert.equal((await db.prepare('SELECT bytes FROM space').first()).bytes, 14);
  assert.equal((await (await request('/api/items', { cookie })).json()).items.length, 1);
  const { cleanup_after: next } = await db.prepare('SELECT cleanup_after FROM space').first();
  const timestampAfter = workerTime;
  assert.ok(next > timestampAfter + 290 && next <= timestampAfter + 300);
  // Refreshes and login in the same cooldown must not process a second batch.
  await request('/');
  await login();
  assert.equal((await bucket.list()).objects.length, 4);
  assert.equal((await db.prepare('SELECT cleanup_after FROM space').first()).cleanup_after, next);
  assert.equal(await cleanupClaims(), claimsBefore + 1);
  await allowCleanup();
  await request('/');
  assert.equal((await bucket.list()).objects.length, 1);
  assert.equal((await db.prepare('SELECT bytes FROM space').first()).bytes, 5);
  assert.equal(await cleanupClaims(), claimsBefore + 2);
});
test('visit cleanup releases quota even if R2 lifecycle already removed the object', async () => {
  const cookie = await login(), file = await upload(cookie);
  await db.prepare("UPDATE items SET status = 'deleting' WHERE id = ?").bind(file.id).run();
  await bucket.delete(`clips/${file.id}`);
  await allowCleanup();
  await request('/');
  assert.equal(await db.prepare('SELECT id FROM items WHERE id = ?').bind(file.id).first(), null);
  assert.equal((await db.prepare('SELECT bytes FROM space').first()).bytes, 0);
});
test('a locally eligible instance caches a lost shared claim and retries only after its memory cooldown', async () => {
  // Simulate a different instance having recently claimed the shared window.
  const sharedNext = workerTime + 150;
  await db.prepare('UPDATE space SET cleanup_after = ?').bind(sharedNext).run();
  const claimsBefore = await cleanupClaims();
  await Promise.all(['/', '/share', '/iphone'].map(path => request(path)));
  assert.equal(await cleanupClaims(), claimsBefore + 1);
  assert.equal((await db.prepare('SELECT cleanup_after FROM space').first()).cleanup_after, sharedNext);
  await allowCleanup(299);
  await request('/');
  assert.equal(await cleanupClaims(), claimsBefore + 1);
  await allowCleanup(1);
  await request('/');
  assert.equal(await cleanupClaims(), claimsBefore + 2);
  assert.equal((await db.prepare('SELECT cleanup_after FROM space').first()).cleanup_after, workerTime + 300);
});
test('a failed D1 claim is throttled in memory without breaking pages or leaving a permanent lock', async () => {
  const claimsBefore = await cleanupClaims();
  await db.prepare('ALTER TABLE space RENAME TO unavailable_space').run();
  try {
    const responses = await Promise.all(['/', '/share', '/iphone'].map(path => request(path)));
    for (const response of responses) assert.equal(response.status, 200);
    assert.equal(await cleanupClaims(), claimsBefore + 1);
  } finally {
    await db.prepare('ALTER TABLE unavailable_space RENAME TO space').run();
  }
  await request('/');
  assert.equal(await cleanupClaims(), claimsBefore + 1);
  await allowCleanup();
  await request('/');
  assert.equal(await cleanupClaims(), claimsBefore + 2);
  assert.equal((await db.prepare('SELECT cleanup_after FROM space').first()).cleanup_after, workerTime + 300);
});
test('cleanup failure preserves the cooldown and retries after it expires', async () => {
  const cookie = await login(), file = await upload(cookie);
  await db.prepare('UPDATE items SET expires_at = 1 WHERE id = ?').bind(file.id).run();
  await allowCleanup();
  await db.prepare('ALTER TABLE shortcut_tokens RENAME TO unavailable_tokens').run();
  try {
    const response = await request('/');
    assert.equal(response.status, 200); assert.match(await response.text(), /Clipboard/);
    assert.ok(await bucket.get(`clips/${file.id}`));
  } finally {
    await db.prepare('ALTER TABLE unavailable_tokens RENAME TO shortcut_tokens').run();
  }
  await request('/');
  assert.ok(await bucket.get(`clips/${file.id}`));
  await allowCleanup();
  await request('/');
  assert.equal(await bucket.get(`clips/${file.id}`), null);
  assert.equal((await db.prepare('SELECT bytes FROM space').first()).bytes, 0);
});
test('first request applies every migration once and records it for Wrangler', async () => {
  const files = (await readdir('migrations')).filter(name => name.endsWith('.sql')).sort();
  const { results } = await db.prepare('SELECT name FROM d1_migrations ORDER BY id').all();
  assert.deepEqual(results.map(row => row.name), files);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM space').first()).n, 1);
});
test('deployment explicitly clears existing Cron triggers', async () => {
  const config = JSON.parse(await readFile('wrangler.jsonc', 'utf8'));
  assert.deepEqual(config.triggers.crons, []);
});
test('pagination and type filters retain all records without duplicates', async () => {
  const cookie = await login();
  for (let i = 0; i < 33; i++) await request('/api/items', { method: 'POST', cookie, data: { text: `clip ${i}`, ttl: 3600 } });
  const first = await (await request('/api/items?kind=text', { cookie })).json();
  assert.equal(first.items.length, 30); assert.ok(first.cursor);
  const second = await (await request(`/api/items?kind=text&cursor=${encodeURIComponent(first.cursor)}`, { cookie })).json();
  assert.equal(second.items.length, 3); assert.equal(second.cursor, null);
  assert.equal(new Set([...first.items, ...second.items].map(item => item.id)).size, 33);
  assert.equal((await (await request('/api/items?kind=image', { cookie })).json()).items.length, 0);
});
test('cleanup leaves a recent in-flight upload alone, then reclaims it if abandoned', async () => {
  const cookie = await login(), file = await reserve(cookie);
  await db.prepare("UPDATE items SET status = 'uploading', expires_at = 1 WHERE id = ?").bind(file.id).run();
  const trigger = async () => { await allowCleanup(); return request('/'); };
  assert.equal((await trigger()).status, 200);
  assert.equal((await db.prepare('SELECT status FROM items WHERE id = ?').bind(file.id).first()).status, 'uploading');
  assert.equal((await request(file.upload_url, { cookie })).status, 404);
  await db.prepare('UPDATE items SET updated_at = 1 WHERE id = ?').bind(file.id).run();
  assert.equal((await trigger()).status, 200);
  assert.equal(await db.prepare('SELECT id FROM items WHERE id = ?').bind(file.id).first(), null);
});
test('logout revokes only the current device; expired sessions cannot access data', async () => {
  const a = await login(), b = await login();
  assert.equal((await request('/api/logout', { method: 'POST', cookie: a })).status, 200);
  assert.equal((await request('/api/state', { cookie: a })).status, 401);
  assert.equal((await request('/api/state', { cookie: b })).status, 200);
  await db.prepare('UPDATE sessions SET expires_at = 1').run();
  assert.equal((await request('/api/state', { cookie: b })).status, 401);
});
test('sessions from a different password version are invalidated', async () => {
  const cookie = await login();
  await db.prepare("UPDATE sessions SET auth_version = 'old-password-version'").run();
  assert.equal((await request('/api/state', { cookie })).status, 401);
});

async function shortcutToken(cookie) {
  const response = await request('/api/shortcuts/tokens', { method: 'POST', cookie, data: { name: '测试 iPhone' } });
  assert.equal(response.status, 201, await response.clone().text());
  return response.json();
}
async function shortcutSend(token, { data, body, headers = {}, method = 'POST' } = {}) {
  // Miniflare's fetch adapter uses a different FormData implementation than
  // Node's native fetch; serialize exactly as an HTTP client would on the wire.
  if (body instanceof FormData) {
    const encoded = new Request(origin, { method: 'POST', body });
    headers = { 'Content-Type': encoded.headers.get('Content-Type'), ...headers };
    body = new Uint8Array(await encoded.arrayBuffer());
  }
  return mf.dispatchFetch(`${origin}/api/shortcuts/receive`, { method, headers: {
    Authorization: `Bearer ${token}`, ...(data ? { 'Content-Type': 'application/json' } : {}), ...headers
  }, body: data ? JSON.stringify(data) : body });
}
test('shortcut tokens require a signed-in same-origin session, are shown once, and have no read/delete privileges', async () => {
  assert.equal((await request('/api/shortcuts/tokens', { method: 'POST', data: {} })).status, 401);
  const cookie = await login();
  assert.equal((await request('/api/shortcuts/tokens', { method: 'POST', cookie, data: {}, headers: { Origin: 'https://other.test' } })).status, 403);
  const created = await shortcutToken(cookie);
  assert.match(created.token, /^sc_[a-f0-9]{64}$/);
  const records = await (await request('/api/shortcuts/tokens', { cookie })).json();
  assert.equal(records.tokens.length, 1);
  assert.equal(records.tokens[0].suffix, created.token.slice(-4));
  assert.equal(records.tokens[0].name, '测试 iPhone');
  assert.equal(records.tokens[0].token, undefined);
  assert.equal(records.tokens[0].token_hash, undefined);
  const saved = await db.prepare('SELECT * FROM shortcut_tokens WHERE id = ?').bind(created.id).first();
  assert.notEqual(saved.token_hash, created.token);
  for (const path of ['/api/state', '/api/items', '/api/shortcuts/tokens']) {
    assert.equal((await request(path, { headers: { Authorization: `Bearer ${created.token}` } })).status, 401);
  }
  assert.equal((await request('/api/items/00000000-0000-0000-0000-000000000000', { method: 'DELETE', headers: { Authorization: `Bearer ${created.token}` } })).status, 401);
  assert.equal((await shortcutSend(created.token, { method: 'GET' })).status, 405);
});
test('native shortcut sends text without cookies or Origin, while foreign web origins and master passwords are rejected', async () => {
  const cookie = await login(), { token } = await shortcutToken(cookie);
  const text = '第一行\nhttps://example.com/?a=1&b=2\n<script>literal</script>';
  const response = await shortcutSend(token, { data: { text } });
  assert.equal(response.status, 201, await response.clone().text());
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.has('Set-Cookie'), false);
  const result = await response.json(); assert.equal(result.ok, true); assert.equal(result.kind, 'text');
  const item = await db.prepare('SELECT * FROM items WHERE id = ?').bind(result.id).first();
  assert.equal(item.text, text); assert.equal(item.device, '测试 iPhone');
  assert.equal(item.expires_at - item.created_at, 86400);
  assert.equal((await shortcutSend(token, { data: { text: 'bad' }, headers: { Origin: 'https://other.test' } })).status, 403);
  assert.equal((await shortcutSend(password, { data: { text: 'bad' } })).status, 401);
  assert.equal((await mf.dispatchFetch(`${origin}/api/shortcuts/receive`, { method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'bad' }) })).status, 401);
  const used = await db.prepare('SELECT last_used_at FROM shortcut_tokens').first(); assert.ok(used.last_used_at);
});
test('shortcut multipart images, binary files and HEIC preserve bytes and use existing preview/download rules', async () => {
  const cookie = await login(), { token } = await shortcutToken(cookie);
  const fixtures = [
    { name: '截图.png', type: 'image/png', kind: 'image' },
    { name: '照片.HEIC', type: 'image/heic', kind: 'file' },
    { name: '资料.zip', type: 'application/zip', kind: 'file' },
    { name: 'unknown-mime.jpg', type: 'application/octet-stream', kind: 'image' }
  ];
  const bytes = new Uint8Array([0, 255, 1, 2, 200, 10]);
  for (const fixture of fixtures) {
    const form = new FormData(); form.append('file', new File([bytes], fixture.name, { type: fixture.type })); form.set('ttl', '3600');
    const response = await shortcutSend(token, { body: form });
    assert.equal(response.status, 201, await response.clone().text());
    const result = await response.json(); assert.equal(result.ok, true); assert.equal(result.kind, fixture.kind);
    const download = await request(`/api/items/${result.id}/content?preview=1`, { cookie });
    assert.deepEqual(new Uint8Array(await download.arrayBuffer()), bytes);
    assert.match(download.headers.get('Content-Disposition'), fixture.kind === 'image' ? /^inline/ : /^attachment/);
    const item = await db.prepare('SELECT * FROM items WHERE id = ?').bind(result.id).first();
    assert.equal(item.name, fixture.name); assert.equal(item.status, 'ready');
    assert.equal(item.expires_at - item.created_at, 3600);
  }
});
test('shortcut form parsing preserves case-sensitive boundaries and supports URL-encoded text', async () => {
  const cookie = await login(), { token } = await shortcutToken(cookie);
  const body = '--CaseSensitiveABC\r\nContent-Disposition: form-data; name="text"\r\n\r\nBoundary works\r\n--CaseSensitiveABC--\r\n';
  assert.equal((await shortcutSend(token, { body, headers: { 'Content-Type': 'multipart/form-data; boundary=CaseSensitiveABC' } })).status, 201);
  assert.equal((await shortcutSend(token, { body: new URLSearchParams({ text: '中文 & 链接', ttl: '604800' }) })).status, 201);
});
test('shortcut rejects invalid or oversized input before reserving space, and respects the existing quota', async () => {
  const cookie = await login(), { token } = await shortcutToken(cookie);
  assert.equal((await shortcutSend(token, { data: { text: '中'.repeat(22000) } })).status, 413);
  assert.equal((await shortcutSend(token, { data: { text: 'hello', ttl: 2 } })).status, 400);
  const empty = new FormData(); empty.append('file', new File([], 'empty.txt'));
  assert.equal((await shortcutSend(token, { body: empty })).status, 413);
  const wrong = new FormData(); wrong.set('file', 'not-a-file');
  assert.equal((await shortcutSend(token, { body: wrong })).status, 400);
  const mixed = new FormData(); mixed.set('text', 'mixed'); mixed.append('file', new File(['data'], 'a.txt'));
  assert.equal((await shortcutSend(token, { body: mixed })).status, 400);
  const multiple = new FormData(); multiple.append('file', new File(['a'], 'a.txt')); multiple.append('file', new File(['b'], 'b.txt'));
  assert.equal((await shortcutSend(token, { body: multiple })).status, 400);
  const huge = new FormData(); huge.append('file', new File([new Uint8Array(20 * 1024 * 1024 + 1)], 'large.bin'));
  assert.equal((await shortcutSend(token, { body: huge })).status, 413);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM items').first()).n, 0);
  const timestamp = workerTime;
  await db.prepare(`INSERT INTO items (id, kind, size, object_key, status, created_at, expires_at, updated_at)
    VALUES ('fixture', 'file', 1073741824, 'fixture', 'pending', ?, ?, ?)`).bind(timestamp, timestamp + 3600, timestamp).run();
  const form = new FormData(); form.append('file', new File(['data'], 'a.txt'));
  assert.equal((await shortcutSend(token, { body: form })).status, 409);
  assert.equal((await bucket.list()).objects.length, 0);
});
test('shortcut revocation, expiry and password changes invalidate tokens independently of browser sessions', async () => {
  const cookie = await login(), a = await shortcutToken(cookie), b = await shortcutToken(cookie);
  assert.equal((await request(`/api/shortcuts/tokens/${a.id}`, { method: 'DELETE', cookie })).status, 200);
  assert.equal((await shortcutSend(a.token, { data: { text: 'no' } })).status, 401);
  assert.equal((await shortcutSend(b.token, { data: { text: 'yes' } })).status, 201);
  await db.prepare('UPDATE shortcut_tokens SET expires_at = 1 WHERE id = ?').bind(b.id).run();
  assert.equal((await shortcutSend(b.token, { data: { text: 'no' } })).status, 401);
  const c = await shortcutToken(cookie);
  await db.prepare("UPDATE shortcut_tokens SET auth_version = 'old-password' WHERE id = ?").bind(c.id).run();
  assert.equal((await shortcutSend(c.token, { data: { text: 'no' } })).status, 401);
  assert.equal((await request('/api/state', { cookie })).status, 200);
});
test('shortcut token count is bounded even under concurrent creation', async () => {
  const cookie = await login();
  for (let i = 0; i < 9; i++) await shortcutToken(cookie);
  const results = await Promise.all([1, 2].map(() => request('/api/shortcuts/tokens', { method: 'POST', cookie, data: {} })));
  assert.deepEqual(results.map(response => response.status).sort(), [201, 409]);
});

test('concurrent text retries return one item; changed payloads conflict and deleted results stay deleted', async () => {
  const cookie = await login();
  const data = { text: 'response lost', ttl: 86400, request_id: crypto.randomUUID() };
  const responses = await Promise.all(Array.from({ length: 5 }, () => request('/api/items', { method: 'POST', cookie, data })));
  for (const response of responses) assert.equal(response.status, 201);
  const results = await Promise.all(responses.map(response => response.json()));
  assert.equal(new Set(results.map(result => result.id)).size, 1);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM items').first()).n, 1);
  assert.equal((await request('/api/items', { method: 'POST', cookie, data: { ...data, text: 'changed' } })).status, 409);
  await request(`/api/items/${results[0].id}`, { method: 'DELETE', cookie });
  assert.equal((await request('/api/items', { method: 'POST', cookie, data })).status, 410);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM items').first()).n, 0);
});
test('file reservation retries reuse quota and recover a completed upload after a lost response', async () => {
  const cookie = await login(), request_id = crypto.randomUUID();
  const [a, b] = await Promise.all([reserve(cookie, { request_id }), reserve(cookie, { request_id })]);
  assert.equal(a.id, b.id);
  assert.equal((await (await request('/api/state', { cookie })).json()).bytes, 5);
  await request(a.upload_url, { method: 'PUT', cookie, body: 'hello', headers: { 'Content-Length': '5' } });
  const retry = await reserve(cookie, { request_id });
  assert.equal(retry.id, a.id); assert.equal(retry.status, 'ready');
  assert.equal((await (await request(`/api/items/${a.id}`, { cookie })).json()).status, 'ready');
  assert.equal((await bucket.list()).objects.length, 1);
  await db.prepare('UPDATE items SET expires_at = 1 WHERE id = ?').bind(a.id).run();
  const expired = await request('/api/uploads', { method: 'POST', cookie,
    data: { name: '笔记.txt', size: 5, mime: 'text/plain', ttl: 86400, device: '电脑 A', request_id } });
  assert.equal(expired.status, 410);
});
test('thumbnail storage preserves original bytes, enforces authentication, and releases both objects and quota', async () => {
  const cookie = await login(), bytes = Buffer.from([255, 216, 255, 224, 0, 16, 255, 217]);
  const file = await upload(cookie, { name: 'photo.png', mime: 'image/png', thumbnail: bytes.toString('base64') });
  const path = `/api/items/${file.id}/thumbnail`;
  assert.equal((await request(path)).status, 401);
  const response = await request(path, { cookie });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('Content-Type'), 'image/jpeg');
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  assert.equal(await (await request(file.upload_url, { cookie })).text(), 'hello');
  const row = await db.prepare('SELECT thumbnail_data FROM items WHERE id = ?').bind(file.id).first();
  assert.equal(row.thumbnail_data, null);
  const feed = await (await request('/api/items', { cookie })).json();
  assert.equal(feed.items[0].thumbnail_size, bytes.length); assert.equal(feed.items[0].thumbnail_data, undefined);
  assert.equal((await (await request('/api/state', { cookie })).json()).bytes, 5 + bytes.length);
  await request(`/api/items/${file.id}`, { method: 'DELETE', cookie });
  assert.equal((await bucket.list()).objects.length, 0);
  assert.equal((await (await request('/api/state', { cookie })).json()).bytes, 0);
});
test('invalid thumbnails are rejected and quota failures roll back the request receipt', async () => {
  const cookie = await login();
  for (const thumbnail of ['bad', 'aGVsbG8=', '/9j/' + 'A'.repeat(131072)]) {
    const response = await request('/api/uploads', { method: 'POST', cookie,
      data: { name: 'photo.png', size: 5, mime: 'image/png', ttl: 86400, thumbnail } });
    assert.ok([400, 413].includes(response.status));
  }
  const timestamp = workerTime;
  await db.prepare(`INSERT INTO items (id, kind, size, object_key, status, created_at, expires_at, updated_at)
    VALUES ('full', 'file', ?, 'full', 'pending', ?, ?, ?)`).bind(1073741824 - 5, timestamp, timestamp + 3600, timestamp).run();
  const request_id = crypto.randomUUID();
  const response = await request('/api/uploads', { method: 'POST', cookie,
    data: { name: 'photo.png', size: 5, mime: 'image/png', ttl: 86400, thumbnail: '/9j/', request_id } });
  assert.equal(response.status, 409);
  assert.equal(await db.prepare('SELECT * FROM request_receipts WHERE request_id = ?').bind(request_id).first(), null);
});
test('expired text is bulk-deleted without consuming the file cleanup batch; thumbnails expire with originals', async () => {
  const cookie = await login();
  const file = await upload(cookie, { mime: 'image/png', thumbnail: '/9j/' });
  const timestamp = workerTime;
  for (let i = 0; i < 70; i++) await db.prepare(`INSERT INTO items (id, kind, text, size, status, created_at, expires_at, updated_at)
    VALUES (?, 'text', 'old', 3, 'ready', ?, 1, ?)`).bind(`text-${i}`, timestamp, timestamp).run();
  for (let i = 0; i < 21; i++) {
    await bucket.put(`clips/f-${i}`, 'old');
    await db.prepare(`INSERT INTO items (id, kind, size, object_key, status, created_at, expires_at, updated_at)
      VALUES (?, 'file', 3, ?, 'ready', ?, 1, ?)`).bind(`f-${i}`, `clips/f-${i}`, timestamp, timestamp).run();
  }
  await db.prepare('UPDATE items SET expires_at = 1, updated_at = 0 WHERE id = ?').bind(file.id).run();
  assert.equal((await request(`/api/items/${file.id}/thumbnail`, { cookie })).status, 404);
  await allowCleanup(); await request('/');
  assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM items WHERE kind = 'text'").first()).n, 0);
  assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM items').first()).n, 2);
  assert.equal(await bucket.get(`clips/${file.id}`), null);
  assert.equal(await bucket.get(`clips/${file.id}/thumbnail`), null);
});
test('capacity reports active, reclaimable and in-flight reservations separately', async () => {
  const cookie = await login();
  await upload(cookie);
  const expired = await upload(cookie), pending = await reserve(cookie);
  await db.prepare('UPDATE items SET expires_at = 1 WHERE id = ?').bind(expired.id).run();
  let state = await (await request('/api/state', { cookie })).json();
  assert.equal(state.bytes, 15); assert.equal(state.active_bytes, 5);
  assert.equal(state.reclaimable_bytes, 5); assert.equal(state.uploading_bytes, 5);
  await db.prepare("UPDATE items SET status = 'uploading', updated_at = 1 WHERE id = ?").bind(pending.id).run();
  state = await (await request('/api/state', { cookie })).json();
  assert.equal(state.reclaimable_bytes, 10); assert.equal(state.uploading_bytes, 0);
});
test('share links are signed, revocable, follow expiry and only expose the shared item', async () => {
  const cookie = await login();
  const { id } = await (await request('/api/items', { method: 'POST', cookie, data: { text: '<b>给朋友</b>', ttl: 3600 } })).json();
  const file = await upload(cookie, { name: 'a.txt' });
  assert.equal((await request(`/api/items/${id}/share`, { method: 'POST' })).status, 401);
  assert.equal((await request(`/api/items/${id}/share`, { method: 'POST', cookie, headers: { Origin: 'https://evil.test' } })).status, 403);
  const shared = await request(`/api/items/${id}/share`, { method: 'POST', cookie });
  assert.equal(shared.status, 200);
  const { url } = await shared.json();
  assert.match(url, /^https:\/\/clipboard\.test\/s\/[A-Za-z0-9_-]{38}$/);
  assert.equal((await (await request(`/api/items/${id}/share`, { method: 'POST', cookie })).json()).url, url);
  assert.equal((await (await request('/api/items', { cookie })).json()).items.find(item => item.id === id).shared, 1);
  const path = new URL(url).pathname;
  const page = await request(path);
  assert.equal(page.status, 200); assert.equal(page.headers.get('X-Robots-Tag'), 'noindex');
  const html = await page.text();
  assert.match(html, /&#60;b&#62;给朋友&#60;\/b&#62;/); assert.doesNotMatch(html, /<b>给朋友/);
  // A tampered signature, another item's id, or an unshared item never resolve.
  const tampered = path.slice(0, -1) + (path.endsWith('A') ? 'B' : 'A');
  assert.equal((await request(tampered)).status, 404);
  const fileLink = (await (await request(`/api/items/${file.id}/share`, { method: 'POST', cookie })).json()).url;
  const raw = await request(`${new URL(fileLink).pathname}/raw`);
  assert.equal(raw.status, 200); assert.equal(await raw.text(), 'hello'); assert.match(raw.headers.get('Content-Disposition'), /attachment/);
  assert.equal((await request(`/s/${new URL(fileLink).pathname.slice(3, 25)}${path.slice(25)}/raw`)).status, 404);
  assert.equal((await request(`/api/items/${id}/share`, { method: 'DELETE', cookie })).status, 200);
  assert.equal((await request(path)).status, 404);
  await db.prepare('UPDATE items SET expires_at = 1 WHERE id = ?').bind(file.id).run();
  assert.equal((await request(`${new URL(fileLink).pathname}/raw`)).status, 404);
});
test('retention can be reset from now; files never outlive 7 days after upload', async () => {
  const cookie = await login();
  const { id } = await (await request('/api/items', { method: 'POST', cookie, data: { text: 'x', ttl: 3600 } })).json();
  const file = await upload(cookie);
  assert.equal((await request(`/api/items/${id}`, { method: 'PATCH', data: { ttl: 604800 } })).status, 401);
  assert.equal((await request(`/api/items/${id}`, { method: 'PATCH', cookie, data: { ttl: 5 } })).status, 400);
  const changed = await (await request(`/api/items/${id}`, { method: 'PATCH', cookie, data: { ttl: 604800 } })).json();
  assert.equal(changed.expires_at, workerTime + 604800);
  await db.prepare('UPDATE items SET created_at = created_at - 518400 WHERE id = ?').bind(file.id).run();
  const capped = await (await request(`/api/items/${file.id}`, { method: 'PATCH', cookie, data: { ttl: 604800 } })).json();
  assert.equal(capped.expires_at, workerTime + 86400);
  assert.equal((await db.prepare('SELECT expires_at FROM items WHERE id = ?').bind(file.id).first()).expires_at, capped.expires_at);
});
