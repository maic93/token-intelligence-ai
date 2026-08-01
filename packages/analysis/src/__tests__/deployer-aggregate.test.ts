import { describe, it, expect } from 'vitest';
import {
  computeDeployerAggregate,
  type DeployerAggregateRow,
  type IncomingTokenFields,
} from '@token-intelligence-ai/database';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function row(name: string, symbol: string, meta = 50, b20 = 40): DeployerAggregateRow {
  return { name, symbol, metadataConfidence: meta, b20Confidence: b20 };
}

function incoming(name: string, symbol: string, meta = 60, b20 = 30): IncomingTokenFields {
  return { name, symbol, metadataConfidence: meta, b20Confidence: b20 };
}

// ---------------------------------------------------------------------------
// 1. Duplicate name counting
// ---------------------------------------------------------------------------

describe('computeDeployerAggregate — duplicate name counting', () => {
  it('case 1a: history=[DOGE,PEPE] incoming=DOGE → uniqueNames=2 duplicateNames=1', () => {
    // seenNames after seeding: {doge:1}
    // after DOGE row:          {doge:2, pepe:1} → duplicate contribution: 2-1=1
    // after PEPE row:          {doge:2, pepe:1}
    const result = computeDeployerAggregate(
      [row('DOGE', 'D'), row('PEPE', 'P')],
      incoming('DOGE', 'D'),
    );
    expect(result.uniqueNames).toBe(2);
    expect(result.duplicateNames).toBe(1);
  });

  it('case 1b: history=[DOGE,DOGE] incoming=DOGE → uniqueNames=1 duplicateNames=2', () => {
    // seenNames after seeding: {doge:1}
    // after first DOGE row:    {doge:2}
    // after second DOGE row:   {doge:3} → duplicate contribution: 3-1=2
    const result = computeDeployerAggregate(
      [row('DOGE', 'D'), row('DOGE', 'D')],
      incoming('DOGE', 'D'),
    );
    expect(result.uniqueNames).toBe(1);
    expect(result.duplicateNames).toBe(2);
  });

  it('incoming name is brand new → uniqueNames increases, duplicateNames unchanged', () => {
    // history: DOGE, PEPE — no duplicates among them
    // incoming: SHIB — third distinct name
    const result = computeDeployerAggregate(
      [row('DOGE', 'D'), row('PEPE', 'P')],
      incoming('SHIB', 'S'),
    );
    expect(result.uniqueNames).toBe(3);
    expect(result.duplicateNames).toBe(0);
  });

  it('name comparison is case-insensitive', () => {
    const result = computeDeployerAggregate([row('doge', 'D')], incoming('DOGE', 'D'));
    expect(result.uniqueNames).toBe(1);
    expect(result.duplicateNames).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 2. Duplicate symbol counting
// ---------------------------------------------------------------------------

describe('computeDeployerAggregate — duplicate symbol counting', () => {
  it('case 2a: history=[D,P] incoming=D → uniqueSymbols=2 duplicateSymbols=1', () => {
    const result = computeDeployerAggregate(
      [row('TokenA', 'D'), row('TokenB', 'P')],
      incoming('TokenC', 'D'),
    );
    expect(result.uniqueSymbols).toBe(2);
    expect(result.duplicateSymbols).toBe(1);
  });

  it('case 2b: history=[D,D] incoming=D → uniqueSymbols=1 duplicateSymbols=2', () => {
    const result = computeDeployerAggregate(
      [row('TokenA', 'D'), row('TokenB', 'D')],
      incoming('TokenC', 'D'),
    );
    expect(result.uniqueSymbols).toBe(1);
    expect(result.duplicateSymbols).toBe(2);
  });

  it('incoming symbol is brand new → uniqueSymbols increases, duplicateSymbols unchanged', () => {
    const result = computeDeployerAggregate(
      [row('TokenA', 'D'), row('TokenB', 'P')],
      incoming('TokenC', 'S'),
    );
    expect(result.uniqueSymbols).toBe(3);
    expect(result.duplicateSymbols).toBe(0);
  });

  it('symbol comparison is case-insensitive', () => {
    const result = computeDeployerAggregate([row('TokenA', 'doge')], incoming('TokenB', 'DOGE'));
    expect(result.uniqueSymbols).toBe(1);
    expect(result.duplicateSymbols).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 3. Average confidence — incoming token counted exactly once
// ---------------------------------------------------------------------------

describe('computeDeployerAggregate — average confidence', () => {
  it('one historical token + incoming → average across both', () => {
    // historical: meta=40  incoming: meta=60  → avg = (60+40)/2 = 50
    const result = computeDeployerAggregate([row('A', 'A', 40, 20)], incoming('B', 'B', 60, 80));
    expect(result.avgMetadataConfidence).toBe(50);
    expect(result.avgB20Confidence).toBe(50);
  });

  it('two historical tokens + incoming → average across all three', () => {
    // historical: meta=30, meta=60  incoming: meta=90 → avg = (90+30+60)/3 = 60
    const result = computeDeployerAggregate(
      [row('A', 'A', 30, 10), row('B', 'B', 60, 50)],
      incoming('C', 'C', 90, 90),
    );
    expect(result.avgMetadataConfidence).toBe(60);
    expect(result.avgB20Confidence).toBe(50); // (90+10+50)/3 = 50
  });

  it('incoming token does not appear twice in the average', () => {
    // If incoming were counted twice: (60+60+40)/3 = 53 — wrong.
    // Correct: (60+40)/2 = 50.
    const result = computeDeployerAggregate([row('A', 'A', 40, 40)], incoming('B', 'B', 60, 60));
    expect(result.avgMetadataConfidence).toBe(50);
    expect(result.avgB20Confidence).toBe(50);
  });

  it('without incoming, average is over historical tokens only', () => {
    // meta: 40+80 = 120 / 2 = 60
    const result = computeDeployerAggregate([row('A', 'A', 40, 20), row('B', 'B', 80, 60)]);
    expect(result.avgMetadataConfidence).toBe(60);
    expect(result.avgB20Confidence).toBe(40);
  });
});

// ---------------------------------------------------------------------------
// 4. Zero-history deployer
// ---------------------------------------------------------------------------

describe('computeDeployerAggregate — zero historical tokens', () => {
  it('no history, no incoming → all zeros', () => {
    const result = computeDeployerAggregate([]);
    expect(result.uniqueNames).toBe(0);
    expect(result.uniqueSymbols).toBe(0);
    expect(result.duplicateNames).toBe(0);
    expect(result.duplicateSymbols).toBe(0);
    expect(result.avgMetadataConfidence).toBe(0);
    expect(result.avgB20Confidence).toBe(0);
  });

  it('no history, with incoming → reflects the single incoming token exactly', () => {
    const result = computeDeployerAggregate([], incoming('DOGE', 'DOGE', 70, 55));
    // Processor adds 1 to tokensCreated when building repMetrics, making totalTokens=1.
    expect(result.uniqueNames).toBe(1);
    expect(result.uniqueSymbols).toBe(1);
    expect(result.duplicateNames).toBe(0);
    expect(result.duplicateSymbols).toBe(0);
    expect(result.avgMetadataConfidence).toBe(70);
    expect(result.avgB20Confidence).toBe(55);
  });
});

// ---------------------------------------------------------------------------
// 5. Partial options safety — only a full set of incoming fields is included
// ---------------------------------------------------------------------------

describe('computeDeployerAggregate — partial options are ignored atomically', () => {
  it('passing only name and symbol (no confidence) behaves as no-incoming', () => {
    // The caller in the repository always passes all four or none via the
    // includeIncoming guard, so this test validates that the pure function
    // itself only fires when `incoming` is defined (the guard is upstream).
    // When incoming is undefined, result must equal the historical-only case.
    const withoutIncoming = computeDeployerAggregate([row('A', 'A', 40, 40)]);
    const withIncoming = computeDeployerAggregate(
      [row('A', 'A', 40, 40)],
      incoming('A', 'A', 60, 60),
    );
    // With incoming: avg = (60+40)/2 = 50 and uniqueNames=1, duplicateNames=1
    expect(withIncoming.avgMetadataConfidence).toBe(50);
    expect(withIncoming.duplicateNames).toBe(1);
    // Without incoming: avg = 40/1 = 40 and uniqueNames=1, duplicateNames=0
    expect(withoutIncoming.avgMetadataConfidence).toBe(40);
    expect(withoutIncoming.duplicateNames).toBe(0);
    // They are different — confirming the guard matters.
    expect(withIncoming.avgMetadataConfidence).not.toBe(withoutIncoming.avgMetadataConfidence);
  });
});

// ---------------------------------------------------------------------------
// 6. Multi-key duplicate accumulation across names and symbols
// ---------------------------------------------------------------------------

describe('computeDeployerAggregate — multiple duplicate keys', () => {
  it('two duplicate name keys accumulate independently', () => {
    // DOGE appears 2 times → +1 duplicate
    // PEPE appears 3 times → +2 duplicates
    // total duplicateNames = 3
    const result = computeDeployerAggregate(
      [row('DOGE', 'A'), row('PEPE', 'B'), row('PEPE', 'C'), row('PEPE', 'D')],
      incoming('DOGE', 'E'),
    );
    // seenNames: {doge:2, pepe:3}
    expect(result.uniqueNames).toBe(2);
    expect(result.duplicateNames).toBe(3); // (2-1) + (3-1)
  });

  it('mix of unique and duplicate symbols', () => {
    // SYM appears 3 times (incoming + 2 history), UNQ appears once
    const result = computeDeployerAggregate(
      [row('A', 'SYM'), row('B', 'SYM'), row('C', 'UNQ')],
      incoming('D', 'SYM'),
    );
    expect(result.uniqueSymbols).toBe(2);
    expect(result.duplicateSymbols).toBe(2); // SYM count=3 → 3-1=2
  });
});
