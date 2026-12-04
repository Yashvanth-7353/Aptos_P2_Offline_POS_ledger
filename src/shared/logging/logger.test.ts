import { Writable } from 'node:stream';

import type { Logger } from 'pino';
import { describe, expect, it } from 'vitest';

import { REDACTED, createLogger, createRequestLogger, newRequestId } from './logger.js';

interface LogCapture {
  readonly logger: Logger;
  readonly text: () => string;
  readonly records: () => Record<string, unknown>[];
}

/** Capture Pino output in memory so assertions read the real serialized record. */
function captureLogs(level: 'trace' | 'info' | 'warn' = 'info'): LogCapture {
  const chunks: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer | string, _encoding: BufferEncoding, callback: (error?: Error) => void) {
      chunks.push(chunk.toString());
      callback();
    },
  });

  const logger = createLogger({ level, environment: 'test' }, destination);

  return {
    logger,
    text: () => chunks.join(''),
    records: () =>
      chunks
        .join('')
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

describe('createLogger', () => {
  it('writes newline-delimited JSON with service and environment base fields', () => {
    const capture = captureLogs();
    capture.logger.info({ batchId: 'batch-1' }, 'batch accepted');

    const [record] = capture.records();

    expect(record).toMatchObject({
      level: 30,
      service: 'aptos-p2-pos-ledger',
      env: 'test',
      batchId: 'batch-1',
      msg: 'batch accepted',
    });
    expect(typeof record?.['time']).toBe('string');
  });

  it('does not emit records below the configured level', () => {
    const capture = captureLogs('warn');
    capture.logger.info('dropped');
    capture.logger.warn('kept');

    expect(capture.records()).toHaveLength(1);
    expect(capture.records()[0]).toMatchObject({ msg: 'kept' });
  });

  it('redacts top-level credential fields', () => {
    const capture = captureLogs();
    capture.logger.info(
      {
        authorization: 'Bearer terminal-token-value',
        token: 'raw-token-value',
        password: 'p4ssw0rd-value',
        leaseToken: 'signed-lease-token-value',
      },
      'redaction check',
    );

    const text = capture.text();

    expect(text).not.toContain('terminal-token-value');
    expect(text).not.toContain('raw-token-value');
    expect(text).not.toContain('p4ssw0rd-value');
    expect(text).not.toContain('signed-lease-token-value');
    expect(capture.records()[0]).toMatchObject({
      authorization: REDACTED,
      token: REDACTED,
      password: REDACTED,
      leaseToken: REDACTED,
    });
  });

  it('redacts HTTP header paths used by terminal authentication', () => {
    const capture = captureLogs();
    capture.logger.info(
      {
        req: {
          headers: {
            authorization: 'Bearer header-token-value',
            'x-terminal-token': 'header-terminal-token-value',
            'content-type': 'application/json',
          },
        },
      },
      'request received',
    );

    const text = capture.text();

    expect(text).not.toContain('header-token-value');
    expect(text).not.toContain('header-terminal-token-value');
    expect(text).toContain('application/json');
  });

  it('redacts nested lease tokens without hiding the surrounding object', () => {
    const capture = captureLogs();
    capture.logger.info(
      { lease: { leaseId: 'lease-1', leaseToken: 'nested-lease-token-value' } },
      'lease issued',
    );

    const text = capture.text();

    expect(text).not.toContain('nested-lease-token-value');
    expect(capture.records()[0]).toMatchObject({
      lease: { leaseId: 'lease-1', leaseToken: REDACTED },
    });
  });
});

describe('createRequestLogger', () => {
  it('binds request and correlation identifiers on the child logger', () => {
    const capture = captureLogs();
    const requestLogger = createRequestLogger(capture.logger, {
      requestId: 'req-1',
      correlationId: 'corr-1',
      terminalId: 'TERM-12-03',
      storeId: 'STORE-12',
    });

    requestLogger.info('handled');

    expect(capture.records()[0]).toMatchObject({
      requestId: 'req-1',
      correlationId: 'corr-1',
      terminalId: 'TERM-12-03',
      storeId: 'STORE-12',
      msg: 'handled',
    });
  });

  it('omits absent optional context fields instead of logging undefined', () => {
    const capture = captureLogs();
    const requestLogger = createRequestLogger(capture.logger, { requestId: 'req-2' });

    requestLogger.info('handled');

    expect(capture.records()[0]).not.toHaveProperty('correlationId');
    expect(capture.records()[0]).not.toHaveProperty('batchId');
  });

  it('keeps redaction active on child loggers', () => {
    const capture = captureLogs();
    const requestLogger = createRequestLogger(capture.logger, { requestId: 'req-3' });

    requestLogger.info({ token: 'child-token-value' }, 'redaction check');

    expect(capture.text()).not.toContain('child-token-value');
    expect(capture.records()[0]).toMatchObject({ token: REDACTED });
  });
});

describe('newRequestId', () => {
  it('returns unique UUID identifiers', () => {
    const first = newRequestId();
    const second = newRequestId();

    expect(first).not.toBe(second);
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });
});
