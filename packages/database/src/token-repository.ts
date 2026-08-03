import { PrismaClient, Prisma } from '@prisma/client';
import type { Token, DeployerAnalytics } from '@prisma/client';
import type { ChainName } from '@token-intelligence-ai/blockchain';

// ---------------------------------------------------------------------------
// Pure aggregation helper — no Prisma dependency.
// Exported so it can be unit-tested independently of the repository.
// ---------------------------------------------------------------------------

export interface DeployerAggregateRow {
  name: string;
  symbol: string;
  metadataConfidence: number;
  b20Confidence: number;
}

export interface IncomingTokenFields {
  name: string;
  symbol: string;
  metadataConfidence: number;
  b20Confidence: number;
}

export interface DeployerAggregateResult {
  uniqueNames: number;
  duplicateNames: number;
  uniqueSymbols: number;
  duplicateSymbols: number;
  avgMetadataConfidence: number;
  avgB20Confidence: number;
}

/**
 * Computes uniqueness, duplicate, and average-confidence metrics across a set
 * of historical token rows plus an optional incoming (not-yet-persisted) token.
 *
 * The incoming token is treated as an atomic unit: either all four of its
 * fields contribute to the result, or none of them do.  This prevents a
 * partial call from inflating the confidence sum without adjusting the divisor.
 *
 * Duplicate counting follows the "excess occurrence" definition:
 *   duplicates = Σ max(0, occurrences(key) - 1)  for each distinct key
 * Examples:
 *   {DOGE:2, PEPE:1} → uniqueNames=2, duplicateNames=1
 *   {DOGE:3}         → uniqueNames=1, duplicateNames=2
 */
export function computeDeployerAggregate(
  rows: DeployerAggregateRow[],
  incoming?: IncomingTokenFields,
): DeployerAggregateResult {
  const seenNames = new Map<string, number>();
  const seenSymbols = new Map<string, number>();

  // Seed with incoming token first so the historical loop needs no special-casing.
  if (incoming !== undefined) {
    seenNames.set(incoming.name.toLowerCase(), 1);
    seenSymbols.set(incoming.symbol.toLowerCase(), 1);
  }

  let totalMetaConf = incoming?.metadataConfidence ?? 0;
  let totalB20Conf = incoming?.b20Confidence ?? 0;

  for (const row of rows) {
    const nm = row.name.toLowerCase();
    seenNames.set(nm, (seenNames.get(nm) ?? 0) + 1);

    const sym = row.symbol.toLowerCase();
    seenSymbols.set(sym, (seenSymbols.get(sym) ?? 0) + 1);

    totalMetaConf += row.metadataConfidence;
    totalB20Conf += row.b20Confidence;
  }

  let duplicateNames = 0;
  for (const count of seenNames.values()) {
    if (count > 1) duplicateNames += count - 1;
  }
  let duplicateSymbols = 0;
  for (const count of seenSymbols.values()) {
    if (count > 1) duplicateSymbols += count - 1;
  }

  const includedTotal = rows.length + (incoming !== undefined ? 1 : 0);

  return {
    uniqueNames: seenNames.size,
    duplicateNames,
    uniqueSymbols: seenSymbols.size,
    duplicateSymbols,
    // Avoid division by zero: only reachable if called with no rows and no
    // incoming token, in which case 0 is the correct average.
    avgMetadataConfidence: includedTotal > 0 ? Math.round(totalMetaConf / includedTotal) : 0,
    avgB20Confidence: includedTotal > 0 ? Math.round(totalB20Conf / includedTotal) : 0,
  };
}

export interface CreateTokenInput {
  chain: ChainName;
  chainId: number;
  contractAddress: string;
  deployer: string;
  name: string;
  symbol: string;
  decimals: number;
  totalSupply: string;
  blockNumber: bigint;
  blockTimestamp: Date;
  transactionHash: string;
  metadataConfidence: number;
  isB20: boolean;
  b20Confidence: number;
  deployerReputation?: number;
  deployerGrade?: string;
  fundedBy?: string | null;
  fundingAmount?: string | null;
  fundingTimestamp?: Date | null;
  fundingSourceType?: string;
  timeToDeploymentMinutes?: number | null;
}

export interface ListTokensOptions {
  chain?: ChainName;
  limit?: number;
  skip?: number;
}

export interface SearchTokensOptions {
  query?: string;
  chain?: ChainName;
  riskLevel?: string;
  minRiskScore?: number;
  maxRiskScore?: number;
  deployer?: string;
  fromDate?: Date;
  toDate?: Date;
  sort?: 'newest' | 'oldest' | 'highest_risk' | 'lowest_risk' | 'name_asc' | 'name_desc';
  limit?: number;
  cursor?: string;
}

export type TokenWithAnalysis = Token & {
  analysis?: { riskScore: number; riskLevel: string } | null;
};

export interface SearchTokensResult {
  items: TokenWithAnalysis[];
  nextCursor: string | null;
  total: number;
}

export interface ListB20TokensOptions {
  limit?: number;
  skip?: number;
  minConfidence?: number;
  sort?: 'confidence_desc' | 'confidence_asc' | 'newest' | 'oldest';
}

export interface B20Analytics {
  totalB20Tokens: number;
  averageConfidence: number;
  highestConfidence: number;
  newestB20: TokenWithAnalysis | null;
  detectedToday: number;
  detectedHour: number;
  topCreator: { deployer: string; count: number } | null;
  highestRisk: TokenWithAnalysis | null;
}

export class TokenRepository {
  constructor(private readonly prisma: PrismaClient) {}

  async createToken(input: CreateTokenInput): Promise<Token> {
    return this.prisma.token.create({
      data: {
        chain: input.chain,
        chainId: input.chainId,
        contractAddress: input.contractAddress.toLowerCase(),
        deployer: input.deployer.toLowerCase(),
        name: input.name,
        symbol: input.symbol,
        decimals: input.decimals,
        totalSupply: input.totalSupply,
        metadataConfidence: input.metadataConfidence,
        isB20: input.isB20,
        b20Confidence: input.b20Confidence,
        deployerReputation: input.deployerReputation ?? 0,
        deployerGrade: input.deployerGrade ?? 'Unknown',
        blockNumber: input.blockNumber,
        blockTimestamp: input.blockTimestamp,
        transactionHash: input.transactionHash,
        fundedBy: input.fundedBy ?? null,
        fundingAmount: input.fundingAmount ?? null,
        fundingTimestamp: input.fundingTimestamp ?? null,
        fundingSourceType: input.fundingSourceType ?? 'Unknown',
        timeToDeploymentMinutes: input.timeToDeploymentMinutes ?? null,
      },
    });
  }

  async updateToken(id: string, data: Prisma.TokenUpdateInput): Promise<Token> {
    return this.prisma.token.update({ where: { id }, data });
  }

  async getTokenByAddress(chain: ChainName, contractAddress: string): Promise<Token | null> {
    return this.prisma.token.findUnique({
      where: {
        chain_contractAddress: {
          chain,
          contractAddress: contractAddress.toLowerCase(),
        },
      },
    });
  }

  async listIntelligenceTokens(options?: {
    category?: string;
    recommendation?: string;
    chain?: string;
    limit?: number;
    offset?: number;
  }): Promise<Token[]> {
    return this.prisma.token.findMany({
      where: {
        ...(options?.category ? { aiCategory: options.category } : {}),
        ...(options?.recommendation ? { aiRecommendation: options.recommendation } : {}),
        ...(options?.chain ? { chain: options.chain } : {}),
      },
      orderBy: { discoveredAt: 'desc' },
      take: options?.limit ?? 50,
      skip: options?.offset ?? 0,
    });
  }

  async getTokenIntelligence(chain: ChainName, contractAddress: string): Promise<Token | null> {
    return this.prisma.token.findUnique({
      where: { chain_contractAddress: { chain, contractAddress: contractAddress.toLowerCase() } },
    });
  }

  async tokenExists(chain: ChainName, contractAddress: string): Promise<boolean> {
    const token = await this.prisma.token.findUnique({
      where: {
        chain_contractAddress: {
          chain,
          contractAddress: contractAddress.toLowerCase(),
        },
      },
      select: { id: true },
    });
    return token !== null;
  }

  async listTokens(options: ListTokensOptions = {}): Promise<TokenWithAnalysis[]> {
    const { chain, limit = 50, skip = 0 } = options;

    const where: Prisma.TokenWhereInput = chain ? { chain } : {};

    const findArgs: Prisma.TokenFindManyArgs = {
      where,
      orderBy: { discoveredAt: 'desc' },
      take: limit + 1,
      skip,
      include: {
        analysis: { select: { riskScore: true, riskLevel: true } },
      },
    };

    const items = (await this.prisma.token.findMany(findArgs)) as TokenWithAnalysis[];
    if (items.length > limit) items.pop();
    return items;
  }

  async searchTokens(options: SearchTokensOptions): Promise<SearchTokensResult> {
    const {
      query,
      chain,
      riskLevel,
      minRiskScore,
      maxRiskScore,
      deployer,
      fromDate,
      toDate,
      sort = 'newest',
      limit = 20,
      cursor,
    } = options;

    const where: Prisma.TokenWhereInput = {};

    if (query) {
      const q = query.toLowerCase();
      where.OR = [
        { name: { contains: q, mode: 'insensitive' } },
        { symbol: { contains: q, mode: 'insensitive' } },
        { contractAddress: { contains: q } },
        { deployer: { contains: q } },
      ];
    }

    if (chain) where.chain = chain;
    if (deployer) where.deployer = deployer.toLowerCase();

    if (fromDate || toDate) {
      where.discoveredAt = {};
      if (fromDate) where.discoveredAt.gte = fromDate;
      if (toDate) where.discoveredAt.lte = toDate;
    }

    const riskFilter: Prisma.TokenAnalysisWhereInput = {};
    if (riskLevel) riskFilter.riskLevel = riskLevel;
    if (minRiskScore !== undefined)
      riskFilter.riskScore = { ...((riskFilter.riskScore as object) || {}), gte: minRiskScore };
    if (maxRiskScore !== undefined)
      riskFilter.riskScore = { ...((riskFilter.riskScore as object) || {}), lte: maxRiskScore };

    if (Object.keys(riskFilter).length > 0) {
      where.analysis = riskFilter as Prisma.TokenAnalysisWhereInput;
    }

    const total = await this.prisma.token.count({ where });

    const orderBy = buildOrderBy(sort);

    const analysisInclude = {
      analysis: {
        select: { riskScore: true, riskLevel: true },
      },
    };

    const findArgs: Prisma.TokenFindManyArgs = {
      where,
      orderBy,
      take: limit + 1,
      include: analysisInclude,
    };

    if (cursor) {
      findArgs.cursor = { id: cursor };
      findArgs.skip = 1;
    }

    const items = (await this.prisma.token.findMany(findArgs)) as TokenWithAnalysis[];

    const hasMore = items.length > limit;
    if (hasMore) items.pop();

    const nextCursor = hasMore ? items[items.length - 1].id : null;

    return { items, nextCursor, total };
  }

  async getTokensByDeployer(deployer: string, chain?: ChainName): Promise<Token[]> {
    const where: Prisma.TokenWhereInput = {
      deployer: deployer.toLowerCase(),
    };
    if (chain) where.chain = chain;

    return this.prisma.token.findMany({
      where,
      orderBy: { discoveredAt: 'desc' },
    });
  }

  async getDeployerSummary(
    deployer: string,
    chain?: ChainName,
  ): Promise<{
    totalContracts: number;
    chains: string[];
    firstDeployment: Date | null;
    latestDeployment: Date | null;
  }> {
    const where: Prisma.TokenWhereInput = {
      deployer: deployer.toLowerCase(),
    };
    if (chain) where.chain = chain;

    const [totalContracts, tokens] = await Promise.all([
      this.prisma.token.count({ where }),
      this.prisma.token.findMany({
        where,
        orderBy: { discoveredAt: 'asc' },
        select: { chain: true, discoveredAt: true },
      }),
    ]);

    const chains = [...new Set(tokens.map((t) => t.chain))];
    const firstDeployment = tokens.length > 0 ? tokens[0].discoveredAt : null;
    const latestDeployment = tokens.length > 0 ? tokens[tokens.length - 1].discoveredAt : null;

    return { totalContracts, chains, firstDeployment, latestDeployment };
  }

  async saveLastProcessedBlock(chain: ChainName, blockNumber: bigint): Promise<void> {
    await this.prisma.syncCursor.upsert({
      where: {
        id_chain: {
          id: `last_block_${chain}`,
          chain,
        },
      },
      update: { blockNumber },
      create: {
        id: `last_block_${chain}`,
        chain,
        blockNumber,
      },
    });
  }

  async getLastProcessedBlock(chain: ChainName): Promise<bigint | null> {
    const cursor = await this.prisma.syncCursor.findUnique({
      where: {
        id_chain: {
          id: `last_block_${chain}`,
          chain,
        },
      },
    });
    return cursor?.blockNumber ?? null;
  }

  async getTokenCount(chain?: string): Promise<number> {
    return this.prisma.token.count({
      where: chain ? { chain } : undefined,
    });
  }

  async getRecentTokenCount(hours: number, chain?: string): Promise<number> {
    const since = new Date(Date.now() - hours * 60 * 60 * 1000);
    return this.prisma.token.count({
      where: {
        discoveredAt: { gte: since },
        ...(chain ? { chain } : {}),
      },
    });
  }

  async getChainCounts(): Promise<{ chain: string; count: number }[]> {
    const result = await this.prisma.token.groupBy({
      by: ['chain'],
      _count: { chain: true },
    });
    return result.map((r) => ({ chain: r.chain, count: r._count.chain }));
  }

  async getUniqueDeployersCount(chain?: string): Promise<number> {
    const result = await this.prisma.token.findMany({
      where: chain ? { chain } : undefined,
      select: { deployer: true },
      distinct: ['deployer'],
    });
    return result.length;
  }

  async getLatestCursors(): Promise<{ chain: string; blockNumber: bigint }[]> {
    const cursors = await this.prisma.syncCursor.findMany();
    return cursors.map((c) => ({ chain: c.chain, blockNumber: c.blockNumber }));
  }

  async getDeployerB20Count(deployer: string): Promise<number> {
    return this.prisma.token.count({
      where: { deployer: deployer.toLowerCase(), isB20: true },
    });
  }

  async listB20Tokens(options: ListB20TokensOptions = {}): Promise<TokenWithAnalysis[]> {
    const { limit = 50, skip = 0, minConfidence, sort = 'confidence_desc' } = options;

    const where: Prisma.TokenWhereInput = { isB20: true };
    if (minConfidence !== undefined) {
      where.b20Confidence = { gte: minConfidence };
    }

    let orderBy: Prisma.TokenOrderByWithRelationInput;
    switch (sort) {
      case 'confidence_desc':
        orderBy = { b20Confidence: 'desc' };
        break;
      case 'confidence_asc':
        orderBy = { b20Confidence: 'asc' };
        break;
      case 'newest':
        orderBy = { discoveredAt: 'desc' };
        break;
      case 'oldest':
        orderBy = { discoveredAt: 'asc' };
        break;
      default:
        orderBy = { b20Confidence: 'desc' };
    }

    const items = (await this.prisma.token.findMany({
      where,
      orderBy,
      take: limit + 1,
      skip,
      include: {
        analysis: { select: { riskScore: true, riskLevel: true } },
      },
    })) as TokenWithAnalysis[];

    if (items.length > limit) items.pop();
    return items;
  }

  async getDeployerAnalytics(wallet: string): Promise<DeployerAnalytics | null> {
    return this.prisma.deployerAnalytics.findUnique({
      where: { wallet: wallet.toLowerCase() },
    });
  }

  async computeDeployerAnalytics(
    wallet: string,
    options?: {
      chain?: ChainName;
      // All four incoming fields must be provided together to fold the not-yet-
      // persisted token into the aggregation.  Providing a subset is a caller
      // error: the guard below treats the incoming token as absent unless every
      // field is present, so a partial call can never silently corrupt averages
      // or uniqueness counts.
      incomingName?: string;
      incomingSymbol?: string;
      incomingMetadataConfidence?: number;
      incomingB20Confidence?: number;
    },
  ): Promise<{
    tokensCreated: number;
    highRiskTokens: number;
    mediumRiskTokens: number;
    lowRiskTokens: number;
    avgRiskScore: number | null;
    avgMetadataConfidence: number;
    avgB20Confidence: number;
    firstSeen: Date | null;
    lastSeen: Date | null;
    uniqueSymbols: number;
    duplicateSymbols: number;
    uniqueNames: number;
    duplicateNames: number;
    deploymentSpanDays: number;
  }> {
    const where: Prisma.TokenWhereInput = {
      deployer: wallet.toLowerCase(),
    };
    if (options?.chain) where.chain = options.chain;

    // All four fields must be present for the incoming token to be included.
    // This prevents a caller from accidentally inflating the confidence sum
    // without also incrementing the divisor (or vice-versa).
    const includeIncoming =
      options?.incomingName !== undefined &&
      options?.incomingSymbol !== undefined &&
      options?.incomingMetadataConfidence !== undefined &&
      options?.incomingB20Confidence !== undefined;

    const tokens = await this.prisma.token.findMany({
      where,
      orderBy: { discoveredAt: 'asc' },
      select: {
        name: true,
        symbol: true,
        metadataConfidence: true,
        b20Confidence: true,
        discoveredAt: true,
        blockTimestamp: true,
        analysis: { select: { riskScore: true, riskLevel: true } },
      },
    });

    const totalTokens = tokens.length;

    // Build the incoming token descriptor only when all four fields are present.
    // This treats the incoming token as an atomic unit: either every field
    // contributes to the aggregation, or none of them do.
    const incoming: IncomingTokenFields | undefined = includeIncoming
      ? {
          name: options!.incomingName!,
          symbol: options!.incomingSymbol!,
          metadataConfidence: options!.incomingMetadataConfidence!,
          b20Confidence: options!.incomingB20Confidence!,
        }
      : undefined;

    // Delegate uniqueness, duplicate, and average-confidence computation to the
    // pure helper so those invariants are tested independently of Prisma.
    const agg = computeDeployerAggregate(tokens, incoming);

    if (totalTokens === 0) {
      return {
        tokensCreated: 0,
        highRiskTokens: 0,
        mediumRiskTokens: 0,
        lowRiskTokens: 0,
        avgRiskScore: null,
        avgMetadataConfidence: agg.avgMetadataConfidence,
        avgB20Confidence: agg.avgB20Confidence,
        firstSeen: null,
        lastSeen: null,
        uniqueSymbols: agg.uniqueSymbols,
        duplicateSymbols: agg.duplicateSymbols,
        uniqueNames: agg.uniqueNames,
        duplicateNames: agg.duplicateNames,
        deploymentSpanDays: 0,
      };
    }

    let highRisk = 0;
    let mediumRisk = 0;
    let lowRisk = 0;
    let totalRiskScore = 0;
    let riskCount = 0;

    for (const t of tokens) {
      if (t.analysis) {
        totalRiskScore += t.analysis.riskScore;
        riskCount++;
        if (t.analysis.riskLevel === 'HIGH' || t.analysis.riskLevel === 'CRITICAL') {
          highRisk++;
        } else if (t.analysis.riskLevel === 'MEDIUM') {
          mediumRisk++;
        } else {
          lowRisk++;
        }
      }
    }

    const firstSeen = tokens[0].discoveredAt;
    const lastSeen = tokens[tokens.length - 1].discoveredAt;
    const spanMs = lastSeen.getTime() - firstSeen.getTime();
    const deploymentSpanDays = spanMs / (1000 * 60 * 60 * 24);

    return {
      tokensCreated: totalTokens,
      highRiskTokens: highRisk,
      mediumRiskTokens: mediumRisk,
      lowRiskTokens: lowRisk,
      avgRiskScore: riskCount > 0 ? Math.round(totalRiskScore / riskCount) : null,
      avgMetadataConfidence: agg.avgMetadataConfidence,
      avgB20Confidence: agg.avgB20Confidence,
      firstSeen,
      lastSeen,
      uniqueSymbols: agg.uniqueSymbols,
      duplicateSymbols: agg.duplicateSymbols,
      uniqueNames: agg.uniqueNames,
      duplicateNames: agg.duplicateNames,
      deploymentSpanDays,
    };
  }

  async upsertDeployerAnalytics(
    wallet: string,
    reputationScore: number,
    reputationGrade: string,
    chain?: ChainName,
  ): Promise<DeployerAnalytics> {
    const stats = await this.computeDeployerAnalytics(wallet, { chain });

    return this.prisma.deployerAnalytics.upsert({
      where: { wallet: wallet.toLowerCase() },
      create: {
        wallet: wallet.toLowerCase(),
        tokensCreated: stats.tokensCreated,
        highRiskTokens: stats.highRiskTokens,
        mediumRiskTokens: stats.mediumRiskTokens,
        lowRiskTokens: stats.lowRiskTokens,
        avgRiskScore: stats.avgRiskScore,
        avgMetadataConfidence: stats.avgMetadataConfidence,
        avgB20Confidence: stats.avgB20Confidence,
        firstSeen: stats.firstSeen,
        lastSeen: stats.lastSeen,
        uniqueSymbols: stats.uniqueSymbols,
        reputationScore,
        reputationGrade,
      },
      update: {
        tokensCreated: stats.tokensCreated,
        highRiskTokens: stats.highRiskTokens,
        mediumRiskTokens: stats.mediumRiskTokens,
        lowRiskTokens: stats.lowRiskTokens,
        avgRiskScore: stats.avgRiskScore,
        avgMetadataConfidence: stats.avgMetadataConfidence,
        avgB20Confidence: stats.avgB20Confidence,
        firstSeen: stats.firstSeen,
        lastSeen: stats.lastSeen,
        uniqueSymbols: stats.uniqueSymbols,
        reputationScore,
        reputationGrade,
      },
    });
  }

  async listTopDeployers(limit = 10, chain?: string): Promise<DeployerAnalytics[]> {
    if (!chain) {
      return this.prisma.deployerAnalytics.findMany({
        orderBy: { reputationScore: 'desc' },
        take: limit,
      });
    }
    // Filter to deployers who have tokens on the requested chain, then order by reputation.
    const wallets = await this.prisma.token.findMany({
      where: { chain },
      select: { deployer: true },
      distinct: ['deployer'],
    });
    const walletSet = wallets.map((w) => w.deployer);
    return this.prisma.deployerAnalytics.findMany({
      where: { wallet: { in: walletSet } },
      orderBy: { reputationScore: 'desc' },
      take: limit,
    });
  }

  async listWorstDeployers(limit = 10, chain?: string): Promise<DeployerAnalytics[]> {
    if (!chain) {
      return this.prisma.deployerAnalytics.findMany({
        orderBy: { reputationScore: 'asc' },
        take: limit,
      });
    }
    const wallets = await this.prisma.token.findMany({
      where: { chain },
      select: { deployer: true },
      distinct: ['deployer'],
    });
    const walletSet = wallets.map((w) => w.deployer);
    return this.prisma.deployerAnalytics.findMany({
      where: { wallet: { in: walletSet } },
      orderBy: { reputationScore: 'asc' },
      take: limit,
    });
  }

  async getDeployerOverview(chain?: string): Promise<{
    averageCreatorReputation: number;
    worstCreator: { wallet: string; score: number } | null;
    bestCreator: { wallet: string; score: number } | null;
    repeatDeployers: number;
    totalDeployers: number;
  }> {
    let allQuery: Promise<{ wallet: string; reputationScore: number }[]>;

    if (chain) {
      const wallets = await this.prisma.token.findMany({
        where: { chain },
        select: { deployer: true },
        distinct: ['deployer'],
      });
      const walletSet = wallets.map((w) => w.deployer);
      allQuery = this.prisma.deployerAnalytics.findMany({
        where: { wallet: { in: walletSet } },
        select: { wallet: true, reputationScore: true },
      });
    } else {
      allQuery = this.prisma.deployerAnalytics.findMany({
        select: { wallet: true, reputationScore: true },
      });
    }

    const all = await allQuery;

    if (all.length === 0) {
      return {
        averageCreatorReputation: 0,
        worstCreator: null,
        bestCreator: null,
        repeatDeployers: 0,
        totalDeployers: 0,
      };
    }

    const totalScore = all.reduce((s, d) => s + d.reputationScore, 0);
    const best = all.reduce((prev, curr) =>
      curr.reputationScore > prev.reputationScore ? curr : prev,
    );
    const worst = all.reduce((prev, curr) =>
      curr.reputationScore < prev.reputationScore ? curr : prev,
    );

    return {
      averageCreatorReputation: Math.round(totalScore / all.length),
      worstCreator: { wallet: worst.wallet, score: worst.reputationScore },
      bestCreator: { wallet: best.wallet, score: best.reputationScore },
      repeatDeployers: all.filter((d) => d.reputationScore > 0).length,
      totalDeployers: all.length,
    };
  }

  async getB20Analytics(): Promise<B20Analytics> {
    const whereB20: Prisma.TokenWhereInput = { isB20: true };

    const [totalB20Tokens, b20Tokens] = await Promise.all([
      this.prisma.token.count({ where: whereB20 }),
      this.prisma.token.findMany({
        where: whereB20,
        orderBy: { discoveredAt: 'desc' },
        include: {
          analysis: { select: { riskScore: true, riskLevel: true } },
        },
      }) as Promise<TokenWithAnalysis[]>,
    ]);

    const confidences = b20Tokens.map((t) => t.b20Confidence);
    const averageConfidence =
      confidences.length > 0
        ? Math.round(confidences.reduce((a, b) => a + b, 0) / confidences.length)
        : 0;
    const highestConfidence = confidences.length > 0 ? Math.max(...confidences) : 0;
    const newestB20 = b20Tokens.length > 0 ? b20Tokens[0] : null;

    const now = new Date();
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const hourAgo = new Date(now.getTime() - 60 * 60 * 1000);

    const [detectedToday, detectedHour, deployerGroups] = await Promise.all([
      this.prisma.token.count({
        where: { ...whereB20, discoveredAt: { gte: todayStart } },
      }),
      this.prisma.token.count({
        where: { ...whereB20, discoveredAt: { gte: hourAgo } },
      }),
      this.prisma.token.groupBy({
        by: ['deployer'],
        where: whereB20,
        _count: { deployer: true },
        orderBy: { _count: { deployer: 'desc' } },
        take: 1,
      }),
    ]);

    const topCreator =
      deployerGroups.length > 0
        ? { deployer: deployerGroups[0].deployer, count: deployerGroups[0]._count.deployer }
        : null;

    const highestRisk =
      b20Tokens
        .filter((t) => t.analysis?.riskScore !== null)
        .sort((a, b) => (b.analysis?.riskScore ?? 0) - (a.analysis?.riskScore ?? 0))[0] ?? null;

    return {
      totalB20Tokens,
      averageConfidence,
      highestConfidence,
      newestB20,
      detectedToday,
      detectedHour,
      topCreator,
      highestRisk,
    };
  }
}

function buildOrderBy(
  sort: Required<SearchTokensOptions>['sort'],
): Prisma.TokenOrderByWithRelationInput | Prisma.TokenOrderByWithRelationInput[] {
  switch (sort) {
    case 'newest':
      return { discoveredAt: 'desc' };
    case 'oldest':
      return { discoveredAt: 'asc' };
    case 'highest_risk':
      return { analysis: { riskScore: 'desc' } };
    case 'lowest_risk':
      return { analysis: { riskScore: 'asc' } };
    case 'name_asc':
      return { name: 'asc' };
    case 'name_desc':
      return { name: 'desc' };
    default:
      return { discoveredAt: 'desc' };
  }
}
