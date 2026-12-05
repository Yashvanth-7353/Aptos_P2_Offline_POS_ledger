import type {
  BacklogDrainOutcome,
  BusinessDayBacklogDrainer,
} from '../../modules/business-days/application/business-day-closer.js';
import type { BatchWorker } from './batch-worker.js';

/**
 * Adapts the batch worker into the drain port the day close depends on (T021, ADR-022).
 *
 * The close must process a store's accepted backlog before it seals, and it must know the outcome
 * of a batch another worker is already processing. Delegating to `BatchWorker` keeps one
 * implementation of claiming, idempotent processing, event-state writes, failure recording and the
 * attempt bound, so the close cannot drift from normal processing.
 */
export class BatchWorkerBacklogDrainer implements BusinessDayBacklogDrainer {
  readonly #worker: BatchWorker;

  constructor(worker: BatchWorker) {
    this.#worker = worker;
  }

  async processNextBacklogBatch(input: {
    readonly storeId: string;
    readonly receivedBefore: Date;
  }): Promise<BacklogDrainOutcome> {
    const outcome = await this.#worker.processNextBatch({
      storeId: input.storeId,
      receivedBefore: input.receivedBefore,
      // Waiting is the point: skipping an in-flight batch would let the close seal while its
      // effects are still uncommitted, turning a delivered event into an adjustment.
      lockMode: 'wait',
    });

    return outcome.kind === 'IDLE' ? 'IDLE' : 'PROCESSED';
  }
}
