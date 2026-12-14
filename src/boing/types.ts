/**
 * Boing Network types — bincode layout matches Rust boing-primitives (see src/boing/bincode.ts).
 * AccountId = 32 bytes (Ed25519 public key).
 */

export type AccountId = Uint8Array; // 32 bytes

/** Payload variants — `kind` maps to Rust TransactionPayload enum order (u32 discriminant). */
export type Payload =
  | { kind: 'transfer'; to: AccountId; amount: bigint }
  /**
   * `value` (base units, optional): native BOING sent with the call. A non-zero value encodes as Rust
   * `ContractCallWithValue` (index 20; testnet from height 1150), otherwise as `ContractCall` (index 1).
   */
  | { kind: 'contract_call'; contract: AccountId; calldata: Uint8Array; value?: bigint }
  /** `create2_salt` None → nonce-derived deploy address; Some(32 bytes) → CREATE2 (see TECHNICAL-SPECIFICATION §4.4). */
  | { kind: 'contract_deploy'; bytecode: Uint8Array; create2_salt: Uint8Array | null }
  | {
      kind: 'contract_deploy_purpose';
      bytecode: Uint8Array;
      purpose_category: string;
      description_hash: Uint8Array | null;
      create2_salt: Uint8Array | null;
    }
  | {
      kind: 'contract_deploy_meta';
      bytecode: Uint8Array;
      purpose_category: string;
      description_hash: Uint8Array | null;
      asset_name: string | null;
      asset_symbol: string | null;
      create2_salt: Uint8Array | null;
    }
  | { kind: 'bond'; amount: bigint }
  | { kind: 'unbond'; amount: bigint }
  /** Claim matured `pending_unbond` after unlock height (Rust `ClaimUnbond`, variant 7). */
  | { kind: 'claim_unbond' }
  /** On-chain QA pool vote (Rust `QaPoolVote`, variant 8). */
  | { kind: 'qa_pool_vote'; subject: AccountId; vote: 'allow' | 'reject' | 'abstain' }
  /** Rust `ValidatorRegister` (index 10): owner = sender, node key proof of possession. */
  | { kind: 'validator_register'; node_id: AccountId; node_signature: Uint8Array }
  /** Rust `ValidatorDeregister` (index 11). */
  | { kind: 'validator_deregister'; node_id: AccountId }
  /** Rust `ValidatorUnjail` (index 12). */
  | { kind: 'validator_unjail'; node_id: AccountId }
  /** Rust `Batch` (index 9): up to 16 transfers / contract calls under one signature + nonce, applied atomically. */
  | { kind: 'batch'; calls: BatchCall[] }
  /** Name registry (Rust variants 13-19, see NAME-REGISTRY-PROPOSAL.md). `name` is a normalized label. */
  | { kind: 'name_commit'; commitment: Uint8Array }
  | { kind: 'name_register'; name: string; salt: Uint8Array; target: AccountId; years: number }
  | { kind: 'name_renew'; name: string; years: number }
  | { kind: 'name_transfer'; name: string; new_owner: AccountId }
  | { kind: 'name_set_target'; name: string; target: AccountId }
  | { kind: 'name_set_primary'; name: string | null }
  | { kind: 'name_release'; name: string }
  /**
   * Rust `VestingCreate` (index 44): lock `amount` of the sender's BOING for `beneficiary`, released in
   * `period_count` equal steps from `first_unlock_time` (unix seconds), one every `period_secs`.
   * Cannot be cancelled by anyone. See boing.network docs/BOING-NATIVE-VESTING.md.
   */
  | {
      kind: 'vesting_create';
      beneficiary: AccountId;
      amount: bigint;
      first_unlock_time: bigint;
      period_secs: bigint;
      period_count: number;
    }
  /** Rust `VestingClaim` (index 45): the beneficiary releases everything unlocked so far. */
  | { kind: 'vesting_claim'; schedule_id: bigint }
  /**
   * Rust `MultisigCreate` (index 46): create an M-of-N multisig at `multisig_account(sender, nonce)`.
   * Off until the network sets an activation height. See boing.network docs/BOING-NATIVE-MULTISIG.md.
   */
  | { kind: 'multisig_create'; owners: AccountId[]; threshold: number }
  /** Rust `MultisigPropose` (index 47): an owner proposes an action (counts as their approval). */
  | { kind: 'multisig_propose'; multisig: AccountId; action: MultisigAction; expires_at: bigint }
  /** Rust `MultisigApprove` (index 48): an owner approves; the action runs once approvals reach the threshold. */
  | {
      kind: 'multisig_approve';
      multisig: AccountId;
      proposal_id: bigint;
      /**
       * `multisigActionHash` of the proposal's action (node v0.1.36+). The node refuses an approval
       * whose hash does not match, so a signature can never approve a different action. Optional
       * only while a dApp request is being prepared: encoding refuses it when it is missing.
       */
      action_hash?: Uint8Array;
    }
  /** Rust `PutBlob` (index 21) — L1 media blob publish. */
  | {
      kind: 'put_blob';
      retention: { kind: 'forever' } | { kind: 'prunable'; ttlBlocks: bigint };
      contentType: string;
      data: Uint8Array;
    };

/** Rust `MultisigAction` (0 = Transfer, 1 = SetOwners). */
export type MultisigAction =
  | { kind: 'transfer'; to: AccountId; amount: bigint }
  | { kind: 'set_owners'; owners: AccountId[]; threshold: number };

/**
 * One step of a `batch` payload (Rust `BatchCall`: 0 = Transfer, 1 = ContractCall, 2 = ContractCallWithValue
 * when `value` is non-zero).
 */
export type BatchCall =
  | { kind: 'transfer'; to: AccountId; amount: bigint }
  | { kind: 'contract_call'; contract: AccountId; calldata: Uint8Array; value?: bigint };

/** Max steps in one batch (Rust `MAX_BATCH_CALLS`). */
export const MAX_BATCH_CALLS = 16;

export interface AccessList {
  read: AccountId[];
  write: AccountId[];
}

export interface Transaction {
  nonce: bigint; // u64
  sender: AccountId;
  payload: Payload;
  access_list: AccessList;
  /**
   * Optional priority tip (ledger base units). Omitted / `0` keeps historical wire encoding and
   * v2 signing. Non-zero uses `BOING_TX_PRIORITY` and appends tip to signed-tx bincode.
   */
  priorityTip?: bigint;
  /**
   * Optional declared gas limit (u64). Omitted / `0` = network default budget. Only on contract calls,
   * deploys and batches, on networks that support it (`gas_limit_supported` from simulate). Signed with
   * `BOING_TX_GAS`; appended after the tip in the signed-tx bincode. The sender then needs the fee for
   * this much gas in its balance instead of the fee for the whole per-call budget.
   */
  gasLimit?: bigint;
}

export interface SignedTransaction {
  tx: Transaction;
  signature: Uint8Array; // 64 bytes Ed25519
}

/** Parse 64-char hex (with or without 0x) to AccountId. */
export function accountIdFromHex(hex: string): AccountId {
  const h = hex.replace(/^0x/i, '');
  if (h.length !== 64 || !/^[0-9a-fA-F]+$/.test(h)) throw new Error('Invalid account id: must be 64 hex chars');
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

/** AccountId to 64-char hex (no 0x). */
export function accountIdToHex(id: AccountId): string {
  if (id.length !== 32) throw new Error('AccountId must be 32 bytes');
  return Array.from(id)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Format for display: optional 0x prefix. */
export function formatAddress(accountId: AccountId, withPrefix = false): string {
  const hex = accountIdToHex(accountId);
  return withPrefix ? '0x' + hex : hex;
}
