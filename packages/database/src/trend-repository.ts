import { PrismaClient } from '@prisma/client';

export type TrendPeriod = 'hourly' | 'daily' | 'weekly';

// Always floor to UTC boundaries so bucket assignment is timezone-independent.
// The previous implementation used setHours/setMinutes (local time), which caused
// different bucket keys depending on the server's timezone.
function getPeriodTimestamp(period: TrendPeriod, date: Date = new Date()): Date {
  const d = new Date(date);
  d.setUTCMinutes(0, 0, 0);
  if (period === 'hourly') return d;
  d.setUTCHours(0, 0, 0, 0);
  if (period === 'daily') return d;
  const day = d.getUTCDay();
  const diff = d.getUTCDate() - day + (day === 0 ? -6 : 1);
  d.setUTCDate(diff);
  return d;
}

// Compute a new running weighted average given the existing average, existing count,
// and the single new value being added.
function incrementalAvg(
  existingAvg: number | null,
  existingCount: number,
  newValue: number | null,
): number | null {
  if (newValue === null) return existingAvg;
  if (existingAvg === null || existingCount === 0) return newValue;
  return (existingAvg * existingCount + newValue) / (existingCount + 1);
}

export class TrendRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async upsertSnapshot(
    period: TrendPeriod,
    timestamp: Date,
    deployer: string,
    data: {
      tokensIndexed: number;
      highRiskTokens: number;
      averageRisk: number | null;
      averageMetadataConfidence: number | null;
      averageAIConfidence: number | null;
      totalDeployments: number;
      averageSmartMoneyScore?: number | null;
      eliteWallets?: number;
      professionalWallets?: number;
      dangerousWallets?: number;
    },
  ): Promise<void> {
    const ts = getPeriodTimestamp(period, timestamp);

    // Determine whether this deployer has already contributed to this window.
    // We track this via a separate lookup rather than blindly incrementing,
    // so uniqueDeployers is an accurate count of distinct wallets in the window.
    const existing = await this.prisma.analyticsSnapshot.findUnique({
      where: { period_timestamp: { period, timestamp: ts } },
    });

    const isNewDeployer =
      !existing ||
      !(await this.prisma.deployerTrend.findUnique({
        where: {
          wallet_period_timestamp: { wallet: deployer.toLowerCase(), period, timestamp: ts },
        },
      }));

    if (!existing) {
      await this.prisma.analyticsSnapshot.create({
        data: {
          period,
          timestamp: ts,
          uniqueDeployers: 1,
          ...data,
        },
      });
      return;
    }

    const n = existing.tokensIndexed;
    await this.prisma.analyticsSnapshot.update({
      where: { period_timestamp: { period, timestamp: ts } },
      data: {
        tokensIndexed: existing.tokensIndexed + data.tokensIndexed,
        highRiskTokens: existing.highRiskTokens + data.highRiskTokens,
        totalDeployments: existing.totalDeployments + data.totalDeployments,
        uniqueDeployers: isNewDeployer ? existing.uniqueDeployers + 1 : existing.uniqueDeployers,
        averageRisk: incrementalAvg(existing.averageRisk, n, data.averageRisk),
        averageMetadataConfidence: incrementalAvg(
          existing.averageMetadataConfidence,
          n,
          data.averageMetadataConfidence,
        ),
        averageAIConfidence: incrementalAvg(
          existing.averageAIConfidence,
          n,
          data.averageAIConfidence,
        ),
        averageSmartMoneyScore:
          data.averageSmartMoneyScore !== undefined
            ? incrementalAvg(existing.averageSmartMoneyScore, n, data.averageSmartMoneyScore)
            : existing.averageSmartMoneyScore,
        eliteWallets:
          data.eliteWallets !== undefined
            ? existing.eliteWallets + data.eliteWallets
            : existing.eliteWallets,
        professionalWallets:
          data.professionalWallets !== undefined
            ? existing.professionalWallets + data.professionalWallets
            : existing.professionalWallets,
        dangerousWallets:
          data.dangerousWallets !== undefined
            ? existing.dangerousWallets + data.dangerousWallets
            : existing.dangerousWallets,
      },
    });
  }

  async upsertCategoryTrend(
    category: string,
    period: TrendPeriod,
    timestamp: Date,
    deployer: string,
    data: {
      tokensIndexed: number;
      averageRisk: number | null;
      averageConfidence: number | null;
    },
  ): Promise<void> {
    const ts = getPeriodTimestamp(period, timestamp);
    const existing = await this.prisma.categoryTrend.findUnique({
      where: { category_period_timestamp: { category, period, timestamp: ts } },
    });

    const isNewDeployer =
      !existing ||
      !(await this.prisma.deployerTrend.findUnique({
        where: {
          wallet_period_timestamp: { wallet: deployer.toLowerCase(), period, timestamp: ts },
        },
      }));

    if (!existing) {
      await this.prisma.categoryTrend.create({
        data: { category, period, timestamp: ts, uniqueDeployers: 1, ...data },
      });
      return;
    }

    const n = existing.tokensIndexed;
    await this.prisma.categoryTrend.update({
      where: { category_period_timestamp: { category, period, timestamp: ts } },
      data: {
        tokensIndexed: existing.tokensIndexed + data.tokensIndexed,
        uniqueDeployers: isNewDeployer ? existing.uniqueDeployers + 1 : existing.uniqueDeployers,
        averageRisk: incrementalAvg(existing.averageRisk, n, data.averageRisk),
        averageConfidence: incrementalAvg(existing.averageConfidence, n, data.averageConfidence),
      },
    });
  }

  async upsertChainTrend(
    chain: string,
    period: TrendPeriod,
    timestamp: Date,
    deployer: string,
    data: {
      tokensIndexed: number;
      averageRisk: number | null;
      averageMetadataConfidence: number | null;
      averageAIConfidence: number | null;
      averageDeployerReputation: number | null;
    },
  ): Promise<void> {
    const ts = getPeriodTimestamp(period, timestamp);
    const existing = await this.prisma.chainTrend.findUnique({
      where: { chain_period_timestamp: { chain, period, timestamp: ts } },
    });

    const isNewDeployer =
      !existing ||
      !(await this.prisma.deployerTrend.findUnique({
        where: {
          wallet_period_timestamp: { wallet: deployer.toLowerCase(), period, timestamp: ts },
        },
      }));

    if (!existing) {
      await this.prisma.chainTrend.create({
        data: { chain, period, timestamp: ts, uniqueDeployers: 1, ...data },
      });
      return;
    }

    const n = existing.tokensIndexed;
    await this.prisma.chainTrend.update({
      where: { chain_period_timestamp: { chain, period, timestamp: ts } },
      data: {
        tokensIndexed: existing.tokensIndexed + data.tokensIndexed,
        uniqueDeployers: isNewDeployer ? existing.uniqueDeployers + 1 : existing.uniqueDeployers,
        averageRisk: incrementalAvg(existing.averageRisk, n, data.averageRisk),
        averageMetadataConfidence: incrementalAvg(
          existing.averageMetadataConfidence,
          n,
          data.averageMetadataConfidence,
        ),
        averageAIConfidence: incrementalAvg(
          existing.averageAIConfidence,
          n,
          data.averageAIConfidence,
        ),
        averageDeployerReputation: incrementalAvg(
          existing.averageDeployerReputation,
          n,
          data.averageDeployerReputation,
        ),
      },
    });
  }

  async upsertDeployerTrend(
    wallet: string,
    period: TrendPeriod,
    timestamp: Date,
    data: {
      tokensIndexed: number;
      averageRisk: number | null;
      averageMetadataConfidence: number | null;
      averageAIConfidence: number | null;
      reputation: number;
    },
  ): Promise<void> {
    const ts = getPeriodTimestamp(period, timestamp);
    const existing = await this.prisma.deployerTrend.findUnique({
      where: { wallet_period_timestamp: { wallet, period, timestamp: ts } },
    });

    if (!existing) {
      await this.prisma.deployerTrend.create({ data: { wallet, period, timestamp: ts, ...data } });
      return;
    }

    const n = existing.tokensIndexed;
    await this.prisma.deployerTrend.update({
      where: { wallet_period_timestamp: { wallet, period, timestamp: ts } },
      data: {
        tokensIndexed: existing.tokensIndexed + data.tokensIndexed,
        reputation: data.reputation, // always use the latest reputation score
        averageRisk: incrementalAvg(existing.averageRisk, n, data.averageRisk),
        averageMetadataConfidence: incrementalAvg(
          existing.averageMetadataConfidence,
          n,
          data.averageMetadataConfidence,
        ),
        averageAIConfidence: incrementalAvg(
          existing.averageAIConfidence,
          n,
          data.averageAIConfidence,
        ),
      },
    });
  }

  async getSnapshots(
    period: TrendPeriod,
    limit: number = 48,
  ): Promise<
    {
      timestamp: Date;
      tokensIndexed: number;
      highRiskTokens: number;
      averageRisk: number | null;
      averageMetadataConfidence: number | null;
      averageAIConfidence: number | null;
      uniqueDeployers: number;
      totalDeployments: number;
    }[]
  > {
    const snapshots = await this.prisma.analyticsSnapshot.findMany({
      where: { period },
      orderBy: { timestamp: 'desc' },
      take: limit,
    });
    return snapshots.reverse().map((s) => ({
      timestamp: s.timestamp,
      tokensIndexed: s.tokensIndexed,
      highRiskTokens: s.highRiskTokens,
      averageRisk: s.averageRisk,
      averageMetadataConfidence: s.averageMetadataConfidence,
      averageAIConfidence: s.averageAIConfidence,
      uniqueDeployers: s.uniqueDeployers,
      totalDeployments: s.totalDeployments,
    }));
  }

  async getCategoryTrends(
    category?: string,
    period: TrendPeriod = 'daily',
    limit: number = 7,
  ): Promise<
    {
      category: string;
      period: string;
      timestamp: Date;
      tokensIndexed: number;
      averageRisk: number | null;
      averageConfidence: number | null;
    }[]
  > {
    const where: Record<string, unknown> = { period };
    if (category) where.category = category;
    const trends = await this.prisma.categoryTrend.findMany({
      where,
      orderBy: { timestamp: 'desc' },
      take: limit * 10,
    });
    return trends.reverse().map((t) => ({
      category: t.category,
      period: t.period,
      timestamp: t.timestamp,
      tokensIndexed: t.tokensIndexed,
      averageRisk: t.averageRisk,
      averageConfidence: t.averageConfidence,
    }));
  }

  async getChainTrends(
    chain?: string,
    period: TrendPeriod = 'daily',
    limit: number = 7,
  ): Promise<
    {
      chain: string;
      period: string;
      timestamp: Date;
      tokensIndexed: number;
      averageRisk: number | null;
      averageMetadataConfidence: number | null;
      averageDeployerReputation: number | null;
    }[]
  > {
    const where: Record<string, unknown> = { period };
    if (chain) where.chain = chain;
    const trends = await this.prisma.chainTrend.findMany({
      where,
      orderBy: { timestamp: 'desc' },
      take: limit * 10,
    });
    return trends.reverse().map((t) => ({
      chain: t.chain,
      period: t.period,
      timestamp: t.timestamp,
      tokensIndexed: t.tokensIndexed,
      averageRisk: t.averageRisk,
      averageMetadataConfidence: t.averageMetadataConfidence,
      averageDeployerReputation: t.averageDeployerReputation,
    }));
  }

  async getDeployerTrends(
    wallet?: string,
    period: TrendPeriod = 'daily',
    limit: number = 20,
  ): Promise<
    {
      wallet: string;
      period: string;
      timestamp: Date;
      tokensIndexed: number;
      averageRisk: number | null;
      averageAIConfidence: number | null;
      reputation: number;
    }[]
  > {
    const where: Record<string, unknown> = { period };
    if (wallet) where.wallet = wallet;
    const trends = await this.prisma.deployerTrend.findMany({
      where,
      orderBy: { timestamp: 'desc' },
      take: limit * 5,
    });
    return trends.reverse().map((t) => ({
      wallet: t.wallet,
      period: t.period,
      timestamp: t.timestamp,
      tokensIndexed: t.tokensIndexed,
      averageRisk: t.averageRisk,
      averageAIConfidence: t.averageAIConfidence,
      reputation: t.reputation,
    }));
  }

  async getLatestCategoryPeriod(): Promise<CategorySummary[]> {
    return this.getCategorySummaries();
  }

  async getCategorySummaries(): Promise<CategorySummary[]> {
    const now = getPeriodTimestamp('daily');
    const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const today = await this.prisma.categoryTrend.findMany({
      where: { period: 'daily', timestamp: now },
    });
    const week = await this.prisma.categoryTrend.findMany({
      where: { period: 'daily', timestamp: { gte: sevenDaysAgo } },
    });
    const categories = ['MEME', 'AI', 'DEFI', 'NFT', 'UTILITY', 'GAMING', 'B20', 'UNKNOWN'];
    return categories.map((cat) => {
      const tod = today.find((t) => t.category === cat);
      const wk = week.filter((w) => w.category === cat);
      const tokens7d = wk.reduce((s, w) => s + w.tokensIndexed, 0);
      return {
        category: cat,
        tokens24h: tod?.tokensIndexed ?? 0,
        tokens7d,
        averageRisk: tod?.averageRisk ?? null,
        averageConfidence: tod?.averageConfidence ?? null,
        growthPercent: 0,
      };
    });
  }

  async getTopTrendingTokens(limit: number = 20): Promise<
    {
      contractAddress: string;
      chain: string;
      name: string;
      symbol: string;
      aiConfidence: number;
      b20Confidence: number;
      metadataConfidence: number;
      riskScore: number | null;
      riskLevel: string | null;
      discoveredAt: Date;
      deployerReputation: number;
    }[]
  > {
    const tokens = await this.prisma.token.findMany({
      where: {
        discoveredAt: { gte: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
      orderBy: { discoveredAt: 'desc' },
      take: limit,
      include: {
        analysis: {
          select: { riskScore: true, riskLevel: true },
        },
      },
    });
    return tokens.map((t) => ({
      contractAddress: t.contractAddress,
      chain: t.chain,
      name: t.name,
      symbol: t.symbol,
      aiConfidence: t.aiConfidence,
      b20Confidence: t.b20Confidence,
      metadataConfidence: t.metadataConfidence,
      riskScore: t.analysis?.riskScore ?? null,
      riskLevel: t.analysis?.riskLevel ?? null,
      discoveredAt: t.discoveredAt,
      deployerReputation: t.deployerReputation,
    }));
  }

  async getTopDeployers(limit: number = 20): Promise<DeployerSummary[]> {
    const wallets = await this.prisma.walletProfile.findMany({
      orderBy: { totalDeployments: 'desc' },
      take: limit,
    });
    return wallets.map((w) => ({
      wallet: w.wallet,
      tokensIndexed: w.totalDeployments,
      averageRisk: w.averageRisk,
      averageMetadataConfidence: w.averageMetadataConfidence,
      averageAIConfidence: w.averageAiConfidence,
      reputation: w.reputation,
      grade: w.grade,
    }));
  }

  async getChainSummaries(): Promise<ChainSummary[]> {
    const now = getPeriodTimestamp('daily');
    const today = await this.prisma.chainTrend.findMany({
      where: { period: 'daily', timestamp: now },
    });
    const allChains = ['base', 'robinhood', 'ethereum', 'polygon'];
    return allChains.map((ch) => {
      const found = today.find((t) => t.chain === ch);
      return {
        chain: ch,
        tokensDay: found?.tokensIndexed ?? 0,
        averageRisk: found?.averageRisk ?? null,
        averageMetadataConfidence: found?.averageMetadataConfidence ?? null,
        averageDeployerReputation: found?.averageDeployerReputation ?? null,
        tokensHour: 0,
        averageMetadataQuality: found?.averageMetadataConfidence ?? null,
      };
    });
  }
}

interface CategorySummary {
  category: string;
  tokens24h: number;
  tokens7d: number;
  averageRisk: number | null;
  averageConfidence: number | null;
  growthPercent: number;
}

interface DeployerSummary {
  wallet: string;
  tokensIndexed: number;
  averageRisk: number | null;
  averageMetadataConfidence: number | null;
  averageAIConfidence: number | null;
  reputation: number;
  grade: string;
}

interface ChainSummary {
  chain: string;
  tokensDay: number;
  tokensHour: number;
  averageRisk: number | null;
  averageMetadataConfidence: number | null;
  averageDeployerReputation: number | null;
  averageMetadataQuality: number | null;
}
