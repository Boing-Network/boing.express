import { expect, it, vi } from 'vitest';
import { getBlockByHeight } from '../src/boing/rpc';

it('shares duplicate discovery heights, correlates reversed replies and bounds batch sizes', async () => {
  const url = 'https://testnet-rpc.boing.network';
  const sizes: number[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const batch = JSON.parse(String(init.body)) as { id: number; params: number[] }[];
    sizes.push(batch.length);
    return Response.json(batch.map(({ id, params }) => ({ id, result: params[0] })).reverse());
  });
  try {
    const heights = [...Array.from({ length: 17 }, (_, i) => i), 5];
    const results = await Promise.all(heights.map(h => getBlockByHeight(url, h, true)));
    expect(results).toEqual(heights);
    expect(sizes).toEqual([16, 1]);
  } finally {
    vi.unstubAllGlobals();
  }
});
