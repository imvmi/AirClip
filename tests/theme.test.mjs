import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

const source = await readFile('public/theme.js', 'utf8');
function load({ stored = null, systemDark = false } = {}) {
  const store = new Map(stored ? [['airclip-theme', stored]] : []);
  const metas = [{ content: '' }, { content: '' }];
  const root = { dataset: {} };
  const context = {
    document: { documentElement: root, querySelectorAll: () => metas, addEventListener() {} },
    window: { matchMedia: () => ({ matches: systemDark, addEventListener() {} }) },
    localStorage: { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value), removeItem: key => store.delete(key) }
  };
  context.globalThis = context;
  vm.runInNewContext(source, context);
  return { root, metas, store, theme: context.AirClipTheme };
}

test('system is the default and follows prefers-color-scheme without pinning a theme', () => {
  const light = load();
  assert.equal(light.theme.get(), 'system');
  assert.equal(light.root.dataset.theme, undefined);
  assert.ok(light.metas.every(meta => meta.content === '#f5f4f2'));
  assert.ok(load({ systemDark: true }).metas.every(meta => meta.content === '#121110'));
});

test('a saved choice applies before paint, and choosing system clears it', () => {
  const ui = load({ stored: 'dark' });
  assert.equal(ui.root.dataset.theme, 'dark');
  assert.ok(ui.metas.every(meta => meta.content === '#121110'));
  ui.theme.set('light');
  assert.equal(ui.root.dataset.theme, 'light');
  assert.equal(ui.store.get('airclip-theme'), 'light');
  ui.theme.set('system');
  assert.equal(ui.root.dataset.theme, undefined);
  assert.equal(ui.store.has('airclip-theme'), false);
  assert.equal(load({ stored: 'bogus' }).theme.get(), 'system');
});
