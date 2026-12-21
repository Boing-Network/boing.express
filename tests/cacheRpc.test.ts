import { afterEach, describe, expect, it, vi } from 'vitest';
import gateway from '../workers/rpc-gateway/src/index';
import { cacheableRead, successfulReply } from '../workers/rpc-gateway/src/cacheRpc';

const query = { jsonrpc: '2.0', method: 'boing_getNetworkInfo', params: [] };

describe('RPC response caching', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('keeps numeric and string IDs distinct while reusing identical reads', async () => {
    const entries = new Map<string, Response>();
    vi.stubGlobal('caches', { default: {
      match: async (key: Request) => entries.get(key.url)?.clone(),
      put: async (key: Request, response: Response) => { entries.set(key.url, response); },
    } });
    const upstream = vi.fn(async (_url, init) => {
      const { id } = JSON.parse(init.body);
      return Response.json({ jsonrpc: '2.0', id, result: false });
    });
    vi.stubGlobal('fetch', upstream);
    for (const [id, expected] of [[1, 'MISS'], [2, 'MISS'], ['1', 'MISS'], [1, 'HIT']] as const) {
      const request = new Request('https://gateway.test/v1/rpc', {
        method: 'POST', body: JSON.stringify({ ...query, id }),
      });
      const response = await gateway.fetch(request, {
        BOING_UPSTREAM_RPC_URL: 'https://mock.test', GATEWAY_CACHE_TTL_SECONDS: '15',
      }, { waitUntil: vi.fn() } as unknown as ExecutionContext);
      expect(response.headers.get('X-Gateway-Cache')).toBe(expected);
      expect(await response.json()).toEqual({ jsonrpc: '2.0', id, result: false });
    }
    expect(upstream).toHaveBeenCalledTimes(3);
  });

  it('bypasses batches, notifications and methods outside the default reads', () => {
    expect(cacheableRead([{ ...query, id: 1 }])).toBe(false);
    expect(cacheableRead(query)).toBe(false);
    expect(cacheableRead({ ...query, id: null })).toBe(false);
    expect(cacheableRead({ ...query, id: 1, method: 'custom' })).toBe(false);
  });

  it('rejects errors, invalid JSON and mismatched upstream IDs', () => {
    expect(successfulReply('invalid', 1)).toBe(false);
    expect(successfulReply('{"jsonrpc":"2.0","id":1,"error":{}}', 1)).toBe(false);
    expect(successfulReply('{"jsonrpc":"2.0","id":2,"result":null}', 1)).toBe(false);
    expect(successfulReply('{"jsonrpc":"2.0","id":1,"result":null}', 1)).toBe(true);
  });
});
