import { describe, it, expect } from 'vitest';
import { Ts3Client, PacketType } from './client.js';
import { deriveKeyNonce, eaxEncrypt, DUMMY_KEY, DUMMY_NONCE, MAC_LEN } from './crypto.js';

const iv = Buffer.alloc(64, 0x7b);
const fakeMac = Buffer.alloc(MAC_LEN, 0x42);
const payload = Buffer.from('synthetic command');
const ack = Buffer.from([0, 1]);
const UNENCRYPTED = 0x80;

function incoming(type: PacketType, id: number, data: Buffer, mode: 'session' | 'bootstrap' | 'plain', gen = 0) {
  const header = Buffer.alloc(3);
  header.writeUInt16BE(id);
  header[2] = type | (mode === 'plain' ? UNENCRYPTED : 0);
  if (mode === 'plain') return Buffer.concat([fakeMac, header, data]);
  const { key, nonce } = mode === 'bootstrap'
    ? { key: DUMMY_KEY, nonce: DUMMY_NONCE }
    : deriveKeyNonce(true, id, gen, type, iv);
  const sealed = eaxEncrypt(key, nonce, header, data, MAC_LEN);
  return Buffer.concat([sealed.mac, header, sealed.ciphertext]);
}

function receive(client: Ts3Client, type: PacketType, id: number, data: Buffer, mode: 'session' | 'bootstrap' | 'plain', gen = 0) {
  return client['decryptPacket'](incoming(type, id, data, mode, gen), type, id, gen, mode === 'plain' ? UNENCRYPTED : 0);
}

function session(pendingBootstrap = false) {
  const client = new Ts3Client();
  client['state'] = 'handshake';
  if (pendingBootstrap) {
    client['packetCounter'][PacketType.Command] = 1;
    // Use the real send path, with no socket: records a legitimate pending bootstrap ACK.
    client.sendCommand('clientek ek=synthetic proof=synthetic');
  }
  client['cryptoInitComplete'] = true;
  client['ivStruct'] = Buffer.from(iv);
  client['fakeSignature'] = Buffer.from(fakeMac);
  return client;
}

describe('TeamSpeak packet encryption policy', () => {
  it('accepts legitimate bootstrap-encrypted handshake commands before session crypto', () => {
    const client = new Ts3Client();
    client['state'] = 'handshake';
    expect(receive(client, PacketType.Command, 0, payload, 'bootstrap')).toEqual(payload);
  });

  it('accepts session-encrypted commands and ACKs', () => {
    const client = session();
    expect(receive(client, PacketType.Command, 5, payload, 'session')).toEqual(payload);
    expect(receive(client, PacketType.Ack, 5, ack, 'session')).toEqual(ack);
  });

  it.each([PacketType.Command, PacketType.CommandLow, PacketType.Voice, PacketType.Ping])(
    'rejects post-init static-key packets of type %s', type => {
      expect(receive(session(true), type, 1, ack, 'bootstrap')).toBeNull();
    },
  );

  it('accepts only a genuine pending early bootstrap ACK, once', () => {
    const client = session(true);
    const raw = incoming(PacketType.Ack, 1, ack, 'bootstrap');
    expect(client['decryptPacket'](raw, PacketType.Ack, 1, 0, 0)).toEqual(ack);
    client['handleIncomingPacket'](raw);
    expect(client['resendMap'].has(1)).toBe(false);
    expect(client['decryptPacket'](raw, PacketType.Ack, 1, 0, 0)).toBeNull();
  });

  it('rejects a static-key ACK without a pending bootstrap command', () => {
    expect(receive(session(), PacketType.Ack, 1, ack, 'bootstrap')).toBeNull();
  });

  it.each([
    { id: 3, gen: 0, data: ack },
    { id: 1, gen: 1, data: ack },
    { id: 1, gen: 0, data: Buffer.from([0, 2]) },
    { id: 1, gen: 0, data: Buffer.from([0, 1, 0]) },
  ])('rejects a bootstrap ACK outside its packet, generation, or payload scope', ({ id, gen, data }) => {
    expect(receive(session(true), PacketType.Ack, id, data, 'bootstrap', gen)).toBeNull();
  });

  it('does not accept static-key ACKs for session-encrypted commands', () => {
    const client = session();
    client['packetCounter'][PacketType.Command] = 1;
    client.sendCommand('clientinit');
    expect(receive(client, PacketType.Ack, 1, ack, 'bootstrap')).toBeNull();
  });

  it('does not accept an expired pending bootstrap ACK', () => {
    const client = session(true);
    client['resendMap'].get(1)!.firstSend = Date.now() - 30001;
    expect(receive(client, PacketType.Ack, 1, ack, 'bootstrap')).toBeNull();
  });

  it.each([PacketType.Command, PacketType.CommandLow])(
    'rejects plaintext command type %s before and after initialization', type => {
      const bootstrap = new Ts3Client();
      bootstrap['state'] = 'handshake';
      expect(receive(bootstrap, type, 1, payload, 'plain')).toBeNull();
      expect(receive(session(), type, 1, payload, 'plain')).toBeNull();
    },
  );

  it.each([PacketType.Voice, PacketType.VoiceWhisper, PacketType.Ping, PacketType.Pong])(
    'preserves legitimate session plaintext type %s with the expected protocol MAC', type => {
      expect(receive(session(), type, 1, payload, 'plain')).toEqual(payload);
    },
  );

  it('rejects a permitted plaintext packet with a wrong protocol MAC', () => {
    const client = session();
    const raw = incoming(PacketType.Voice, 1, payload, 'plain');
    raw[0] ^= 1;
    expect(client['decryptPacket'](raw, PacketType.Voice, 1, 0, UNENCRYPTED)).toBeNull();
  });

  it('fails closed if session crypto is marked initialized but its IV is missing', () => {
    const client = session(true);
    client['ivStruct'] = null;
    expect(receive(client, PacketType.Ack, 1, ack, 'bootstrap')).toBeNull();
    expect(receive(client, PacketType.Command, 1, payload, 'session')).toBeNull();
    expect(receive(client, PacketType.Voice, 1, payload, 'plain')).toBeNull();
    expect(() => client['getKeyNonce'](false, 1, 0, PacketType.Command)).toThrow('Missing session cryptographic state');
  });
});
