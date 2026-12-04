import { z } from 'zod';

import { LOG_LEVELS, type LogLevel } from '../../shared/logging/log-levels.js';

/**
 * Environment contract for every process role.
 *
 * Parsing happens once at startup through {@link loadConfig}; no other module reads
 * `process.env`. Values are mapped to camelCase so domain code never depends on
 * environment-variable spelling.
 */

/** Secrets shorter than this are rejected: a short HMAC key is a real weakness, not a style issue. */
const MIN_SECRET_LENGTH = 32;

const environmentSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  LOG_LEVEL: z.enum(LOG_LEVELS).default('info'),

  DATABASE_URL: z
    .string()
    .min(1)
    .refine(isPostgresUrl, 'must be a postgres:// or postgresql:// connection URL'),
  DATABASE_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  DATABASE_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(0).max(300_000).default(5_000),

  API_HOST: z.string().min(1).default('0.0.0.0'),
  API_PORT: z.coerce.number().int().min(1).max(65_535).default(3001),

  TERMINAL_TOKEN_SECRET: z
    .string()
    .min(MIN_SECRET_LENGTH, `must be at least ${MIN_SECRET_LENGTH} characters`),
  LEASE_HMAC_SECRET: z
    .string()
    .min(MIN_SECRET_LENGTH, `must be at least ${MIN_SECRET_LENGTH} characters`),

  BATCH_MAX_EVENTS: z.coerce.number().int().min(1).max(5_000).default(500),
  BATCH_MAX_BYTES: z.coerce.number().int().min(1_024).max(10_485_760).default(1_048_576),
});

export type { LogLevel };
export type NodeEnvironment = z.infer<typeof environmentSchema>['NODE_ENV'];

/** Validated, immutable configuration passed to the composition root. */
export interface AppConfig {
  readonly nodeEnv: NodeEnvironment;
  readonly logLevel: LogLevel;
  readonly databaseUrl: string;
  /** Maximum simultaneous PostgreSQL sessions held by one process. */
  readonly databasePoolMax: number;
  /** Server-side cap on one statement, in milliseconds; `0` disables the cap. */
  readonly databaseStatementTimeoutMs: number;
  readonly apiHost: string;
  readonly apiPort: number;
  readonly terminalTokenSecret: string;
  readonly leaseHmacSecret: string;
  /** Upper bound on events per batch; keeps ingestion and processing transactions bounded. */
  readonly batchMaxEvents: number;
  /** Upper bound on the uncompressed batch request body, in bytes. */
  readonly batchMaxBytes: number;
}

/**
 * Raised when the environment is missing or malformed.
 *
 * The message names variables and reasons only. It never contains their values, because
 * several of them are secrets and a startup error is logged.
 */
export class ConfigurationError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(
      `Invalid environment configuration:\n${issues.map((issue) => `  - ${issue}`).join('\n')}`,
    );
    this.name = 'ConfigurationError';
    this.issues = issues;
  }
}

/**
 * Validate the environment and return typed configuration.
 *
 * @throws ConfigurationError listing every problem at once, so a misconfigured deployment
 *         fails before any pool, server, or worker is created instead of failing later.
 */
export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = environmentSchema.safeParse(source);

  if (!parsed.success) {
    throw new ConfigurationError(
      parsed.error.issues.map((issue) => {
        const variable = issue.path.join('.') || '(environment)';
        return `${variable}: ${issue.message}`;
      }),
    );
  }

  const env = parsed.data;

  return Object.freeze({
    nodeEnv: env.NODE_ENV,
    logLevel: env.LOG_LEVEL,
    databaseUrl: env.DATABASE_URL,
    databasePoolMax: env.DATABASE_POOL_MAX,
    databaseStatementTimeoutMs: env.DATABASE_STATEMENT_TIMEOUT_MS,
    apiHost: env.API_HOST,
    apiPort: env.API_PORT,
    terminalTokenSecret: env.TERMINAL_TOKEN_SECRET,
    leaseHmacSecret: env.LEASE_HMAC_SECRET,
    batchMaxEvents: env.BATCH_MAX_EVENTS,
    batchMaxBytes: env.BATCH_MAX_BYTES,
  });
}

function isPostgresUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value);
    return protocol === 'postgres:' || protocol === 'postgresql:';
  } catch {
    return false;
  }
}
