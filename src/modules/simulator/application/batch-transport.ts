import type { PosEvent } from '../../../shared/events/pos-event.js';

/**
 * The simulator's upload port.
 *
 * The simulator does not know whether the central API speaks HTTP, how it authenticates, or where it
 * runs. It only knows that a batch is submitted and that an acceptance means the API committed it
 * durably. The concrete transport arrives with T017; the uploader is tested against a fake that
 * accepts, rejects, or loses its response.
 */

export interface BatchSubmission {
  readonly batchId: string;
  readonly terminalId: string;
  readonly storeId: string;
  /** The accepted events in stable order, with their original identities. */
  readonly events: readonly PosEvent[];
  /** SHA-256 of the canonical batch payload; the API can use it as the batch identity. */
  readonly payloadSha256: string;
}

export interface BatchAcceptance {
  readonly batchId: string;
  /** The API's durable receipt time, not the terminal's send time. */
  readonly acknowledgedAt: string;
}

export interface BatchTransport {
  /**
   * Submit a batch. Resolving means the API has durably accepted it; throwing means it has not, and
   * the same batch must be retried with the same IDs and payload.
   */
  send(submission: BatchSubmission): Promise<BatchAcceptance>;
}
