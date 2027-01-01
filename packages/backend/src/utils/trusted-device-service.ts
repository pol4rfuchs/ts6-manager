import type { Response } from 'express';
import {
  mintTrustedToken,
  splitTrustedToken,
  verifierMatches,
  TRUSTED_DEVICE_TTL_MS,
  TRUSTED_COOKIE_NAME,
} from './trusted-device.js';


/** Create a TrustedDevice row for the user and set the cookie on the response. */
export async function createTrustedDevice(
  prisma: any,
  res: Response,
  userId: number,
  userAgent: string | undefined,
  ipAddress: string | undefined,
): Promise<void> {
  const { selector, cookieValue, verifierHash } = mintTrustedToken();
  const expiresAt = new Date(Date.now() + TRUSTED_DEVICE_TTL_MS);
  await prisma.trustedDevice.create({
    data: { userId, selector, verifierHash, expiresAt, userAgent: userAgent ?? null, ipAddress: ipAddress ?? null },
  });
  // A trusted-device token can bypass password and MFA.
  // Never downgrade its cookie security based on NODE_ENV.
  res.cookie(TRUSTED_COOKIE_NAME, cookieValue, {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    path: '/api/auth',
    maxAge: TRUSTED_DEVICE_TTL_MS,
  });
}

/** Clear the trusted cookie on the response. */
export function clearTrustedCookie(res: Response): void {
  res.clearCookie(TRUSTED_COOKIE_NAME, {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    path: '/api/auth',
  });
}

/**
 * Read-only validation. Never delete or rotate a device on a failed lookup.
 * Account-state gating remains the caller's responsibility.
 */
export async function resolveTrustedCookie(
  prisma: any,
  cookieValue: unknown
): Promise<any | null> {
  const split = splitTrustedToken(cookieValue);
  if (!split) return null;

  const device = await prisma.trustedDevice.findUnique({
    where: { selector: split.selector },
    include: { user: true },
  });

  if (!device || device.expiresAt.getTime() <= Date.now()) return null;

  if (!verifierMatches(split.verifier, device.verifierHash)) {
    return null;
  }

  return device.user;
}

export type RotatedTrustedCookie = {
  cookieValue: string;
  expiresAt: Date;
};

/**
 * Atomically consume the old verifier and replace it.
 * Call inside the same transaction that creates the login session.
 */
export async function rotateTrustedCookie(
  prisma: any,
  cookieValue: unknown,
  userId: number
): Promise<RotatedTrustedCookie | null> {
  const split = splitTrustedToken(cookieValue);
  if (!split) return null;

  const device = await prisma.trustedDevice.findUnique({
    where: { selector: split.selector },
  });

  if (!device || device.userId !== userId) return null;

  const now = new Date();
  if (device.expiresAt <= now) return null;

  if (!verifierMatches(split.verifier, device.verifierHash)) {
    return null;
  }

  const { verifier, verifierHash } = mintTrustedToken();

  // Compare-and-swap: a concurrent request cannot consume the old
  // credential after another request has already rotated it.
  const updated = await prisma.trustedDevice.updateMany({
    where: {
      id: device.id,
      userId,
      selector: split.selector,
      verifierHash: device.verifierHash,
      expiresAt: { gt: now },
    },
    data: {
      verifierHash,
      lastUsedAt: now,
    },
  });

  if (updated.count !== 1) return null;

  return {
    cookieValue: [split.selector, verifier].join('.'),
    expiresAt: device.expiresAt,
  };
}

/** Send the replacement cookie only after the transaction commits. */
export function writeRotatedTrustedCookie(
  res: Response,
  rotated: RotatedTrustedCookie
): void {
  const remaining = rotated.expiresAt.getTime() - Date.now();
  if (remaining <= 0) return;

  res.cookie(TRUSTED_COOKIE_NAME, rotated.cookieValue, {
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    path: '/api/auth',
    maxAge: Math.min(remaining, TRUSTED_DEVICE_TTL_MS),
  });
}
