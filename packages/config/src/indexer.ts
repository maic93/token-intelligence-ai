import { z } from 'zod';
import { databaseUrlSchema, logLevelSchema } from './shared.js';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  DATABASE_URL: databaseUrlSchema,
  REDIS_URL: z.string().optional().default(''),
  // Global default start block — used when a chain-specific override is absent.
  START_BLOCK: z.coerce.number().int().nonnegative().default(0),
  // Per-chain start block overrides.  Set these to a recent block number to
  // avoid scanning chain history from genesis when adding a chain.
  BASE_START_BLOCK: z.coerce.number().int().nonnegative().optional(),
  ROBINHOOD_START_BLOCK: z.coerce.number().int().nonnegative().optional(),
  BACKFILL_BLOCKS: z.coerce.number().int().nonnegative().default(0),
  POLL_INTERVAL_MS: z.coerce.number().int().min(1000).default(12_000),
  LOG_LEVEL: logLevelSchema,
});

export type IndexerEnv = z.infer<typeof envSchema>;

export function loadIndexerConfig(env: Record<string, string | undefined>): IndexerEnv {
  return envSchema.parse(env);
}

/** Return the configured start block for a given chain name. */
export function chainStartBlock(config: IndexerEnv, chainName: string): number {
  switch (chainName) {
    case 'base':
      return config.BASE_START_BLOCK ?? config.START_BLOCK;
    case 'robinhood':
      return config.ROBINHOOD_START_BLOCK ?? config.START_BLOCK;
    default:
      return config.START_BLOCK;
  }
}
