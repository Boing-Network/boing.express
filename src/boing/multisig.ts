/**
 * Native M-of-N multisig (boing.network docs/BOING-NATIVE-MULTISIG.md).
 *
 * - `multisig_create` (payload 46) makes a keyless account at `multisigAccountId(sender, nonce)`.
 * - Anyone funds it with an ordinary transfer.
 * - An owner sends `multisig_propose` (47), which counts as their approval.
 * - Other owners send `multisig_approve` (48). The approval that reaches the threshold runs the action
 *   in the same transaction, so "execute" is simply the last approval.
 *
 * Every tx is an ordinary tx signed by the owner's own key. Reads come from `boing_getMultisig`.
 */
import { rpcCall, isMethodNotFoundError } from './rpc';
import { multisigAccountId, suggestedAccessList } from './accessList';
import { MULTISIG_MAX_PROPOSAL_LIFETIME_SECS, multisigActionHash } from './bincode';
import { buildSignedTransactionHex, signingChainIdForRpc } from './signing';
import { fetchChainTxPage } from './chainTxHistory';
import { formatNative } from './nativeUnit';
import type { AccountId, MultisigAction, Payload, Transaction } from './types';
import { accountIdFromHex, accountIdToHex } from './types';

export type MultisigProposalStatus = 'open' | 'executed' | 'expired' | 'voided';

export type MultisigActionJson =
  | { type: 'transfer'; to: string; amount: string; amount_boing?: string }
  | { type: 'set_owners'; owners: string[]; threshold: number };

export interface MultisigProposalJson {
  id: number;
  status: MultisigProposalStatus;
  action: MultisigActionJson;
  approvals: number;
  approved_by: string[];
  expires_at: number;
  epoch: number;
  /** `multisigActionHash` of `action`, 64 hex (node v0.1.36+). */
  action_hash?: string;
}

export interface MultisigJson {
  account: string;
  threshold: number;
  owners: string[];
  epoch: number;
  balance: string;
  balance_boing?: string;
  proposal_count: number;
  proposals: MultisigProposalJson[];
  scanned_from_id?: number;
}

export interface GetMultisigResult {
  multisig: MultisigJson | null;
  as_of_height: number;
  as_of_timestamp?: number;
  /** `null` when multisig is off on this node. */
  active_from_height: number | null;
}

/** `boing_getMultisig`. Resolves `null` when the node predates the method. */
export async function getMultisig(
  rpcUrl: string,
  multisigHex: string,
  proposals: 'open' | 'all' = 'all'
): Promise<GetMultisigResult | null> {
  const id = `0x${multisigHex.replace(/^0x/i, '').toLowerCase()}`;
  try {
    return await rpcCall<GetMultisigResult>(rpcUrl, 'boing_getMultisig', [id, { proposals }]);
  } catch (e) {
    if (isMethodNotFoundError(e)) return null;
    throw e;
  }
}

/** Multisig is usable at `height` on this node. */
export function multisigActiveAt(r: Pick<GetMultisigResult, 'active_from_height' | 'as_of_height'> | null): boolean {
  return r != null && r.active_from_height != null && r.as_of_height >= r.active_from_height;
}

function hex0(h: string): string {
  return h.replace(/^0x/i, '').toLowerCase();
}

export function isOwner(m: Pick<MultisigJson, 'owners'>, meHex: string): boolean {
  const me = hex0(meHex);
  return m.owners.some((o) => hex0(o) === me);
}

export function hasApproved(p: Pick<MultisigProposalJson, 'approved_by'>, meHex: string): boolean {
  const me = hex0(meHex);
  return p.approved_by.some((o) => hex0(o) === me);
}

/** One more approval runs the proposal. */
export function isLastApproval(m: Pick<MultisigJson, 'threshold'>, p: Pick<MultisigProposalJson, 'approvals'>): boolean {
  return p.approvals + 1 >= m.threshold;
}

/**
 * Multisig ids this account created or was named an owner of at creation, from its on-chain history
 * (`boing_getAccountTransactions` indexes every owner of a `multisig_create`). Owners added later
 * through `set_owners` are not indexed: they add the multisig by address instead.
 */
export async function discoverMultisigs(rpcUrl: string, meHex: string, maxPages = 4): Promise<string[]> {
  return (await discoverMultisigsWithCreator(rpcUrl, meHex, maxPages)).map((d) => d.id);
}

/** A multisig found in this account's history, with the account that created it. */
export interface DiscoveredMultisig {
  id: string;
  /** Creator (64 hex, no 0x). Anyone can create a multisig that names you as an owner. */
  creator: string;
}

/** Like {@link discoverMultisigs}, keeping who created each one. */
export async function discoverMultisigsWithCreator(rpcUrl: string, meHex: string, maxPages = 4): Promise<DiscoveredMultisig[]> {
  const me = hex0(meHex);
  const found: DiscoveredMultisig[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < maxPages; i++) {
    const page = await fetchChainTxPage(rpcUrl, me, cursor, 100);
    if (!page) break;
    for (const row of page.transactions) {
      if (row.payload.kind !== 'multisig_create' || row.success === false) continue;
      const owners = (row.payload.owners ?? []).map(hex0);
      if (hex0(row.sender) !== me && !owners.includes(me)) continue;
      try {
        const id = accountIdToHex(multisigAccountId(accountIdFromHex(row.sender), BigInt(row.nonce)));
        if (!found.some((f) => f.id === id)) found.push({ id, creator: hex0(row.sender) });
      } catch {
        // skip malformed row
      }
    }
    cursor = page.next_cursor;
    if (!cursor) break;
  }
  return found;
}

/** Default proposal lifetime in the wallet (7 days); the chain allows up to 90. */
export const DEFAULT_PROPOSAL_LIFETIME_SECS = 7n * 86_400n;

/** `expires_at` for a proposal open `days` days from now, clamped below the 90-day chain limit. */
export function proposalExpiry(days: number, nowMs = Date.now()): bigint {
  const now = BigInt(Math.floor(nowMs / 1000));
  const want = BigInt(Math.max(1, Math.floor(days))) * 86_400n;
  // Leave an hour of slack: the chain compares with the block time, not this clock.
  const max = MULTISIG_MAX_PROPOSAL_LIFETIME_SECS - 3_600n;
  return now + (want > max ? max : want);
}

export interface MultisigTxContext {
  rpcUrl: string;
  sender: AccountId;
  privateKey: Uint8Array;
  getNonce: () => Promise<bigint>;
  submit: (signedHex: string) => Promise<{ success: boolean; txHash?: string; error?: string }>;
}

/** Sign one multisig payload with the owner's key and submit it. Returns the tx hash and the nonce used. */
export async function sendMultisigPayload(
  ctx: MultisigTxContext,
  payload: Extract<Payload, { kind: 'multisig_create' | 'multisig_propose' | 'multisig_approve' }>
): Promise<{ txHash: string; nonce: bigint }> {
  const nonce = await ctx.getNonce();
  const tx: Transaction = { nonce, sender: ctx.sender, payload, access_list: suggestedAccessList(ctx.sender, payload, nonce) };
  const hex = await buildSignedTransactionHex(tx, ctx.privateKey, await signingChainIdForRpc(ctx.rpcUrl));
  const r = await ctx.submit(hex);
  if (!r.success) throw new Error(r.error ?? 'Submit failed');
  return { txHash: r.txHash ?? '', nonce };
}

/**
 * What a signing prompt must show for a multisig tx, read from the chain (independent audit
 * 2026-12-13). An approve payload is only `(multisig, proposal_id)`, so without this the user would
 * sign an approval, possibly the one that executes, without seeing what it runs.
 */
export interface MultisigPromptContext {
  threshold: number;
  ownerCount: number;
  /** Current owners (64 hex, no 0x), so an owner change can be shown as added / removed. */
  owners?: string[];
  /** The proposal being approved (approve only). */
  proposal?: {
    action: MultisigAction;
    /** `multisigActionHash(action)`, which the approval must carry. */
    actionHash: Uint8Array;
    approvals: number;
    expires_at: number;
  };
  /** This transaction runs the action (last approval, or a propose on a 1-of-N multisig). */
  runsNow: boolean;
}

const bytesHex = (u: Uint8Array) => Array.from(u, (b) => b.toString(16).padStart(2, '0')).join('');

/**
 * The action hash an approval of `prop` must carry, computed from the decoded action. When the node
 * also reports one, the two must agree: a mismatch means this wallet would encode the action
 * differently from the chain, so it refuses rather than sign an approval the node would reject.
 */
export function proposalActionHash(prop: Pick<MultisigProposalJson, 'id' | 'action_hash'>, action: MultisigAction): Uint8Array {
  const h = multisigActionHash(action);
  if (prop.action_hash && hex0(prop.action_hash) !== bytesHex(h)) {
    throw new Error(`Proposal #${prop.id}: the node's action hash does not match the action it reports, so the wallet will not approve it.`);
  }
  return h;
}

/**
 * Fill in an approve payload's `action_hash` from the chain-read proposal (dApp requests may leave it
 * out; `multisigPromptContext` has already refused one that disagrees). Other payloads pass through.
 */
export function withApprovalActionHash(tx: Transaction, ctx: MultisigPromptContext | undefined): Transaction {
  if (tx.payload.kind !== 'multisig_approve') return tx;
  if (!ctx?.proposal) throw new Error('The wallet could not read the proposal this approval is for.');
  return { ...tx, payload: { ...tx.payload, action_hash: ctx.proposal.actionHash } };
}

/** Decode an RPC action using the raw base-unit amount (never the node's display string). */
export function multisigActionFromJson(a: MultisigActionJson): MultisigAction {
  if (a.type === 'transfer') {
    const amount = BigInt(a.amount);
    if (amount <= 0n) throw new Error('multisig proposal has a non-positive amount');
    return { kind: 'transfer', to: accountIdFromHex(a.to), amount };
  }
  if (a.type === 'set_owners') {
    return { kind: 'set_owners', owners: a.owners.map((o) => accountIdFromHex(o)), threshold: Number(a.threshold) };
  }
  throw new Error('multisig proposal has an unknown action type');
}

/**
 * Look up the multisig (and, for an approve, the open proposal) a tx acts on. Throws, so the
 * request is refused, when the proposal is not open, the signer is not an owner or has already
 * approved, or the node cannot answer. Returns undefined for any other payload.
 */
export async function multisigPromptContext(rpcUrl: string, tx: Transaction): Promise<MultisigPromptContext | undefined> {
  const p = tx.payload;
  if (p.kind !== 'multisig_propose' && p.kind !== 'multisig_approve') return undefined;
  const r = await getMultisig(rpcUrl, accountIdToHex(p.multisig), 'open');
  const m = r?.multisig;
  if (!m) throw new Error('This multisig was not found on the selected network, so the wallet cannot show what you would approve.');
  const me = accountIdToHex(tx.sender);
  if (!isOwner(m, me)) throw new Error('The signing account is not an owner of this multisig.');
  if (p.kind === 'multisig_propose') {
    return { threshold: m.threshold, ownerCount: m.owners.length, owners: m.owners.map(hex0), runsNow: m.threshold <= 1 };
  }
  // Compare as strings: a u64 id above 2^53 must not round onto a different proposal.
  const want = p.proposal_id.toString();
  const prop = m.proposals.find((x) => String(x.id) === want);
  if (!prop || prop.status !== 'open') {
    throw new Error(`Proposal #${p.proposal_id.toString()} is not open on this multisig.`);
  }
  if (hasApproved(prop, me)) throw new Error(`You already approved proposal #${p.proposal_id.toString()}.`);
  const action = multisigActionFromJson(prop.action);
  const actionHash = proposalActionHash(prop, action);
  if (p.action_hash && bytesHex(p.action_hash) !== bytesHex(actionHash)) {
    throw new Error(
      `This request approves a different action than proposal #${p.proposal_id.toString()} on chain (action hash mismatch), so it was refused.`
    );
  }
  return {
    threshold: m.threshold,
    ownerCount: m.owners.length,
    owners: m.owners.map(hex0),
    proposal: { action, actionHash, approvals: prop.approvals, expires_at: prop.expires_at },
    runsNow: isLastApproval(m, prop),
  };
}

/** How an owner change differs from the current owner set. Hex ids are 64 chars, no 0x. */
export interface OwnerChange {
  added: string[];
  removed: string[];
  thresholdFrom: number;
  thresholdTo: number;
  ownersFrom: number;
  ownersTo: number;
}

export function ownerChange(currentOwners: string[], currentThreshold: number, newOwners: string[], newThreshold: number): OwnerChange {
  const cur = currentOwners.map(hex0);
  const next = newOwners.map(hex0);
  return {
    added: next.filter((o) => !cur.includes(o)),
    removed: cur.filter((o) => !next.includes(o)),
    thresholdFrom: currentThreshold,
    thresholdTo: newThreshold,
    ownersFrom: cur.length,
    ownersTo: next.length,
  };
}

/** Plain lines describing an owner change, full addresses (signing prompts and the panel's confirm step). */
export function ownerChangeLines(ch: OwnerChange, meHex?: string): string[] {
  const me = meHex ? hex0(meHex) : '';
  const tag = (o: string) => `0x${o}${o === me ? ' (you)' : ''}`;
  const lines = [`Approvals needed: ${ch.thresholdFrom} of ${ch.ownersFrom} -> ${ch.thresholdTo} of ${ch.ownersTo}`];
  for (const o of ch.added) lines.push(`Adds owner ${tag(o)}`);
  for (const o of ch.removed) lines.push(`Removes owner ${tag(o)}`);
  if (ch.added.length === 0 && ch.removed.length === 0) lines.push('Owners stay the same');
  lines.push('Voids every other open proposal on this multisig.');
  return lines;
}

/**
 * What the panel's confirm step shows before the owner signs: the full recipient and exact amount,
 * or the owner change against the current owners. Never shortened, because a look-alike address
 * that matches only the first and last characters is the easiest way to slip a payout past a co-owner.
 */
export function multisigActionConfirmLines(
  action: MultisigAction,
  current: Pick<MultisigJson, 'owners' | 'threshold'>,
  decimals: number,
  meHex?: string
): string[] {
  if (action.kind === 'transfer') {
    return [`Send ${formatNative(action.amount, decimals, decimals)} BOING from the multisig`, `To 0x${accountIdToHex(action.to)}`];
  }
  return ownerChangeLines(
    ownerChange(current.owners, current.threshold, action.owners.map((o) => accountIdToHex(o)), action.threshold),
    meHex
  );
}
