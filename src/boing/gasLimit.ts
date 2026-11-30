/**
 * Declared per-tx gas limit (`BOING_TX_GAS`). On networks with the up-front VM fee check (mainnet),
 * a contract call, deploy or batch needs the fee for its maximum gas in the balance before it runs:
 * 0.1 BOING for a call under the 10M per-call budget. Declaring a gas limit lowers that to the fee for
 * the declared gas (a swap at ~350k gas: ~0.0035 BOING). The wallet estimates it from
 * `boing_simulateTransaction` (`suggested_gas_limit`: gas used + 25% + 10k, capped by the node) and
 * signs it into the tx.
 */

import { encodeSignedTransaction } from './bincode';
import { simulateTransaction } from './rpc';
import { buildSignedTransactionHex, signingChainIdForRpc } from './signing';
import type { Payload, Transaction } from './types';

/** Payloads that run the VM: the only ones that may declare a gas limit. */
export function payloadRunsVm(p: Payload): boolean {
  return (
    p.kind === 'contract_call' ||
    p.kind === 'contract_deploy' ||
    p.kind === 'contract_deploy_purpose' ||
    p.kind === 'contract_deploy_meta' ||
    p.kind === 'batch'
  );
}

function toHex0x(bytes: Uint8Array): string {
  return '0x' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

type SimulateGasLimitFields = {
  success?: boolean;
  gas_limit_supported?: boolean;
  suggested_gas_limit?: number | string | null;
};

/**
 * Gas limit to declare for `tx`, or `null` when the tx does not run the VM, the node or network does
 * not support declared limits (testnet today, older nodes), or the simulation failed (the normal
 * pre-submit simulation then reports the error). Simulation needs no signature: the probe is sent with
 * a zero signature, so no key is used.
 */
export async function estimateGasLimit(rpcUrl: string, tx: Transaction): Promise<bigint | null> {
  if (!payloadRunsVm(tx.payload)) return null;
  const probe = encodeSignedTransaction({ tx: { ...tx, gasLimit: 0n }, signature: new Uint8Array(64) });
  let r: SimulateGasLimitFields | null;
  try {
    r = (await simulateTransaction(rpcUrl, toHex0x(probe))) as SimulateGasLimitFields | null;
  } catch {
    return null;
  }
  if (!r || typeof r !== 'object' || r.success !== true || r.gas_limit_supported !== true) return null;
  const g = r.suggested_gas_limit;
  if (g == null || !/^\d+$/.test(String(g))) return null;
  const v = BigInt(g);
  return v > 0n && v < 1n << 64n ? v : null;
}

/** `tx` with an estimated gas limit when supported; a gas limit already on `tx` (e.g. from a dApp) is kept. */
export async function withEstimatedGasLimit(rpcUrl: string, tx: Transaction): Promise<Transaction> {
  if (tx.gasLimit != null && tx.gasLimit !== 0n) return tx;
  const g = await estimateGasLimit(rpcUrl, tx);
  return g == null ? tx : { ...tx, gasLimit: g };
}

/**
 * Sign `tx` for `rpcUrl`: chain-bound when the node has a chain id, with an estimated gas limit for VM
 * txs where supported. Use this for anything the wallet submits.
 */
export async function buildSignedTransactionHexForRpc(
  rpcUrl: string,
  tx: Transaction,
  privateKey: Uint8Array
): Promise<string> {
  const chainId = await signingChainIdForRpc(rpcUrl);
  const final = chainId == null ? tx : await withEstimatedGasLimit(rpcUrl, tx);
  return buildSignedTransactionHex(final, privateKey, chainId);
}
