import * as dgram from "dgram";
import * as crypto from "crypto";
import { EventEmitter } from "events";
import {
  eaxEncrypt,
  eaxDecrypt,
  sha1,
  xorInto,
  deriveKeyNonce,
  MAC_LEN,
  INIT_MAC,
  DUMMY_KEY,
  DUMMY_NONCE,
  INIT_VERSION,
  hashPassword,
} from "./crypto.js";
import {
  IdentityData,
  getSharedSecret,
} from "./identity.js";
import {
  parseLicense,
  deriveLicenseKey,
  getSharedSecret2,
  generateTemporaryKey,
} from "./license.js";
import { buildCommand, parseCommand, type ParsedCommand } from "./commands.js";
import { qlzDecompress } from "./quicklz.js";
import { verifyServerProof } from "./server-proof.js";

// Packet types
export const enum PacketType {
  Voice = 0,
  VoiceWhisper = 1,
  Command = 2,
  CommandLow = 3,
  Ping = 4,
  Pong = 5,
  Ack = 6,
  AckLow = 7,
  Init1 = 8,
}

// Packet flags
const FLAG_FRAGMENTED = 0x10;
const FLAG_NEWPROTOCOL = 0x20;
const FLAG_COMPRESSED = 0x40;
const FLAG_UNENCRYPTED = 0x80;

// Header sizes (excluding MAC)
const C2S_HEADER_LEN = 5; // PId(2) + CId(2) + PT(1)
const S2C_HEADER_LEN = 3; // PId(2) + PT(1)
const MAX_PACKET_SIZE = 500;
const MAX_OUT_CONTENT = MAX_PACKET_SIZE - MAC_LEN - C2S_HEADER_LEN;
// Local resource policy: limit synchronous RSA work and unfinished command data.
const MAX_RSA_LEVEL = 100_000;
const MAX_INIT_RESTARTS = 2;
const MAX_COMMAND_BYTES = 1024 * 1024;
const MAX_COMMAND_FRAGMENTS = 4096;
const MAX_FRAGMENT_AGE_MS = 15_000;

// Version sign - TS3AudioBot default (Linux 3.?.? far-future build)
const VERSION_SIGN = {
  platform: "Linux",
  version: "3.?.? [Build: 5680278000]",
  sign: "Hjd+N58Gv3ENhoKmGYy2bNRBsNNgm5kpiaQWxOj5HN2DXttG6REjymSwJtpJ8muC2gSwRuZi0R+8Laan5ts5CQ==",
};

interface ResendPacket {
  raw: Buffer;
  packetId: number;
  firstSend: number;
  lastSend: number;
  // Only a dummy-encrypted clientek may receive a late bootstrap ACK.
  bootstrapAck?: boolean;
}

export interface Ts3ClientOptions {
  host: string;
  port: number;
  identity: IdentityData;
  nickname: string;
  serverPassword?: string;
  defaultChannel?: string;
  channelPassword?: string;
}

type ClientState =
  | "disconnected"
  | "init"
  | "handshake"
  | "connected"
  | "disconnecting";

export class Ts3Client extends EventEmitter {
  private socket: dgram.Socket | null = null;
  private state: ClientState = "disconnected";
  private opts!: Ts3ClientOptions;

  // Packet counters (one per packet type for outgoing)
  private packetCounter = new Uint16Array(9);
  private generationCounter = new Uint32Array(9);
  // Incoming generation tracking
  private inGenerationCounter = new Uint32Array(9);

  // Resend tracking
  private resendMap = new Map<number, ResendPacket>(); // packetId -> ResendPacket
  private initResend: ResendPacket | null = null;
  private expectedInitStep: 1 | 3 | null = null;
  private initRestarts = 0;
  private resendTimer: ReturnType<typeof setInterval> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private lastMessageTime = Date.now();

  // Crypto state
  private cryptoInitComplete = false;
  private ivStruct: Buffer | null = null;
  private fakeSignature = Buffer.alloc(MAC_LEN, 0);
  private keyNonceCache = new Map<number, { key: Buffer; nonce: Buffer; gen: number }>();
  private alphaTmp: Buffer | null = null;
  private modernHandshakeAlpha: Buffer | null = null;

  // Client ID assigned by server
  private clientId = 0;

  // Fragment reassembly
  private fragmentBuffer: Buffer[] = [];
  private fragmenting = false;
  private fragmentFlags = 0;
  private fragmentBytes = 0;
  private fragmentStartedAt = 0;

  // Channel map (populated during init sequence for auto-move)
  private channelMap = new Map<string, number>(); // channel_name → cid
  private currentChannelId = 0; // cid the bot currently sits in (for channel-scoped replies)

  constructor() {
    super();
  }

  getState(): ClientState {
    return this.state;
  }

  getClientId(): number {
    return this.clientId;
  }

  getChannelId(): number {
    return this.currentChannelId;
  }

  async connect(opts: Ts3ClientOptions): Promise<void> {
    if (this.state !== "disconnected") throw new Error("TeamSpeak connection already active");
    this.opts = opts;
    this.state = "init";
    this.cryptoInitComplete = false;
    this.alphaTmp = null;
    this.modernHandshakeAlpha = null;
    this.ivStruct = null;
    this.fakeSignature.fill(0);
    this.keyNonceCache.clear();
    this.resendMap.clear();
    this.initResend = null;
    this.expectedInitStep = null;
    this.initRestarts = 0;
    this.packetCounter.fill(0);
    this.generationCounter.fill(0);
    this.inGenerationCounter.fill(0);
    this.resetFragments();
    this.clientId = 0;
    this.channelMap.clear();

    return new Promise((resolve, reject) => {
      this.socket = dgram.createSocket("udp4");
      const socket = this.socket;

      this.socket.on("message", (msg) => {
        try {
          this.handleIncomingPacket(msg);
        } catch (e) {
          this.emit("error", e);
        }
      });

      this.socket.on("error", (err) => {
        this.emit("error", err);
        reject(err);
      });

      this.socket.bind(0, () => {
        this.lastMessageTime = Date.now();

        try {
          socket.setSendBufferSize(1024 * 1024);
          socket.setRecvBufferSize(1024 * 1024);
        } catch {
          // Never hard-fail if the platform/container disallows it
          this.emit("debug", "[Ts3Client] Could not set UDP buffer size");
        }

        // Start resend timer (100ms interval)
        this.resendTimer = setInterval(() => this.resendLoop(), 100);
        // Ping timer starts after connection
        this.pingTimer = null;

        // Increment command counter without actually sending (old clientinitiv behavior)
        this.incPacketCounter(PacketType.Command);

        // Send Init0
        const init0 = this.buildInit0();
        this.sendInitPacket(init0);

        // Set up connect timeout
        const timeout = setTimeout(() => {
          if (this.state !== "connected") {
            reject(new Error("Connection timeout"));
            this.disconnect();
          }
        }, 15000);

        this.once("connected", () => {
          clearTimeout(timeout);
          resolve();
        });

        this.once("error", (err) => {
          clearTimeout(timeout);
          reject(err);
        });
      });
    });
  }

  /** Immediately close the socket without sending a disconnect command */
  forceClose(): void {
    if (this.state === "disconnected") return;
    this.state = "disconnected";
    if (this.resendTimer) clearInterval(this.resendTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.resendTimer = null;
    this.pingTimer = null;
    this.socket?.close();
    this.socket = null;
    this.clearHandshakeState();
    this.clientId = 0; // the server may reassign this clid to someone else
  }

  disconnect(): void {
    if (this.state === "connected") {
      this.state = "disconnecting";
      const cmd = buildCommand("clientdisconnect", {
        reasonid: 8,
        reasonmsg: "leaving",
      });
      this.sendCommand(cmd);
    }
    setTimeout(() => this.cleanup(), 500);
  }

  private cleanup(): void {
    this.state = "disconnected";
    if (this.resendTimer) clearInterval(this.resendTimer);
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.resendTimer = null;
    this.pingTimer = null;
    this.socket?.close();
    this.socket = null;
    this.clearHandshakeState();
    this.clientId = 0; // the server may reassign this clid to someone else
    this.emit("disconnected");
  }

  private resetFragments(): void {
    this.fragmentBuffer = [];
    this.fragmenting = false;
    this.fragmentFlags = 0;
    this.fragmentBytes = 0;
    this.fragmentStartedAt = 0;
  }

  private clearHandshakeState(): void {
    this.initResend = null;
    this.expectedInitStep = null;
    this.alphaTmp = null;
    this.modernHandshakeAlpha = null;
    this.cryptoInitComplete = false;
    this.ivStruct = null;
    this.fakeSignature.fill(0);
    this.resendMap.clear();
    this.keyNonceCache.clear();
    this.resetFragments();
  }

  // Send voice data (already Opus-encoded)
  sendVoice(opusData: Buffer): void {
    if (this.state !== "connected") return;
    const voiceBuf = Buffer.alloc(3 + opusData.length);
    voiceBuf[2] = 5; // Opus Music
    opusData.copy(voiceBuf, 3);
    this.sendOutgoing(voiceBuf, PacketType.Voice);
  }

  // Send end-of-voice marker
  sendVoiceStop(): void {
    if (this.state !== "connected") return;
    const voiceBuf = Buffer.alloc(3);
    voiceBuf[2] = 5; // Opus Music
    this.sendOutgoing(voiceBuf, PacketType.Voice);
  }

  sendCommand(cmd: string): void {
    const data = Buffer.from(cmd, "utf-8");
    if (data.length <= MAX_OUT_CONTENT) {
      this.sendOutgoing(data, PacketType.Command);
      return;
    }

    // Fragment large commands
    const chunks: Buffer[] = [];
    for (let offset = 0; offset < data.length; offset += MAX_OUT_CONTENT) {
      chunks.push(data.subarray(offset, Math.min(offset + MAX_OUT_CONTENT, data.length)));
    }

    console.log(`[TS3Client] Fragmenting command: ${data.length} bytes → ${chunks.length} fragments`);

    for (let i = 0; i < chunks.length; i++) {
      const isFirst = i === 0;
      const isLast = i === chunks.length - 1;
      // TS3 fragmentation: FLAG_FRAGMENTED on first and last fragment
      const extraFlags = (isFirst || isLast) ? FLAG_FRAGMENTED : 0;
      this.sendOutgoing(chunks[i], PacketType.Command, extraFlags);
    }
  }

  // ====== Packet Building & Sending ======

  private buildInit0(): Buffer {
    const buf = Buffer.alloc(4 + 1 + 4 + 4 + 8); // version(4) + step(1) + timestamp(4) + random(4) + reserved(8)
    buf.writeUInt32BE(INIT_VERSION, 0);
    buf[4] = 0x00; // step 0
    buf.writeUInt32BE(Math.floor(Date.now() / 1000), 5);
    crypto.randomFillSync(buf, 9, 4);
    return buf;
  }

  private sendInitPacket(data: Buffer): void {
    this.expectedInitStep = data[4] === 0 ? 1 : data[4] === 2 ? 3 : null;
    const raw = this.buildRawPacket(data, PacketType.Init1, 101, 0, FLAG_UNENCRYPTED);
    // Use fixed MAC for init packets
    INIT_MAC.copy(raw, 0, 0, MAC_LEN);
    this.initResend = {
      raw,
      packetId: 101,
      firstSend: Date.now(),
      lastSend: Date.now(),
    };
    this.sendRaw(raw);
  }

  private sendOutgoing(
    data: Buffer,
    packetType: PacketType,
    extraFlags: number = 0
  ): void {
    const { id, gen } = this.getPacketCounter(packetType);
    this.incPacketCounter(packetType);

    let flags = extraFlags;

    switch (packetType) {
      case PacketType.Voice:
      case PacketType.VoiceWhisper:
        // Write the voice packet ID into the first 2 bytes of data
        data.writeUInt16BE(id, 0);
        break;
      case PacketType.Command:
      case PacketType.CommandLow:
        flags |= FLAG_NEWPROTOCOL;
        break;
      case PacketType.Ping:
        flags |= FLAG_UNENCRYPTED;
        break;
      case PacketType.Pong:
        flags |= FLAG_UNENCRYPTED;
        break;
      case PacketType.Ack:
      case PacketType.AckLow:
        break;
    }

    const raw = this.buildRawPacket(data, packetType, id, gen, flags);

    // Encrypt
    this.encryptPacket(raw, packetType, id, gen, flags, data);

    // Track for resend if needed
    if (
      packetType === PacketType.Command ||
      packetType === PacketType.CommandLow
    ) {
      this.resendMap.set(id, {
        raw,
        packetId: id,
        firstSend: Date.now(),
        lastSend: Date.now(),
        bootstrapAck: !this.cryptoInitComplete && this.state === "handshake" &&
          packetType === PacketType.Command && gen === 0 && id <= 2 &&
          data.subarray(0, 9).equals(Buffer.from("clientek ", "ascii")),
      });
    }

    this.sendRaw(raw);
  }

  private buildRawPacket(
    data: Buffer,
    packetType: PacketType,
    packetId: number,
    _gen: number,
    flags: number
  ): Buffer {
    const raw = Buffer.alloc(MAC_LEN + C2S_HEADER_LEN + data.length);
    // Header at offset MAC_LEN: PId(2) + CId(2) + PT(1)
    raw.writeUInt16BE(packetId, MAC_LEN);
    raw.writeUInt16BE(this.clientId, MAC_LEN + 2);
    raw[MAC_LEN + 4] = (flags & 0xf0) | (packetType & 0x0f);
    // Copy data
    data.copy(raw, MAC_LEN + C2S_HEADER_LEN);
    return raw;
  }

  private encryptPacket(
    raw: Buffer,
    packetType: PacketType,
    packetId: number,
    gen: number,
    flags: number,
    data: Buffer
  ): void {
    if (packetType === PacketType.Init1) {
      INIT_MAC.copy(raw, 0);
      return;
    }

    if (flags & FLAG_UNENCRYPTED) {
      this.fakeSignature.copy(raw, 0, 0, MAC_LEN);
      return;
    }

    // Get key/nonce
    const useDummy = !this.cryptoInitComplete;
    let key: Buffer, nonce: Buffer;
    if (useDummy) {
      key = DUMMY_KEY;
      nonce = DUMMY_NONCE;
    } else {
      ({ key, nonce } = this.getKeyNonce(false, packetId, gen, packetType));
      if (packetId <= 3) {
        this.emit("debug", `[ENCRYPT] ptype=${packetType} pid=${packetId} gen=${gen}`);
      }
    }

    // Header for associated data
    const header = raw.subarray(MAC_LEN, MAC_LEN + C2S_HEADER_LEN);
    const { ciphertext, mac } = eaxEncrypt(key, nonce, header, data, MAC_LEN);

    // Write MAC and ciphertext
    mac.copy(raw, 0);
    ciphertext.copy(raw, MAC_LEN + C2S_HEADER_LEN);
  }

  private decryptPacket(
    raw: Buffer,
    packetType: PacketType,
    packetId: number,
    gen: number,
    flags: number
  ): Buffer | null {
    if (packetType === PacketType.Init1) {
      // Verify init MAC
      if (!INIT_MAC.equals(raw.subarray(0, MAC_LEN))) return null;
      return raw.subarray(MAC_LEN + S2C_HEADER_LEN);
    }

    // Never silently revert to static keys if session crypto state is incomplete.
    if (this.cryptoInitComplete && !this.ivStruct) return null;

    if (flags & FLAG_UNENCRYPTED) {
      // TeamSpeak command packets must be encrypted, including during bootstrap.
      if (packetType === PacketType.Command || packetType === PacketType.CommandLow) return null;
      // Preserve the protocol's unencrypted packet types (e.g. voice and ping).
      if (this.cryptoInitComplete) {
        if (!this.fakeSignature.equals(raw.subarray(0, MAC_LEN))) return null;
      }
      return raw.subarray(MAC_LEN + S2C_HEADER_LEN);
    }

    // Bootstrap uses the protocol-defined dummy key; established sessions use
    // session-derived keys. Session-key decryption is always attempted first.
    const result = this.tryDecrypt(raw, packetType, packetId, gen, false);
    if (result) return result;

    // TSLib allows a compatibility exception for early ACKs because clientek
    // and clientinit use different key modes and their ACKs can arrive out of order.
    // Narrow this further to a pending dummy-encrypted clientek and generation zero.
    if (!this.cryptoInitComplete || packetType !== PacketType.Ack || gen !== 0 ||
        packetId > 2 || raw.length !== MAC_LEN + S2C_HEADER_LEN + 2) return null;
    const fallback = this.tryDecrypt(raw, packetType, packetId, gen, true);
    if (!fallback || fallback.length !== 2) return null;
    const pending = this.resendMap.get(fallback.readUInt16BE(0));
    if (!pending?.bootstrapAck || Date.now() - pending.firstSend > 30000) return null;

    this.emit("debug", "Accepted pending bootstrap ACK");
    return fallback;
  }

  private tryDecrypt(
    raw: Buffer,
    packetType: PacketType,
    packetId: number,
    gen: number,
    forceDummy: boolean
  ): Buffer | null {
    const useDummy = forceDummy || !this.cryptoInitComplete;
    let key: Buffer, nonce: Buffer;
    if (useDummy) {
      key = DUMMY_KEY;
      nonce = DUMMY_NONCE;
    } else {
      ({ key, nonce } = this.getKeyNonce(true, packetId, gen, packetType));
    }

    const header = raw.subarray(MAC_LEN, MAC_LEN + S2C_HEADER_LEN);
    const mac = raw.subarray(0, MAC_LEN);
    const ciphertext = raw.subarray(MAC_LEN + S2C_HEADER_LEN);

    return eaxDecrypt(key, nonce, header, ciphertext, mac, MAC_LEN);
  }

  private getKeyNonce(
    fromServer: boolean,
    packetId: number,
    gen: number,
    packetType: PacketType
  ): { key: Buffer; nonce: Buffer } {
    if (!this.ivStruct) {
      throw new Error("Missing session cryptographic state");
    }
    return deriveKeyNonce(fromServer, packetId, gen, packetType, this.ivStruct);
  }

  private getPacketCounter(
    packetType: PacketType
  ): { id: number; gen: number } {
    if (packetType === PacketType.Init1) return { id: 101, gen: 0 };
    return {
      id: this.packetCounter[packetType],
      gen: this.generationCounter[packetType],
    };
  }

  private incPacketCounter(packetType: PacketType): void {
    if (packetType === PacketType.Init1) return;
    this.packetCounter[packetType]++;
    if (this.packetCounter[packetType] === 0) {
      this.generationCounter[packetType]++;
    }
  }

  private sendRaw(raw: Buffer): void {
    if (!this.socket || this.state === "disconnected") return;
    const ptByte = raw[MAC_LEN + 4]; // C2S header: MAC(8) + PId(2) + CId(2) + PT(1)
    const ptype = ptByte & 0x0f;
    const pflags = ptByte & 0xf0;
    const pid = raw.readUInt16BE(MAC_LEN);
    this.emit("debug", `[OUT] type=${ptype} id=${pid} flags=0x${pflags.toString(16)} len=${raw.length}`);
    this.socket.send(raw, this.opts.port, this.opts.host);
  }

  // ====== Incoming Packet Handling ======

  private handleIncomingPacket(raw: Buffer): void {
    if (this.state === "disconnected" || raw.length < MAC_LEN + S2C_HEADER_LEN) return;

    // Parse S2C header: MAC(8) + PId(2) + PT(1)
    const packetId = raw.readUInt16BE(MAC_LEN);
    const ptByte = raw[MAC_LEN + 2];
    const packetType = (ptByte & 0x0f) as PacketType;
    const flags = ptByte & 0xf0;

    if (packetType > PacketType.Init1) return;
    if (packetType === PacketType.Init1) {
      if (this.state !== "init" || this.cryptoInitComplete) return;
    } else if (this.state === "init") {
      return;
    } else if (!this.cryptoInitComplete) {
      if (this.state !== "handshake" || !this.alphaTmp || (flags & FLAG_UNENCRYPTED) !== 0 ||
          (packetType !== PacketType.Command && packetType !== PacketType.CommandLow && packetType !== PacketType.Ack)) return;
    }

    // Decrypt. The server bumps its per-type generation each time its 16-bit
    // packet id wraps past 65535. We do NOT track incoming wraps proactively —
    // that is fragile against UDP reordering (a single reordered packet could
    // falsely advance the generation and break the whole session). Instead, when
    // an encrypted packet fails to decrypt, retry with the next generation; if
    // that succeeds the server has wrapped, so persist the bump. EAX is
    // authenticated, so a successful decrypt proves the generation is right.
    // This is self-correcting and a no-op for packets that already decrypt.
    const gen = this.inGenerationCounter[packetType] || 0;
    let data = this.decryptPacket(raw, packetType, packetId, gen, flags);
    if (!data && this.cryptoInitComplete && (flags & FLAG_UNENCRYPTED) === 0 && packetType !== PacketType.Init1) {
      const nextGen = gen + 1;
      const retry = this.decryptPacket(raw, packetType, packetId, nextGen, flags);
      if (retry) {
        this.inGenerationCounter[packetType] = nextGen;
        data = retry;
      }
    }
    if (!data) {
      this.emit("debug", `Failed to decrypt packet type=${packetType} id=${packetId}`);
      return;
    }

    if (packetType !== PacketType.Init1) this.lastMessageTime = Date.now();

    switch (packetType) {
      case PacketType.Init1:
        this.handleInit(data);
        break;
      case PacketType.Command:
      case PacketType.CommandLow:
        this.sendAck(packetId, packetType === PacketType.Command ? PacketType.Ack : PacketType.AckLow);
        this.handleCommandData(data, flags);
        break;
      case PacketType.Ack:
        this.handleAck(data);
        break;
      case PacketType.Ping:
        this.handlePing(packetId);
        break;
      case PacketType.Pong:
        // Pong received, good
        break;
      case PacketType.Voice:
      case PacketType.VoiceWhisper:
        this.emit("voice", data);
        break;
    }
  }

  private sendAck(ackId: number, ackType: PacketType): void {
    const buf = Buffer.alloc(2);
    buf.writeUInt16BE(ackId);
    this.sendOutgoing(buf, ackType);
  }

  private handlePing(packetId: number): void {
    const buf = Buffer.alloc(2);
    buf.writeUInt16BE(packetId);
    this.sendOutgoing(buf, PacketType.Pong);
  }

  private handleAck(data: Buffer): void {
    if (data.length < 2) return;
    const ackedId = data.readUInt16BE(0);
    this.emit("debug", `ACK received for our packet id=${ackedId}`);
    this.resendMap.delete(ackedId);
  }

  // ====== Init Handshake ======

  private handleInit(data: Buffer): void {
    if (this.state !== "init" || this.cryptoInitComplete || data.length < 1) return;
    const step = data[0];

    this.emit("debug", `Init step ${step} received (${data.length} bytes)`);

    switch (step) {
      case 1: {
        // Server response to Init0
        if (this.expectedInitStep !== 1 || data.length !== 21 || !this.initResend) return;
        // The server echoes the Init0 random bytes, in either observed byte order.
        const cookie = this.initResend.raw.subarray(MAC_LEN + C2S_HEADER_LEN + 9, MAC_LEN + C2S_HEADER_LEN + 13);
        const echoed = data.subarray(17, 21);
        if (!echoed.equals(cookie) && !echoed.equals(Buffer.from(cookie).reverse())) return;
        // Build Init2: version(4) + step(1) + serverData(16) + reversedRandom(4)
        const init2 = Buffer.alloc(4 + 1 + 16 + 4);
        init2.writeUInt32BE(INIT_VERSION, 0);
        init2[4] = 0x02; // step 2
        data.subarray(1, 21).copy(init2, 5);
        this.initResend = null;
        this.sendInitPacket(init2);
        break;
      }

      case 3: {
        // Server RSA puzzle
        if (this.expectedInitStep !== 3 || data.length !== 233) return;

        const x = data.subarray(1, 65);
        const n = data.subarray(65, 129);
        const level = data.readUInt32BE(129);
        const serverData = data.subarray(133, 233);

        // Validate before allocating or performing attacker-controlled work.
        if (level > MAX_RSA_LEVEL) return;
        const xBig = BigInt("0x" + x.toString("hex"));
        const nBig = BigInt("0x" + n.toString("hex"));
        if (nBig <= 1n) return;

        this.state = "handshake";
        this.expectedInitStep = null;
        this.initResend = null;
        this.emit("debug", `RSA puzzle level=${level}`);

        // y = x^(2^level) mod n, using exactly level bounded modular squarings.
        let yBig = xBig % nBig;
        for (let i = 0; i < level; i++) yBig = (yBig * yBig) % nBig;

        let yHex = yBig.toString(16);
        while (yHex.length < 128) yHex = "0" + yHex;
        const y = Buffer.from(yHex, "hex");

        // Generate alpha (10 random bytes)
        this.alphaTmp = crypto.randomBytes(10);
        const alpha = this.alphaTmp.toString("base64");
        const omega = this.opts.identity.publicKeyString;

        const initAdd = buildCommand("clientinitiv", {
          alpha,
          omega,
          ot: 1,
          ip: "",
        });
        const textBytes = Buffer.from(initAdd, "utf-8");

        // Build Init4
        const init4 = Buffer.alloc(
          4 + 1 + 64 + 64 + 4 + 100 + 64 + textBytes.length
        );
        init4.writeUInt32BE(INIT_VERSION, 0);
        init4[4] = 0x04; // step 4
        x.copy(init4, 5);
        n.copy(init4, 69);
        init4.writeUInt32BE(level, 133);
        serverData.copy(init4, 137);
        y.copy(init4, 237);
        textBytes.copy(init4, 301);

        this.sendInitPacket(init4);
        break;
      }

      case 0x7f: {
        // Server wants us to restart
        // A restart is a protocol response to Init2, not a way to restart a live session.
        if (this.expectedInitStep !== 3 || this.initRestarts >= MAX_INIT_RESTARTS) return;
        this.initRestarts++;
        this.emit("debug", "Server requested restart, sending Init0 again");
        this.initResend = null;
        const init0 = this.buildInit0();
        this.sendInitPacket(init0);
        break;
      }
    }
  }

  private handleCommandData(data: Buffer, flags: number): void {
    if (this.fragmenting && Date.now() - this.fragmentStartedAt > MAX_FRAGMENT_AGE_MS) {
      this.forceClose();
      this.emit("error", new Error("TeamSpeak command fragment timeout"));
      return;
    }

    // Limit both bytes and fragment count, including zero-length fragments.
    if (data.length + this.fragmentBytes > MAX_COMMAND_BYTES ||
        (this.fragmenting && this.fragmentBuffer.length >= MAX_COMMAND_FRAGMENTS)) {
      this.forceClose();
      this.emit("error", new Error("TeamSpeak command fragment limit exceeded"));
      return;
    }

    if (this.fragmenting) {
      this.fragmentBuffer.push(Buffer.from(data));
      this.fragmentBytes += data.length;
      if (flags & FLAG_FRAGMENTED) {
        const merged = Buffer.concat(this.fragmentBuffer);
        const savedFlags = this.fragmentFlags;
        this.resetFragments();
        this.processCommand(merged, savedFlags);
      }
      return;
    }

    if (flags & FLAG_FRAGMENTED) {
      this.fragmenting = true;
      this.fragmentFlags = flags;
      this.fragmentBuffer = [Buffer.from(data)];
      this.fragmentBytes = data.length;
      this.fragmentStartedAt = Date.now();
      return;
    }

    this.processCommand(data, flags);
  }

  private processCommand(data: Buffer, flags: number = 0): void {
    if (this.state === "disconnected" || this.state === "init") return;
    // Decompress if needed
    if (flags & FLAG_COMPRESSED) {
      try {
        data = qlzDecompress(data);
      } catch {
        this.emit("debug", "Decompression failed");
        return;
      }
    }

    const cmdStr = data.toString("utf-8");
    // Command payloads may contain credentials, tokens, or private messages.
    this.emit("debug", `[CMD IN] ${data.length} bytes`);

    const parsed = parseCommand(cmdStr);
    if (!this.cryptoInitComplete) {
      // Only key setup and protocol errors are meaningful before session crypto.
      if (this.state !== "handshake" || !this.alphaTmp ||
          !["initivexpand", "initivexpand2", "error"].includes(parsed.name)) return;
      if (this.modernHandshakeAlpha && parsed.name !== "error") return;
    } else if (parsed.name === "initivexpand" || parsed.name === "initivexpand2") {
      return;
    }
    if (parsed.name === "initserver" && !this.canAcceptInitServer(parsed.params)) return;
    this.emit("command", parsed);

    switch (parsed.name) {
      case "initivexpand":
        this.handleInitIvExpand(parsed.params);
        break;
      case "initivexpand2":
        this.handleInitIvExpand2(parsed.params);
        break;
      case "initserver":
        this.handleInitServer(parsed.params);
        break;
      case "channellist":
        this.handleChannelList(parsed);
        break;
      case "channellistfinished":
        this.handleChannelListFinished();
        break;
      case "notifyclientleftview":
        if (
          parsed.params.clid &&
          parseInt(parsed.params.clid) === this.clientId
        ) {
          this.cleanup();
        }
        break;
      case "notifytextmessage":
        this.emit("textMessage", parsed.params);
        break;
      case "error": {
        this.emit("ts3error", parsed.params);
        // Fatal TS3 errors: reject connect promise and disconnect immediately
        const errId = parseInt(parsed.params.id || "0");
        if (errId === 2568 || errId === 3329 || errId === 1796) {
          const errMsg = parsed.params.msg || "unknown error";
          this.emit("error", new Error(`TS3 error ${errId}: ${errMsg}`));
          this.disconnect();
        }
        break;
      }
    }
  }

  // ====== Crypto Init (Old Protocol - initivexpand) ======

  private handleInitIvExpand(params: Record<string, string>): void {
    const pendingAlpha = this.alphaTmp;
    if (this.state !== "handshake" || this.cryptoInitComplete || !pendingAlpha || this.modernHandshakeAlpha) return;

    this.emit("debug", "Processing initivexpand (old protocol)");

    try {
      const { alpha, beta, omega } = params;
      // The legacy protocol echoes the client's alpha and supplies a 10-byte beta.
      if (alpha !== pendingAlpha.toString("base64") || !beta || beta.length !== 16 ||
          !omega || omega.length > 256) throw new Error("Invalid legacy parameters");
      const betaBytes = Buffer.from(beta, "base64");
      const omegaBytes = Buffer.from(omega, "base64");
      if (betaBytes.length !== 10 || betaBytes.toString("base64") !== beta ||
          omegaBytes.length === 0 || omegaBytes.toString("base64") !== omega) throw new Error("Invalid legacy encoding");

      const sharedKey = getSharedSecret(this.opts.identity.privateKey, omegaBytes);
      if (sharedKey.length !== 20) throw new Error("Invalid legacy shared secret");

      this.ivStruct = Buffer.from(sharedKey);
      xorInto(this.ivStruct, pendingAlpha, 10);
      xorInto(this.ivStruct.subarray(10), betaBytes, 10);
      sha1(this.ivStruct).copy(this.fakeSignature, 0, 0, MAC_LEN);

      this.initResend = null;
      this.resetFragments();
      this.cryptoInitComplete = true;
      this.alphaTmp = null;
      this.sendClientInit();
    } catch {
      this.forceClose();
      this.emit("error", new Error("TeamSpeak legacy handshake validation failed"));
    }
  }

  // ====== Crypto Init (New Protocol - initivexpand2) ======

  private async handleInitIvExpand2(params: Record<string, string>): Promise<void> {
    const alpha = this.alphaTmp;
    if (this.state !== "handshake" || this.cryptoInitComplete || !alpha || this.modernHandshakeAlpha === alpha) {
      this.emit("debug", "Ignoring unexpected or duplicate initivexpand2");
      return;
    }
    this.modernHandshakeAlpha = alpha;
    let initialized = false;
    const stillCurrent = () => this.state === "handshake" && this.alphaTmp === alpha && !this.cryptoInitComplete;
    this.initResend = null;
    this.emit("debug", "Processing initivexpand2 (new protocol)");

    try {
      // Verify the license signature before parsing it or sending client credentials.
      // This authenticates the signature against the supplied omega key, not a pinned server identity.
      const { licenseBytes, betaBytes } = verifyServerProof(params);
      this.emit("debug", "Server proof verified");
      this.emit("debug", `License received (${licenseBytes.length} bytes)`);
      const blocks = parseLicense(licenseBytes);
      this.emit("debug", `Parsed ${blocks.length} license blocks`);
      const serverKey = await deriveLicenseKey(blocks);
      if (!stillCurrent()) return;
      this.emit("debug", "Derived server key");

      const { publicKey: tempPub, privateKey: tempPriv } = await generateTemporaryKey();
      if (!stillCurrent()) return;

      const ekBase64 = tempPub.toString("base64");
      const toSign = Buffer.concat([tempPub, betaBytes]);
      const signBuf = crypto.sign("SHA256", toSign, this.opts.identity.privateKey);
      const proofBase64 = signBuf.toString("base64");
      const clientEkCmd = buildCommand("clientek", {
        ek: ekBase64,
        proof: proofBase64,
      });
      this.emit("debug", `Sending clientek (${clientEkCmd.length} chars)`);
      this.sendCommand(clientEkCmd);

      const sharedData = await getSharedSecret2(serverKey, tempPriv);
      if (!stillCurrent()) return;
      this.emit("debug", "Shared secret derived");

      this.ivStruct = Buffer.from(sharedData);
      xorInto(this.ivStruct, alpha, 10);
      xorInto(this.ivStruct.subarray(10), betaBytes, betaBytes.length);

      const sig = sha1(this.ivStruct);
      sig.copy(this.fakeSignature, 0, 0, MAC_LEN);
      this.emit("debug", "Session cryptography initialized");

      this.resetFragments();
      this.cryptoInitComplete = true;
      this.alphaTmp = null;
      initialized = true;

      this.sendClientInit();
    } catch {
      if (!stillCurrent() && !initialized) return;
      this.alphaTmp = null;
      this.ivStruct = null;
      this.fakeSignature.fill(0);
      this.cryptoInitComplete = false;
      this.forceClose();
      // No raw parser, key, or signature material in the error event.
      this.emit("error", new Error("TeamSpeak server proof or handshake validation failed"));
    } finally {
      if (this.modernHandshakeAlpha === alpha) this.modernHandshakeAlpha = null;
    }
  }

  // ====== Post-Handshake ======

  private sendClientInit(): void {
    this.emit("debug", "Sending clientinit");

    const identity = this.opts.identity;
    const cmd = buildCommand("clientinit", {
      client_nickname: this.opts.nickname,
      client_version: VERSION_SIGN.version,
      client_platform: VERSION_SIGN.platform,
      client_input_hardware: 1,
      client_output_hardware: 1,
      client_default_channel: this.opts.defaultChannel || "",
      client_default_channel_password: this.opts.channelPassword
        ? hashPassword(this.opts.channelPassword)
        : "",
      client_server_password: this.opts.serverPassword
        ? hashPassword(this.opts.serverPassword)
        : "",
      client_meta_data: "",
      client_version_sign: VERSION_SIGN.sign,
      client_key_offset: identity.keyOffset.toString(),
      client_nickname_phonetic: "",
      client_default_token: "",
      hwid: "",
    });

    this.sendCommand(cmd);
  }

  private canAcceptInitServer(params: Record<string, string>): boolean {
    const id = Number(params.aclid);
    return this.state === "handshake" && this.cryptoInitComplete && this.ivStruct !== null &&
      /^[0-9]{1,5}$/.test(params.aclid ?? "") && id > 0 && id <= 65535;
  }

  private handleInitServer(params: Record<string, string>): void {
    if (!this.canAcceptInitServer(params)) return;
    this.clientId = Number(params.aclid);
    this.emit("debug", `Connected! ClientId=${this.clientId}`);

    this.state = "connected";

    // Start ping timer (every 1 second)
    this.pingTimer = setInterval(() => {
      if (this.state === "connected") {
        this.sendOutgoing(Buffer.alloc(0), PacketType.Ping);
      }
    }, 1000);

    this.emit("connected");
  }

  private handleChannelList(parsed: ParsedCommand): void {
    // Each channellist message may contain one or multiple channel entries (pipe-separated)
    const entries = parsed.groups ?? [parsed.params];
    for (const entry of entries) {
      const cid = parseInt(entry.cid);
      const name = entry.channel_name;
      if (cid && name) {
        this.channelMap.set(name, cid);
      }
    }
    this.emit("debug", `channellist: +${entries.length} channels (total: ${this.channelMap.size})`);
  }

  private handleChannelListFinished(): void {
    this.emit("debug", `Channel list received: ${this.channelMap.size} channel(s)`);

    // Auto-move to defaultChannel if configured
    const target = this.opts.defaultChannel;
    if (!target || !this.clientId) return;

    // Support both channel ID (numeric) and channel name
    let cid: number | undefined;
    const asNum = parseInt(target);
    if (!isNaN(asNum) && String(asNum) === target) {
      // Numeric value → treat as channel ID directly
      cid = asNum;
    } else {
      // String value → look up by channel name
      cid = this.channelMap.get(target);
    }

    if (!cid) {
      this.emit("debug", "Default channel not found");
      return;
    }

    const moveCmd = buildCommand("clientmove", {
      cid,
      clid: this.clientId,
      cpw: this.opts.channelPassword ?? "",
    });
    this.currentChannelId = cid;
    this.emit("debug", `Moving to channel (cid=${cid})`);
    this.sendCommand(moveCmd);
  }

  // ====== Resend Loop ======

  private resendLoop(): void {
    const now = Date.now();

    if (this.fragmenting && now - this.fragmentStartedAt > MAX_FRAGMENT_AGE_MS) {
      this.forceClose();
      this.emit("error", new Error("TeamSpeak command fragment timeout"));
      return;
    }

    // Check init resend
    if (this.initResend) {
      if (now - this.initResend.firstSend > 30000) {
        this.emit("error", new Error("Init timeout"));
        this.cleanup();
        return;
      }
      if (now - this.initResend.lastSend > 1000) {
        this.initResend.lastSend = now;
        this.sendRaw(this.initResend.raw);
      }
    }

    // Check command resends
    for (const [id, pkt] of this.resendMap) {
      if (now - pkt.firstSend > 30000) {
        this.emit("error", new Error(`Packet ${id} timeout`));
        this.cleanup();
        return;
      }
      if (now - pkt.lastSend > 1000) {
        pkt.lastSend = now;
        this.sendRaw(pkt.raw);
      }
    }

    // Check overall timeout
    if (now - this.lastMessageTime > 30000) {
      this.emit("error", new Error("Connection timeout - no response"));
      this.cleanup();
    }
  }
}
