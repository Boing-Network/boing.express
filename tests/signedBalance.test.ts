import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { notifySigned, watchSigned } from '../src/boing/signedBalance';

let listener: BroadcastChannel;
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('BroadcastChannel', class {
    onmessage = null;
    constructor() { if (!listener) listener = this as unknown as BroadcastChannel; }
    postMessage(data: unknown) { listener.onmessage?.call(listener, { data } as MessageEvent); }
    close() {}
  });
});
afterEach(() => {
  listener = undefined as unknown as BroadcastChannel;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test('waits for inclusion through a transient error and an early stale read', async () => {
  const read = vi.fn().mockRejectedValueOnce(new Error()).mockResolvedValueOnce('2').mockResolvedValue('3');
  const refresh = vi.fn();
  const stop = watchSigned('a', 'test', read, refresh);
  notifySigned('b', 'test', '1');
  notifySigned('a', 'other', '1');
  await vi.advanceTimersByTimeAsync(5000);
  expect(read).not.toHaveBeenCalled();
  notifySigned('a', 'test', '2');
  await vi.advanceTimersByTimeAsync(3500);
  expect(refresh).not.toHaveBeenCalled();
  await vi.runAllTimersAsync();
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(read).toHaveBeenCalledTimes(3);
  stop();
});

test('bounds polling for an unsubmitted signature and cancels on account change', async () => {
  const read = vi.fn().mockResolvedValue('0');
  const refresh = vi.fn();
  const stop = watchSigned('a', 'test', read, refresh);
  notifySigned('a', 'test', '0');
  await vi.runAllTimersAsync();
  expect(read).toHaveBeenCalledTimes(5);
  notifySigned('a', 'test', '1');
  stop();
  await vi.runAllTimersAsync();
  expect(read).toHaveBeenCalledTimes(5);
  expect(refresh).not.toHaveBeenCalled();
});
