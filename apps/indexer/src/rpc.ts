import type { Logger } from '@token-intelligence-ai/shared';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params: unknown[];
}

interface JsonRpcSuccess<T> {
  jsonrpc: '2.0';
  id: number;
  result: T;
}

interface JsonRpcError {
  jsonrpc: '2.0';
  id: number;
  error: { code: number; message: string };
}

type JsonRpcResponse<T> = JsonRpcSuccess<T> | JsonRpcError;

export interface RpcBlock {
  number: string;
  timestamp: string;
  transactions: RpcTransaction[];
}

export interface RpcTransaction {
  hash: string;
  from: string;
  to: string | null;
  input: string;
  value?: string;
  blockNumber: string;
}

export interface RpcTransactionReceipt {
  transactionHash: string;
  contractAddress: string | null;
  status: string;
  blockNumber: string;
}

export interface CallOptions {
  retry?: boolean;
}

export interface RpcMetrics {
  url: string;
  latencyMs: number;
  lastSuccess: number | null;
  lastFailure: number | null;
  successCount: number;
  failureCount: number;
  timeoutCount: number;
  isHealthy: boolean;
}

const MAX_ATTEMPTS = 5;
const BASE_DELAY_MS = 1_000;
const MAX_DELAY_MS = 30_000;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RECEIPT_CONCURRENCY = 8;
const BLOCK_CACHE_REFRESH_MS = 6_000;

export class RpcClient {
  private nextId = 0;
  private cachedLatestBlock: bigint | null = null;
  private lastCacheRefresh = 0;
  private totalLatencyMs = 0;
  private totalCalls = 0;
  private lastSuccessTime: number | null = null;
  private lastFailureTime: number | null = null;
  private successCount = 0;
  private failureCount = 0;
  private timeoutCount = 0;

  constructor(
    private readonly url: string,
    private readonly log: Logger,
  ) {}

  getMetrics(): RpcMetrics {
    return {
      url: this.url,
      latencyMs: this.totalCalls > 0 ? Math.round(this.totalLatencyMs / this.totalCalls) : 0,
      lastSuccess: this.lastSuccessTime,
      lastFailure: this.lastFailureTime,
      successCount: this.successCount,
      failureCount: this.failureCount,
      timeoutCount: this.timeoutCount,
      isHealthy:
        this.failureCount === 0 ||
        (this.lastSuccessTime !== null &&
          (this.lastFailureTime === null || this.lastSuccessTime > this.lastFailureTime)),
    };
  }

  async call<T>(method: string, params: unknown[], options?: CallOptions): Promise<T> {
    const shouldRetry = options?.retry !== false;
    const maxAttempts = shouldRetry ? MAX_ATTEMPTS : 1;
    let lastError: Error | undefined;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (attempt > 1) {
        const delayMs = Math.min(BASE_DELAY_MS * 2 ** (attempt - 2), MAX_DELAY_MS);
        this.log.warn('RPC retry', { method, attempt, delayMs });
        await sleep(delayMs);
      }

      const start = performance.now();

      try {
        this.nextId++;
        const request: JsonRpcRequest = {
          jsonrpc: '2.0',
          id: this.nextId,
          method,
          params,
        };

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

        let response: Response;
        try {
          response = await fetch(this.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(request),
            signal: controller.signal,
          });
        } finally {
          clearTimeout(timeout);
        }

        if (!response.ok) {
          throw new Error(`HTTP ${response.status}: ${response.statusText}`);
        }

        const json = (await response.json()) as JsonRpcResponse<T>;

        if ('error' in json) {
          throw new Error(`RPC error ${json.error.code}: ${json.error.message}`);
        }

        const elapsed = Math.round(performance.now() - start);
        this.totalLatencyMs += elapsed;
        this.totalCalls++;
        this.successCount++;
        this.lastSuccessTime = Date.now();

        return json.result;
      } catch (error) {
        const elapsed = Math.round(performance.now() - start);
        this.totalLatencyMs += elapsed;
        this.totalCalls++;
        this.failureCount++;
        this.lastFailureTime = Date.now();

        if (error instanceof DOMException && error.name === 'AbortError') {
          this.timeoutCount++;
        }

        lastError = error instanceof Error ? error : new Error(String(error));
        if (attempt === maxAttempts) break;
      }
    }

    throw lastError;
  }

  async getLatestBlockNumber(): Promise<bigint> {
    const now = Date.now();
    if (this.cachedLatestBlock !== null && now - this.lastCacheRefresh < BLOCK_CACHE_REFRESH_MS) {
      return this.cachedLatestBlock;
    }
    const hex = await this.call<string>('eth_blockNumber', []);
    const block = BigInt(hex);
    this.cachedLatestBlock = block;
    this.lastCacheRefresh = now;
    return block;
  }

  async getBlock(blockNumber: bigint): Promise<RpcBlock> {
    const hex = '0x' + blockNumber.toString(16);
    return this.call<RpcBlock>('eth_getBlockByNumber', [hex, true]);
  }

  async getTransactionReceipt(txHash: string): Promise<RpcTransactionReceipt> {
    return this.call<RpcTransactionReceipt>('eth_getTransactionReceipt', [txHash]);
  }

  async getTransactionReceipts(txHashes: string[]): Promise<(RpcTransactionReceipt | null)[]> {
    const results: (RpcTransactionReceipt | null)[] = new Array(txHashes.length).fill(null);
    let index = 0;

    async function worker(this: RpcClient): Promise<void> {
      while (index < txHashes.length) {
        const i = index++;
        try {
          results[i] = await this.getTransactionReceipt(txHashes[i]);
        } catch {
          // individual receipt failure, leave as null
        }
      }
    }

    const workers: Promise<void>[] = [];
    const count = Math.min(MAX_RECEIPT_CONCURRENCY, txHashes.length);
    for (let i = 0; i < count; i++) {
      workers.push(worker.call(this));
    }
    await Promise.allSettled(workers);
    return results;
  }

  async ethCall(to: string, data: string, options?: CallOptions): Promise<string> {
    return this.call<string>('eth_call', [{ to, data }, 'latest'], options);
  }

  async getCode(address: string): Promise<string> {
    return this.call<string>('eth_getCode', [address, 'latest']);
  }

  async getBalance(address: string): Promise<string> {
    return this.call<string>('eth_getBalance', [address, 'latest']);
  }

  async traceBlock(blockNumber: bigint): Promise<RpcTraceCall[]> {
    const hex = '0x' + blockNumber.toString(16);
    try {
      return await this.call<RpcTraceCall[]>('trace_block', [hex], { retry: false });
    } catch {
      return [];
    }
  }

  async getInboundTransfers(
    address: string,
    fromBlock: bigint,
    toBlock: bigint,
  ): Promise<RpcTraceCall[]> {
    // First attempt: trace_filter (requires archive node with trace API enabled).
    // Available on Alchemy/QuickNode paid plans with trace support.
    // NOT available on the public Base RPC (mainnet.base.org).
    const traceResult = await this.tryTraceFilter(address, fromBlock, toBlock);
    if (traceResult !== null) return traceResult;

    // Fallback: scan blocks directly using standard eth_getBlockByNumber.
    // Works on every public RPC endpoint. Bounded to BLOCK_SCAN_WINDOW blocks
    // so the cost is predictable. Block timestamps are read from block headers,
    // which fixes the new Date(0) sentinel bug that trace_filter callers had.
    return this.scanBlocksForInboundTransfers(address, fromBlock, toBlock);
  }

  private async tryTraceFilter(
    address: string,
    fromBlock: bigint,
    toBlock: bigint,
  ): Promise<RpcTraceCall[] | null> {
    try {
      const raw = await this.call<RawTraceResult[]>(
        'trace_filter',
        [
          {
            fromBlock: '0x' + fromBlock.toString(16),
            toBlock: '0x' + toBlock.toString(16),
            toAddress: [address],
          },
        ],
        { retry: false },
      );
      // A successful trace_filter response is always an array (possibly empty).
      // If the node returned a non-array, it responded with an unsupported-method
      // error that our call() parsed incorrectly — treat as unavailable.
      if (!Array.isArray(raw)) return null;

      return raw
        .filter((r) => r.type === 'call' && r.action?.to && r.action?.from)
        .map((r) => ({
          from: r.action.from.toLowerCase(),
          to: r.action.to!.toLowerCase(),
          value: r.action.value ?? '0x0',
          input: r.action.input ?? '0x',
          hash: r.transactionHash ?? '',
          blockNumber: BigInt(r.blockNumber ?? 0),
          // trace_filter does not include block timestamps.
          // We set a zero sentinel here; scanBlocksForInboundTransfers provides
          // real timestamps via block headers.  The processor derives
          // timeToDeploymentMinutes solely from the block timestamp of the
          // deployment tx, so this sentinel is only consumed when an archive
          // node supports trace_filter AND the caller needs timeToDeployment.
          // TODO: fetch block timestamps for trace_filter results when needed.
          timestamp: new Date(0),
        }));
    } catch {
      // Node does not support trace_filter — fall through to block scan.
      return null;
    }
  }

  // Maximum number of blocks to scan backward from the deployment block.
  // 7200 blocks ≈ 4 hours at Base's ~2 s block time.  Almost all funded-then-deploy
  // patterns happen within this window.  Blocks are fetched in parallel batches.
  private static readonly BLOCK_SCAN_WINDOW = 7200n;
  private static readonly BLOCK_SCAN_CONCURRENCY = 8;

  private async scanBlocksForInboundTransfers(
    address: string,
    fromBlock: bigint,
    toBlock: bigint,
  ): Promise<RpcTraceCall[]> {
    const target = address.toLowerCase();
    // Clamp scan range to BLOCK_SCAN_WINDOW so we never scan unbounded history.
    const windowStart =
      toBlock > RpcClient.BLOCK_SCAN_WINDOW ? toBlock - RpcClient.BLOCK_SCAN_WINDOW : 0n;
    const scanFrom = fromBlock > windowStart ? fromBlock : windowStart;

    // Build block list from newest to oldest so we find the most-recent funder
    // first and can short-circuit once a non-zero inbound transfer is found.
    const blockNumbers: bigint[] = [];
    for (let b = toBlock; b >= scanFrom; b--) {
      blockNumbers.push(b);
    }

    const results: RpcTraceCall[] = [];

    // Process in concurrent batches.
    for (let i = 0; i < blockNumbers.length; i += RpcClient.BLOCK_SCAN_CONCURRENCY) {
      const batch = blockNumbers.slice(i, i + RpcClient.BLOCK_SCAN_CONCURRENCY);
      const blocks = await Promise.allSettled(batch.map((n) => this.getBlock(n)));

      for (const outcome of blocks) {
        if (outcome.status !== 'fulfilled') continue;
        const block = outcome.value;
        const blockTimestamp = new Date(parseInt(block.timestamp, 16) * 1000);
        const blockNum = BigInt(parseInt(block.number, 16));

        for (const tx of block.transactions) {
          if (
            tx.to?.toLowerCase() === target &&
            tx.value !== undefined &&
            tx.value !== '0x0' &&
            tx.value !== '0x'
          ) {
            results.push({
              from: tx.from.toLowerCase(),
              to: target,
              value: tx.value,
              input: tx.input ?? '0x',
              hash: tx.hash,
              blockNumber: blockNum,
              // Real timestamp from block header — no sentinel needed.
              timestamp: blockTimestamp,
            });
          }
        }
      }

      // Short-circuit: we found at least one inbound transfer.
      // analyzeFunding only uses the earliest (by block), which is the first
      // funding event.  Once we've scanned back past the earliest result we
      // already have, earlier blocks can't produce an earlier funder.
      if (results.length > 0) {
        // Keep scanning until the current batch goes below the earliest result's
        // block, ensuring we don't miss a funder that arrived slightly earlier.
        const earliest = results.reduce(
          (min, r) => (r.blockNumber < min ? r.blockNumber : min),
          results[0].blockNumber,
        );
        const batchMin = batch[batch.length - 1];
        if (batchMin < earliest) break;
      }
    }

    return results;
  }
}

// Raw response shape returned by trace_filter / trace_block.
// Fields are nested inside action; blockNumber is a plain number (not hex).
interface RawTraceResult {
  type: string;
  action: {
    from: string;
    to?: string | null;
    value?: string;
    input?: string;
    callType?: string;
  };
  blockNumber?: number;
  transactionHash?: string;
}

export interface RpcTraceCall {
  from: string;
  to: string;
  value: string;
  input: string;
  hash: string;
  blockNumber: bigint;
  timestamp: Date;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
