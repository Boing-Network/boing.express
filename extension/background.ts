/**
 * Boing Express background service worker.
 * - Keeps the unlocked key in extension session storage so MV3 worker restarts do not break signing.
 * - Tracks connected origins (sites allowed to see accounts / request signing).
 * - Enforces per-signature approval.
 * - Broadcasts provider events to connected pages.
 */

import { signMessage } from '../src/crypto/keys';
import { isExtensionPageSender, originFromContentSender } from '../src/security/senderGuard';
import { isSessionExpired, normalizeAutoLockMinutes, STORAGE_KEY_AUTO_LOCK_MINUTES } from '../src/security/autoLock';
import { looksLikeTransactionPreimage, TX_PREIMAGE_MESSAGE_REFUSED } from '../src/boing/messageSigning';
import { buildSignedTransactionHex, signingChainIdForRpc } from '../src/boing/signing';
import { transactionIdFromTransaction } from '../src/boing/bincode';
import { accountIdFromHex, accountIdToHex } from '../src/boing/types';
import { mergeSuggestedAccessListHex } from '../src/boing/accessList';
import { approvalAmountContext } from '../src/boing/approvalAmounts';
import { multisigPromptContext } from '../src/boing/multisig';
import { applyChosenTip, planTip, tipPlanToWire, type TipPlan, type TipPlanWire } from '../src/boing/tipPlan';
import {
  assertFromMatchesSender,
  buildTransactionApprovalDetail,
  dappDisplayHintFromJson,
  describeReferenceMintBatchCalldata,
  transactionFromDappJson,
  transactionSummary,
  type TransactionApprovalDetail,
} from '../src/boing/dappTxRequest';
import {
  getAccount,
  getDexToken,
  listDexPools,
  listDexTokens,
  RpcClientError,
  simulateContractCall,
  simulateTransaction,
  submitTransactionDetailed,
} from '../src/boing/rpc';
import { rejectionFromError } from '../src/boing/submitRejection';
import {
  BOING_MAINNET_CHAIN_ID,
  BOING_MAINNET_NETWORK_ID,
  BOING_MAINNET_RPC,
  BOING_TESTNET_CHAIN_ID,
  BOING_TESTNET_NETWORK_ID,
  isBoingMainnetConfigured,
  normalizeBoingNetworkId,
} from './config';
import {
  getEffectiveExtensionTestnetRpc,
  refreshExtensionBoingMetaForce,
  refreshExtensionBoingMetaIfStale,
} from './boingMetaExtension';
import { parseVaultFromStoredJson, getActiveAddressHex } from '../src/storage/walletVault';
import { addNftWatchEntries } from '../src/storage/nftWatchlist';
import {
  consumePutBlobSession,
  createPutBlobSessionState,
  isPutBlobSessionActive,
  normalizePutBlobSessionRequest,
  putBlobDataByteLengthFromDappTx,
  putBlobSessionApprovalRows,
  putBlobSessionToPublic,
  type PutBlobSessionState,
} from '../src/boing/putBlobSession';

const STORAGE_KEY_WALLET = 'boing_wallet_enc';
const STORAGE_KEY_CONNECTED_SITES = 'boing_connected_sites';
const STORAGE_KEY_NETWORK = 'boing_selected_network_id';
const STORAGE_KEY_UNLOCKED_SESSION = 'boing_unlocked_session';
const DEFAULT_NETWORK_ID = BOING_TESTNET_NETWORK_ID;
const POPUP_WINDOW_WIDTH = 380;
const POPUP_WINDOW_HEIGHT = 560;
const APPROVAL_WINDOW_WIDTH = 420;
const APPROVAL_WINDOW_HEIGHT = 720;
const APPROVAL_TIMEOUT_MS = 2 * 60 * 1000;
const PENDING_UNLOCK_TIMEOUT_MS = 2 * 60 * 1000;

type PendingUnlockItem = {
  id: number | string;
  method: string;
  params: unknown[];
  origin: string;
  sendResponse: (response: object) => void;
  timeoutId: number;
};

const BOING_METHODS = {
  REQUEST_ACCOUNTS: 'boing_requestAccounts',
  ACCOUNTS: 'boing_accounts',
  SIGN_MESSAGE: 'boing_signMessage',
  SIGN_TRANSACTION: 'boing_signTransaction',
  SEND_TRANSACTION: 'boing_sendTransaction',
  SIMULATE_TRANSACTION: 'boing_simulateTransaction',
  SIMULATE_CONTRACT_CALL: 'boing_simulateContractCall',
  LIST_DEX_POOLS: 'boing_listDexPools',
  LIST_DEX_TOKENS: 'boing_listDexTokens',
  GET_DEX_TOKEN: 'boing_getDexToken',
  REQUEST_PUT_BLOB_SESSION: 'boing_requestPutBlobSession',
  GET_PUT_BLOB_SESSION: 'boing_getPutBlobSession',
  END_PUT_BLOB_SESSION: 'boing_endPutBlobSession',
  CHAIN_ID: 'boing_chainId',
  SWITCH_CHAIN: 'boing_switchChain',
} as const;

/** Origin → active PutBlob publish session (in-memory; cleared on worker restart / lock). */
const putBlobSessionsByOrigin = new Map<string, PutBlobSessionState>();
let nextPutBlobSessionId = 1;

const METHOD_ALIASES: Record<string, string> = {
  eth_requestAccounts: BOING_METHODS.REQUEST_ACCOUNTS,
  eth_accounts: BOING_METHODS.ACCOUNTS,
  personal_sign: BOING_METHODS.SIGN_MESSAGE,
  eth_chainId: BOING_METHODS.CHAIN_ID,
  wallet_switchEthereumChain: BOING_METHODS.SWITCH_CHAIN,
};

const PROVIDER_ERROR_CODES = {
  USER_REJECTED: 4001,
  UNAUTHORIZED: 4100,
  UNSUPPORTED_METHOD: 4200,
  UNSUPPORTED_CHAIN: 4901,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

type UnlockedState = {
  accountHex: string;
  privateKey: Uint8Array;
};

type ProviderEventMessage =
  | { type: 'BOING_PROVIDER_EVENT'; event: 'accountsChanged'; payload: { accounts: string[]; origins?: string[] } }
  | { type: 'BOING_PROVIDER_EVENT'; event: 'chainChanged'; payload: { chainId: string } }
  | { type: 'BOING_PROVIDER_EVENT'; event: 'disconnect'; payload: { origins?: string[]; code?: number; message: string } };

type PendingSignatureApproval = {
  requestId: string;
  origin: string;
  chainId: string;
  address: string;
  message: string;
  transactionDetail?: TransactionApprovalDetail;
  /** Present when approving a native transaction: sign-only vs sign+simulate+submit. */
  txPipeline?: 'sign' | 'send';
  /** `connect` = site connection request (no signing); default = signature / transaction approval. */
  kind?: 'connect' | 'sign';
  /** Resolves with the priority tip the user picked in the approval window (0 = none). */
  resolve: (r: { priorityTip: bigint }) => void;
  reject: (error: BoingProviderError) => void;
  timeoutId: number;
  windowId?: number;
  tipPlan?: TipPlan;
};

type ApprovalRecord = Pick<
  PendingSignatureApproval,
  'requestId' | 'origin' | 'chainId' | 'address' | 'message' | 'transactionDetail' | 'txPipeline' | 'kind'
> & { tipPlan?: TipPlanWire };

/** Extra fields on provider errors (simulation hints, node forward). Aligned with RPC-API-SPEC / BOING-RPC-ERROR-CODES-FOR-DAPPS. */
type BoingProviderErrorData = {
  boingCode: string;
  /** Original node JSON-RPC error when `boingCode === 'BOING_NODE_JSONRPC'`. */
  rpc?: { code: number; message: string; data?: unknown };
  /** From `boing_simulateTransaction` when execution fails — dApp can merge into next tx `access_list`. */
  suggested_access_list?: { read: string[]; write: string[] };
  access_list_covers_suggestion?: boolean;
  /** Set when the wallet already retried with the suggested access list merged in. */
  access_list_auto_merged?: boolean;
};

/** Serialized on the wire to dApps (`window.boing.request`). */
type ProviderErrorPayload = {
  code: number;
  message: string;
  data: BoingProviderErrorData;
};

class BoingProviderError extends Error {
  code: number;
  data: BoingProviderErrorData;

  constructor(
    code: number,
    boingCode: string,
    message: string,
    extras?: Partial<Omit<BoingProviderErrorData, 'boingCode'>>
  ) {
    super(message);
    this.code = code;
    this.data = { boingCode, ...extras };
    this.name = 'BoingProviderError';
  }
}

/** Thrown when a request is queued for after-unlock; listener must not call sendResponse. */
class QueuedForUnlock extends Error {
  constructor() {
    super('Queued for unlock');
    this.name = 'QueuedForUnlock';
  }
}

let unlocked: UnlockedState | null = null;
let nextApprovalId = 1;
let unlockWindowId: number | null = null;
const pendingUnlockQueue: PendingUnlockItem[] = [];

const pendingSignatureApprovals = new Map<string, PendingSignatureApproval>();
const approvalRequestIdsByWindowId = new Map<number, string>();

function providerError(
  code: number,
  boingCode: string,
  message: string,
  extras?: Partial<Omit<BoingProviderErrorData, 'boingCode'>>
): BoingProviderError {
  return new BoingProviderError(code, boingCode, message, extras);
}

function persistUnlockedSession(state: UnlockedState | null): Promise<void> {
  return new Promise((resolve) => {
    if (!chrome.storage.session) {
      resolve();
      return;
    }
    if (!state) {
      chrome.storage.session.remove([STORAGE_KEY_UNLOCKED_SESSION], () => resolve());
      return;
    }
    chrome.storage.session.set(
      {
        [STORAGE_KEY_UNLOCKED_SESSION]: {
          accountHex: state.accountHex,
          privateKey: Array.from(state.privateKey),
        },
      },
      () => resolve()
    );
  });
}

async function loadUnlockedState(): Promise<UnlockedState | null> {
  if (unlocked) return unlocked;
  if (!chrome.storage.session) return null;

  return new Promise((resolve) => {
    chrome.storage.session.get([STORAGE_KEY_UNLOCKED_SESSION], (result) => {
      const raw = result[STORAGE_KEY_UNLOCKED_SESSION] as { accountHex?: unknown; privateKey?: unknown } | undefined;
      if (
        raw &&
        typeof raw === 'object' &&
        typeof raw.accountHex === 'string' &&
        Array.isArray(raw.privateKey) &&
        raw.privateKey.length === 32
      ) {
        unlocked = {
          accountHex: raw.accountHex.replace(/^0x/i, '').toLowerCase(),
          privateKey: new Uint8Array(raw.privateKey),
        };
        resolve(unlocked);
        return;
      }
      resolve(null);
    });
  });
}

// --- Auto-lock: the unlocked key expires after N idle minutes (setting in the popup; 0 = never).
const STORAGE_KEY_LAST_ACTIVITY = 'boing_last_activity';
let lastActivityAt = Date.now();
let lastActivityPersistedAt = 0;

function touchActivity(): void {
  lastActivityAt = Date.now();
  if (!chrome.storage.session || lastActivityAt - lastActivityPersistedAt < 5_000) return;
  lastActivityPersistedAt = lastActivityAt;
  chrome.storage.session.set({ [STORAGE_KEY_LAST_ACTIVITY]: lastActivityAt }, () => void chrome.runtime.lastError);
}

function readAutoLockMinutes(): Promise<number> {
  return new Promise((resolve) => {
    chrome.storage.local.get([STORAGE_KEY_AUTO_LOCK_MINUTES], (result) =>
      resolve(normalizeAutoLockMinutes(result?.[STORAGE_KEY_AUTO_LOCK_MINUTES]))
    );
  });
}

function readPersistedActivity(): Promise<number | null> {
  return new Promise((resolve) => {
    if (!chrome.storage.session) return resolve(null);
    chrome.storage.session.get([STORAGE_KEY_LAST_ACTIVITY], (result) => {
      const v = result?.[STORAGE_KEY_LAST_ACTIVITY];
      resolve(typeof v === 'number' ? v : null);
    });
  });
}

async function getUnlockedState(): Promise<UnlockedState | null> {
  const wasInMemory = unlocked !== null;
  const state = await loadUnlockedState();
  if (!state) return null;
  if (!wasInMemory) {
    // Service worker restarted: recover the last-activity time from session storage.
    const persisted = await readPersistedActivity();
    if (persisted != null) lastActivityAt = persisted;
  }
  const minutes = await readAutoLockMinutes();
  if (isSessionExpired(lastActivityAt, Date.now(), minutes)) {
    await lockWalletNow('Wallet auto-locked after inactivity.');
    return null;
  }
  return state;
}

async function lockWalletNow(message = 'Wallet locked in Boing Express.'): Promise<void> {
  unlocked = null;
  putBlobSessionsByOrigin.clear();
  await persistUnlockedSession(null);
  const origins = await getConnectedSites();
  if (origins.length > 0) {
    broadcastProviderEvent({ type: 'BOING_PROVIDER_EVENT', event: 'accountsChanged', payload: { accounts: [], origins } });
    broadcastProviderEvent({
      type: 'BOING_PROVIDER_EVENT',
      event: 'disconnect',
      payload: { origins, code: PROVIDER_ERROR_CODES.UNAUTHORIZED, message },
    });
  }
}

/** One in-flight connect prompt per origin; a site spamming requestAccounts gets one window, not many. */
const pendingConnectApprovals = new Map<string, Promise<void>>();

async function ensureSiteConnected(origin: string, address: string): Promise<void> {
  if (!origin) {
    throw providerError(PROVIDER_ERROR_CODES.UNAUTHORIZED, 'BOING_UNKNOWN_ORIGIN', 'Could not determine which site is asking to connect.');
  }
  if ((await getConnectedSites()).includes(origin)) return;
  let inflight = pendingConnectApprovals.get(origin);
  if (!inflight) {
    inflight = (async () => {
      const chainId = chainIdForNetwork(await getSelectedNetworkId());
      await requestSignatureApproval({
        origin,
        chainId,
        address,
        message: 'Connect this site to your wallet.',
        kind: 'connect',
      });
      await addConnectedSite(origin);
    })().finally(() => pendingConnectApprovals.delete(origin));
    pendingConnectApprovals.set(origin, inflight);
  }
  await inflight;
}

function serializeProviderError(error: unknown): ProviderErrorPayload {
  if (error instanceof RpcClientError && error.code !== undefined) {
    return {
      code: error.code,
      message: error.message,
      data: {
        boingCode: 'BOING_NODE_JSONRPC',
        rpc: {
          code: error.code,
          message: error.message,
          data: error.data,
        },
      },
    };
  }
  if (error instanceof BoingProviderError) {
    return { code: error.code, message: error.message, data: error.data };
  }
  if (error instanceof Error) {
    return {
      code: PROVIDER_ERROR_CODES.INTERNAL_ERROR,
      message: error.message,
      data: { boingCode: 'BOING_INTERNAL_ERROR' },
    };
  }
  return {
    code: PROVIDER_ERROR_CODES.INTERNAL_ERROR,
    message: 'Internal wallet error.',
    data: { boingCode: 'BOING_INTERNAL_ERROR' },
  };
}

function getAddressHexFromStorage(): Promise<string | null> {
  return new Promise((resolve) => {
    chrome.storage.local.get([STORAGE_KEY_WALLET], (result) => {
      try {
        const raw = result[STORAGE_KEY_WALLET];
        if (!raw || typeof raw !== 'string') {
          resolve(null);
          return;
        }
        const vault = parseVaultFromStoredJson(raw);
        resolve(getActiveAddressHex(vault));
      } catch {
        resolve(null);
      }
    });
  });
}

function getConnectedSites(): Promise<string[]> {
  return new Promise((resolve) => {
    chrome.storage.local.get([STORAGE_KEY_CONNECTED_SITES], (result) => {
      try {
        const raw = result[STORAGE_KEY_CONNECTED_SITES];
        if (!raw) {
          resolve([]);
          return;
        }
        const parsed = JSON.parse(raw as string) as unknown;
        resolve(Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string') : []);
      } catch {
        resolve([]);
      }
    });
  });
}

function setConnectedSites(origins: string[]): Promise<void> {
  return new Promise((resolve) => {
    chrome.storage.local.set({ [STORAGE_KEY_CONNECTED_SITES]: JSON.stringify(origins) }, resolve);
  });
}

async function addConnectedSite(origin: string): Promise<void> {
  const sites = await getConnectedSites();
  if (!sites.includes(origin)) {
    await setConnectedSites([...sites, origin]);
  }
}

function getSelectedNetworkId(): Promise<string> {
  return new Promise((resolve) => {
    chrome.storage.local.get([STORAGE_KEY_NETWORK], (result) => {
      const value = result[STORAGE_KEY_NETWORK];
      resolve(normalizeBoingNetworkId(typeof value === 'string' ? value : DEFAULT_NETWORK_ID));
    });
  });
}

function chainIdForNetwork(networkId: string): string {
  return networkId === BOING_MAINNET_NETWORK_ID ? BOING_MAINNET_CHAIN_ID : BOING_TESTNET_CHAIN_ID;
}

function hexToBytes(hex: string): Uint8Array {
  const normalized = hex.replace(/^0x/i, '');
  if (normalized.length % 2 !== 0) {
    throw providerError(PROVIDER_ERROR_CODES.INVALID_PARAMS, 'BOING_INVALID_HEX', 'Invalid hex length.');
  }
  const out = new Uint8Array(normalized.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(normalized.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/** Refuse messages laid out like a transaction preimage for the signer (see src/boing/messageSigning.ts). */
function assertNotTransactionPreimage(messageParam: unknown, signerHex: string): void {
  const bytes = messageToBytes(messageParam);
  if (looksLikeTransactionPreimage(bytes, accountIdFromHex(signerHex))) {
    throw providerError(PROVIDER_ERROR_CODES.INVALID_PARAMS, 'BOING_MESSAGE_LOOKS_LIKE_TX', TX_PREIMAGE_MESSAGE_REFUSED);
  }
}

function messageToBytes(message: unknown): Uint8Array {
  if (typeof message !== 'string') {
    throw providerError(
      PROVIDER_ERROR_CODES.INVALID_PARAMS,
      'BOING_INVALID_MESSAGE',
      'boing_signMessage requires a UTF-8 string or 0x-prefixed hex string.'
    );
  }
  const trimmed = message.trim();
  if (trimmed.startsWith('0x') && /^0x[0-9a-fA-F]+$/.test(trimmed) && trimmed.length > 2) {
    return hexToBytes(trimmed);
  }
  return new TextEncoder().encode(message);
}

function normalizeAddress(hex: string): string {
  const normalized = hex.replace(/^0x/i, '').toLowerCase();
  if (normalized.length !== 64 || !/^[0-9a-f]+$/.test(normalized)) {
    throw providerError(PROVIDER_ERROR_CODES.INVALID_PARAMS, 'BOING_ADDRESS_MISMATCH', 'Address must be 0x + 64 hex characters.');
  }
  return '0x' + normalized;
}

function normalizeCalldataHexForRpc(hex: string): string {
  const raw = String(hex).trim();
  const body = raw.replace(/^0x/i, '');
  if (!/^[0-9a-f]*$/i.test(body)) {
    throw providerError(
      PROVIDER_ERROR_CODES.INVALID_PARAMS,
      'BOING_INVALID_CALLDATA',
      'calldata must be hex-encoded bytes (optional 0x prefix).'
    );
  }
  if (body.length % 2 !== 0) {
    throw providerError(
      PROVIDER_ERROR_CODES.INVALID_PARAMS,
      'BOING_INVALID_CALLDATA',
      'calldata hex must have an even number of characters.'
    );
  }
  return body.length === 0 ? '0x' : '0x' + body.toLowerCase();
}

async function rpcUrlForSelectedNetwork(): Promise<string> {
  const networkId = await getSelectedNetworkId();
  if (networkId === BOING_MAINNET_NETWORK_ID && isBoingMainnetConfigured()) {
    return BOING_MAINNET_RPC;
  }
  return getEffectiveExtensionTestnetRpc();
}

async function signOrSendBoingTransaction(
  method: string,
  params: unknown[],
  origin: string,
  unlockedState: UnlockedState,
  addressHex: string
): Promise<unknown> {
  const connectedOrigins = await getConnectedSites();
  if (!connectedOrigins.includes(origin)) {
    throw providerError(
      PROVIDER_ERROR_CODES.UNAUTHORIZED,
      'BOING_ORIGIN_NOT_CONNECTED',
      'Origin is not connected. Call boing_requestAccounts first.'
    );
  }
  const txReq = params[0];
  if (txReq == null || typeof txReq !== 'object') {
    throw providerError(
      PROVIDER_ERROR_CODES.INVALID_PARAMS,
      'BOING_INVALID_TX',
      'Pass one argument: a transaction object (type: transfer | bond | unbond | claim_unbond | qa_pool_vote | contract_call | contract_deploy_purpose | contract_deploy_meta | …). Deployments must declare a valid purpose_category (protocol QA). QA votes use type qa_pool_vote with subject (pending deploy tx hash) and vote allow|reject|abstain.'
    );
  }

  const normalizedAddr = normalizeAddress(addressHex.startsWith('0x') ? addressHex : '0x' + addressHex);
  assertFromMatchesSender(txReq, normalizedAddr.slice(2));

  const sender = accountIdFromHex(normalizedAddr);
  const rpcUrl = await rpcUrlForSelectedNetwork();
  const hexForRpc = normalizedAddr;

  const req = txReq as Record<string, unknown>;
  const hasExplicitNonce =
    Object.prototype.hasOwnProperty.call(req, 'nonce') &&
    req.nonce !== undefined &&
    req.nonce !== null &&
    String(req.nonce).trim() !== '';

  let nonceDefault = 0n;
  if (!hasExplicitNonce) {
    try {
      const acc = await getAccount(rpcUrl, hexForRpc);
      nonceDefault = BigInt(acc.nonce);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw providerError(PROVIDER_ERROR_CODES.INTERNAL_ERROR, 'BOING_RPC_NONCE', `Couldn't reach the Boing network to prepare this transaction (account nonce lookup failed). Check your connection or switch RPC in Boing Express, then try again. Details: ${msg}`);
    }
  }

  let tx = transactionFromDappJson(txReq, sender, nonceDefault);
  const networkId = await getSelectedNetworkId();
  const chainId = chainIdForNetwork(networkId);

  // Native amounts as BOING: decimals of the block this tx lands in (18 = base units) + simulated fee.
  const amountCtx = await approvalAmountContext(rpcUrl, tx, unlockedState.privateKey);

  const tipPlan = await planTip(rpcUrl, tx, amountCtx);

  const putBlobBytes = putBlobDataByteLengthFromDappTx(txReq);
  const session = putBlobSessionsByOrigin.get(origin);
  const sessionOk =
    putBlobBytes != null &&
    isPutBlobSessionActive(session, origin, normalizedAddr) &&
    putBlobBytes <= (session?.maxBytesPerBlob ?? 0);

  if (sessionOk && session && putBlobBytes != null) {
    try {
      const next = consumePutBlobSession(session, putBlobBytes);
      putBlobSessionsByOrigin.set(origin, next);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw providerError(
        PROVIDER_ERROR_CODES.USER_REJECTED,
        'BOING_PUT_BLOB_SESSION_EXHAUSTED',
        msg
      );
    }
    // One prior `boing_requestPutBlobSession` approval covers this PutBlob — no per-file popup.
  } else {
    const displayHint = dappDisplayHintFromJson(txReq);
    // Multisig propose/approve: show what the proposal does from chain state, or refuse.
    let multisig;
    try {
      multisig = await multisigPromptContext(rpcUrl, tx);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      throw providerError(PROVIDER_ERROR_CODES.INVALID_PARAMS, 'BOING_MULTISIG_UNVERIFIED', msg);
    }
    const promptOpts = { display: displayHint, multisig };
    const approved = await requestSignatureApproval({
      origin,
      chainId,
      address: normalizedAddr,
      message: transactionSummary(tx, amountCtx, promptOpts),
      transactionDetail: buildTransactionApprovalDetail(tx, amountCtx, promptOpts),
      txPipeline: method === BOING_METHODS.SEND_TRANSACTION ? 'send' : 'sign',
      tipPlan,
    });
    // The user may have picked a speed in the approval window; a tip the dApp set itself always wins.
    tx = applyChosenTip(tx, tipPlan, approved.priorityTip);
  }

  // Security fix #2: chain-bound (v2) signature for the selected network's chain id.
  const signingChainId = await signingChainIdForRpc(rpcUrl);
  const signedHexNoPrefix = await buildSignedTransactionHex(tx, unlockedState.privateKey, signingChainId);
  const rpcHex = signedHexNoPrefix.startsWith('0x') ? signedHexNoPrefix : `0x${signedHexNoPrefix}`;

  const isSend = method === BOING_METHODS.SEND_TRANSACTION;
  if (!isSend) {
    return rpcHex;
  }

    try {
      let submitHex = rpcHex;
      let workingTx = tx;
      try {
        const runSim = async (hex: string) =>
          (await simulateTransaction(rpcUrl, hex)) as {
            success?: boolean;
            error?: string;
            suggested_access_list?: { read: string[]; write: string[] };
            access_list_covers_suggestion?: boolean;
          };

        let sim = await runSim(submitHex);
        if (sim && typeof sim === 'object' && sim.success === false) {
          const suggested = sim.suggested_access_list;
          const covers = sim.access_list_covers_suggestion;
          const canRetry =
            covers === false &&
            suggested &&
            ((suggested.read?.length ?? 0) > 0 || (suggested.write?.length ?? 0) > 0);

          if (canRetry) {
            workingTx = {
              ...workingTx,
              access_list: mergeSuggestedAccessListHex(workingTx.access_list, suggested),
            };
            const retriedNoPrefix = await buildSignedTransactionHex(workingTx, unlockedState.privateKey, signingChainId);
            submitHex = retriedNoPrefix.startsWith('0x') ? retriedNoPrefix : `0x${retriedNoPrefix}`;
            sim = await runSim(submitHex);
          }

          if (sim && typeof sim === 'object' && sim.success === false) {
            throw providerError(
              PROVIDER_ERROR_CODES.INTERNAL_ERROR,
              'BOING_SIMULATION_FAILED',
              sim.error ?? 'Simulation reported failure.',
              {
                suggested_access_list: sim.suggested_access_list,
                access_list_covers_suggestion: sim.access_list_covers_suggestion,
                access_list_auto_merged: Boolean(canRetry),
              }
            );
          }
        }
      } catch (e) {
        if (e instanceof BoingProviderError) throw e;
        if (e instanceof RpcClientError) throw e;
        const msg = e instanceof Error ? e.message : String(e);
        const notFound = msg.includes('Method not found') || msg.includes('-32601');
        if (!notFound) {
          throw providerError(PROVIDER_ERROR_CODES.INTERNAL_ERROR, 'BOING_SIMULATION_ERROR', msg);
        }
      }

    // Submit. The node's own tx_id is authoritative (old nodes answered "ok": derive it locally).
    // dApps still receive the node's raw rejection (`error.data.reason`) for anything we do not handle here.
    const derivedId = () => transactionIdFromTransaction(workingTx);
    const asResult = (answer: { txId?: string; ack: string }, extra: Record<string, unknown> = {}) => {
      const id = answer.txId ?? derivedId();
      return { tx_hash: id, tx_id: id, ...extra };
    };
    let answer: { txId?: string; ack: string };
    try {
      answer = await submitTransactionDetailed(rpcUrl, submitHex);
    } catch (submitErr) {
      const rej = rejectionFromError(submitErr);
      if (rej?.reason === 'already_in_mempool') {
        // Same bytes already pending: report the pending id as success.
        maybeWatchMintBatchFromTx(workingTx, networkId);
        const pending = rej.txHash && /^0x[0-9a-fA-F]{64}$/.test(rej.txHash) ? rej.txHash.toLowerCase() : derivedId();
        return { tx_hash: pending, tx_id: pending, already_pending: true };
      }
      if (rej?.reason === 'stale_nonce' && workingTx.payload.kind === 'multisig_create') {
        // The approval showed the multisig id for this nonce; a re-sign would create a different
        // account, and anything sent to the id the user saw would be lost. Let the dApp ask again.
        throw providerError(
          PROVIDER_ERROR_CODES.INTERNAL_ERROR,
          'BOING_MULTISIG_NONCE_CHANGED',
          'Another transaction from this account landed first, so the multisig address in the approval is no longer valid. Send the request again to see the new address.'
        );
      }
      if (rej?.reason === 'stale_nonce' && !hasExplicitNonce) {
        // Another tx from this account landed first: refetch the nonce, re-sign once, resubmit.
        const acc = await getAccount(rpcUrl, hexForRpc);
        const fresh = BigInt(acc.nonce);
        if (fresh === workingTx.nonce) throw submitErr;
        workingTx = { ...workingTx, nonce: fresh };
        const reSigned = await buildSignedTransactionHex(workingTx, unlockedState.privateKey, signingChainId);
        submitHex = reSigned.startsWith('0x') ? reSigned : `0x${reSigned}`;
        try {
          answer = await submitTransactionDetailed(rpcUrl, submitHex);
        } catch (retryErr) {
          const again = rejectionFromError(retryErr);
          if (again?.reason === 'already_in_mempool') {
            const pending = again.txHash && /^0x[0-9a-fA-F]{64}$/.test(again.txHash) ? again.txHash.toLowerCase() : derivedId();
            return { tx_hash: pending, tx_id: pending, already_pending: true, nonce_retried: true };
          }
          throw retryErr;
        }
        maybeWatchMintBatchFromTx(workingTx, networkId);
        return asResult(answer, { nonce_retried: true });
      }
      throw submitErr;
    }
    maybeWatchMintBatchFromTx(workingTx, networkId);
    return asResult(answer);
  } catch (e) {
    if (e instanceof BoingProviderError) throw e;
    if (e instanceof RpcClientError) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    throw providerError(PROVIDER_ERROR_CODES.INTERNAL_ERROR, 'BOING_SUBMIT_FAILED', msg);
  }
}

function maybeWatchMintBatchFromTx(tx: {
  payload: { kind: string; contract?: Uint8Array; calldata?: Uint8Array };
}, networkId: string): void {
  if (tx.payload.kind !== 'contract_call' || !tx.payload.contract || !tx.payload.calldata) return;
  const mint = describeReferenceMintBatchCalldata(tx.payload.calldata);
  if (!mint || mint.tokenIds.length === 0) return;
  const collectionHex = accountIdToHex(tx.payload.contract);
  const toHex = accountIdToHex(mint.to);
  void addNftWatchEntries(
    toHex,
    networkId,
    mint.tokenIds.map((tokenIdHex) => ({ collectionHex, tokenIdHex }))
  );
}

function broadcastProviderEvent(message: ProviderEventMessage): void {
  try {
    chrome.runtime.sendMessage(message, () => {
      void chrome.runtime.lastError;
    });
  } catch {
    // Ignore broadcast failures when no extension contexts are listening.
  }
}

function toApprovalRecord(pending: PendingSignatureApproval): ApprovalRecord {
  return {
    requestId: pending.requestId,
    origin: pending.origin,
    chainId: pending.chainId,
    address: pending.address,
    message: pending.message,
    transactionDetail: pending.transactionDetail,
    txPipeline: pending.txPipeline,
    kind: pending.kind,
    ...(pending.tipPlan ? { tipPlan: tipPlanToWire(pending.tipPlan) } : {}),
  };
}

function clearPendingApproval(requestId: string): PendingSignatureApproval | null {
  const pending = pendingSignatureApprovals.get(requestId);
  if (!pending) return null;
  pendingSignatureApprovals.delete(requestId);
  clearTimeout(pending.timeoutId);
  if (pending.windowId != null) {
    approvalRequestIdsByWindowId.delete(pending.windowId);
  }
  return pending;
}

function rejectPendingApproval(requestId: string, error: BoingProviderError): void {
  const pending = clearPendingApproval(requestId);
  if (!pending) return;
  if (pending.windowId != null) {
    chrome.windows.remove(pending.windowId, () => {
      void chrome.runtime.lastError;
    });
  }
  pending.reject(error);
}

function rejectAllPendingSignatureApprovals(error: BoingProviderError): void {
  for (const requestId of [...pendingSignatureApprovals.keys()]) {
    rejectPendingApproval(requestId, error);
  }
}

function rejectPendingUnlockItem(item: PendingUnlockItem, error: BoingProviderError): void {
  clearTimeout(item.timeoutId);
  try {
    item.sendResponse({
      type: 'BOING_PROVIDER_RESPONSE',
      id: item.id,
      result: undefined,
      error: serializeProviderError(error),
    });
  } catch {
    // sendResponse may be invalid if context disconnected
  }
}

function rejectAllPendingUnlockRequests(reason: BoingProviderError): void {
  while (pendingUnlockQueue.length > 0) {
    const item = pendingUnlockQueue.shift();
    if (item) rejectPendingUnlockItem(item, reason);
  }
  unlockWindowId = null;
}

function openUnlockWindow(pendingAction?: 'connect' | 'sign'): void {
  if (unlockWindowId != null) return;
  const qs = pendingAction
    ? `?surface=window&pending=${pendingAction}`
    : '?surface=window';
  chrome.windows.create(
    {
      url: chrome.runtime.getURL('popup.html' + qs),
      type: 'popup',
      width: POPUP_WINDOW_WIDTH,
      height: POPUP_WINDOW_HEIGHT,
    },
    (createdWindow) => {
      if (createdWindow?.id != null) {
        unlockWindowId = createdWindow.id;
      }
    }
  );
}

async function processPendingUnlockQueue(): Promise<void> {
  const addressHex = await getAddressHexFromStorage();
  const account = addressHex ? (addressHex.startsWith('0x') ? addressHex : '0x' + addressHex) : null;
  const unlockedState = await getUnlockedState();

  while (pendingUnlockQueue.length > 0 && unlockedState) {
    const item = pendingUnlockQueue.shift();
    if (!item) break;

    clearTimeout(item.timeoutId);

    const sendResp = (result: unknown, error?: ProviderErrorPayload) => {
      try {
        item.sendResponse({
          type: 'BOING_PROVIDER_RESPONSE',
          id: item.id,
          result: error ? undefined : result,
          error,
        });
      } catch {
        // ignore
      }
    };

    if (item.method === BOING_METHODS.REQUEST_ACCOUNTS || (METHOD_ALIASES[item.method] === BOING_METHODS.REQUEST_ACCOUNTS)) {
      if (!account) {
        sendResp(undefined, serializeProviderError(providerError(PROVIDER_ERROR_CODES.UNAUTHORIZED, 'BOING_NO_WALLET', 'No wallet found.')));
      } else {
        try {
          await ensureSiteConnected(item.origin, account);
        } catch (err) {
          sendResp(undefined, serializeProviderError(err));
          continue;
        }
        broadcastProviderEvent({
          type: 'BOING_PROVIDER_EVENT',
          event: 'accountsChanged',
          payload: { accounts: [account], origins: [item.origin] },
        });
        sendResp([account]);
      }
      continue;
    }

    if (item.method === BOING_METHODS.SIGN_MESSAGE || METHOD_ALIASES[item.method] === BOING_METHODS.SIGN_MESSAGE) {
      const messageParam = item.params[0];
      const requestedAddress = item.params[1];
      try {
        if (messageParam === undefined || messageParam === null) {
          sendResp(undefined, serializeProviderError(providerError(PROVIDER_ERROR_CODES.INVALID_PARAMS, 'BOING_INVALID_MESSAGE', 'boing_signMessage requires a message string.')));
          continue;
        }
        if (!addressHex) {
          sendResp(undefined, serializeProviderError(providerError(PROVIDER_ERROR_CODES.UNAUTHORIZED, 'BOING_NO_WALLET', 'No wallet found.')));
          continue;
        }
        const activeAddress = normalizeAddress(addressHex);
        const requested = requestedAddress != null ? normalizeAddress(String(requestedAddress)) : activeAddress;
        if (requested !== activeAddress) {
          sendResp(undefined, serializeProviderError(providerError(PROVIDER_ERROR_CODES.INVALID_PARAMS, 'BOING_ADDRESS_MISMATCH', 'Requested address does not match the active wallet account.')));
          continue;
        }
        const networkId = await getSelectedNetworkId();
        const chainId = chainIdForNetwork(networkId);
        const message = typeof messageParam === 'string' ? messageParam : String(messageParam);
        assertNotTransactionPreimage(messageParam, unlockedState.accountHex);
        await requestSignatureApproval({
          origin: item.origin,
          chainId,
          address: activeAddress,
          message,
        });
        const messageBytes = messageToBytes(messageParam);
        const signature = await signMessage(messageBytes, unlockedState.privateKey);
        sendResp(signature);
      } catch (err) {
        sendResp(undefined, serializeProviderError(err instanceof BoingProviderError ? err : providerError(PROVIDER_ERROR_CODES.INTERNAL_ERROR, 'BOING_INTERNAL_ERROR', err instanceof Error ? err.message : 'Sign failed.')));
      }
      continue;
    }

    if (item.method === BOING_METHODS.SIGN_TRANSACTION || item.method === BOING_METHODS.SEND_TRANSACTION) {
      try {
        if (!addressHex) {
          sendResp(undefined, serializeProviderError(providerError(PROVIDER_ERROR_CODES.UNAUTHORIZED, 'BOING_NO_WALLET', 'No wallet found.')));
          continue;
        }
        const result = await signOrSendBoingTransaction(
          item.method,
          item.params,
          item.origin,
          unlockedState,
          addressHex
        );
        sendResp(result);
      } catch (err) {
        sendResp(
          undefined,
          serializeProviderError(
            err instanceof BoingProviderError || err instanceof RpcClientError
              ? err
              : providerError(
                  PROVIDER_ERROR_CODES.INTERNAL_ERROR,
                  'BOING_INTERNAL_ERROR',
                  err instanceof Error ? err.message : 'Transaction failed.'
                )
          )
        );
      }
      continue;
    }
  }
}

/** `priorityTip` from the approval page: a decimal string of base units; anything else means no tip. Range is enforced by `applyChosenTip`. */
function chosenTipFromMessage(raw: unknown): bigint {
  return typeof raw === 'string' && /^\d{1,39}$/.test(raw) ? BigInt(raw) : 0n;
}

function resolvePendingApproval(requestId: string, priorityTip: bigint = 0n): void {
  const pending = clearPendingApproval(requestId);
  if (!pending) return;
  if (pending.windowId != null) {
    chrome.windows.remove(pending.windowId, () => {
      void chrome.runtime.lastError;
    });
  }
  pending.resolve({ priorityTip });
}

async function requestSignatureApproval(data: {
  origin: string;
  chainId: string;
  address: string;
  message: string;
  transactionDetail?: TransactionApprovalDetail;
  txPipeline?: 'sign' | 'send';
  kind?: 'connect' | 'sign';
  tipPlan?: TipPlan;
}): Promise<{ priorityTip: bigint }> {
  const requestId = `sign-${Date.now()}-${nextApprovalId++}`;
  return new Promise((resolve, reject) => {
    const timeoutId = setTimeout(() => {
      rejectPendingApproval(
        requestId,
        providerError(PROVIDER_ERROR_CODES.USER_REJECTED, 'BOING_SIGNATURE_APPROVAL_TIMEOUT', 'Signature approval timed out.')
      );
    }, APPROVAL_TIMEOUT_MS) as unknown as number;

    pendingSignatureApprovals.set(requestId, {
      requestId,
      origin: data.origin,
      chainId: data.chainId,
      address: data.address,
      message: data.message,
      transactionDetail: data.transactionDetail,
      txPipeline: data.txPipeline,
      kind: data.kind,
      tipPlan: data.tipPlan,
      resolve,
      reject,
      timeoutId,
    });

    chrome.windows.create(
      {
        url: chrome.runtime.getURL(`approval.html?requestId=${encodeURIComponent(requestId)}`),
        type: 'popup',
        width: APPROVAL_WINDOW_WIDTH,
        height: APPROVAL_WINDOW_HEIGHT,
      },
      (createdWindow) => {
        if (chrome.runtime.lastError || !createdWindow?.id) {
          rejectPendingApproval(
            requestId,
            providerError(
              PROVIDER_ERROR_CODES.INTERNAL_ERROR,
              'BOING_APPROVAL_UI_UNAVAILABLE',
              'Unable to open the signature approval window.'
            )
          );
          return;
        }
        const pending = pendingSignatureApprovals.get(requestId);
        if (!pending) return;
        pending.windowId = createdWindow.id;
        approvalRequestIdsByWindowId.set(createdWindow.id, requestId);
      }
    );
  });
}

chrome.windows.onRemoved.addListener((windowId) => {
  if (windowId === unlockWindowId) {
    rejectAllPendingUnlockRequests(
      providerError(PROVIDER_ERROR_CODES.USER_REJECTED, 'BOING_USER_REJECTED', 'Wallet window closed. Unlock Boing Express to connect or sign.')
    );
    return;
  }
  const requestId = approvalRequestIdsByWindowId.get(windowId);
  if (!requestId) return;
  rejectPendingApproval(
    requestId,
    providerError(PROVIDER_ERROR_CODES.USER_REJECTED, 'BOING_USER_REJECTED_SIGNING', 'User rejected signing request.')
  );
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== 'local') return;

  if (changes[STORAGE_KEY_NETWORK]) {
    const newValue = changes[STORAGE_KEY_NETWORK].newValue;
    const networkId = normalizeBoingNetworkId(typeof newValue === 'string' ? newValue : DEFAULT_NETWORK_ID);
    broadcastProviderEvent({
      type: 'BOING_PROVIDER_EVENT',
      event: 'chainChanged',
      payload: { chainId: chainIdForNetwork(networkId) },
    });
  }

  if (changes[STORAGE_KEY_CONNECTED_SITES]) {
    let oldOrigins: string[] = [];
    let newOrigins: string[] = [];
    try {
      oldOrigins = changes[STORAGE_KEY_CONNECTED_SITES].oldValue ? JSON.parse(changes[STORAGE_KEY_CONNECTED_SITES].oldValue as string) : [];
      newOrigins = changes[STORAGE_KEY_CONNECTED_SITES].newValue ? JSON.parse(changes[STORAGE_KEY_CONNECTED_SITES].newValue as string) : [];
    } catch {
      oldOrigins = [];
      newOrigins = [];
    }
    const removedOrigins = oldOrigins.filter((origin) => !newOrigins.includes(origin));
    if (removedOrigins.length > 0) {
      broadcastProviderEvent({
        type: 'BOING_PROVIDER_EVENT',
        event: 'accountsChanged',
        payload: { accounts: [], origins: removedOrigins },
      });
      broadcastProviderEvent({
        type: 'BOING_PROVIDER_EVENT',
        event: 'disconnect',
        payload: { origins: removedOrigins, code: PROVIDER_ERROR_CODES.UNAUTHORIZED, message: 'Site disconnected in Boing Express.' },
      });
    }
  }
});

chrome.runtime.onInstalled.addListener(() => {
  void refreshExtensionBoingMetaIfStale();
});
chrome.runtime.onStartup.addListener(() => {
  void refreshExtensionBoingMetaIfStale();
});
void refreshExtensionBoingMetaIfStale();

chrome.runtime.onMessage.addListener((message: unknown, _sender, sendResponse) => {
  if (!message || typeof message !== 'object' || !('type' in message)) {
    sendResponse(undefined);
    return true;
  }

  const msg = message as { type: string; [key: string]: unknown };

  // Only this extension's own pages may drive the wallet; web pages (via the content script) may only
  // forward dApp provider requests, and their origin is taken from the browser-supplied sender.
  const fromExtensionPage = isExtensionPageSender(_sender, chrome.runtime.id, chrome.runtime.getURL(''));
  if (!fromExtensionPage && msg.type !== 'BOING_PROVIDER_REQUEST') {
    sendResponse(undefined);
    return true;
  }

  if (msg.type === 'WALLET_ACTIVITY') {
    touchActivity();
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'BOING_REFRESH_NETWORK_META') {
    const force = msg.force === true;
    void (async () => {
      try {
        if (force) await refreshExtensionBoingMetaForce();
        else await refreshExtensionBoingMetaIfStale();
        sendResponse({ ok: true });
      } catch {
        sendResponse({ ok: false });
      }
    })();
    return true;
  }

  if (msg.type === 'WALLET_UNLOCK') {
    const accountHex = typeof msg.accountHex === 'string' ? msg.accountHex : null;
    const privateKey = Array.isArray(msg.privateKey) ? msg.privateKey : null;
    if (accountHex && privateKey && privateKey.length === 32) {
      unlocked = {
        accountHex: accountHex.replace(/^0x/i, '').toLowerCase(),
        privateKey: new Uint8Array(privateKey),
      };
      persistUnlockedSession(unlocked).then(() => getConnectedSites()).then((origins) => {
        if (origins.length > 0) {
          broadcastProviderEvent({
            type: 'BOING_PROVIDER_EVENT',
            event: 'accountsChanged',
            payload: { accounts: ['0x' + unlocked!.accountHex], origins },
          });
        }
      });
      touchActivity();
      unlockWindowId = null;
      processPendingUnlockQueue();
    }
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'WALLET_LOCK') {
    void lockWalletNow();
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'BOING_ACTIVE_ACCOUNT_CHANGED') {
    unlocked = null;
    putBlobSessionsByOrigin.clear();
    void persistUnlockedSession(null);
    const switchErr = providerError(
      PROVIDER_ERROR_CODES.UNAUTHORIZED,
      'BOING_ACCOUNT_SWITCHED',
      'Active account changed. Unlock Boing Express again.'
    );
    rejectAllPendingUnlockRequests(switchErr);
    rejectAllPendingSignatureApprovals(switchErr);
    void getConnectedSites().then((origins) => {
      if (origins.length > 0) {
        broadcastProviderEvent({
          type: 'BOING_PROVIDER_EVENT',
          event: 'accountsChanged',
          payload: { accounts: [], origins },
        });
        broadcastProviderEvent({
          type: 'BOING_PROVIDER_EVENT',
          event: 'disconnect',
          payload: {
            origins,
            code: PROVIDER_ERROR_CODES.UNAUTHORIZED,
            message: 'Active account changed in Boing Express. Connect again after unlock.',
          },
        });
      }
    });
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'GET_SESSION_RESTORE') {
    getUnlockedState().then((state) => {
      if (state && state.accountHex && state.privateKey && state.privateKey.length === 32) {
        touchActivity();
        sendResponse({
          unlocked: true,
          accountHex: state.accountHex,
          privateKey: Array.from(state.privateKey),
        });
      } else {
        sendResponse({ unlocked: false });
      }
    });
    return true;
  }

  if (msg.type === 'GET_SIGN_APPROVAL') {
    const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
    const pending = pendingSignatureApprovals.get(requestId);
    sendResponse({ ok: !!pending, approval: pending ? toApprovalRecord(pending) : null });
    return true;
  }

  if (msg.type === 'RESOLVE_SIGN_APPROVAL') {
    const requestId = typeof msg.requestId === 'string' ? msg.requestId : '';
    const approved = msg.approved === true;
    if (approved) {
      resolvePendingApproval(requestId, chosenTipFromMessage(msg.priorityTip));
    } else {
      rejectPendingApproval(
        requestId,
        providerError(PROVIDER_ERROR_CODES.USER_REJECTED, 'BOING_USER_REJECTED_SIGNING', 'User rejected signing request.')
      );
    }
    sendResponse({ ok: true });
    return true;
  }

  if (msg.type === 'BOING_PROVIDER_REQUEST') {
    const id = msg.id as number | string;
    const method = typeof msg.method === 'string' ? msg.method : '';
    const params = Array.isArray(msg.params) ? msg.params : [];
    const origin = fromExtensionPage
      ? typeof msg.origin === 'string' ? msg.origin : ''
      : originFromContentSender(_sender);
    handleProviderRequest(id, method, params, origin, sendResponse)
      .then((result) => sendResponse({ type: 'BOING_PROVIDER_RESPONSE', id, result, error: undefined }))
      .catch((error) => {
        if (error instanceof QueuedForUnlock) return;
        sendResponse({ type: 'BOING_PROVIDER_RESPONSE', id, result: undefined, error: serializeProviderError(error) });
      });
    return true;
  }

  sendResponse(undefined);
  return true;
});

async function handleProviderRequest(
  id: number | string,
  method: string,
  params: unknown[],
  origin: string,
  sendResponse: (response: object) => void
): Promise<unknown> {
  const normalizedMethod = METHOD_ALIASES[method] ?? method;
  const addressHex = await getAddressHexFromStorage();
  const connectedOrigins = await getConnectedSites();
  const isConnected = connectedOrigins.includes(origin);

  switch (normalizedMethod) {
    case BOING_METHODS.REQUEST_ACCOUNTS: {
      if (!addressHex) {
        throw providerError(
          PROVIDER_ERROR_CODES.UNAUTHORIZED,
          'BOING_NO_WALLET',
          'No wallet found. Create or import a wallet in Boing Express.'
        );
      }
      const unlockedState = await getUnlockedState();
      if (!unlockedState) {
        openUnlockWindow('connect');
        const timeoutId = setTimeout(() => {
          const idx = pendingUnlockQueue.findIndex((p) => p.id === id);
          if (idx !== -1) {
            const [item] = pendingUnlockQueue.splice(idx, 1);
            rejectPendingUnlockItem(
              item,
              providerError(PROVIDER_ERROR_CODES.USER_REJECTED, 'BOING_UNLOCK_TIMEOUT', 'Unlock timed out. Please try again.')
            );
          }
        }, PENDING_UNLOCK_TIMEOUT_MS) as unknown as number;
        pendingUnlockQueue.push({ id, method, params, origin, sendResponse, timeoutId });
        throw new QueuedForUnlock();
      }
      const account = addressHex.startsWith('0x') ? addressHex : '0x' + addressHex;
      await ensureSiteConnected(origin, account);
      touchActivity();
      broadcastProviderEvent({
        type: 'BOING_PROVIDER_EVENT',
        event: 'accountsChanged',
        payload: { accounts: [account], origins: [origin] },
      });
      return [account];
    }

    case BOING_METHODS.ACCOUNTS: {
      const unlockedState = await getUnlockedState();
      if (!unlockedState || !isConnected || !addressHex) return [];
      return [addressHex.startsWith('0x') ? addressHex : '0x' + addressHex];
    }

    case BOING_METHODS.SIGN_MESSAGE: {
      const messageParam = params[0];
      const requestedAddress = params[1];
      if (messageParam === undefined || messageParam === null) {
        throw providerError(
          PROVIDER_ERROR_CODES.INVALID_PARAMS,
          'BOING_INVALID_MESSAGE',
          'boing_signMessage requires a message string.'
        );
      }
      if (!isConnected) {
        throw providerError(
          PROVIDER_ERROR_CODES.UNAUTHORIZED,
          'BOING_ORIGIN_NOT_CONNECTED',
          'Origin is not connected. Call boing_requestAccounts first.'
        );
      }
      if (!addressHex) {
        throw providerError(
          PROVIDER_ERROR_CODES.UNAUTHORIZED,
          'BOING_NO_WALLET',
          'No wallet found. Create or import a wallet in Boing Express.'
        );
      }
      const unlockedState = await getUnlockedState();
      if (!unlockedState) {
        openUnlockWindow('sign');
        const timeoutId = setTimeout(() => {
          const idx = pendingUnlockQueue.findIndex((p) => p.id === id);
          if (idx !== -1) {
            const [item] = pendingUnlockQueue.splice(idx, 1);
            rejectPendingUnlockItem(
              item,
              providerError(PROVIDER_ERROR_CODES.USER_REJECTED, 'BOING_UNLOCK_TIMEOUT', 'Unlock timed out. Please try again.')
            );
          }
        }, PENDING_UNLOCK_TIMEOUT_MS) as unknown as number;
        pendingUnlockQueue.push({ id, method, params, origin, sendResponse, timeoutId });
        throw new QueuedForUnlock();
      }
      const activeAddress = normalizeAddress(addressHex);
      const requested = requestedAddress != null ? normalizeAddress(String(requestedAddress)) : activeAddress;
      if (requested !== activeAddress) {
        throw providerError(
          PROVIDER_ERROR_CODES.INVALID_PARAMS,
          'BOING_ADDRESS_MISMATCH',
          'Requested address does not match the active wallet account.'
        );
      }

      const networkId = await getSelectedNetworkId();
      const chainId = chainIdForNetwork(networkId);
      const message = typeof messageParam === 'string' ? messageParam : String(messageParam);
      assertNotTransactionPreimage(messageParam, unlockedState.accountHex);
      await requestSignatureApproval({
        origin,
        chainId,
        address: activeAddress,
        message,
      });

      const messageBytes = messageToBytes(messageParam);
      return await signMessage(messageBytes, unlockedState.privateKey);
    }

    case BOING_METHODS.GET_PUT_BLOB_SESSION: {
      if (!isConnected) {
        throw providerError(
          PROVIDER_ERROR_CODES.UNAUTHORIZED,
          'BOING_ORIGIN_NOT_CONNECTED',
          'Origin is not connected. Call boing_requestAccounts first.'
        );
      }
      const session = putBlobSessionsByOrigin.get(origin);
      const addr = addressHex ? normalizeAddress(addressHex) : '';
      if (!isPutBlobSessionActive(session, origin, addr)) {
        if (session) putBlobSessionsByOrigin.delete(origin);
        return null;
      }
      return putBlobSessionToPublic(session);
    }

    case BOING_METHODS.END_PUT_BLOB_SESSION: {
      if (!isConnected) {
        throw providerError(
          PROVIDER_ERROR_CODES.UNAUTHORIZED,
          'BOING_ORIGIN_NOT_CONNECTED',
          'Origin is not connected. Call boing_requestAccounts first.'
        );
      }
      putBlobSessionsByOrigin.delete(origin);
      return { ok: true };
    }

    case BOING_METHODS.REQUEST_PUT_BLOB_SESSION: {
      if (!isConnected) {
        throw providerError(
          PROVIDER_ERROR_CODES.UNAUTHORIZED,
          'BOING_ORIGIN_NOT_CONNECTED',
          'Origin is not connected. Call boing_requestAccounts first.'
        );
      }
      if (!addressHex) {
        throw providerError(
          PROVIDER_ERROR_CODES.UNAUTHORIZED,
          'BOING_NO_WALLET',
          'No wallet found. Create or import a wallet in Boing Express.'
        );
      }
      let request;
      try {
        request = normalizePutBlobSessionRequest(params[0]);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        throw providerError(PROVIDER_ERROR_CODES.INVALID_PARAMS, 'BOING_INVALID_PARAMS', msg);
      }
      const unlockedSession = await getUnlockedState();
      if (!unlockedSession) {
        openUnlockWindow('sign');
        const timeoutId = setTimeout(() => {
          const idx = pendingUnlockQueue.findIndex((p) => p.id === id);
          if (idx !== -1) {
            const [item] = pendingUnlockQueue.splice(idx, 1);
            rejectPendingUnlockItem(
              item,
              providerError(PROVIDER_ERROR_CODES.USER_REJECTED, 'BOING_UNLOCK_TIMEOUT', 'Unlock timed out. Please try again.')
            );
          }
        }, PENDING_UNLOCK_TIMEOUT_MS) as unknown as number;
        pendingUnlockQueue.push({ id, method, params, origin, sendResponse, timeoutId });
        throw new QueuedForUnlock();
      }
      const normalizedAddr = normalizeAddress(addressHex);
      const networkId = await getSelectedNetworkId();
      const chainId = chainIdForNetwork(networkId);
      const rows = putBlobSessionApprovalRows(request);
      await requestSignatureApproval({
        origin,
        chainId,
        address: normalizedAddr,
        message: `Allow ${origin} to publish up to ${request.maxBlobs} L1 media blobs (PutBlob) without per-file approval.`,
        transactionDetail: {
          txType: 'put_blob_session',
          summaryLine: `PutBlob session · ${request.maxBlobs} blobs`,
          rows,
        },
        txPipeline: 'send',
      });
      const sessionId = `pbs-${Date.now()}-${nextPutBlobSessionId++}`;
      const state = createPutBlobSessionState({
        sessionId,
        origin,
        address: normalizedAddr,
        chainId,
        request,
      });
      putBlobSessionsByOrigin.set(origin, state);
      return putBlobSessionToPublic(state);
    }

    case BOING_METHODS.SIGN_TRANSACTION:
    case BOING_METHODS.SEND_TRANSACTION: {
      if (!isConnected) {
        throw providerError(
          PROVIDER_ERROR_CODES.UNAUTHORIZED,
          'BOING_ORIGIN_NOT_CONNECTED',
          'Origin is not connected. Call boing_requestAccounts first.'
        );
      }
      if (!addressHex) {
        throw providerError(
          PROVIDER_ERROR_CODES.UNAUTHORIZED,
          'BOING_NO_WALLET',
          'No wallet found. Create or import a wallet in Boing Express.'
        );
      }
      const unlockedStateTx = await getUnlockedState();
      if (!unlockedStateTx) {
        openUnlockWindow('sign');
        const timeoutId = setTimeout(() => {
          const idx = pendingUnlockQueue.findIndex((p) => p.id === id);
          if (idx !== -1) {
            const [item] = pendingUnlockQueue.splice(idx, 1);
            rejectPendingUnlockItem(
              item,
              providerError(PROVIDER_ERROR_CODES.USER_REJECTED, 'BOING_UNLOCK_TIMEOUT', 'Unlock timed out. Please try again.')
            );
          }
        }, PENDING_UNLOCK_TIMEOUT_MS) as unknown as number;
        pendingUnlockQueue.push({ id, method, params, origin, sendResponse, timeoutId });
        throw new QueuedForUnlock();
      }
      return signOrSendBoingTransaction(normalizedMethod, params, origin, unlockedStateTx, addressHex);
    }

    case BOING_METHODS.SIMULATE_TRANSACTION: {
      if (!isConnected) {
        throw providerError(
          PROVIDER_ERROR_CODES.UNAUTHORIZED,
          'BOING_ORIGIN_NOT_CONNECTED',
          'Origin is not connected. Call boing_requestAccounts first.'
        );
      }
      const hexParam = params[0];
      if (typeof hexParam !== 'string' || !String(hexParam).trim()) {
        throw providerError(
          PROVIDER_ERROR_CODES.INVALID_PARAMS,
          'BOING_INVALID_PARAMS',
          'boing_simulateTransaction requires one argument: hex-encoded SignedTransaction from boing_signTransaction.'
        );
      }
      const rawHex = String(hexParam).trim();
      const rpcHex = rawHex.startsWith('0x') ? rawHex : `0x${rawHex}`;
      const rpcUrl = await rpcUrlForSelectedNetwork();
      return await simulateTransaction(rpcUrl, rpcHex);
    }

    case BOING_METHODS.SIMULATE_CONTRACT_CALL: {
      if (!isConnected) {
        throw providerError(
          PROVIDER_ERROR_CODES.UNAUTHORIZED,
          'BOING_ORIGIN_NOT_CONNECTED',
          'Origin is not connected. Call boing_requestAccounts first.'
        );
      }
      const contractRaw = params[0];
      const calldataRaw = params[1];
      if (typeof contractRaw !== 'string' || typeof calldataRaw !== 'string') {
        throw providerError(
          PROVIDER_ERROR_CODES.INVALID_PARAMS,
          'BOING_INVALID_PARAMS',
          'boing_simulateContractCall requires [contractHex, calldataHex] with optional senderHex and atBlock (see docs/BOING-EXPRESS-WALLET.md).'
        );
      }
      const contractHex = normalizeAddress(contractRaw.trim());
      const calldataHex = normalizeCalldataHexForRpc(calldataRaw);
      const rpcParams: unknown[] = [contractHex, calldataHex];

      if (params.length >= 3 && params[2] != null && String(params[2]).trim() !== '') {
        rpcParams.push(normalizeAddress(String(params[2]).trim()));
      } else if (addressHex) {
        rpcParams.push(normalizeAddress(addressHex.startsWith('0x') ? addressHex : `0x${addressHex}`));
      }

      if (params.length >= 4 && params[3] != null && String(params[3]).trim() !== '') {
        const br = params[3];
        const block =
          typeof br === 'number' && Number.isFinite(br) && br >= 0
            ? Math.floor(br)
            : (() => {
                const s = String(br).trim();
                if (!/^\d+$/.test(s)) {
                  throw providerError(
                    PROVIDER_ERROR_CODES.INVALID_PARAMS,
                    'BOING_INVALID_PARAMS',
                    'at_block must be a non-negative integer (decimal string or number).'
                  );
                }
                return Number.parseInt(s, 10);
              })();
        rpcParams.push(block);
      }

      const rpcUrl = await rpcUrlForSelectedNetwork();
      return await simulateContractCall(rpcUrl, rpcParams);
    }

    case BOING_METHODS.LIST_DEX_POOLS: {
      if (!isConnected) {
        throw providerError(
          PROVIDER_ERROR_CODES.UNAUTHORIZED,
          'BOING_ORIGIN_NOT_CONNECTED',
          'Origin is not connected. Call boing_requestAccounts first.'
        );
      }
      const rpcUrlPools = await rpcUrlForSelectedNetwork();
      return await listDexPools(rpcUrlPools, params);
    }

    case BOING_METHODS.LIST_DEX_TOKENS: {
      if (!isConnected) {
        throw providerError(
          PROVIDER_ERROR_CODES.UNAUTHORIZED,
          'BOING_ORIGIN_NOT_CONNECTED',
          'Origin is not connected. Call boing_requestAccounts first.'
        );
      }
      const rpcUrlTokens = await rpcUrlForSelectedNetwork();
      return await listDexTokens(rpcUrlTokens, params);
    }

    case BOING_METHODS.GET_DEX_TOKEN: {
      if (!isConnected) {
        throw providerError(
          PROVIDER_ERROR_CODES.UNAUTHORIZED,
          'BOING_ORIGIN_NOT_CONNECTED',
          'Origin is not connected. Call boing_requestAccounts first.'
        );
      }
      const rpcUrlDexToken = await rpcUrlForSelectedNetwork();
      return await getDexToken(rpcUrlDexToken, params);
    }

    case BOING_METHODS.CHAIN_ID: {
      const networkId = await getSelectedNetworkId();
      return chainIdForNetwork(networkId);
    }

    case BOING_METHODS.SWITCH_CHAIN: {
      const payload = params[0];
      const chainId =
        payload && typeof payload === 'object' && 'chainId' in payload
          ? String((payload as { chainId: string }).chainId)
          : typeof payload === 'string'
            ? payload
            : null;

      if (!chainId) {
        throw providerError(
          PROVIDER_ERROR_CODES.INVALID_PARAMS,
          'BOING_INVALID_CHAIN',
          'boing_switchChain requires a chainId, e.g. { chainId: "0x1b01" }.'
        );
      }

      const normalized = chainId.replace(/^0x/i, '').toLowerCase();
      if (normalized === BOING_MAINNET_CHAIN_ID.replace(/^0x/i, '')) {
        if (!isBoingMainnetConfigured()) {
          throw providerError(
            PROVIDER_ERROR_CODES.UNSUPPORTED_CHAIN,
            'BOING_UNSUPPORTED_CHAIN',
            'Mainnet is not enabled in this Boing Express build.'
          );
        }
        await new Promise<void>((resolve) => {
          chrome.storage.local.set({ [STORAGE_KEY_NETWORK]: BOING_MAINNET_NETWORK_ID }, resolve);
        });
        return null;
      }
      if (normalized === BOING_TESTNET_CHAIN_ID.replace(/^0x/i, '')) {
        await new Promise<void>((resolve) => {
          chrome.storage.local.set({ [STORAGE_KEY_NETWORK]: BOING_TESTNET_NETWORK_ID }, resolve);
        });
        return null;
      }

      throw providerError(
        PROVIDER_ERROR_CODES.UNSUPPORTED_CHAIN,
        'BOING_UNSUPPORTED_CHAIN',
        'Unsupported chain. Boing Express supports 0x1b01 (testnet) and 0x1b02 (mainnet).'
      );
    }

    default:
      throw providerError(
        PROVIDER_ERROR_CODES.UNSUPPORTED_METHOD,
        'BOING_UNSUPPORTED_METHOD',
        `Unsupported provider method: ${method}`
      );
  }
}
