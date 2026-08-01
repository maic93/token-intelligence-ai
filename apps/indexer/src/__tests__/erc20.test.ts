import { describe, it, expect, vi, type MockedFunction } from 'vitest';
import { detectErc20 } from '../erc20.js';
import type { RpcClient } from '../rpc.js';

// ---------------------------------------------------------------------------
// ABI encoding helpers
// ---------------------------------------------------------------------------

/** ABI-encode a UTF-8 string as a bytes32-padded dynamic string return value. */
function abiEncodeString(s: string): string {
  const encoded = new TextEncoder().encode(s);
  const offset = Buffer.alloc(32);
  offset[31] = 32; // offset = 0x20
  const length = Buffer.alloc(32);
  length[31] = encoded.length;
  const padded = Buffer.alloc(Math.ceil(encoded.length / 32) * 32);
  Buffer.from(encoded).copy(padded);
  return '0x' + Buffer.concat([offset, length, padded]).toString('hex');
}

/** ABI-encode a uint8 (e.g. decimals). */
function abiEncodeUint8(n: number): string {
  const buf = Buffer.alloc(32);
  buf[31] = n;
  return '0x' + buf.toString('hex');
}

/** ABI-encode a uint256 (e.g. totalSupply). */
function abiEncodeUint256(n: bigint): string {
  const hex = n.toString(16).padStart(64, '0');
  return '0x' + hex;
}

// ---------------------------------------------------------------------------
// Mock RPC builder
// ---------------------------------------------------------------------------

type EthCallFn = (address: string, data: string, opts?: { retry?: boolean }) => Promise<string>;

function buildRpc(overrides: {
  symbol?: string | Error;
  decimals?: number | Error;
  name?: string | null | Error;
  totalSupply?: bigint | null | Error;
}): Pick<RpcClient, 'ethCall'> {
  const ethCall: MockedFunction<EthCallFn> = vi.fn(async (_addr, selector) => {
    // Selector constants from erc20.ts
    if (selector === '0x95d89b41') {
      // symbol()
      if (overrides.symbol instanceof Error) throw overrides.symbol;
      return abiEncodeString(overrides.symbol ?? 'TEST');
    }
    if (selector === '0x313ce567') {
      // decimals()
      if (overrides.decimals instanceof Error) throw overrides.decimals;
      return abiEncodeUint8(overrides.decimals ?? 18);
    }
    if (selector === '0x06fdde03') {
      // name()
      if (overrides.name instanceof Error) throw overrides.name;
      if (overrides.name === null || overrides.name === undefined) return '0x';
      return abiEncodeString(overrides.name);
    }
    if (selector === '0x18160ddd') {
      // totalSupply()
      if (overrides.totalSupply instanceof Error) throw overrides.totalSupply;
      if (overrides.totalSupply === null || overrides.totalSupply === undefined) return '0x';
      return abiEncodeUint256(overrides.totalSupply);
    }
    throw new Error(`unexpected selector ${selector}`);
  });
  return { ethCall } as unknown as Pick<RpcClient, 'ethCall'>;
}

const ADDRESS = '0xdeadbeef';

// ---------------------------------------------------------------------------
// Bug 1: name() and totalSupply() failures must not drop a valid ERC-20
// ---------------------------------------------------------------------------

describe('detectErc20 — name() and totalSupply() failure handling (Bug 1)', () => {
  it('returns metadata when name() call fails transiently', async () => {
    const rpc = buildRpc({
      symbol: 'PEPE',
      decimals: 18,
      name: new Error('transient RPC error'),
      totalSupply: 1_000_000n * 10n ** 18n,
    });
    const result = await detectErc20(rpc as unknown as RpcClient, ADDRESS);

    expect(result.metadata).not.toBeNull();
    expect(result.metadata?.symbol).toBe('PEPE');
    // name falls back to symbol when name() call fails
    expect(result.metadata?.name).toBe('PEPE');
    // confidence penalised for missing name (-30) and missing hasNameValue (-10) = 60
    expect(result.metadataConfidence).toBeLessThan(100);
    expect(result.reason).toBeUndefined();
  });

  it('returns metadata when totalSupply() call fails transiently', async () => {
    const rpc = buildRpc({
      symbol: 'DOGE',
      decimals: 8,
      name: 'Dogecoin',
      totalSupply: new Error('rate limited'),
    });
    const result = await detectErc20(rpc as unknown as RpcClient, ADDRESS);

    expect(result.metadata).not.toBeNull();
    expect(result.metadata?.symbol).toBe('DOGE');
    expect(result.metadata?.name).toBe('Dogecoin');
    // totalSupply treated as 0 → stored as '0'
    expect(result.metadata?.totalSupply).toBe('0');
    // confidence penalised for missing supply (-10)
    expect(result.metadataConfidence).toBeLessThan(100);
  });

  it('returns metadata when BOTH name() and totalSupply() fail', async () => {
    const rpc = buildRpc({
      symbol: 'SHIB',
      decimals: 18,
      name: new Error('timeout'),
      totalSupply: new Error('timeout'),
    });
    const result = await detectErc20(rpc as unknown as RpcClient, ADDRESS);

    expect(result.metadata).not.toBeNull();
    expect(result.metadata?.symbol).toBe('SHIB');
    // confidence penalised for both: -30 (name) -10 (hasNameValue) -10 (supply) = 50
    expect(result.metadataConfidence).toBe(50);
  });

  it('still rejects when symbol() fails after retries', async () => {
    const rpc = buildRpc({
      symbol: new Error('persistent failure'),
      decimals: 18,
      name: 'Token',
      totalSupply: 1000n,
    });
    const result = await detectErc20(rpc as unknown as RpcClient, ADDRESS);

    expect(result.metadata).toBeNull();
    expect(result.reason).toBe('symbol() call failed');
  });

  it('still rejects when decimals() fails after retries', async () => {
    const rpc = buildRpc({
      symbol: 'TOK',
      decimals: new Error('persistent failure'),
      name: 'Token',
      totalSupply: 1000n,
    });
    const result = await detectErc20(rpc as unknown as RpcClient, ADDRESS);

    expect(result.metadata).toBeNull();
    expect(result.reason).toBe('decimals() call failed');
  });

  it('confidence is 100 when all four calls succeed with good data', async () => {
    const rpc = buildRpc({
      symbol: 'GOOD',
      decimals: 18,
      name: 'GoodToken',
      totalSupply: 1_000_000n,
    });
    const result = await detectErc20(rpc as unknown as RpcClient, ADDRESS);

    expect(result.metadata).not.toBeNull();
    expect(result.metadataConfidence).toBe(100);
  });
});

// ---------------------------------------------------------------------------
// Happy-path: existing behaviour preserved
// ---------------------------------------------------------------------------

describe('detectErc20 — happy path', () => {
  it('decodes a standard ABI-encoded symbol and name', async () => {
    const rpc = buildRpc({
      symbol: 'PEPE',
      decimals: 18,
      name: 'Pepe Token',
      totalSupply: 420_690_000_000n,
    });
    const result = await detectErc20(rpc as unknown as RpcClient, ADDRESS);

    expect(result.metadata).toMatchObject({
      symbol: 'PEPE',
      name: 'Pepe Token',
      decimals: 18,
    });
    expect(BigInt(result.metadata!.totalSupply)).toBe(420_690_000_000n);
  });

  it('falls back to symbol when name decodes to empty', async () => {
    const rpc = buildRpc({
      symbol: 'SYM',
      decimals: 6,
      name: null, // returns '0x'
      totalSupply: 1000n,
    });
    const result = await detectErc20(rpc as unknown as RpcClient, ADDRESS);

    expect(result.metadata?.name).toBe('SYM');
    expect(result.metadata?.symbol).toBe('SYM');
  });

  it('rejects a contract with no symbol ABI data', async () => {
    // ethCall returns '0x' for symbol — decodes to null
    const rpc: Pick<RpcClient, 'ethCall'> = {
      ethCall: vi.fn(async (_addr, selector) => {
        if (selector === '0x95d89b41') return '0x';
        if (selector === '0x313ce567') return abiEncodeUint8(18);
        return '0x';
      }) as unknown as EthCallFn,
    };
    const result = await detectErc20(rpc as unknown as RpcClient, ADDRESS);

    expect(result.metadata).toBeNull();
    expect(result.reason).toBe('invalid ABI in symbol');
  });
});
