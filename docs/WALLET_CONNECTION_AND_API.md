# Boing Express Wallet Connection & API

> 👋 **Everyday users:** click **Connect** on a Boing site. Approve in the extension. Never paste your private key into a website.  
> 🛠️ **Developers:** `window.boing.request({ method, params })`. Addresses are **32-byte** hex. Signing is Ed25519 over BLAKE3 — not `personal_sign` / keccak.  
> 🛰️ **Operators:** portal and dApps must verify Ed25519 over the **exact UTF-8 message**.

This document describes the wallet connection and sign-in features implemented in **boing.express**, the **Boing Wallet API** (provider spec), and what **boing.network** needs to implement for “Connect wallet” and secure sign-in.

```mermaid
sequenceDiagram
  participant Site
  participant Ext as window.boing
  participant Node
  Site->>Ext: boing_requestAccounts
  Ext-->>Site: 0x + 64 hex
  Site->>Ext: boing_sendTransaction
  Ext->>Node: simulate + submit
  Node-->>Ext: tx accepted
```

---

## Part 1 — Boing Wallet API (provider)

The **Boing-native** wallet provider API is used by Boing Express and intended for any Boing-compatible wallet (browser extension, mobile app, etc.). It does not depend on Ethereum or external RPC method names.

### Provider object

- **Injected as:** `window.boing` (or discovered via EIP-6963 as Boing Express).
- **Shape:** `request({ method, params })` returns a Promise; optional `on(event, listener)` / `removeListener(event, listener)` for events.

### Methods (primary API)

All methods are called via:

```ts
const result = await window.boing.request({ method: '<method>', params: [...] });
```

| Method | Params | Returns | Description |
|--------|--------|--------|--------------|
| **boing_requestAccounts** | `[]` | `string[]` | Connects the current origin to the wallet and returns the current account address (32-byte hex with `0x`). Fails if no wallet exists. |
| **boing_accounts** | `[]` | `string[]` | Returns the current account if the site is already connected; otherwise `[]`. No side effects. |
| **boing_signMessage** | `[message, address?]` | `string` | Signs **BLAKE3(UTF-8 message)** with the account’s **Ed25519** key (Boing convention; matches portal and tx signing). **Message:** pass a **plain UTF-8 string** (e.g. the portal’s nonce-backed multiline message) or 0x-prefixed hex of UTF-8 bytes. Returns a 64-byte Ed25519 signature as 128 hex chars (with or without `0x`). Optional second param: address to sign with (default: current account). Requires site connected and wallet unlocked. |
| **boing_chainId** | `[]` | `string` | Returns the current chain id: `0x1b01` (testnet) or `0x1b02` (mainnet). |
| **boing_switchChain** | `[{ chainId }]` or `[chainId]` | `null` | Switches the wallet’s active network. Supported: `0x1b01`, `0x1b02`. Throws if chain is unsupported. |
| **boing_signTransaction** | `[txObject]` | `string` | Signs a native Boing transaction JSON and returns `0x` + hex(bincode `SignedTransaction`). User must approve in the extension. Requires the origin to be connected and the wallet unlocked. |
| **boing_sendTransaction** | `[txObject]` | `{ tx_hash, tx_id }` | Same as sign, then RPC `boing_simulateTransaction` when available, then `boing_submitTransaction`. Returns **`{ tx_hash, tx_id }`**: mempool ack is typically **`tx_hash: "ok"`**; **`tx_id`** is **`Transaction::id()`** (use with `boing_getTransactionReceipt`). |
| **boing_requestPutBlobSession** | `[{ maxBlobs, maxTotalBytes?, maxBytesPerBlob?, ttlMs? }]` | session object | **0.1.22+.** One approval for many subsequent `put_blob` sign/send calls. Feature flag `putBlobSession`. See [PUT-BLOB-PUBLISH-SESSION.md](PUT-BLOB-PUBLISH-SESSION.md). |
| **boing_getPutBlobSession** | `[]` | session object \| `null` | **0.1.22+.** Progress / remaining quota for the calling origin’s PutBlob publish session. |
| **boing_endPutBlobSession** | `[]` | `null` | **0.1.22+.** Clears the origin’s PutBlob publish session early. |
| **boing_simulateTransaction** | `[hexSignedTx]` | `object` | Forwards to node RPC (no signing). Params: hex from `boing_signTransaction`. Connected origin required. Result shape per [RPC-API-SPEC.md `boing_simulateTransaction`](https://github.com/Boing-Network/boing.network/blob/main/docs/RPC-API-SPEC.md) (includes `suggested_access_list`, `access_list_covers_suggestion`). |
| **boing_simulateContractCall** | `[contractHex, calldataHex, senderHex?, atBlock?]` | `object` | **Unsigned** dry-run of a `contract_call` (no `SignedTransaction`). Connected origin required. Uses the wallet’s selected RPC URL. If `senderHex` is omitted, the active account is sent as the third RPC argument when available. See **[BOING-EXPRESS-WALLET.md](BOING-EXPRESS-WALLET.md)** and [RPC-API-SPEC.md](https://github.com/Boing-Network/boing.network/blob/main/docs/RPC-API-SPEC.md). |
| **boing_listDexPools** | `[requestObject]` | `object` | Native DEX **pool** directory at L1 (paginated). Same request fields as **boing-sdk** `listDexPoolsPage` (`factory`, `cursor`, `limit`, `light`, `includeDiagnostics`, …). Connected origin required; forwards to selected RPC unchanged (see [RPC-API-SPEC.md](https://github.com/Boing-Network/boing.network/blob/main/docs/RPC-API-SPEC.md)). |
| **boing_listDexTokens** | `[requestObject]` | `object` | DEX-derived **token** set (paginated). Same shape as **`listDexTokensPage`**. Connected origin required. |
| **boing_getDexToken** | `[{ id, … }]` | `object` \| `null` | Single-token lookup in that universe. Same shape as **`getDexToken`**. Connected origin required. |

### Native transaction JSON (`boing_signTransaction` / `boing_sendTransaction`)

- **`type`:** `transfer` \| `bond` \| `unbond` \| `claim_unbond` \| `qa_pool_vote` \| `contract_call` \| `contract_deploy_purpose` \| `contract_deploy_meta` \| **`put_blob`** (alias `putBlob`) | **`vesting_create`** / **`vesting_claim`** (aliases `vestingCreate` / `vestingClaim`) | **`multisig_create`** / **`multisig_propose`** / **`multisig_approve`** (camelCase aliases) (not legacy `contract_deploy`).
- **Native vesting (0.1.28+, feature `nativeVesting`):** `{ type: 'vesting_claim', schedule_id }` releases the unlocked part of a schedule the active account is the beneficiary of. `{ type: 'vesting_create', beneficiary, amount, first_unlock_time, period_secs, period_count }` locks the sender's BOING (base units) for a beneficiary: `period_count` equal steps (1-1200), the first at `first_unlock_time` (unix seconds), then one every `period_secs`. The approval shows the schedule in plain words and warns that it cannot be cancelled. Default access list: sender + vesting escrow. Rules: boing.network `docs/BOING-NATIVE-VESTING.md`.
- **Native multisig (feature `nativeMultisig`; off on every network until a release sets an activation height):** `{ type: 'multisig_create', owners: [hex, ...], threshold }` creates an M-of-N multisig (1-16 distinct owners) at `multisig_account(sender, nonce)`; the approval shows that address. `{ type: 'multisig_propose', multisig, action, expires_at? }` with `action` `{ kind: 'transfer', to, amount }` or `{ kind: 'set_owners', owners, threshold }` proposes an action (it counts as the proposer's approval; `expires_at` is unix seconds, default 7 days, at most 90). `{ type: 'multisig_approve', multisig, proposal_id, action_hash? }` approves; the approval that reaches the threshold runs the action in the same tx. The signed approval commits to the proposal's action hash (`blake3("boing.multisig.action.v1\0" || bincode(action))`, node v0.1.36+). The wallet reads the proposal from the chain and fills the hash in; if the dApp passes `action_hash` (32-byte hex) and it differs from the chain proposal, the request is refused. Default access lists match `Transaction::suggested_parallel_access_list`. The wallet's own **Transfer → Multisig** tab covers the same flow without a dApp. Rules: boing.network `docs/BOING-NATIVE-MULTISIG.md`.
- **`put_blob` / `putBlob` (0.1.22 signing; session API 0.1.22+):** L1 media blob publish. Requires `data` (hex bytes, non-empty), `retention` (`"forever"` or `{ kind: "forever" | "prunable", ttl_blocks? }`), optional `content_type` / `contentType`. **Cannot go in a `batch`.** Each call normally prompts; with an active `boing_requestPutBlobSession`, matching PutBlob sends skip the popup until quota/TTL ends. Details: [PUT-BLOB-PUBLISH-SESSION.md](PUT-BLOB-PUBLISH-SESSION.md).
- **`qa_pool_vote`:** `subject` (32-byte hex of the Unsure deploy tx id) and `vote` (`allow` \| `reject` \| `abstain`). Counted Allow/Reject votes are paid from the protocol treasury when the signed vote is included. The dApp should use **`boing_sendTransaction`** so the user signs and submits.
- **`access_list` / `accessList`:** optional. When omitted, the wallet fills the protocol’s suggested parallel access list for `transfer` / `bond` / `unbond` / `claim_unbond` / `qa_pool_vote` / `contract_call`. Deploy types still default to empty unless the dApp supplies one (simulation may return `suggested_access_list`).
- **`contract_call`:** `contract` (32-byte AccountId hex), `calldata` (hex bytes), and explicit **`access_list`**: `{ read: string[], write: string[] }` with the same 64-hex-character account ids (optional `0x`). Alias: **`accessList`**. Omitting `access_list` yields an empty list (backward compatible); production dApps and **boing-sdk** should pass the list the node expects for scheduling (see network **HANDOFF-DEPENDENT-PROJECTS** / **RPC-API-SPEC**). Access lists are **AccountIds**, not storage keys.
- **Native BOING with a call (`value`):** `contract_call` and `batch` steps of type `contract_call` take an optional **`value`** (decimal string, base units, 1 BOING = 10^18). A non-zero value is signed as `ContractCallWithValue` (payload 20 / batch step 2); the node moves it to the contract before the code runs and refunds it if the call fails. The approval shows **"BOING sent to contract"** (or the per-step value and **"BOING sent to contracts"** total for a batch) in BOING plus base units. Nodes accept value calls from the native-value activation height (testnet block 1150). boing-sdk `planBoingNativeSwap` + `boingTxToExpressRequest` build a one-signature wrap+swap / swap+unwrap batch. Spec: [NATIVE-VALUE-AND-WBOING.md](https://github.com/Boing-Network/boing.network/blob/main/docs/NATIVE-VALUE-AND-WBOING.md).
- **`display` / `description` (optional, 0.1.24+):** human-readable intent for the approval window (extension + `/sign`). Not signed on-chain — UI only. Prefer a short sentence such as **“Approve 10 YOLO to be swapped”** or **“Swap 10 YOLO for at least 9 BOING”**. When set, Express shows it as **Intent** and in the summary line. Max **280** characters.
- **Contract-call decoding (0.1.24+):** even without `display`, the approval decodes common selectors into structured copy: reference **`approve` (`0x08`)** / **`transfer` (`0x01`)** / **`transfer_from` (`0x09`)**, native AMM **`swap` (`0x10`)** / **`swap_to` (`0x15`)**, custody router **`swap` (`0xf1`)**, wBOING wrap/unwrap, and **`add_liquidity` (`0x11`)**. Unknown calldata still shows the hex preview.
- **Reference NFT `mint_batch` (selector `0x06`):** variable-length calldata (`96+64n`, template **v3** n≤**500**). Approval summary is **“Mint N NFTs to {to}”** (one user approval for one consensus `ContractCall` — not JSON-RPC HTTP batching). Encode with **boing-sdk** `encodeReferenceMintBatchCalldata(Hex)`. Poll inclusion via returned **`tx_id`**. For 10k mints, apps should chunk (**20×500**); OpenSea-scale media upload is not the same as one Boing tx. After a successful **`boing_sendTransaction`**, Express adds those token-id words to the recipient watchlist (NFTs tab + owner XOR probes; item URLs match observer `/asset/{collection}/item/{tokenId}`).
- **Linked NFT↔token registry:** Official pairs are on-chain (dual claimer; many-to-many; mutable). Use **boing-sdk** `linkedNftTokenRegistry.ts` for claim/register/unlink/query calldata; dry-run with **`boing_simulateContractCall`**, mutate with **`boing_sendTransaction`** (`contract_call`). Public testnet registry (**v2**): `0xf704485ad29f56bb6516ac822fcf9ca8fcb6c4266e22c9ed7f9c6908668655dd` (salt `BOING_NFT_TOKEN_LINK_REG_V2`, selectors `0xE0`–`0xE8`; SDK `CANONICAL_BOING_TESTNET_LINKED_NFT_TOKEN_REGISTRY_HEX`). Retired v1: `0xebf9f019…3dd8`. Spec: [BOING-LINKED-NFT-TOKEN.md](https://github.com/Boing-Network/boing.network/blob/main/docs/BOING-LINKED-NFT-TOKEN.md). The wallet Assets tab lists companion peers read-only under NFT collections (`links_count` / `get_link_at`).
- **Builder attestation registry:** Optional on-chain builder signal (separate claimer from companions). Use **boing-sdk** `builderAttestationRegistry.ts` for claim/attest/revoke/query; dry-run with **`boing_simulateContractCall`**. Public testnet registry: `0x734077a9f926077d39e84ec278b77b7b600c840f7101809646d8797a6a9e1816` (salt `BOING_BUILDER_ATTEST_REG_V1`, selectors `0xE0`–`0xE6`). Spec: [BOING-BUILDER-ATTESTATION.md](https://github.com/Boing-Network/boing.network/blob/main/docs/BOING-BUILDER-ATTESTATION.md). Optional env `VITE_BOING_BUILDER_ATTESTATION_REGISTRY`. Soft wallet proofs are not authority; companions remain project authority.
- **Deploy payloads (`contract_deploy_purpose`, `contract_deploy_meta`):** Bincode on-chain includes **`create2_salt`**: `Option<[u8; 32]>`. Omit it or pass **`null`** for nonce-derived contract addresses; pass **64 hex chars** (32 bytes) as **`create2_salt`** / **`create2Salt`** for CREATE2 deploys (see [TECHNICAL-SPECIFICATION.md §4.4](https://github.com/Boing-Network/boing.network/blob/main/docs/TECHNICAL-SPECIFICATION.md)). Wallets must serialize this field or nodes will fail decoding the signed transaction.
- **`from`:** optional; if set, must match the active account.
- **`nonce`:** optional decimal string; if omitted, the wallet fetches the next nonce from RPC.
- **`priority_tip` / `priorityTip` (0.1.21+):** optional decimal ledger base units for preferred inclusion. `0` / omitted keeps historical encode/sign. Non-zero uses `BOING_TX_PRIORITY` and appends tip on the wire. Check `features.includes('priorityTip')`. Product default remains a tiny **micro base fee** (~0.00021 BOING/transfer); tip is optional.
- **Speed chooser (approval window and `/sign`):** when a dApp does not set `priority_tip`, the approval shows a Slow / Normal / Fast / Custom chooser (`src/components/FeeChooser.tsx`, plan in `src/boing/tipPlan.ts`). Slow = no tip (the default, identical to the historical wire format); Normal and Fast reuse the SDK `suggestPriorityTipLadder()` rungs; Custom is typed in BOING and capped at 1 BOING. The chooser is hidden, and the transaction left untouched, when the node says `optional_priority_tips: false` (fee policy) or `tx_signing.priority_tips_supported: false` / a different `priority_tip_domain` (`boing_health`), when the ledger reports fewer than 18 decimals, or when the dApp already set a tip (a dApp tip wins and is shown read-only). A tip always switches signing to the `BOING_TX_PRIORITY` domain; the signed hex shown to the dApp matches what was approved.

### Provider surface for SDK alignment

- **`supportsBoingNativeRpc`:** `true` on `window.boing` (Boing Express). Use with **boing-sdk** `providerSupportsBoingNativeRpc` / **`connectInjectedBoingWallet`** patterns.
- **`version` / `features` / `boing_getCapabilities` (0.1.19+):** `window.boing.version` is the extension version and `window.boing.features` lists capabilities; `boing_getCapabilities` returns `{ version, features }` without a wallet round trip. **`nativeValue`** means `value` on `contract_call` / batch steps is signed (BOING sent to the contract). **`priorityTip`** (0.1.21+) means `priority_tip` is signed. **`putBlobSession`** (0.1.22+) means `boing_requestPutBlobSession` is available. 0.1.18 and older (including the store 0.1.17) have none of these and **silently drop `value`** (the call is signed without it; a wBOING `deposit` then reverts with the VM's generic `Invalid jump destination`). dApps must check `features.includes('nativeValue')` before requesting BOING-carrying calls and ask the user to update otherwise (boing.finance does).
- **Errors:** Node failures from submit/simulate are exposed as `data.boingCode === 'BOING_NODE_JSONRPC'` with `data.rpc: { code, message, data }` so clients match [BOING-RPC-ERROR-CODES-FOR-DAPPS.md](https://github.com/Boing-Network/boing.network/blob/main/docs/BOING-RPC-ERROR-CODES-FOR-DAPPS.md). Simulation failure (`BOING_SIMULATION_FAILED`) may include `suggested_access_list` and `access_list_covers_suggestion` for retry flows.

### dApp helpers in this repo (SDK parity)

`src/boing/injectedWallet.ts` mirrors **boing-sdk** `walletProvider.ts` (`connectInjectedBoingWallet`, `providerSupportsBoingNativeRpc`, `requestAccounts`, `readChainIdHex`, `boingSendTransaction`, …) and extends **`mapInjectedProviderErrorToUiMessage`** with Boing Express `data.boingCode` and nested node RPC. Prefer depending on **`@boing-network/boing-sdk`** (`^0.5.24` from npm) when possible; copy or import from this file when you want the same strings without the full SDK.

### Account format

- **Address:** 32-byte account id as 64 hex characters, with optional `0x` prefix (e.g. `0x7f3a2b1c4d5e6f7890abcdef...`).

### Message signing (boing_signMessage / personal_sign)

- **Input:** The message is the **exact UTF-8** string to sign. The wallet accepts:
- **Plain UTF-8 string** (recommended for portal), for example:
  ```txt
  Sign in to Boing Portal
  Origin: https://boing.network
  Timestamp: 2026-03-06T12:00:00.000Z
  Nonce: <server nonce>
  ```
  The wallet encodes the exact text to UTF-8 bytes and signs those bytes. **No extra libraries needed on the network side.**
  - **0x-prefixed hex:** if the string looks like hex, the wallet decodes it to bytes and signs those bytes.
- **Signing:** The wallet hashes the message with **BLAKE3** and signs the 32-byte hash with the account’s **Ed25519** private key (same as Boing transaction signing). **No Keccak256, no secp256k1** — portal verifies Ed25519 over BLAKE3(message).
- **Output:** 64-byte Ed25519 signature as **128 hex characters**, with or without `0x` prefix (Boing Express returns with `0x`).

### Chain IDs

- **Boing Testnet:** `0x1b01` (6913)
- **Boing Mainnet:** `0x1b02` (6914)

### Compatibility aliases (optional)

Wallets may support these aliases so existing dApp code or libraries that use Ethereum-style names still work. Boing-first dApps should use the Boing method names above.

| Alias | Maps to |
|-------|--------|
| eth_requestAccounts | boing_requestAccounts |
| eth_accounts | boing_accounts |
| personal_sign | boing_signMessage |
| eth_chainId | boing_chainId |
| wallet_switchEthereumChain | boing_switchChain |

---

## Part 2 — What Was Implemented in boing.express

### Provider injection

- The extension injects a provider at **`window.boing`** so any website can detect and use the wallet.
- A **content script** runs at `document_start` on `http://*/*` and `https://*/*`, and injects **inpage.js** (runs in the page context).
- The provider is also announced via **EIP-6963** so “Connect wallet” modals that support multi-wallet discovery can list Boing Express.

### Connect / disconnect

- **Connect:** When a site calls `boing_requestAccounts`, the extension opens a **"Connect to this site?"** approval window (deduplicated per origin; suspicious origins get a warning banner). Only after the user approves is the origin added to the stored "connected sites" list and the current account returned. Rejecting returns EIP-1193 style error `4001`. Only connected origins can later call `boing_accounts`, `boing_signMessage`, transaction methods, `boing_simulateTransaction`, `boing_simulateContractCall`, or DEX discovery methods (`boing_listDexPools`, `boing_listDexTokens`, `boing_getDexToken`).
- **Disconnect:** In the extension popup, **Wallet** tab → **Connected sites** lists each origin with a **Disconnect** button. Removing a site revokes access until the user connects again from that origin.

### Security and UX

- **Origin tracking:** Connected sites are stored in `chrome.storage.local`; only those origins get accounts and can request signing.
- **Origin comes from the browser:** the dApp origin is read from the content-script sender (`sender.origin`), never from the page message, and privileged messages are accepted only from extension pages. See [SECURITY.md](SECURITY.md).
- **Auto-lock:** the wallet locks after a configurable idle period (default 15 minutes). While locked, signing methods fail until the user unlocks.
- **Node errors:** errors forwarded from the node keep `data.rpc`, and dApp-facing errors keep `data.boingCode` so dApps can show precise messages.
- **Unlock required for signing:** Signing uses a key held in memory only after the user unlocks in the extension popup. After **Lock**, `boing_signMessage` and transaction methods fail until the user unlocks again. **`boing_simulateTransaction`** does not use the private key but still requires a **connected** origin.
- **Account format:** 32-byte Boing account ids are exposed as 64 hex characters with optional `0x` prefix (e.g. `0x7f3a2b1c...`).
- **Chain IDs:** Testnet `0x1b01` (6913), Mainnet `0x1b02` (6914).

### Files added/updated (boing.express)

- **extension/background.ts** — Service worker: connected-sites storage, in-memory unlock, handler for all provider methods (Boing + aliases).
- **extension/content.ts** — Content script: injects inpage.js, bridges postMessage ↔ background.
- **extension/inpage.ts** — Injected script: sets `window.boing`, forwards `request()` to content script.
- **extension/config.ts** — Chain ID constants.
- **src/crypto/keys.ts** — `signMessage(message: Uint8Array, privateKey)` for Ed25519 message signing.
- **extension/popup.ts** + **popup.html** + **popup.css** — Unlock/lock messaging to background; “Connected sites” UI with Disconnect.
- **extension/manifest.json** — `background.service_worker`, `content_scripts`, `web_accessible_resources` for inpage.js.
- **vite.extension.config.ts** + **vite.extension.inpage.config.ts** — Build popup, background, content, inpage.

---

## Part 3 — What boing.network Needs to Implement

### Frontend: Detect provider and “Connect wallet”

- **Detect wallet:** Check for `window.boing` (and optionally EIP-6963 for multiple wallets). If present, show “Connect wallet” or “Connect Boing Express”.
- **Connect flow:**
  1. Call `await window.boing.request({ method: 'boing_requestAccounts', params: [] })`.
  2. On success, you receive `[address]` (32-byte hex with `0x`). Store or use this for the session.
  3. On error (e.g. no wallet, user cancelled), show a clear message (e.g. “Install Boing Express” or “Connect was denied”).

Example:

```js
if (typeof window.boing !== 'undefined') {
  try {
    const accounts = await window.boing.request({ method: 'boing_requestAccounts', params: [] });
    if (accounts && accounts.length > 0) {
      const address = accounts[0]; // 32-byte hex, 0x prefix
      // e.g. set state, show "Connected: 0x…abc"
    } else {
      // user declined or no account
    }
  } catch (e) {
    // e.g. "No wallet. Create or import a wallet in Boing Express."
    console.error(e.message);
  }
} else {
  // Show "Install Boing Express" or hide Connect wallet
}
```

### Frontend: Sign-in for authentication

Do **not** treat “I have the address” as proof of control. Always verify with a **signature**.

**Boing wallet behavior (boing.express):** `boing_signMessage` / `personal_sign` takes the **exact UTF-8 message string**, signs it with the account’s **Ed25519** key (Boing account ID = public key), and returns the **64-byte Ed25519 signature as hex** (128 hex chars, with or without 0x). **No Keccak256 hash, no secp256k1** — so the portal can verify with Ed25519 only, without any extra libraries on the network side.

- **Current portal flow:**
  1. User connects and you obtain `address` from `boing_requestAccounts` or `boing_accounts`.
  2. Frontend calls `GET /api/portal/auth/nonce?origin=${encodeURIComponent(window.location.origin)}`.
  3. Frontend builds the nonce-backed multiline message from the returned nonce plus the current timestamp.
  4. Frontend calls `boing_signMessage` with the **plain UTF-8 string** (recommended) or with 0x-prefixed hex of UTF-8 bytes.
  5. Frontend sends `{ account_id_hex, message, signature }` to `POST /api/portal/auth/sign-in`.
  6. Backend verifies Ed25519 plus nonce validity, origin match, expiry, and one-time use before creating a session.

**Example — pass the UTF-8 string directly (no hex encoding needed):**

```js
const nonceResponse = await fetch(
  `/api/portal/auth/nonce?origin=${encodeURIComponent(window.location.origin)}`
).then((res) => res.json());

const message =
  `Sign in to Boing Portal\n` +
  `Origin: ${window.location.origin}\n` +
  `Timestamp: ${new Date().toISOString()}\n` +
  `Nonce: ${nonceResponse.nonce}`;

const signature = await window.boing.request({
  method: 'boing_signMessage',
  params: [message, address],  // plain string; wallet signs UTF-8 bytes with Ed25519
});
// POST to backend: { account_id_hex: address, message, signature }
```

**Example — alternative with hex (if you prefer):**

```js
function utf8ToHex(s) {
  const bytes = new TextEncoder().encode(s);
  return '0x' + Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('');
}
const nonceResponse = await fetch(
  `/api/portal/auth/nonce?origin=${encodeURIComponent(window.location.origin)}`
).then((res) => res.json());

const message =
  `Sign in to Boing Portal\n` +
  `Origin: ${window.location.origin}\n` +
  `Timestamp: ${new Date().toISOString()}\n` +
  `Nonce: ${nonceResponse.nonce}`;

const signature = await window.boing.request({
  method: 'boing_signMessage',
  params: [utf8ToHex(message), address],
});
// POST to backend: { account_id_hex: address, message, signature }
```

### Backend: Verify signature and create session

- **Current portal endpoint:** `POST /api/portal/auth/sign-in`  
  Body: `{ account_id_hex, message, signature }`. The `message` is the exact UTF-8 string the user signed, using the nonce-backed multiline format above.
- **Verification (Ed25519 only; no Keccak256, no secp256k1):**
  - Decode `account_id_hex` to 32-byte public key (64 hex chars, optional 0x).
  - Decode `signature` to 64-byte Ed25519 signature (128 hex chars, optional 0x).
  - Encode `message` as UTF-8 bytes (same as signed by the wallet).
  - Verify Ed25519: `signature` is valid for those message bytes under the given public key.
- If valid and the account is registered (developer / user / node_operator), create a session (JWT or session cookie) and return success. Otherwise return 401 or 400.

The portal’s legacy “address-only” flow (e.g. `GET /api/portal/me?account_id_hex=...`) does not prove control. The nonce-backed wallet sign-in flow is now the preferred contract and should be treated as the primary secure path.

### Optional: Chain and network

- If the portal cares about testnet vs mainnet, call `boing_chainId` and optionally prompt the user to switch with `boing_switchChain` if you need a specific network.
- Address format is the same on both (32-byte hex); only chain id and RPC differ.

---

## Summary table

| Topic | boing.express (done) | boing.network (to do) |
|-------|---------------------|----------------------|
| **Provider** | Injects `window.boing`, Boing methods + optional eth aliases + `supportsBoingNativeRpc` | Detect `window.boing`, call `boing_requestAccounts` for Connect |
| **Connect** | Adds origin to connected list, returns address | Show “Connect wallet”, call API, store address for session |
| **Sign-in / auth** | `boing_signMessage` returns Ed25519 signature | Fetch backend nonce, build nonce-backed multiline message, get signature, send to backend; backend verifies Ed25519 and creates session |
| **Native txs** | `boing_signTransaction`, `boing_sendTransaction`, `boing_simulateTransaction`; `access_list` on tx JSON | dApps use **boing-sdk** + wallet per [HANDOFF-DEPENDENT-PROJECTS.md](https://github.com/Boing-Network/boing.network/blob/main/docs/HANDOFF-DEPENDENT-PROJECTS.md) |
| **Disconnect** | User removes site in extension “Connected sites” | Optional: “Disconnect” in UI clears local session; next visit must call `boing_requestAccounts` again |
| **Spec** | This document | Adopt same method names for portal and any other Boing dApps |

---

## References

- **Original design note (wallet connection and sign-in):** From the boing.network project — this implementation follows that design (provider API, 32-byte addresses, message signing for auth, no “address only” trust).
- If the boing.network team wants to add **address + password** sign-in (no wallet) as well, that would be a separate backend feature: store hashed password per account, sign-in with address + password, compare hash. The wallet connection described here is independent and handles “Connect wallet” + sign-in with signature.
