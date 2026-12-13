/**
 * Hashed-storage-key templates (Boing security review, December 2026).
 *
 * The older reference templates keep per-account values at `account XOR MASK`, which lets a crafted
 * recipient alias any other slot. Their replacements key every per-account slot as
 * `BLAKE3(pad32(tag) || part...)` (Rust `boing_execution::hashed_keys`, SDK `hashedStorageTemplates.ts`).
 * Those templates keep the same calldata, so the wallet only has to know which layout a contract uses
 * when it reads storage directly.
 *
 * The layout is decided by the contract's installed code. The nodes classify tokens the same way, by
 * exact bytecode match. The wallet stores BLAKE3 hashes of the runtimes instead of the full hex. They were
 * computed from `boing-execution` at the commit that added the templates (boing.network #341 and #342).
 */

import { blake3 } from '@noble/hashes/blake3.js';
import * as rpc from './rpc';

/** Storage layout of a reference fungible-style token (balance slot only). */
export type FungibleBalanceLayout =
  | { kind: 'xor' }
  | { kind: 'hashed'; tag: string };

export const REF_FUNGIBLE_V5_BALANCE_TAG = 'BOING_REF_FUNGIBLE_BAL_V5';
export const REF_SECURED_V3_BALANCE_TAG = 'BOING_REF_SECURED_BAL_V3';
export const LP_SHARE_V3_BALANCE_TAG = 'BOING_LP_SHARE_BAL_V3';
export const REF_MT_V2_BALANCE_TAG = 'BOING_REFMT_BAL_V2';
export const REF_NFT_V5_OWNER_TAG = 'BOING_REFNFT_OWNER_V5';
export const REF_NFT_V5_METADATA_TAG = 'BOING_REFNFT_METADATA_V5';

/** BLAKE3 of each hashed-key template's installed runtime -> what it is. */
export const HASHED_TEMPLATE_RUNTIME_HASHES = {
  // Fungible v5 without the lazy admin (audit 2026-12-13, M1; the deploy init sets the admin).
  fungibleV5: 'f09baf018a40077cfd51ad0dd09ede1e44b668537d1befba85997c610b859188',
  wrappedBoingV2: '59f82a2f506ca3db1bfa4fd827538c7a413a7587383b89608a512872912e5a5c',
  securedV3: '1772a322aa97e6b28a0f31afedd7372abc9d639030a0a79635f03ae6f09748c9',
  lpShareV3: '3f58c950199b83a1a3d1f2d43466f952c411d50ead7b2be27fff1b141e405ef0',
  multiTokenV2: '787784b42b57baa66b9c999dfc2f8c5665e2620f74476963f84546df0de5bd81',
  soulboundItemsV2: 'ff80cc3081028db8da65fe56cdb02ed58885a65ba2ebd843bf26338c15fb9d10',
  referenceNftV5: 'bad87acc6864188fb7dd64860826eae9e4a4cdc0c81fc66506fbb556b503880f',
} as const;

export type HashedTemplateKind = keyof typeof HASHED_TEMPLATE_RUNTIME_HASHES;

const KIND_BY_HASH: ReadonlyMap<string, HashedTemplateKind> = new Map(
  (Object.entries(HASHED_TEMPLATE_RUNTIME_HASHES) as [HashedTemplateKind, string][]).map(([k, h]) => [h, k])
);

function strip(h: string): string {
  return h.trim().replace(/^0x/i, '').toLowerCase();
}

function hexToBytes(hex: string): Uint8Array {
  const h = strip(hex);
  if (h.length % 2 !== 0 || !/^[0-9a-f]*$/.test(h)) throw new Error('Invalid hex');
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bytesToHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
}

function word32(hex: string): Uint8Array {
  const h = strip(hex);
  if (!/^[0-9a-f]{64}$/.test(h)) throw new Error('Expected a 32-byte hex word');
  return hexToBytes(h);
}

/** `pad32(tag)`: ASCII tag right-padded with zeros. */
export function hashedKeyTagWord(tag: string): Uint8Array {
  const b = new TextEncoder().encode(tag);
  if (b.length > 32) throw new Error('Tag longer than 32 bytes');
  const out = new Uint8Array(32);
  out.set(b);
  return out;
}

/** `BLAKE3(pad32(tag) || parts...)` as 64 lowercase hex chars (no `0x`). */
export function hashedStorageKeyHex(tag: string, parts: Uint8Array[]): string {
  const buf = new Uint8Array(32 * (1 + parts.length));
  buf.set(hashedKeyTagWord(tag), 0);
  parts.forEach((p, i) => {
    if (p.length !== 32) throw new Error('Key parts must be 32 bytes');
    buf.set(p, 32 * (i + 1));
  });
  return bytesToHex(blake3(buf));
}

/** Balance key of `holderHex` in a hashed-layout fungible token. */
export function hashedBalanceStorageKey(tag: string, holderHex: string): string {
  return hashedStorageKeyHex(tag, [word32(holderHex)]);
}

/** Multi-token / soulbound v2 balance key: `BLAKE3(pad32(tag) || account || be32(itemId))`. */
export function multiTokenV2BalanceStorageKey(accountHex: string, itemId: bigint): string {
  if (itemId < 0n || itemId >= 1n << 64n) throw new Error('Item id must fit in u64');
  const w = new Uint8Array(32);
  let x = itemId;
  for (let i = 31; i >= 24; i--) {
    w[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return hashedStorageKeyHex(REF_MT_V2_BALANCE_TAG, [word32(accountHex), w]);
}

/** Reference NFT v5 owner key for a 32-byte token id. */
export function referenceNftV5OwnerStorageKey(tokenIdHex: string): string {
  return hashedStorageKeyHex(REF_NFT_V5_OWNER_TAG, [word32(tokenIdHex)]);
}

/** Reference NFT v5 metadata key for a 32-byte token id. */
export function referenceNftV5MetadataStorageKey(tokenIdHex: string): string {
  return hashedStorageKeyHex(REF_NFT_V5_METADATA_TAG, [word32(tokenIdHex)]);
}

/** Which hashed-key template `codeHex` is, by BLAKE3 of the bytes; null for anything else. */
export function hashedTemplateKindOfCode(codeHex: string | null | undefined): HashedTemplateKind | null {
  if (!codeHex) return null;
  const h = strip(codeHex);
  if (!h || !/^[0-9a-f]+$/.test(h) || h.length % 2 !== 0) return null;
  return KIND_BY_HASH.get(bytesToHex(blake3(hexToBytes(h)))) ?? null;
}

/** Balance layout for a token whose installed code is `codeHex`. */
export function fungibleBalanceLayoutOfCode(codeHex: string | null | undefined): FungibleBalanceLayout {
  return fungibleBalanceLayoutOfKind(hashedTemplateKindOfCode(codeHex));
}

/** Balance layout for a hashed template kind (null or a non-fungible kind means the XOR layout). */
export function fungibleBalanceLayoutOfKind(kind: HashedTemplateKind | null): FungibleBalanceLayout {
  switch (kind) {
    case 'fungibleV5':
    case 'wrappedBoingV2':
      return { kind: 'hashed', tag: REF_FUNGIBLE_V5_BALANCE_TAG };
    case 'securedV3':
      return { kind: 'hashed', tag: REF_SECURED_V3_BALANCE_TAG };
    case 'lpShareV3':
      return { kind: 'hashed', tag: LP_SHARE_V3_BALANCE_TAG };
    default:
      return { kind: 'xor' };
  }
}

/** Extract hex bytecode from a `boing_getContractCode` result (string or `{ bytecode | code }`). */
export function codeHexFromRpcResult(result: unknown): string | null {
  let raw: unknown = result;
  if (raw && typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    raw = o.bytecode ?? o.code ?? o.value ?? null;
  }
  if (typeof raw !== 'string') return null;
  const h = strip(raw);
  return h && /^[0-9a-f]+$/.test(h) ? h : null;
}

const kindCache = new Map<string, HashedTemplateKind | null>();

/**
 * Hashed-key template kind of the contract at `contractHex` (cached per session, since installed code
 * never changes). Returns null for older templates and unknown code. Throws when the code can't be
 * read, and that failure is not cached; an address with no code yet is not cached either.
 */
export async function hashedTemplateKindOfContract(
  rpcUrl: string,
  contractHex: string
): Promise<HashedTemplateKind | null> {
  const c = strip(contractHex);
  const key = `${rpcUrl}|${c}`;
  if (kindCache.has(key)) return kindCache.get(key) ?? null;
  const res = await rpc.rpcCall<unknown>(rpcUrl, 'boing_getContractCode', [`0x${c}`]);
  const code = codeHexFromRpcResult(res);
  const kind = hashedTemplateKindOfCode(code);
  // No code yet (deploy not included, or a lagging RPC node): don't pin the XOR layout for the session.
  if (code) kindCache.set(key, kind);
  return kind;
}

/** Test hook. */
export function clearHashedTemplateCache(): void {
  kindCache.clear();
}
