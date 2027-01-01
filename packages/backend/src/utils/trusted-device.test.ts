import { describe, it, expect } from 'vitest';
import { mintTrustedToken, hashVerifier, splitTrustedToken, verifierMatches, TRUSTED_DEVICE_TTL_MS, isTrustedDeviceOrigin } from './trusted-device.js';

describe('trusted-device token', () => {
  it('mints a selector.verifier token plus the verifier hash', () => {
    const { selector, verifier, cookieValue, verifierHash } = mintTrustedToken();
    expect(cookieValue).toBe(`${selector}.${verifier}`);
    expect(selector).toMatch(/^v2_[0-9a-f]{32}$/); // version + 16 random bytes
    expect(verifier).toMatch(/^[0-9a-f]{64}$/);   // 32 bytes hex
    expect(verifierHash).toBe(hashVerifier(verifier));
  });

  it('splits a cookie value into selector and verifier', () => {
    const { selector, verifier, cookieValue } = mintTrustedToken();
    expect(splitTrustedToken(cookieValue)).toEqual({ selector, verifier });
  });

  it('returns null for a malformed cookie value', () => {
    expect(splitTrustedToken('no-dot')).toBeNull();
    expect(splitTrustedToken('a.b.c')).toBeNull();
    expect(splitTrustedToken('')).toBeNull();
  });

  it('rejects a correctly formatted legacy V1 token', () => {
    const legacy = 'a'.repeat(32) + '.' + 'b'.repeat(64);
    expect(splitTrustedToken(legacy)).toBeNull();
  });

  it.each([
    null,
    undefined,
    123,
    {},
    [],
    'v1_' + 'a'.repeat(32) + '.' + 'b'.repeat(64),
    'v2_' + 'a'.repeat(31) + '.' + 'b'.repeat(64),
    'v2_' + 'a'.repeat(33) + '.' + 'b'.repeat(64),
    'v2_' + 'a'.repeat(32) + '.' + 'b'.repeat(63),
    'v2_' + 'a'.repeat(32) + '.' + 'b'.repeat(65),
    'v2_' + 'g'.repeat(32) + '.' + 'b'.repeat(64),
    'v2_' + 'a'.repeat(32) + '.' + 'g'.repeat(64),
    'v2_' + 'a'.repeat(32) + '.' + 'b'.repeat(64) + '\n',
  ])('rejects invalid V2 token %j', (value) => {
    expect(splitTrustedToken(value)).toBeNull();
  });

  it('hashes the verifier deterministically', () => {
    expect(hashVerifier('abc')).toBe(hashVerifier('abc'));
    expect(hashVerifier('abc')).not.toBe(hashVerifier('abd'));
  });

  it('exposes a 30-day TTL in ms', () => {
    expect(TRUSTED_DEVICE_TTL_MS).toBe(30 * 24 * 60 * 60 * 1000);
  });
});

describe('verifierMatches', () => {
  it('accepts the right verifier and rejects a wrong one', () => {
    const { verifier, verifierHash } = mintTrustedToken();
    expect(verifierMatches(verifier, verifierHash)).toBe(true);
    expect(verifierMatches('deadbeef', verifierHash)).toBe(false);
  });
});

describe('trusted-device origin policy', () => {
  it.each([
    'https://ts6.example.com',
    'https://ts6.example.com:8443',
    'http://localhost:3000',
    'http://127.0.0.1:5173',
    'http://[::1]:5173',
  ])('allows the configured safe origin %s', (origin) => {
    expect(isTrustedDeviceOrigin(origin, origin)).toBe(true);
  });

  it.each([
    'http://192.168.1.10:3000',
    'http://10.10.20.10:3000',
    'http://ts6.example.com',
    'http://localhost.example.com',
    'ftp://localhost',
    'https://user:password@ts6.example.com',
    'https://ts6.example.com/path',
    'https://ts6.example.com?test=1',
    'invalid-url',
  ])('denies unsafe frontend configuration %s', (origin) => {
    expect(isTrustedDeviceOrigin(origin, origin)).toBe(false);
    expect(isTrustedDeviceOrigin(origin, undefined, true)).toBe(false);
  });

  it.each([
    undefined,
    null,
    'null',
    'http://ts6.example.com',
    'https://ts6.example.com:8443',
    'https://ts6.example.com.invalid',
    'https://foreign.example',
    'https://ts6.example.com https://foreign.example',
  ])('denies invalid POST origin %s', (origin) => {
    expect(isTrustedDeviceOrigin(
      'https://ts6.example.com',
      origin
    )).toBe(false);
  });

  it('allows missing Origin only for safe read-only peek requests', () => {
    expect(isTrustedDeviceOrigin(
      'https://ts6.example.com',
      undefined,
      true
    )).toBe(true);
  });

  it('rejects a foreign origin even for peek requests', () => {
    expect(isTrustedDeviceOrigin(
      'https://ts6.example.com',
      'https://foreign.example',
      true
    )).toBe(false);
  });
});
