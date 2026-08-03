import { createContext, useContext, useState, useEffect, type ReactNode } from 'react';

export interface ChainInfo {
  name: string;
  displayName: string;
  color?: string;
  logo?: string;
  enabled: boolean;
}

interface ChainContextValue {
  /** Currently selected chain name, or '' for all chains. */
  selectedChain: string;
  setSelectedChain: (chain: string) => void;
  /** Available enabled chains fetched from /api/chains. */
  availableChains: ChainInfo[];
}

const ChainContext = createContext<ChainContextValue>({
  selectedChain: '',
  setSelectedChain: () => {},
  availableChains: [],
});

export function ChainProvider({ children }: { children: ReactNode }) {
  const [selectedChain, setSelectedChain] = useState('');
  const [availableChains, setAvailableChains] = useState<ChainInfo[]>([]);

  // Fetch the enabled chain list once on mount.
  // Adding future chains requires only backend configuration — no dashboard changes.
  useEffect(() => {
    fetch('/api/chains')
      .then((r) => r.json())
      .then((res) => {
        const chains: ChainInfo[] = (res.data?.chains ?? []).filter((c: ChainInfo) => c.enabled);
        setAvailableChains(chains);
      })
      .catch(() => {});
  }, []);

  return (
    <ChainContext.Provider value={{ selectedChain, setSelectedChain, availableChains }}>
      {children}
    </ChainContext.Provider>
  );
}

/** Read the global chain selection and available chain list. */
export function useChain(): ChainContextValue {
  return useContext(ChainContext);
}
