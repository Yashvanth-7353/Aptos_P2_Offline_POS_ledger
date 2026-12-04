import type { Database } from '../shared/db/database.js';
import { AppError } from '../shared/errors/app-error.js';
import { sha256Hex } from '../shared/hashing/canonical-json.js';

/**
 * Terminal authentication.
 *
 * The database stores only `sha256(token)` in `terminals.token_hash` (`STACK.md` §5.1), so a leaked
 * dump does not yield usable bearer credentials and the raw token never reaches a log or a query
 * parameter. The lookup also resolves the registered store, which is the authority for every store the
 * terminal may act on; a store ID from a request is never trusted on its own.
 */

export interface AuthenticatedTerminal {
  readonly terminalId: string;
  readonly storeId: string;
}

export interface TerminalAuthenticator {
  /** Resolve an active terminal and its store, or throw a typed 401/403 error. */
  authenticate(bearerToken: string): Promise<AuthenticatedTerminal>;
}

interface TerminalRow {
  readonly terminal_id: string;
  readonly store_id: string;
  readonly terminal_status: string;
  readonly store_status: string;
}

const FIND_TERMINAL_SQL = `
  SELECT t.terminal_id, t.store_id, t.status AS terminal_status, s.status AS store_status
  FROM terminals t
  JOIN stores s ON s.store_id = t.store_id
  WHERE t.token_hash = $1
`;

export class PostgresTerminalAuthenticator implements TerminalAuthenticator {
  readonly #database: Database;

  constructor(database: Database) {
    this.#database = database;
  }

  async authenticate(bearerToken: string): Promise<AuthenticatedTerminal> {
    // An empty token would hash to a valid value; reject it before touching the database.
    if (bearerToken.length === 0) {
      throw new AppError('UNAUTHENTICATED_TERMINAL', 'A terminal bearer credential is required');
    }

    const result = await this.#database.pool.query<TerminalRow>(FIND_TERMINAL_SQL, [
      sha256Hex(bearerToken),
    ]);
    const row = result.rows[0];

    // Unknown and revoked are the same public answer, so a caller cannot use the API to enumerate
    // which terminals once existed.
    if (row === undefined || row.terminal_status !== 'ACTIVE') {
      throw new AppError(
        'UNAUTHENTICATED_TERMINAL',
        'The terminal credential is unknown or revoked',
      );
    }

    if (row.store_status !== 'ACTIVE') {
      throw new AppError(
        'TERMINAL_NOT_AUTHORIZED_FOR_STORE',
        'The terminal is not authorized for its store',
      );
    }

    return { terminalId: row.terminal_id, storeId: row.store_id };
  }
}
