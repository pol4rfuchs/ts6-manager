import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const langs = ['en', 'fr', 'de', 'es', 'it'];
const source = fileURLToPath(new URL('./merge-i18n.mjs', import.meta.url));

function fixture(t, namespace, keys, initial = {
  settings: { keep: 'original', nested: { old: 'old' } }
}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'foxlab-i18n-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const scripts = path.join(root, 'scripts');
  const fragments = path.join(scripts, 'i18n-fragments');
  const locales = path.join(root, 'src', 'i18n', 'locales');

  fs.mkdirSync(fragments, { recursive: true });
  fs.mkdirSync(locales, { recursive: true });
  fs.copyFileSync(source, path.join(scripts, 'merge-i18n.mjs'));

  const original = JSON.stringify(initial);

  for (const lang of langs) {
    fs.writeFileSync(path.join(locales, lang + '.json'), original);
  }

  fs.writeFileSync(
    path.join(fragments, 'fragment.json'),
    JSON.stringify({
      namespace,
      keys: Object.fromEntries(langs.map(lang => [lang, keys]))
    })
  );

  const run = spawnSync(process.execPath, [path.join(scripts, 'merge-i18n.mjs')], {
    encoding: 'utf8'
  });

  if (run.error) throw run.error;

  return {
    run,
    read: lang => fs.readFileSync(path.join(locales, lang + '.json'), 'utf8'),
    original
  };
}

function assertRejected(result) {
  assert.notEqual(result.run.status, 0);
  assert.match(result.run.stderr, /Unsafe translation (key|namespace)/);

  for (const lang of langs) {
    assert.equal(result.read(lang), result.original);
  }
}

test('normal merge preserves existing keys, nested objects and arrays', t => {
  const result = fixture(t, 'settings', {
    nested: { added: 'new' },
    list: ['first', 'second']
  });

  assert.equal(result.run.status, 0, result.run.stderr);

  for (const lang of langs) {
    assert.deepEqual(JSON.parse(result.read(lang)), {
      settings: {
        keep: 'original',
        nested: { old: 'old', added: 'new' },
        list: ['first', 'second']
      }
    });
  }
});

for (const key of ['__proto__', 'constructor', 'prototype']) {
  test('reject unsafe namespace: ' + key, t => {
    assertRejected(fixture(t, key, { value: 'test' }));
  });

  test('reject unsafe nested key: ' + key, t => {
    assertRejected(fixture(t, 'settings', {
      nested: { [key]: { marker: true } }
    }));
  });

  test('reject unsafe key inside array: ' + key, t => {
    assertRejected(fixture(t, 'settings', {
      list: [{ [key]: { marker: true } }]
    }));
  });

  test('reject unsafe key in existing locale: ' + key, t => {
    assertRejected(fixture(t, 'settings', { value: 'test' }, {
      settings: { [key]: { marker: true } }
    }));
  });
}
