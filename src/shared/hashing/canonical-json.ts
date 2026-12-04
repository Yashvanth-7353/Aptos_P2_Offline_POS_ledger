import { createHash } from 'node:crypto';

import { AppError } from '../errors/app-error.js';

/**
 * Canonical JSON and SHA-256.
 *
 * Ordinary `JSON.stringify` is not canonical: two equal objects with different key insertion order
 * produce different strings, which would make the same POS payload hash differently after a
 * round-trip through any serializer. Canonical serialization sorts object keys by UTF-16 code unit,
 * emits no whitespace, and preserves array order, so identical logical values produce identical
 * bytes. This is the documented subset used by the project; it is not a general JCS implementation.
 */

const SUPPORTED_NUMBER_MESSAGE = 'canonicalJson only supports finite JSON numbers';

export function canonicalJson(value: unknown): string {
  return serialize(value, new Set());
}

/** SHA-256 of the canonical serialization, lowercase hex. */
export function hashCanonical(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}

/** SHA-256 of a UTF-8 string, lowercase hex. */
export function sha256Hex(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function serialize(value: unknown, seen: Set<object>): string {
  if (value === null) {
    return 'null';
  }

  switch (typeof value) {
    case 'string':
      return JSON.stringify(value);
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) {
        throw new AppError('VALIDATION_ERROR', SUPPORTED_NUMBER_MESSAGE);
      }
      // Convert -0 to 0: JSON has no negative zero, and two equal values must hash equally.
      return JSON.stringify(value === 0 ? 0 : value);
    case 'object':
      return Array.isArray(value) ? serializeArray(value, seen) : serializeObject(value, seen);
    default:
      throw new AppError(
        'VALIDATION_ERROR',
        `canonicalJson does not support values of type ${typeof value}`,
      );
  }
}

function serializeArray(value: unknown[], seen: Set<object>): string {
  guardCycle(value, seen);

  try {
    return `[${value.map((item) => serialize(item, seen)).join(',')}]`;
  } finally {
    seen.delete(value);
  }
}

function serializeObject(value: object, seen: Set<object>): string {
  guardCycle(value, seen);

  try {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();

    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${serialize(record[key], seen)}`)
      .join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

function guardCycle(value: object, seen: Set<object>): void {
  if (seen.has(value)) {
    throw new AppError('VALIDATION_ERROR', 'canonicalJson cannot serialize a circular structure');
  }

  seen.add(value);
}
