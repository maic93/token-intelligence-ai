import {
  AnalysisRepository,
  TokenRepository,
  WalletRepository,
  TrendRepository,
  SmartMoneyRepository,
  FundingRepository,
  SignalRepository,
  WalletGraphRepository,
} from '@token-intelligence-ai/database';
import type { Logger } from '@token-intelligence-ai/shared';
import type { ChainConfig } from '@token-intelligence-ai/blockchain';
import {
  analyze,
  classifyB20,
  calculateDeployerReputation,
  analyzeToken,
  analyzeWallet,
  calculateSmartMoneyScore,
  analyzeFunding,
  buildFundingGraph,
  SignalEngine,
  findRecursiveFunding,
  findFundingClusters,
  findCircularFunding,
} from '@token-intelligence-ai/analysis';

import type { RpcClient, RpcTransaction } from './rpc.js';
import { detectErc20 } from './erc20.js';
import { validateTokenMetadata } from './erc20-validator.js';
import { publishWatchEvent } from './watch-publisher.js';

export class BlockProcessor {
  constructor(
    private readonly chain: ChainConfig,
    private readonly rpc: RpcClient,
    private readonly tokenRepo: TokenRepository,
    private readonly analysisRepo: AnalysisRepository,
    private readonly walletRepo: WalletRepository,
    private readonly trendRepo: TrendRepository,
    private readonly smartMoneyRepo: SmartMoneyRepository,
    private readonly fundingRepo: FundingRepository,
    private readonly signalRepo: SignalRepository,
    private readonly walletGraphRepo: WalletGraphRepository,
    private readonly log: Logger,
  ) {}

  private canCreateContract(_tx: RpcTransaction): boolean {
    // We now pass ALL transactions through receipt fetching and gate purely on
    // receipt.contractAddress being non-null.  The previous filter only caught
    // standard CREATE (tx.to === null) and missed CREATE2 factory deployments
    // (tx.to = factory address, receipt.contractAddress = new token), which
    // account for the majority of real-world token launches (pump.fun etc.).
    // The receipt fetch cost is bounded by MAX_RECEIPT_CONCURRENCY (8) and is
    // the authoritative source of truth for whether a contract was created.
    return true;
  }

  async processBlock(blockNumber: bigint): Promise<void> {
    const block = await this.rpc.getBlock(blockNumber);
    const blockTimestamp = new Date(parseInt(block.timestamp, 16) * 1000);

    const deployable = block.transactions.filter((tx) => this.canCreateContract(tx));
    this.log.info('Block processed', {
      chain: this.chain.name,
      block: blockNumber.toString(),
      txs: block.transactions.length,
      deployable: deployable.length,
    });
    if (deployable.length === 0) {
      await this.tokenRepo.saveLastProcessedBlock(this.chain.name, blockNumber);
      return;
    }

    const receipts = await this.rpc.getTransactionReceipts(deployable.map((tx) => tx.hash));
    const withContract = receipts.filter((r) => r && r.contractAddress).length;
    this.log.info('STAGE:receipts', {
      chain: this.chain.name,
      block: blockNumber.toString(),
      total: deployable.length,
      receipts: receipts.filter(Boolean).length,
      withContractAddress: withContract,
    });

    for (let i = 0; i < deployable.length; i++) {
      const tx = deployable[i];
      const receipt = receipts[i];

      if (!receipt) continue;
      if (!receipt.contractAddress) continue;
      if (receipt.status !== '0x1') continue;

      try {
        await this.processContractDeployment(tx, receipt, blockNumber, blockTimestamp);
      } catch (error) {
        this.log.error('Failed to process contract deployment', {
          chain: this.chain.name,
          txHash: tx.hash,
          contractAddress: receipt.contractAddress,
          blockNumber: blockNumber.toString(),
          error: String(error),
        });
      }
    }

    await this.tokenRepo.saveLastProcessedBlock(this.chain.name, blockNumber);
  }

  private async processContractDeployment(
    tx: RpcTransaction,
    receipt: { contractAddress: string | null; status: string; transactionHash: string },
    blockNumber: bigint,
    blockTimestamp: Date,
  ): Promise<void> {
    const contractAddress = receipt.contractAddress!.toLowerCase();
    this.log.info('STAGE:candidate', {
      chain: this.chain.name,
      contract: contractAddress,
      txHash: tx.hash,
      block: blockNumber.toString(),
    });
    const exists = await this.tokenRepo.tokenExists(this.chain.name, contractAddress);
    if (exists) {
      this.log.info('STAGE:exists true, skipping', { contract: contractAddress });
      return;
    }

    const result = await detectErc20(this.rpc, contractAddress);
    if (!result.metadata) {
      this.log.info('STAGE:erc20 failed', {
        contract: contractAddress,
        reason: result.reason || 'not ERC20',
      });
      return;
    }
    this.log.info('STAGE:metadata loaded', {
      contract: contractAddress,
      name: result.metadata.name,
      symbol: result.metadata.symbol,
      confidence: result.metadataConfidence,
    });

    const validation = validateTokenMetadata(result.metadata);
    if (!validation.valid) {
      this.log.info('STAGE:validator rejected', {
        contract: contractAddress,
        reason: validation.reason,
      });
      return;
    }
    this.log.info('STAGE:validator passed', { contract: contractAddress });

    const metadataConfidence = result.metadataConfidence;

    const b20Classification = classifyB20({
      name: result.metadata.name,
      symbol: result.metadata.symbol,
      deployer: tx.from.toLowerCase(),
      metadataConfidence,
      blockTimestamp,
    });

    const deployer = tx.from.toLowerCase();

    // Reputation is intentionally aggregated cross-chain: a deployer's history on
    // Base carries into Robinhood Chain and vice-versa.  To scope to the current
    // chain only, add `chain: this.chain.name` to the options below.
    const metrics = await this.tokenRepo.computeDeployerAnalytics(deployer, {
      incomingName: result.metadata.name,
      incomingSymbol: result.metadata.symbol,
      incomingMetadataConfidence: metadataConfidence,
      incomingB20Confidence: b20Classification.confidence,
    });

    // metrics.tokensCreated reflects historical tokens only; the incoming token is
    // not yet in the DB. All aggregate fields (avgMetadataConfidence, uniqueNames,
    // duplicateNames, etc.) already account for the incoming token via the options above.
    const firstDeployment = metrics.firstSeen ?? blockTimestamp;
    const spanMs = blockTimestamp.getTime() - firstDeployment.getTime();
    const deploymentSpanDays = spanMs / (1000 * 60 * 60 * 24);

    const repMetrics = {
      totalTokens: metrics.tokensCreated + 1,
      lowRiskTokens: metrics.lowRiskTokens,
      mediumRiskTokens: metrics.mediumRiskTokens,
      highRiskTokens: metrics.highRiskTokens,
      avgRiskScore: metrics.avgRiskScore,
      avgMetadataConfidence: metrics.avgMetadataConfidence,
      avgB20Confidence: metrics.avgB20Confidence,
      uniqueNames: metrics.uniqueNames,
      uniqueSymbols: metrics.uniqueSymbols,
      duplicateNames: metrics.duplicateNames,
      duplicateSymbols: metrics.duplicateSymbols,
      deploymentSpanDays,
    };

    const repResult = calculateDeployerReputation(repMetrics);

    let token;
    try {
      token = await this.tokenRepo.createToken({
        chain: this.chain.name,
        chainId: this.chain.chainId,
        contractAddress,
        deployer,
        name: result.metadata.name,
        symbol: result.metadata.symbol,
        decimals: result.metadata.decimals,
        totalSupply: result.metadata.totalSupply,
        blockNumber,
        blockTimestamp,
        transactionHash: tx.hash,
        metadataConfidence,
        isB20: b20Classification.isB20,
        b20Confidence: b20Classification.confidence,
        deployerReputation: repResult.score,
        deployerGrade: repResult.grade,
      });
    } catch (createError) {
      this.log.error('STAGE:createToken FAILED', {
        contract: contractAddress,
        error: String(createError),
      });
      throw createError;
    }
    this.log.info('STAGE:database insert success', {
      contract: contractAddress,
      tokenId: token.id,
    });

    this.tokenRepo
      .upsertDeployerAnalytics(deployer, repResult.score, repResult.grade)
      .catch((error) => {
        this.log.error('Failed to update deployer analytics', {
          contractAddress,
          deployer,
          error: String(error),
        });
      });

    this.log.info('New token discovered', {
      chain: this.chain.name,
      contractAddress,
      symbol: result.metadata.symbol,
      name: result.metadata.name,
      tokenId: token.id,
      metadataConfidence,
      deployerReputation: repResult.score,
      deployerGrade: repResult.grade,
    });

    await publishWatchEvent(
      token.id,
      'NEW_TOKEN',
      `New token ${result.metadata.name} (${result.metadata.symbol}) discovered on ${this.chain.displayName}`,
      {
        chain: this.chain.name,
        contractAddress,
        name: result.metadata.name,
        symbol: result.metadata.symbol,
      },
    );

    // ── Stage: risk analysis ─────────────────────────────────────────────────
    // analyze() makes several eth_call RPCs.  A failure here should not prevent
    // the token from receiving AI classification, trend contribution, or a signal.
    let analysisResult: Awaited<ReturnType<typeof analyze>> | null = null;
    try {
      analysisResult = await analyze(token, {
        currentBlockNumber: blockNumber,
        rpc: {
          ethCall: (to: string, data: string) => this.rpc.ethCall(to, data),
          getCode: (address: string) => this.rpc.getCode(address),
          getBalance: (address: string) => this.rpc.getBalance(address),
        },
        getDeployerCount: (deployer: string, chain: string) =>
          this.analysisRepo.getDeployerTokenCount(deployer, chain),
      });
      this.log.info('STAGE:risk analysis complete', {
        contract: contractAddress,
        riskScore: analysisResult.riskScore,
        riskLevel: analysisResult.riskLevel,
      });
      await this.analysisRepo.createAnalysis(token.id, analysisResult);
    } catch (error) {
      this.log.error('STAGE:risk analysis failed', { contractAddress, error: String(error) });
    }

    // ── Stage: AI classification ─────────────────────────────────────────────
    // analyzeToken() is pure (no I/O).  updateToken() is a simple DB write.
    // We run this regardless of whether risk analysis succeeded so the token
    // receives at least an AI category even if the risk score is missing.
    const intelligence = analyzeToken({
      name: result.metadata.name,
      symbol: result.metadata.symbol,
      riskScore: analysisResult?.riskScore ?? 0,
      riskLevel: analysisResult?.riskLevel ?? 'UNKNOWN',
      metadataConfidence,
      isB20: b20Classification.isB20,
      b20Confidence: b20Classification.confidence,
      deployerReputation: repResult.score,
      deployerGrade: repResult.grade,
      totalSupply: result.metadata.totalSupply,
      decimals: result.metadata.decimals,
    });

    try {
      await this.tokenRepo.updateToken(token.id, {
        aiCategory: intelligence.category,
        aiRecommendation: intelligence.recommendation,
        aiConfidence: Math.round(intelligence.confidence),
        aiSummary: intelligence.summary,
      });
      this.log.info('STAGE:AI classification complete', {
        contract: contractAddress,
        category: intelligence.category,
        recommendation: intelligence.recommendation,
        confidence: intelligence.confidence,
      });
    } catch (error) {
      this.log.error('STAGE:AI classification write failed', {
        contractAddress,
        error: String(error),
      });
    }

    if (
      analysisResult &&
      (analysisResult.riskLevel === 'HIGH' || analysisResult.riskLevel === 'CRITICAL')
    ) {
      publishWatchEvent(
        token.id,
        'HIGH_RISK',
        `${result.metadata.name} (${result.metadata.symbol}) flagged as ${analysisResult.riskLevel} risk (score: ${analysisResult.riskScore}/100)`,
        {
          chain: this.chain.name,
          contractAddress,
          riskScore: analysisResult.riskScore,
          riskLevel: analysisResult.riskLevel,
        },
      );
    }

    // ── Stages: profiles, trends, signal ────────────────────────────────────
    // Each of these already has internal try/catch, so a failure in one does
    // not prevent the others from running.
    await this.recomputeWalletAndSmartMoneyProfiles(deployer, blockTimestamp);

    await this.recomputeFundingProfile(deployer, blockNumber);

    await this.updateTrends({
      chain: this.chain.name,
      deployer,
      aiCategory: intelligence.category,
      riskScore: analysisResult?.riskScore ?? 0,
      riskLevel: analysisResult?.riskLevel ?? 'UNKNOWN',
      metadataConfidence,
      aiConfidence: Math.round(intelligence.confidence),
      deployerReputation: repResult.score,
      discoveredAt: blockTimestamp,
      isB20: b20Classification.isB20,
    });

    await this.generateTokenSignal(token.id, deployer, {
      chain: this.chain.name,
      contractAddress,
      name: result.metadata.name,
      symbol: result.metadata.symbol,
      riskScore: analysisResult?.riskScore ?? 0,
      riskLevel: analysisResult?.riskLevel ?? 'UNKNOWN',
      metadataConfidence,
      aiConfidence: Math.round(intelligence.confidence),
      aiCategory: intelligence.category,
      aiRecommendation: intelligence.recommendation,
      isB20: b20Classification.isB20,
      deployerReputation: repResult.score,
      deployerGrade: repResult.grade,
      blockTimestamp,
    });
  }

  private async updateTrends(input: {
    chain: string;
    deployer: string;
    aiCategory: string;
    riskScore: number;
    riskLevel: string;
    metadataConfidence: number;
    aiConfidence: number;
    deployerReputation: number;
    discoveredAt: Date;
    isB20: boolean;
  }): Promise<void> {
    try {
      const isHighRisk = input.riskLevel === 'HIGH' || input.riskLevel === 'CRITICAL';
      const periods = ['hourly', 'daily', 'weekly'] as const;

      for (const period of periods) {
        await this.trendRepo.upsertSnapshot(period, input.discoveredAt, input.deployer, {
          tokensIndexed: 1,
          highRiskTokens: isHighRisk ? 1 : 0,
          averageRisk: input.riskScore,
          averageMetadataConfidence: input.metadataConfidence,
          averageAIConfidence: input.aiConfidence,
          totalDeployments: 1,
        });

        await this.trendRepo.upsertCategoryTrend(
          input.aiCategory,
          period,
          input.discoveredAt,
          input.deployer,
          {
            tokensIndexed: 1,
            averageRisk: input.riskScore,
            averageConfidence: input.aiConfidence,
          },
        );

        await this.trendRepo.upsertChainTrend(
          input.chain,
          period,
          input.discoveredAt,
          input.deployer,
          {
            tokensIndexed: 1,
            averageRisk: input.riskScore,
            averageMetadataConfidence: input.metadataConfidence,
            averageAIConfidence: input.aiConfidence,
            averageDeployerReputation: input.deployerReputation,
          },
        );

        await this.trendRepo.upsertDeployerTrend(input.deployer, period, input.discoveredAt, {
          tokensIndexed: 1,
          averageRisk: input.riskScore,
          averageMetadataConfidence: input.metadataConfidence,
          averageAIConfidence: input.aiConfidence,
          reputation: input.deployerReputation,
        });
      }
    } catch (error) {
      this.log.error('Failed to update trends', {
        chain: input.chain,
        error: String(error),
      });
    }
  }

  private async recomputeWalletAndSmartMoneyProfiles(
    deployer: string,
    blockTimestamp: Date,
  ): Promise<void> {
    // Single shared fetch for both wallet profile and smart money profile.
    // Previously two separate methods each called getTokensByDeployer and
    // getAnalysesByTokenIds independently — 4 DB round trips for identical data.
    try {
      const tokens = await this.tokenRepo.getTokensByDeployer(deployer);

      let highRisk = 0;
      let successful = 0;
      let failed = 0;
      let totalMetaConf = 0;
      let totalAiConf = 0;
      let b20Count = 0;
      const chains = new Set<string>();
      const holdTimes: number[] = [];

      for (const t of tokens) {
        totalMetaConf += t.metadataConfidence;
        totalAiConf += t.aiConfidence;
        if (t.isB20) b20Count++;
        chains.add(t.chain);
        const ageDays = (Date.now() - t.discoveredAt.getTime()) / (1000 * 60 * 60 * 24);
        if (ageDays > 0) holdTimes.push(ageDays);
      }

      const analyses = await this.analysisRepo.getAnalysesByTokenIds(tokens.map((t) => t.id));
      const analysisMap = new Map(analyses.map((a) => [a.tokenId, a]));

      const totalRiskScores: number[] = [];
      for (const t of tokens) {
        const analysis = analysisMap.get(t.id);
        if (analysis) {
          totalRiskScores.push(analysis.riskScore);
          if (analysis.riskLevel === 'HIGH' || analysis.riskLevel === 'CRITICAL') highRisk++;
          if (analysis.riskLevel === 'LOW' || analysis.riskLevel === 'SAFE') successful++;
          else if (analysis.riskLevel === 'HIGH' || analysis.riskLevel === 'CRITICAL') failed++;
        }
      }

      const firstSeen =
        tokens.length > 0
          ? tokens.reduce(
              (earliest, t) => (t.discoveredAt < earliest ? t.discoveredAt : earliest),
              tokens[0].discoveredAt,
            )
          : blockTimestamp;
      const lastSeen = blockTimestamp;
      const walletAgeDays = Math.round((Date.now() - firstSeen.getTime()) / (1000 * 60 * 60 * 24));
      const spanMs = lastSeen.getTime() - firstSeen.getTime();
      const deploymentSpanDays = spanMs / (1000 * 60 * 60 * 24);
      const averageRisk =
        totalRiskScores.length > 0
          ? Math.round(totalRiskScores.reduce((a, b) => a + b, 0) / totalRiskScores.length)
          : null;
      const avgMetaConf = tokens.length > 0 ? totalMetaConf / tokens.length : 0;
      const avgAiConf = tokens.length > 0 ? totalAiConf / tokens.length : 0;

      // ── Wallet profile ──────────────────────────────────────────────────
      const walletMetrics: import('@token-intelligence-ai/analysis').WalletMetrics = {
        totalDeployments: tokens.length,
        successfulTokens: successful,
        highRiskTokens: highRisk,
        b20Tokens: b20Count,
        averageRisk,
        averageMetadataConfidence: avgMetaConf,
        averageAiConfidence: avgAiConf,
        walletAgeDays,
        deploymentSpanDays,
      };

      const walletAnalysis = analyzeWallet(deployer, walletMetrics, firstSeen, lastSeen);

      await this.walletRepo.updateWallet(deployer, {
        walletAgeDays: walletAnalysis.walletAgeDays,
        firstSeen,
        lastSeen,
        totalDeployments: walletAnalysis.totalDeployments,
        successfulTokens: walletAnalysis.successfulTokens,
        highRiskTokens: walletAnalysis.highRiskTokens,
        b20Tokens: walletAnalysis.b20Tokens,
        averageRisk: walletAnalysis.averageRisk,
        averageMetadataConfidence: walletAnalysis.averageMetadataConfidence,
        averageAiConfidence: walletAnalysis.averageAiConfidence,
        reputation: walletAnalysis.reputation,
        grade: walletAnalysis.grade,
        labels: walletAnalysis.labels,
        summary: walletAnalysis.summary,
      });

      this.log.info('Wallet profile updated', {
        deployer,
        reputation: walletAnalysis.reputation,
        grade: walletAnalysis.grade,
      });

      // ── Smart money profile ─────────────────────────────────────────────
      if (tokens.length === 0) return;

      const avgHoldTimeDays =
        holdTimes.length > 0
          ? Math.round((holdTimes.reduce((a, b) => a + b, 0) / holdTimes.length) * 100) / 100
          : null;

      const smResult = calculateSmartMoneyScore({
        wallet: deployer,
        tokensCreated: tokens.length,
        successfulTokens: successful,
        failedTokens: failed,
        highRiskTokens: highRisk,
        averageRisk,
        averageMetadataConfidence: avgMetaConf,
        averageAIConfidence: avgAiConf,
        reputation: 50,
        walletAgeDays,
        deploymentSpanDays,
        b20Count,
        chains: Array.from(chains),
        firstSeen,
        lastSeen,
      });

      await this.smartMoneyRepo.upsertProfile(deployer, {
        score: smResult.score,
        grade: smResult.grade,
        firstSeen,
        lastSeen,
        tokensCreated: tokens.length,
        averageRisk,
        averageMetadataConfidence: avgMetaConf,
        averageAIConfidence: avgAiConf,
        successfulTokens: successful,
        failedTokens: failed,
        averageHoldTimeDays: avgHoldTimeDays,
        winRate: smResult.winRate,
        labels: smResult.labels,
        summary: smResult.summary,
      });

      this.log.info('Smart money profile updated', {
        deployer,
        score: smResult.score,
        grade: smResult.grade,
      });
    } catch (error) {
      this.log.error('Failed to recompute wallet/smart money profiles', {
        deployer,
        error: String(error),
      });
    }
  }

  private async recomputeFundingProfile(deployer: string, currentBlock: bigint): Promise<void> {
    try {
      const tokens = await this.tokenRepo.getTokensByDeployer(deployer);
      if (tokens.length === 0) return;

      const deployerBlockTimestamp = tokens[0].blockTimestamp;

      // Skip the trace_filter RPC call when we already have a confirmed funding source.
      // Funding is a one-time historical fact (who funded the wallet before it deployed).
      // Re-fetching from block 0 on every new token from the same deployer is extremely
      // expensive and always returns the same answer once a funder is found.
      const existingProfile = await this.fundingRepo.getFundingProfile(deployer);
      if (existingProfile?.fundedBy) {
        this.log.info('Funding profile already known, skipping trace_filter', {
          deployer,
          source: existingProfile.fundingSourceType,
        });
        return;
      }

      // Bound the lookback: only scan blocks from a reasonable window before the
      // earliest known deployment to avoid scanning chain history unnecessarily.
      const earliestToken = tokens.reduce(
        (min, t) => (t.blockNumber < min ? t.blockNumber : min),
        tokens[0].blockNumber,
      );
      // Look back at most 50,000 blocks (~7 days on Base/Robinhood) before first deploy.
      const LOOKBACK_BLOCKS = 50_000n;
      const fromBlock = earliestToken > LOOKBACK_BLOCKS ? earliestToken - LOOKBACK_BLOCKS : 0n;

      const incomingTxs = await this.rpc.getInboundTransfers(deployer, fromBlock, currentBlock);
      const fundingResult = analyzeFunding(
        {
          deployer,
          deployerFirstSeen: deployerBlockTimestamp,
          deployerTxHash: tokens[0].transactionHash,
          deployerBlockNumber: currentBlock,
          deployerBlockTimestamp,
        },
        incomingTxs,
      );

      await this.fundingRepo.upsertFundingProfile(deployer, {
        fundedBy: fundingResult.fundedBy,
        fundingTxHash: fundingResult.fundingTxHash,
        fundingBlock: fundingResult.fundingBlock ? BigInt(fundingResult.fundingBlock) : null,
        fundingTimestamp: fundingResult.fundingTimestamp,
        fundingAmount: fundingResult.fundingAmount,
        fundingCurrency: 'ETH',
        timeToDeploymentMinutes: fundingResult.timeToDeploymentMinutes,
        fundingSourceType: fundingResult.fundingSourceType,
        clusterId: fundingResult.fundedBy ? `cluster:${fundingResult.fundedBy}` : null,
        firstSeen: fundingResult.fundingTimestamp,
      });

      this.log.info('Funding profile updated', {
        deployer,
        source: fundingResult.fundingSourceType,
        confidence: fundingResult.confidence,
      });

      if (fundingResult.fundedBy) {
        const clusterProfiles = await this.fundingRepo.getWalletsByFunder(fundingResult.fundedBy);
        const activeWallets = new Map<
          string,
          {
            wallet: string;
            fundedBy: string | null;
            chain?: string;
            amount?: string;
            timestamp?: Date;
            txHash?: string;
            blockNumber?: bigint;
          }
        >();

        // Current deployer — use fields directly from fundingResult.
        activeWallets.set(deployer, {
          wallet: deployer,
          fundedBy: fundingResult.fundedBy,
          chain: this.chain.name,
          amount: fundingResult.fundingAmount ?? undefined,
          timestamp: fundingResult.fundingTimestamp ?? undefined,
          txHash: fundingResult.fundingTxHash ?? undefined,
          blockNumber: fundingResult.fundingBlock ? BigInt(fundingResult.fundingBlock) : undefined,
        });

        // Other wallets funded by the same funder — use fields from their profiles.
        for (const p of clusterProfiles) {
          if (!activeWallets.has(p.wallet)) {
            activeWallets.set(p.wallet, {
              wallet: p.wallet,
              fundedBy: p.fundedBy,
              chain: this.chain.name,
              amount: p.fundingAmount ?? undefined,
              timestamp: p.fundingTimestamp ? new Date(p.fundingTimestamp) : undefined,
              txHash: p.fundingTxHash ?? undefined,
              blockNumber: p.fundingBlock ? BigInt(p.fundingBlock) : undefined,
            });
          }
        }

        // Pass walletGraphRepo so buildFundingGraph can persist WalletEdge rows.
        // Previously repo was omitted, so saveEdge was never called and
        // wallet_edges remained permanently empty despite funding profiles existing.
        const graph = await buildFundingGraph(
          Array.from(activeWallets.values()),
          this.walletGraphRepo,
        );
        await this.fundingRepo.upsertCluster(fundingResult.fundedBy, {
          walletCount: graph.nodes.length,
          deployments: graph.edges.length,
          successfulTokens: 0,
          highRiskTokens: 0,
          chains: [this.chain.name],
          totalFunding: fundingResult.fundingAmount ?? '0',
          firstSeen: fundingResult.fundingTimestamp,
          lastSeen: deployerBlockTimestamp,
        });
      }
    } catch (error) {
      this.log.error('Failed to recompute funding profile', { deployer, error: String(error) });
    }
  }

  private async generateTokenSignal(
    tokenId: string,
    deployer: string,
    ctx: {
      chain: string;
      contractAddress: string;
      name: string;
      symbol: string;
      riskScore: number;
      riskLevel: string;
      metadataConfidence: number;
      aiConfidence: number;
      aiCategory: string;
      aiRecommendation: string;
      isB20: boolean;
      deployerReputation: number;
      deployerGrade: string;
      blockTimestamp: Date;
    },
  ): Promise<void> {
    try {
      const [smartMoneyProfile, fundingProfile, walletProfile] = await Promise.all([
        this.smartMoneyRepo.getProfile(deployer),
        this.fundingRepo.getFundingProfile(deployer),
        this.walletRepo.getWallet(deployer),
      ]);

      const clusterSize = fundingProfile?.fundedBy
        ? (await this.fundingRepo.getWalletsByFunder(fundingProfile.fundedBy)).length
        : null;

      const smScore = smartMoneyProfile?.score ?? null;
      const smGrade = smartMoneyProfile?.grade ?? null;

      // Compute wallet graph signals. These are cheap reads against already-persisted
      // WalletEdge rows — no new RPC calls. We resolve them in parallel.
      const [fundingTree, fundingClusters, circularFunding] = await Promise.all([
        findRecursiveFunding(this.walletGraphRepo, deployer, 3),
        findFundingClusters(this.walletGraphRepo, [deployer]),
        findCircularFunding(this.walletGraphRepo),
      ]);

      const graphRecursiveFundingDepth =
        fundingTree.chain.length > 0 ? fundingTree.chain.length : null;
      const deployerCluster = fundingClusters.find((c) =>
        c.members.some((m) => m.wallet === deployer),
      );
      const graphClusterSize = deployerCluster?.size ?? null;
      const graphClusterScore = deployerCluster?.avgScore ?? null;
      const graphHasCircularFunding = circularFunding.some((c) => c.wallet === deployer);
      // Shared deployers: count wallets in the same cluster that also deployed tokens.
      const graphSharedDeployers = deployerCluster
        ? deployerCluster.members.filter((m) => m.wallet !== deployer).length
        : 0;

      const engine = new SignalEngine();
      const signalInput = {
        tokenId,
        contractAddress: ctx.contractAddress,
        chain: ctx.chain,
        name: ctx.name,
        symbol: ctx.symbol,
        deployer,
        riskScore: ctx.riskScore,
        riskLevel: ctx.riskLevel,
        aiCategory: ctx.aiCategory,
        aiConfidence: ctx.aiConfidence,
        aiRecommendation: ctx.aiRecommendation,
        metadataConfidence: ctx.metadataConfidence,
        isB20: ctx.isB20,
        deployerReputation: ctx.deployerReputation,
        deployerGrade: ctx.deployerGrade,
        discoveredAt: ctx.blockTimestamp,
        smartMoneyScore: smScore,
        smartMoneyGrade: smGrade,
        fundingSourceType: fundingProfile?.fundingSourceType ?? 'Unknown',
        fundingSourceLabel: fundingProfile?.fundingSourceLabel ?? 'Unknown',
        fundingAmount: fundingProfile?.fundingAmount ?? null,
        timeToDeploymentMinutes: fundingProfile?.timeToDeploymentMinutes ?? null,
        fundedBy: fundingProfile?.fundedBy ?? null,
        fundedByClusterSize: clusterSize,
        walletTotalDeployments: walletProfile?.totalDeployments ?? 0,
        walletSuccessfulTokens: walletProfile?.successfulTokens ?? 0,
        walletHighRiskTokens: walletProfile?.highRiskTokens ?? 0,
        walletAgeDays: walletProfile?.walletAgeDays ?? null,
        graphClusterSize,
        graphClusterScore,
        graphRecursiveFundingDepth,
        graphSharedDeployers,
        graphHasCircularFunding,
        graphTeamWalletOverlap: graphSharedDeployers,
      };

      const result = engine.generateTokenSignal(signalInput);

      await this.signalRepo.upsertSignal(tokenId, {
        tokenId,
        signal: result.signal,
        rating: result.rating,
        headline: result.headline,
        summary: result.summary,
        strengths: result.strengths,
        weaknesses: result.weaknesses,
        reasons: result.reasons,
        recommendation: result.recommendation,
        opportunityScore: result.opportunityScore,
        riskScore: result.riskScore,
        confidence: result.confidence,
      });

      this.log.info('Signal generated', {
        chain: ctx.chain,
        contract: ctx.contractAddress,
        signal: result.signal,
        rating: result.rating,
        confidence: result.confidence,
      });
    } catch (error) {
      this.log.error('Failed to generate signal', {
        chain: ctx.chain,
        tokenId,
        error: String(error),
      });
    }
  }
}
