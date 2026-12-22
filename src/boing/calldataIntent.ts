/**
 * Decode common Boing contract-call selectors into human-readable approval intent.
 * Used by the extension + web signing prompts so users are not left with opaque hex alone.
 *
 * Selectors match boing-sdk / reference token / native AMM / custody router / wBOING docs.
 */

import type { AccountId } from './types';
import { formatAddress } from './types';
import { BOING_BASE_DECIMALS, formatNative } from './nativeUnit';
import { decodeMultiTokenCalldata, describeMultiTokenCall } from './referenceMultiToken';

/** Optional dApp-supplied approval copy (`display` or `description` on the tx JSON). */
export const DAPP_DISPLAY_MAX_CHARS = 280;

export function dappDisplayHintFromJson(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const o = raw as Record<string, unknown>;
  for (const key of ['display', 'description'] as const) {
    const v = o[key];
    if (typeof v !== 'string') continue;
    const t = v.trim().replace(/\s+/g, ' ');
    if (!t) continue;
    return t.length > DAPP_DISPLAY_MAX_CHARS ? `${t.slice(0, DAPP_DISPLAY_MAX_CHARS - 1)}…` : t;
  }
  return undefined;
}

export type CalldataIntent = {
  /** Short action label, e.g. "Approve for swap". */
  action: string;
  /** One-line sentence for Operation / summary. */
  summary: string;
  /** Extra structured rows (spender, amount, …). */
  rows: { label: string; value: string }[];
};

function selectorByte(calldata: Uint8Array): number | null {
  if (calldata.length < 32) return null;
  for (let i = 0; i < 31; i++) if (calldata[i] !== 0) return null;
  return calldata[31]!;
}

function readAccountWord(calldata: Uint8Array, wordIndex: number): AccountId | null {
  const off = wordIndex * 32;
  if (calldata.length < off + 32) return null;
  return calldata.subarray(off, off + 32) as AccountId;
}

function readU128Word(calldata: Uint8Array, wordIndex: number): bigint | null {
  const off = wordIndex * 32;
  if (calldata.length < off + 32) return null;
  // High 16 bytes of the word must be zero for u128 amounts.
  for (let i = 0; i < 16; i++) if (calldata[off + i] !== 0) return null;
  let v = 0n;
  for (let i = 16; i < 32; i++) v = (v << 8n) | BigInt(calldata[off + i]!);
  return v;
}

function fmtTokenAmount(amount: bigint): string {
  return amount.toString();
}

function addr(a: AccountId): string {
  return formatAddress(a, true);
}

/**
 * Best-effort decode of reference-token / AMM / router / wBOING calldata.
 * Returns null when the layout is unknown (UI falls back to generic contract call).
 */
export function describeCalldataIntent(
  calldata: Uint8Array,
  opts?: { value?: bigint; decimals?: number }
): CalldataIntent | null {
  const game = gameIntent(calldata, opts);
  if (game) return game;
  const sel = selectorByte(calldata);
  if (sel == null) return null;
  const value = opts?.value;

  // Reference fungible v2: approve(spender, amount) — 96 bytes, selector 0x08
  if (sel === 0x08 && calldata.length === 96) {
    const spender = readAccountWord(calldata, 1);
    const amount = readU128Word(calldata, 2);
    if (!spender || amount == null) return null;
    return {
      action: 'Approve',
      summary: `Approve ${fmtTokenAmount(amount)} tokens for ${addr(spender)}`,
      rows: [
        { label: 'Action', value: 'Approve allowance for swap / spend' },
        { label: 'Spender', value: addr(spender) },
        { label: 'Amount', value: fmtTokenAmount(amount) },
      ],
    };
  }

  // Reference fungible: transfer(to, amount) — 96 bytes, selector 0x01
  if (sel === 0x01 && calldata.length === 96) {
    const to = readAccountWord(calldata, 1);
    const amount = readU128Word(calldata, 2);
    if (!to || amount == null) return null;
    return {
      action: 'Send',
      summary: `Send ${fmtTokenAmount(amount)} tokens to ${addr(to)}`,
      rows: [
        { label: 'Action', value: 'Send tokens' },
        { label: 'To', value: addr(to) },
        { label: 'Amount', value: fmtTokenAmount(amount) },
      ],
    };
  }

  // transfer_from(from, to, amount) — 128 bytes, selector 0x09
  if (sel === 0x09 && calldata.length === 128) {
    const from = readAccountWord(calldata, 1);
    const to = readAccountWord(calldata, 2);
    const amount = readU128Word(calldata, 3);
    if (!from || !to || amount == null) return null;
    return {
      action: 'Transfer from',
      summary: `Move ${fmtTokenAmount(amount)} tokens from ${addr(from)} to ${addr(to)}`,
      rows: [
        { label: 'Action', value: 'Transfer from (spend allowance)' },
        { label: 'From', value: addr(from) },
        { label: 'To', value: addr(to) },
        { label: 'Amount', value: fmtTokenAmount(amount) },
      ],
    };
  }

  // Native AMM swap(direction, amountIn, minOut) — 128 bytes, selector 0x10
  if (sel === 0x10 && calldata.length === 128) {
    const direction = readU128Word(calldata, 1);
    const amountIn = readU128Word(calldata, 2);
    const minOut = readU128Word(calldata, 3);
    if (direction == null || amountIn == null || minOut == null) return null;
    const dirLabel = direction === 0n ? 'A→B' : direction === 1n ? 'B→A' : `dir ${direction}`;
    return {
      action: 'Swap',
      summary: `Swap ${fmtTokenAmount(amountIn)} (${dirLabel}), min out ${fmtTokenAmount(minOut)}`,
      rows: [
        { label: 'Action', value: 'Swap on pool' },
        { label: 'Direction', value: dirLabel },
        { label: 'Amount in', value: fmtTokenAmount(amountIn) },
        { label: 'Minimum out', value: fmtTokenAmount(minOut) },
      ],
    };
  }

  // Native AMM swap_to — 160 bytes, selector 0x15
  if (sel === 0x15 && calldata.length === 160) {
    const direction = readU128Word(calldata, 1);
    const amountIn = readU128Word(calldata, 2);
    const minOut = readU128Word(calldata, 3);
    const recipient = readAccountWord(calldata, 4);
    if (direction == null || amountIn == null || minOut == null || !recipient) return null;
    const dirLabel = direction === 0n ? 'A→B' : direction === 1n ? 'B→A' : `dir ${direction}`;
    return {
      action: 'Swap',
      summary: `Swap ${fmtTokenAmount(amountIn)} (${dirLabel}) to ${addr(recipient)}, min out ${fmtTokenAmount(minOut)}`,
      rows: [
        { label: 'Action', value: 'Swap on pool (to recipient)' },
        { label: 'Direction', value: dirLabel },
        { label: 'Amount in', value: fmtTokenAmount(amountIn) },
        { label: 'Minimum out', value: fmtTokenAmount(minOut) },
        { label: 'Recipient', value: addr(recipient) },
      ],
    };
  }

  // Custody router swap 0xf1: hops, amountIn, minOut, recipient, deadline, then hop triples
  if (sel === 0xf1 && calldata.length >= 192) {
    const hopCount = readU128Word(calldata, 1);
    const amountIn = readU128Word(calldata, 2);
    const minOut = readU128Word(calldata, 3);
    const recipient = readAccountWord(calldata, 4);
    if (hopCount == null || amountIn == null || minOut == null || !recipient) return null;
    const hops = Number(hopCount);
    if (!Number.isFinite(hops) || hops < 1 || hops > 4) return null;
    const expected = 192 + hops * 96;
    if (calldata.length !== expected) return null;
    return {
      action: 'Swap',
      summary: `Swap ${fmtTokenAmount(amountIn)} via router (${hops} hop${hops === 1 ? '' : 's'}), min out ${fmtTokenAmount(minOut)} → ${addr(recipient)}`,
      rows: [
        { label: 'Action', value: 'Swap via custody router' },
        { label: 'Amount in', value: fmtTokenAmount(amountIn) },
        { label: 'Minimum out', value: fmtTokenAmount(minOut) },
        { label: 'Recipient', value: addr(recipient) },
        { label: 'Hops', value: String(hops) },
      ],
    };
  }

  // wBOING deposit 0x20 (32-byte selector only) — value is the BOING wrapped
  if (sel === 0x20 && calldata.length === 32) {
    const dec = opts?.decimals != null && opts.decimals >= 0 ? opts.decimals : BOING_BASE_DECIMALS;
    const amountLabel =
      value != null && value > 0n ? `${formatNative(value, dec, Math.max(dec, 0))} BOING` : null;
    return {
      action: 'Wrap',
      summary: amountLabel ? `Wrap ${amountLabel} into wBOING` : 'Wrap BOING into wBOING',
      rows: [
        { label: 'Action', value: 'Wrap BOING (deposit to wBOING)' },
        ...(amountLabel ? [{ label: 'Amount', value: amountLabel }] : []),
      ],
    };
  }

  // wBOING withdraw 0x21 — 64 bytes
  if (sel === 0x21 && calldata.length === 64) {
    const amount = readU128Word(calldata, 1);
    if (amount == null) return null;
    return {
      action: 'Unwrap',
      summary: `Unwrap ${fmtTokenAmount(amount)} wBOING to BOING`,
      rows: [
        { label: 'Action', value: 'Unwrap wBOING to BOING' },
        { label: 'Amount', value: fmtTokenAmount(amount) },
      ],
    };
  }

  // wBOING withdraw_all 0x23
  if (sel === 0x23 && calldata.length === 32) {
    return {
      action: 'Unwrap',
      summary: 'Unwrap all wBOING to BOING',
      rows: [{ label: 'Action', value: 'Unwrap all wBOING to native BOING' }],
    };
  }

  // add_liquidity 0x11 — 128 bytes
  if (sel === 0x11 && calldata.length === 128) {
    const a = readU128Word(calldata, 1);
    const b = readU128Word(calldata, 2);
    const minLp = readU128Word(calldata, 3);
    if (a == null || b == null || minLp == null) return null;
    return {
      action: 'Add liquidity',
      summary: `Add liquidity ${fmtTokenAmount(a)} + ${fmtTokenAmount(b)} (min LP ${fmtTokenAmount(minLp)})`,
      rows: [
        { label: 'Action', value: 'Add liquidity' },
        { label: 'Amount A', value: fmtTokenAmount(a) },
        { label: 'Amount B', value: fmtTokenAmount(b) },
        { label: 'Min LP', value: fmtTokenAmount(minLp) },
      ],
    };
  }

  // Reference multi-token (game items): 0x21 transfer / 0x22 mint (128 B), 0x23 set_item_metadata (96 B),
  // 0x24 mint_batch / 0x25 transfer_batch (96+64n), 0x29 transfer_admin (64 B). Exact lengths keep these
  // apart from wBOING 0x20-0x26 (32/64/96-byte calls) handled above.
  const mt = decodeMultiTokenCalldata(calldata);
  if (mt) return describeMultiTokenCall(mt);

  return null;
}

const gameTag = new Uint8Array(32);
gameTag.set(new TextEncoder().encode('BOING_GAME_BUY_V1'));

/** Decode declared terms only. Arbitrary bytecode can use the same ABI. */
export function gameIntent(data: Uint8Array, opts?: { value?: bigint; decimals?: number }): CalldataIntent | null {
  const selector = selectorByte(data);
  const hex = (index: number) => addr(readAccountWord(data, index)!);
  const warning = { label: 'Verification', value: 'Decoded input only. Verify the contract and listing independently.' };
  if (gameTag.every((v, i) => data[i] === v)) {
    const price = readU128Word(data, 4);
    const end = readU128Word(data, 5);
    if (data.length !== 192 || !price || !end || end >= 1n << 64n || data.slice(128,144).some(Boolean) || data.slice(160,184).some(Boolean)) {
      return { action: 'Invalid sale', summary: 'Malformed NFT purchase. Do not sign.', rows: [warning] };
    }
    const decimals = opts?.decimals ?? BOING_BASE_DECIMALS;
    const amount = formatNative(price, decimals, decimals) + ' BOING';
    const mismatch = opts?.value !== price;
    return {
      action: 'NFT purchase',
      summary: mismatch ? 'NFT price differs from attached BOING. Do not sign.' : 'Buy NFT for ' + amount + ' from ' + hex(2),
      rows: [
        { label: 'NFT collection', value: hex(1) }, { label: 'Token ID', value: hex(3) },
        { label: 'Seller', value: hex(2) }, { label: 'Listing price', value: amount },
        { label: 'Last valid block', value: String(end) }, warning,
      ],
    };
  }
  if (data.length !== 96) return null;
  if (selector === 4 || selector === 7) {
    const clear = selector === 7 && !data.slice(32,64).some(Boolean);
    const action = selector === 4 ? 'Transfer NFT' : clear ? 'Revoke NFT approval' : 'Approve one NFT';
    return { action, summary: 'Possible NFT action: ' + action + (clear ? '' : ' to ' + hex(1)),
      rows: [{ label: selector === 4 ? 'Recipient' : 'Spender', value: hex(1) },
             { label: 'Token ID', value: hex(2) }, warning] };
  }
  // The fungible allowance and NFT operator selectors overlap.
  if (selector === 8 && !data.slice(64,95).some(Boolean) && data[95]! <= 1) {
    const grant = data[95] === 1;
    return { action: 'Approval', summary: grant
      ? 'May grant control of ALL collection NFTs to ' + hex(1)
      : 'May revoke NFT operator or clear token allowance for ' + hex(1),
      rows: [{label: 'Operator or spender', value: hex(1)},
        {label: 'Alternative interpretation', value: 'Fungible allowance of ' + data[95] + ' base units'}, warning] };
  }
  return null;
}
