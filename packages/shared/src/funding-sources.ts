export interface FundingSourceEntry {
  name: string;
  label: string;
  addresses: string[];
  type: 'exchange' | 'bridge' | 'contract';
}

// Only verified on-chain hot wallet addresses are listed here.
// Sequential-looking addresses that don't match known wallets have been removed.
// Sources: Etherscan labels, Dune Analytics, public chain explorer tags.
// OKX, Bybit, and Kraken entries were removed because no verifiable hot wallet
// addresses for Base/Robinhood Chain could be confirmed. Add them back with
// specific addresses once verified against on-chain data.
export const KNOWN_FUNDING_SOURCES: FundingSourceEntry[] = [
  {
    name: 'coinbase',
    label: 'Coinbase',
    type: 'exchange',
    addresses: [
      '0x71660c4005ba85c37ccec55d0c4493e66fe775d3',
      '0x503828976d22510aad0201ac7ec88293211d23da',
      '0xddfabcdc4d8ffc6d5beaf154f18b778f892a0740',
      '0x3cd751e6b0078be393132286c442345e5dc49699',
      '0xb5d85cbf7cb3ee0d56b3bb207d5fc4b82f43f511',
      '0xeb2629a2734e272bcc07bda959863f316f4bd4cf',
      '0xd688aea8f7d450909ade10c47faa95707b0682b9',
      '0x02466e547bfdab679fc499e596ab3a9831d95f20',
    ],
  },
  {
    name: 'binance',
    label: 'Binance',
    type: 'exchange',
    addresses: [
      '0x28c6c06298d514db089934071355e5743bf21d60',
      '0x21a31ee1afc51d94c2efccaa2092ad1028285549',
      '0xdfd5293d8e347dfe59e90efd55b2956a1343963d',
      '0x56eddb7aa87536c09ccc2793473599fd21a8b17f',
      '0x9696f59e4d72e237be84ffd425dcad154bf96976',
      '0x4d9ff50ef4da947364bb9650892b2554e7be5e2b',
      '0x4976a4a02f38326660d17bf34b431dc6e2eb2327',
    ],
  },
];

export function classifyFundingSource(from: string): { source: string; type: string } {
  const addr = from.toLowerCase();
  for (const entry of KNOWN_FUNDING_SOURCES) {
    if (entry.addresses.some((a) => a.toLowerCase() === addr)) {
      return { source: entry.label, type: entry.type };
    }
  }
  return { source: 'EOA', type: 'eoa' };
}

export function isExchangeAddress(addr: string): boolean {
  return classifyFundingSource(addr).type === 'exchange';
}

export function isBridgeAddress(addr: string): boolean {
  return classifyFundingSource(addr).type === 'bridge';
}
