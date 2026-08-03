import { Router, type Router as RouterType } from 'express';
import { prisma, TokenRepository } from '@token-intelligence-ai/database';

const tokenRepo = new TokenRepository(prisma);
const router: RouterType = Router();

interface StatsData {
  totalTokens: number;
  recentTokens24h: number;
  uniqueDeployers: number;
  chains: { chain: string; count: number }[];
  cursors: { chain: string; blockNumber: string }[];
  updatedAt: string;
}

// Per-chain cache keyed by chain name ('base', 'robinhood', or '' for all).
const cache = new Map<string, { data: StatsData; ts: number }>();
const inflight = new Map<string, Promise<StatsData>>();
const CACHE_TTL_MS = 10_000;

export function invalidateStatsCache(): void {
  cache.clear();
}

async function fetchStatsForChain(chain: string): Promise<StatsData> {
  const existing = inflight.get(chain);
  if (existing) return existing;

  const promise = (async (): Promise<StatsData> => {
    try {
      const [totalTokens, recentTokens, chainCounts, deployers, cursors] = await Promise.all([
        tokenRepo.getTokenCount(chain || undefined),
        tokenRepo.getRecentTokenCount(24, chain || undefined),
        chain ? Promise.resolve([{ chain, count: 0 }]) : tokenRepo.getChainCounts(),
        tokenRepo.getUniqueDeployersCount(chain || undefined),
        tokenRepo.getLatestCursors(),
      ]);

      // For per-chain view the placeholder count is replaced with the real totalTokens
      // already fetched above — no second DB call needed.
      const chainCountResult = chain ? [{ chain, count: totalTokens }] : chainCounts;

      const data: StatsData = {
        totalTokens,
        recentTokens24h: recentTokens,
        uniqueDeployers: deployers,
        chains: chainCountResult,
        cursors: cursors
          .filter((c) => !chain || c.chain === chain)
          .map((c) => ({ chain: c.chain, blockNumber: c.blockNumber.toString() })),
        updatedAt: new Date().toISOString(),
      };
      cache.set(chain, { data, ts: Date.now() });
      return data;
    } finally {
      inflight.delete(chain);
    }
  })();

  inflight.set(chain, promise);
  return promise;
}

router.get('/', async (req, res, next) => {
  try {
    const chain = (req.query.chain as string | undefined) ?? '';
    const hit = cache.get(chain);
    if (hit && Date.now() - hit.ts < CACHE_TTL_MS) {
      res.json({ data: hit.data });
      return;
    }
    const data = await fetchStatsForChain(chain);
    res.json({ data });
  } catch (error) {
    next(error);
  }
});

export { router as statsRouter };
