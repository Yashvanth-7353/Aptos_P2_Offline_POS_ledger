import { describe, expect, it } from 'vitest';

import { APP_ERROR_CODES, AppError } from '../shared/errors/app-error.js';
import { HTTP_STATUS_BY_ERROR_CODE, toErrorResponse } from './error-response.js';

describe('HTTP_STATUS_BY_ERROR_CODE', () => {
  it('maps every documented code to a status', () => {
    expect(Object.keys(HTTP_STATUS_BY_ERROR_CODE).sort()).toEqual([...APP_ERROR_CODES].sort());
    expect(HTTP_STATUS_BY_ERROR_CODE.VALIDATION_ERROR).toBe(400);
    expect(HTTP_STATUS_BY_ERROR_CODE.UNAUTHENTICATED_TERMINAL).toBe(401);
    expect(HTTP_STATUS_BY_ERROR_CODE.TERMINAL_NOT_AUTHORIZED_FOR_STORE).toBe(403);
    expect(HTTP_STATUS_BY_ERROR_CODE.EVENT_NOT_FOUND).toBe(404);
    expect(HTTP_STATUS_BY_ERROR_CODE.EVENT_ID_PAYLOAD_CONFLICT).toBe(409);
    expect(HTTP_STATUS_BY_ERROR_CODE.INSUFFICIENT_OFFLINE_AUTHORITY).toBe(409);
    expect(HTTP_STATUS_BY_ERROR_CODE.BUSINESS_RULE_VIOLATION).toBe(422);
    expect(HTTP_STATUS_BY_ERROR_CODE.EVENT_QUARANTINED).toBe(422);
    expect(HTTP_STATUS_BY_ERROR_CODE.RATE_LIMITED).toBe(429);
    expect(HTTP_STATUS_BY_ERROR_CODE.INTERNAL_ERROR).toBe(500);
    expect(HTTP_STATUS_BY_ERROR_CODE.DATABASE_UNAVAILABLE).toBe(503);
  });
});

describe('toErrorResponse', () => {
  it('keeps the authored message and details of a validation error', () => {
    const response = toErrorResponse(
      new AppError('VALIDATION_ERROR', 'Invalid POS event', {
        details: [{ path: 'payload.lines', message: 'Required' }],
      }),
    );

    expect(response.statusCode).toBe(400);
    expect(response.body).toEqual({
      code: 'VALIDATION_ERROR',
      message: 'Invalid POS event',
      details: [{ path: 'payload.lines', message: 'Required' }],
    });
  });

  it('adds the correlation id when one is supplied', () => {
    const response = toErrorResponse(new AppError('BATCH_NOT_FOUND', 'Batch not found'), 'req-1');

    expect(response.body.correlationId).toBe('req-1');
  });

  it('never echoes an unexpected error message, SQL or stack', () => {
    const failure = new Error('SELECT * FROM pos_events failed: relation "x" does not exist');
    const response = toErrorResponse(failure);

    expect(response.statusCode).toBe(500);
    expect(response.body.code).toBe('INTERNAL_ERROR');
    expect(response.body.message).not.toContain('pos_events');
    expect(response.body.message).not.toContain('SELECT');
    expect(JSON.stringify(response.body)).not.toContain('at ');
  });

  it('uses a generic message for internal and availability errors even when one is supplied', () => {
    const internal = toErrorResponse(
      new AppError('INTERNAL_ERROR', 'pg: password authentication failed for user "aptos"'),
    );
    const unavailable = toErrorResponse(
      new AppError('DATABASE_UNAVAILABLE', 'connect ECONNREFUSED 127.0.0.1:5432'),
    );

    expect(internal.body.message).toBe('An unexpected error occurred');
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.body.message).toBe('The service is temporarily unavailable');
    expect(JSON.stringify(internal.body)).not.toContain('password');
    expect(JSON.stringify(unavailable.body)).not.toContain('5432');
  });

  it('maps a thrown non-Error value to the same safe response', () => {
    const response = toErrorResponse('boom');

    expect(response.statusCode).toBe(500);
    expect(response.body.code).toBe('INTERNAL_ERROR');
    expect(response.body.message).toBe('An unexpected error occurred');
  });

  it('exposes business codes with their own status', () => {
    expect(
      toErrorResponse(new AppError('INSUFFICIENT_BALANCE', 'Insufficient balance')).statusCode,
    ).toBe(409);
    expect(toErrorResponse(new AppError('EVENT_QUARANTINED', 'Event quarantined')).statusCode).toBe(
      422,
    );
    expect(toErrorResponse(new AppError('RATE_LIMITED', 'Too many requests')).statusCode).toBe(429);
  });
});
