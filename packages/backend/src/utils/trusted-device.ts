import crypto from 'crypto';

export const TRUSTED_DEVICE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const TRUSTED_COOKIE_NAME = 'ts6_trusted';
export const TRUSTED_SELECTOR_PREFIX = 'v2_';

export function hashVerifier(verifier: string): string {
  return crypto.createHash('sha256').update(verifier).digest('hex');
}

/** Mint a fresh trusted-device token. The verifier hash is what gets stored. */
export function mintTrustedToken(): {
  selector: string;
  verifier: string;
  cookieValue: string;
  verifierHash: string;
} {
  const selector = TRUSTED_SELECTOR_PREFIX + crypto.randomBytes(16).toString('hex');
  const verifier = crypto.randomBytes(32).toString('hex');
  return { selector, verifier, cookieValue: `${selector}.${verifier}`, verifierHash: hashVerifier(verifier) };
}

/** Accept only V2 tokens. Legacy credentials require full reauthentication. */
export function splitTrustedToken(value: unknown): { selector: string; verifier: string } | null {
  if (typeof value !== 'string' || value.length !== 100) return null;
  const match = /^(v2_[0-9a-f]{32})\.([0-9a-f]{64})$/.exec(value);
  if (!match) return null;
  return { selector: match[1], verifier: match[2] };
}

/** Constant-time compare of a presented verifier against the stored hash. */
export function verifierMatches(verifier: string, storedHash: string): boolean {
  const a = Buffer.from(hashVerifier(verifier), 'hex');
  const b = Buffer.from(storedHash, 'hex');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Restrict trusted-device browser requests to the configured frontend origin.
 * Network deployments require HTTPS. HTTP is allowed for local development.
 * This is an origin policy, not proof of transport encryption.
 */
export function isTrustedDeviceOrigin(
  frontendUrl: string,
  origin: unknown,
  allowMissingOrigin = false
): boolean {
  try {
    const parsed = new URL(frontendUrl);

    if (parsed.username || parsed.password ||
        parsed.pathname !== '/' ||
        parsed.search || parsed.hash) {
      return false;
    }

    const loopback = ['localhost', '127.0.0.1', '[::1]']
      .includes(parsed.hostname);

    if (parsed.protocol !== 'https:' &&
        !(parsed.protocol === 'http:' && loopback)) {
      return false;
    }

    if (origin === undefined && allowMissingOrigin) {
      return true;
    }

    return typeof origin === 'string' &&
      origin === parsed.origin;
  } catch {
    return false;
  }
}
