import { describe, it, expect, vi } from 'vitest';
import express, { type Response } from 'express';
import { createTrustedDevice, clearTrustedCookie, resolveTrustedCookie } from './trusted-device-service.js';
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

  it('returns the user for a valid, unexpired token', async () => {
    const { selector, cookieValue, verifierHash } = mintTrustedToken();
    const user = { id: 7, username: 'alice', enabled: true };
    const prisma = fakePrisma({
      id: 1, selector, verifierHash,
      expiresAt: new Date(Date.now() + 1000), user,
    });
    const result = await resolveTrustedCookie(prisma, cookieValue);
    expect(result).toEqual(user);
    expect(prisma.trustedDevice.update).toHaveBeenCalled(); // lastUsedAt bumped
  });

  it('rejects and deletes an expired token', async () => {
    const { cookieValue, selector, verifierHash } = mintTrustedToken();
    const prisma = fakePrisma({
      id: 2, selector, verifierHash,
      expiresAt: new Date(Date.now() - 1000), user: { id: 1 },
    });
    expect(await resolveTrustedCookie(prisma, cookieValue)).toBeNull();
    expect(prisma.trustedDevice.delete).toHaveBeenCalled();
  });

  it('rejects a tampered verifier', async () => {
    const { selector, verifierHash } = mintTrustedToken();
    const prisma = fakePrisma({
      id: 3, selector, verifierHash,
      expiresAt: new Date(Date.now() + 1000), user: { id: 1 },
    });
    const tampered = `${selector}.${'0'.repeat(64)}`;
    expect(await resolveTrustedCookie(prisma, tampered)).toBeNull();
    expect(prisma.trustedDevice.delete).toHaveBeenCalled();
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
      /^ts6_trusted=[a-f0-9]{32}\.[a-f0-9]{64};/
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
