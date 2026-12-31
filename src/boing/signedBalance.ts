/** A signed transaction may still be waiting for the dApp to submit it.
 * Only communicate public account metadata to other same-origin Express tabs. */
const channelName = 'boing-express:pending-nonce';

export function notifySigned(owner: string, network: string, nonce: string) {
  try {
    const channel = new BroadcastChannel(channelName);
    channel.postMessage({ owner, network, nonce });
    channel.close();
  } catch {
    // Signing must still work when browser messaging is unavailable.
  }
}

export function watchSigned(
  owner: string,
  network: string,
  readNonce: () => Promise<string>,
  settled: () => void,
) {
  let channel: BroadcastChannel;
  try {
    channel = new BroadcastChannel(channelName);
  } catch {
    return () => {};
  }
  let generation = 0;
  let timer: ReturnType<typeof setTimeout>;
  let target = -1n;
  channel.onmessage = ({ data }) => {
    if (data?.owner !== owner || data.network !== network || !/^\d{1,20}$/.test(data.nonce)) return;
    const nonce = BigInt(data.nonce);
    if (nonce < target) return;
    target = nonce;
    clearTimeout(timer);
    const current = ++generation;
    const delays = [1200, 2200, 4000, 8000, 15000];
    const check = async () => {
      const next = await readNonce().catch(() => null);
      if (current !== generation) return;
      if (next !== null && BigInt(next) > nonce) {
        settled();
        return;
      }
      if (delays.length) timer = setTimeout(check, delays.shift());
    };
    timer = setTimeout(check, delays.shift());
  };
  return () => {
    generation++;
    clearTimeout(timer);
    channel.close();
  };
}
