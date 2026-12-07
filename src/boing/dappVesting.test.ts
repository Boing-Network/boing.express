import { describe, expect, it } from 'vitest';
import { encodePayload } from './bincode';
import { vestingEscrowAccount } from './accessList';
import { buildTransactionApprovalDetail, transactionFromDappJson, transactionSummary } from './dappTxRequest';
import { accountIdFromHex, accountIdToHex } from './types';

const sender = accountIdFromHex(`0x${'11'.repeat(32)}`);
const beneficiary = `0x${'04'.repeat(32)}`;
const toHex = (u: Uint8Array) => Array.from(u).map((b) => b.toString(16).padStart(2, '0')).join('');
const ESCROW = 'a5a7b4e84a27097afd2d6fcb3d8832618529bb6011f5bbafce78f106dee7610e';

describe('native vesting dApp txs', () => {
  it('derives the vesting escrow account (blake3 of BOING_VESTING_ESCROW_V1)', () => {
    expect(accountIdToHex(vestingEscrowAccount()).toLowerCase()).toBe(ESCROW);
  });

  it('parses vesting_claim with sender + escrow access list', () => {
    const tx = transactionFromDappJson({ type: 'vesting_claim', schedule_id: '7' }, sender, 2n);
    expect(tx.payload).toEqual({ kind: 'vesting_claim', schedule_id: 7n });
    expect(toHex(encodePayload(tx.payload))).toBe('2d0000000700000000000000');
    const read = tx.access_list.read.map((a) => accountIdToHex(a).toLowerCase());
    expect(read).toEqual([accountIdToHex(sender).toLowerCase(), ESCROW]);
    expect(tx.access_list.write.length).toBe(2);
    expect(transactionSummary(tx)).toMatch(/Claim unlocked BOING from vesting schedule #7/);
  });

  it('accepts camelCase vestingClaim and refuses id 0', () => {
    expect(transactionFromDappJson({ type: 'vestingClaim', scheduleId: 3 }, sender, 0n).payload).toEqual({
      kind: 'vesting_claim',
      schedule_id: 3n,
    });
    expect(() => transactionFromDappJson({ type: 'vesting_claim', schedule_id: '0' }, sender, 0n)).toThrow(/>= 1/);
  });

  it('parses vesting_create matching the SDK golden vector', () => {
    const tx = transactionFromDappJson(
      {
        type: 'vesting_create',
        beneficiary,
        amount: (360_000n * 10n ** 18n).toString(),
        first_unlock_time: '1800000000',
        period_secs: '2629746',
        period_count: 36,
      },
      sender,
      0n,
    );
    expect(toHex(encodePayload(tx.payload))).toBe(
      '2c000000040404040404040404040404040404040404040404040404040404040404040400000011415e9ca33b4c00000000000000d2496b00000000722028000000000024000000',
    );
    const detail = buildTransactionApprovalDetail(tx);
    const rows = Object.fromEntries(detail.rows.map((r) => [r.label, r.value]));
    expect(rows.Operation).toBe('Lock BOING in vesting');
    expect(rows.Release).toBe('36 monthly steps');
    expect(rows['First unlock']).toBe('2027-01-15 08:00 UTC');
    expect(rows.Warning).toMatch(/Nobody can cancel/);
  });

  it('rejects bad vesting_create terms', () => {
    const base = { type: 'vesting_create', beneficiary, amount: '100', first_unlock_time: '1', period_secs: '60', period_count: 2 };
    expect(() => transactionFromDappJson({ ...base, period_count: 0 }, sender, 0n)).toThrow(/period_count/);
    expect(() => transactionFromDappJson({ ...base, period_count: 1201 }, sender, 0n)).toThrow(/period_count/);
    expect(() => transactionFromDappJson({ ...base, period_secs: '0' }, sender, 0n)).toThrow(/period_secs/);
    expect(() => transactionFromDappJson({ ...base, amount: '0' }, sender, 0n)).toThrow(/amount/);
    expect(() => transactionFromDappJson({ ...base, beneficiary: `0x${'00'.repeat(32)}` }, sender, 0n)).toThrow(/zero/);
  });
});
