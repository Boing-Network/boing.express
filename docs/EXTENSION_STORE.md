# Chrome Web Store — Extension Submission

> 👋 **Everyday users:** install Boing Express from the Chrome Web Store (or Load unpacked while it is in review). Never download a random zip from chat.  
> 🛠️ **Developers:** `pnpm run build:extension` then `pnpm run zip:extension`. Privacy + permissions copy is in this file.  
> 🛰️ **Operators:** host permissions include testnet RPC and boing.network; mainnet only when `VITE_BOING_MAINNET_RPC` is set at build time.

This document combines **permissions & privacy** (for the store form), **loading the extension locally**, and the **Chrome Web Store checklist & listing copy**. Use it to prepare and submit the Boing Express extension.

```mermaid
flowchart LR
  Build[pnpm run build:extension] --> Unpacked[Load unpacked]
  Build --> Zip[pnpm run zip:extension]
  Zip --> Store[Chrome Web Store]
```

---

## Test locally (no store review)

You can run and test the extension **without submitting to the Chrome Web Store**:

1. **Build** the extension (regenerates `manifest.json`, writes `popup.js`, and refreshes the `extension/` folder):
   ```bash
   pnpm run build:extension
   ```
   **Optional — pre-review unpacked copy:** To test a **clean tree** that matches what you’ll zip for the store (and avoid loading the live `extension/` dev folder), run:
   ```bash
   pnpm run build:extension:unpacked
   ```
   This creates **`extension-unpacked/`** at the repo root. Use **Load unpacked** on that folder; it includes `README-UNPACKED.txt` with instructions. The repo may include a pre-built copy; rebuild locally for the latest bundle.
2. Open **Chrome** and go to `chrome://extensions`.
3. Turn **Developer mode** on (toggle top-right).
4. Click **Load unpacked** and select either:
   - **`extension-unpacked`** if you ran `build:extension:unpacked`, or
   - the repo's **`extension`** folder (contains `manifest.json`, `popup.html`, `popup.js`, `icons/`, `fonts/`).
5. The extension appears in your toolbar. Use it like the published version.

**After code changes:** run `pnpm run build:extension` (or `pnpm run build:extension:unpacked`) again, then on `chrome://extensions` click the **reload** (circular arrow) icon on the Boing Express card. No zip, no store upload, no review.

### Load unpacked — select the right folder

**IMPORTANT:** You must select the **`extension`** folder itself, not the project root.

- **WRONG:** `...\boing.express` ← project root (no manifest here)
- **RIGHT:** `...\boing.express\extension` ← this folder has manifest.json

Steps: Navigate to your project, **open** the `extension` folder (double-click) so you see `manifest.json`, `popup.html`, `popup.js`, `popup.css`, `icons`, `fonts`, etc. With those files visible, click **Select Folder**. The path at the top of the dialog should end with `\boing.express\extension`. If you select `boing.express` and click Select Folder without opening `extension` first, Chrome will report manifest missing.

### If Chrome says "manifest file is missing"

- You must select the **folder that contains `manifest.json`**, not a parent or subfolder. The path should end with `...\boing.express\extension` (Windows) or `.../boing.express/extension` (Mac/Linux).
- In that folder you should see at the top level: `manifest.json`, `popup.html`, `popup.js`, `popup.css`, and the `icons/` and `fonts/` folders. If you only see empty-looking folders, you may be in the wrong directory or the repo state is incomplete.
- From the project root, run:
  ```bash
  pnpm run build:extension
  dir extension
  ```
  (or `ls extension` on Mac/Linux). You should see `manifest.json`, `popup.html`, `popup.js`, `popup.css`. If those files are missing, run `pnpm run build:extension` again, and try Load unpacked on the `extension` folder.

### Cloud-synced folders (OneDrive, Desktop sync, etc.)

If Chrome still shows only 4 empty folders (assets, fonts, icons, images) and not manifest.json/popup.html, the picker may not see all files in cloud-synced locations.

**Workaround — copy extension to a local folder, then load that:**

1. Run both:
   ```bash
   pnpm run build:extension
   pnpm run prepare:extension
   ```
   Or one command: `pnpm run build:extension:load`
2. The prepare script copies from the project's `extension/` folder to `%LOCALAPPDATA%\boing-extension` (Windows) and prints the path. It also opens that folder in Explorer.
3. In Chrome, **Load unpacked** and select that folder (e.g. paste `%LOCALAPPDATA%\boing-extension` in the picker or via Run).

After every code change, run `pnpm run build:extension` then `pnpm run prepare:extension` again, and reload the extension in chrome://extensions.

**Verify on disk:** If Explorer also shows only empty fonts/icons, open Command Prompt or PowerShell and run `dir "%LOCALAPPDATA%\boing-extension"`. If that shows manifest.json, popup.html, popup.js, popup.css (and files inside icons/ and fonts/), the files are on disk and the issue is Explorer/Chrome showing a cached view. Try: close Explorer, run prepare:extension again, use the Explorer window that opens and in Chrome pick that folder; or open via Run (Win+R): `%LOCALAPPDATA%\boing-extension`. If `dir` also shows only empty folders, copy the extension folder manually to e.g. `C:\boing-extension` and load that.

---

## Part 1: Permissions & privacy

### Single purpose

> Boing Express is the wallet for Boing Network: create or import a wallet, view address and balance, send and stake BOING, use the testnet faucet, and connect dApps via window.boing. Non-custodial; keys stay on device.

**Short variant (if character limit):**

> Crypto wallet for Boing Network — create/import wallet, send BOING, stake, testnet faucet. Connect dApps. Keys stay on device.

### Permission justification

| Permission | Justification |
|------------|---------------|
| **storage** | Save encrypted wallet data and selected network in `chrome.storage.local`. |
| **Host permissions** | Generated per build: testnet RPC and boing.network by default; mainnet RPC is added only when `VITE_BOING_MAINNET_RPC` is explicitly configured. |

### Data usage (store disclosure)

> This extension does not collect personal data. Encrypted wallet data (including key material) is stored only on the user's device in chrome.storage.local. The extension sends requests to Boing Network RPC endpoints to display balance and send transactions; those providers may log requests per their own policies. No keys, passwords, or personal data are sent to the developer. See our privacy policy: https://boing.express/privacy

**Privacy policy URL:** https://boing.express/privacy

---

## Part 2: Chrome Web Store checklist

### Must-have before publishing

1. **Icons** ✓ — Run `pnpm run build:extension` to generate 16, 48, 128 px from favicon.svg.
2. **Privacy policy** ✓ — https://boing.express/privacy
3. **Store listing:** Short and detailed description, screenshots (required), category, single purpose.

### Ready-to-paste listing copy

**Short description (132 chars max):**

```
Boing Express — your gateway to Boing. A non-custodial wallet for the Boing public testnet: get test BOING, send, receive.
```

**Detailed description:**

```
Boing Express is a non-custodial wallet designed for the Boing ecosystem. Your keys never leave your device. Boing is in public testnet; mainnet is not live.

What you can do:
• Create a new wallet or import an existing one with a 64-character hex private key
• View your address (64-char hex, Ed25519) and copy it for receiving BOING
• See your balance for the selected network (Testnet or Mainnet)
• Send BOING to any valid address; enter amounts in BOING (e.g. 1 or 0.5)
• Stake (Bond/Unbond) on the network; manage your stake from the extension
• On Testnet: request testnet BOING from the built-in faucet or open the Boing Network faucet page with your address pre-filled
• Switch between Boing Testnet and Mainnet; your selection is saved
• Connect dApps: the extension injects window.boing so sites can offer "Connect wallet"; manage connected sites in the popup

Security & privacy:
• Private keys are generated and stored only on your device, encrypted with your password (AES-GCM). They are never sent to any server.
• The extension only talks to Boing Network RPC endpoints (for balance, nonce, and sending transactions) and to boing.network (faucet link). No analytics; no off-device data collection.

Requirements:
• Boing Network RPC must be available (testnet or mainnet). If the network is not yet live, you can still create/import a wallet and view your address; balance and send will work once the network is up.

For more: https://boing.express and https://boing.express/docs
```

**Category:** Finance (or Productivity).

### Screenshots

- **Size:** 1280×800 px or 640×400 px. Use `docs/screenshot-helper.html` to capture Welcome, Unlock, Dashboard screens.
- **Required:** At least 1; up to 5.

### Test instructions (for reviewers)

1. Install extension, open popup, create wallet (password min 8 chars).
2. Select Boing Testnet; use faucet if RPC is live.
3. Test send with 64-hex address and amount.
4. Lock/unlock with password.

## Upload via API (draft by default)

`pnpm run publish:extension` builds, zips (`zip:extension`, testnet RPC pinned) and uploads `boing-wallet-extension.zip` to the existing store item as a **draft**. It never publishes unless you pass `-- --publish` (submits the uploaded draft for review). `-- --skip-zip` re-uploads an existing zip.

Set these as **user environment variables** (never commit them, never put them in `.env` files in the repo):

| Variable | Meaning |
|----------|---------|
| `CHROME_CLIENT_ID` | Google Cloud OAuth client ID with the Chrome Web Store API enabled |
| `CHROME_CLIENT_SECRET` | OAuth client secret |
| `CHROME_REFRESH_TOKEN` | Refresh token for the publisher account (scope `https://www.googleapis.com/auth/chromewebstore`) |
| `CHROME_EXTENSION_ID` | Store item ID (`hhknjdhknnghccmfnfafbkapjljicbfh`) |

Bump `"version"` in `extension/manifest.base.json` first; the store rejects a version that is not higher than the live one. pnpm is pinned via `packageManager` (`pnpm@9.15.9`); newer global pnpm or `corepack enable` switches to it automatically. Uses `chrome-webstore-upload-cli` v3 (Chrome Web Store API v1.1, no publisher ID needed).

### What's new for 0.1.21 (draft upload)

- **In-wallet tip ladder** on BOING send (Normal / Faster / Priority / Urgent) — micro base fee remains the default cost; tips are optional for congestion.
- **dApp `priority_tip`** — signed when present; advertised as `features.priorityTip` via `boing_getCapabilities`.
- Aligns with network product direction: Solana-like micro fees (~0.00021 BOING/transfer), not gasless.

Publish path: bump is already in `manifest.base.json` → `pnpm run publish:extension` (draft by default).

### What's new for 0.1.22 (submitted for Chrome Web Store review)

- **`put_blob` dApp signing** — native PutBlob transactions via `boing_signTransaction` / `boing_sendTransaction`.
- **PutBlob publish session** — `boing_requestPutBlobSession` / `boing_getPutBlobSession` / `boing_endPutBlobSession`; feature flag `putBlobSession`. One approval covers many subsequent PutBlob publishes (origin-, account-, and quota-bound). See [PUT-BLOB-PUBLISH-SESSION.md](PUT-BLOB-PUBLISH-SESSION.md).

### What's new for 0.1.23 (draft upload)

- **Wording only:** the Support screen and docs now say the Boing Network incentivized testnet is not currently running and may happen in the future (announcements on official channels). No functional, permission, or network change versus 0.1.22.
- Removed third-party listing-tool wording from the wallet docs.

Publish path: bump is already in `manifest.base.json` -> `pnpm run publish:extension` (draft by default; run by hand with your own Chrome Web Store credentials, never from CI).

### What's new for 0.1.24 (Chrome Web Store / release zip)

- **Clearer approve / swap signing intent** — optional dApp `display` / `description` on `boing_sendTransaction` / `boing_signTransaction`, plus decoded approve / swap / transfer / router / wBOING copy on the approval window when `display` is omitted.
- Feature surface unchanged aside from approval UX (`putBlobSession`, `priorityTip`, `nativeValue` still as in 0.1.22+).

Publish path: bump is already in `manifest.base.json` → `pnpm run publish:extension` (draft by default; run by hand with your own Chrome Web Store credentials, never from CI).

### What's new for 0.1.25 (Chrome Web Store / release zip)

- **Wallet tx history under RPC rate limits** — retries transient HTTP 429s on RPC reads and soft-fails the activity/history panel instead of hard-erroring when the public gateway throttles.
- Includes `570cf59` (`fix(wallet): retry RPC 429s and soft-fail tx history`).

Publish path: bump is already in `manifest.base.json` → `pnpm run publish:extension` (draft by default; run by hand with your own Chrome Web Store credentials, never from CI).

### What's new for 0.1.26 (Chrome Web Store / release zip)

- **NFT tiles open an in-extension detail modal** — image-only gallery tiles; click for Transfer, View on block explorer, and Remove from wallet view (local watchlist unlist). Inline Transfer/Remove row actions and tile metadata text are gone.
- Transfer-tab multi-select batch send is unchanged.
- **Game items (reference multi-token v1)** - holdings panel, send, and decoded approval copy for shared game items (`mint` / `transfer` / batch calls); multi-token constants and bytecode now come from `@boing-network/boing-sdk` 0.5.41.
- **Newer transaction types** - payload variants 36-39 (equivocation report, governance propose / vote / advance cooling) are recognised; chain metadata synced with boing.network.
- **Release zip:** `boing-wallet-extension-0.1.26.zip` on the GitHub release [`extension-v0.1.26`](https://github.com/Boing-Network/boing.express/releases/tag/extension-v0.1.26) (built by `pnpm run zip:extension`, testnet RPC pinned to `https://testnet-rpc.boing.network`).

Publish path: bump is already in `manifest.base.json` → `pnpm run publish:extension` (draft by default; run by hand with your own Chrome Web Store credentials, never from CI).

### What's new for 0.1.27 (Chrome Web Store / release zip)

- **Declared per-transaction gas limit** - contract calls, deploys and batches now estimate a gas limit and sign it into the transaction, so the up-front balance check only reserves what the transaction needs instead of the full per-call ceiling.
- Includes `5c2dec4` (#36).
- `EXTENSION_RELEASE_VERSION` in `src/constants/chromeExtension.ts` stays on 0.1.26 until the `extension-v0.1.27` GitHub release exists, so the site's download links keep working.

Publish path: bump is already in `manifest.base.json` → `pnpm run publish:extension` (draft by default; run by hand with your own Chrome Web Store credentials, never from CI).

### What's new for 0.1.28 (Chrome Web Store / release zip)

- **Native vesting** - dApps can ask the wallet to sign `vesting_claim` (release unlocked BOING from a vesting schedule) and `vesting_create` (lock BOING for someone on a schedule). The approval window spells out the schedule and warns that it cannot be cancelled. New capability flag `nativeVesting`. Used by the Vesting page on boing.finance for quest rewards.
- Includes `7b1d05d` (#39).
- `EXTENSION_RELEASE_VERSION` in `src/constants/chromeExtension.ts` stays on 0.1.27 until the `extension-v0.1.28` GitHub release exists, so the site's download links keep working.

Publish path: bump is already in `manifest.base.json` → `pnpm run publish:extension` (draft by default; run by hand with your own Chrome Web Store credentials, never from CI).

### What's new for 0.1.30 (Chrome Web Store / release zip)

- **Validator node key** - the Validate tab's node key can now be shown and copied before registering, and Register stays disabled until you confirm you saved the key. The key is still never stored (#47).
- `EXTENSION_RELEASE_VERSION` in `src/constants/chromeExtension.ts` stays on 0.1.27 until a newer GitHub release exists, so the site's download links keep working.

Publish path: bump is already in `manifest.base.json` → `pnpm run publish:extension` (draft by default; run by hand with your own Chrome Web Store credentials, never from CI).

---

### What's new for 0.1.29 (Chrome Web Store / release zip)

- **Native multisig** - create a multisig account, propose, approve and execute from the wallet; approvals commit to the proposal's action hash (#42, #45).
- **Holdings fixes** - balances for the hashed-key token, multi-token and NFT templates, the fungible v5 runtime, and no stale layout cache for addresses with no code (#41, #43, #44).
- **Cleaner store package** - the zip no longer ships `manifest.base.json` or dotfiles, and the shipped JS no longer references source maps that are not in the package (maps are now `hidden`).
- `EXTENSION_RELEASE_VERSION` in `src/constants/chromeExtension.ts` stays on 0.1.27 until a newer GitHub release exists, so the site's download links keep working.
- On Windows, run `pnpm run zip:extension` from PowerShell or cmd: Git Bash's GNU tar cannot write the zip.

Publish path: bump is already in `manifest.base.json` → `pnpm run publish:extension` (draft by default; run by hand with your own Chrome Web Store credentials, never from CI).

---

## Part 3: References

- [DEVELOPMENT.md](DEVELOPMENT.md) — Boing integration, Chrome Web Store section
- [Privacy policy](https://boing.express/privacy)

## Extension 0.1.31

The extension and web wallet query the native token directory on both full and quick refreshes.
This includes older supported fungible tokens outside the recent block scan, even without a pool.
Watchlists remain local. On testnet the wallet requests token logos from Boing Observer using
the public token contract ID only. No new extension permissions are required.

## Extension 0.1.32

Chrome Web Store update for the token discovery and logo changes in the GitHub 0.1.31 archive. The store already used 0.1.31 for an earlier build. Only the manifest version changed in the package.
