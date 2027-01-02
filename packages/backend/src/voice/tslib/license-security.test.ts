import { describe, it } from 'vitest';
import { deepEqual, equal, ok, rejects, throws } from 'node:assert/strict';
import { createHash, sign } from 'node:crypto';
import { deriveLicenseKey, parseLicense } from './license.js';
import { MAX_LICENSE_BYTES } from './license-limits.js';
import { verifyServerProof } from './server-proof.js';
import { generateIdentity } from './identity.js';
import { Ts3Client } from './client.js';

const offset = 0x50e22700;
const now = Math.floor(Date.now() / 1000) - offset;
const key = Buffer.from('58' + '66'.repeat(31), 'hex');

function block(type: number, extra: Buffer = Buffer.alloc(0), from = 0, until = 0xffffffff, publicKey: Buffer = key) {
  const fixed = Buffer.alloc(42);
  publicKey.copy(fixed, 1);
  fixed[33] = type;
  fixed.writeUInt32BE(from, 34);
  fixed.writeUInt32BE(until, 38);
  return Buffer.concat([fixed, extra]);
}

function chain(...blocks: Buffer[]) {
  return Buffer.concat([Buffer.from([1]), ...blocks]);
}

const intermediate = () => block(0, Buffer.concat([Buffer.alloc(4), Buffer.from('issuer\0')]));
const server = () => block(2, Buffer.concat([Buffer.alloc(5), Buffer.from('test\0')]));
const ephemeral = () => block(32);
const ts5 = (extra: Buffer) => block(8, extra);

describe('TeamSpeak license chain validation', () => {
  it('preserves TS3 block contents and exact hash boundaries', () => {
    const raw = [intermediate(), server(), ephemeral()];
    const parsed = parseLicense(chain(...raw));
    deepEqual(parsed.map(b => b.type), [0, 2, 32]);
    for (let i = 0; i < raw.length; i++) {
      deepEqual(parsed[i].key, key);
      deepEqual(parsed[i].hash, createHash('sha512').update(raw[i].subarray(1)).digest().subarray(0, 32));
    }
  });

  it('accepts a TS5 server block with zero properties', () => {
    deepEqual(parseLicense(chain(ts5(Buffer.from([0, 0])), ephemeral())).map(b => b.type), [8, 32]);
  });

  it('accepts TS5 typed properties and preserves unknown IDs and types', () => {
    const props = Buffer.from([
      0, 4,
      4, 2, 0, 65, 0,
      6, 3, 1, 0, 0, 0, 32,
      10, 4, 2, 0, 0, 0, 0, 0, 0, 0, 1,
      3, 99, 99, 7,
    ]);
    const raw = ts5(props);
    const parsed = parseLicense(chain(raw, ephemeral()));
    deepEqual(parsed.map(b => b.type), [8, 32]);
    deepEqual(parsed[0].hash, createHash('sha512').update(raw.subarray(1)).digest().subarray(0, 32));
  });

  it('accepts eight blocks and rejects a ninth', () => {
    const parents = Array.from({ length: 6 }, intermediate);
    equal(parseLicense(chain(...parents, server(), ephemeral())).length, 8);
    throws(() => parseLicense(chain(...parents, intermediate(), server(), ephemeral())));
  });

  for (const [label, raw] of [
    ['empty byte stream', Buffer.alloc(0)],
    ['empty chain', Buffer.from([1])],
    ['unsupported version', Buffer.concat([Buffer.from([2]), server(), ephemeral()])],
    ['single ephemeral', chain(ephemeral())],
    ['missing ephemeral', chain(intermediate(), server())],
    ['missing server', chain(intermediate(), ephemeral())],
    ['wrong order', chain(ephemeral(), server())],
    ['extra server', chain(server(), server(), ephemeral())],
    ['unknown block type', chain(block(99), ephemeral())],
    ['trailing junk', Buffer.concat([chain(server(), ephemeral()), Buffer.from([0])])],
    ['oversized license', Buffer.alloc(MAX_LICENSE_BYTES + 1, 1)],
  ] as const) {
    it('rejects ' + label, () => { throws(() => parseLicense(raw)); });
  }

  it('rejects a nonpublic key kind', () => {
    const raw = server();
    raw[0] = 1;
    throws(() => parseLicense(chain(raw, ephemeral())));
  });

  for (const [label, raw] of [
    ['truncated intermediate', chain(block(0, Buffer.alloc(3)))],
    ['truncated TS3 server', chain(block(2, Buffer.alloc(4)))],
    ['missing issuer terminator', chain(block(2, Buffer.from([0, 0, 0, 0, 0, 65])))],
    ['missing TS5 header', chain(ts5(Buffer.alloc(0)))],
    ['missing TS5 property count', chain(ts5(Buffer.from([0])))],
    ['missing TS5 property', chain(ts5(Buffer.from([0, 1])))],
    ['truncated TS5 property', chain(ts5(Buffer.from([0, 1, 6, 3, 1, 0])))],
    ['zero-length TS5 property', chain(ts5(Buffer.from([0, 1, 0])), ephemeral())],
    ['missing TS5 property type', chain(ts5(Buffer.from([0, 1, 1, 99])), ephemeral())],
    ['wrong known TS5 property type', chain(ts5(Buffer.from([0, 1, 3, 3, 0, 0])), ephemeral())],
    ['wrong TS5 numeric size', chain(ts5(Buffer.from([0, 1, 3, 3, 1, 0])), ephemeral())],
    ['unterminated TS5 string', chain(ts5(Buffer.from([0, 1, 3, 2, 0, 65])), ephemeral())],
  ] as const) {
    it('rejects ' + label, () => { throws(() => parseLicense(raw)); });
  }

  it('rejects a truncated final block at every possible byte boundary', () => {
    const last = ephemeral();
    for (let i = 0; i < last.length; i++) throws(() => parseLicense(chain(server(), last.subarray(0, i))));
  });

  it('accepts nested current validity intervals', () => {
    const a = block(0, Buffer.alloc(5), now - 100, now + 100);
    const b = block(2, Buffer.alloc(6), now - 50, now + 50);
    const c = block(32, Buffer.alloc(0), now - 10, now + 10);
    equal(parseLicense(chain(a, b, c)).length, 3);
  });

  for (const [label, from, until] of [
    ['inverted validity', now + 10, now - 10],
    ['expired license', now - 100, now - 10],
    ['not-yet-valid license', now + 10, now + 100],
  ] as const) {
    it('rejects ' + label, () => {
      throws(() => parseLicense(chain(server(), block(32, Buffer.alloc(0), from, until))));
    });
  }

  it('rejects a child with wider validity on either side', () => {
    const parent = block(2, Buffer.alloc(6), now - 50, now + 50);
    for (const [from, until] of [[now - 51, now + 10], [now - 10, now + 51]]) {
      throws(() => parseLicense(chain(parent, block(32, Buffer.alloc(0), from, until))));
    }
  });

  it('rejects invalid chain shape before cryptographic derivation', async () => {
    await rejects(deriveLicenseKey([]), /Invalid license chain length/);
    const valid = parseLicense(chain(server(), ephemeral()));
    await rejects(deriveLicenseKey([valid[1], valid[0]]), /Invalid license chain block/);
    await rejects(deriveLicenseKey([{ ...valid[0], hash: Buffer.alloc(31) }, valid[1]]), /Invalid license chain block/);
  });

  it('derives the expected public key for a synthetic reference vector', async () => {
    // Independently calculated with native libsodium using the protocol hash and clamping rules.
    const expected = '7f0433f113c95180bb7bbb94e5e7343e4fbc9a81d05e27da234c6f75cbaf0a13';
    equal((await deriveLicenseKey(parseLicense(chain(server(), ephemeral())))).toString('hex'), expected);
  });

  it('rejects a low-order Ed25519 public key before deriving the chain', async () => {
    const identityPoint = Buffer.alloc(32);
    identityPoint[0] = 1;
    const invalid = block(32, Buffer.alloc(0), 0, 0xffffffff, identityPoint);
    await rejects(deriveLicenseKey(parseLicense(chain(server(), invalid))), /Invalid license block public key/);
  });

  it('rejects an oversized encoded license before proof verification', () => {
    for (const size of [MAX_LICENSE_BYTES + 1, MAX_LICENSE_BYTES + 3]) {
      throws(() => verifyServerProof({ l: Buffer.alloc(size, 1).toString('base64') }), /oversized/i);
    }
  });

  it('completes a synthetic signed modern handshake with the real license derivation', async () => {
    const serverIdentity = generateIdentity(0);
    const client = new Ts3Client();
    const raw = chain(server(), ephemeral());
    client['state'] = 'handshake';
    client['alphaTmp'] = Buffer.alloc(10, 0x42);
    client['opts'] = { host: 'localhost', port: 9987, nickname: 'test', identity: generateIdentity(0) };
    const sent: string[] = [];
    const errors: Error[] = [];
    client.sendCommand = command => { sent.push(command.split(' ')[0]); };
    client.on('error', error => errors.push(error));
    await client['handleInitIvExpand2']({
      l: raw.toString('base64'),
      beta: Buffer.alloc(54, 0x33).toString('base64'),
      omega: serverIdentity.publicKeyString,
      proof: sign('sha256', raw, serverIdentity.privateKey).toString('base64'),
    });
    deepEqual(sent, ['clientek', 'clientinit']);
    equal(client['cryptoInitComplete'], true);
    equal(client['ivStruct']?.length, 64);
    deepEqual(errors, []);
    client.forceClose();
  });

  it('fails the real handshake for a correctly signed but malformed license before sending clientek or credentials', async () => {
    const serverIdentity = generateIdentity(0);
    const client = new Ts3Client();
    const raw = chain(ts5(Buffer.from([0, 1, 6, 3, 1, 0])));
    client['state'] = 'handshake';
    client['alphaTmp'] = Buffer.alloc(10, 0x42);
    client['opts'] = { host: 'localhost', port: 9987, nickname: 'test', identity: generateIdentity(0) };
    const sent: string[] = [];
    const errors: Error[] = [];
    client.sendCommand = command => { sent.push(command); };
    client.on('error', error => errors.push(error));
    await client['handleInitIvExpand2']({
      l: raw.toString('base64'),
      beta: Buffer.alloc(54, 0x33).toString('base64'),
      omega: serverIdentity.publicKeyString,
      proof: sign('sha256', raw, serverIdentity.privateKey).toString('base64'),
    });
    deepEqual(sent, []);
    equal(client.getState(), 'disconnected');
    equal(client['cryptoInitComplete'], false);
    equal(errors.length, 1);
    ok(errors[0].message.includes('handshake validation failed'));
  });
});
