import { DEFAULT_GATEWAY_METHOD_ALLOWLIST } from './allowlist';

const readMethods = new Set<string>(DEFAULT_GATEWAY_METHOD_ALLOWLIST);

/** Whole responses include the caller's ID. Never share them across IDs. */
export function cacheableRead(body: unknown): body is { id: string | number } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const { method, id, jsonrpc } = body as Record<string, unknown>;
  return jsonrpc === '2.0' && typeof method === 'string' && readMethods.has(method) &&
    (typeof id === 'string' || (typeof id === 'number' && Number.isSafeInteger(id)));
}

export function successfulReply(text: string, id: string | number): boolean {
  try {
    const reply = JSON.parse(text);
    return reply?.jsonrpc === '2.0' && reply.id === id && 'result' in reply && !('error' in reply);
  } catch {
    return false;
  }
}

export async function sha256Hex(input: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Synthetic GET request used only as a Cache API key for POST /v1/rpc bodies. */
export async function cacheRequestForRpcBody(workerOrigin: string, body: unknown): Promise<Request> {
  const digest = await sha256Hex(JSON.stringify(body));
  const base = workerOrigin.replace(/\/$/, '');
  return new Request(`${base}/__internal/rpc-cache-v2/${digest}`, { method: 'GET' });
}
