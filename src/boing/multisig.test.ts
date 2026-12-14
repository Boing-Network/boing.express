import { describe, expect, it } from 'vitest';
import { encodePayload, multisigActionHash } from './bincode';
import { multisigAccountId } from './accessList';
import { buildTransactionApprovalDetail, transactionFromDappJson, transactionSummary } from './dappTxRequest';
import { chainRowToDisplay, type ChainTxRow } from './chainTxHistory';
import { isLastApproval, multisigActiveAt, proposalExpiry } from './multisig';
import { accountIdFromHex, accountIdToHex } from './types';

const toHex = (u: Uint8Array) => Array.from(u).map((b) => b.toString(16).padStart(2, '0')).join('');
const acct = (n: number) => new Uint8Array(32).fill(n);
const hexOf = (n: number) => `0x${n.toString(16).padStart(2, '0').repeat(32)}`;

// From boing.network crates/boing-primitives/src/multisig.rs `sdk_golden_vectors` (same as boing-sdk tests/bincode.test.ts).
const GOLDEN = {
  multisigCreate:
    '2e00000002000000000000000101010101010101010101010101010101010101010101010101010101010101020202020202020202020202020202020202020202020202020202020202020202',
  multisigProposeTransfer:
    '2f00000003030303030303030303030303030303030303030303030303030303030303030000000004040404040404040404040404040404040404040404040404040404040404040500000000000000000000000000000000d2496b00000000',
  multisigProposeSetOwners:
    '2f000000030303030303030303030303030303030303030303030303030303030303030301000000010000000000000005050505050505050505050505050505050505050505050505050505050505050100d2496b00000000',
  multisigApprove:
    '30000000030303030303030303030303030303030303030303030303030303030303030307000000000000000606060606060606060606060606060606060606060606060606060606060606',
  multisigTransferActionHash: 'bf3c7af09bd98ba88e97a0e81a72f8c5765d82f903713ab4b77b9478a9d4de12',
  multisigAccount: '39907b3a3d18f446d43ce69140ecd1d6cdd7e0125fed524846dbc197233d345d',
};

describe('native multisig encoding (matches Rust golden vectors)', () => {
  it('encodes the three payloads', () => {
    expect(toHex(encodePayload({ kind: 'multisig_create', owners: [acct(1), acct(2)], threshold: 2 }))).toBe(GOLDEN.multisigCreate);
    expect(
      toHex(
        encodePayload({
          kind: 'multisig_propose',
          multisig: acct(3),
          action: { kind: 'transfer', to: acct(4), amount: 5n },
          expires_at: 1_800_000_000n,
        })
      )
    ).toBe(GOLDEN.multisigProposeTransfer);
    expect(
      toHex(
        encodePayload({
          kind: 'multisig_propose',
          multisig: acct(3),
          action: { kind: 'set_owners', owners: [acct(5)], threshold: 1 },
          expires_at: 1_800_000_000n,
        })
      )
    ).toBe(GOLDEN.multisigProposeSetOwners);
    expect(toHex(encodePayload({ kind: 'multisig_approve', multisig: acct(3), proposal_id: 7n, action_hash: acct(6) }))).toBe(
      GOLDEN.multisigApprove
    );
    expect(toHex(multisigActionHash({ kind: 'transfer', to: acct(4), amount: 5n }))).toBe(GOLDEN.multisigTransferActionHash);
    // The node refuses an approval without a hash, so the encoder does too.
    expect(() => encodePayload({ kind: 'multisig_approve', multisig: acct(3), proposal_id: 7n })).toThrow(/action_hash/);
  });

  it('derives the multisig account id', () => {
    expect(accountIdToHex(multisigAccountId(acct(1), 7n))).toBe(GOLDEN.multisigAccount);
  });

  it('enforces the owner rules', () => {
    expect(() => encodePayload({ kind: 'multisig_create', owners: [acct(1), acct(1)], threshold: 1 })).toThrow(/distinct/);
    expect(() => encodePayload({ kind: 'multisig_create', owners: [acct(1)], threshold: 2 })).toThrow(/threshold/);
    expect(() => encodePayload({ kind: 'multisig_create', owners: [], threshold: 1 })).toThrow(/owners/);
    expect(() =>
      encodePayload({ kind: 'multisig_create', owners: Array.from({ length: 17 }, (_, i) => acct(i + 1)), threshold: 1 })
    ).toThrow(/owners/);
    expect(() =>
      encodePayload({ kind: 'multisig_propose', multisig: acct(3), action: { kind: 'transfer', to: acct(4), amount: 0n }, expires_at: 1n })
    ).toThrow(/above|> 0/);
  });
});

describe('multisig dApp requests', () => {
  const sender = acct(1);

  it('multisig_create: access list holds the sender and the new account; summary names the account', () => {
    const tx = transactionFromDappJson({ type: 'multisig_create', owners: [hexOf(1), hexOf(2)], threshold: 2 }, sender, 7n);
    expect(toHex(encodePayload(tx.payload))).toBe(GOLDEN.multisigCreate);
    expect(tx.access_list.read.map(accountIdToHex)).toEqual([accountIdToHex(sender), GOLDEN.multisigAccount]);
    expect(tx.access_list.write.length).toBe(2);
    expect(transactionSummary(tx)).toMatch(/Create a 2-of-2 multisig 0x39907b3a/);
    const detail = buildTransactionApprovalDetail(tx);
    expect(detail.rows.some((r) => r.label === 'Multisig account' && r.value === `0x${GOLDEN.multisigAccount}`)).toBe(true);
  });

  it('multisig_propose transfer: includes the recipient in the access list and refuses bad expiry', () => {
    const exp = Math.floor(Date.now() / 1000) + 86_400;
    const tx = transactionFromDappJson(
      { type: 'multisigPropose', multisig: hexOf(3), action: { kind: 'transfer', to: hexOf(4), amount: '5' }, expires_at: exp },
      sender,
      0n
    );
    expect(tx.payload.kind).toBe('multisig_propose');
    expect(tx.access_list.read.map(accountIdToHex)).toEqual([accountIdToHex(sender), accountIdToHex(acct(3)), accountIdToHex(acct(4))]);
    expect(transactionSummary(tx)).toMatch(/Propose on multisig 0x0303/);
    expect(() =>
      transactionFromDappJson(
        { type: 'multisig_propose', multisig: hexOf(3), action: { kind: 'transfer', to: hexOf(4), amount: '5' }, expires_at: 1 },
        sender,
        0n
      )
    ).toThrow(/future/);
    expect(() =>
      transactionFromDappJson(
        {
          type: 'multisig_propose',
          multisig: hexOf(3),
          action: { kind: 'transfer', to: hexOf(4), amount: '5' },
          expires_at: Math.floor(Date.now() / 1000) + 91 * 86_400,
        },
        sender,
        0n
      )
    ).toThrow(/90 days/);
  });

  it('multisig_propose defaults expiry to a week and validates set_owners', () => {
    const tx = transactionFromDappJson(
      { type: 'multisig_propose', multisig: hexOf(3), action: { kind: 'set_owners', owners: [hexOf(5)], threshold: 1 } },
      sender,
      0n
    );
    if (tx.payload.kind !== 'multisig_propose') throw new Error('kind');
    const now = BigInt(Math.floor(Date.now() / 1000));
    expect(tx.payload.expires_at - now).toBeGreaterThan(6n * 86_400n);
    const detail = buildTransactionApprovalDetail(tx);
    expect(detail.rows.some((r) => r.label === 'Warning' && /voids/.test(r.value))).toBe(true);
    expect(() =>
      transactionFromDappJson(
        { type: 'multisig_propose', multisig: hexOf(3), action: { kind: 'set_owners', owners: [hexOf(5)], threshold: 2 } },
        sender,
        0n
      )
    ).toThrow(/threshold/);
  });

  it('multisig_approve matches the golden vector and refuses id 0', () => {
    const tx = transactionFromDappJson(
      { type: 'multisig_approve', multisig: hexOf(3), proposal_id: '7', action_hash: hexOf(6) },
      sender,
      0n
    );
    expect(toHex(encodePayload(tx.payload))).toBe(GOLDEN.multisigApprove);
    const noHash = transactionFromDappJson({ type: 'multisig_approve', multisig: hexOf(3), proposal_id: '7' }, sender, 0n);
    expect(noHash.payload.kind === 'multisig_approve' && noHash.payload.action_hash).toBeUndefined();
    expect(() =>
      transactionFromDappJson({ type: 'multisig_approve', multisig: hexOf(3), proposal_id: '7', action_hash: '0x0606' }, sender, 0n)
    ).toThrow(/32 bytes/);
    expect(tx.access_list.read.length).toBe(2);
    expect(transactionSummary(tx)).toMatch(/Approve proposal #7/);
    expect(() => transactionFromDappJson({ type: 'multisig_approve', multisig: hexOf(3), proposal_id: 0 }, sender, 0n)).toThrow(/>= 1/);
  });
});

describe('multisig helpers', () => {
  it('activation, last approval and expiry clamp', () => {
    expect(multisigActiveAt(null)).toBe(false);
    expect(multisigActiveAt({ active_from_height: null, as_of_height: 10 })).toBe(false);
    expect(multisigActiveAt({ active_from_height: 20, as_of_height: 10 })).toBe(false);
    expect(multisigActiveAt({ active_from_height: 5, as_of_height: 10 })).toBe(true);
    expect(isLastApproval({ threshold: 2 }, { approvals: 1 })).toBe(true);
    expect(isLastApproval({ threshold: 3 }, { approvals: 1 })).toBe(false);
    const now = 1_800_000_000_000;
    expect(proposalExpiry(7, now)).toBe(1_800_000_000n + 7n * 86_400n);
    expect(proposalExpiry(90, now)).toBe(1_800_000_000n + 90n * 86_400n - 3_600n);
  });

  it('labels multisig rows in chain history', () => {
    const base: Omit<ChainTxRow, 'payload'> = {
      tx_id: '0x' + 'aa'.repeat(32),
      block_height: 1,
      tx_index: 0,
      timestamp: 1_700_000_000,
      sender: hexOf(1),
      nonce: 0,
      direction: 'out',
      success: true,
      error: null,
    };
    const created = chainRowToDisplay({ ...base, payload: { kind: 'multisig_create', owners: [hexOf(1), hexOf(2)], threshold: 2 } });
    expect(created.label).toBe('Create multisig');
    expect(created.summary).toBe('2 of 2 owners');
    const prop = chainRowToDisplay({
      ...base,
      payload: { kind: 'multisig_propose', multisig: hexOf(3), action: { kind: 'transfer', to: hexOf(4), amount: '5' } },
    });
    expect(prop.label).toBe('Multisig proposal');
    expect(prop.summary).toMatch(/send 5 BOING/);
    const appr = chainRowToDisplay({ ...base, direction: 'in', payload: { kind: 'multisig_approve', multisig: hexOf(3), proposal_id: 2 } });
    expect(appr.label).toBe('Multisig approval (incoming)');
    expect(accountIdFromHex(hexOf(3)).length).toBe(32);
  });
});
