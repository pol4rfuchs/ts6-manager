import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import bcrypt from 'bcryptjs';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { PrismaClient } from '../../generated/prisma/index.js';
import { authRoutes } from '../routes/auth.routes.js';
import { errorHandler } from '../middleware/error-handler.js';
import { config } from '../config.js';
import {
  mintTrustedToken,
  splitTrustedToken,
  hashVerifier,
  TRUSTED_COOKIE_NAME,
} from './trusted-device.js';

let root: string | undefined;
let prisma: PrismaClient;
let server: Server | undefined;
let baseUrl: string;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'foxlab-trusted-sqlite-'));

  const schema = fs.readFileSync(
    fileURLToPath(new URL('../../prisma/schema.prisma', import.meta.url)),
    'utf8'
  );

  const datasource = 'env("DATABASE_URL")';

  if (schema.split(datasource).length !== 2) {
    throw new Error('Unexpected Prisma datasource');
  }

  // Force a disposable database in the temporary directory.
  // Never run db push against a repository or production database.
  const testSchema = schema.replace(
    datasource,
    '"file:./trusted-device-test.db"'
  );

  const schemaFile = path.join(root, 'schema.prisma');
  fs.writeFileSync(schemaFile, testSchema);

  const databaseUrl =
    'file:' + path.join(root, 'trusted-device-test.db').replace(/\\/g, '/');

  const require = createRequire(import.meta.url);
  const cli = require.resolve('prisma/build/index.js');

  execFileSync(
    process.execPath,
    [cli, 'db', 'push', '--schema', schemaFile, '--skip-generate'],
    {
      cwd: root,
      env: { ...process.env, DATABASE_URL: databaseUrl },
      stdio: 'pipe',
      timeout: 60000,
    }
  );

  prisma = new PrismaClient({
    datasources: { db: { url: databaseUrl } },
  });

  await prisma.$connect();

  const app = express();

  app.use(express.json());
  app.locals.prisma = prisma;
  app.use('/api/auth', authRoutes);
  app.use(errorHandler);

  server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const address = server.address() as AddressInfo;

  baseUrl = 'http://127.0.0.1:' + address.port + '/api/auth';
}, 90000);

afterAll(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) => {
      server!.close(error => error ? reject(error) : resolve());
    });
  }

  if (prisma) await prisma.$disconnect();

  if (root) fs.rmSync(root, { recursive: true, force: true });
});

async function fixture(name: string) {
  const user = await prisma.user.create({
    data: {
      username: name,
      displayName: name,
      enabled: true,
    },
  });

  const token = mintTrustedToken();

  const device = await prisma.trustedDevice.create({
    data: {
      userId: user.id,
      selector: token.selector,
      verifierHash: token.verifierHash,
      expiresAt: new Date(Date.now() + 600000),
    },
  });

  return { user, token, device };
}

async function request(
  endpoint: string,
  cookieValue: string,
  method = 'POST',
  origin: string | null = config.frontendUrl,
  accessToken?: string
) {
  const response = await fetch(baseUrl + endpoint, {
    method,
    headers: {
      Cookie: TRUSTED_COOKIE_NAME + '=' + cookieValue,
      ...(origin === null ? {} : { Origin: origin }),
      ...(accessToken ? { Authorization: 'Bearer ' + accessToken } : {}),
      'Content-Type': 'application/json',
    },
    ...(method === 'POST' ? { body: '{}' } : {}),
  });

  return {
    status: response.status,
    cookie: response.headers.get('set-cookie'),
    body: response.status === 204 ? null : await response.json(),
  };
}

function replacementValue(header: string | null): string {
  expect(header).not.toBeNull();

  const value = header!.split(';')[0]
    .slice(TRUSTED_COOKIE_NAME.length + 1);

  expect(splitTrustedToken(value)).not.toBeNull();

  return value;
}

describe('Trusted Device V2 SQLite integration', () => {
  it('rejects a persisted legacy credential', async () => {
    const { user } = await fixture('legacy-user');
    const selector = 'a'.repeat(32);
    const verifier = 'b'.repeat(64);

    await prisma.trustedDevice.create({
      data: {
        userId: user.id,
        selector,
        verifierHash: hashVerifier(verifier),
        expiresAt: new Date(Date.now() + 600000),
      },
    });

    const response = await request(
      '/trusted/session',
      selector + '.' + verifier
    );

    expect(response.status).toBe(401);
    expect(response.cookie).toBeNull();

    expect(await prisma.refreshToken.count({
      where: { userId: user.id },
    })).toBe(0);
  });

  it('recognises a device without rotating it', async () => {
    const { device, token, user } = await fixture('peek-user');

    const response = await request(
      '/trusted/peek',
      token.cookieValue,
      'GET'
    );

    expect(response.status).toBe(200);
    expect(response.body.trusted).toBe(true);
    expect(response.cookie).toBeNull();

    const after = await prisma.trustedDevice.findUniqueOrThrow({
      where: { id: device.id },
    });

    expect(after.verifierHash).toBe(device.verifierHash);
    expect(after.lastUsedAt).toEqual(device.lastUsedAt);

    expect(await prisma.refreshToken.count({
      where: { userId: user.id },
    })).toBe(0);
  });

  it('rotates on login and rejects the previous token', async () => {
    const { device, token, user } = await fixture('rotation-user');

    const first = await request('/trusted/session', token.cookieValue);

    expect(first.status).toBe(200);
    expect(first.body.accessToken).toBeTruthy();

    const next = replacementValue(first.cookie);
    const split = splitTrustedToken(next)!;

    expect(split.selector).toBe(token.selector);
    expect(split.verifier).not.toBe(token.verifier);

    const after = await prisma.trustedDevice.findUniqueOrThrow({
      where: { id: device.id },
    });

    expect(after.verifierHash).toBe(hashVerifier(split.verifier));
    expect(after.expiresAt).toEqual(device.expiresAt);

    const replay = await request(
      '/trusted/session',
      token.cookieValue
    );

    expect(replay.status).toBe(401);
    expect(replay.cookie).toBeNull();

    const peek = await request('/trusted/peek', next, 'GET');

    expect(peek.body.trusted).toBe(true);

    expect(await prisma.refreshToken.count({
      where: { userId: user.id },
    })).toBe(1);
  });

  it('allows exactly one concurrent session exchange', async () => {
    const { token, user } = await fixture('concurrent-user');

    const results = await Promise.all([
      request('/trusted/session', token.cookieValue),
      request('/trusted/session', token.cookieValue),
    ]);

    const winners = results.filter(result => result.status === 200);

    expect(winners).toHaveLength(1);

    const loser = results.find(result => result.status !== 200)!;

    expect([401, 503]).toContain(loser.status);
    expect(loser.cookie).toBeNull();

    const next = replacementValue(winners[0].cookie);

    const peek = await request('/trusted/peek', next, 'GET');

    expect(peek.body.trusted).toBe(true);

    expect(await prisma.refreshToken.count({
      where: { userId: user.id },
    })).toBe(1);
  }, 30000);

  it('rolls back rotation if session creation fails', async () => {
    const { device, token, user } = await fixture('rollback-user');

    // Deliberately fail only in the isolated test database.
    await prisma.$executeRaw`
      CREATE TRIGGER foxlab_test_fail_refresh
      BEFORE INSERT ON "RefreshToken"
      BEGIN
        SELECT RAISE(ABORT, 'FoxLab intentional test failure');
      END
    `;

    try {
      const response = await request(
        '/trusted/session', token.cookieValue
      );

      expect(response.status).toBe(500);
      expect(response.cookie).toBeNull();

      const after = await prisma.trustedDevice.findUniqueOrThrow({
        where: { id: device.id },
      });

      expect(after.verifierHash).toBe(device.verifierHash);
      expect(after.lastUsedAt).toEqual(device.lastUsedAt);

      expect(await prisma.refreshToken.count({
        where: { userId: user.id },
      })).toBe(0);
    } finally {
      await prisma.$executeRaw`
        DROP TRIGGER foxlab_test_fail_refresh
      `;
    }

    // The original token must remain usable after rollback.
    const retry = await request(
      '/trusted/session',
      token.cookieValue
    );

    expect(retry.status).toBe(200);
  });
});

describe('Trusted Device V2 origin integration', () => {
  it.each([
    null,
    'null',
    'https://foreign.example',
  ])('rejects an invalid session origin without consuming the token', async (origin) => {
    const { user, device, token } = await fixture(
      'origin-' + (origin === null ? 'missing' : origin)
    );

    const response = await request(
      '/trusted/session',
      token.cookieValue,
      'POST',
      origin
    );

    expect(response.status).toBe(403);
    expect(response.cookie).toBeNull();

    const after = await prisma.trustedDevice.findUniqueOrThrow({
      where: { id: device.id },
    });

    expect(after.verifierHash).toBe(device.verifierHash);
    expect(after.lastUsedAt).toEqual(device.lastUsedAt);

    expect(await prisma.refreshToken.count({
      where: { userId: user.id },
    })).toBe(0);
  });

  it('rejects a foreign peek origin without changing the device', async () => {
    const { device, token } = await fixture('foreign-peek-user');

    const response = await request(
      '/trusted/peek',
      token.cookieValue,
      'GET',
      'https://foreign.example'
    );

    expect(response.status).toBe(200);
    expect(response.body.trusted).toBe(false);
    expect(response.cookie).toBeNull();

    const after = await prisma.trustedDevice.findUniqueOrThrow({
      where: { id: device.id },
    });

    expect(after.verifierHash).toBe(device.verifierHash);
    expect(after.lastUsedAt).toEqual(device.lastUsedAt);
  });
});

describe('Trusted Device V2 login issuance', () => {
  it.each([
    { name: 'allowed', origin: config.frontendUrl, expected: true },
    { name: 'missing', origin: null, expected: false },
    { name: 'foreign', origin: 'https://foreign.example', expected: false },
  ])('preserves password login with $name origin', async ({
    name, origin, expected
  }) => {
    const password = 'FoxLab-test-password-2027';

    const user = await prisma.user.create({
      data: {
        username: 'issuance-' + name,
        displayName: 'Issuance test',
        enabled: true,
        passwordHash: await bcrypt.hash(password, 4),
      },
    });

    const response = await fetch(baseUrl + '/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(origin === null ? {} : { Origin: origin }),
      },
      body: JSON.stringify({
        username: user.username,
        password,
        trustDevice: true,
      }),
    });

    expect(response.status).toBe(200);

    const body = await response.json();
    expect(body.accessToken).toBeTruthy();

    const cookie = response.headers.get('set-cookie');

    const devices = await prisma.trustedDevice.findMany({
      where: { userId: user.id },
    });

    if (expected) {
      expect(devices).toHaveLength(1);
      expect(cookie).toContain('; Secure');
      expect(cookie).toContain('; HttpOnly');

      const token = splitTrustedToken(replacementValue(cookie))!;

      expect(devices[0].selector).toBe(token.selector);
      expect(devices[0].verifierHash).toBe(hashVerifier(token.verifier));
    } else {
      expect(cookie).toBeNull();
      expect(devices).toHaveLength(0);
    }
  });
});

describe('Trusted Device cookie authentication scope', () => {
  it('does not authorize protected routes using only a trusted cookie', async () => {
    const { user, token, device } = await fixture('cookie-scope-user');

    for (const [endpoint, method] of [
      ['/me', 'GET'],
      ['/trusted', 'GET'],
      ['/trusted', 'DELETE'],
      ['/trusted/' + device.id, 'DELETE'],
    ]) {
      const response = await request(endpoint, token.cookieValue, method);
      expect(response.status).toBe(401);
      expect(response.cookie).toBeNull();
    }

    expect(await prisma.trustedDevice.findUnique({
      where: { id: device.id },
    })).not.toBeNull();

    expect(await prisma.refreshToken.count({
      where: { userId: user.id },
    })).toBe(0);
  });
});

describe('Trusted Device management compatibility', () => {
  it('lists and revokes the current device using Bearer authorization', async () => {
    const { token, device } = await fixture('management-scope-user');

    const login = await request('/trusted/session', token.cookieValue);

    expect(login.status).toBe(200);
    expect(login.body.accessToken).toBeTruthy();

    const rotated = replacementValue(login.cookie);
    const accessToken = login.body.accessToken;

    const list = await request(
      '/trusted',
      rotated,
      'GET',
      config.frontendUrl,
      accessToken
    );

    expect(list.status).toBe(200);

    expect(list.body.devices).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: device.id,
        current: true,
      }),
    ]));

    const revoked = await request(
      '/trusted/' + device.id,
      rotated,
      'DELETE',
      config.frontendUrl,
      accessToken
    );

    expect(revoked.status).toBe(204);
    expect(revoked.cookie).toContain(TRUSTED_COOKIE_NAME + '=');

    expect(await prisma.trustedDevice.findUnique({
      where: { id: device.id },
    })).toBeNull();

    const peek = await request('/trusted/peek', rotated, 'GET');

    expect(peek.body.trusted).toBe(false);
  });
});
