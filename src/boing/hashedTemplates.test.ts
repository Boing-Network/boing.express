import { blake3 } from '@noble/hashes/blake3.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const storage = new Map<string, string>();
const codes = new Map<string, string>();
const calls: string[] = [];

vi.mock('./rpc', () => ({
  rpcCall: vi.fn(async (_url: string, method: string, params: unknown[]) => {
    calls.push(method);
    if (method === 'boing_getContractCode') {
      const c = String(params[0]).replace(/^0x/, '');
      return codes.has(c) ? { bytecode: `0x${codes.get(c)}` } : null;
    }
    throw new Error(`unexpected ${method}`);
  }),
  getContractStorage: vi.fn(async (_url: string, contract: string, key: string) => {
    calls.push('boing_getContractStorage');
    return { value: `0x${storage.get(`${contract.replace(/^0x/, '')}|${key}`) ?? '00'.repeat(32)}` };
  }),
}));

import {
  HASHED_TEMPLATE_RUNTIME_HASHES,
  clearHashedTemplateCache,
  fungibleBalanceLayoutOfCode,
  hashedBalanceStorageKey,
  hashedTemplateKindOfCode,
  multiTokenV2BalanceStorageKey,
  referenceNftV5MetadataStorageKey,
  referenceNftV5OwnerStorageKey,
  LP_SHARE_V3_BALANCE_TAG,
  REF_FUNGIBLE_V5_BALANCE_TAG,
  REF_SECURED_V3_BALANCE_TAG,
} from './hashedTemplates';
import { fetchReferenceFungibleBalance, referenceFungibleBalanceStorageKey } from './referenceFungible';
import { probeNftHolding } from './nftHoldings';
import { referenceNftOwnerStorageKey } from './referenceNft';
import { multiTokenBalanceStorageKeyForLayout, multiTokenLayoutOfCode } from './multiTokenHoldings';
import { REFERENCE_MULTI_TOKEN_RUNTIME_HEX } from './referenceMultiTokenBytecodeHex';
import { FUNGIBLE_V5_RUNTIME_HEX, REFERENCE_NFT_V5_RUNTIME_HEX } from './__fixtures__/hashedTemplateRuntimes';
import { accountIdFromHex } from './types';

const OWNER = '11'.repeat(32);
const SPENDER_TOKEN_ID = '55'.repeat(32);
const RPC = 'http://rpc.test';

const hexBytes = (h: string) => Uint8Array.from(h.replace(/^0x/, '').match(/../g)!.map((b) => parseInt(b, 16)));
const blake3Hex = (h: string) => Array.from(blake3(hexBytes(h)), (b) => b.toString(16).padStart(2, '0')).join('');

beforeEach(() => {
  storage.clear();
  codes.clear();
  calls.length = 0;
  clearHashedTemplateCache();
});

// Vectors from boing.network `boing-sdk/tests/fixtures/hashed-storage-key-vectors.json` (owner 0x11.., item 7,
// token id 0x55..), which the Rust key helpers generate.
describe('hashed storage keys match the Rust/SDK vectors', () => {
  it('fungible v5, secured v3 and LP share v3 balances', () => {
    expect(hashedBalanceStorageKey(REF_FUNGIBLE_V5_BALANCE_TAG, OWNER)).toBe(
      '8bf38051e2a5b531da41c684fd0a1edb14ba1b113fbc78ee41c060928658e557'
    );
    expect(hashedBalanceStorageKey(REF_SECURED_V3_BALANCE_TAG, OWNER)).toBe(
      'a5d72600d00e6c4f1e8b4fa924278419ab663625bec16a886c5e4f5512103f29'
    );
    expect(hashedBalanceStorageKey(LP_SHARE_V3_BALANCE_TAG, OWNER)).toBe(
      '83ca2981d011c32ef990029b9f559b8c4ba78805329cd01a776579a601608070'
    );
  });

  it('multi-token v2 balance', () => {
    expect(multiTokenV2BalanceStorageKey(OWNER, 7n)).toBe(
      '536bbe7617240a68bd67be56c4c80ab40362125c959b1c9d4ba4f788c4f90a72'
    );
    expect(multiTokenBalanceStorageKeyForLayout('v2', OWNER, 7n)).toBe(multiTokenV2BalanceStorageKey(OWNER, 7n));
  });

  it('reference NFT v5 owner and metadata', () => {
    expect(referenceNftV5OwnerStorageKey(SPENDER_TOKEN_ID)).toBe(
      'f63b40bd3c3033bdb2a3484cd8cca60e302f290e4792c4d6c1fbb5ab0e3d7075'
    );
    expect(referenceNftV5MetadataStorageKey(SPENDER_TOKEN_ID)).toBe(
      'ccb0319d4eee5c4a7df4333879d0f09c6bb0a5cb32fd195eaad750295e385d80'
    );
  });
});

describe('template detection by installed code', () => {
  it('pinned hashes match the fixture runtimes', () => {
    expect(blake3Hex(FUNGIBLE_V5_RUNTIME_HEX)).toBe(HASHED_TEMPLATE_RUNTIME_HASHES.fungibleV5);
    expect(blake3Hex(REFERENCE_NFT_V5_RUNTIME_HEX)).toBe(HASHED_TEMPLATE_RUNTIME_HASHES.referenceNftV5);
  });

  it('classifies code and falls back to the XOR layout', () => {
    expect(hashedTemplateKindOfCode(FUNGIBLE_V5_RUNTIME_HEX)).toBe('fungibleV5');
    expect(hashedTemplateKindOfCode(REFERENCE_NFT_V5_RUNTIME_HEX.toUpperCase().replace('0X', '0x'))).toBe('referenceNftV5');
    expect(hashedTemplateKindOfCode('0x00')).toBeNull();
    expect(hashedTemplateKindOfCode(null)).toBeNull();
    expect(fungibleBalanceLayoutOfCode(FUNGIBLE_V5_RUNTIME_HEX)).toEqual({ kind: 'hashed', tag: REF_FUNGIBLE_V5_BALANCE_TAG });
    expect(fungibleBalanceLayoutOfCode('0x6001')).toEqual({ kind: 'xor' });
  });

  it('recognises multi-token v1 and leaves other code alone', () => {
    expect(multiTokenLayoutOfCode(REFERENCE_MULTI_TOKEN_RUNTIME_HEX)).toBe('v1');
    expect(multiTokenLayoutOfCode(FUNGIBLE_V5_RUNTIME_HEX)).toBeNull();
  });
});

describe('balance reads pick the key from the installed code', () => {
  const V5_TOKEN = 'a5'.repeat(32);
  const OLD_TOKEN = 'b4'.repeat(32);

  it('reads a v5 token at the hashed key and an older token at the XOR key', async () => {
    codes.set(V5_TOKEN, FUNGIBLE_V5_RUNTIME_HEX.replace(/^0x/, ''));
    codes.set(OLD_TOKEN, '6001');
    const amount = (n: number) => n.toString(16).padStart(64, '0');
    storage.set(`${V5_TOKEN}|${hashedBalanceStorageKey(REF_FUNGIBLE_V5_BALANCE_TAG, OWNER)}`, amount(42));
    // A value at the v5 contract's XOR key must be ignored.
    storage.set(`${V5_TOKEN}|${referenceFungibleBalanceStorageKey(OWNER)}`, amount(999));
    storage.set(`${OLD_TOKEN}|${referenceFungibleBalanceStorageKey(OWNER)}`, amount(7));

    expect(await fetchReferenceFungibleBalance(RPC, V5_TOKEN, OWNER)).toBe(42n);
    expect(await fetchReferenceFungibleBalance(RPC, OLD_TOKEN, OWNER)).toBe(7n);
    // Code is read once per contract per session.
    await fetchReferenceFungibleBalance(RPC, V5_TOKEN, OWNER);
    expect(calls.filter((c) => c === 'boing_getContractCode')).toHaveLength(2);
  });

  it('does not pin the XOR layout for an address that has no code yet', async () => {
    const amount = (n: number) => n.toString(16).padStart(64, '0');
    storage.set(`${V5_TOKEN}|${hashedBalanceStorageKey(REF_FUNGIBLE_V5_BALANCE_TAG, OWNER)}`, amount(42));
    // Deploy not visible yet (or a lagging RPC node): boing_getContractCode returns null.
    expect(await fetchReferenceFungibleBalance(RPC, V5_TOKEN, OWNER)).toBe(0n);
    codes.set(V5_TOKEN, FUNGIBLE_V5_RUNTIME_HEX.replace(/^0x/, ''));
    expect(await fetchReferenceFungibleBalance(RPC, V5_TOKEN, OWNER)).toBe(42n);
  });

  it('resolves NFT v5 ownership from the hashed owner key', async () => {
    const COLLECTION = 'c5'.repeat(32);
    codes.set(COLLECTION, REFERENCE_NFT_V5_RUNTIME_HEX.replace(/^0x/, ''));
    storage.set(`${COLLECTION}|${referenceNftV5OwnerStorageKey(SPENDER_TOKEN_ID)}`, OWNER);
    storage.set(`${COLLECTION}|${referenceNftOwnerStorageKey(SPENDER_TOKEN_ID)}`, '99'.repeat(32));
    const r = await probeNftHolding(RPC, accountIdFromHex(OWNER), COLLECTION, SPENDER_TOKEN_ID);
    expect(r.error).toBeUndefined();
    expect(r.owned).toBe(true);
  });
});
