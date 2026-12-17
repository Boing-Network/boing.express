import { describeWalletError } from '../boing/errorMessages';
import { buildAndSubmit } from '../boing/submitRetry';
import { useCallback, useEffect, useState } from 'react';
import { boingNumber, formatNative, knownLedgerDecimals } from '../boing/nativeUnit';
import type { AccountId } from '../boing/types';
import { accountIdFromHex, accountIdToHex } from '../boing/types';
import { buildSignedTransactionHex, signingChainIdForRpc } from '../boing/signing';
import { suggestedAccessList } from '../boing/accessList';
import type { Payload, Transaction } from '../boing/types';
import * as rpc from '../boing/rpc';
import {
  buildRegisterPayload,
  bytesToHex,
  canUnjail,
  generateNodeSecret,
  nodeIdFromSecret,
  parseNodeSecretHex,
  registrationAvailability,
  validatorsOwnedBy,
  type ValidatorEntry,
  type ValidatorsReport,
} from '../boing/openValidator';
import type { NetworkAdapter } from '../networks/types';
import type { TxHistoryEntry } from '../storage/txHistory';
import styles from '../screens/Dashboard.module.css';

interface Props {
  network: NetworkAdapter;
  accountId: AccountId;
  getPrivateKey: () => Uint8Array | null;
  onSubmitted: (txHash: string, type: TxHistoryEntry['type']) => void;
}


function short(hex: string): string {
  const h = hex.replace(/^0x/, '');
  return `0x${h.slice(0, 8)}…${h.slice(-6)}`;
}

export function ValidatorPanel({ network, accountId, getPrivateKey, onSubmitted }: Props) {
  // Bond amounts: the node's `bond_boing` when present, else the ledger `bond` converted (never raw base units).
  const bondBoing = (boing?: string | null, raw?: string | null, dflt = '100') =>
    boingNumber(boing, raw, knownLedgerDecimals(network.config.rpcUrl)) ?? dflt;
  const rpcUrl = network.config.rpcUrl;
  const ownerHex = accountIdToHex(accountId);
  const [report, setReport] = useState<ValidatorsReport | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [nodeKeyInput, setNodeKeyInput] = useState('');
  const [generatedShown, setGeneratedShown] = useState(false);
  const [nodeKeyVisible, setNodeKeyVisible] = useState(false);
  const [nodeKeyCopied, setNodeKeyCopied] = useState(false);
  const [nodeKeySaved, setNodeKeySaved] = useState(false);
  const [nodeIdPreview, setNodeIdPreview] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [pendingUnbond, setPendingUnbond] = useState<{ amount: string; unlock: number } | null>(null);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      const r = (await rpc.getValidators(rpcUrl)) as ValidatorsReport;
      setReport(r);
      setLoadError(null);
    } catch (e) {
      setReport(null);
      setLoadError(describeWalletError(e));
    } finally {
      setLoading(false);
    }
    if (network.getUnbondStatus) {
      try {
        const u = await network.getUnbondStatus(accountId);
        setPendingUnbond(u.pendingUnbond !== '0' ? { amount: u.pendingUnbond, unlock: u.unlockHeight } : null);
      } catch {
        setPendingUnbond(null);
      }
    }
  }, [rpcUrl, network, accountId]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // Derive the node id locally as the key is typed (key itself never leaves this component).
  useEffect(() => {
    let cancelled = false;
    if (!nodeKeyInput.trim()) {
      setNodeIdPreview(null);
      return;
    }
    try {
      const seed = parseNodeSecretHex(nodeKeyInput);
      void nodeIdFromSecret(seed).then((id) => {
        if (!cancelled) setNodeIdPreview(accountIdToHex(id));
      });
    } catch {
      setNodeIdPreview(null);
    }
    return () => {
      cancelled = true;
    };
  }, [nodeKeyInput]);

  async function send(payload: Payload, type: TxHistoryEntry['type'], label: string) {
    setError('');
    setSuccess('');
    const pk = getPrivateKey();
    if (!pk) {
      setError('Wallet locked');
      return false;
    }
    setBusy(true);
    try {
      const chainId = await signingChainIdForRpc(network.config.rpcUrl);
      const res = await buildAndSubmit(network, accountId, (nonce) => {
        const tx: Transaction = { nonce, sender: accountId, payload, access_list: suggestedAccessList(accountId, payload) };
        return buildSignedTransactionHex(tx, pk, chainId);
      });
      if (!res.success) {
        setError(res.error ?? 'Submit failed');
        return false;
      }
      if (res.txHash) onSubmitted(res.txHash, type);
      setSuccess(`${label} submitted${res.txHash ? `. Tx: ${res.txHash.slice(0, 18)}…` : ''}`);
      setTimeout(() => void refresh(), 3000);
      return true;
    } catch (e) {
      setError(describeWalletError(e));
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function handleRegister(e: React.FormEvent) {
    e.preventDefault();
    if (!nodeKeySaved) return;
    let seed: Uint8Array;
    try {
      seed = parseNodeSecretHex(nodeKeyInput);
    } catch (err) {
      setError(describeWalletError(err));
      return;
    }
    const payload = await buildRegisterPayload(accountId, seed, await signingChainIdForRpc(rpcUrl));
    seed.fill(0);
    const ok = await send(payload, 'validator_register', 'Registration');
    if (ok) {
      setNodeKeyInput('');
      setGeneratedShown(false);
      setNodeKeyVisible(false);
      setNodeKeyCopied(false);
      setNodeKeySaved(false);
    }
  }

  async function handleCopyNodeKey() {
    const key = nodeKeyInput.trim();
    if (!key) return;
    try {
      await navigator.clipboard.writeText(key);
      setNodeKeyCopied(true);
    } catch {
      setError('Copy failed. Choose Show and select the key manually.');
    }
  }

  function handleGenerate() {
    const seed = generateNodeSecret();
    setNodeKeyInput(bytesToHex(seed));
    seed.fill(0);
    setGeneratedShown(true);
    setNodeKeyCopied(false);
    setNodeKeySaved(false);
  }

  const avail = registrationAvailability(report);
  const mine = validatorsOwnedBy(report, ownerHex);
  const height = report?.height ?? 0;
  const open = report?.open ?? null;
  const thresholdPct = open ? open.miss_threshold_bps / 100 : 10;

  function row(v: ValidatorEntry, actions: boolean) {
    const nodeId = accountIdFromHex(v.id);
    return (
      <li key={v.id} className={styles.vRow} data-testid={`validator-row-${v.id.replace(/^0x/, '').slice(0, 8)}`}>
        <div>
          <strong className={styles.vId}>{short(v.id)}</strong> <span className={styles.txType}>{v.kind}</span>{' '}
          <span className={`${styles.vStatus} ${styles['vStatus_' + v.status] ?? ''}`} data-testid="validator-status">
            {v.status}
            {v.status === 'jailed' && v.jailed_until != null ? ` until block ${v.jailed_until}` : ''}
            {v.in_set ? ' · in set' : ''}
          </span>
        </div>
        <div className={styles.faucetHint} data-testid="validator-stats">
          {v.status === 'jailed' ? 'Since jailing: ' : ''}Uptime {v.uptime_pct.toFixed(1)}% · missed {v.missed_proposals}/
          {v.scheduled_proposals} blocks · bond {bondBoing(v.bond_boing, v.bond, '?')} BOING
        </div>
        {v.status === 'jailed' && (
          <div className={styles.faucetHint} data-testid="validator-last-jail">
            {v.last_jail
              ? `At jailing (block ${v.last_jail.jailed_at}): uptime ${v.last_jail.uptime_pct.toFixed(1)}% · missed ${v.last_jail.missed_proposals}/${v.last_jail.scheduled_proposals} blocks`
              : 'At jailing: stats not recorded by this node'}
          </div>
        )}
        {actions && (
          <div className={styles.qaButtonRow}>
            {(v.status === 'pending' || v.status === 'active' || v.status === 'jailed') && (
              <button
                type="button"
                className={styles.secondary}
                disabled={busy}
                data-testid="validator-deregister"
                onClick={() => void send({ kind: 'validator_deregister', node_id: nodeId }, 'validator_deregister', 'Deregistration')}
              >
                Deregister
              </button>
            )}
            {v.status === 'jailed' && (
              <button
                type="button"
                className={styles.primary}
                disabled={busy || !canUnjail(v, height)}
                data-testid="validator-unjail"
                onClick={() => void send({ kind: 'validator_unjail', node_id: nodeId }, 'validator_unjail', 'Unjail')}
              >
                {canUnjail(v, height) ? 'Unjail' : `Unjail after block ${v.jailed_until}`}
              </button>
            )}
          </div>
        )}
      </li>
    );
  }

  return (
    <section className={styles.section} data-testid="validator-panel">
      <h2 className={styles.sectionTitle}>Become a validator</h2>
      <details className={styles.subDetails}>
        <summary className={styles.addressHint}>How it works</summary>
        <ol className={styles.stepList} data-testid="validator-steps">
          <li>
            Run a synced node with <code className={styles.inlineCode}>BOING_VALIDATOR=1</code> and{' '}
            <code className={styles.inlineCode}>BOING_VALIDATOR_KEY</code>.
          </li>
          <li>
            Register here: locks a {bondBoing(open?.bond_boing, open?.bond)} BOING bond; join at the next epoch (every{' '}
            {open?.epoch_len ?? 100} blocks).
          </li>
          <li>
            Stay online: keep uptime above {100 - thresholdPct}% or you are jailed (bond kept). Unjail after the cooldown.
          </li>
          <li>Deregister to leave; bond unbonds ~100 blocks, then claim it back.</li>
        </ol>
      </details>
      {loading && !report && !loadError && <p className={styles.addressHint}>Loading…</p>}

      {(avail.state === 'unsupported' || avail.state === 'not_open' || avail.state === 'scheduled') && !loading && (
        <div data-testid="validator-coming-soon">
          <p className={styles.addressHint}>
            {avail.state === 'scheduled'
              ? `Registration opens at block ${avail.activationHeight} (now ${avail.height}).`
              : 'Open validator registration: coming soon.'}
          </p>
        </div>
      )}

      {report && (
        <div className={styles.statGridWrap}>
        <dl className={styles.statGrid} data-testid="validator-summary">
          <div className={styles.stat}>
            <dt>Mode</dt>
            <dd>{report.mode}</dd>
          </div>
          <div className={styles.stat}>
            <dt>Block</dt>
            <dd data-testid="validator-stat-height">{report.height}</dd>
          </div>
          <div className={styles.stat}>
            <dt>Validators</dt>
            <dd>{report.validator_count}</dd>
          </div>
          {open?.next_epoch_height != null && (
            <div className={styles.stat}>
              <dt>Next epoch</dt>
              <dd data-testid="validator-stat-next-epoch">{open.next_epoch_height}</dd>
            </div>
          )}
          {open && (
            <div className={styles.stat}>
              <dt>Bond</dt>
              <dd title={`${open.bond} (ledger units)`}>{bondBoing(open.bond_boing, open.bond)} BOING</dd>
            </div>
          )}
        </dl>
        </div>
      )}
      {loadError && (
        <p className={styles.faucetHint} data-testid="validator-load-error">
          Could not load validators from this node ({loadError}).
        </p>
      )}

      {avail.state === 'open' && (
        <>
          {mine.length > 0 && (
            <>
              <h3 className={styles.sectionTitle}>Your validators</h3>
              <ul className={styles.vList}>{mine.map((v) => row(v, true))}</ul>
            </>
          )}
          {mine.length === 0 && (
            <form onSubmit={handleRegister} className={styles.form} data-testid="validator-register-form">
              <p className={styles.addressHint} role="note" data-testid="validator-key-warning">
                Node key stays in this tab — never stored or sent anywhere. Save it to your node config before registering.
              </p>
              <label className={styles.fieldLabel} htmlFor="validator-node-key-input">
                <span>Node key</span>
              </label>
              <div className={styles.inputGroup}>
              <input
                id="validator-node-key-input"
                type={nodeKeyVisible ? 'text' : 'password'}
                autoComplete="off"
                spellCheck={false}
                placeholder="64 hex characters"
                value={nodeKeyInput}
                onChange={(e) => {
                  setNodeKeyInput(e.target.value);
                  setGeneratedShown(false);
                  setNodeKeyCopied(false);
                  setNodeKeySaved(false);
                }}
                className={styles.input}
                aria-label="Node key"
                data-testid="validator-node-key"
              />
              <button type="button" className={styles.ghostBtn} onClick={handleGenerate} title="Generate a new node key locally" data-testid="validator-generate">
                Generate
              </button>
              </div>
              <div className={styles.qaButtonRow}>
                <button
                  type="button"
                  className={styles.ghostBtn}
                  onClick={() => setNodeKeyVisible((v) => !v)}
                  disabled={!nodeKeyInput}
                  aria-pressed={nodeKeyVisible}
                  aria-controls="validator-node-key-input"
                  data-testid="validator-node-key-toggle"
                >
                  {nodeKeyVisible ? 'Hide' : 'Show'}
                </button>
                <button
                  type="button"
                  className={styles.ghostBtn}
                  onClick={() => void handleCopyNodeKey()}
                  disabled={!nodeKeyInput.trim()}
                  data-testid="validator-node-key-copy"
                >
                  {nodeKeyCopied ? 'Copied' : 'Copy'}
                </button>
              </div>
              {generatedShown && (
                <p className={styles.addressHint} data-testid="validator-generated-hint">
                  Copy the key into your node config now (BOING_VALIDATOR_KEY). It is never saved, so it won&apos;t be shown again once you register or close the wallet.
                </p>
              )}
              {nodeIdPreview && (
                <label className={styles.addressHint} data-testid="validator-node-key-saved">
                  <input
                    type="checkbox"
                    checked={nodeKeySaved}
                    onChange={(e) => setNodeKeySaved(e.target.checked)}
                    data-testid="validator-node-key-saved-checkbox"
                  />{' '}
                  I&apos;ve saved my node key. It won&apos;t be shown again after I register.
                </label>
              )}
              {nodeIdPreview && (
                <p className={styles.addressHint} data-testid="validator-node-id">
                  Node id: <code className={styles.inlineCode}>{short(nodeIdPreview)}</code>
                </p>
              )}
              <button type="submit" className={`${styles.primary} ${styles.fullWidth}`} disabled={busy || !nodeIdPreview || !nodeKeySaved} data-testid="validator-register">
                {busy ? 'Submitting…' : `Register (${bondBoing(open?.bond_boing, open?.bond)} BOING)`}
              </button>
            </form>
          )}
        </>
      )}

      {pendingUnbond && network.buildClaimUnbond && (
        <div className={styles.form} data-testid="validator-claim">
          <p className={styles.faucetHint}>
            {formatNative(pendingUnbond.amount, knownLedgerDecimals(network.config.rpcUrl))} BOING unbonding
            {pendingUnbond.unlock > height ? `, unlocks at block ${pendingUnbond.unlock}` : ', ready to claim'}.
          </p>
          <button
            type="button"
            className={styles.primary}
            disabled={busy || pendingUnbond.unlock > height}
            onClick={() => void send({ kind: 'claim_unbond' }, 'claim_unbond', 'Claim')}
          >
            Claim unbond
          </button>
        </div>
      )}

      {error && <p className={styles.error}>{error}</p>}
      {success && (
        <p className={styles.success} role="status" data-testid="validator-success">
          {success}
        </p>
      )}

      {report && report.validators.length > 0 && (
        <details className={styles.collapsible} open={avail.state === 'open'} data-testid="validator-all">
          <summary>
            All validators <span className={styles.countBadge}>{report.validators.length}</span>
          </summary>
          <ul className={styles.vList} data-testid="validator-list">
            {report.validators.map((v) => row(v, false))}
          </ul>
        </details>
      )}
      <div className={styles.toolbarRow}>
        <button type="button" className={styles.ghostBtn} onClick={() => void refresh()} disabled={loading} data-testid="validator-refresh">
          {loading ? 'Refreshing…' : '↻ Refresh'}
        </button>
      </div>
    </section>
  );
}
