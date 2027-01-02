import { test, expect } from '@playwright/test';
import { openPopupWithNewWallet } from './helpers/popup';

test('extension shows an older token without a DEX pool or watchlist entry', async () => {
  const id = '12'.repeat(32);
  const { popup, close } = await openPopupWithNewWallet({
    directoryTokens: [{ id, symbol: 'HOLD', decimals: 2, standard: 'reference-fungible-v2' }],
    rpc: method => method === 'boing_getContractCode' ? { code: '0x01' } : undefined,
    storage: contract => contract === id ? '7b'.padStart(64, '0') : null,
  });
  try {
    const row = popup.getByTestId('token-row').filter({ hasText: 'HOLD' });
    await expect(row).toContainText('1.23', { timeout: 15000 });
    await expect(row.locator('a')).toHaveAttribute('href', new RegExp('/asset/' + id));
  } finally { await close(); }
});
