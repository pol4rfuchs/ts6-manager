import { describe, it, expect, vi } from 'vitest';
import express, { type Response } from 'express';
import { createTrustedDevice, clearTrustedCookie, resolveTrustedCookie, rotateTrustedCookie, writeRotatedTrustedCookie } from './trusted-device-service.js';
import { mintTrustedToken, splitTrustedToken, hashVerifier, TRUSTED_COOKIE_NAME, TRUSTED_DEVICE_TTL_MS } from './trusted-device.js';

function fakePrisma(device: any) {
  return {
    trustedDevice: {
      findUnique: vi.fn().mockResolvedValue(device),
      delete: vi.fn().mockResolvedValue({}),
      update: vi.fn().mockResolvedValue({}),
    },
  };
}

describe('resolveTrustedCookie', () => {
  it('returns null for a missing or malformed cookie', async () => {
    const prisma = fakePrisma(null);
    expect(await resolveTrustedCookie(prisma, undefined)).toBeNull();
    expect(await resolveTrustedCookie(prisma, 'malformed')).toBeNull();
  });

  it('rejects legacy tokens before any database lookup', async () => {
    const selector = 'a'.repeat(32);
    const verifier = 'b'.repeat(64);
    const prisma = fakePrisma({
      id: 8,
      selector,
      verifierHash: hashVerifier(verifier),
      expiresAt: new Date(Date.now() + 60000),
      user: { id: 7, enabled: true },
    });

    expect(await resolveTrustedCookie(
      prisma, selector + '.' + verifier
    )).toBeNull();

    expect(prisma.trustedDevice.findUnique).not.toHaveBeenCalled();
    expect(prisma.trustedDevice.update).not.toHaveBeenCalled();
    expect(prisma.trustedDevice.delete).not.toHaveBeenCalled();
  });

  it('returns the user for a valid, unexpired token', async () => {
    const { selector, cookieValue, verifierHash } = mintTrustedToken();
    const user = { id: 7, username: 'alice', enabled: true };
    const prisma = fakePrisma({
      id: 1, selector, verifierHash,
      expiresAt: new Date(Date.now() + 1000), user,
    });
    const result = await resolveTrustedCookie(prisma, cookieValue);
    expect(result).toEqual(user);
    expect(prisma.trustedDevice.update).not.toHaveBeenCalled();
  });

  it('rejects an expired token without mutating storage', async () => {
    const { cookieValue, selector, verifierHash } = mintTrustedToken();
    const prisma = fakePrisma({
      id: 2, selector, verifierHash,
      expiresAt: new Date(Date.now() - 1000), user: { id: 1 },
    });
    expect(await resolveTrustedCookie(prisma, cookieValue)).toBeNull();
    expect(prisma.trustedDevice.delete).not.toHaveBeenCalled();
  });

  it('rejects a tampered verifier', async () => {
    const { selector, verifierHash } = mintTrustedToken();
    const prisma = fakePrisma({
      id: 3, selector, verifierHash,
      expiresAt: new Date(Date.now() + 1000), user: { id: 1 },
    });
    const tampered = `${selector}.${'0'.repeat(64)}`;
    expect(await resolveTrustedCookie(prisma, tampered)).toBeNull();
    expect(prisma.trustedDevice.delete).not.toHaveBeenCalled();
  });
});


// Use Express's actual cookie serialization, without opening a network port.
function captureCookieResponse() {
  const append = vi.fn();

  const res = Object.assign(Object.create(express.response), {
    req: {},
    append,
  }) as Response;

  return { res, append };
}

describe('trusted-device cookie security', () => {
  it('creates a cookie with explicit security attributes', async () => {
    const { res, append } = captureCookieResponse();
    const create = vi.fn().mockResolvedValue({});
    const prisma = { trustedDevice: { create } };

    const before = Date.now();

    await createTrustedDevice(
      prisma, res, 7, 'test-agent', '127.0.0.1'
    );

    expect(create).toHaveBeenCalledTimes(1);
    expect(append).toHaveBeenCalledTimes(1);

    const [headerName, header] = append.mock.calls[0];

    expect(headerName).toBe('Set-Cookie');

    expect(header).toMatch(
      /^ts6_trusted=v2_[a-f0-9]{32}\.[a-f0-9]{64};/
    );

    expect(header).toContain('; HttpOnly');
    expect(header).toContain('; Secure');
    expect(header).toContain('; SameSite=Lax');
    expect(header).toContain('; Path=/api/auth');
    expect(header).toContain('; Max-Age=2592000');
    expect(header).not.toContain('; Domain=');

    const value = header.split(';')[0]
      .slice(TRUSTED_COOKIE_NAME.length + 1);

    const token = splitTrustedToken(value);
    expect(token).not.toBeNull();

    const data = create.mock.calls[0][0].data;

    expect(data.userId).toBe(7);
    expect(data.selector).toBe(token!.selector);
    expect(data.verifierHash).toBe(hashVerifier(token!.verifier));
    expect(data.verifierHash).not.toBe(token!.verifier);
    expect(JSON.stringify(data)).not.toContain(token!.verifier);

    expect(Object.keys(data).sort()).toEqual([
      'expiresAt', 'ipAddress', 'selector',
      'userAgent', 'userId', 'verifierHash',
    ]);

    expect(data.expiresAt.getTime()).toBeGreaterThanOrEqual(
      before + TRUSTED_DEVICE_TTL_MS
    );

    expect(data.expiresAt.getTime()).toBeLessThanOrEqual(
      Date.now() + TRUSTED_DEVICE_TTL_MS
    );
  });

  it('clears the cookie using the same scope and security flags', () => {
    const { res, append } = captureCookieResponse();

    clearTrustedCookie(res);

    expect(append).toHaveBeenCalledTimes(1);

    const [headerName, header] = append.mock.calls[0];

    expect(headerName).toBe('Set-Cookie');
    expect(header).toMatch(/^ts6_trusted=;/);
    expect(header).toContain('; HttpOnly');
    expect(header).toContain('; Secure');
    expect(header).toContain('; SameSite=Lax');
    expect(header).toContain('; Path=/api/auth');
    expect(header).toContain('Expires=Thu, 01 Jan 1970');
    expect(header).not.toContain('; Domain=');
  });

  it('does not issue a cookie when persistence fails', async () => {
    const { res, append } = captureCookieResponse();

    const create = vi.fn().mockRejectedValue(
      new Error('Database unavailable')
    );

    await expect(
      createTrustedDevice(
        { trustedDevice: { create } },
        res, 7, undefined, undefined
      )
    ).rejects.toThrow('Database unavailable');

    expect(append).not.toHaveBeenCalled();
  });
});

describe('trusted-device V2 rotation', () => {
  function fixture(expiry = Date.now() + 60000) {
    const token = mintTrustedToken();

    const row = {
      id: 1,
      userId: 7,
      selector: token.selector,
      verifierHash: token.verifierHash,
      expiresAt: new Date(expiry),
      user: { id: 7, enabled: true },
    };

    // Model a conditional, atomic database update.
    const prisma = {
      trustedDevice: {
        findUnique: vi.fn(async () => ({ ...row })),
        updateMany: vi.fn(async ({ where, data }) => {
          if (
            row.id !== where.id ||
            row.userId !== where.userId ||
            row.selector !== where.selector ||
            row.verifierHash !== where.verifierHash ||
            row.expiresAt <= where.expiresAt.gt
          ) {
            return { count: 0 };
          }

          row.verifierHash = data.verifierHash;
          return { count: 1 };
        }),
        delete: vi.fn(),
      },
    };

    return { token, row, prisma };
  }

  it('rotates the verifier and rejects the previous credential', async () => {
    const { token, row, prisma } = fixture();
    const expiry = row.expiresAt.getTime();

    const next = await rotateTrustedCookie(prisma, token.cookieValue, 7);
    expect(next).not.toBeNull();

    const nextToken = splitTrustedToken(next!.cookieValue)!;

    expect(nextToken.selector).toBe(token.selector);
    expect(nextToken.verifier).not.toBe(token.verifier);
    expect(row.verifierHash).toBe(hashVerifier(nextToken.verifier));
    expect(next!.expiresAt.getTime()).toBe(expiry);

    expect(await resolveTrustedCookie(
      prisma, token.cookieValue
    )).toBeNull();

    expect(await resolveTrustedCookie(
      prisma, next!.cookieValue
    )).toEqual(row.user);

    expect(prisma.trustedDevice.delete).not.toHaveBeenCalled();
  });

  it('allows only one concurrent rotation of the same verifier', async () => {
    const { token, prisma } = fixture();

    const results = await Promise.all([
      rotateTrustedCookie(prisma, token.cookieValue, 7),
      rotateTrustedCookie(prisma, token.cookieValue, 7),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(results.filter(value => value === null)).toHaveLength(1);

    // Replaying the old token must not revoke the winner.
    expect(await rotateTrustedCookie(
      prisma, token.cookieValue, 7
    )).toBeNull();

    const winner = results.find(Boolean)!;

    expect(await resolveTrustedCookie(
      prisma, winner.cookieValue
    )).not.toBeNull();

    expect(prisma.trustedDevice.delete).not.toHaveBeenCalled();
  });

  it('rejects rotation for the wrong user', async () => {
    const { token, prisma } = fixture();

    expect(await rotateTrustedCookie(
      prisma, token.cookieValue, 999
    )).toBeNull();

    expect(prisma.trustedDevice.updateMany).not.toHaveBeenCalled();
  });

  it('rejects expired credentials', async () => {
    const { token, prisma } = fixture(Date.now() - 1000);

    expect(await rotateTrustedCookie(
      prisma, token.cookieValue, 7
    )).toBeNull();

    expect(prisma.trustedDevice.updateMany).not.toHaveBeenCalled();
  });

  it('rejects legacy credentials before database access', async () => {
    const { prisma } = fixture();
    const legacy = 'a'.repeat(32) + '.' + 'b'.repeat(64);

    expect(await rotateTrustedCookie(
      prisma, legacy, 7
    )).toBeNull();

    expect(prisma.trustedDevice.findUnique).not.toHaveBeenCalled();
  });

  it('rejects tampered verifiers without deleting the device', async () => {
    const { token, prisma } = fixture();

    const tampered = token.selector + '.' + '0'.repeat(64);

    expect(await rotateTrustedCookie(
      prisma, tampered, 7
    )).toBeNull();

    expect(prisma.trustedDevice.updateMany).not.toHaveBeenCalled();
    expect(prisma.trustedDevice.delete).not.toHaveBeenCalled();
  });

  it('does not renew the original cookie lifetime', () => {
    const { res, append } = captureCookieResponse();

    writeRotatedTrustedCookie(res, {
      cookieValue: mintTrustedToken().cookieValue,
      expiresAt: new Date(Date.now() + 60000),
    });

    const header = append.mock.calls[0][1] as string;
    const maxAge = Number(/Max-Age=(\d+)/.exec(header)?.[1]);

    expect(maxAge).toBeGreaterThan(0);
    expect(maxAge).toBeLessThanOrEqual(60);
    expect(header).toContain('; Secure');
    expect(header).toContain('; HttpOnly');
    expect(header).toContain('; SameSite=Lax');
    expect(header).toContain('; Path=/api/auth');
  });

  it('does not send an expired replacement cookie', () => {
    const { res, append } = captureCookieResponse();

    writeRotatedTrustedCookie(res, {
      cookieValue: mintTrustedToken().cookieValue,
      expiresAt: new Date(Date.now() - 1000),
    });

    expect(append).not.toHaveBeenCalled();
  });
});
