import * as crypto from 'node:crypto';
import { MAX_LICENSE_BYTES } from './license-limits.js';

// libtomcrypt public key encoding used by TeamSpeak's omega field:
// DER SEQUENCE containing public-key flags, curve size, and two positive coordinates.
// A P-256 public key is short enough that all canonical DER lengths are single-byte.
function importServerKey(der: Buffer): crypto.KeyObject {
  if (der.length < 15 || der.length > 79 || der[0] !== 0x30 || der[1] !== der.length - 2) {
    throw new Error('Invalid server public key');
  }
  const header = Buffer.from([0x03, 0x02, 0x07, 0x00, 0x02, 0x01, 0x20]);
  if (!der.subarray(2, 9).equals(header)) throw new Error('Invalid server public key');
  let offset = 9;
  function coordinate(): Buffer {
    if (offset + 2 > der.length || der[offset++] !== 0x02) throw new Error('Invalid coordinate');
    const length = der[offset++];
    if (length < 1 || length > 33 || offset + length > der.length) throw new Error('Invalid coordinate length');
    let value = der.subarray(offset, offset + length);
    offset += length;
    if ((value[0] & 0x80) !== 0) throw new Error('Negative coordinate');
    if (value.length > 1 && value[0] === 0) {
      if ((value[1] & 0x80) === 0) throw new Error('Non-canonical coordinate');
      value = value.subarray(1);
    }
    if (value.length > 32) throw new Error('Oversized coordinate');
    const padded = Buffer.alloc(32);
    value.copy(padded, 32 - value.length);
    return padded;
  }
  const x = coordinate();
  const y = coordinate();
  if (offset !== der.length) throw new Error('Unexpected public key data');

  // OpenSSL validates that the uncompressed point belongs to P-256.
  crypto.ECDH.convertKey(Buffer.concat([Buffer.from([4]), x, y]), 'prime256v1', undefined, undefined, 'uncompressed');
  return crypto.createPublicKey({
    key: { kty: 'EC', crv: 'P-256', x: x.toString('base64url'), y: y.toString('base64url') },
    format: 'jwk',
  });
}

function decodeBase64(value: string | undefined, maxChars?: number): Buffer {
  if (!value || (maxChars !== undefined && value.length > maxChars)) throw new Error('Missing or oversized handshake field');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length === 0 || bytes.toString('base64') !== value) throw new Error('Invalid base64 handshake field');
  return bytes;
}

/**
 * Verify the initivexpand2 license proof (ECDSA P-256 / SHA-256, DER signature)
 * against the server's supplied omega public key. Protocol consistency check,
 * not server identity pinning or full license-chain validation.
 */
export function verifyServerProof(params: Record<string, string>): { licenseBytes: Buffer; betaBytes: Buffer } {
  const licenseBytes = decodeBase64(params.l, 4 * Math.ceil(MAX_LICENSE_BYTES / 3));
  if (licenseBytes.length > MAX_LICENSE_BYTES) throw new Error('Oversized license');
  const betaBytes = decodeBase64(params.beta, 72);
  if (betaBytes.length !== 54) throw new Error('Invalid beta length');
  const omegaBytes = decodeBase64(params.omega, 108);
  const proofBytes = decodeBase64(params.proof, 96);
  if (proofBytes.length < 8 || proofBytes.length > 72) throw new Error('Invalid proof length');
  const key = importServerKey(omegaBytes);
  if (!crypto.verify('sha256', licenseBytes, { key, dsaEncoding: 'der' }, proofBytes)) {
    throw new Error('Invalid server proof');
  }
  return { licenseBytes, betaBytes };
}
