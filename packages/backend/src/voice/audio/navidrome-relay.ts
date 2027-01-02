import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { randomBytes } from 'node:crypto';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  prepareApiKeyDownloadRequest,
  type NavidromeApiKeyConfig,
} from './navidrome.js';

const MAX_RELAYS = 32;
const MAX_REQUESTS = 4;
const MAX_LIFETIME_MS = 24 * 60 * 60 * 1000;

let activeRelays = 0;

export interface NavidromeRelay {
  url: string;
  dispose(): void;
}

function fail(res: ServerResponse, status: number): void {
  if (res.destroyed) return;

  if (res.headersSent) {
    res.destroy();
    return;
  }

  res.statusCode = status;
  res.end();
}

function isAudioContentType(value: string): boolean {
  const mime = value.split(';')[0].trim().toLowerCase();

  return new Set([
    'application/octet-stream',
    'application/ogg',
    'audio/mpeg',
    'audio/mp3',
    'audio/flac',
    'audio/x-flac',
    'audio/wav',
    'audio/x-wav',
    'audio/wave',
    'audio/vnd.wave',
    'audio/ogg',
    'audio/opus',
    'audio/aac',
    'audio/mp4',
    'audio/x-m4a',
    'audio/m4a',
    'audio/x-ms-wma',
    'audio/aiff',
    'audio/x-aiff',
    'audio/webm',
    'audio/x-ape',
    'audio/x-wavpack',
  ]).has(mime);
}

function parseRange(value: string) {
  const match = /^bytes=(\d{1,15})-(\d{0,15})$/.exec(value);

  if (!match) return null;

  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : null;

  if (end !== null && end < start) return null;

  return { start, end };
}

export async function createNavidromeRelay(
  cfg: NavidromeApiKeyConfig,
  trackId: string
): Promise<NavidromeRelay> {
  const prepared = prepareApiKeyDownloadRequest(cfg, trackId);

  if (activeRelays >= MAX_RELAYS) {
    throw new Error('Navidrome relay limit reached');
  }

  activeRelays++;

  const token = randomBytes(32).toString('hex');
  const route = '/audio/' + token;
  const controllers = new Set<AbortController>();

  let authority = '';
  let disposed = false;
  let expiry: ReturnType<typeof setTimeout> | undefined;

  async function handle(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');

    if (
      disposed ||
      req.url !== route ||
      req.headers.host !== authority ||
      req.headers.origin !== undefined ||
      req.headers['sec-fetch-site'] !== undefined ||
      req.headers['sec-fetch-mode'] !== undefined
    ) {
      fail(res, 403);
      return;
    }

    if (req.method !== 'GET') {
      fail(res, 405);
      return;
    }

    if (controllers.size >= MAX_REQUESTS) {
      fail(res, 503);
      return;
    }

    const range = req.headers.range;
    const requested = range ? parseRange(range) : null;

    if (range && !requested) {
      fail(res, 416);
      return;
    }

    const controller = new AbortController();
    controllers.add(controller);

    const abort = () => controller.abort();
    res.once('close', abort);

    const timeout = setTimeout(
      abort,
      cfg.requestTimeoutMs ?? 15000
    );

    try {
      const headers = new Headers(prepared.init.headers);

      headers.set('Accept-Encoding', 'identity');

      if (range) {
        headers.set('Range', range);
      }

      const upstream = await fetch(prepared.url, {
        ...prepared.init,
        headers,
        signal: controller.signal,
        redirect: 'error',
      });

      // The timeout is for obtaining the response headers,
      // not for the complete track or a paused player.
      clearTimeout(timeout);

      if (upstream.status === 416) {
        fail(res, 416);
        return;
      }

      if (
        !upstream.body ||
        ![200, 206].includes(upstream.status)
      ) {
        fail(res, 502);
        return;
      }

      const encoding = upstream.headers.get('content-encoding');

      if (encoding && encoding.toLowerCase() !== 'identity') {
        fail(res, 502);
        return;
      }

      const contentType = upstream.headers.get('content-type');

      if (!contentType || !isAudioContentType(contentType)) {
        fail(res, 502);
        return;
      }

      const contentRange = upstream.headers.get('content-range');
      const contentLength = upstream.headers.get('content-length');

      if (contentLength && !/^\d{1,15}$/.test(contentLength)) {
        fail(res, 502);
        return;
      }

      if (upstream.status === 206) {
        const match = /^bytes (\d{1,15})-(\d{1,15})\/(\d{1,15})$/
          .exec(contentRange ?? '');

        if (!requested || !match) {
          fail(res, 502);
          return;
        }

        const start = Number(match[1]);
        const end = Number(match[2]);
        const total = Number(match[3]);

        if (
          start !== requested.start ||
          end < start ||
          end >= total ||
          end !== Math.min(requested.end ?? (total - 1), total - 1) ||
          !contentLength ||
          Number(contentLength) !== end - start + 1
        ) {
          fail(res, 502);
          return;
        }

        res.setHeader('Content-Range', contentRange!);
      } else {
        if (
          contentRange ||
          (requested && (
            requested.start !== 0 ||
            requested.end !== null
          ))
        ) {
          // Never pretend that an ignored range was honored.
          fail(res, 502);
          return;
        }
      }

      res.setHeader(
        'Content-Type',
        contentType.split(';')[0].trim().toLowerCase()
      );

      if (contentLength) {
        res.setHeader('Content-Length', contentLength);
      }

      if (
        upstream.status === 206 ||
        upstream.headers.get('accept-ranges') === 'bytes'
      ) {
        res.setHeader('Accept-Ranges', 'bytes');
      }

      res.statusCode = upstream.status;

      await pipeline(
        Readable.fromWeb(
          upstream.body as unknown as
            import('node:stream/web').ReadableStream<Uint8Array>
        ),
        res
      );
    } catch {
      // Do not expose upstream URL, response body or credentials.
      fail(res, 502);
    } finally {
      clearTimeout(timeout);
      res.removeListener('close', abort);
      controller.abort();
      controllers.delete(controller);
    }
  }

  const server = createServer({
    headersTimeout: 10000,
    requestTimeout: 15000,
    keepAliveTimeout: 1000,
    maxHeaderSize: 8192,
  }, (req, res) => {
    void handle(req, res).catch(() => fail(res, 502));
  });

  server.maxConnections = 8;

  server.on('upgrade', (_req, socket) => socket.destroy());
  server.on('connect', (_req, socket) => socket.destroy());

  function dispose(): void {
    if (disposed) return;

    disposed = true;

    if (expiry) clearTimeout(expiry);

    for (const controller of controllers) {
      controller.abort();
    }

    controllers.clear();

    server.close();
    server.closeAllConnections();

    activeRelays--;
  }

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);

      server.listen({
        host: '127.0.0.1',
        port: 0,
        exclusive: true,
      }, () => {
        server.removeListener('error', reject);
        server.on('error', dispose);
        resolve();
      });
    });

    const address = server.address();

    if (!address || typeof address === 'string') {
      throw new Error('Invalid relay listener');
    }

    authority = '127.0.0.1:' + address.port;

    expiry = setTimeout(dispose, MAX_LIFETIME_MS);
    expiry.unref();

    return {
      url: 'http://' + authority + route,
      dispose,
    };
  } catch {
    dispose();
    throw new Error('Navidrome relay could not be started');
  }
}
