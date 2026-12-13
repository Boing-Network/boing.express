/**
 * Access-list helpers aligned with boing-primitives `Transaction::suggested_parallel_access_list`.
 * Used when the wallet builds native txs or when a dApp omits `access_list`.
 */

import { blake3 } from '@noble/hashes/blake3.js';
import type { AccountId, AccessList, Payload } from './types';
import { accountIdFromHex, accountIdToHex } from './types';

/** Keyless account holding all locked vesting balances: `blake3("BOING_VESTING_ESCROW_V1")`. */
export function vestingEscrowAccount(): AccountId {
  return blake3(new TextEncoder().encode('BOING_VESTING_ESCROW_V1'));
}

/**
 * Account id of the multisig a `multisig_create` tx from `creator` with `creatorNonce` creates
 * (Rust `multisig_account`): BLAKE3("BOING_MULTISIG_ACCOUNT_V1" || creator || nonce u64 LE). Nobody holds a key for it.
 */
export function multisigAccountId(creator: AccountId, creatorNonce: bigint): AccountId {
  if (creator.length !== 32) throw new Error('creator must be 32 bytes');
  if (creatorNonce < 0n || creatorNonce >= 1n << 64n) throw new Error('nonce out of u64 range');
  const domain = new TextEncoder().encode('BOING_MULTISIG_ACCOUNT_V1');
  const nonce = new Uint8Array(8);
  new DataView(nonce.buffer).setBigUint64(0, creatorNonce, true);
  const buf = new Uint8Array(domain.length + 32 + 8);
  buf.set(domain, 0);
  buf.set(creator, domain.length);
  buf.set(nonce, domain.length + 32);
  return blake3(buf);
}

export function emptyAccessList(): AccessList {
  return { read: [], write: [] };
}

/**
 * Minimal parallel-scheduling list matching Rust heuristics (not full contract storage).
 * `nonce` is needed for `multisig_create` (the new account id depends on it).
 */
export function suggestedAccessList(sender: AccountId, payload: Payload, nonce?: bigint): AccessList {
  switch (payload.kind) {
    case 'multisig_create': {
      if (nonce == null) throw new Error('multisig_create needs the tx nonce to build its access list');
      const ms = multisigAccountId(sender, nonce);
      return { read: [sender, ms], write: [sender, ms] };
    }
    case 'multisig_propose': {
      const ids: AccountId[] = [sender];
      const seen = new Set([accountIdToHex(sender).toLowerCase()]);
      pushUniqueAccount(ids, seen, payload.multisig);
      if (payload.action.kind === 'transfer') pushUniqueAccount(ids, seen, payload.action.to);
      return { read: [...ids], write: [...ids] };
    }
    case 'multisig_approve':
      // Matches Rust: the approved action may also write its recipient, but approvals run on the
      // sequential path, which sees the whole state.
      return { read: [sender, payload.multisig], write: [sender, payload.multisig] };
    case 'transfer':
      return { read: [sender, payload.to], write: [sender, payload.to] };
    case 'contract_call':
      return { read: [sender, payload.contract], write: [sender, payload.contract] };
    case 'batch': {
      const ids: AccountId[] = [sender];
      const seen = new Set([accountIdToHex(sender).toLowerCase()]);
      for (const c of payload.calls) pushUniqueAccount(ids, seen, c.kind === 'transfer' ? c.to : c.contract);
      return { read: [...ids], write: [...ids] };
    }
    case 'vesting_create':
    case 'vesting_claim': {
      const escrow = vestingEscrowAccount();
      return { read: [sender, escrow], write: [sender, escrow] };
    }
    case 'bond':
    case 'unbond':
    case 'claim_unbond':
    case 'qa_pool_vote':
    case 'validator_register':
    case 'validator_deregister':
    case 'validator_unjail':
    case 'name_commit':
    case 'name_register':
    case 'name_renew':
    case 'name_transfer':
    case 'name_set_target':
    case 'name_set_primary':
    case 'name_release':
    case 'put_blob':
      return { read: [sender], write: [sender] };
    case 'contract_deploy':
    case 'contract_deploy_purpose':
    case 'contract_deploy_meta':
      // Deploy suggestions need the predicted contract address (CREATE2 / nonce-derived).
      // Leave empty so dApps can supply a full list; simulation may return suggested_access_list.
      return emptyAccessList();
    default: {
      const _exhaustive: never = payload;
      return _exhaustive;
    }
  }
}

function pushUniqueAccount(into: AccountId[], seen: Set<string>, id: AccountId): void {
  const key = accountIdToHex(id).toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  into.push(id);
}

function tryParseAccountHex(hex: string): AccountId | null {
  try {
    return accountIdFromHex(hex);
  } catch {
    return null;
  }
}

/**
 * Union two access lists (dedupe by account hex). Order: `base` accounts first, then `extra`.
 * `extra` may use 0x-prefixed hex strings (RPC `suggested_access_list` shape).
 */
export function mergeAccessLists(
  base: AccessList,
  extra: { read?: string[]; write?: string[] } | AccessList | null | undefined,
): AccessList {
  const read: AccountId[] = [];
  const write: AccountId[] = [];
  const seenR = new Set<string>();
  const seenW = new Set<string>();

  for (const id of base.read) pushUniqueAccount(read, seenR, id);
  for (const id of base.write) pushUniqueAccount(write, seenW, id);

  if (!extra) return { read, write };

  const extraRead = Array.isArray((extra as AccessList).read) ? (extra as AccessList).read : [];
  const extraWrite = Array.isArray((extra as AccessList).write) ? (extra as AccessList).write : [];

  for (const item of extraRead) {
    const id = typeof item === 'string' ? tryParseAccountHex(item) : (item as AccountId);
    if (id) pushUniqueAccount(read, seenR, id);
  }
  for (const item of extraWrite) {
    const id = typeof item === 'string' ? tryParseAccountHex(item) : (item as AccountId);
    if (id) pushUniqueAccount(write, seenW, id);
  }
  return { read, write };
}

/** Merge RPC `suggested_access_list` hex strings into a tx access list. */
export function mergeSuggestedAccessListHex(
  base: AccessList,
  suggested: { read?: string[]; write?: string[] } | null | undefined,
): AccessList {
  return mergeAccessLists(base, suggested);
}
