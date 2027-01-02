import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import express from 'express';
import bcrypt from 'bcryptjs';
import { createServer, type Server } from 'node:http';
import type { RawData } from 'ws';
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
  splitTrustedToken,
  hashVerifier,
  TRUSTED_COOKIE_NAME,
} from './trusted-device.js';

let root: string | undefined;
let prisma: PrismaClient;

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
}, 90000);

afterAll(async () => {
  try {
    if (prisma) await prisma.$disconnect();
  } finally {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  }
});

describe('FoxLab browser security audit', () => {
  it('isolated browser transport', async () => {
    const { spawn } = await import('node:child_process');
    const { createServer: createTlsServer } = await import('node:https');
    const { X509Certificate, createHash } = await import('node:crypto');
    const { default: WebSocket } = await import('ws');

    const executable = process.env.FOXLAB_CHROME;
    if (!executable) throw new Error('FOXLAB_CHROME missing');

    const lab = fs.mkdtempSync(path.join(os.tmpdir(), 'foxlab-chrome-'));
    const originalOrigin = config.frontendUrl;
    const servers: Server[] = [];
    let chrome: ReturnType<typeof spawn> | undefined;
    let socket: InstanceType<typeof WebSocket> | undefined;
    type BrowserCookie = { name: string; value: string; secure: boolean; httpOnly: boolean; sameSite?: string; path: string };
    type DebugTarget = { type: string; webSocketDebuggerUrl?: string };
    type CdpResponse = { id?: number; result?: unknown; error?: unknown };
    type EvaluationResult<T> = { result: { value: T }; exceptionDetails?: unknown };

    const delay = (ms: number) =>
      new Promise(resolve => setTimeout(resolve, ms));

    async function listen(server: Server) {
      servers.push(server);
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      return (server.address() as AddressInfo).port;
    }

    try {
      const keyFile = path.join(lab, 'key.pem');
      const certFile = path.join(lab, 'cert.pem');

      execFileSync('openssl', [
        'req', '-x509', '-newkey', 'rsa:2048',
        '-nodes', '-days', '1',
        '-subj', '/CN=ts6-audit.test',
        '-addext', 'subjectAltName=DNS:ts6-audit.test',
        '-keyout', keyFile, '-out', certFile,
      ], { stdio: 'pipe', timeout: 30000 });

      const key = fs.readFileSync(keyFile);
      const cert = fs.readFileSync(certFile);

      const fingerprint = createHash('sha256')
        .update(new X509Certificate(cert).publicKey.export({
          type: 'spki', format: 'der',
        }))
        .digest('base64');

      const app = express();
      app.locals.prisma = prisma;
      app.use(express.json());

      const observations: {
        path: string;
        cookiePresent: boolean;
        status: number;
      }[] = [];

      app.use((req, res, next) => {
        const cookiePresent = Boolean(
          req.headers.cookie?.split(';').some(
            value => value.trim().startsWith(TRUSTED_COOKIE_NAME + '=')
          )
        );
        const requestPath = req.path;
        res.on('finish', () => {
          observations.push({
            path: requestPath,
            cookiePresent,
            status: res.statusCode,
          });
        });
        next();
      });

      app.get('/api/auth/lab-page', (_req, res) => {
        res.type('html').send('<!doctype html><title>FoxLab audit</title>');
      });

      app.use('/api/auth', authRoutes);
      app.use(errorHandler);

      const tlsPort = await listen(createTlsServer({ key, cert }, app));
      const foreignPort = await listen(createTlsServer({ key, cert }, app));
      const httpPort = await listen(createServer(app));

      const secure = 'https://ts6-audit.test:' + tlsPort;
      const foreign = 'https://ts6-audit.test:' + foreignPort;
      const insecure = 'http://ts6-audit.test:' + httpPort;
      const local = 'http://127.0.0.1:' + httpPort;
      const page = '/api/auth/lab-page';
      const profile = path.join(lab, 'profile');

      chrome = spawn(executable, [
        '--headless',
        '--disable-background-networking',
        '--no-first-run',
        '--no-proxy-server',
        '--remote-debugging-address=127.0.0.1',
        '--remote-debugging-port=0',
        '--user-data-dir=' + profile,
        '--host-resolver-rules=MAP ts6-audit.test 127.0.0.1',
        '--ignore-certificate-errors-spki-list=' + fingerprint,
        'about:blank',
      ], { stdio: 'ignore' });

      // Require Chrome's sandbox; never silently retry with --no-sandbox.
      let launchFailed = false;
      chrome.on('error', () => { launchFailed = true; });

      const portFile = path.join(profile, 'DevToolsActivePort');

      for (let i = 0; i < 200 && !fs.existsSync(portFile); i++) {
        if (launchFailed || chrome.exitCode !== null || chrome.signalCode !== null) {
          throw new Error('Chrome startup failed');
        }
        await delay(100);
      }

      if (!fs.existsSync(portFile)) {
        throw new Error('Chrome debugging endpoint unavailable');
      }

      const debugPort = Number(
        fs.readFileSync(portFile, 'utf8').split('\n')[0]
      );
      if (!Number.isInteger(debugPort) || debugPort < 1 || debugPort > 65535) {
        throw new Error('Invalid Chrome debugging port');
      }

      const targets = await (
        await fetch('http://127.0.0.1:' + debugPort + '/json/list', { signal: AbortSignal.timeout(10000) })
      ).json() as DebugTarget[];

      const target = targets.find(item => item.type === 'page');
      if (!target?.webSocketDebuggerUrl) throw new Error('Browser page unavailable');
      const debugUrl = new URL(target.webSocketDebuggerUrl);
      if (debugUrl.protocol !== 'ws:' || debugUrl.hostname !== '127.0.0.1' || Number(debugUrl.port) !== debugPort) {
        throw new Error('Unexpected non-loopback debugging endpoint');
      }

      socket = new WebSocket(debugUrl, { handshakeTimeout: 10000 });
      // A late socket error during teardown must not become an unhandled event.
      socket.on('error', () => { /* pending CDP commands have their own timeouts */ });
      await once(socket, 'open');

      let sequence = 0;

      async function cdp<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
        const id = ++sequence;
        const connection = socket!;

        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            connection.off('message', receive);
            reject(new Error('CDP timeout: ' + method));
          }, 15000);

          function receive(data: RawData) {
            const message = JSON.parse(String(data)) as CdpResponse;
            if (message.id !== id) return;

            clearTimeout(timer);
            connection.off('message', receive);

            if (message.error) {
              reject(new Error('CDP command failed: ' + method));
            } else {
              resolve(message.result as T);
            }
          }

          connection.on('message', receive);
          connection.send(JSON.stringify({ id, method, params }));
        });
      }

      async function evaluate<T = unknown>(expression: string): Promise<T> {
        const result = await cdp<EvaluationResult<T>>('Runtime.evaluate', {
          expression,
          awaitPromise: true,
          returnByValue: true,
        });

        if (result.exceptionDetails) {
          throw new Error('Browser evaluation failed');
        }

        return result.result.value;
      }

      async function navigate(origin: string) {
        const url = origin + page;
        const result = await cdp<{ errorText?: string }>('Page.navigate', { url });
        if (result.errorText) throw new Error('Navigation failed');

        for (let i = 0; i < 100; i++) {
          try {
            if (await evaluate(
              'location.href === ' + JSON.stringify(url) +
              ' && document.readyState === "complete"'
            )) return;
          } catch {
            // Navigation can briefly replace the execution context.
          }
          await delay(100);
        }

        throw new Error('Navigation timeout');
      }

      async function cookies(origin: string) {
        const result = await cdp<{ cookies: BrowserCookie[] }>('Network.getCookies', {
          urls: [origin + page],
        });

        return result.cookies.filter(
          cookie => cookie.name === TRUSTED_COOKIE_NAME
        );
      }

      async function makeUser(name: string) {
        return prisma.user.create({
          data: {
            username: name,
            displayName: name,
            enabled: true,
            passwordHash: await bcrypt.hash('FoxLab-browser-test-only', 4),
          },
        });
      }

      async function login(username: string) {
        return evaluate(
          'fetch("/api/auth/login", {' +
          'method:"POST",headers:{"Content-Type":"application/json"},' +
          'body:JSON.stringify(' + JSON.stringify({
            username,
            password: 'FoxLab-browser-test-only',
            trustDevice: true,
          }) + ')}).then(r=>r.status)'
        );
      }

      async function peek() {
        return evaluate(
          'fetch("/api/auth/trusted/peek").then(r=>r.json()).then(b=>b.trusted)'
        );
      }

      await cdp('Page.enable');
      await cdp('Network.enable');

      config.frontendUrl = secure;

      const user = await makeUser('browser-https');
      await navigate(secure);
      expect(await evaluate('window.isSecureContext')).toBe(true);
      expect(await login(user.username)).toBe(200);

      const issued = await cookies(secure);
      expect(issued.length).toBe(1);
      expect(issued[0].secure).toBe(true);
      expect(issued[0].httpOnly).toBe(true);
      expect(issued[0].sameSite).toBe('Lax');
      expect(issued[0].path).toBe('/api/auth');

      expect(await evaluate(
        'document.cookie.includes(' +
        JSON.stringify(TRUSTED_COOKIE_NAME + '=') + ')'
      )).toBe(false);

      expect(await peek()).toBe(true);
      console.log('PASS - HTTPS issuance and HttpOnly');

      const session = await evaluate<{ status: number; body: { accessToken?: string } }>(
        'fetch("/api/auth/trusted/session",{' +
        'method:"POST",headers:{"Content-Type":"application/json"},body:"{}"' +
        '}).then(async r=>({status:r.status,body:await r.json()}))'
      );

      expect(session.status).toBe(200);
      expect(Boolean(session.body.accessToken)).toBe(true);

      const rotated = await cookies(secure);
      expect(rotated.length).toBe(1);
      expect(rotated[0].value !== issued[0].value).toBe(true);

      const device = await prisma.trustedDevice.findFirstOrThrow({
        where: { userId: user.id },
      });

      expect(
        device.verifierHash ===
        hashVerifier(splitTrustedToken(rotated[0].value)!.verifier)
      ).toBe(true);

      console.log('PASS - Browser token rotation');

      await navigate(foreign);

      const beforeForeign = observations.length;
      await evaluate(
        'fetch(' + JSON.stringify(secure + '/api/auth/trusted/session') +
        ',{method:"POST",mode:"no-cors",credentials:"include",body:""})' +
        '.then(()=>true)'
      );

      const denied = observations.slice(beforeForeign).filter(
        entry => entry.path === '/api/auth/trusted/session'
      ).at(-1);

      expect(denied?.cookiePresent).toBe(true);
      expect(denied?.status).toBe(403);

      const unchanged = await prisma.trustedDevice.findUniqueOrThrow({
        where: { id: device.id },
      });

      expect(unchanged.verifierHash === device.verifierHash).toBe(true);
      console.log('PASS - Foreign Origin denied without rotation');

      config.frontendUrl = insecure;

      await navigate(insecure);
      expect(await evaluate('window.isSecureContext')).toBe(false);
      expect(await peek()).toBe(false);

      const plain = observations.filter(
        entry => entry.path === '/api/auth/trusted/peek'
      ).at(-1);

      expect(plain?.cookiePresent).toBe(false);

      const httpUser = await makeUser('browser-http');
      expect(await login(httpUser.username)).toBe(200);

      expect(await prisma.trustedDevice.count({
        where: { userId: httpUser.id },
      })).toBe(0);

      console.log('PASS - Non-loopback HTTP denied');

      config.frontendUrl = secure;
      await navigate(secure);

      const revokeStatus = await evaluate(
        'fetch("/api/auth/trusted/' + device.id + '",{' +
        'method:"DELETE",headers:{Authorization:' +
        JSON.stringify('Bearer ' + session.body.accessToken) +
        '}}).then(r=>r.status)'
      );

      expect(revokeStatus).toBe(204);
      expect((await cookies(secure)).length).toBe(0);
      expect(await peek()).toBe(false);

      console.log('PASS - Browser device revocation');

      config.frontendUrl = local;

      const localUser = await makeUser('browser-local');
      await navigate(local);

      expect(await evaluate('window.isSecureContext')).toBe(true);
      expect(await login(localUser.username)).toBe(200);
      expect((await cookies(local)).length).toBe(1);
      expect(await peek()).toBe(true);

      console.log('PASS - HTTP loopback compatibility');
      console.log('FOXLAB BROWSER SECURITY AUDIT PASSED');
    } finally {
      config.frontendUrl = originalOrigin;
      socket?.terminate();

      if (chrome && chrome.exitCode === null && chrome.signalCode === null) {
        chrome.kill('SIGTERM');
        for (let i = 0; i < 30 && chrome.exitCode === null &&
             chrome.signalCode === null; i++) {
          await delay(100);
        }
        if (chrome.exitCode === null && chrome.signalCode === null) {
          chrome.kill('SIGKILL');
          for (let i = 0; i < 30 && chrome.exitCode === null && chrome.signalCode === null; i++) {
            await delay(100);
          }
        }
      }

      for (const server of servers) {
        await new Promise<void>(resolve => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
      }

      fs.rmSync(lab, { recursive: true, force: true });
    }
  }, 120000);
});
