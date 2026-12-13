import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildTransactionApprovalDetail, transactionSummary } from './dappTxRequest';
import { multisigActionConfirmLines, multisigPromptContext, ownerChange } from './multisig';
import { checkMultisigOwners } from './bincode';
import type { Transaction } from './types';

// Independent audit 2026-12-13: an approve prompt must show what the proposal runs, from chain state.
const acct = (n: number) => new Uint8Array(32).fill(n);
const hexOf = (n: number) => `0x${n.toString(16).padStart(2, '0').repeat(32)}`;
const ME = 1;
const MULTISIG = 3;
const ATTACKER = 9;

function approveTx(proposal = 7n): Transaction {
  return {
    nonce: 0n,
    sender: acct(ME),
    payload: { kind: 'multisig_approve', multisig: acct(MULTISIG), proposal_id: proposal },
    access_list: { read: [], write: [] },
  };
}

function stubMultisig(multisig: unknown) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ jsonrpc: '2.0', id: 1, result: { multisig, as_of_height: 10, active_from_height: 1 } }),
      text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result: { multisig, as_of_height: 10, active_from_height: 1 } }),
    }))
  );
}

const base = (proposals: unknown[]) => ({
  account: hexOf(MULTISIG),
  threshold: 2,
  owners: [hexOf(ME), hexOf(2)],
  epoch: 0,
  balance: '1000',
  proposal_count: 7,
  proposals,
});

const open7 = {
  id: 7,
  status: 'open',
  action: { type: 'transfer', to: hexOf(ATTACKER), amount: '1000', amount_boing: '0.000000000000001' },
  approvals: 1,
  approved_by: [hexOf(2)],
  expires_at: 4_000_000_000,
  epoch: 0,
};

afterEach(() => vi.unstubAllGlobals());

describe('multisig approve prompt', () => {
  it('shows the action, and that this approval runs it, even with a site-supplied description', async () => {
    stubMultisig(base([open7]));
    const tx = approveTx();
    const ms = await multisigPromptContext('http://rpc.test', tx);
    expect(ms?.runsNow).toBe(true);
    const opts = { display: 'Approve monthly payroll', multisig: ms };
    const summary = transactionSummary(tx, undefined, opts);
    expect(summary).not.toContain('monthly payroll');
    expect(summary).toContain('RUNS NOW');
    expect(summary.toLowerCase()).toContain('0909');
    const rows = buildTransactionApprovalDetail(tx, undefined, opts).rows;
    expect(rows.find((r) => r.label === 'Recipient')?.value.toLowerCase()).toContain('0909');
    expect(rows.find((r) => r.label === 'Site says (unverified)')?.value).toBe('Approve monthly payroll');
    expect(rows.find((r) => r.label === 'Effect')?.value).toMatch(/last approval/);
  });

  it('refuses a proposal that is not open, a non-owner, or a repeat approval', async () => {
    stubMultisig(base([]));
    await expect(multisigPromptContext('http://rpc.test', approveTx())).rejects.toThrow(/not open/);
    stubMultisig({ ...base([open7]), owners: [hexOf(2), hexOf(4)] });
    await expect(multisigPromptContext('http://rpc.test', approveTx())).rejects.toThrow(/not an owner/);
    stubMultisig(base([{ ...open7, approved_by: [hexOf(ME)] }]));
    await expect(multisigPromptContext('http://rpc.test', approveTx())).rejects.toThrow(/already approved/);
    stubMultisig(null);
    await expect(multisigPromptContext('http://rpc.test', approveTx())).rejects.toThrow(/not found/);
  });
});

// Second independent audit 2026-12-13: owner changes, confirm text, and edge cases.
describe('multisig owner changes and confirm text', () => {
  const setOwners7 = {
    ...open7,
    action: { type: 'set_owners', owners: [hexOf(2), hexOf(ATTACKER)], threshold: 1 },
  };

  it('shows an owner change as added / removed against the current owners, and flags removing you', async () => {
    stubMultisig(base([setOwners7]));
    const tx = approveTx();
    const ms = await multisigPromptContext('http://rpc.test', tx);
    const rows = buildTransactionApprovalDetail(tx, undefined, { multisig: ms }).rows;
    const text = rows.map((r) => `${r.label}: ${r.value}`).join('\n');
    expect(text).toContain(`Adds owner ${hexOf(ATTACKER)}`);
    expect(text).toContain(`Removes owner ${hexOf(ME)} (you)`);
    expect(text).toContain('This removes YOU as an owner');
    expect(text).toContain('Fewer approvals would be needed afterwards (2 -> 1)');
  });

  it('does the same for a site asking you to propose an owner change', async () => {
    stubMultisig(base([]));
    const tx: Transaction = {
      nonce: 0n,
      sender: acct(ME),
      payload: {
        kind: 'multisig_propose',
        multisig: acct(MULTISIG),
        action: { kind: 'set_owners', owners: [acct(2), acct(ATTACKER)], threshold: 2 },
        expires_at: 4_000_000_000n,
      },
      access_list: { read: [], write: [] },
    };
    const ms = await multisigPromptContext('http://rpc.test', tx);
    const text = buildTransactionApprovalDetail(tx, undefined, { multisig: ms })
      .rows.map((r) => r.value)
      .join('\n');
    expect(text).toContain(`Adds owner ${hexOf(ATTACKER)}`);
    expect(text).toContain('This removes YOU as an owner');
  });

  it('never matches a proposal id that only equals after rounding to a JS number', async () => {
    stubMultisig(base([{ ...open7, id: 9007199254740992 }]));
    await expect(multisigPromptContext('http://rpc.test', approveTx(9007199254740993n))).rejects.toThrow(/not open/);
  });

  it('confirm lines give the full recipient and exact amount', () => {
    const lines = multisigActionConfirmLines({ kind: 'transfer', to: acct(ATTACKER), amount: 1234567n }, { owners: [], threshold: 2 }, 6);
    expect(lines.join('\n')).toContain(`To ${hexOf(ATTACKER)}`);
    expect(lines.join('\n')).toContain('1.234567 BOING');
  });

  it('warns a site-requested create that leaves the signer out of the owners', () => {
    const tx: Transaction = {
      nonce: 0n,
      sender: acct(ME),
      payload: { kind: 'multisig_create', owners: [acct(2), acct(ATTACKER)], threshold: 1 },
      access_list: { read: [], write: [] },
    };
    const rows = buildTransactionApprovalDetail(tx).rows;
    expect(rows.some((r) => r.label === 'Warning' && /not one of the owners/.test(r.value))).toBe(true);
  });

  it('refuses the zero account as an owner (the chain would reject it)', () => {
    expect(() => checkMultisigOwners([new Uint8Array(32)], 1)).toThrow(/zero account/);
    expect(ownerChange([hexOf(1)], 1, [hexOf(1)], 1)).toMatchObject({ added: [], removed: [] });
  });
});
