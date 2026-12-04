import { describe, expect, it } from 'vitest';

import { APP_ERROR_CODES, AppError, isAppError } from './app-error.js';

describe('AppError', () => {
  it('carries a stable code, message and structured details', () => {
    const error = new AppError('VALIDATION_ERROR', 'Invalid POS event', {
      details: [{ path: 'payload.lines', message: 'Required' }],
    });

    expect(error.code).toBe('VALIDATION_ERROR');
    expect(error.message).toBe('Invalid POS event');
    expect(error.name).toBe('AppError');
    expect(error.details).toEqual([{ path: 'payload.lines', message: 'Required' }]);
    expect(error).toBeInstanceOf(Error);
  });

  it('preserves an underlying cause without exposing it as the message', () => {
    const databaseError = new Error('connection refused at 127.0.0.1:5432');
    const error = new AppError('DATABASE_UNAVAILABLE', 'The database is unavailable', {
      cause: databaseError,
    });

    expect(error.cause).toBe(databaseError);
    expect(error.message).not.toContain('5432');
  });

  it('is recognised by the type guard and not by plain errors', () => {
    expect(isAppError(new AppError('INTERNAL_ERROR', 'boom'))).toBe(true);
    expect(isAppError(new Error('boom'))).toBe(false);
    expect(isAppError('boom')).toBe(false);
  });

  it('exposes exactly the documented code set', () => {
    expect(new Set(APP_ERROR_CODES).size).toBe(APP_ERROR_CODES.length);
    expect(APP_ERROR_CODES).toContain('INSUFFICIENT_OFFLINE_AUTHORITY');
    expect(APP_ERROR_CODES).toContain('DATABASE_UNAVAILABLE');
  });
});
