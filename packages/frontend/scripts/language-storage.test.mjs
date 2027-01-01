import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeLanguage,
  persistLanguage
} from '../src/i18n/language-storage.mjs';

for (const language of ['en', 'fr', 'de', 'es', 'it']) {
  test('accept and persist supported language: ' + language, () => {
    const writes = [];

    assert.equal(normalizeLanguage(language), language);

    persistLanguage(language, () => ({
      setItem: (key, value) => writes.push([key, value])
    }));

    assert.deepEqual(writes, [['ts6_lang', language]]);
  });
}

for (const [input, expected] of [
  ['en-US', 'en'],
  ['fr-FR', 'fr'],
  ['de-AT', 'de'],
  ['es-419', 'es'],
  ['it-CH', 'it'],
  ['DE', 'de'],
  ['en-Latn-US', 'en']
]) {
  test('normalize regional language: ' + input, () => {
    const writes = [];

    assert.equal(normalizeLanguage(input), expected);

    persistLanguage(input, () => ({
      setItem: (key, value) => writes.push([key, value])
    }));

    assert.deepEqual(writes, [['ts6_lang', expected]]);
  });
}

for (const input of [
  'unsupported-value',
  'test-password-123',
  'en-secret-value',
  'en/invalid',
  'en US',
  'ru',
  '',
  null,
  undefined,
  123,
  {},
  []
]) {
  test('reject invalid language: ' + String(input), () => {
    assert.equal(normalizeLanguage(input), undefined);

    let accesses = 0;
    const writes = [];

    persistLanguage(input, () => {
      accesses++;
      return { setItem: (key, value) => writes.push([key, value]) };
    });

    assert.equal(accesses, 0);
    assert.deepEqual(writes, []);
  });
}

test('storage access failure does not interrupt language changes', () => {
  assert.doesNotThrow(() => persistLanguage('de', () => {
    throw new Error('Storage unavailable');
  }));
});

test('storage write failure does not interrupt language changes', () => {
  assert.doesNotThrow(() => persistLanguage('en', () => ({
    setItem() {
      throw new Error('Storage blocked');
    }
  })));
});
