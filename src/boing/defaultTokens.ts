/**
 * Fungible tokens shown by default (always listed, like watched tokens) per EIP-155-style chain id.
 * Ids come from boing-sdk's canonical public-testnet constants (reference token v5, whole units).
 */
import { BOING_TESTNET_CHAIN_ID_DECIMAL, chainIdHexToDecimal } from '../networks/chainIds';
import { normalizeHex64 } from './referenceNft';
import type { TokenWatchEntry } from '../storage/tokenWatchlist';

// Mirror boing.network/boing-sdk/src/canonicalTestnetDex.ts until the published
// SDK used by Express ships the current testnet contracts.
const CANONICAL_BOING_TESTNET_USDC_TOKEN_HEX = '0x9e706286bd09cfbdcc665ff13977ef53e2c2a99ab3f7eb9c05983b22b3c32014';
const CANONICAL_BOING_TESTNET_BOING_TOKEN_HEX = '0xcd38b806cb44ce38b2f19f61fbf25aec32e1988d196fee4887c759f5f8cbc2f3';

/** Label for the canonical testnet reference token that mirrors BOING (contract token, not the native coin). */
export const TEST_BOING_TOKEN_SYMBOL = 'tBOING';
export const TEST_BOING_TOKEN_NAME = 'Boing Token (test)';

/** Contract tokens may never show as the native symbol: `BOING` (any case) becomes `tBOING`. */
export function contractTokenSymbol(symbol: string): string {
  return /^boing$/i.test(symbol.trim()) ? TEST_BOING_TOKEN_SYMBOL : symbol;
}

/** Display name for well-known contract tokens (undefined when unknown). */
export function contractTokenName(tokenHex: string): string | undefined {
  try {
    return normalizeHex64(tokenHex) === normalizeHex64(CANONICAL_BOING_TESTNET_BOING_TOKEN_HEX) ? TEST_BOING_TOKEN_NAME : undefined;
  } catch {
    return undefined;
  }
}

const BY_CHAIN: Record<number, Array<Omit<TokenWatchEntry, 'addedAt'>>> = {
  [BOING_TESTNET_CHAIN_ID_DECIMAL]: [
    { tokenHex: normalizeHex64(CANONICAL_BOING_TESTNET_USDC_TOKEN_HEX), symbol: 'USDC', decimals: 0 },
    // A reference *contract* token, not native BOING: never label it plain "BOING".
    { tokenHex: normalizeHex64(CANONICAL_BOING_TESTNET_BOING_TOKEN_HEX), symbol: TEST_BOING_TOKEN_SYMBOL, decimals: 0 },
  ],
};

/** Default tokens for a network `chainId` (hex like `0x1b01`, or decimal); empty when none / unknown. */
export function defaultTokensForChainId(chainId: string | number | undefined | null): TokenWatchEntry[] {
  if (chainId == null || chainId === '') return [];
  const dec = typeof chainId === 'number' ? chainId : Number(/^0x/i.test(chainId) ? chainIdHexToDecimal(chainId) : chainId);
  return (BY_CHAIN[dec] ?? []).map((t) => ({ ...t, addedAt: 0 }));
}

/** User watchlist first (its symbol/decimals win), then defaults not already watched. */
export function mergeWithDefaultTokens(watchlist: TokenWatchEntry[], chainId: string | number | undefined | null): TokenWatchEntry[] {
  const seen = new Set(watchlist.map((w) => w.tokenHex));
  return [...watchlist, ...defaultTokensForChainId(chainId).filter((d) => !seen.has(d.tokenHex))];
}