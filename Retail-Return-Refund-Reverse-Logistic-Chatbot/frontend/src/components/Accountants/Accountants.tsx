import { useState, useEffect, useCallback } from 'react';
import { Wallet, Clock, Loader2, CheckCircle2, AlertTriangle, FileSpreadsheet, ShieldAlert } from 'lucide-react';
import { usePortalAuth } from '../../auth/AuthContext';
import {
  confirmAccountantRefund,
  fetchAccountantRefunds,
  smartRetryAccountantRefund,
  fetchAccountantDailyLedger,
} from '../../services/portalApi';
import type { AccountantRefundItem, RefundStatus } from '../../types/portal';
import { PortalLayout } from '../PortalLayout';
import './Accountants.css';

const USD_FORMATTER = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 2,
});

function formatUsd(amount: number): string {
  return USD_FORMATTER.format(amount);
}

function statusBadgeClass(status: RefundStatus): string {
  if (status === 'Completed') return 'ac-badge ac-badge-done';
  if (status === 'Processing') return 'ac-badge ac-badge-progress';
  if (status === 'Failed') return 'ac-badge ac-badge-failed';
  return 'ac-badge ac-badge-pending';
}

export function Accountants() {
  const { user, logout } = usePortalAuth();
  const [items, setItems] = useState<AccountantRefundItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | RefundStatus>('ALL');
  const [selectedItem, setSelectedItem] = useState<AccountantRefundItem | null>(null);
  const [confirmMode, setConfirmMode] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState('');
  const [toast, setToast] = useState('');
  const [ledger, setLedger] = useState<Awaited<ReturnType<typeof fetchAccountantDailyLedger>> | null>(null);
  const [ledgerLoading, setLedgerLoading] = useState(false);

  const loadRefunds = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    setError('');
    try {
      const data = await fetchAccountantRefunds();
      setItems(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load refund queue.');
    } finally {
      if (!silent) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRefunds(false);
    const timer = setInterval(() => {
      void loadRefunds(true);
    }, 15_000);
    return () => clearInterval(timer);
  }, [loadRefunds]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(''), 5000);
    return () => clearTimeout(t);
  }, [toast]);

  const counts: Record<RefundStatus, number> = {
    'Pending Confirmation': 0,
    Processing: 0,
    Completed: 0,
    Failed: 0,
  };
  for (const item of items) {
    counts[item.status] += 1;
  }

  const filteredItems = items.filter((item) => {
    if (statusFilter !== 'ALL' && item.status !== statusFilter) return false;
    const q = searchTerm.trim().toLowerCase();
    if (!q) return true;
    return (
      item.refundId.toLowerCase().includes(q) ||
      item.returnId.toLowerCase().includes(q) ||
      item.orderId.toLowerCase().includes(q) ||
      item.customerName.toLowerCase().includes(q)
    );
  });

  const openDetail = (item: AccountantRefundItem, openConfirm = false) => {
    setSelectedItem(item);
    setConfirmMode(openConfirm);
    setActionError('');
  };

  const handleConfirmRefund = async () => {
    if (!selectedItem) return;
    setSubmitting(true);
    setActionError('');
    try {
      const updated = await confirmAccountantRefund(selectedItem.id);
      setToast(`Refund ${updated.refundId} (${formatUsd(updated.amount)}) moved to Processing.`);
      setSelectedItem(null);
      setConfirmMode(false);
      await loadRefunds(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Failed to confirm refund.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleLoadLedger = async () => {
    if (ledger) {
      setLedger(null);
      return;
    }
    setLedgerLoading(true);
    try {
      const data = await fetchAccountantDailyLedger();
      setLedger(data);
    } catch (err) {
      setToast(err instanceof Error ? err.message : 'Failed to load daily ledger.');
    } finally {
      setLedgerLoading(false);
    }
  };

  const handleSmartRetry = async (action: 'retry' | 'fallback_link') => {
    if (!selectedItem || submitting) return;
    setSubmitting(true);
    setActionError('');
    try {
      const res = await smartRetryAccountantRefund(selectedItem.id, action);
      setToast(res.message);
      setSelectedItem(null);
      setConfirmMode(false);
      await loadRefunds(false);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : 'Smart retry failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const completedTotal = items
    .filter((i) => i.status === 'Completed')
    .reduce((sum, i) => sum + (Number(i.amount) || 0), 0);

  return (
    <>
      <PortalLayout
        portalLabel="Accountants Portal"
        navHeading="Refund ledger"
        tabs={[
          { key: 'ALL', label: 'All Refunds', count: items.length, icon: <Wallet size={16} /> },
          { key: 'Pending Confirmation', label: 'Pending', count: counts['Pending Confirmation'], icon: <Clock size={16} /> },
          { key: 'Processing', label: 'Processing', count: counts.Processing, icon: <Loader2 size={16} /> },
          { key: 'Completed', label: 'Completed', count: counts.Completed, icon: <CheckCircle2 size={16} /> },
          { key: 'Failed', label: 'Failed', count: counts.Failed, icon: <AlertTriangle size={16} /> },
        ]}
        activeTab={statusFilter}
        onTabChange={(k) => setStatusFilter(k as 'ALL' | RefundStatus)}
        noteTitle="Payout reconciliation"
        noteBody="Confirm QC-approved refunds to trigger payout processing and track live payment link statuses."
        kicker="Finance & refunds"
        title="Customer Refund Ledger"
        subtitle="Review QC-approved return refunds, confirm payout disbursements, and monitor payment status."
        searchPlaceholder="Search by Refund ID, Return ID, or Order ID..."
        searchValue={searchTerm}
        onSearchChange={setSearchTerm}
        onRefresh={() => {
          setToast('');
          void loadRefunds(false);
        }}
        loading={loading}
        kpis={[
          { label: 'Pending Confirmation', value: counts['Pending Confirmation'], hint: 'Ready for approval', icon: <Clock size={18} />, tone: 'amber' },
          { label: 'Processing', value: counts.Processing, hint: 'In payment gateway', icon: <Loader2 size={18} />, tone: 'blue' },
          { label: 'Completed', value: counts.Completed, hint: `${formatUsd(completedTotal)} settled`, icon: <CheckCircle2 size={18} />, tone: 'green' },
          { label: 'Failed', value: counts.Failed, hint: 'Requires retry', icon: <AlertTriangle size={18} />, tone: 'red' },
        ]}
        user={user}
        onLogout={logout}
      >
        {toast && <div className="ac-toast" role="status">{toast}</div>}

        <div style={{ display: 'flex', justifyContent: 'flex-end', marginBottom: 12 }}>
          <button
            type="button"
            className="ac-btn ac-btn-secondary"
            onClick={() => void handleLoadLedger()}
            disabled={ledgerLoading}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
          >
            <FileSpreadsheet size={15} />
            {ledgerLoading ? 'Generating Ledger...' : ledger ? 'Hide Daily Ledger Digest' : 'Daily Ledger & Anomaly Digest'}
          </button>
        </div>

        {ledger && (
          <div
            style={{
              marginBottom: 16,
              padding: 16,
              borderRadius: 14,
              border: '1px solid #cbd5e1',
              background: '#ffffff',
              display: 'flex',
              flexDirection: 'column',
              gap: 12,
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <strong style={{ fontSize: 14, color: '#0f172a' }}>End-of-Day Reconciliation Digest</strong>
              <span style={{ fontSize: 11, color: '#64748b' }}>Generated {new Date(ledger.generatedAt).toLocaleString()}</span>
            </div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10 }}>
              <div style={{ padding: 10, borderRadius: 10, background: '#ecfdf5', border: '1px solid #a7f3d0' }}>
                <div style={{ fontSize: 11, color: '#047857', fontWeight: 700 }}>Completed Payouts</div>
                <div style={{ fontSize: 16, fontWeight: 700, color: '#065f46' }}>{ledger.completedCount} · {formatUsd(ledger.completedTotal)}</div>
              </div>
              <div style={{ padding: 10, borderRadius: 10, background: '#eff6ff', border: '1px solid #bfdbfe' }}>
                <div style={{ fontSize: 11, color: '#1d4ed8', fontWeight: 700 }}>Processing / Stuck</div>
                <div style={{ fontSize: 16, fontWeight: 700, color: '#1e40af' }}>{ledger.processingCount} ({ledger.stuckCount} stuck)</div>
              </div>
              <div style={{ padding: 10, borderRadius: 10, background: '#fffbeb', border: '1px solid #fde68a' }}>
                <div style={{ fontSize: 11, color: '#b45309', fontWeight: 700 }}>Pending Review</div>
                <div style={{ fontSize: 16, fontWeight: 700, color: '#92400e' }}>{ledger.pendingCount} · {formatUsd(ledger.pendingTotal)}</div>
              </div>
              <div style={{ padding: 10, borderRadius: 10, background: '#fef2f2', border: '1px solid #fecaca' }}>
                <div style={{ fontSize: 11, color: '#b91c1c', fontWeight: 700 }}>Failed / Anomalies</div>
                <div style={{ fontSize: 16, fontWeight: 700, color: '#991b1b' }}>{ledger.failedCount} failed · {ledger.flaggedDiscrepancies.length} flags</div>
              </div>
            </div>
            {ledger.flaggedDiscrepancies.length > 0 && (
              <div style={{ padding: 10, borderRadius: 10, background: '#fef2f2', border: '1px solid #fecaca', fontSize: 12 }}>
                <strong style={{ color: '#991b1b' }}>Flagged Discrepancies:</strong>
                <ul style={{ margin: '6px 0 0 16px', padding: 0, color: '#b91c1c' }}>
                  {ledger.flaggedDiscrepancies.map((d, idx) => (
                    <li key={idx}>
                      <strong>{d.refundId}</strong> ({d.returnId}): {d.issue}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        {loading ? (
          <div className="ac-table-wrap" aria-busy="true">
            <div className="ac-skeleton" />
            <div className="ac-skeleton" />
            <div className="ac-skeleton" />
          </div>
        ) : error ? (
          <div className="ac-state-box" role="alert">
            <p>{error}</p>
            <button type="button" className="ac-btn" onClick={() => void loadRefunds(false)}>
              Retry
            </button>
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="ac-state-box">No refunds match your filter.</div>
        ) : (
          <div className="ac-table-wrap">
            <table className="ac-table">
              <thead>
                <tr>
                  <th>Refund ID</th>
                  <th>Return / Order</th>
                  <th>Customer</th>
                  <th>Amount</th>
                  <th>Payment Method</th>
                  <th>QC Result</th>
                  <th>Status</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {filteredItems.map((item) => (
                  <tr key={item.id} className={item.status === 'Failed' ? 'ac-row-failed' : ''}>
                    <td><strong>{item.refundId}</strong></td>
                    <td>
                      {item.returnId}
                      <br />
                      <small>{item.orderId}</small>
                    </td>
                    <td>{item.customerName}</td>
                    <td><strong>{formatUsd(item.amount)}</strong></td>
                    <td>{item.paymentMethod}</td>
                    <td>{item.qcResult}</td>
                    <td>
                      <span className={statusBadgeClass(item.status)}>{item.status}</span>
                      {item.paymentLinkStatus && (
                        <div>
                          <small style={{ color: '#166534', fontWeight: 600 }}>
                            Payment Link: {item.paymentLinkStatus}
                          </small>
                        </div>
                      )}
                      {item.status === 'Failed' && item.failureReason && (
                        <span className="ac-fail-reason">{item.failureReason}</span>
                      )}
                      {item.guardBlocked && item.guardFlags?.length ? (
                        <div style={{ marginTop: 4 }}>
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 10, fontWeight: 700, padding: '2px 6px', borderRadius: 6, background: '#fef2f2', color: '#b91c1c', border: '1px solid #fecaca' }}>
                            <ShieldAlert size={11} />
                            Guard Blocked
                          </span>
                        </div>
                      ) : null}
                    </td>
                    <td>
                      {item.status === 'Pending Confirmation' ? (
                        <button
                          type="button"
                          className="ac-btn"
                          onClick={() => openDetail(item, true)}
                        >
                          Confirm Refund
                        </button>
                      ) : item.status === 'Failed' ? (
                        <button
                          type="button"
                          className="ac-btn ac-btn-retry"
                          onClick={() => openDetail(item, true)}
                        >
                          Retry Refund
                        </button>
                      ) : (
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                          {item.shortUrl && item.status !== 'Completed' && (
                            <a
                              href={item.shortUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="ac-btn"
                              style={{ textDecoration: 'none' }}
                            >
                              Pay Now
                            </a>
                          )}
                          <button
                            type="button"
                            className="ac-btn ac-btn-secondary"
                            onClick={() => openDetail(item, false)}
                          >
                            View
                          </button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </PortalLayout>

      {selectedItem && (
        <div
          className="ac-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="ac-modal-title"
        >
          <div className="ac-modal">
            <div className="ac-modal-head">
              <h2 id="ac-modal-title" className="ac-modal-title">
                {confirmMode ? 'Confirm Refund Payout' : `Refund Details — ${selectedItem.refundId}`}
              </h2>
              <button
                type="button"
                className="ac-close-btn"
                aria-label="Close refund modal"
                onClick={() => setSelectedItem(null)}
                disabled={submitting}
              >
                ×
              </button>
            </div>

            <div className="ac-detail-box">
              <div><strong>Refund ID:</strong> {selectedItem.refundId}</div>
              <div><strong>Return ID:</strong> {selectedItem.returnId}</div>
              <div><strong>Order ID:</strong> {selectedItem.orderId}</div>
              <div><strong>Customer:</strong> {selectedItem.customerName} ({selectedItem.customerEmail})</div>
              <div><strong>Payment Method:</strong> {selectedItem.paymentMethod}</div>
              <div><strong>QC Result:</strong> {selectedItem.qcResult}</div>
              <div><strong>Status:</strong> {selectedItem.status}</div>
              {selectedItem.paymentLinkStatus && (
                <div><strong>Payment Link Status:</strong> {selectedItem.paymentLinkStatus}</div>
              )}
              {selectedItem.paymentId && (
                <div><strong>Payment ID:</strong> {selectedItem.paymentId}</div>
              )}
              {selectedItem.paymentLinkId && (
                <div><strong>Payment Link ID:</strong> {selectedItem.paymentLinkId}</div>
              )}
              {selectedItem.shortUrl && (
                <div>
                  <strong>Payment URL:</strong>{' '}
                  <a
                    href={selectedItem.shortUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{ color: '#2563eb', textDecoration: 'underline', wordBreak: 'break-all' }}
                  >
                    {selectedItem.shortUrl}
                  </a>
                </div>
              )}
              {selectedItem.refundStatus && (
                <div><strong>Gateway Refund Status:</strong> {selectedItem.refundStatus}</div>
              )}
              {selectedItem.failureReason && (
                <div><strong>Failure Reason:</strong> {selectedItem.failureReason}</div>
              )}
              <div style={{ marginTop: 8 }}>
                <strong>Refund Amount: </strong>
                <span className="ac-amount-highlight">{formatUsd(selectedItem.amount)}</span>
              </div>
            </div>

            {selectedItem.guardBlocked && selectedItem.guardFlags?.length ? (
              <div style={{ marginBottom: 10, padding: 10, borderRadius: 10, background: '#fef2f2', border: '1px solid #fecaca', color: '#991b1b', fontSize: 12 }}>
                <strong>Blocked by Duplicate / Over-Refund Guard:</strong>
                <ul style={{ margin: '4px 0 0 16px', padding: 0 }}>
                  {selectedItem.guardFlags.map((f, i) => (
                    <li key={i}>{f}</li>
                  ))}
                </ul>
              </div>
            ) : null}

            {actionError && <p className="ac-error" role="alert">{actionError}</p>}

            {confirmMode && (selectedItem.status === 'Pending Confirmation' || selectedItem.status === 'Failed') && (
              <div className="ac-modal-actions" style={{ flexWrap: 'wrap' }}>
                {selectedItem.status === 'Failed' ? (
                  <>
                    <button
                      type="button"
                      className="ac-btn ac-btn-retry"
                      style={{ flex: 1, padding: '11px 14px', fontSize: 13 }}
                      onClick={() => void handleSmartRetry('retry')}
                      disabled={submitting || Boolean(selectedItem.guardBlocked)}
                    >
                      {submitting ? 'Retrying...' : `Smart Retry (${formatUsd(selectedItem.amount)})`}
                    </button>
                    <button
                      type="button"
                      className="ac-btn"
                      style={{ flex: 1, padding: '11px 14px', fontSize: 13 }}
                      onClick={() => void handleSmartRetry('fallback_link')}
                      disabled={submitting || Boolean(selectedItem.guardBlocked)}
                    >
                      Send UPI / Store Credit Link
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="ac-btn"
                    style={{ flex: 1, padding: '11px 14px', fontSize: 14 }}
                    onClick={() => void handleConfirmRefund()}
                    disabled={submitting || Boolean(selectedItem.guardBlocked)}
                  >
                    {submitting ? 'Processing...' : `Confirm Refund (${formatUsd(selectedItem.amount)})`}
                  </button>
                )}
                <button
                  type="button"
                  className="ac-btn ac-btn-secondary"
                  style={{ padding: '11px 14px', fontSize: 14 }}
                  onClick={() => setSelectedItem(null)}
                  disabled={submitting}
                >
                  Cancel
                </button>
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
