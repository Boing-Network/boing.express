/**
 * Local list of multisig accounts the user follows (per owner + network): ones added by address,
 * plus ones found in the account's history. Web: localStorage. Extension popup: chrome.storage.local.
 */

import { normalizeHex64 } from '../boing/referenceNft';

const STORAGE_KEY = 'boing-express-multisig-watchlist';
const MAX_ENTRIES = 32;

export interface MultisigWatchEntry {
  /** Multisig AccountId, 64 hex, no 0x. */
  multisigHex: string;
  label?: string;
  addedAt: number;
}

type ChromeStorageLocal = {
  get: (keys: string | string[], cb: (items: Record<string, unknown>) => void) => void;
  set: (items: Record<string, unknown>, cb?: () => void) => void;
};

function chromeStorageLocal(): ChromeStorageLocal | null {
  try {
    const g = globalThis as unknown as { chrome?: { storage?: { local?: ChromeStorageLocal } } };
    return g.chrome?.storage?.local ?? null;
  } catch {
    return null;
  }
}

function key(ownerHex: string, networkId: string): string {
  return `${STORAGE_KEY}:${ownerHex.replace(/^0x/i, '').toLowerCase()}:${networkId}`;
}

function storageGet(k: string): Promise<string | null> {
  const cs = chromeStorageLocal();
  if (cs) return new Promise((resolve) => cs.get(k, (bag) => resolve(typeof bag?.[k] === 'string' ? (bag[k] as string) : null)));
  try {
    return Promise.resolve(localStorage.getItem(k));
  } catch {
    return Promise.resolve(null);
  }
}

function storageSet(k: string, v: string): Promise<void> {
  const cs = chromeStorageLocal();
  if (cs) return new Promise((resolve) => cs.set({ [k]: v }, () => resolve()));
  try {
    localStorage.setItem(k, v);
  } catch {
    // ignore quota / private mode
  }
  return Promise.resolve();
}

function parse(raw: string | null): MultisigWatchEntry[] {
  if (!raw) return [];
  try {
    const arr: unknown = JSON.parse(raw);
    if (!Array.isArray(arr)) return [];
    const out: MultisigWatchEntry[] = [];
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const o = item as Record<string, unknown>;
      try {
        const multisigHex = normalizeHex64(String(o.multisigHex ?? ''));
        const label = typeof o.label === 'string' && o.label.trim() ? o.label.trim().slice(0, 32) : undefined;
        out.push({ multisigHex, label, addedAt: typeof o.addedAt === 'number' ? o.addedAt : Date.now() });
      } catch {
        // skip bad row
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function listMultisigWatchlist(ownerHex: string, networkId: string): Promise<MultisigWatchEntry[]> {
  return parse(await storageGet(key(ownerHex, networkId)));
}

export async function addMultisigWatchEntry(
  ownerHex: string,
  networkId: string,
  entry: { multisigHex: string; label?: string }
): Promise<MultisigWatchEntry[]> {
  const k = key(ownerHex, networkId);
  const multisigHex = normalizeHex64(entry.multisigHex);
  const prev = parse(await storageGet(k));
  const old = prev.find((e) => e.multisigHex === multisigHex);
  const rest = prev.filter((e) => e.multisigHex !== multisigHex);
  rest.unshift({ multisigHex, label: entry.label?.trim() || old?.label, addedAt: old?.addedAt ?? Date.now() });
  const next = rest.slice(0, MAX_ENTRIES);
  await storageSet(k, JSON.stringify(next));
  return next;
}

export async function removeMultisigWatchEntry(ownerHex: string, networkId: string, multisigHex: string): Promise<MultisigWatchEntry[]> {
  const k = key(ownerHex, networkId);
  const t = normalizeHex64(multisigHex);
  const next = parse(await storageGet(k)).filter((e) => e.multisigHex !== t);
  await storageSet(k, JSON.stringify(next));
  return next;
}
