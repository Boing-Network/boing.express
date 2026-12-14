import { useCallback, useEffect, useMemo, useState } from 'react';
import { describeWalletError } from '../boing/errorMessages';
import { parseDecimalAmount } from '../boing/amount';
import { currentLedgerDecimals, formatNative, knownLedgerDecimals } from '../boing/nativeUnit';
import { MULTISIG_MAX_OWNERS } from '../boing/bincode';
import { multisigAccountId } from '../boing/accessList';
import { explorerAccountUrl } from '../boing/explorerLinks';
import { resolveRecipient } from '../boing/names';
import {
  discoverMultisigsWithCreator,
  getMultisig,
  hasApproved,
  isLastApproval,
  isOwner,
  multisigActionConfirmLines,
  multisigActionFromJson,
  multisigActiveAt,
  proposalActionHash,
  proposalExpiry,
  sendMultisigPayload,
  type GetMultisigResult,
  type MultisigJson,
  type MultisigProposalJson,
  type MultisigTxContext,
} from '../boing/multisig';
import { shortAddress } from '../boing/qr';
import type { AccountId, MultisigAction } from '../boing/types';
import { accountIdFromHex, accountIdToHex } from '../boing/types';
import type { NetworkAdapter } from '../networks/types';
import {
  addMultisigWatchEntry,
  listMultisigWatchlist,
  removeMultisigWatchEntry,
  type MultisigWatchEntry,
} from '../storage/multisigWatchlist';
import { useExplorerBase } from './useExplorerBase';
import styles from '../screens/Dashboard.module.css';

export type MultisigPanelProps = {
  accountId: AccountId;
  network: NetworkAdapter;
  getPrivateKey: () => Uint8Array | null;
  onTx?: (hash: string, summary: string) => void;
};

type Loaded = { entry: MultisigWatchEntry; result: GetMultisigResult | null; error?: string };

type ProposeForm = { multisigHex: string; kind: 'transfer' | 'set_owners'; to: string; amount: string; owners: string; threshold: string; days: string };

const STATUS_LABEL: Record<MultisigProposalJson['status'], string> = {
  open: 'Open',
  executed: 'Executed',
  expired: 'Expired',
  voided: 'Voided (owners changed)',
};

function hex0(h: string): string {
  return h.replace(/^0x/i, '').toLowerCase();
}

function utc(secs: number): string {
  return new Date(secs * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
}

/** Splits a textarea of owners (one per line, or comma separated) into trimmed entries. */
export function splitOwnerInput(raw: string): string[] {
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

async function resolveOwners(rpcUrl: string, raw: string): Promise<AccountId[]> {
  const out: AccountId[] = [];
  for (const item of splitOwnerInput(raw)) {
    const r = await resolveRecipient(rpcUrl, item);
    if (!r.ok) throw new Error(`${item}: ${r.error}`);
    out.push(accountIdFromHex(r.hex));
  }
  return out;
}

/** Transfer → Multisig: create a shared account, propose payments or owner changes, approve (the last approval executes). */
export function MultisigPanel(p: MultisigPanelProps) {
  const rpcUrl = p.network.config.rpcUrl;
  const networkId = p.network.config.id;
  const isTestnet = p.network.config.isTestnet !== false;
  const me = accountIdToHex(p.accountId);
  const explorerBase = useExplorerBase(p.network.config);
  const [decimals, setDecimals] = useState(() => knownLedgerDecimals(rpcUrl));
  const [list, setList] = useState<Loaded[] | null>(null);
  const [active, setActive] = useState<boolean | null>(null);
  const [activeFrom, setActiveFrom] = useState<number | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [ok, setOk] = useState('');
  const [showCreate, setShowCreate] = useState(false);
  const [owners, setOwners] = useState('');
  const [threshold, setThreshold] = useState('2');
  const [addHex, setAddHex] = useState('');
  const [propose, setPropose] = useState<ProposeForm | null>(null);
  /** Multisigs found in history that another account created (id -> creator). */
  const [createdBy, setCreatedBy] = useState<Record<string, string>>({});

  const ctx = useCallback((): MultisigTxContext => {
    const pk = p.getPrivateKey();
    if (!pk) throw new Error('Wallet locked');
    return {
      rpcUrl,
      sender: p.accountId,
      privateKey: pk,
      getNonce: () => p.network.getNonce(p.accountId),
      submit: (hex) => p.network.submitTransaction(hex),
    };
  }, [p, rpcUrl]);

  const reload = useCallback(async () => {
    try {
      void currentLedgerDecimals(rpcUrl).then(setDecimals).catch(() => {});
      // Probe activation with the zero account (any id answers with active_from_height).
      const probe = await getMultisig(rpcUrl, '00'.repeat(32), 'open').catch(() => null);
      setActive(multisigActiveAt(probe));
      setActiveFrom(probe?.active_from_height ?? null);
      const discovered = await discoverMultisigsWithCreator(rpcUrl, me).catch(() => []);
      const others: Record<string, string> = {};
      for (const d of discovered) {
        await addMultisigWatchEntry(me, networkId, { multisigHex: d.id });
        if (d.creator !== me) others[d.id] = d.creator;
      }
      setCreatedBy(others);
      const entries = await listMultisigWatchlist(me, networkId);
      const loaded = await Promise.all(
        entries.map(async (entry): Promise<Loaded> => {
          try {
            return { entry, result: await getMultisig(rpcUrl, entry.multisigHex, 'all') };
          } catch (e) {
            return { entry, result: null, error: describeWalletError(e) };
          }
        })
      );
      setList(loaded);
    } catch (e) {
      setError(describeWalletError(e));
      setList([]);
    }
  }, [rpcUrl, me, networkId]);

  useEffect(() => {
    void reload();
  }, [reload]);

  async function run(label: string, summary: string, fn: () => Promise<string>) {
    setError('');
    setOk('');
    setBusy(label);
    try {
      const hash = await fn();
      if (hash) p.onTx?.(hash, summary);
      setOk(`${summary}: submitted${hash ? ` (${hash.slice(0, 12)}…)` : ''}`);
      window.setTimeout(() => void reload(), 3000);
      return true;
    } catch (e) {
      setError(describeWalletError(e));
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function create() {
    let ownerIds: AccountId[];
    try {
      ownerIds = await resolveOwners(rpcUrl, owners);
    } catch (e) {
      setError(describeWalletError(e));
      return;
    }
    const t = Number(threshold);
    // Confirm step: names are resolved by now, so show the full addresses that will be signed.
    const notOwner = !ownerIds.some((o) => accountIdToHex(o) === me);
    const confirmText = [
      `Create a ${t}-of-${ownerIds.length} multisig?`,
      '',
      'Owners:',
      ...ownerIds.map((o) => `0x${accountIdToHex(o)}${accountIdToHex(o) === me ? ' (you)' : ''}`),
      '',
      ...(notOwner ? ['You are not one of the owners, so you will not be able to propose or approve.', ''] : []),
      'Send it funds only after it shows up under "Your multisigs".',
    ].join('\n');
    if (!window.confirm(confirmText)) return;
    const done = await run('create', `Create ${t}-of-${ownerIds.length} multisig`, async () => {
      const r = await sendMultisigPayload(ctx(), { kind: 'multisig_create', owners: ownerIds, threshold: t });
      const id = accountIdToHex(multisigAccountId(p.accountId, r.nonce));
      await addMultisigWatchEntry(me, networkId, { multisigHex: id });
      return r.txHash;
    });
    if (done) {
      setShowCreate(false);
      setOwners('');
    }
  }

  async function addExisting() {
    setError('');
    const r = await resolveRecipient(rpcUrl, addHex);
    if (!r.ok) {
      setError(r.error);
      return;
    }
    const res = await getMultisig(rpcUrl, r.hex, 'open').catch(() => null);
    if (res && res.multisig == null && multisigActiveAt(res)) {
      setError('That account is not a multisig.');
      return;
    }
    await addMultisigWatchEntry(me, networkId, { multisigHex: r.hex });
    setAddHex('');
    void reload();
  }

  async function submitProposal(m: MultisigJson, f: ProposeForm) {
    let action: MultisigAction;
    try {
      if (f.kind === 'transfer') {
        const to = await resolveRecipient(rpcUrl, f.to);
        if (!to.ok) throw new Error(to.error);
        const amount = parseDecimalAmount(f.amount.trim(), decimals);
        if (amount == null || amount <= 0n) throw new Error('Enter an amount above zero');
        if (amount > BigInt(m.balance)) throw new Error('The multisig does not hold that much BOING');
        action = { kind: 'transfer', to: accountIdFromHex(to.hex), amount };
      } else {
        const ownerIds = await resolveOwners(rpcUrl, f.owners);
        action = { kind: 'set_owners', owners: ownerIds, threshold: Number(f.threshold) };
      }
    } catch (e) {
      setError(describeWalletError(e));
      return;
    }
    const days = Number(f.days) || 7;
    const multisig = accountIdFromHex(m.account);
    const runsNow = m.threshold <= 1;
    // Confirm step with the resolved, full addresses (a .boing name or a pasted look-alike is checked here).
    const confirmText = [
      `Propose on multisig 0x${hex0(m.account)}:`,
      '',
      ...multisigActionConfirmLines(action, m, decimals, me),
      '',
      runsNow
        ? 'This multisig needs only 1 approval, so the action runs as soon as you send this.'
        : `Counts as your approval (1 of ${m.threshold}). Expires in ${days} day${days === 1 ? '' : 's'}.`,
    ].join('\n');
    if (!window.confirm(confirmText)) return;
    const summary =
      action.kind === 'transfer'
        ? `Propose sending ${formatNative(action.amount, decimals)} BOING from multisig ${shortAddress(m.account, 6, 4)}`
        : `Propose owners ${action.threshold} of ${action.owners.length} on ${shortAddress(m.account, 6, 4)}`;
    const done = await run('propose', runsNow ? `${summary} (runs now, 1-of-N)` : summary, async () => {
      const r = await sendMultisigPayload(ctx(), { kind: 'multisig_propose', multisig, action, expires_at: proposalExpiry(days) });
      return r.txHash;
    });
    if (done) setPropose(null);
  }

  function approve(m: MultisigJson, prop: MultisigProposalJson) {
    const last = isLastApproval(m, prop);
    if (last && prop.action.type === 'transfer' && BigInt(prop.action.amount) > BigInt(m.balance)) {
      setError('The multisig cannot cover this transfer yet. Top it up first, or the approval will fail.');
      return;
    }
    const verb = last ? 'Approve and execute' : 'Approve';
    let lines: string[];
    try {
      lines = multisigActionConfirmLines(multisigActionFromJson(prop.action), m, decimals, me);
    } catch (e) {
      setError(describeWalletError(e));
      return;
    }
    // Confirm step: the approval that reaches the threshold moves funds at once, so show exactly what runs.
    const confirmText = [
      `${verb} proposal #${prop.id} on multisig 0x${hex0(m.account)}?`,
      '',
      ...lines,
      '',
      last
        ? 'This is the last approval needed: the action runs in this transaction.'
        : `Adds your approval (${prop.approvals + 1} of ${m.threshold}).`,
    ].join('\n');
    if (!window.confirm(confirmText)) return;
    void run(`approve-${m.account}-${prop.id}`, `${verb} proposal #${prop.id} on ${shortAddress(m.account, 6, 4)}`, async () => {
      const r = await sendMultisigPayload(ctx(), {
        kind: 'multisig_approve',
        multisig: accountIdFromHex(m.account),
        proposal_id: BigInt(prop.id),
        action_hash: proposalActionHash(prop, multisigActionFromJson(prop.action)),
      });
      return r.txHash;
    });
  }

  const ownerCount = useMemo(() => splitOwnerInput(owners).length, [owners]);
  const disabledReason =
    active === false
      ? activeFrom != null
        ? `Multisig starts at block ${activeFrom.toLocaleString()} on this network.`
        : 'Multisig is not active on this network yet. You can still view multisigs here.'
      : null;

  const actionText = (a: MultisigProposalJson['action']) =>
    a.type === 'transfer'
      ? `Send ${a.amount_boing ?? formatNative(a.amount, decimals)} BOING to ${shortAddress(a.to, 8, 6)}`
      : `Change owners to ${a.threshold} of ${a.owners.length}`;

  return (
    <section className={styles.section} data-testid="multisig-panel">
      <h2 className={styles.sectionTitle}>Multisig</h2>
      <p className={styles.faucetHint}>
        A multisig is a shared account with no private key. Funds leave it only when enough owners approve. Fund it with a normal
        transfer to its address. The approval that reaches the threshold runs the action.
      </p>
      {disabledReason && (
        <p className={styles.addressHint} data-testid="multisig-disabled">
          {disabledReason}
        </p>
      )}

      <div className={styles.nameActions}>
        <button
          type="button"
          className={styles.copyBtn}
          onClick={() => setShowCreate((v) => !v)}
          disabled={Boolean(busy) || active === false}
          data-testid="multisig-new"
        >
          {showCreate ? 'Cancel' : 'New multisig'}
        </button>
      </div>

      {showCreate && (
        <div className={styles.form} data-testid="multisig-create-form">
          <label className={styles.addressHint} htmlFor="multisig-owners">
            Owners: addresses or names, one per line (1 to {MULTISIG_MAX_OWNERS}). Include yourself if you want to approve.
          </label>
          <textarea
            id="multisig-owners"
            className={styles.input}
            rows={4}
            value={owners}
            onChange={(e) => setOwners(e.target.value)}
            placeholder={`0x${me}\nalice.boing`}
            data-testid="multisig-owners"
            disabled={Boolean(busy)}
          />
          <div className={styles.sendAmountRow}>
            <label className={styles.addressHint} htmlFor="multisig-threshold">
              Approvals needed
            </label>
            <select
              id="multisig-threshold"
              className={styles.input}
              value={threshold}
              onChange={(e) => setThreshold(e.target.value)}
              data-testid="multisig-threshold"
              disabled={Boolean(busy)}
            >
              {Array.from({ length: Math.max(1, Math.min(ownerCount, MULTISIG_MAX_OWNERS)) }, (_, i) => i + 1).map((n) => (
                <option key={n} value={n}>
                  {n} of {Math.max(ownerCount, 1)}
                </option>
              ))}
            </select>
          </div>
          <button
            type="button"
            className={styles.primary}
            disabled={Boolean(busy) || ownerCount < 1 || Number(threshold) > ownerCount}
            onClick={() => void create()}
            data-testid="multisig-create"
          >
            {busy === 'create' ? 'Creating…' : 'Create multisig'}
          </button>
        </div>
      )}

      {error && (
        <p className={styles.error} role="alert" data-testid="multisig-error">
          {error}
        </p>
      )}
      {ok && (
        <p className={styles.success} data-testid="multisig-ok">
          {ok}
        </p>
      )}

      <h3 className={styles.sectionTitle}>Your multisigs</h3>
      {list == null ? (
        <p className={styles.addressHint}>Loading…</p>
      ) : list.length === 0 ? (
        <p className={styles.addressHint} data-testid="multisig-empty">
          None yet. Create one, or add one you were made an owner of by its address.
        </p>
      ) : (
        <ul className={styles.txHistoryList} aria-label="Your multisigs" data-testid="multisig-list">
          {list.map(({ entry, result, error: loadError }) => {
            const m = result?.multisig ?? null;
            const owner = m ? isOwner(m, me) : false;
            const link = explorerAccountUrl(explorerBase, entry.multisigHex, isTestnet);
            return (
              <li key={entry.multisigHex} className={styles.nameRow} data-testid="multisig-row">
                <div className={styles.nameRowHead}>
                  <strong title={`0x${entry.multisigHex}`}>{shortAddress(entry.multisigHex, 8, 6)}</strong>
                  {m && (
                    <span className={styles.nameBadge}>
                      {m.threshold} of {m.owners.length}
                    </span>
                  )}
                  {m && <span className={styles.addressHint}>{m.balance_boing ?? formatNative(m.balance, decimals)} BOING</span>}
                </div>
                {loadError && <span className={styles.error}>{loadError}</span>}
                {!loadError && result && !m && (
                  <span className={styles.addressHint}>
                    Not created yet (or not a multisig). If you just created it, it appears after the next block. Do not send funds to
                    this address until it shows owners here.
                  </span>
                )}
                {m && !owner && <span className={styles.addressHint}>You are not an owner of this multisig (view only).</span>}
                {m && createdBy[entry.multisigHex] && (
                  <span className={styles.addressHint} data-testid="multisig-created-by-other">
                    Created by {shortAddress(createdBy[entry.multisigHex], 8, 6)}, who named you an owner. Anyone can do that: check
                    every owner before you send it funds.
                  </span>
                )}
                {m && (
                  <details>
                    <summary className={styles.addressHint}>Owners</summary>
                    <ul>
                      {m.owners.map((o) => (
                        <li key={o} className={styles.addressHint} title={o}>
                          {shortAddress(o, 10, 8)}
                          {o.replace(/^0x/, '').toLowerCase() === me ? ' (you)' : ''}
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
                <div className={styles.nameActions}>
                  {/* Only an existing multisig: funds sent to an id whose create never landed are lost. */}
                  {m && (
                    <button
                      type="button"
                      className={styles.copyBtn}
                      onClick={() => void navigator.clipboard?.writeText(`0x${entry.multisigHex}`)}
                    >
                      Copy address
                    </button>
                  )}
                  {link && (
                    <a className={styles.copyBtn} href={link} target="_blank" rel="noopener noreferrer">
                      Explorer
                    </a>
                  )}
                  {m && owner && (
                    <button
                      type="button"
                      className={styles.copyBtn}
                      disabled={Boolean(busy) || active === false}
                      onClick={() =>
                        setPropose({ multisigHex: entry.multisigHex, kind: 'transfer', to: '', amount: '', owners: '', threshold: String(m.threshold), days: '7' })
                      }
                      data-testid="multisig-propose-open"
                    >
                      New proposal
                    </button>
                  )}
                  <button
                    type="button"
                    className={styles.copyBtn}
                    disabled={Boolean(busy)}
                    onClick={() => void removeMultisigWatchEntry(me, networkId, entry.multisigHex).then(() => reload())}
                  >
                    Hide
                  </button>
                </div>

                {m && propose?.multisigHex === entry.multisigHex && (
                  <div className={styles.form} data-testid="multisig-propose-form">
                    <select
                      className={styles.input}
                      value={propose.kind}
                      onChange={(e) => setPropose({ ...propose, kind: e.target.value as ProposeForm['kind'] })}
                      aria-label="Proposal type"
                    >
                      <option value="transfer">Send BOING</option>
                      <option value="set_owners">Change owners</option>
                    </select>
                    {propose.kind === 'transfer' ? (
                      <>
                        <input
                          className={styles.input}
                          placeholder="Recipient (address or name.boing)"
                          value={propose.to}
                          onChange={(e) => setPropose({ ...propose, to: e.target.value })}
                          aria-label="Recipient"
                          data-testid="multisig-propose-to"
                        />
                        <input
                          className={styles.input}
                          placeholder="Amount (BOING)"
                          inputMode="decimal"
                          value={propose.amount}
                          onChange={(e) => setPropose({ ...propose, amount: e.target.value })}
                          aria-label="Amount"
                          data-testid="multisig-propose-amount"
                        />
                      </>
                    ) : (
                      <>
                        <textarea
                          className={styles.input}
                          rows={3}
                          placeholder="New owners, one per line"
                          value={propose.owners}
                          onChange={(e) => setPropose({ ...propose, owners: e.target.value })}
                          aria-label="New owners"
                        />
                        <input
                          className={styles.input}
                          inputMode="numeric"
                          placeholder="Approvals needed"
                          value={propose.threshold}
                          onChange={(e) => setPropose({ ...propose, threshold: e.target.value })}
                          aria-label="New threshold"
                        />
                      </>
                    )}
                    <label className={styles.addressHint}>
                      Expires in{' '}
                      <select value={propose.days} onChange={(e) => setPropose({ ...propose, days: e.target.value })} aria-label="Expires in days">
                        {['1', '3', '7', '14', '30', '90'].map((d) => (
                          <option key={d} value={d}>
                            {d} day{d === '1' ? '' : 's'}
                          </option>
                        ))}
                      </select>
                    </label>
                    <p className={styles.addressHint}>
                      Proposing counts as your approval.
                      {m.threshold <= 1 ? ' This multisig needs only one approval, so it runs right away.' : ''}
                    </p>
                    <div className={styles.sendAmountRow}>
                      <button
                        type="button"
                        className={styles.primary}
                        disabled={Boolean(busy)}
                        onClick={() => void submitProposal(m, propose)}
                        data-testid="multisig-propose-submit"
                      >
                        {busy === 'propose' ? 'Submitting…' : 'Propose'}
                      </button>
                      <button type="button" className={styles.maxBtn} onClick={() => setPropose(null)}>
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                {m && m.proposals.length > 0 && (
                  <ul className={styles.txHistoryList} aria-label="Proposals" data-testid="multisig-proposals">
                    {m.proposals.map((prop) => {
                      const mine = hasApproved(prop, me);
                      const canApprove = owner && prop.status === 'open' && !mine && active !== false;
                      const last = isLastApproval(m, prop);
                      return (
                        <li key={prop.id} className={styles.nameRow} data-testid="multisig-proposal">
                          <div className={styles.nameRowHead}>
                            <strong>#{prop.id}</strong>
                            <span className={styles.nameBadge}>{STATUS_LABEL[prop.status]}</span>
                            <span className={styles.addressHint}>
                              {prop.approvals} of {m.threshold} approvals
                            </span>
                          </div>
                          <span>{actionText(prop.action)}</span>
                          {prop.status === 'open' && <span className={styles.addressHint}>Expires {utc(prop.expires_at)}</span>}
                          {mine && prop.status === 'open' && <span className={styles.addressHint}>You approved this.</span>}
                          {canApprove && (
                            <div className={styles.nameActions}>
                              <button
                                type="button"
                                className={styles.copyBtn}
                                disabled={Boolean(busy)}
                                onClick={() => approve(m, prop)}
                                data-testid="multisig-approve"
                              >
                                {busy === `approve-${m.account}-${prop.id}` ? 'Submitting…' : last ? 'Approve and execute' : 'Approve'}
                              </button>
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      )}

      <div className={styles.sendAmountRow}>
        <input
          className={styles.input}
          placeholder="Add a multisig by address"
          value={addHex}
          onChange={(e) => setAddHex(e.target.value)}
          aria-label="Multisig address"
          data-testid="multisig-add-input"
        />
        <button type="button" className={styles.maxBtn} disabled={!addHex.trim()} onClick={() => void addExisting()} data-testid="multisig-add">
          Add
        </button>
      </div>
    </section>
  );
}
