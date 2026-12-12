import { useState, useEffect, useCallback } from 'react';
import { ClipboardCheck, Clock, CheckCircle2, ShieldCheck } from 'lucide-react';
import { usePortalAuth } from '../../auth/AuthContext';
import { fetchQCItems, submitQCResult } from '../../services/portalApi';
import type { QCChecklistItem, QCItem, QCItemStatus, QCOutcome } from '../../types/portal';
import { PortalLayout, PortalProductCell } from '../PortalLayout';
import './QC.css';

const QC_CHECKLIST_TEMPLATE: ReadonlyArray<{ key: string; label: string }> = [
  { key: 'serial_match', label: 'Serial number matches order record' },
  { key: 'original_packaging', label: 'Original packaging & accessories present' },
  { key: 'defect_confirmed', label: 'Reported defect / damage confirmed' },
  { key: 'no_customer_tamper', label: 'No signs of customer-induced tampering' },
];

function buildInitialChecklist(existing?: QCChecklistItem[]): QCChecklistItem[] {
  if (existing && existing.length > 0) return existing;
  return QC_CHECKLIST_TEMPLATE.map((entry) => ({
    key: entry.key,
    label: entry.label,
    passed: false,
  }));
}

export function QC() {
  const { user, logout } = usePortalAuth();
  const [items, setItems] = useState<QCItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | QCItemStatus>('ALL');
  const [selectedItem, setSelectedItem] = useState<QCItem | null>(null);
  const [checklist, setChecklist] = useState<QCChecklistItem[]>([]);
  const [outcome, setOutcome] = useState<QCOutcome>('Approved');
  const [remarks, setRemarks] = useState('');
  const [formError, setFormError] = useState('');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [lightboxUrl, setLightboxUrl] = useState<string | null>(null);
  const [toast, setToast] = useState('');

  const loadItems = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await fetchQCItems();
      setItems(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load QC queue.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadItems();
  }, [loadItems]);

  const filteredItems = items.filter((item) => {
    if (statusFilter !== 'ALL' && item.status !== statusFilter) return false;
    const q = searchTerm.trim().toLowerCase();
    if (!q) return true;
    return (
      item.returnId.toLowerCase().includes(q) ||
      item.productName.toLowerCase().includes(q) ||
      item.reason.toLowerCase().includes(q)
    );
  });

  const buildRejectionDraft = (list: QCChecklistItem[], item: QCItem | null) => {
    const failed = list.filter((c) => !c.passed).map((c) => c.label);
    const warn = item?.aiSuggestion?.warnings?.[0];
    if (failed.length > 0) {
      return `Rejected per return policy: failed verification on ${failed.join('; ')}.${warn ? ` (${warn})` : ''}`;
    }
    return item?.aiSuggestion?.suggestedRejectionRemarks || 'Rejected per QC inspection policy: item failed physical verification criteria.';
  };

  const openDetail = (item: QCItem) => {
    setSelectedItem(item);
    const prefilled =
      item.status === 'Pending' && item.aiSuggestion?.checklist?.length
        ? item.aiSuggestion.checklist
        : buildInitialChecklist(item.checklist);
    const initialOutcome =
      item.outcome ?? (item.status === 'Pending' ? item.aiSuggestion?.suggestedOutcome ?? 'Approved' : 'Approved');
    setChecklist(prefilled);
    setOutcome(initialOutcome);
    if (item.remarks) {
      setRemarks(item.remarks);
    } else if (item.status === 'Pending' && initialOutcome === 'Rejected') {
      setRemarks(buildRejectionDraft(prefilled, item));
    } else {
      setRemarks('');
    }
    setFormError('');
    setConfirmOpen(false);
  };

  const toggleCheck = (key: string) => {
    setChecklist((prev) =>
      prev.map((c) => (c.key === key ? { ...c, passed: !c.passed } : c))
    );
  };

  const handleRequestSubmit = () => {
    if (!remarks.trim()) {
      setFormError('Inspection remarks are mandatory.');
      return;
    }
    setFormError('');
    setConfirmOpen(true);
  };

  const handleConfirmSubmit = async () => {
    if (!selectedItem) return;
    setSubmitting(true);
    setFormError('');
    try {
      const updated = await submitQCResult(selectedItem.id, {
        outcome,
        checklist,
        remarks: remarks.trim(),
      });
      setSelectedItem(updated);
      setConfirmOpen(false);
      setToast(`QC result (${updated.outcome}) submitted for ${updated.returnId}.`);
      await loadItems();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to submit QC result.');
    } finally {
      setSubmitting(false);
    }
  };

  const isReadOnly = selectedItem?.status === 'Completed';

  const pendingCount = items.filter((i) => i.status === 'Pending').length;
  const completedCount = items.filter((i) => i.status === 'Completed').length;
  const approvedCount = items.filter((i) => i.status === 'Completed' && i.outcome === 'Approved').length;
  const approvalRate = completedCount > 0 ? `${Math.round((approvedCount / completedCount) * 100)}%` : '—';

  return (
    <>
      <PortalLayout
        portalLabel="QC Portal"
        navHeading="Inspection queue"
        tabs={[
          { key: 'ALL', label: 'All Inspections', count: items.length, icon: <ClipboardCheck size={16} /> },
          { key: 'Pending', label: 'Pending QC', count: pendingCount, icon: <Clock size={16} /> },
          { key: 'Completed', label: 'Completed', count: completedCount, icon: <CheckCircle2 size={16} /> },
        ]}
        activeTab={statusFilter}
        onTabChange={(k) => setStatusFilter(k as 'ALL' | QCItemStatus)}
        noteTitle="Quality verification"
        noteBody="Review evidence photos, AI defect summary, and checklist items before approving or rejecting."
        kicker="Quality control"
        title="Return Inspection Queue"
        subtitle="Inspect warehouse-received returns, verify reported defects, and record final QC outcomes."
        searchPlaceholder="Search return ID, product, or reason..."
        searchValue={searchTerm}
        onSearchChange={setSearchTerm}
        onRefresh={() => void loadItems()}
        loading={loading}
        kpis={[
          { label: 'Total Queue', value: items.length, hint: 'All QC cases', icon: <ClipboardCheck size={18} />, tone: 'blue' },
          { label: 'Pending QC', value: pendingCount, hint: 'Awaiting inspection', icon: <Clock size={18} />, tone: 'amber' },
          { label: 'Completed', value: completedCount, hint: 'Inspections finalized', icon: <CheckCircle2 size={18} />, tone: 'green' },
          { label: 'Approval Rate', value: approvalRate, hint: `${approvedCount} approved`, icon: <ShieldCheck size={18} />, tone: 'blue' },
        ]}
        user={user}
        onLogout={logout}
      >
        {toast && <div className="qc-toast" role="status">{toast}</div>}

        {loading ? (
          <div className="qc-table-wrap" aria-busy="true">
            <div className="qc-skeleton" />
            <div className="qc-skeleton" />
          </div>
        ) : error ? (
          <div className="qc-state-box" role="alert">
            <p>{error}</p>
            <button type="button" className="qc-btn" onClick={() => void loadItems()}>
              Retry
            </button>
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="qc-state-box">No QC items match your filter.</div>
        ) : (
          <div className="qc-table-wrap">
            <table className="qc-table">
              <thead>
                <tr>
                  <th>Return ID</th>
                  <th>Product</th>
                  <th>Reason</th>
                  <th>Request Type</th>
                  <th>Status</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {filteredItems.map((item) => (
                  <tr key={item.id}>
                    <td><strong>{item.returnId}</strong></td>
                    <td>
                      <PortalProductCell
                        name={item.productName}
                        subtitle={item.requestType}
                        imageUrl={item.customerImages?.[0]}
                      />
                    </td>
                    <td>{item.reason}</td>
                    <td>{item.requestType}</td>
                    <td>
                      <span className={`qc-badge ${item.status === 'Completed' ? 'qc-badge-done' : 'qc-badge-pending'}`}>
                        {item.status}
                      </span>
                    </td>
                    <td>
                      <button
                        type="button"
                        className={`qc-btn ${item.status === 'Completed' ? 'qc-btn-secondary' : ''}`}
                        onClick={() => openDetail(item)}
                      >
                        {item.status === 'Completed' ? 'View Report' : 'Inspect'}
                      </button>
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
          className="qc-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="qc-modal-title"
        >
          <div className="qc-modal">
            <div className="qc-modal-head">
              <h2 id="qc-modal-title" className="qc-modal-title">
                QC Inspection — {selectedItem.returnId}
              </h2>
              <button
                type="button"
                className="qc-close-btn"
                aria-label="Close inspection modal"
                onClick={() => setSelectedItem(null)}
                disabled={submitting}
              >
                ×
              </button>
            </div>

            <div className="qc-info-box">
              <div><strong>Product:</strong> {selectedItem.productName} ({selectedItem.productSku})</div>
              <div><strong>Order ID:</strong> {selectedItem.orderId}</div>
              <div><strong>Customer Reason:</strong> {selectedItem.reason}</div>
              <div><strong>Request Type (Read-Only):</strong> {selectedItem.requestType}</div>
              {selectedItem.imageValidationResult && (
                <div><strong>AI / CLIP Validation:</strong> {selectedItem.imageValidationResult}</div>
              )}
              {(selectedItem as any).aiDefectSummary && (
                <div style={{ marginTop: 8, padding: '8px 10px', borderRadius: 8, background: '#f8fafc', border: '1px solid #e2e8f0', fontSize: 12 }}>
                  <div><strong>AI Defect Analysis:</strong> {(selectedItem as any).aiDefectSummary.defect_type || 'N/A'} ({(selectedItem as any).aiDefectSummary.severity || 'NONE'})</div>
                  <div><strong>Matches Claimed Reason:</strong> {(selectedItem as any).aiDefectSummary.matches_claimed_reason ? 'Yes' : 'Needs Review'}</div>
                  {(selectedItem as any).aiDefectSummary.extracted_model_or_serial && (
                    <div><strong>Back-Label OCR:</strong> {(selectedItem as any).aiDefectSummary.extracted_model_or_serial}</div>
                  )}
                  {(selectedItem as any).aiDefectSummary.summary && (
                    <div style={{ marginTop: 4, color: '#475569' }}>{(selectedItem as any).aiDefectSummary.summary}</div>
                  )}
                </div>
              )}
            </div>

            {/* AI Pre-Inspection Summary & Mismatch/Tamper Warnings */}
            {selectedItem.aiSuggestion && (
              <div
                style={{
                  padding: '10px 12px',
                  borderRadius: 10,
                  border: selectedItem.aiSuggestion.warnings.length ? '1px solid #fecaca' : '1px solid #bfdbfe',
                  background: selectedItem.aiSuggestion.warnings.length ? '#fef2f2' : '#eff6ff',
                  fontSize: 12,
                }}
              >
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <strong style={{ color: selectedItem.aiSuggestion.warnings.length ? '#991b1b' : '#1e40af' }}>
                    AI Pre-Inspection: Suggested {selectedItem.aiSuggestion.suggestedOutcome} ({selectedItem.aiSuggestion.confidence}% confidence)
                  </strong>
                  <span style={{ fontSize: 11, color: '#475569' }}>Checklist pre-filled from CLIP &amp; Vision</span>
                </div>
                {selectedItem.aiSuggestion.warnings.length > 0 && (
                  <ul style={{ margin: '6px 0 0 16px', padding: 0, color: '#b91c1c' }}>
                    {selectedItem.aiSuggestion.warnings.map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {/* Side-by-Side Evidence Diff View */}
            <div>
              <strong>Side-by-Side Evidence Diff View</strong>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))',
                  gap: 10,
                  marginTop: 8,
                }}
              >
                <div style={{ border: '1px solid #e2e8f0', borderRadius: 10, padding: 8, background: '#f8fafc' }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: '#334155', marginBottom: 6 }}>Customer Upload</div>
                  {selectedItem.customerImages?.[0] ? (
                    <button
                      type="button"
                      className="qc-thumb-btn"
                      onClick={() => setLightboxUrl(selectedItem.customerImages[0])}
                    >
                      <img src={selectedItem.customerImages[0]} alt="Customer upload" className="qc-thumb" />
                    </button>
                  ) : (
                    <div style={{ fontSize: 11, color: '#94a3b8', padding: '24px 0', textAlign: 'center' }}>No customer photo</div>
                  )}
                </div>

                <div style={{ border: '1px solid #e2e8f0', borderRadius: 10, padding: 8, background: '#f8fafc' }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: '#334155', marginBottom: 6 }}>Delivery Pickup Photo</div>
                  {selectedItem.pickupPhotoUrl ? (
                    <button
                      type="button"
                      className="qc-thumb-btn"
                      onClick={() => setLightboxUrl(selectedItem.pickupPhotoUrl!)}
                    >
                      <img src={selectedItem.pickupPhotoUrl} alt="Delivery pickup proof" className="qc-thumb" />
                    </button>
                  ) : (
                    <div style={{ fontSize: 11, color: '#94a3b8', padding: '24px 0', textAlign: 'center' }}>No pickup photo</div>
                  )}
                </div>

                <div style={{ border: '1px solid #e2e8f0', borderRadius: 10, padding: 8, background: '#f8fafc' }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: '#334155', marginBottom: 6 }}>Catalog Reference</div>
                  {selectedItem.catalogImageUrl ? (
                    <button
                      type="button"
                      className="qc-thumb-btn"
                      onClick={() => setLightboxUrl(selectedItem.catalogImageUrl!)}
                    >
                      <img src={selectedItem.catalogImageUrl} alt="Catalog reference" className="qc-thumb" />
                    </button>
                  ) : (
                    <div style={{ fontSize: 11, color: '#94a3b8', padding: '24px 0', textAlign: 'center' }}>No catalog image</div>
                  )}
                </div>
              </div>

              {selectedItem.customerImages.length > 1 && (
                <div className="qc-images-grid" style={{ marginTop: 8 }}>
                  {selectedItem.customerImages.slice(1).map((src, idx) => (
                    <button
                      key={src}
                      type="button"
                      className="qc-thumb-btn"
                      onClick={() => setLightboxUrl(src)}
                      aria-label={`Open customer photo ${idx + 2} in lightbox`}
                    >
                      <img src={src} alt={`Customer evidence ${idx + 2}`} className="qc-thumb" />
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div>
              <strong>Inspection Checklist</strong>
              <div className="qc-checklist" style={{ marginTop: 8 }}>
                {checklist.map((item) => (
                  <label key={item.key} className="qc-check-item">
                    <input
                      type="checkbox"
                      checked={item.passed}
                      onChange={() => toggleCheck(item.key)}
                      disabled={isReadOnly || submitting}
                    />
                    <span>{item.label}</span>
                  </label>
                ))}
              </div>
            </div>

            <div>
              <strong>Outcome</strong>
              <div className="qc-outcome-row" style={{ marginTop: 8 }}>
                <label>
                  <input
                    type="radio"
                    name="qc-outcome"
                    value="Approved"
                    checked={outcome === 'Approved'}
                    onChange={() => setOutcome('Approved')}
                    disabled={isReadOnly || submitting}
                  />{' '}
                  Approved
                </label>
                <label>
                  <input
                    type="radio"
                    name="qc-outcome"
                    value="Rejected"
                    checked={outcome === 'Rejected'}
                    onChange={() => {
                      setOutcome('Rejected');
                      if (!remarks.trim()) {
                        setRemarks(buildRejectionDraft(checklist, selectedItem));
                      }
                    }}
                    disabled={isReadOnly || submitting}
                  />{' '}
                  Rejected
                </label>
              </div>
            </div>

            <div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                <label htmlFor="qc-remarks" style={{ fontWeight: 700, fontSize: 13 }}>
                  Remarks (Required)
                </label>
                {!isReadOnly && (
                  <button
                    type="button"
                    onClick={() => setRemarks(buildRejectionDraft(checklist, selectedItem))}
                    style={{
                      fontSize: 11,
                      fontWeight: 600,
                      color: '#2563eb',
                      background: '#eff6ff',
                      border: '1px solid #bfdbfe',
                      borderRadius: 6,
                      padding: '3px 8px',
                      cursor: 'pointer',
                    }}
                  >
                    Draft Rejection Remarks
                  </button>
                )}
              </div>
              <textarea
                id="qc-remarks"
                className="qc-textarea"
                value={remarks}
                onChange={(e) => {
                  setRemarks(e.target.value);
                  if (formError) setFormError('');
                }}
                placeholder="Enter physical inspection findings..."
                disabled={isReadOnly || submitting}
                required
              />
            </div>

            {formError && <p className="qc-error" role="alert">{formError}</p>}

            {!isReadOnly && !confirmOpen && (
              <button
                type="button"
                className="qc-btn"
                style={{ padding: '12px 16px', fontSize: 14 }}
                onClick={handleRequestSubmit}
                disabled={submitting}
              >
                Submit QC Result
              </button>
            )}

            {!isReadOnly && confirmOpen && (
              <div className="qc-confirm-box">
                <span>
                  Confirm submitting <strong>{outcome}</strong> for <strong>{selectedItem.returnId}</strong>? This action cannot be undone.
                </span>
                <div className="qc-confirm-actions">
                  <button
                    type="button"
                    className="qc-btn"
                    onClick={() => void handleConfirmSubmit()}
                    disabled={submitting}
                  >
                    {submitting ? 'Submitting...' : 'Confirm Submit'}
                  </button>
                  <button
                    type="button"
                    className="qc-btn qc-btn-secondary"
                    onClick={() => setConfirmOpen(false)}
                    disabled={submitting}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {lightboxUrl && (
        <div
          className="qc-lightbox"
          role="dialog"
          aria-modal="true"
          aria-label="Image preview"
          onClick={() => setLightboxUrl(null)}
        >
          <img src={lightboxUrl} alt="Enlarged customer evidence" className="qc-lightbox-img" />
        </div>
      )}
    </>
  );
}
