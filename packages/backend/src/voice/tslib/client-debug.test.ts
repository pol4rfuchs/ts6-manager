import { describe, it, expect, vi, afterEach } from 'vitest';
import { Ts3Client, PacketType } from './client.js';
import { deriveKeyNonce, eaxDecrypt, hashPassword, MAC_LEN } from './crypto.js';
import { buildCommand, parseCommand } from './commands.js';
import { generateIdentity } from './identity.js';
import { parseLicense, deriveLicenseKey, generateTemporaryKey, getSharedSecret2 } from './license.js';

// Isolate the existing handshake from external servers and the license engine.
// This tests debug disclosure and unchanged client dispatch, not server authentication.
vi.mock('./license.js', () => ({
  parseLicense: vi.fn(),
  deriveLicenseKey: vi.fn(),
  generateTemporaryKey: vi.fn(),
  getSharedSecret2: vi.fn(),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function observedClient() {
  const client = new Ts3Client();
  const debug: string[] = [];
  client.on('debug', (message: string) => debug.push(message));
  return { client, debug };
}

describe('TeamSpeak client debug confidentiality', () => {
  it('encrypts the same payload without emitting packet key or nonce', () => {
    const { client, debug } = observedClient();
    const iv = Buffer.alloc(20, 0x7b);
    const data = Buffer.from('synthetic confidential payload');
    client['cryptoInitComplete'] = true;
    client['ivStruct'] = iv;

    const raw = client['buildRawPacket'](data, PacketType.Command, 1, 0, 0);
    const { key, nonce } = deriveKeyNonce(false, 1, 0, PacketType.Command, iv);
    client['encryptPacket'](raw, PacketType.Command, 1, 0, 0, data);
    const header = raw.subarray(MAC_LEN, MAC_LEN + 5);
    expect(eaxDecrypt(key, nonce, header, raw.subarray(MAC_LEN + 5), raw.subarray(0, MAC_LEN))).toEqual(data);
    expect(debug).toEqual(['[ENCRYPT] ptype=2 pid=1 gen=0']);
  });

  it('does not log incoming command payloads but still dispatches them unchanged', () => {
    const { client, debug } = observedClient();
    const onCommand = vi.fn();
    const onMessage = vi.fn();
    client.on('command', onCommand);
    client.on('textMessage', onMessage);
    const data = Buffer.from(buildCommand('notifytextmessage', {
      msg: 'synthetic secret message',
      token: 'synthetic-secret-token',
    }));
    client['processCommand'](data);
    const expected = parseCommand(data.toString('utf8'));
    expect(onCommand).toHaveBeenCalledWith(expected);
    expect(onMessage).toHaveBeenCalledWith(expected.params);
    expect(debug).toEqual([`[CMD IN] ${data.length} bytes`]);
  });

  it('keeps license and session material out of handshake debug events', async () => {
    const { client, debug } = observedClient();
    const identity = generateIdentity(0);
    const license = Buffer.alloc(42, 0x11);
    const alpha = Buffer.alloc(10, 0x22);
    const beta = Buffer.alloc(54, 0x33);
    const serverKey = Buffer.alloc(32, 0x44);
    const publicKey = Buffer.alloc(32, 0x55);
    const privateKey = Buffer.alloc(32, 0x66);
    const shared = Buffer.alloc(64, 0x77);
    vi.mocked(parseLicense).mockReturnValue([{ type: 32, key: Buffer.alloc(32, 0x88), hash: Buffer.alloc(32, 0x99) }]);
    vi.mocked(deriveLicenseKey).mockResolvedValue(serverKey);
    vi.mocked(generateTemporaryKey).mockResolvedValue({ publicKey, privateKey });
    vi.mocked(getSharedSecret2).mockResolvedValue(shared);
    client['alphaTmp'] = alpha;
    client['opts'] = { host: 'localhost', port: 9987, nickname: 'test', identity, serverPassword: 'test-only-server-password', channelPassword: 'test-only-channel-password' };
    const sent = vi.spyOn(client, 'sendCommand').mockImplementation(() => {});
    const onError = vi.fn();
    client.on('error', onError);

    await client['handleInitIvExpand2']({
      l: license.toString('base64'),
      beta: beta.toString('base64'),
      omega: identity.publicKeyString,
      proof: 'synthetic-proof',
    });

    expect(onError).not.toHaveBeenCalled();
    expect(sent).toHaveBeenCalledTimes(2);
    const [ek, init] = sent.mock.calls.map(([cmd]) => parseCommand(cmd));
    expect(ek.name).toBe('clientek');
    expect(ek.params.ek).toBe(publicKey.toString('base64'));
    expect(ek.params.proof).toBeTruthy();
    expect(init.name).toBe('clientinit');
    expect(init.params.client_server_password).toBe(hashPassword('test-only-server-password'));
    expect(init.params.client_default_channel_password).toBe(hashPassword('test-only-channel-password'));
    expect(client['cryptoInitComplete']).toBe(true);
    expect(debug).toEqual([
      'Processing initivexpand2 (new protocol)',
      'Skipping proof verification',
      `License received (${license.length} bytes)`,
      'Parsed 1 license blocks',
      'Derived server key',
      expect.stringMatching(/^Sending clientek \(\d+ chars\)$/),
      'Shared secret derived',
      'Session cryptography initialized',
      'Sending clientinit',
    ]);
  });

  it('logs only fragment counts and lengths for long commands', () => {
    const { client } = observedClient();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const command = 'synthetic-sensitive-command-' + 'x'.repeat(1000);
    client.sendCommand(command);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/^\[TS3Client\] Fragmenting command: \d+ bytes → \d+ fragments$/));
  });
});
