/**
 * Parse dApp JSON transaction requests (boing_signTransaction / boing_sendTransaction).
 */

import { payloadRunsVm } from './gasLimit';
import { namePayloadSummary, rentFor } from './names';
import { BOING_BASE_DECIMALS, formatNative } from './nativeUnit';
import type { AccountId, AccessList, BatchCall, MultisigAction, Payload, Transaction } from './types';
import { accountIdFromHex, accountIdToHex, formatAddress, MAX_BATCH_CALLS } from './types';
import { emptyAccessList, multisigAccountId, suggestedAccessList } from './accessList';
import { checkMultisigOwners, MULTISIG_MAX_PROPOSAL_LIFETIME_SECS } from './bincode';
import { parseReferenceMintBatchTokenIds } from './referenceNft';
import { describeCalldataIntent, gameIntent } from './calldataIntent';
import { ownerChange, ownerChangeLines, type MultisigPromptContext } from './multisig';

export { dappDisplayHintFromJson, describeCalldataIntent } from './calldataIntent';

const U128_MAX = (1n << 128n) - 1n;

/** Must match boing_qa::VALID_PURPOSE_CATEGORIES (case-insensitive). */
const QA_PURPOSE_ALLOWED = new Set([
  'dapp',
  'token',
  'nft',
  'meme',
  'community',
  'entertainment',
  'tooling',
  'other',
]);

export function assertValidQaPurposeCategory(purpose: string): void {
  const k = purpose.trim().toLowerCase();
  if (!QA_PURPOSE_ALLOWED.has(k)) {
    throw new Error(
      `Invalid purpose_category for Boing protocol QA. Use one of: ${[...QA_PURPOSE_ALLOWED].join(', ')}`
    );
  }
}

function parseAccountIdArray(v: unknown, label: string): AccountId[] {
  if (v == null) return [];
  if (!Array.isArray(v)) {
    throw new Error(`${label} must be an array of 64-character hex account ids`);
  }
  return v.map((item, i) => {
    try {
      return accountIdFromHex(String(item ?? ''));
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw new Error(`${label}[${i}]: ${msg}`);
    }
  });
}

/** Parse `access_list` / `accessList` from dApp JSON (Boing 32-byte accounts, optional 0x). */
export function accessListFromDappJson(raw: unknown, fieldName = 'access_list'): AccessList {
  if (raw == null) return emptyAccessList();
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${fieldName} must be an object with read and write arrays`);
  }
  const o = raw as Record<string, unknown>;
  const readRaw = o.read ?? o.Read;
  const writeRaw = o.write ?? o.Write;
  return {
    read: parseAccountIdArray(readRaw, `${fieldName}.read`),
    write: parseAccountIdArray(writeRaw, `${fieldName}.write`),
  };
}

/** Decode reference NFT `mint_batch` (selector `0x06`) for wallet preview. Access lists stay AccountIds. */
export function describeReferenceMintBatchCalldata(
  calldata: Uint8Array
): { n: number; to: AccountId; tokenIds: string[] } | null {
  const parsed = parseReferenceMintBatchTokenIds(calldata);
  if (!parsed) return null;
  return {
    n: parsed.n,
    to: accountIdFromHex(parsed.toHex),
    tokenIds: parsed.tokenIds,
  };
}

function parseU128String(s: unknown, field: string): bigint {
  if (s === undefined || s === null) throw new Error(`${field} is required`);
  const str = String(s).trim();
  if (!/^\d+$/.test(str)) throw new Error(`${field} must be a decimal u128 string`);
  const v = BigInt(str);
  if (v < 0n || v > U128_MAX) throw new Error(`${field} out of u128 range`);
  return v;
}

/**
 * Optional native value of a contract call (`value`, decimal base units; 1 BOING = 10^18). `0` or absent = none.
 * Nodes accept non-zero values from the native-value activation height (testnet 1150).
 */
function parseOptionalValue(s: unknown, field: string): bigint | undefined {
  if (s === undefined || s === null || s === '') return undefined;
  const v = parseU128String(s, field);
  return v > 0n ? v : undefined;
}

/** Native BOING a payload sends to contracts (sum of `value` fields). */
export function payloadCallValue(p: Payload): bigint {
  if (p.kind === 'contract_call') return p.value ?? 0n;
  if (p.kind === 'batch') return p.calls.reduce((a, c) => (c.kind === 'contract_call' ? a + (c.value ?? 0n) : a), 0n);
  return 0n;
}

function parseNonce(s: unknown): bigint | null {
  if (s === undefined || s === null || s === '') return null;
  const str = String(s).trim();
  if (!/^\d+$/.test(str)) throw new Error('nonce must be a decimal u64 string');
  const v = BigInt(str);
  if (v < 0n || v > 0xffff_ffff_ffff_ffffn) throw new Error('nonce out of u64 range');
  return v;
}

function hexToBytesFlexible(hex: string, field: string): Uint8Array {
  const h = hex.replace(/^0x/i, '');
  if (h.length % 2 !== 0) throw new Error(`${field}: invalid hex length`);
  if (!/^[0-9a-fA-F]*$/.test(h)) throw new Error(`${field}: invalid hex`);
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** `Option<[u8; 32]>` CREATE2 salt from dApp JSON (`create2_salt` / `create2Salt`, 64 hex chars). */
function parseCreate2Salt(o: Record<string, unknown>): Uint8Array | null {
  const c2 = o.create2_salt ?? o.create2Salt;
  if (c2 == null || c2 === '') return null;
  const bytes = hexToBytesFlexible(String(c2), 'create2_salt');
  if (bytes.length !== 32) {
    throw new Error('create2_salt must be 32 bytes (64 hex characters)');
  }
  return bytes;
}

export type BoingDappTxRequestJson = Record<string, unknown>;

/**
 * `true` when `calldata` is a reference-style `transfer(to, amount)` (selector `0x01`, 96 bytes — reference
 * fungible, secured fungible, LP share token) sent to the signer itself. On v1 of those templates a
 * self-transfer credits without debiting (balance doubling, known bug); on v2 it is a no-op.
 */
export function isReferenceSelfTransferCalldata(sender: AccountId, calldata: Uint8Array): boolean {
  if (calldata.length !== 96) return false;
  for (let i = 0; i < 31; i++) if (calldata[i] !== 0) return false;
  if (calldata[31] !== 0x01) return false;
  for (let i = 0; i < 32; i++) if (calldata[32 + i] !== sender[i]) return false;
  return true;
}

export const SELF_TRANSFER_REFUSED =
  'Refusing token transfer to your own address: v1 Boing reference tokens double the balance on self-transfer (known bug). Send to a different address.';

/**
 * How native BOING amounts in a request are read. `decimals`: ledger decimals of the block the tx will land in
 * (18 = base units, from the redenomination height on; 0 = whole BOING before it). New txs are base units, so the
 * default is 18. `fee`: the estimated network fee, if the caller simulated the tx.
 */
export type NativeAmountContext = {
  decimals?: number;
  fee?: { amount: bigint; decimals: number; exact: boolean } | null;
};

function ctxDecimals(ctx?: NativeAmountContext): number {
  const d = ctx?.decimals;
  return d != null && Number.isFinite(d) && d >= 0 ? d : BOING_BASE_DECIMALS;
}

/** Exact native amount as BOING (all fraction digits kept, trailing zeros trimmed), e.g. `20 BOING`. */
export function formatNativeBoing(raw: bigint, decimals: number): string {
  return `${formatNative(raw, decimals, Math.max(decimals, 0))} BOING`;
}

function nativeAmountRows(label: string, raw: bigint, decimals: number): { label: string; value: string }[] {
  const rows = [{ label, value: formatNativeBoing(raw, decimals) }];
  if (decimals > 0) rows.push({ label: `${label} (base units)`, value: raw.toString() });
  return rows;
}

function batchStepLine(c: BatchCall, decimals: number = BOING_BASE_DECIMALS): string {
  if (c.kind === 'transfer') return `Transfer ${formatNativeBoing(c.amount, decimals)} to ${formatAddress(c.to, true)}`;
  const mint = describeReferenceMintBatchCalldata(c.calldata);
  if (mint) return `Mint ${mint.n} NFTs to ${formatAddress(mint.to, true)} (contract ${formatAddress(c.contract, true)})`;
  const intent = describeCalldataIntent(c.calldata, { value: c.value, decimals });
  if (intent) {
    // Wrap summaries already include the BOING amount; other value-carrying calls append it.
    const alreadyHasValue = intent.action === 'Wrap' || /BOING/.test(intent.summary);
    const v =
      !alreadyHasValue && c.value != null && c.value > 0n
        ? ` · sending ${formatNativeBoing(c.value, decimals)}`
        : '';
    return `${intent.summary}${v} (contract ${formatAddress(c.contract, true)})`;
  }
  const v = c.value != null && c.value > 0n ? ` sending ${formatNativeBoing(c.value, decimals)}` : '';
  return `Call contract ${formatAddress(c.contract, true)}${v} | calldata ${c.calldata.length} bytes`;
}

/** Parse `calls` / `steps` of a dApp `batch` request (each `{ type: 'transfer' | 'contract_call', ... }`). */
export function batchCallsFromDappJson(raw: unknown, sender: AccountId): BatchCall[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new Error('batch requires a non-empty calls array');
  if (raw.length > MAX_BATCH_CALLS) throw new Error(`batch has ${raw.length} steps; max is ${MAX_BATCH_CALLS}`);
  return raw.map((s, i) => {
    if (!s || typeof s !== 'object') throw new Error(`batch step ${i + 1} must be an object`);
    const o = s as BoingDappTxRequestJson;
    const t = String(o.type ?? o.kind ?? '');
    if (t === 'transfer') {
      return { kind: 'transfer', to: accountIdFromHex(String(o.to ?? '')), amount: parseU128String(o.amount, `calls[${i}].amount`) };
    }
    if (t === 'contract_call' || t === 'contractCall') {
      const contract = accountIdFromHex(String(o.contract ?? ''));
      const calldata = hexToBytesFlexible(String(o.calldata ?? '0x'), `calls[${i}].calldata`);
      if (isReferenceSelfTransferCalldata(sender, calldata)) throw new Error(SELF_TRANSFER_REFUSED);
      const value = parseOptionalValue(o.value, `calls[${i}].value`);
      return value != null ? { kind: 'contract_call', contract, calldata, value } : { kind: 'contract_call', contract, calldata };
    }
    throw new Error(`batch step ${i + 1}: type must be transfer or contract_call`);
  });
}

/** Average month in seconds (Rust `VESTING_MONTH_SECS`). */
const VESTING_MONTH_SECS = 2_629_746n;
const DAY_SECS = 86_400n;

function utcDate(secs: bigint): string {
  const ms = Number(secs) * 1000;
  if (!Number.isFinite(ms)) return secs.toString();
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? secs.toString() : d.toISOString().replace('T', ' ').replace(/:\d\d\.\d{3}Z$/, ' UTC');
}

/** One-line description of a multisig action (signing prompts and summaries). */
export function multisigActionPhrase(a: MultisigAction, decimals: number): string {
  return a.kind === 'transfer'
    ? `send ${formatNativeBoing(a.amount, decimals)} to ${formatAddress(a.to, true)}`
    : `change owners to ${a.threshold} of ${a.owners.length}`;
}

function parseAccountList(raw: unknown, what: string): AccountId[] {
  if (!Array.isArray(raw)) throw new Error(`${what} must be an array of 32-byte hex account ids`);
  return raw.map((x) => accountIdFromHex(String(x ?? '')));
}

function parseThreshold(raw: unknown, what: string): number {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 255) throw new Error(`${what} must be an integer 1-255`);
  return n;
}

function multisigActionFromDappJson(raw: unknown): MultisigAction {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('multisig_propose action must be { kind: "transfer", to, amount } or { kind: "set_owners", owners, threshold }');
  }
  const a = raw as Record<string, unknown>;
  const kind = String(a.kind ?? a.type ?? '').trim().toLowerCase();
  if (kind === 'transfer') {
    const amount = parseU128String(a.amount, 'action.amount');
    if (amount === 0n) throw new Error('multisig transfer amount must be > 0');
    return { kind: 'transfer', to: accountIdFromHex(String(a.to ?? '')), amount };
  }
  if (kind === 'set_owners' || kind === 'setowners') {
    const owners = parseAccountList(a.owners, 'action.owners');
    const threshold = parseThreshold(a.threshold, 'action.threshold');
    checkMultisigOwners(owners, threshold);
    return { kind: 'set_owners', owners, threshold };
  }
  throw new Error('multisig_propose action.kind must be transfer or set_owners');
}

/** "6 monthly steps", "30 daily steps", "one release", "4 steps every 3600 s". */
export function vestingStepsPhrase(periodCount: number, periodSecs: bigint): string {
  if (periodCount === 1) return 'one release';
  const unit =
    periodSecs === VESTING_MONTH_SECS
      ? 'monthly '
      : periodSecs === DAY_SECS
        ? 'daily '
        : periodSecs === DAY_SECS * 7n
          ? 'weekly '
          : '';
  return unit ? `${periodCount} ${unit}steps` : `${periodCount} steps every ${periodSecs.toString()} s`;
}

/** Parse a non-negative integer that fits in u64 (number or decimal / 0x string). */
function parseU64Field(s: unknown, field: string): bigint {
  const v = parseU128String(s, field);
  if (v >= 1n << 64n) throw new Error(`${field} must fit in u64`);
  return v;
}

export type ApprovalDetailOptions = {
  /** Optional dApp-supplied intent string (`display` / `description` on the tx JSON). */
  display?: string;
  /**
   * On-chain multisig / proposal state (`multisigPromptContext`). Required to show what an approval
   * runs; without it an approve prompt says so instead of describing the action.
   */
  multisig?: MultisigPromptContext;
};

/** Owner change rows against the multisig's current owners (added / removed / threshold), when known. */
function ownerChangeRows(
  newOwners: AccountId[],
  newThreshold: number,
  ms: MultisigPromptContext | undefined,
  meHex: string
): { label: string; value: string }[] {
  if (!ms?.owners) {
    return newOwners.map((o, i) => ({ label: `New owner ${i + 1}`, value: formatAddress(o, true) }));
  }
  const ch = ownerChange(ms.owners, ms.threshold, newOwners.map((o) => accountIdToHex(o)), newThreshold);
  const rows = ownerChangeLines(ch, meHex).map((line) => ({ label: 'Owner change', value: line }));
  if (ch.removed.includes(meHex.replace(/^0x/i, '').toLowerCase())) {
    rows.unshift({ label: 'Warning', value: 'This removes YOU as an owner of this multisig.' });
  }
  if (ch.thresholdTo < ch.thresholdFrom) {
    rows.unshift({ label: 'Warning', value: `Fewer approvals would be needed afterwards (${ch.thresholdFrom} -> ${ch.thresholdTo}).` });
  }
  return rows;
}

function isMultisigPayload(p: Payload): boolean {
  return p.kind === 'multisig_create' || p.kind === 'multisig_propose' || p.kind === 'multisig_approve';
}

export function transactionSummary(tx: Transaction, ctx?: NativeAmountContext, opts?: ApprovalDetailOptions): string {
  const d = ctxDecimals(ctx);
  const from = formatAddress(tx.sender, true);
  const n = tx.nonce.toString();
  const tip =
    tx.priorityTip != null && tx.priorityTip > 0n
      ? ` | tip ${formatNativeBoing(tx.priorityTip, d)}`
      : '';
  const tipAndGas = tx.gasLimit != null && tx.gasLimit > 0n ? `${tip} | gas limit ${tx.gasLimit.toString()}` : tip;
  const display = opts?.display?.trim();
  // A site's own text never replaces the summary of a multisig tx: it moves shared funds.
  const game = tx.payload.kind === 'contract_call'
    ? gameIntent(tx.payload.calldata, {value: tx.payload.value, decimals: d})
    : tx.payload.kind === 'batch' && tx.payload.calls.some(c => c.kind === 'contract_call' && gameIntent(c.calldata));
  if (display && !game && !isMultisigPayload(tx.payload)) {
    return `Boing tx | From ${from} | Nonce ${n} | ${display}${tipAndGas}`;
  }
  const p = tx.payload;
  let body: string;
  switch (p.kind) {
    case 'transfer':
      body = `Boing tx | From ${from} | Nonce ${n} | Transfer ${formatNativeBoing(p.amount, d)} to ${formatAddress(p.to, true)}`;
      break;
    case 'bond':
      body = `Boing tx | From ${from} | Nonce ${n} | Bond ${formatNativeBoing(p.amount, d)} stake`;
      break;
    case 'unbond':
      body = `Boing tx | From ${from} | Nonce ${n} | Unbond ${formatNativeBoing(p.amount, d)} stake`;
      break;
    case 'claim_unbond':
      body = `Boing tx | From ${from} | Nonce ${n} | Claim unbonded stake`;
      break;
    case 'qa_pool_vote':
      body = `Boing tx | From ${from} | Nonce ${n} | QA pool vote ${p.vote} on ${formatAddress(p.subject, true)}`;
      break;
    case 'contract_call': {
      const mint = describeReferenceMintBatchCalldata(p.calldata);
      const ar = tx.access_list.read.length;
      const aw = tx.access_list.write.length;
      const al = ar + aw > 0 ? ` | access_list read:${ar} write:${aw}` : '';
      if (mint) {
        body = `Boing tx | From ${from} | Nonce ${n} | Mint ${mint.n} NFTs to ${formatAddress(mint.to, true)}${al}`;
      } else {
        const intent = describeCalldataIntent(p.calldata, { value: p.value, decimals: d });
        if (intent) {
          const v = p.value != null && p.value > 0n ? ` | sending ${formatNativeBoing(p.value, d)}` : '';
          body = `Boing tx | From ${from} | Nonce ${n} | ${intent.summary}${v}${al}`;
        } else {
          const v = p.value != null && p.value > 0n ? ` | sending ${formatNativeBoing(p.value, d)}` : '';
          body = `Boing tx | From ${from} | Nonce ${n} | Call contract ${formatAddress(p.contract, true)}${v} | calldata ${p.calldata.length} bytes${al}`;
        }
      }
      break;
    }
    case 'contract_deploy':
      body = `Boing tx | From ${from} | Nonce ${n} | Deploy contract | bytecode ${p.bytecode.length} bytes`;
      break;
    case 'contract_deploy_purpose':
      body = `Boing tx | From ${from} | Nonce ${n} | Deploy (purpose: ${p.purpose_category}) | bytecode ${p.bytecode.length} bytes${
        p.create2_salt ? ' | CREATE2' : ''
      }`;
      break;
    case 'contract_deploy_meta':
      body = `Boing tx | From ${from} | Nonce ${n} | Deploy + metadata (${p.purpose_category}) | bytecode ${p.bytecode.length} bytes${
        p.create2_salt ? ' | CREATE2' : ''
      }`;
      break;
    case 'validator_register':
      body = `Boing tx | From ${from} | Nonce ${n} | Register validator node ${formatAddress(p.node_id, true)}`;
      break;
    case 'validator_deregister':
      body = `Boing tx | From ${from} | Nonce ${n} | Deregister validator node ${formatAddress(p.node_id, true)}`;
      break;
    case 'validator_unjail':
      body = `Boing tx | From ${from} | Nonce ${n} | Unjail validator node ${formatAddress(p.node_id, true)}`;
      break;
    case 'batch':
      body = `Boing tx | From ${from} | Nonce ${n} | Batch of ${p.calls.length} steps (one signature, atomic): ${p.calls
        .map((c) => batchStepLine(c, d))
        .join('; ')}`;
      break;
    case 'name_commit':
    case 'name_register':
    case 'name_renew':
    case 'name_transfer':
    case 'name_set_target':
    case 'name_set_primary':
    case 'name_release':
      body = `Boing tx | From ${from} | Nonce ${n} | ${namePayloadSummary(p)}${
        p.kind === 'name_register' || p.kind === 'name_renew' ? ` | rent ${rentFor(p.name, p.years).toString()} BOING (burned)` : ''
      }`;
      break;
    case 'vesting_create':
      body = `Boing tx | From ${from} | Nonce ${n} | Lock ${formatNativeBoing(p.amount, d)} in vesting for ${formatAddress(
        p.beneficiary,
        true
      )} (${vestingStepsPhrase(p.period_count, p.period_secs)} from ${utcDate(p.first_unlock_time)}, cannot be cancelled)`;
      break;
    case 'vesting_claim':
      body = `Boing tx | From ${from} | Nonce ${n} | Claim unlocked BOING from vesting schedule #${p.schedule_id.toString()}`;
      break;
    case 'multisig_create':
      body = `Boing tx | From ${from} | Nonce ${n} | Create a ${p.threshold}-of-${p.owners.length} multisig ${formatAddress(
        multisigAccountId(tx.sender, tx.nonce),
        true
      )} | owners ${p.owners.map((o) => formatAddress(o, true)).join(', ')}`;
      break;
    case 'multisig_propose':
      body = `Boing tx | From ${from} | Nonce ${n} | Propose on multisig ${formatAddress(p.multisig, true)}: ${multisigActionPhrase(
        p.action,
        d
      )} (${opts?.multisig?.runsNow ? 'RUNS NOW: 1 approval needed' : 'counts as your approval'}, expires ${utcDate(p.expires_at)})`;
      break;
    case 'multisig_approve': {
      const ms = opts?.multisig;
      const what = ms?.proposal
        ? `: ${multisigActionPhrase(ms.proposal.action, d)} (${
            ms.runsNow ? 'RUNS NOW: this is the last approval needed' : `approval ${ms.proposal.approvals + 1} of ${ms.threshold}`
          })`
        : ' (action not verified; runs it if this is the last approval needed)';
      body = `Boing tx | From ${from} | Nonce ${n} | Approve proposal #${p.proposal_id.toString()} on multisig ${formatAddress(
        p.multisig,
        true
      )}${what}`;
      break;
    }
    case 'put_blob': {
      const ret =
        p.retention.kind === 'forever'
          ? 'forever'
          : `prunable ttl=${p.retention.ttlBlocks.toString()}`;
      const ct = p.contentType ? ` | ${p.contentType}` : '';
      body = `Boing tx | From ${from} | Nonce ${n} | PutBlob ${p.data.length} bytes (${ret})${ct}`;
      break;
    }
    default: {
      const _e: never = p;
      return _e;
    }
  }
  return `${body}${tipAndGas}`;
}

/** Structured rows for the extension signature approval window (richer than plain `transactionSummary`). */
export type TransactionApprovalDetail = {
  txType: string;
  summaryLine: string;
  rows: { label: string; value: string }[];
};

function hexPreview(bytes: Uint8Array, maxBytes = 24): string {
  if (bytes.length === 0) return '(empty)';
  const n = Math.min(maxBytes, bytes.length);
  const h = Array.from(bytes.subarray(0, n))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return bytes.length > n ? `0x${h}… (${bytes.length} bytes total)` : `0x${h}`;
}

function accessListSummary(tx: Transaction): { label: string; value: string } {
  const { read, write } = tx.access_list;
  const parts: string[] = [];
  if (read.length) parts.push(`${read.length} read`);
  if (write.length) parts.push(`${write.length} write`);
  const counts = parts.length ? parts.join(' · ') : 'empty';
  const preview = (accounts: AccountId[]): string =>
    accounts.length === 0
      ? '—'
      : accounts
          .slice(0, 3)
          .map((a) => `${formatAddress(a, true).slice(0, 10)}…`)
          .join(', ') + (accounts.length > 3 ? ` (+${accounts.length - 3} more)` : '');
  return {
    label: 'Access list',
    value: `${counts}\nRead: ${preview(read)}\nWrite: ${preview(write)}`,
  };
}

/**
 * Human-readable breakdown for the approval popup (transaction signing / send).
 * Prefer a dApp `display` / `description` string when present; otherwise decode known calldata.
 */
export function buildTransactionApprovalDetail(
  tx: Transaction,
  ctx?: NativeAmountContext,
  opts?: ApprovalDetailOptions
): TransactionApprovalDetail {
  const d = ctxDecimals(ctx);
  const from = formatAddress(tx.sender, true);
  const display = opts?.display?.trim();
  const rows: { label: string; value: string }[] = [
    { label: 'From', value: from },
    { label: 'Nonce', value: tx.nonce.toString() },
  ];
  if (display) {
    rows.push({
      label: isMultisigPayload(tx.payload) || (tx.payload.kind === 'contract_call' &&
        gameIntent(tx.payload.calldata, {value:tx.payload.value, decimals:d})) ||
        (tx.payload.kind === 'batch' && tx.payload.calls.some(c=>c.kind==='contract_call' && gameIntent(c.calldata)))
        ? 'Site says (unverified)' : 'Intent',
      value: display,
    });
  }
  const p = tx.payload;
  switch (p.kind) {
    case 'transfer':
      rows.push({ label: 'Operation', value: 'Transfer' });
      rows.push({ label: 'To', value: formatAddress(p.to, true) });
      rows.push(...nativeAmountRows('Amount', p.amount, d));
      if (tx.access_list.read.length + tx.access_list.write.length > 0) {
        rows.push(accessListSummary(tx));
      }
      break;
    case 'bond':
      rows.push({ label: 'Operation', value: 'Bond (stake)' });
      rows.push(...nativeAmountRows('Amount', p.amount, d));
      if (tx.access_list.read.length + tx.access_list.write.length > 0) {
        rows.push(accessListSummary(tx));
      }
      break;
    case 'unbond':
      rows.push({ label: 'Operation', value: 'Unbond' });
      rows.push(...nativeAmountRows('Amount', p.amount, d));
      if (tx.access_list.read.length + tx.access_list.write.length > 0) {
        rows.push(accessListSummary(tx));
      }
      break;
    case 'claim_unbond':
      rows.push({ label: 'Operation', value: 'Claim unbond' });
      rows.push({
        label: 'Effect',
        value: 'Move matured pending_unbond into spendable balance',
      });
      if (tx.access_list.read.length + tx.access_list.write.length > 0) {
        rows.push(accessListSummary(tx));
      }
      break;
    case 'qa_pool_vote':
      rows.push({ label: 'Operation', value: 'QA pool vote' });
      rows.push({ label: 'Subject', value: formatAddress(p.subject, true) });
      rows.push({
        label: 'Vote',
        value: p.vote === 'allow' ? 'Allow' : p.vote === 'reject' ? 'Reject' : 'Abstain',
      });
      rows.push({
        label: 'Rewards',
        value:
          p.vote === 'abstain'
            ? 'Abstain does not earn the counted-vote treasury reward by default'
            : 'Counted Allow/Reject votes are paid from PROTOCOL_TREASURY when the vote is included',
      });
      if (tx.access_list.read.length + tx.access_list.write.length > 0) {
        rows.push(accessListSummary(tx));
      }
      break;
    case 'contract_call': {
      const mint = describeReferenceMintBatchCalldata(p.calldata);
      const intent = !mint ? describeCalldataIntent(p.calldata, { value: p.value, decimals: d }) : null;
      rows.push({
        label: 'Operation',
        value: mint
          ? `Mint ${mint.n} NFTs to ${formatAddress(mint.to, true)}`
          : intent
            ? intent.summary
            : display
              ? display
              : 'Contract call',
      });
      rows.push({ label: 'Contract', value: formatAddress(p.contract, true) });
      if (p.value != null && p.value > 0n) rows.push(...nativeAmountRows('BOING sent to contract', p.value, d));
      if (mint) {
        rows.push({ label: 'Recipient', value: formatAddress(mint.to, true) });
        rows.push({ label: 'Count', value: String(mint.n) });
      } else if (intent) {
        for (const r of intent.rows) {
          // Avoid duplicating the Operation sentence as a second Action row when Intent was set.
          if (display && r.label === 'Action') continue;
          rows.push(r);
        }
      }
      rows.push({ label: 'Calldata', value: `${p.calldata.length} bytes — ${hexPreview(p.calldata)}` });
      rows.push(accessListSummary(tx));
      break;
    }
    case 'contract_deploy':
      rows.push({ label: 'Operation', value: 'Deploy (legacy)' });
      rows.push({ label: 'Bytecode', value: `${p.bytecode.length} bytes — ${hexPreview(p.bytecode)}` });
      rows.push(accessListSummary(tx));
      break;
    case 'contract_deploy_purpose':
      rows.push({ label: 'Operation', value: 'Deploy (purpose)' });
      rows.push({ label: 'Purpose', value: p.purpose_category });
      if (p.description_hash) {
        rows.push({ label: 'Description hash', value: hexPreview(p.description_hash) });
      }
      if (p.create2_salt) {
        rows.push({ label: 'CREATE2 salt', value: hexPreview(p.create2_salt, 32) });
      }
      rows.push({ label: 'Bytecode', value: `${p.bytecode.length} bytes — ${hexPreview(p.bytecode)}` });
      rows.push(accessListSummary(tx));
      break;
    case 'contract_deploy_meta':
      rows.push({ label: 'Operation', value: 'Deploy + metadata' });
      rows.push({ label: 'Purpose', value: p.purpose_category });
      if (p.asset_name != null || p.asset_symbol != null) {
        rows.push({
          label: 'Asset',
          value: [p.asset_name, p.asset_symbol].filter(Boolean).join(' ') || '—',
        });
      }
      if (p.description_hash) {
        rows.push({ label: 'Description hash', value: hexPreview(p.description_hash) });
      }
      if (p.create2_salt) {
        rows.push({ label: 'CREATE2 salt', value: hexPreview(p.create2_salt, 32) });
      }
      rows.push({ label: 'Bytecode', value: `${p.bytecode.length} bytes — ${hexPreview(p.bytecode)}` });
      rows.push(accessListSummary(tx));
      break;
    case 'batch':
      rows.push({
        label: 'Operation',
        value: display
          ? display
          : `Batch: ${p.calls.length} steps in one transaction (all succeed or all revert)`,
      });
      p.calls.forEach((c, i) => {
        rows.push({ label: `Step ${i + 1}`, value: batchStepLine(c, d) });
      });
      {
        const total = p.calls.reduce((acc, c) => (c.kind === 'transfer' ? acc + c.amount : acc), 0n);
        if (p.calls.some((c) => c.kind === 'transfer')) rows.push(...nativeAmountRows('Total transferred', total, d));
        const sent = payloadCallValue(p);
        if (sent > 0n) rows.push(...nativeAmountRows('BOING sent to contracts', sent, d));
      }
      rows.push(accessListSummary(tx));
      break;
    case 'validator_register':
    case 'validator_deregister':
    case 'validator_unjail':
      rows.push({
        label: 'Operation',
        value:
          p.kind === 'validator_register'
            ? 'Register validator (locks bond)'
            : p.kind === 'validator_deregister'
              ? 'Deregister validator'
              : 'Unjail validator',
      });
      rows.push({ label: 'Node', value: formatAddress(p.node_id, true) });
      rows.push(accessListSummary(tx));
      break;
    case 'name_commit':
    case 'name_register':
    case 'name_renew':
    case 'name_transfer':
    case 'name_set_target':
    case 'name_set_primary':
    case 'name_release':
      rows.push({ label: 'Operation', value: namePayloadSummary(p) ?? p.kind });
      if (p.kind === 'name_register' || p.kind === 'name_renew') {
        rows.push({ label: 'Rent (burned)', value: `${rentFor(p.name, p.years).toString()} BOING` });
      }
      rows.push(accessListSummary(tx));
      break;
    case 'vesting_create': {
      rows.push({ label: 'Operation', value: 'Lock BOING in vesting' });
      rows.push({ label: 'Beneficiary', value: formatAddress(p.beneficiary, true) });
      rows.push(...nativeAmountRows('Amount locked', p.amount, d));
      rows.push({ label: 'Release', value: vestingStepsPhrase(p.period_count, p.period_secs) });
      rows.push({ label: 'First unlock', value: utcDate(p.first_unlock_time) });
      if (p.period_count > 1) {
        const end = p.first_unlock_time + p.period_secs * BigInt(p.period_count - 1);
        rows.push({ label: 'Fully unlocked', value: utcDate(end) });
      }
      rows.push({
        label: 'Warning',
        value: 'Nobody can cancel or change this schedule, including you. Only the beneficiary can claim it.',
      });
      rows.push(accessListSummary(tx));
      break;
    }
    case 'vesting_claim':
      rows.push({ label: 'Operation', value: 'Claim vested BOING' });
      rows.push({ label: 'Schedule', value: `#${p.schedule_id.toString()}` });
      rows.push({ label: 'Effect', value: 'Moves everything unlocked and not yet claimed to your balance' });
      rows.push(accessListSummary(tx));
      break;
    case 'multisig_create':
      rows.push({ label: 'Operation', value: `Create a ${p.threshold}-of-${p.owners.length} multisig` });
      rows.push({ label: 'Multisig account', value: formatAddress(multisigAccountId(tx.sender, tx.nonce), true) });
      p.owners.forEach((o, i) => rows.push({ label: `Owner ${i + 1}`, value: formatAddress(o, true) }));
      rows.push({ label: 'Approvals needed', value: `${p.threshold} of ${p.owners.length}` });
      if (!p.owners.some((o) => accountIdToHex(o) === accountIdToHex(tx.sender))) {
        rows.push({ label: 'Warning', value: 'You are not one of the owners, so you will not be able to propose or approve anything on it.' });
      }
      rows.push(accessListSummary(tx));
      break;
    case 'multisig_propose':
      rows.push({ label: 'Operation', value: 'Propose a multisig action (counts as your approval)' });
      rows.push({ label: 'Multisig', value: formatAddress(p.multisig, true) });
      if (p.action.kind === 'transfer') {
        rows.push({ label: 'Action', value: 'Send BOING from the multisig' });
        rows.push({ label: 'Recipient', value: formatAddress(p.action.to, true) });
        rows.push(...nativeAmountRows('Amount', p.action.amount, d));
      } else {
        rows.push({ label: 'Action', value: `Change owners to ${p.action.threshold} of ${p.action.owners.length}` });
        rows.push(...ownerChangeRows(p.action.owners, p.action.threshold, opts?.multisig, accountIdToHex(tx.sender)));
        rows.push({ label: 'Warning', value: 'Changing owners voids every other open proposal on this multisig.' });
      }
      rows.push({ label: 'Expires', value: utcDate(p.expires_at) });
      if (opts?.multisig?.runsNow) {
        rows.push({ label: 'Effect', value: 'This multisig needs only 1 approval: the action runs in this transaction.' });
      }
      rows.push(accessListSummary(tx));
      break;
    case 'multisig_approve': {
      rows.push({ label: 'Operation', value: 'Approve a multisig proposal' });
      rows.push({ label: 'Multisig', value: formatAddress(p.multisig, true) });
      rows.push({ label: 'Proposal', value: `#${p.proposal_id.toString()}` });
      const ms = opts?.multisig;
      if (ms?.proposal) {
        const a = ms.proposal.action;
        if (a.kind === 'transfer') {
          rows.push({ label: 'Action', value: 'Send BOING from the multisig' });
          rows.push({ label: 'Recipient', value: formatAddress(a.to, true) });
          rows.push(...nativeAmountRows('Amount', a.amount, d));
        } else {
          rows.push({ label: 'Action', value: `Change owners to ${a.threshold} of ${a.owners.length}` });
          rows.push(...ownerChangeRows(a.owners, a.threshold, ms, accountIdToHex(tx.sender)));
        }
        rows.push({ label: 'Approvals', value: `${ms.proposal.approvals} of ${ms.threshold} so far` });
        rows.push({ label: 'Expires', value: utcDate(BigInt(ms.proposal.expires_at)) });
        rows.push({
          label: 'Effect',
          value: ms.runsNow
            ? 'This is the last approval needed: the action above runs in this transaction.'
            : `Adds your approval; ${ms.threshold - ms.proposal.approvals - 1} more needed after this.`,
        });
      } else {
        rows.push({
          label: 'Warning',
          value: 'The wallet could not read this proposal. If this is the last approval needed, its action runs in this transaction.',
        });
      }
      rows.push(accessListSummary(tx));
      break;
    }
    case 'put_blob':
      rows.push({ label: 'Operation', value: 'Put media blob (L1)' });
      rows.push({
        label: 'Retention',
        value:
          p.retention.kind === 'forever'
            ? 'Forever'
            : `Prunable · ttl ${p.retention.ttlBlocks.toString()} blocks`,
      });
      if (p.contentType) rows.push({ label: 'Content type', value: p.contentType });
      rows.push({ label: 'Data', value: `${p.data.length} bytes — ${hexPreview(p.data)}` });
      rows.push(accessListSummary(tx));
      break;
    default: {
      const _ex: never = p;
      return _ex;
    }
  }

  if (ctx?.fee) {
    rows.push({
      label: 'Network fee',
      value: `${ctx.fee.exact ? '' : '≈ '}${formatNative(ctx.fee.amount, ctx.fee.decimals)} BOING`,
    });
  }

  return {
    txType: p.kind,
    summaryLine: transactionSummary(tx, ctx, opts),
    rows,
  };
}

/**
 * Build unsigned Transaction from dApp JSON. Caller supplies sender + nonce resolution.
 */
export function transactionFromDappJson(
  raw: unknown,
  sender: AccountId,
  nonce: bigint
): Transaction {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Transaction request must be a JSON object');
  }
  const o = raw as BoingDappTxRequestJson;
  const type = o.type ?? o.txType;
  if (typeof type !== 'string') {
    throw new Error('Missing type (e.g. transfer, contract_deploy)');
  }

  let payload: Payload;

  switch (type) {
    case 'transfer': {
      const to = accountIdFromHex(String(o.to ?? ''));
      const amount = parseU128String(o.amount, 'amount');
      payload = { kind: 'transfer', to, amount };
      break;
    }
    case 'bond': {
      payload = { kind: 'bond', amount: parseU128String(o.amount, 'amount') };
      break;
    }
    case 'unbond': {
      payload = { kind: 'unbond', amount: parseU128String(o.amount, 'amount') };
      break;
    }
    case 'claim_unbond':
    case 'claimUnbond': {
      payload = { kind: 'claim_unbond' };
      break;
    }
    case 'qa_pool_vote':
    case 'qaPoolVote': {
      const subject = accountIdFromHex(String(o.subject ?? o.txHash ?? o.tx_hash ?? ''));
      const voteRaw = String(o.vote ?? '').trim().toLowerCase();
      if (voteRaw !== 'allow' && voteRaw !== 'reject' && voteRaw !== 'abstain') {
        throw new Error('qa_pool_vote vote must be allow, reject, or abstain');
      }
      payload = { kind: 'qa_pool_vote', subject, vote: voteRaw };
      break;
    }
    case 'contract_call': {
      const contract = accountIdFromHex(String(o.contract ?? ''));
      const calldata = hexToBytesFlexible(String(o.calldata ?? '0x'), 'calldata');
      if (isReferenceSelfTransferCalldata(sender, calldata)) throw new Error(SELF_TRANSFER_REFUSED);
      const value = parseOptionalValue(o.value, 'value');
      payload = value != null ? { kind: 'contract_call', contract, calldata, value } : { kind: 'contract_call', contract, calldata };
      break;
    }
    case 'contract_deploy': {
      throw new Error(
        'type "contract_deploy" is not accepted from dApps. Use contract_deploy_purpose or contract_deploy_meta with a valid purpose_category (Boing protocol QA).'
      );
    }
    case 'contract_deploy_purpose': {
      const bytecode = hexToBytesFlexible(String(o.bytecode ?? '0x'), 'bytecode');
      const purpose_category = String(o.purpose_category ?? o.purposeCategory ?? '').trim();
      if (!purpose_category) throw new Error('purpose_category is required');
      assertValidQaPurposeCategory(purpose_category);
      let description_hash: Uint8Array | null = null;
      const dh = o.description_hash ?? o.descriptionHash;
      if (dh != null && dh !== '') {
        description_hash = hexToBytesFlexible(String(dh), 'description_hash');
      }
      payload = {
        kind: 'contract_deploy_purpose',
        bytecode,
        purpose_category,
        description_hash,
        create2_salt: parseCreate2Salt(o),
      };
      break;
    }
    case 'contract_deploy_meta': {
      const bytecode = hexToBytesFlexible(String(o.bytecode ?? '0x'), 'bytecode');
      let description_hash: Uint8Array | null = null;
      const dh = o.description_hash ?? o.descriptionHash;
      if (dh != null && dh !== '') {
        description_hash = hexToBytesFlexible(String(dh), 'description_hash');
      }
      const asset_name =
        o.asset_name != null && o.asset_name !== ''
          ? String(o.asset_name)
          : o.assetName != null && o.assetName !== ''
            ? String(o.assetName)
            : null;
      const asset_symbol =
        o.asset_symbol != null && o.asset_symbol !== ''
          ? String(o.asset_symbol)
          : o.assetSymbol != null && o.assetSymbol !== ''
            ? String(o.assetSymbol)
            : null;
      let purpose_category = String(o.purpose_category ?? o.purposeCategory ?? '').trim();
      if (!purpose_category) {
        if (asset_name != null || asset_symbol != null) {
          purpose_category = 'token';
        } else {
          throw new Error(
            'purpose_category is required for contract_deploy_meta (or set asset_name / asset_symbol to default purpose to "token")'
          );
        }
      }
      assertValidQaPurposeCategory(purpose_category);
      payload = {
        kind: 'contract_deploy_meta',
        bytecode,
        purpose_category,
        description_hash,
        asset_name,
        asset_symbol,
        create2_salt: parseCreate2Salt(o),
      };
      break;
    }
    case 'batch': {
      payload = { kind: 'batch', calls: batchCallsFromDappJson(o.calls ?? o.steps, sender) };
      break;
    }
    case 'vesting_create':
    case 'vestingCreate': {
      const beneficiary = accountIdFromHex(String(o.beneficiary ?? o.to ?? ''));
      const amount = parseU128String(o.amount, 'amount');
      if (amount === 0n) throw new Error('vesting_create amount must be > 0');
      const first_unlock_time = parseU64Field(o.first_unlock_time ?? o.firstUnlockTime, 'first_unlock_time');
      const period_secs = parseU64Field(o.period_secs ?? o.periodSecs ?? 0, 'period_secs');
      const pcRaw = o.period_count ?? o.periodCount;
      const period_count = Number(pcRaw);
      if (!Number.isInteger(period_count) || period_count < 1 || period_count > 1200) {
        throw new Error('vesting_create period_count must be an integer 1-1200');
      }
      if (period_count > 1 && period_secs === 0n) throw new Error('vesting_create period_secs must be > 0 when period_count > 1');
      if (accountIdToHex(beneficiary).toLowerCase() === accountIdToHex(new Uint8Array(32)).toLowerCase()) {
        throw new Error('vesting_create beneficiary must not be the zero account');
      }
      payload = { kind: 'vesting_create', beneficiary, amount, first_unlock_time, period_secs, period_count };
      break;
    }
    case 'vesting_claim':
    case 'vestingClaim': {
      const schedule_id = parseU64Field(o.schedule_id ?? o.scheduleId, 'schedule_id');
      if (schedule_id === 0n) throw new Error('vesting_claim schedule_id must be >= 1');
      payload = { kind: 'vesting_claim', schedule_id };
      break;
    }
    case 'multisig_create':
    case 'multisigCreate': {
      const owners = parseAccountList(o.owners, 'owners');
      const threshold = parseThreshold(o.threshold, 'threshold');
      checkMultisigOwners(owners, threshold);
      payload = { kind: 'multisig_create', owners, threshold };
      break;
    }
    case 'multisig_propose':
    case 'multisigPropose': {
      const multisig = accountIdFromHex(String(o.multisig ?? ''));
      const action = multisigActionFromDappJson(o.action);
      const rawExp = o.expires_at ?? o.expiresAt;
      const nowSecs = BigInt(Math.floor(Date.now() / 1000));
      const expires_at =
        rawExp == null || rawExp === '' ? nowSecs + 7n * 86_400n : parseU64Field(rawExp, 'expires_at');
      if (expires_at <= nowSecs) throw new Error('multisig_propose expires_at must be in the future (unix seconds)');
      if (expires_at > nowSecs + MULTISIG_MAX_PROPOSAL_LIFETIME_SECS) {
        throw new Error('multisig_propose expires_at must be at most 90 days from now');
      }
      payload = { kind: 'multisig_propose', multisig, action, expires_at };
      break;
    }
    case 'multisig_approve':
    case 'multisigApprove': {
      const multisig = accountIdFromHex(String(o.multisig ?? ''));
      const proposal_id = parseU64Field(o.proposal_id ?? o.proposalId, 'proposal_id');
      if (proposal_id === 0n) throw new Error('multisig_approve proposal_id must be >= 1');
      // Optional: the wallet fills it from the chain-read proposal and refuses one that disagrees.
      const rawHash = o.action_hash ?? o.actionHash;
      let action_hash: Uint8Array | undefined;
      if (rawHash != null && String(rawHash).trim() !== '') {
        action_hash = hexToBytesFlexible(String(rawHash), 'action_hash');
        if (action_hash.length !== 32) throw new Error('multisig_approve action_hash must be 32 bytes');
      }
      payload = action_hash ? { kind: 'multisig_approve', multisig, proposal_id, action_hash } : { kind: 'multisig_approve', multisig, proposal_id };
      break;
    }
    case 'put_blob':
    case 'putBlob': {
      const dataRaw = o.data ?? o.bytes ?? o.content;
      if (dataRaw == null || dataRaw === '') {
        throw new Error('put_blob requires data (hex bytes)');
      }
      const data = hexToBytesFlexible(String(dataRaw), 'data');
      if (data.length === 0) throw new Error('put_blob data must be non-empty');
      const contentType = String(o.content_type ?? o.contentType ?? '').trim();
      const retentionRaw = o.retention;
      let retention: { kind: 'forever' } | { kind: 'prunable'; ttlBlocks: bigint };
      if (retentionRaw == null || retentionRaw === '' || retentionRaw === 'forever') {
        retention = { kind: 'forever' };
      } else if (typeof retentionRaw === 'string') {
        const k = retentionRaw.trim().toLowerCase();
        if (k === 'forever') retention = { kind: 'forever' };
        else throw new Error('put_blob retention string must be "forever" (or pass { kind, ttl_blocks })');
      } else if (typeof retentionRaw === 'object' && !Array.isArray(retentionRaw)) {
        const r = retentionRaw as Record<string, unknown>;
        const kind = String(r.kind ?? r.type ?? '').trim().toLowerCase();
        if (kind === 'forever') {
          retention = { kind: 'forever' };
        } else if (kind === 'prunable') {
          const ttl = parseU128String(r.ttl_blocks ?? r.ttlBlocks ?? r.ttl, 'retention.ttl_blocks');
          retention = { kind: 'prunable', ttlBlocks: ttl };
        } else {
          throw new Error('put_blob retention.kind must be forever or prunable');
        }
      } else {
        throw new Error('put_blob retention must be "forever" or { kind, ttl_blocks? }');
      }
      payload = { kind: 'put_blob', retention, contentType, data };
      break;
    }
    default:
      throw new Error(`Unsupported transaction type: ${type}`);
  }

  const overrideNonce = parseNonce(o.nonce);
  const finalNonce = overrideNonce !== null ? overrideNonce : nonce;

  const accessListRaw = o.access_list ?? o.accessList;
  const access_list =
    accessListRaw !== undefined && accessListRaw !== null
      ? accessListFromDappJson(accessListRaw)
      : suggestedAccessList(sender, payload, finalNonce);

  const tipRaw = o.priority_tip ?? o.priorityTip;
  let priorityTip: bigint | undefined;
  if (tipRaw !== undefined && tipRaw !== null && tipRaw !== '') {
    const tip = parseU128String(tipRaw, 'priority_tip');
    if (tip > 0n) priorityTip = tip;
  }

  const gasRaw = o.gas_limit ?? o.gasLimit;
  let gasLimit: bigint | undefined;
  if (gasRaw !== undefined && gasRaw !== null && gasRaw !== '') {
    const g = parseU128String(gasRaw, 'gas_limit');
    if (g >= 1n << 64n) throw new Error('gas_limit must fit in u64');
    if (g > 0n) {
      if (!payloadRunsVm(payload)) throw new Error('gas_limit is only allowed on contract calls, deploys and batches');
      gasLimit = g;
    }
  }

  return {
    nonce: finalNonce,
    sender,
    payload,
    access_list,
    ...(priorityTip != null ? { priorityTip } : {}),
    ...(gasLimit != null ? { gasLimit } : {}),
  };
}

export function assertFromMatchesSender(request: unknown, senderHex: string): void {
  if (!request || typeof request !== 'object') return;
  const from = (request as BoingDappTxRequestJson).from;
  if (from === undefined || from === null || from === '') return;
  const want = senderHex.replace(/^0x/i, '').toLowerCase();
  const got = String(from).replace(/^0x/i, '').toLowerCase();
  if (got !== want) {
    throw new Error(`from does not match active account (expected 0x${want})`);
  }
}

export { accountIdToHex };
