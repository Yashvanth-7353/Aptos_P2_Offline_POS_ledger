import { AppError, isAppError } from '../../../shared/errors/app-error.js';
import { parsePosEvent, type PosEvent } from '../../../shared/events/pos-event.js';
import { canonicalJson, hashCanonical } from '../../../shared/hashing/canonical-json.js';
import {
  DEFAULT_RETRY_POLICY,
  retryDelayMs,
  type RetryPolicyOptions,
} from '../domain/retry-policy.js';
import type { BatchSubmission, BatchTransport } from './batch-transport.js';
import type { OutboxBatchCandidate, OutboxPort } from './outbox-port.js';

/**
 * Offline-first batch upload.
 *
 * While offline the terminal keeps recording locally and sends nothing. When online, it uploads one
 * batch at a time: the batch identity and payload are formed once, a failure keeps every member
 * pending with a bounded exponential retry, and a member becomes `ACKNOWLEDGED` only after the API
 * confirmed durable acceptance (`ADR-004`, `ADR-006`).
 */

export type SimulatorMode = 'ONLINE' | 'OFFLINE';

export interface BatchUploaderOptions {
  /** Event-count limit for one batch. */
  readonly maxEvents?: number;
  /** Byte limit for one batch's canonical payload; one event is still sent when it alone is larger. */
  readonly maxBytes?: number;
  readonly retryPolicy?: RetryPolicyOptions;
  readonly random?: () => number;
}

export type UploadOutcome =
  | { readonly kind: 'OFFLINE'; readonly pending: number }
  | { readonly kind: 'IDLE' }
  | { readonly kind: 'ACKNOWLEDGED'; readonly batchId: string; readonly eventCount: number }
  | {
      readonly kind: 'SCHEDULED';
      readonly batchId: string;
      readonly errorCode: string;
      readonly retryAt: string;
    };

const DEFAULT_MAX_EVENTS = 200;
const DEFAULT_MAX_BYTES = 262_144;

interface BuiltBatch {
  readonly submission: BatchSubmission;
  readonly keptEventIds: readonly string[];
  readonly excludedEventIds: readonly string[];
  /** Highest attempt count among the sent members; the next failure is one more. */
  readonly maxAttempt: number;
}

export class BatchUploader {
  readonly #outbox: OutboxPort;
  readonly #transport: BatchTransport;
  readonly #now: () => Date;
  readonly #maxEvents: number;
  readonly #maxBytes: number;
  readonly #retryPolicy: RetryPolicyOptions;
  readonly #random: () => number;
  #mode: SimulatorMode = 'ONLINE';

  constructor(
    outbox: OutboxPort,
    transport: BatchTransport,
    now: () => Date,
    options: BatchUploaderOptions = {},
  ) {
    this.#outbox = outbox;
    this.#transport = transport;
    this.#now = now;
    this.#maxEvents = assertPositive(options.maxEvents ?? DEFAULT_MAX_EVENTS, 'maxEvents');
    this.#maxBytes = assertPositive(options.maxBytes ?? DEFAULT_MAX_BYTES, 'maxBytes');
    this.#retryPolicy = options.retryPolicy ?? DEFAULT_RETRY_POLICY;
    this.#random = options.random ?? Math.random;
  }

  get mode(): SimulatorMode {
    return this.#mode;
  }

  setMode(mode: SimulatorMode): void {
    this.#mode = mode;
  }

  /**
   * Attempt at most one batch.
   *
   * Sending is attempted only when a batch is due; a batch that failed earlier waits for its
   * `next_attempt_at`, so a tight caller loop cannot turn one outage into a retry storm.
   */
  async uploadNextBatch(): Promise<UploadOutcome> {
    if (this.#mode === 'OFFLINE') {
      return { kind: 'OFFLINE', pending: this.#outbox.countPending() };
    }

    const candidate = this.#outbox.findNextBatch(this.#maxEvents);

    if (candidate === undefined) {
      return { kind: 'IDLE' };
    }

    const built = this.#buildBatch(candidate);

    if (built.excludedEventIds.length > 0) {
      this.#outbox.trimBatch(candidate.batchId, built.excludedEventIds);
    }

    try {
      const acceptance = await this.#transport.send(built.submission);
      this.#outbox.markAcknowledged(candidate.batchId, acceptance.acknowledgedAt);

      return {
        kind: 'ACKNOWLEDGED',
        batchId: candidate.batchId,
        eventCount: built.keptEventIds.length,
      };
    } catch (error) {
      const errorCode = isAppError(error) ? error.code : 'INTERNAL_ERROR';
      const delay = retryDelayMs(built.maxAttempt + 1, this.#random, this.#retryPolicy);
      const retryAt = new Date(this.#now().getTime() + delay).toISOString();

      this.#outbox.recordAttemptFailure(candidate.batchId, errorCode, retryAt);

      return { kind: 'SCHEDULED', batchId: candidate.batchId, errorCode, retryAt };
    }
  }

  #buildBatch(candidate: OutboxBatchCandidate): BuiltBatch {
    const events: PosEvent[] = [];
    const keptEventIds: string[] = [];
    let maxAttempt = 0;

    for (const row of candidate.rows) {
      const event = parsePosEvent(JSON.parse(row.eventJson) as unknown);
      const candidateEvents = [...events, event];
      const size = Buffer.byteLength(
        canonicalJson({
          batchId: candidate.batchId,
          terminalId: candidate.terminalId,
          storeId: candidate.storeId,
          events: candidateEvents,
        }),
        'utf8',
      );

      // Always keep the first event: an event larger than the limit could otherwise never upload.
      if (events.length > 0 && size > this.#maxBytes) {
        break;
      }

      events.push(event);
      keptEventIds.push(row.eventId);
      maxAttempt = Math.max(maxAttempt, row.attemptCount);
    }

    const payload = {
      batchId: candidate.batchId,
      terminalId: candidate.terminalId,
      storeId: candidate.storeId,
      events,
    };

    return {
      submission: { ...payload, payloadSha256: hashCanonical(payload) },
      keptEventIds,
      excludedEventIds: candidate.rows
        .filter((row) => !keptEventIds.includes(row.eventId))
        .map((row) => row.eventId),
      maxAttempt,
    };
  }
}

function assertPositive(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new AppError('VALIDATION_ERROR', `${name} must be a positive integer`);
  }

  return value;
}
