import { describe, expect, it } from 'vitest';
import { defaultTokensForChainId, mergeWithDefaultTokens } from './defaultTokens';

const USDC = '9e706286bd09cfbdcc665ff13977ef53e2c2a99ab3f7eb9c05983b22b3c32014';
const BOING = 'cd38b806cb44ce38b2f19f61fbf25aec32e1988d196fee4887c759f5f8cbc2f3';

describe('defaultTokens', () => {
  it('lists testnet USDC and tBOING for chain 6913 (hex or decimal)', () => {
    for (const id of ['0x1b01', 6913, '6913']) {
      expect(defaultTokensForChainId(id).map((t) => [t.tokenHex, t.symbol, t.decimals])).toEqual([
        [USDC, 'USDC', 0],
        [BOING, 'tBOING', 0],
      ]);
    }
  });
  it('has no defaults for other chains', () => {
    expect(defaultTokensForChainId('0x1b02')).toEqual([]);
    expect(defaultTokensForChainId(undefined)).toEqual([]);
  });
  it('keeps the user watch entry over the default', () => {
    const merged = mergeWithDefaultTokens([{ tokenHex: USDC, symbol: 'MYUSDC', decimals: 0, addedAt: 1 }], '0x1b01');
    expect(merged.map((m) => m.symbol)).toEqual(['MYUSDC', 'tBOING']);
  });
});