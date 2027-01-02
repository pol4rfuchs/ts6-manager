import { test } from 'vitest';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { createNavidromeRelay } from './navidrome-relay.js';
import type { NavidromeApiKeyConfig } from './navidrome.js';

const key = 'nds_' + 'a'.repeat(22);

const cfg: NavidromeApiKeyConfig = {
  authMode: 'apiKey',
  url: 'https://music.example.test/nd',
  apiKey: key,
};

const fixture = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);

function audioResponse(
  status = 200,
  extra: Record<string, string> = {}
): Response {
  return new Response(fixture, {
    status,
    headers: {
      'Content-Type': 'audio/flac',
      'Content-Length': String(fixture.length),
      ...extra,
    },
  });
}

function local(
  url: string,
  headers: Record<string, string> = {},
  method = 'GET'
): Promise<{
  status: number;
  body: Buffer;
  headers: Record<string, unknown>;
}> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers, agent: false }, res => {
      const chunks: Buffer[] = [];

      res.on('data', chunk => chunks.push(Buffer.from(chunk)));
      res.once('error', reject);
      res.once('end', () => resolve({
        status: res.statusCode ?? 0,
        body: Buffer.concat(chunks),
        headers: res.headers,
      }));
    });

    req.setTimeout(4000, () => {
      req.destroy(new Error('Local test request timed out'));
    });

    req.once('error', reject);
    req.end();
  });
}

async function withRelay(
  mock: typeof fetch,
  fn: (url: string, dispose: () => void) => Promise<void>,
  config = cfg
): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = mock;

  try {
    const relay = await createNavidromeRelay(config, 'track-1');

    try {
      await fn(relay.url, relay.dispose);
    } finally {
      relay.dispose();
    }
  } finally {
    globalThis.fetch = original;
  }
}

test('loopback relay delivers audio and keeps API key out of URLs', async () => {
  let calls = 0;

  await withRelay(async (input, init) => {
    calls++;

    assert.equal(
      String(input),
      'https://music.example.test/nd/rest/download'
    );

    assert.equal(init?.method, 'POST');
    assert.equal(init?.redirect, 'error');
    assert.ok(!String(input).includes(key));

    const body = init?.body as URLSearchParams;

    assert.equal(body.get('apiKey'), key);
    assert.equal(body.get('id'), 'track-1');

    for (const name of ['u', 'p', 't', 's']) {
      assert.equal(body.has(name), false);
    }

    assert.equal(
      new Headers(init?.headers).get('accept-encoding'),
      'identity'
    );

    return audioResponse();
  }, async url => {
    const parsed = new URL(url);

    assert.equal(parsed.hostname, '127.0.0.1');
    assert.match(parsed.pathname, /^\/audio\/[a-f0-9]{64}$/);
    assert.equal(parsed.search, '');
    assert.ok(!url.includes(key));

    const result = await local(url);

    assert.equal(result.status, 200);
    assert.deepEqual(result.body, Buffer.from(fixture));
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.equal(calls, 1);
  });
});

test('wrong access token is rejected before upstream access', async () => {
  let calls = 0;

  await withRelay(async () => {
    calls++;
    return audioResponse();
  }, async url => {
    const wrong = new URL(url);
    wrong.pathname = '/audio/' + '0'.repeat(64);

    assert.equal((await local(wrong.href)).status, 403);
    assert.equal(calls, 0);
  });
});

test('foreign Host header is rejected', async () => {
  let calls = 0;

  await withRelay(async () => {
    calls++;
    return audioResponse();
  }, async url => {
    const result = await local(url, {
      Host: 'foreign.example.test',
    });

    assert.equal(result.status, 403);
    assert.equal(calls, 0);
  });
});

test('browser Origin and Fetch Metadata are rejected', async () => {
  let calls = 0;

  await withRelay(async () => {
    calls++;
    return audioResponse();
  }, async url => {
    for (const headers of [
      { Origin: 'https://foreign.example.test' },
      { 'Sec-Fetch-Site': 'cross-site' },
      { 'Sec-Fetch-Mode': 'no-cors' },
    ]) {
      assert.equal(
        (await local(url, headers as Record<string, string>)).status,
        403
      );
    }

    assert.equal(calls, 0);
  });
});

test('unsupported methods and malformed ranges are rejected', async () => {
  let calls = 0;

  await withRelay(async () => {
    calls++;
    return audioResponse();
  }, async url => {
    assert.equal((await local(url, {}, 'POST')).status, 405);

    for (const range of [
      'bytes=8-2',
      'bytes=0-1,4-5',
      'bytes=-5',
      'invalid',
    ]) {
      assert.equal(
        (await local(url, { Range: range })).status,
        416
      );
    }

    assert.equal(calls, 0);
  });
});

test('valid Range request and Content-Range are preserved', async () => {
  await withRelay(async (_input, init) => {
    assert.equal(
      new Headers(init?.headers).get('range'),
      'bytes=2-5'
    );

    return new Response(fixture.slice(2, 6), {
      status: 206,
      headers: {
        'Content-Type': 'audio/flac',
        'Content-Length': '4',
        'Content-Range': 'bytes 2-5/8',
      },
    });
  }, async url => {
    const result = await local(url, { Range: 'bytes=2-5' });

    assert.equal(result.status, 206);
    assert.equal(result.headers['content-range'], 'bytes 2-5/8');
    assert.equal(result.headers['accept-ranges'], 'bytes');
    assert.deepEqual(result.body, Buffer.from(fixture.slice(2, 6)));
  });
});

test('open-ended Range request supports FFmpeg seeking', async () => {
  await withRelay(async () => new Response(fixture.slice(4), {
    status: 206,
    headers: {
      'Content-Type': 'audio/flac',
      'Content-Length': '4',
      'Content-Range': 'bytes 4-7/8',
    },
  }), async url => {
    const result = await local(url, { Range: 'bytes=4-' });

    assert.equal(result.status, 206);
    assert.deepEqual(result.body, Buffer.from(fixture.slice(4)));
  });
});

test('ignored nonzero Range is rejected', async () => {
  await withRelay(async () => audioResponse(), async url => {
    const result = await local(url, { Range: 'bytes=4-' });

    assert.equal(result.status, 502);
    assert.equal(result.body.length, 0);
  });
});

test('incorrect upstream Content-Range is rejected', async () => {
  await withRelay(async () => new Response(fixture.slice(0, 4), {
    status: 206,
    headers: {
      'Content-Type': 'audio/flac',
      'Content-Length': '4',
      'Content-Range': 'bytes 0-3/8',
    },
  }), async url => {
    const result = await local(url, { Range: 'bytes=4-' });

    assert.equal(result.status, 502);
    assert.equal(result.body.length, 0);
  });
});

test('upstream JSON and HTML errors are never forwarded', async () => {
  for (const mime of ['application/json', 'text/html']) {
    await withRelay(async () => new Response('Rejected: ' + key, {
      status: 200,
      headers: { 'Content-Type': mime },
    }), async url => {
      const result = await local(url);

      assert.equal(result.status, 502);
      assert.equal(result.body.length, 0);
      assert.ok(!result.body.toString().includes(key));
    });
  }
});

test('redirect responses are rejected without forwarding Location', async () => {
  let calls = 0;

  await withRelay(async (_input, init) => {
    calls++;
    assert.equal(init?.redirect, 'error');

    return new Response(null, {
      status: 302,
      headers: {
        Location: 'https://foreign.example.test/',
      },
    });
  }, async url => {
    const result = await local(url);

    assert.equal(result.status, 502);
    assert.equal(result.headers.location, undefined);
    assert.equal(calls, 1);
  });
});

test('compressed upstream response is rejected', async () => {
  await withRelay(async () => audioResponse(200, {
    'Content-Encoding': 'gzip',
  }), async url => {
    const result = await local(url);

    assert.equal(result.status, 502);
    assert.equal(result.body.length, 0);
  });
});

test('network errors are sanitized', async () => {
  await withRelay(async () => {
    throw new Error('Sensitive upstream error: ' + key);
  }, async url => {
    const result = await local(url);

    assert.equal(result.status, 502);
    assert.equal(result.body.length, 0);
  });
});

test('upstream header timeout aborts the request', async () => {
  let aborted = false;

  await withRelay(async (_input, init) => {
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
        reject(new Error('Aborted'));
      }, { once: true });
    });
  }, async url => {
    const result = await local(url);

    assert.equal(result.status, 502);
    assert.equal(aborted, true);
  }, { ...cfg, requestTimeoutMs: 100 });
});

test('dispose closes listener and is idempotent', async () => {
  await withRelay(async () => audioResponse(), async (url, dispose) => {
    assert.equal((await local(url)).status, 200);

    dispose();
    dispose();

    await assert.rejects(local(url));
  });
});

test('dispose aborts active upstream request', async () => {
  let signal: AbortSignal | undefined;

  await withRelay(async (_input, init) => {
    signal = init?.signal ?? undefined;

    return new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener('abort', () => {
        reject(new Error('Aborted'));
      }, { once: true });
    });
  }, async (url, dispose) => {
    const pending = local(url);
    const rejected = assert.rejects(pending);

    for (let i = 0; i < 100 && !signal; i++) {
      await delay(10);
    }

    try {
      assert.ok(signal);
      dispose();

      assert.equal(signal.aborted, true);
    } finally {
      dispose();
      await rejected;
    }
  });
});

test('HTTP upstream is rejected before opening a relay', async () => {
  await assert.rejects(
    createNavidromeRelay({
      ...cfg,
      url: 'http://music.example.test',
    }, 'track-1'),
    /requires HTTPS/
  );
});
