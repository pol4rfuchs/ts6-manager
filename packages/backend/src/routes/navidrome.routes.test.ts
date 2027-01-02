import { describe, it, expect, vi, afterEach } from 'vitest';
import express from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { AddressInfo } from 'net';
import { navidromeRoutes } from './navidrome.routes.js';
import { AppError } from '../middleware/error-handler.js';
import { encrypt } from '../utils/crypto.js';

// the connection test stubs the global fetch (Navidrome); the test's own requests must not use the stub
const realFetch = globalThis.fetch;

function makeApp(initial: any = {}) {
  const row: any = { id: 1, enabled: true, url: 'http://nd.example:4533', username: 'alice', password: encrypt('pw'), musicFolder: null, ...initial };
  const app = express();
  app.use(express.json());
  app.locals.prisma = {
    navidromeSettings: {
      findFirst: async () => row,
      create: async () => row,
      update: async ({ data }: any) => Object.assign(row, data),
    },
  };
  app.use((req: any, _res, next) => { req.user = { role: 'admin' }; next(); });
  app.use('/api/navidrome', navidromeRoutes);
  app.use((err: any, _req: any, res: any, _next: any) =>
    res.status(err instanceof AppError ? err.statusCode : 500).json({ error: err.message }));
  return { app, row };
}

async function call(app: express.Express, method: string, p: string, body?: unknown) {
  const server = app.listen(0);
  try {
    const { port } = server.address() as AddressInfo;
    const r = await realFetch(`http://127.0.0.1:${port}${p}`, {
      method,
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json().catch(() => null) };
  } finally {
    server.close();
  }
}

describe('navidrome settings: music folder', () => {
  it('saves a valid folder normalized and returns it, never the password', async () => {
    const { app, row } = makeApp();
    expect((await call(app, 'PUT', '/api/navidrome/settings', { musicFolder: ' /media/music/ ' })).status).toBe(200);
    expect(row.musicFolder).toBe('/media/music');
    const got = await call(app, 'GET', '/api/navidrome/settings');
    expect(got.body.musicFolder).toBe('/media/music');
    expect(got.body.hasPassword).toBe(true);
    expect(JSON.stringify(got.body)).not.toContain('pw');
  });
  it('an empty value switches the mode off', async () => {
    const { app, row } = makeApp({ musicFolder: '/media/music' });
    await call(app, 'PUT', '/api/navidrome/settings', { musicFolder: '' });
    expect(row.musicFolder).toBeNull();
  });
  it('leaves the folder alone when the field is not sent', async () => {
    const { app, row } = makeApp({ musicFolder: '/media/music' });
    await call(app, 'PUT', '/api/navidrome/settings', { enabled: true });
    expect(row.musicFolder).toBe('/media/music');
  });
  it('refuses relative paths, "..", and overlong values with 400 and a readable message', async () => {
    const { app, row } = makeApp();
    for (const musicFolder of ['media/music', '/media/../etc', '/' + 'a'.repeat(600), 42]) {
      const r = await call(app, 'PUT', '/api/navidrome/settings', { musicFolder });
      expect(r.status, String(musicFolder)).toBe(400);
      expect(r.body.error).toMatch(/Music folder/);
    }
    expect(row.musicFolder).toBeNull();
  });
});

describe('navidrome connection test reports the folder', () => {
  afterEach(() => vi.unstubAllGlobals());
  const okPing = () => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ 'subsonic-response': { status: 'ok', version: '1.16.1', serverVersion: '0.64.2' } }))));

  it('folderReadable is null when no folder is set', async () => {
    okPing();
    const { app } = makeApp();
    expect((await call(app, 'POST', '/api/navidrome/test', {})).body.folderReadable).toBeNull();
  });
  it('folderReadable is true for a readable folder and false for a missing one, without file names', async () => {
    okPing();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ts6-test-'));
    fs.writeFileSync(path.join(dir, 'secret-name.flac'), 'x');
    try {
      const yes = await call(makeApp({ musicFolder: dir }).app, 'POST', '/api/navidrome/test', {});
      expect(yes.body.folderReadable).toBe(true);
      expect(JSON.stringify(yes.body)).not.toContain('secret-name');
      const no = await call(makeApp({ musicFolder: path.join(dir, 'missing') }).app, 'POST', '/api/navidrome/test', {});
      expect(no.body.folderReadable).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Navidrome API-key settings', () => {
  const key = 'nds_' + 'a'.repeat(22);

  afterEach(() => vi.unstubAllGlobals());

  it('keeps existing installations in password mode', async () => {
    const { app } = makeApp();
    const result = await call(app, 'GET', '/api/navidrome/settings');

    expect(result.body.authMode).toBe('password');
    expect(result.body.hasPassword).toBe(true);
    expect(result.body.hasApiKey).toBe(false);
  });

  it('encrypts API key and clears inactive credentials', async () => {
    const { app, row } = makeApp();

    const saved = await call(app, 'PUT', '/api/navidrome/settings', {
      authMode: 'apiKey',
      url: 'https://music.example.test',
      apiKey: key,
    });

    expect(saved.status).toBe(200);
    expect(row.apiKey).toMatch(/^enc:/);
    expect(row.apiKey).not.toContain(key);
    expect(row.password).toBeNull();
    expect(row.username).toBeNull();

    const got = await call(app, 'GET', '/api/navidrome/settings');

    expect(got.body.authMode).toBe('apiKey');
    expect(got.body.hasApiKey).toBe(true);
    expect(got.body.hasPassword).toBe(false);
    expect(got.body.apiKey).toBeUndefined();
    expect(got.body.password).toBeUndefined();
    expect(JSON.stringify(got.body)).not.toContain(key);
  });

  it('rejects HTTP in API-key mode', async () => {
    const { app } = makeApp();

    const result = await call(app, 'PUT', '/api/navidrome/settings', {
      authMode: 'apiKey',
      url: 'http://music.example.test',
      apiKey: key,
    });

    expect(result.status).toBe(400);
  });

  it('rejects mixed credentials', async () => {
    const { app } = makeApp();

    const result = await call(app, 'PUT', '/api/navidrome/settings', {
      authMode: 'apiKey',
      url: 'https://music.example.test',
      apiKey: key,
      username: 'alice',
      password: 'legacy',
    });

    expect(result.status).toBe(400);
  });

  it('rejects unknown authentication modes', async () => {
    const { app } = makeApp();

    const result = await call(app, 'PUT', '/api/navidrome/settings', {
      authMode: 'unknown',
    });

    expect(result.status).toBe(400);
  });

  it('requires a new key when changing the upstream URL', async () => {
    const previous = encrypt(key);

    const { app, row } = makeApp({
      authMode: 'apiKey',
      url: 'https://music.example.test',
      apiKey: previous,
      username: null,
      password: null,
    });

    const rejected = await call(app, 'PUT', '/api/navidrome/settings', {
      url: 'https://other.example.test',
    });

    expect(rejected.status).toBe(400);
    expect(row.url).toBe('https://music.example.test');
    expect(row.apiKey).toBe(previous);
  });

  it('preserves encrypted key when only other settings change', async () => {
    const previous = encrypt(key);

    const { app, row } = makeApp({
      authMode: 'apiKey',
      url: 'https://music.example.test',
      apiKey: previous,
      username: null,
      password: null,
    });

    const result = await call(app, 'PUT', '/api/navidrome/settings', {
      enabled: false,
      musicFolder: '/media/music',
    });

    expect(result.status).toBe(200);
    expect(row.apiKey).toBe(previous);
    expect(row.enabled).toBe(false);
  });

  it('switching back requires password and removes the API key', async () => {
    const { app, row } = makeApp({
      authMode: 'apiKey',
      url: 'https://music.example.test',
      apiKey: encrypt(key),
      username: null,
      password: null,
    });

    const rejected = await call(app, 'PUT', '/api/navidrome/settings', {
      authMode: 'password',
    });

    expect(rejected.status).toBe(400);

    const saved = await call(app, 'PUT', '/api/navidrome/settings', {
      authMode: 'password',
      username: 'alice',
      password: 'new-password',
    });

    expect(saved.status).toBe(200);
    expect(row.apiKey).toBeNull();
    expect(row.password).toMatch(/^enc:/);
  });

  it('tests saved API-key authentication even when disabled', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      'subsonic-response': { status: 'ok', version: '1.16.1' },
    })));

    vi.stubGlobal('fetch', fetchMock);

    const { app } = makeApp({
      enabled: false,
      authMode: 'apiKey',
      url: 'https://music.example.test',
      apiKey: encrypt(key),
      username: null,
      password: null,
    });

    const result = await call(app, 'POST', '/api/navidrome/test', {});

    expect(result.status).toBe(200);

    const [url, init] = fetchMock.mock.calls[0] as unknown as
      [string, RequestInit];

    expect(url).not.toContain(key);
    expect(init.method).toBe('POST');
    expect((init.body as URLSearchParams).get('apiKey')).toBe(key);
  });
});
