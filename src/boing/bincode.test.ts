import { describe, it, expect } from 'vitest';
import { encodePayload, encodeAccessList, encodeTransaction, transactionIdFromTransaction } from './bincode';
import type { Transaction } from './types';

function toHex(u: Uint8Array): string {
  return Array.from(u)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

const ones = new Uint8Array(32).fill(1);

describe('bincode vs Rust boing-primitives (see crates/boing-primitives/examples/dump_bincode.rs)', () => {
  it('encodes Transfer payload', () => {
    const p = encodePayload({ kind: 'transfer', to: ones, amount: 100n });
    expect(toHex(p)).toBe(
      '00000000010101010101010101010101010101010101010101010101010101010101010164000000000000000000000000000000'
    );
  });

  it('encodes ContractDeploy payload with Option::None create2_salt (TECHNICAL-SPEC §4.4)', () => {
    const p = encodePayload({
      kind: 'contract_deploy',
      bytecode: new Uint8Array([0xde, 0xad]),
      create2_salt: null,
    });
    expect(toHex(p)).toBe('020000000200000000000000dead00');
  });

  it('encodes Bond payload', () => {
    const p = encodePayload({ kind: 'bond', amount: 1n });
    expect(toHex(p)).toBe('0500000001000000000000000000000000000000');
  });

  it('encodes ClaimUnbond payload (variant 7, no fields)', () => {
    const p = encodePayload({ kind: 'claim_unbond' });
    expect(toHex(p)).toBe('07000000');
  });

  it('encodes QaPoolVote payload (variant 8, allow)', () => {
    const subject = new Uint8Array(32).fill(3);
    const p = encodePayload({ kind: 'qa_pool_vote', subject, vote: 'allow' });
    expect(toHex(p)).toBe(
      '08000000030303030303030303030303030303030303030303030303030303030303030300000000'
    );
  });

  it('encodes PutBlob payload (variant 21, forever)', () => {
    const data = new Uint8Array([0xaa, 0xbb]);
    const p = encodePayload({
      kind: 'put_blob',
      retention: { kind: 'forever' },
      contentType: 'image/png',
      data,
    });
    // tag 21 LE + retention Forever(1) + string "image/png" + vec [aa bb]
    expect(toHex(p).startsWith('15000000')).toBe(true);
    expect(toHex(p)).toContain('aabb');
  });

  it('encodes empty AccessList', () => {
    const a = encodeAccessList({ read: [], write: [] });
    expect(toHex(a)).toBe('00000000000000000000000000000000');
  });

  it('encodes Transaction with transfer', () => {
    const tx: Transaction = {
      nonce: 7n,
      sender: ones,
      payload: { kind: 'transfer', to: new Uint8Array(32).fill(2), amount: 9n },
      access_list: { read: [], write: [] },
    };
    const b = encodeTransaction(tx);
    expect(b.length).toBe(108);
    expect(toHex(b.subarray(0, 8))).toBe('0700000000000000');
    expect(transactionIdFromTransaction(tx)).toMatch(/^0x[0-9a-f]{64}$/);
  });
});

describe('native vesting payloads (golden vectors from boing-sdk tests/bincode.test.ts)', () => {
  it('encodes VestingCreate (variant 44)', () => {
    const p = encodePayload({
      kind: 'vesting_create',
      beneficiary: new Uint8Array(32).fill(4),
      amount: 360_000n * 10n ** 18n,
      first_unlock_time: 1_800_000_000n,
      period_secs: 2_629_746n,
      period_count: 36,
    });
    expect(toHex(p)).toBe(
      '2c000000040404040404040404040404040404040404040404040404040404040404040400000011415e9ca33b4c00000000000000d2496b00000000722028000000000024000000'
    );
  });

  it('encodes VestingClaim (variant 45)', () => {
    expect(toHex(encodePayload({ kind: 'vesting_claim', schedule_id: 7n }))).toBe('2d0000000700000000000000');
  });

  it('rejects a zero period_count', () => {
    expect(() =>
      encodePayload({
        kind: 'vesting_create',
        beneficiary: new Uint8Array(32).fill(4),
        amount: 1n,
        first_unlock_time: 0n,
        period_secs: 0n,
        period_count: 0,
      })
    ).toThrow(/period_count/);
  });
});
