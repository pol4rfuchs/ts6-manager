import * as crypto from "crypto";
import { sha512 } from "./crypto.js";
import { MAX_LICENSE_BYTES } from "./license-limits.js";

// We use libsodium-wrappers-sumo for Ed25519 point operations
let sodium: any = null;

async function getSodium() {
  if (!sodium) {
    const mod = await import("libsodium-wrappers-sumo");
    await mod.default.ready;
    sodium = mod.default;
  }
  return sodium;
}

// License root key (Ed25519 point, compressed)
const LICENSE_ROOT_KEY = Buffer.from([
  0xcd, 0x0d, 0xe2, 0xae, 0xd4, 0x63, 0x45, 0x50, 0x9a, 0x7e, 0x3c, 0xfd,
  0x8f, 0x68, 0xb3, 0xdc, 0x75, 0x55, 0xb2, 0x9d, 0xcc, 0xec, 0x73, 0xcd,
  0x18, 0x75, 0x0f, 0x99, 0x38, 0x12, 0x40, 0x8a,
]);

interface LicenseBlock {
  key: Buffer; // 32 bytes
  hash: Buffer; // 32 bytes (first 32 of SHA-512 of block content)
  type: number;
}

const BLOCK_HEADER_BYTES = 42;
const MAX_LICENSE_BLOCKS = 8;
const LICENSE_TIME_OFFSET = 0x50e22700;

// The modern handshake requires a server license followed by an ephemeral key.
// Zero or more intermediate blocks may precede the server block.
function validateChainShape(blocks: LicenseBlock[]): void {
  if (blocks.length < 2 || blocks.length > MAX_LICENSE_BLOCKS) {
    throw new Error("Invalid license chain length");
  }
  for (let i = 0; i < blocks.length; i++) {
    const { type, key, hash } = blocks[i];
    const validType = i === blocks.length - 1 ? type === 32
      : i === blocks.length - 2 ? type === 2 || type === 8
      : type === 0;
    if (!validType || key.length !== 32 || hash.length !== 32) {
      throw new Error("Invalid license chain block");
    }
  }
}

export function parseLicense(data: Buffer): LicenseBlock[] {
  if (data.length < 1 || data.length > MAX_LICENSE_BYTES) throw new Error("Invalid license size");
  if (data[0] !== 1) throw new Error("Unsupported license version");

  const blocks: LicenseBlock[] = [];
  const now = Math.floor(Date.now() / 1000);
  let parentStart = 0;
  let parentEnd = Number.MAX_SAFE_INTEGER;
  let pos = 1;

  while (pos < data.length) {
    if (blocks.length >= MAX_LICENSE_BLOCKS) throw new Error("Too many license blocks");
    if (data.length - pos < BLOCK_HEADER_BYTES) throw new Error("License block too short");
    if (data[pos] !== 0) throw new Error("Invalid license key kind");

    const key = data.subarray(pos + 1, pos + 33);
    const blockType = data[pos + 33];
    const validFrom = data.readUInt32BE(pos + 34) + LICENSE_TIME_OFFSET;
    const validUntil = data.readUInt32BE(pos + 38) + LICENSE_TIME_OFFSET;

    if (validFrom > validUntil || now < validFrom || now > validUntil ||
        validFrom < parentStart || validUntil > parentEnd) {
      throw new Error("Invalid license validity period");
    }

    let blockEnd = pos + BLOCK_HEADER_BYTES;
    switch (blockType) {
      case 0: // Intermediate (4-byte prefix and terminated issuer)
        blockEnd = endOfIssuer(data, blockEnd + 4);
        break;
      case 2: // TS3 Server (5-byte prefix and terminated issuer)
        blockEnd = endOfIssuer(data, blockEnd + 5);
        break;
      case 8: { // TS5 Server
        if (data.length - blockEnd < 2) throw new Error("Truncated TS5 license header");
        const propCount = data[blockEnd + 1];
        blockEnd += 2;
        for (let i = 0; i < propCount; i++) {
          if (blockEnd >= data.length) throw new Error("Missing TS5 license property");
          const propLen = data[blockEnd];
          const propEnd = blockEnd + 1 + propLen;
          // Length includes the property ID and data type.
          if (propLen < 2 || propEnd > data.length) throw new Error("Truncated TS5 license property");
          const id = data[blockEnd + 1];
          const type = data[blockEnd + 2];
          if (((id === 1 || id === 3) && type !== 1) || (id === 2 && type !== 0)) {
            throw new Error("Invalid TS5 license property type");
          }
          if ((type === 0 && (propLen < 3 || data[propEnd - 1] !== 0)) ||
              ((type === 1 || type === 3) && propLen !== 6) ||
              ((type === 2 || type === 4) && propLen !== 10)) {
            throw new Error("Invalid TS5 license property length");
          }
          // Unknown property IDs/types remain opaque for forward compatibility.
          blockEnd = propEnd;
        }
        break;
      }
      case 32: // Ephemeral
        break;
      default:
        throw new Error("Invalid license block type");
    }

    const hash = sha512(data.subarray(pos + 1, blockEnd)).subarray(0, 32);
    blocks.push({
      key: Buffer.from(key),
      hash: Buffer.from(hash),
      type: blockType,
    });
    parentStart = validFrom;
    parentEnd = validUntil;
    pos = blockEnd;
  }

  validateChainShape(blocks);
  return blocks;
}

function endOfIssuer(data: Buffer, start: number): number {
  if (start >= data.length) throw new Error("Truncated license issuer");
  const terminator = data.indexOf(0, start);
  if (terminator === -1) throw new Error("Non-null-terminated string in license");
  return terminator + 1;
}

// Derive the final public key from the license chain
export async function deriveLicenseKey(blocks: LicenseBlock[]): Promise<Buffer> {
  validateChainShape(blocks);
  await getSodium();
  let parentKey: Buffer = Buffer.from(LICENSE_ROOT_KEY);

  for (const block of blocks) {
    parentKey = deriveBlockKey(block.key, block.hash, parentKey);
  }

  return parentKey;
}

function deriveBlockKey(
  blockKey: Buffer,
  hash: Buffer,
  parentKey: Buffer
): Buffer {
  if (!sodium.crypto_core_ed25519_is_valid_point(new Uint8Array(blockKey))) {
    throw new Error("Invalid license block public key");
  }
  const scalar = Buffer.from(hash);
  scalar[0] &= 0xf8;
  scalar[31] &= 0x3f;
  scalar[31] |= 0x40;

  const mulResult = Buffer.from(
    sodium.crypto_scalarmult_ed25519_noclamp(
      new Uint8Array(scalar),
      new Uint8Array(blockKey)
    )
  );

  const result = Buffer.from(
    sodium.crypto_core_ed25519_add(
      new Uint8Array(mulResult),
      new Uint8Array(parentKey)
    )
  );

  if (!sodium.crypto_core_ed25519_is_valid_point(new Uint8Array(result))) {
    throw new Error("Invalid derived license public key");
  }
  return result;
}

// Compute shared secret for new protocol (initivexpand2)
export async function getSharedSecret2(
  serverDerivedKey: Buffer,
  tempPrivateKey: Buffer
): Promise<Buffer> {
  await getSodium();

  const privKeyCopy = Buffer.from(tempPrivateKey);
  privKeyCopy[31] &= 0x7f;

  const mulResult = Buffer.from(
    sodium.crypto_scalarmult_ed25519_noclamp(
      new Uint8Array(privKeyCopy),
      new Uint8Array(serverDerivedKey)
    )
  );

  return sha512(mulResult);
}

// Generate a temporary Ed25519 keypair
export async function generateTemporaryKey(): Promise<{
  publicKey: Buffer;
  privateKey: Buffer;
}> {
  await getSodium();

  const privateKey = Buffer.from(crypto.randomBytes(32));
  privateKey[0] &= 248;
  privateKey[31] &= 127;
  privateKey[31] |= 64;

  const publicKey = Buffer.from(
    sodium.crypto_scalarmult_ed25519_base_noclamp(
      new Uint8Array(privateKey)
    )
  );

  return { publicKey, privateKey };
}
