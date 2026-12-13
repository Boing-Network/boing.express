import { expect, test, type Page } from '@playwright/test';
import { installBoingNetworkMocks } from '../e2e/helpers/boingRouteMocks';

const WALLET = 'http://127.0.0.1:4174';
const TEST_KEY = '11'.repeat(32); // throwaway, never funded
const PASSWORD = 'e2e-password-123';
const A = '22'.repeat(32);
const B = '33'.repeat(32);
const ZERO = '00'.repeat(32);

/** Payload discriminant of a signed tx hex (after nonce u64 + sender 32 bytes). */
function variantOf(hex: string): number {
  const h = hex.replace(/^0x/i, '').slice(80, 88);
  return parseInt(h.slice(6, 8) + h.slice(4, 6) + h.slice(2, 4) + h.slice(0, 2), 16);
}

const strip = (h: unknown) => String(h ?? '').replace(/^0x/i, '').toLowerCase();

async function importWallet(page: Page) {
  await page.goto(`${WALLET}/wallet`);
  await page.getByTestId('wallet-landing-import').click();
  await page.getByTestId('wallet-import-method-key').check();
  await page.getByPlaceholder('0x... or 64 hex chars').fill(TEST_KEY);
  await page.getByPlaceholder('Password (min 8 characters)').fill(PASSWORD);
  await page.getByPlaceholder('Confirm password').fill(PASSWORD);
  await page.getByTestId('wallet-import-submit').click();
  await expect(page.getByTestId('wallet-header-settings')).toBeVisible({ timeout: 30_000 });
}

test.describe('multisig (mocked RPC)', () => {
  test.use({ viewport: { width: 380, height: 900 } });

  test('finds a multisig from history, approves (executes), proposes, and creates', async ({ context, page }) => {
    const submitted: string[] = [];
    let me = '';
    await installBoingNetworkMocks(context, {
      submitted,
      accountTransactions: (params) => {
        me = strip(params[0]);
        return {
          transactions: [
            {
              tx_id: `0x${'aa'.repeat(32)}`,
              block_height: 10,
              tx_index: 0,
              timestamp: 1_700_000_000,
              sender: `0x${A}`,
              nonce: 3,
              direction: 'in',
              payload: { kind: 'multisig_create', owners: [`0x${A}`, `0x${me}`], threshold: 2 },
              success: true,
              error: null,
            },
          ],
          next_cursor: null,
        };
      },
      rpc: (method, params) => {
        if (method !== 'boing_getMultisig') return undefined;
        const id = strip(params[0]);
        const base = { as_of_height: 100, as_of_timestamp: 1_700_000_500, active_from_height: 0 };
        if (id === ZERO) return { ...base, multisig: null };
        return {
          ...base,
          multisig: {
            account: `0x${id}`,
            threshold: 2,
            owners: [`0x${A}`, `0x${me}`],
            epoch: 1,
            balance: '100',
            balance_boing: '100',
            proposal_count: 2,
            scanned_from_id: 1,
            proposals: [
              {
                id: 2,
                status: 'open',
                action: { type: 'transfer', to: `0x${B}`, amount: '5', amount_boing: '5' },
                approvals: 1,
                approved_by: [`0x${A}`],
                expires_at: 4_000_000_000,
                epoch: 1,
              },
              {
                id: 1,
                status: 'executed',
                action: { type: 'transfer', to: `0x${B}`, amount: '1', amount_boing: '1' },
                approvals: 2,
                approved_by: [`0x${A}`, `0x${me}`],
                expires_at: 1_700_100_000,
                epoch: 1,
              },
            ],
          },
        };
      },
    });
    // Confirm steps: record each dialog, and accept unless a step says otherwise.
    const dialogs: string[] = [];
    let acceptDialogs = true;
    page.on('dialog', (d) => {
      dialogs.push(d.message());
      void (acceptDialogs ? d.accept() : d.dismiss());
    });
    await importWallet(page);
    await page.getByTestId('wallet-tab-transfer').click();
    await page.getByTestId('transfer-mode-multisig').click();

    const row = page.getByTestId('multisig-row');
    await expect(row).toHaveCount(1, { timeout: 30_000 });
    await expect(row).toContainText('2 of 2');
    await expect(row).toContainText('100 BOING');
    await expect(page.getByTestId('multisig-proposal')).toHaveCount(2);
    const approve = page.getByTestId('multisig-approve');
    await expect(approve).toHaveCount(1);
    await expect(approve).toHaveText('Approve and execute');
    const shot = process.env.MULTISIG_SCREENSHOT;
    if (shot) await page.screenshot({ path: shot, fullPage: true });

    await expect(page.getByTestId('multisig-created-by-other')).toHaveCount(1);

    // Cancelling the confirm step sends nothing.
    acceptDialogs = false;
    await approve.click();
    await expect.poll(() => dialogs.length).toBe(1);
    expect(dialogs[0]).toContain('the action runs in this transaction');
    expect(submitted).toEqual([]);
    acceptDialogs = true;

    await approve.click();
    await expect(page.getByTestId('multisig-ok')).toContainText('Approve and execute proposal #2', { timeout: 30_000 });
    expect(submitted.map(variantOf)).toEqual([48]);

    await page.getByTestId('multisig-propose-open').click();
    await page.getByTestId('multisig-propose-to').fill(`0x${B}`);
    await page.getByTestId('multisig-propose-amount').fill('7');
    await page.getByTestId('multisig-propose-submit').click();
    await expect(page.getByTestId('multisig-ok')).toContainText('Propose sending 7 BOING', { timeout: 30_000 });
    expect(submitted.map(variantOf)).toEqual([48, 47]);
    expect(dialogs[2]).toContain(`To 0x${B}`);

    await page.getByTestId('multisig-new').click();
    await page.getByTestId('multisig-owners').fill(`0x${me}\n0x${B}`);
    await page.getByTestId('multisig-threshold').selectOption('2');
    await page.getByTestId('multisig-create').click();
    await expect(page.getByTestId('multisig-ok')).toContainText('Create 2-of-2 multisig', { timeout: 30_000 });
    expect(submitted.map(variantOf)).toEqual([48, 47, 46]);
    expect(dialogs[3]).toContain('Create a 2-of-2 multisig?');
    expect(dialogs[3]).toContain(`0x${B}`);
  });

  test('says when multisig is off on the network', async ({ context, page }) => {
    await installBoingNetworkMocks(context, {
      rpc: (method) =>
        method === 'boing_getMultisig' ? { multisig: null, as_of_height: 100, active_from_height: null } : undefined,
    });
    await importWallet(page);
    await page.getByTestId('wallet-tab-transfer').click();
    await page.getByTestId('transfer-mode-multisig').click();
    await expect(page.getByTestId('multisig-disabled')).toContainText('not active');
    await expect(page.getByTestId('multisig-new')).toBeDisabled();
    await expect(page.getByTestId('multisig-empty')).toBeVisible();
  });
});
