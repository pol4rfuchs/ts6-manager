import { describe, it } from 'vitest';
import { equal, deepEqual, ok } from 'node:assert/strict';
import { Ts3Client, PacketType } from './client.js';
import { generateIdentity } from './identity.js';
import { INIT_MAC, MAC_LEN } from './crypto.js';
import { parseCommand } from './commands.js';

const headerSize = MAC_LEN + 5;
const fragmentFlag = 0x10;
const identity = generateIdentity(0);

function clientInInit() {
  const client = new Ts3Client();
  client['opts'] = { host: 'localhost', port: 9987, nickname: 'test', identity };
  client['state'] = 'init';
  client['sendInitPacket'](client['buildInit0']());
  return client;
}

function init1(client: Ts3Client, reverse = true): Buffer {
  const response = Buffer.alloc(21, 0x41);
  response[0] = 1;
  const cookie = Buffer.from(client['initResend']!.raw.subarray(headerSize + 9, headerSize + 13));
  (reverse ? cookie.reverse() : cookie).copy(response, 17);
  return response;
}

function init3(level = 3, n = 23): Buffer {
  const data = Buffer.alloc(233);
  data[0] = 3;
  data[64] = 2; // x
  data[128] = n;
  data.writeUInt32BE(level, 129);
  return data;
}

function advanceToPuzzle(client = clientInInit()): Ts3Client {
  client['handleInit'](init1(client));
  equal(client['expectedInitStep'], 3);
  return client;
}

function advanceToCrypto(): Ts3Client {
  const client = advanceToPuzzle();
  client['handleInit'](init3());
  equal(client.getState(), 'handshake');
  return client;
}

function legacyParams(client: Ts3Client) {
  return {
    alpha: client['alphaTmp']!.toString('base64'),
    beta: Buffer.alloc(10, 0x42).toString('base64'),
    omega: generateIdentity(0).publicKeyString,
  };
}

function session() {
  const client = advanceToCrypto();
  client['handleInitIvExpand'](legacyParams(client));
  equal(client['cryptoInitComplete'], true);
  return client;
}

describe('TeamSpeak handshake state and resource policy', () => {
  it('accepts a valid Init1 echo in either observed byte order', () => {
    for (const reverse of [true, false]) {
      const client = clientInInit();
      client['handleInit'](init1(client, reverse));
      equal(client['expectedInitStep'], 3);
      equal(client['initResend']!.raw[headerSize + 4], 2);
    }
  });

  it('rejects a wrong Init1 echo without advancing or replacing the pending packet', () => {
    const client = clientInInit();
    const response = init1(client);
    response[17] ^= 0xff;
    const pending = client['initResend'];
    client['handleInit'](response);
    equal(client['expectedInitStep'], 1);
    equal(client['initResend'], pending);
  });

  it('rejects Init3 before Init1 and ignores repeated Init1 after its transition', () => {
    const client = clientInInit();
    client['handleInit'](init3());
    equal(client.getState(), 'init');
    const first = init1(client);
    client['handleInit'](first);
    const pending = client['initResend'];
    client['handleInit'](first);
    equal(client['initResend'], pending);
  });

  it('solves a valid puzzle and ignores repeated Init3 without regenerating alpha', () => {
    const client = advanceToCrypto();
    const pending = client['initResend'];
    const alpha = client['alphaTmp'];
    equal(pending!.raw[headerSize + 4], 4);
    equal(pending!.raw[headerSize + 300], 3); // 2^(2^3) mod 23
    client['handleInit'](init3());
    equal(client['alphaTmp'], alpha);
    equal(client['initResend'], pending);
  });

  for (const level of [100_001, 0x80000000, 0xffffffff]) {
    it('rejects out-of-policy RSA puzzle level ' + level, () => {
      const client = advanceToPuzzle();
      const pending = client['initResend'];
      client['handleInit'](init3(level));
      equal(client.getState(), 'init');
      equal(client['alphaTmp'], null);
      equal(client['initResend'], pending);
    });
  }

  it('accepts the configured RSA level boundary', () => {
    const client = advanceToPuzzle();
    const puzzle = init3(100_000);
    // Exercise the actual 512-bit operand size, not only a tiny modulus.
    puzzle.fill(0xa5, 1, 65);
    puzzle.fill(0xff, 65, 129);
    puzzle[128] = 0xc5;
    client['handleInit'](puzzle);
    equal(client.getState(), 'handshake');
  });

  for (const modulus of [0, 1]) {
    it('rejects invalid puzzle modulus ' + modulus, () => {
      const client = advanceToPuzzle();
      client['handleInit'](init3(3, modulus));
      equal(client.getState(), 'init');
      equal(client['alphaTmp'], null);
    });
  }

  it('rejects truncated or oversized Init packets', () => {
    const client = clientInInit();
    const first = init1(client);
    for (const invalid of [first.subarray(0, 20), Buffer.concat([first, Buffer.alloc(1)])]) client['handleInit'](invalid);
    equal(client['expectedInitStep'], 1);
    client['handleInit'](first);
    const third = init3();
    for (const invalid of [third.subarray(0, 232), Buffer.concat([third, Buffer.alloc(1)])]) client['handleInit'](invalid);
    equal(client.getState(), 'init');
  });

  it('allows at most two restarts in the documented phase', () => {
    const client = clientInInit();
    client['handleInit'](Buffer.from([0x7f]));
    equal(client['initRestarts'], 0);
    for (let i = 0; i < 2; i++) {
      advanceToPuzzle(client);
      client['handleInit'](Buffer.from([0x7f]));
      equal(client['expectedInitStep'], 1);
    }
    advanceToPuzzle(client);
    const pending = client['initResend'];
    client['handleInit'](Buffer.from([0x7f]));
    equal(client['initRestarts'], 2);
    equal(client['initResend'], pending);
  });

  it('ignores Init packets after the puzzle transition and after session crypto', () => {
    const client = advanceToCrypto();
    const alpha = client['alphaTmp'];
    client['handleInit'](Buffer.from([0x7f]));
    equal(client['alphaTmp'], alpha);
    client['handleInitIvExpand'](legacyParams(client));
    const iv = client['ivStruct'];
    client['handleInit'](init3());
    client['handleInit'](Buffer.from([0x7f]));
    equal(client['ivStruct'], iv);
  });

  it('preserves a valid legacy exchange and sends clientinit once', () => {
    const client = advanceToCrypto();
    const params = legacyParams(client);
    const sent: string[] = [];
    client.sendCommand = command => { sent.push(parseCommand(command).name); };
    client['handleInitIvExpand'](params);
    equal(client['ivStruct']!.length, 20);
    equal(client['cryptoInitComplete'], true);
    client['handleInitIvExpand'](params);
    deepEqual(sent, ['clientinit']);
  });

  for (const scenario of ['wrong alpha', 'wrong beta', 'invalid omega']) {
    it('closes the legacy handshake without sending credentials: ' + scenario, () => {
      const client = advanceToCrypto();
      const params = legacyParams(client);
      if (scenario === 'wrong alpha') params.alpha = Buffer.alloc(10).toString('base64');
      if (scenario === 'wrong beta') params.beta = Buffer.alloc(9).toString('base64');
      if (scenario === 'invalid omega') params.omega = 'not base64';
      let sent = 0;
      const errors: Error[] = [];
      client.sendCommand = () => { sent++; };
      client.on('error', error => errors.push(error));
      client['handleInitIvExpand'](params);
      equal(sent, 0);
      equal(client.getState(), 'disconnected');
      equal(client['alphaTmp'], null);
      equal(client['ivStruct'], null);
      equal(errors.length, 1);
    });
  }

  it('does not allow a legacy exchange to interrupt an in-flight modern exchange', () => {
    const client = advanceToCrypto();
    client['modernHandshakeAlpha'] = client['alphaTmp'];
    const params = legacyParams(client);
    client['handleInitIvExpand'](params);
    equal(client['cryptoInitComplete'], false);
    equal(client.getState(), 'handshake');
  });

  it('does not dispatch arbitrary pre-crypto commands or accept initserver', () => {
    const client = advanceToCrypto();
    const names: string[] = [];
    client.on('command', command => names.push(command.name));
    client['processCommand'](Buffer.from('notifytextmessage msg=synthetic'));
    client['processCommand'](Buffer.from('initserver aclid=7'));
    client['handleInitServer']({ aclid: '7' });
    deepEqual(names, []);
    equal(client.getState(), 'handshake');
    equal(client['pingTimer'], null);
  });

  it('accepts valid initserver once after crypto and rejects invalid IDs', () => {
    const client = session();
    try {
      let connections = 0;
      client.on('connected', () => { connections++; });
      for (const aclid of ['0', '-1', '65536', '7abc', '']) client['handleInitServer']({ aclid });
      equal(client.getState(), 'handshake');
      client['handleInitServer']({ aclid: '7' });
      equal(client.getState(), 'connected');
      equal(client.getClientId(), 7);
      const timer = client['pingTimer'];
      client['handleInitServer']({ aclid: '8' });
      equal(connections, 1);
      equal(client.getClientId(), 7);
      equal(client['pingTimer'], timer);
    } finally {
      client.forceClose();
    }
  });

  it('ignores Init datagrams after connection and does not update liveness', () => {
    const client = session();
    client['state'] = 'connected';
    const raw = Buffer.concat([INIT_MAC, Buffer.from([0, 101, PacketType.Init1 | 0x80]), init3()]);
    client['lastMessageTime'] = 1;
    client['handleIncomingPacket'](raw);
    equal(client['lastMessageTime'], 1);
    equal(client.getState(), 'connected');
  });

  it('ignores invalid encrypted datagrams without refreshing liveness', () => {
    const client = session();
    client['lastMessageTime'] = 1;
    const raw = Buffer.concat([Buffer.alloc(MAC_LEN), Buffer.from([0, 1, PacketType.Command]), Buffer.from('invalid')]);
    client['handleIncomingPacket'](raw);
    equal(client['lastMessageTime'], 1);
  });

  it('assembles normal command fragments and clears their accounting', () => {
    const client = session();
    client['state'] = 'connected';
    const messages: string[] = [];
    client.on('textMessage', params => messages.push(params.msg));
    client['handleCommandData'](Buffer.from('notifytextmessage msg='), fragmentFlag);
    client['handleCommandData'](Buffer.from('hello'), fragmentFlag);
    deepEqual(messages, ['hello']);
    equal(client['fragmentBytes'], 0);
    equal(client['fragmentBuffer'].length, 0);
  });

  for (const scenario of ['byte budget', 'fragment count', 'fragment timeout']) {
    it('closes and releases fragments on ' + scenario, () => {
      const client = session();
      const errors: Error[] = [];
      client.on('error', error => errors.push(error));
      client['handleCommandData'](Buffer.from('first'), fragmentFlag);
      if (scenario === 'byte budget') client['handleCommandData'](Buffer.alloc(1024 * 1024), 0);
      if (scenario === 'fragment count') {
        for (let i = 1; i <= 4096; i++) client['handleCommandData'](Buffer.alloc(0), 0);
      }
      if (scenario === 'fragment timeout') {
        client['fragmentStartedAt'] = Date.now() - 15001;
        client['resendLoop']();
      }
      equal(client.getState(), 'disconnected');
      equal(client['fragmentBytes'], 0);
      equal(client['fragmentBuffer'].length, 0);
      ok(errors.length >= 1);
    });
  }
});
