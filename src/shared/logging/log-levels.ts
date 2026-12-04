/**
 * Log levels accepted by Pino, ordered from most to least severe.
 *
 * Declared here — in the shared layer — so the environment schema and the logger
 * factory cannot drift apart; `bootstrap/config` imports this list rather than
 * repeating it.
 */
export const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];
