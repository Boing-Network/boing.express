import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as ed from '@noble/ed25519';
import * as rpc from '../src/boing/rpc';
import { encodeSignedTransaction } from '../src/boing/bincode';
import { clearSigningChainIdCache, registerConfiguredSigningChainId, signTransaction } from '../src/boing/signing';
import { buildSignedTransactionHexForRpc, estimateGasLimit, payloadRunsVm, withEstimatedGasLimit } from '../src/boing/gasLimit';
import { createBoingAdapter } from '../src/networks/boingAdapter';
import { transactionFromDappJson } from '../src/boing/dappTxRequest';
import type { Transaction } from '../src/boing/types';

const RPC = 'https://mainnet-rpc.example';
const sender = new Uint8Array(32).fill(7);
const contract = new Uint8Array(32).fill(2);
const call: Transaction = {
  nonce: 0n,
  sender,
  payload: { kind: 'contract_call', contract, calldata: new Uint8Array([1]) },
  access_list: { read: [sender, contract], write: [sender, contract] },
};
const transfer: Transaction = { ...call, payload: { kind: 'transfer', to: contract, amount: 1n } };
const hex = (b: Uint8Array) => '0x' + Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');

beforeEach(() => {
  clearSigningChainIdCache();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('declared gas limit', () => {
  it('encodes tip and gas limit after the signature only when set', () => {
    const sig = new Uint8Array(64);
    const plain = encodeSignedTransaction({ tx: call, signature: sig });
    const g = encodeSignedTransaction({ tx: { ...call, gasLimit: 300_000n }, signature: sig });
    expect(g.length).toBe(plain.length + 24);
    expect(new DataView(g.buffer, g.byteOffset + plain.length + 16, 8).getBigUint64(0, true)).toBe(300_000n);
    expect(() => encodeSignedTransaction({ tx: { ...call, gasLimit: 1n << 64n }, signature: sig })).toThrow(/u64/);
  });

  it('needs chain-bound signing', async () => {
    await expect(signTransaction({ ...call, gasLimit: 1n }, new Uint8Array(32).fill(1), null)).rejects.toThrow(/chain-bound/);
  });

  it('only VM payloads take one', () => {
    expect(payloadRunsVm(call.payload)).toBe(true);
    expect(payloadRunsVm({ kind: 'batch', calls: [] })).toBe(true);
    expect(payloadRunsVm(transfer.payload)).toBe(false);
  });

  it('estimates from an unsigned probe without a gas limit', async () => {
    const sim = vi
      .spyOn(rpc, 'simulateTransaction')
      .mockResolvedValue({ success: true, gas_used: 270000, gas_limit_supported: true, suggested_gas_limit: 347500 });
    expect(await estimateGasLimit(RPC, { ...call, gasLimit: 9n })).toBe(347_500n);
    expect(sim).toHaveBeenCalledWith(RPC, hex(encodeSignedTransaction({ tx: call, signature: new Uint8Array(64) })));
  });

  it('returns null / leaves the tx alone when unsupported, failed or not a VM tx', async () => {
    const sim = vi.spyOn(rpc, 'simulateTransaction');
    sim.mockResolvedValueOnce({ success: true, gas_limit_supported: false, suggested_gas_limit: 1 });
    expect(await estimateGasLimit(RPC, call)).toBeNull();
    sim.mockResolvedValueOnce({ success: true, gas_used: 5 });
    expect((await withEstimatedGasLimit(RPC, call)).gasLimit).toBeUndefined();
    sim.mockResolvedValueOnce({ success: false, gas_limit_supported: true, suggested_gas_limit: null });
    expect(await estimateGasLimit(RPC, call)).toBeNull();
    sim.mockRejectedValueOnce(new Error('Method not found'));
    expect(await estimateGasLimit(RPC, call)).toBeNull();
    sim.mockClear();
    expect(await estimateGasLimit(RPC, transfer)).toBeNull();
    expect(sim).not.toHaveBeenCalled();
    // A dApp-provided limit is kept without simulating.
    expect((await withEstimatedGasLimit(RPC, { ...call, gasLimit: 123n })).gasLimit).toBe(123n);
    expect(sim).not.toHaveBeenCalled();
  });

  it('signs the estimated limit into the tx (BOING_TX_GAS)', async () => {
    vi.spyOn(rpc, 'rpcCall').mockRejectedValue(new Error('offline')); // health probe fails: use configured id
    registerConfiguredSigningChainId(RPC, 6914n);
    vi.spyOn(rpc, 'simulateTransaction').mockResolvedValue({
      success: true,
      gas_used: 270000,
      gas_limit_supported: true,
      suggested_gas_limit: 347500,
    });
    const sk = new Uint8Array(32).fill(9);
    const pk = await ed.getPublicKeyAsync(sk);
    const tx: Transaction = { ...call, sender: pk, access_list: { read: [pk, contract], write: [pk, contract] } };
    const out = await buildSignedTransactionHexForRpc(RPC, tx, sk);
    const sig = await signTransaction({ ...tx, gasLimit: 347_500n }, sk, 6914n);
    expect('0x' + out.replace(/^0x/, '')).toBe(hex(encodeSignedTransaction({ tx: { ...tx, gasLimit: 347_500n }, signature: sig })));
  });

  it('adapter batches carry the estimated limit', async () => {
    vi.spyOn(rpc, 'rpcCall').mockRejectedValue(new Error('offline'));
    const sim = vi.spyOn(rpc, 'simulateTransaction').mockResolvedValue({
      success: true,
      gas_used: 100000,
      gas_limit_supported: true,
      suggested_gas_limit: 135000,
    });
    const sk = new Uint8Array(32).fill(7);
    const pk = await ed.getPublicKeyAsync(sk);
    const adapter = createBoingAdapter({ id: 'm', name: 'Mainnet', rpcUrl: RPC, isTestnet: false, chainId: '0x1b02' });
    const steps = [{ kind: 'contractCall' as const, contractHex: '0x' + '11'.repeat(32), calldata: new Uint8Array([1]) }];
    const withGas = await adapter.buildBatch!(pk, steps, 0n, sk);
    sim.mockResolvedValue({ success: true, gas_used: 100000, gas_limit_supported: false });
    const without = await adapter.buildBatch!(pk, steps, 0n, sk);
    expect(withGas.startsWith('0x')).toBe(true);
    expect((withGas.length - without.length) / 2).toBe(24);
  });

  it('dApp requests may set gas_limit on VM txs only', () => {
    const senderHex = hex(sender);
    const base = { from: senderHex, nonce: '0' };
    const tx = transactionFromDappJson(
      { ...base, type: 'contract_call', contract: hex(contract), calldata: '0x01', gas_limit: '200000' },
      sender,
      0n
    );
    expect(tx.gasLimit).toBe(200_000n);
    expect(() =>
      transactionFromDappJson({ ...base, type: 'transfer', to: hex(contract), amount: '1', gas_limit: '200000' }, sender, 0n)
    ).toThrow(/gas_limit/);
  });
});
