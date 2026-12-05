import { createHmac, timingSafeEqual } from 'node:crypto';

import { AppError } from '../../../shared/errors/app-error.js';
import { canonicalJson } from '../../../shared/hashing/canonical-json.js';

/**
 * Signed offline lease claims (T024; ADR-015).
 *
 * A terminal that loses the network still has to prove what it was authorised to spend. The claim
 * binds the card, store, terminal, currency, cap, expiry, lease id and fencing epoch, and is signed
 * with the environment-provided HMAC key. The signature covers the exact encoded payload, so any
 * edit to any field invalidates the token.
 */

export const LEASE_CLAIM_VERSION = 1;

export interface LeaseClaim {
  readonly version: typeof LEASE_CLAIM_VERSION;
  readonly leaseId: string;
  readonly cardId: string;
  readonly storeId: string;
  readonly terminalId: string;
  readonly currencyCode: string;
  /** Positive minor units as a decimal string; JSON has no bigint. */
  readonly authorizedMinor: string;
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly fencingEpoch: string;
}

const CURRENCY_PATTERN = /^[A-Z]{3}$/;
const UNSIGNED_INTEGER_PATTERN = /^\d+$/;

export function signLeaseClaim(claim: LeaseClaim, secret: string): string {
  const encodedPayload = Buffer.from(canonicalJson(claim), 'utf8').toString('base64url');

  return `${encodedPayload}.${signatureFor(encodedPayload, secret)}`;
}

/**
 * Verify a lease token and return its claim.
 *
 * Signature is checked before the payload is parsed, so malformed or tampered content is rejected
 * without trusting anything inside it. Expiry is checked against the supplied clock; a caller that
 * needs database state (status, fencing epoch) must check it separately.
 */
export function verifyLeaseToken(
  token: string,
  secret: string,
  now: Date = new Date(),
): LeaseClaim {
  if (typeof token !== 'string') {
    throw invalidClaim('The lease token must be a string');
  }

  const parts = token.split('.');

  if (parts.length !== 2) {
    throw invalidClaim('The lease token is malformed');
  }

  const [encodedPayload, signature] = parts as [string, string];

  if (!safeEqual(signature, signatureFor(encodedPayload, secret))) {
    throw invalidClaim('The lease token signature does not match');
  }

  let decoded: unknown;

  try {
    decoded = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8'));
  } catch {
    throw invalidClaim('The lease token payload is not valid JSON');
  }

  const claim = parseLeaseClaim(decoded);

  if (Date.parse(claim.expiresAt) <= now.getTime()) {
    throw invalidClaim('The lease has expired');
  }

  return claim;
}

/** Shape validation only; it must never be called before the signature is verified. */
export function parseLeaseClaim(value: unknown): LeaseClaim {
  if (typeof value !== 'object' || value === null) {
    throw invalidClaim('The lease claim is not an object');
  }

  const claim = value as Record<string, unknown>;

  if (claim['version'] !== LEASE_CLAIM_VERSION) {
    throw invalidClaim('The lease claim version is not supported');
  }

  const textFields = [
    'leaseId',
    'cardId',
    'storeId',
    'terminalId',
    'currencyCode',
    'issuedAt',
    'expiresAt',
  ] as const;

  for (const field of textFields) {
    if (typeof claim[field] !== 'string' || claim[field].length === 0) {
      throw invalidClaim(`The lease claim is missing ${field}`);
    }
  }

  const currencyCode = claim['currencyCode'] as string;

  if (!CURRENCY_PATTERN.test(currencyCode)) {
    throw invalidClaim('The lease claim currency is malformed');
  }

  for (const field of ['authorizedMinor', 'fencingEpoch'] as const) {
    const text = claim[field];

    if (typeof text !== 'string' || !UNSIGNED_INTEGER_PATTERN.test(text)) {
      throw invalidClaim(`The lease claim ${field} is not an unsigned integer`);
    }
  }

  const authorizedMinor = claim['authorizedMinor'] as string;
  const fencingEpoch = claim['fencingEpoch'] as string;

  if (BigInt(authorizedMinor) <= 0n || BigInt(fencingEpoch) <= 0n) {
    throw invalidClaim('The lease claim cap and fencing epoch must be positive');
  }

  const issuedAt = Date.parse(claim['issuedAt'] as string);
  const expiresAt = Date.parse(claim['expiresAt'] as string);

  if (!Number.isFinite(issuedAt) || !Number.isFinite(expiresAt) || expiresAt <= issuedAt) {
    throw invalidClaim('The lease claim timestamps are invalid');
  }

  return {
    version: LEASE_CLAIM_VERSION,
    leaseId: claim['leaseId'] as string,
    cardId: claim['cardId'] as string,
    storeId: claim['storeId'] as string,
    terminalId: claim['terminalId'] as string,
    currencyCode,
    authorizedMinor,
    issuedAt: claim['issuedAt'] as string,
    expiresAt: claim['expiresAt'] as string,
    fencingEpoch,
  };
}

function signatureFor(encodedPayload: string, secret: string): string {
  return createHmac('sha256', secret).update(encodedPayload).digest('base64url');
}

function safeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left, 'utf8');
  const rightBuffer = Buffer.from(right, 'utf8');

  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function invalidClaim(message: string): AppError {
  return new AppError('LEASE_CLAIM_INVALID', message);
}
