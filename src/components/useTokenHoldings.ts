import { useCallback, useEffect, useRef, useState } from 'react';
import type { AccountId } from '../boing/types';
import { accountIdToHex } from '../boing/types';
import { loadTokenHoldings, type TokenHolding, type TokenHoldingsLoadMeta } from '../boing/tokenHoldings';
import { listTokenWatchlist } from '../storage/tokenWatchlist';
import { mergeWithDefaultTokens } from '../boing/defaultTokens';
import type { NetworkAdapter } from '../networks/types';

/** Fungible holdings (watchlist + DEX directory pages + recent/env/deploy candidates) for the active account. */
export function useTokenHoldings(accountId: AccountId | null, network: NetworkAdapter) {
  const [holdings, setHoldings] = useState<TokenHolding[]>([]);
  const [meta, setMeta] = useState<TokenHoldingsLoadMeta | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const generation = useRef(0);
  const refresh = useCallback(
    async (opts?: { bypassCache?: boolean; resume?: boolean }) => {
      if (!accountId) return;
      const current = ++generation.current;
      setLoading(true);
      setError('');
      try {
        const ownerHex = accountIdToHex(accountId);
        const watch = mergeWithDefaultTokens(await listTokenWatchlist(ownerHex, network.config.id), network.config.chainId);
        const result = await loadTokenHoldings({
          rpcUrl: network.config.rpcUrl,
          ownerHex,
          watchlist: watch,
          networkId: network.config.id,
          bypassCache: opts?.bypassCache,
          includeDeployScan: !opts?.resume,
          onWatched: rows => {
            if (current === generation.current) setHoldings(prev => [
              ...rows, ...prev.filter(row => !row.watched && !rows.some(w => w.tokenHex === row.tokenHex)),
            ]);
          },
        });
        if (current !== generation.current) return;
        setHoldings(result.holdings);
        setMeta(result.meta);
      } catch (e) {
        if (current === generation.current) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (current === generation.current) setLoading(false);
      }
    },
    [accountId, network.config.id, network.config.rpcUrl, network.config.chainId]
  );
  useEffect(() => {
    setHoldings([]);
    setMeta(null);
    void refresh();
    const resume = () => {
      if (document.visibilityState === 'visible') void refresh({ bypassCache: true, resume: true });
    };
    document.addEventListener('visibilitychange', resume);
    return () => {
      generation.current++;
      document.removeEventListener('visibilitychange', resume);
    };
  }, [refresh]);
  const refreshSettled = useCallback(() => refresh({ bypassCache: true, resume: true }), [refresh]);
  return {
    refreshSettled,
    holdings,
    meta,
    loading,
    error,
    refresh: () => refresh({ bypassCache: true }),
  };
}
