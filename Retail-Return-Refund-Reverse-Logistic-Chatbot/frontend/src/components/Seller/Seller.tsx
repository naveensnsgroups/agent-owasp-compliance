import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  BarChart3,
  Bot,
  CheckCircle2,
  ClipboardList,
  PackageCheck,
  Repeat2,
  SendHorizontal,
  ShieldAlert,
  Sparkles,
  Store,
  TrendingUp,
  Truck,
  Wallet,
  Wand2,
} from 'lucide-react';
import { usePortalAuth } from '../../auth/AuthContext';
import {
  analyzeSellerSkuInsights,
  askSellerCopilot,
  bulkAutoRestockSellerReturns,
  dispatchSellerReplacement,
  fetchSellerDisputeDraft,
  fetchSellerOverview,
  simulateSellerPolicy,
  submitSellerDisposition,
  submitSellerDispute,
  submitSellerPolicyRequest,
} from '../../services/portalApi';
import type {
  SellerDispositionAction,
  SellerDisputeDraftResponse,
  SellerInsightsAnalysisResponse,
  SellerOverviewResponse,
  SellerPolicySimulationResponse,
  SellerReplacementItem,
  SellerReturnItem,
} from '../../types/portal';
import { PortalLayout, PortalProductCell } from '../PortalLayout';
import './Seller.css';

type SellerTab = 'returns' | 'replacements' | 'settlements' | 'policies' | 'insights';

const USD_FORMATTER = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
});

function formatUsd(val: number): string {
  return USD_FORMATTER.format(Number.isFinite(val) ? val : 0);
}

function liabilityBadge(liability: 'SELLER_BORNE' | 'DISPUTED' | 'PLATFORM_ABSORBED') {
  if (liability === 'SELLER_BORNE') return { cls: 'sl-badge sl-badge-failed', label: 'Seller-Borne' };
  if (liability === 'DISPUTED') return { cls: 'sl-badge sl-badge-pending', label: 'Disputed (On Hold)' };
  return { cls: 'sl-badge sl-badge-done', label: 'Platform / Policy Absorbed' };
}

export function Seller() {
  const { user, logout } = usePortalAuth();
  const [activeTab, setActiveTab] = useState<SellerTab>('returns');
  const [selectedVendor, setSelectedVendor] = useState<string>('ALL');
  const [data, setData] = useState<SellerOverviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [toast, setToast] = useState('');

  // Return inspection / disposition / AI dispute modal
  const [selectedReturn, setSelectedReturn] = useState<SellerReturnItem | null>(null);
  const [dispNotes, setDispNotes] = useState('');
  const [disputeMode, setDisputeMode] = useState(false);
  const [disputeReason, setDisputeReason] = useState('Swapped / Empty Box Received');
  const [disputeNotes, setDisputeNotes] = useState('');
  const [disputeDraft, setDisputeDraft] = useState<SellerDisputeDraftResponse | null>(null);
  const [draftLoading, setDraftLoading] = useState(false);
  const [modalError, setModalError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  // Replacement dispatch modal
  const [selectedReplacement, setSelectedReplacement] = useState<SellerReplacementItem | null>(null);
  const [trackingNumber, setTrackingNumber] = useState('');
  const [repNotes, setRepNotes] = useState('');

  // Policy update + #5 What-If Simulator
  const [polVendorId, setPolVendorId] = useState('');
  const [polCategory, setPolCategory] = useState('Electronics');
  const [polWindowDays, setPolWindowDays] = useState('14');
  const [polRequirePkg, setPolRequirePkg] = useState(true);
  const [polRequireSeal, setPolRequireSeal] = useState(false);
  const [polNotes, setPolNotes] = useState('');
  const [simResult, setSimResult] = useState<SellerPolicySimulationResponse | null>(null);
  const [simLoading, setSimLoading] = useState(false);

  // #3 Seller AI Copilot Chat
  const [copilotOpen, setCopilotOpen] = useState(false);
  const [copilotInput, setCopilotInput] = useState('');
  const [copilotLoading, setCopilotLoading] = useState(false);
  const [copilotMessages, setCopilotMessages] = useState<Array<{ role: 'user' | 'assistant'; text: string }>>([
    {
      role: 'assistant',
      text: 'Hi! I am your Seller AI Copilot. Ask me about return spikes, net recovery recommendations, dispute candidates, or payout impact.',
    },
  ]);

  // #4 Gemini SKU Root-Cause Insights
  const [aiInsights, setAiInsights] = useState<SellerInsightsAnalysisResponse | null>(null);
  const [insightsLoading, setInsightsLoading] = useState(false);

  const loadOverview = useCallback(async (vendorFilter: string) => {
    setLoading(true);
    setError('');
    try {
      const res = await fetchSellerOverview(vendorFilter);
      setData(res);
      if (res.vendors.length > 0) {
        setPolVendorId((prev) => prev || res.scopedVendorId || res.vendors[0].vendorId);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load seller portal data.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadOverview(selectedVendor);
  }, [loadOverview, selectedVendor]);

  const query = searchTerm.trim().toLowerCase();

  const filteredReturns = useMemo(() => {
    const list = data?.returns ?? [];
    if (!query) return list;
    return list.filter(
      (r) =>
        r.caseId.toLowerCase().includes(query) ||
        r.orderId.toLowerCase().includes(query) ||
        r.productName.toLowerCase().includes(query) ||
        (r.vendorName || '').toLowerCase().includes(query) ||
        (r.returnReason || '').toLowerCase().includes(query)
    );
  }, [data?.returns, query]);

  const filteredReplacements = useMemo(() => {
    const list = data?.replacements ?? [];
    if (!query) return list;
    return list.filter(
      (rep) =>
        rep.caseId.toLowerCase().includes(query) ||
        rep.orderId.toLowerCase().includes(query) ||
        rep.originalProductName.toLowerCase().includes(query) ||
        (rep.vendorName || '').toLowerCase().includes(query)
    );
  }, [data?.replacements, query]);

  const filteredSettlements = useMemo(() => {
    const list = data?.settlements ?? [];
    if (!query) return list;
    return list.filter(
      (s) =>
        s.refundId.toLowerCase().includes(query) ||
        s.returnId.toLowerCase().includes(query) ||
        s.orderId.toLowerCase().includes(query) ||
        (s.productName || '').toLowerCase().includes(query) ||
        (s.vendorName || '').toLowerCase().includes(query)
    );
  }, [data?.settlements, query]);

  const safeRestockIds = useMemo(
    () => (data?.returns ?? []).filter((r) => r.aiDisposition?.safeForBulkAutoApply).map((r) => r.caseId),
    [data?.returns]
  );

  const openReturnModal = (item: SellerReturnItem) => {
    setSelectedReturn(item);
    setDispNotes(item.sellerDispositionNotes || '');
    setDisputeMode(false);
    setDisputeDraft(null);
    setDisputeReason(item.disputeCopilot?.suggestedReason || 'Swapped / Empty Box Received');
    setDisputeNotes(item.disputeCopilot?.flagged ? item.disputeCopilot.suggestedNotes : '');
    setModalError('');
  };

  const handleBulkAutoRestock = async () => {
    if (!safeRestockIds.length || submitting) return;
    setSubmitting(true);
    try {
      const res = await bulkAutoRestockSellerReturns(safeRestockIds);
      setToast(res.message);
      await loadOverview(selectedVendor);
    } catch (err) {
      setToast(err instanceof Error ? err.message : 'Bulk auto-restock failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleOpenDisputeCopilot = async () => {
    if (!selectedReturn) return;
    setDisputeMode(true);
    setDraftLoading(true);
    setModalError('');
    try {
      const draft = await fetchSellerDisputeDraft(selectedReturn.caseId);
      setDisputeDraft(draft);
      setDisputeReason(draft.suggestedReason);
      setDisputeNotes(draft.suggestedNotes);
    } catch {
      // keep prefilled signals if live draft check fails
    } finally {
      setDraftLoading(false);
    }
  };

  const handleDisposition = async (action: SellerDispositionAction) => {
    if (!selectedReturn || submitting) return;
    setSubmitting(true);
    setModalError('');
    try {
      const res = await submitSellerDisposition(selectedReturn.caseId, action, dispNotes.trim() || undefined);
      setToast(res.message);
      setSelectedReturn(null);
      await loadOverview(selectedVendor);
    } catch (err) {
      setModalError(err instanceof Error ? err.message : 'Failed to save disposition.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDisputeSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedReturn || submitting) return;
    if (!disputeNotes.trim()) {
      setModalError('Please describe the discrepancy or attach details for the admin escalation.');
      return;
    }
    setSubmitting(true);
    setModalError('');
    try {
      const res = await submitSellerDispute(selectedReturn.caseId, disputeReason, disputeNotes.trim());
      setToast(res.message);
      setSelectedReturn(null);
      await loadOverview(selectedVendor);
    } catch (err) {
      setModalError(err instanceof Error ? err.message : 'Failed to open dispute.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleDispatchReplacement = async (e: FormEvent) => {
    e.preventDefault();
    if (!selectedReplacement || submitting) return;
    if (!trackingNumber.trim()) {
      setModalError('Tracking / AWB number is required.');
      return;
    }
    setSubmitting(true);
    setModalError('');
    try {
      const res = await dispatchSellerReplacement(
        selectedReplacement.caseId,
        trackingNumber.trim(),
        repNotes.trim() || undefined
      );
      setToast(res.message);
      setSelectedReplacement(null);
      setTrackingNumber('');
      setRepNotes('');
      await loadOverview(selectedVendor);
    } catch (err) {
      setModalError(err instanceof Error ? err.message : 'Failed to dispatch replacement.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleSimulatePolicy = async () => {
    if (simLoading) return;
    setSimLoading(true);
    try {
      const res = await simulateSellerPolicy({
        vendorId: data?.scopedVendorId || polVendorId || selectedVendor,
        category: polCategory,
        proposedWindowDays: Number(polWindowDays) || 14,
        requirePackaging: polRequirePkg,
        requireSeal: polRequireSeal,
      });
      setSimResult(res);
    } catch (err) {
      setToast(err instanceof Error ? err.message : 'Policy simulation failed.');
    } finally {
      setSimLoading(false);
    }
  };

  const handlePolicyRequestSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const targetVendor = data?.scopedVendorId || polVendorId || data?.vendors[0]?.vendorId;
    if (!targetVendor) {
      setToast('Select a vendor first.');
      return;
    }
    if (!polNotes.trim()) {
      setToast('Please enter justification notes for the policy update.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await submitSellerPolicyRequest({
        vendorId: targetVendor,
        category: polCategory,
        requestedWindowDays: Number(polWindowDays) || 14,
        notes: polNotes.trim(),
      });
      setToast(res.message);
      setPolNotes('');
      await loadOverview(selectedVendor);
    } catch (err) {
      setToast(err instanceof Error ? err.message : 'Policy request failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleAskCopilot = async (questionText?: string) => {
    const qText = (questionText ?? copilotInput).trim();
    if (!qText || copilotLoading) return;
    const nextHistory = [...copilotMessages, { role: 'user' as const, text: qText }];
    setCopilotMessages(nextHistory);
    if (!questionText) setCopilotInput('');
    setCopilotLoading(true);
    try {
      const res = await askSellerCopilot(qText, selectedVendor, copilotMessages);
      setCopilotMessages((prev) => [...prev, { role: 'assistant', text: res.answer }]);
    } catch (err) {
      setCopilotMessages((prev) => [
        ...prev,
        { role: 'assistant', text: err instanceof Error ? err.message : 'Copilot request failed.' },
      ]);
    } finally {
      setCopilotLoading(false);
    }
  };

  const handleRunGeminiInsights = async () => {
    if (insightsLoading) return;
    setInsightsLoading(true);
    try {
      const res = await analyzeSellerSkuInsights(selectedVendor);
      setAiInsights(res);
    } catch (err) {
      setToast(err instanceof Error ? err.message : 'Failed to generate AI SKU insights.');
    } finally {
      setInsightsLoading(false);
    }
  };

  const kpis = data?.kpis;
  const maxReasonCount = Math.max(1, ...(data?.insights.reasonBreakdown.map((r) => r.count) ?? [1]));

  return (
    <>
      <PortalLayout
        portalLabel="Seller Portal"
        navHeading="Partner workspace"
        tabs={[
          { key: 'returns', label: 'Returns & RTV', count: data?.returns.length ?? 0, icon: <PackageCheck size={16} /> },
          { key: 'replacements', label: 'Replacements', count: data?.replacements.length ?? 0, icon: <Repeat2 size={16} /> },
          { key: 'settlements', label: 'Payouts & Ledger', count: data?.settlements.length ?? 0, icon: <Wallet size={16} /> },
          { key: 'policies', label: 'My Policies', count: data?.policies.length ?? 0, icon: <ClipboardList size={16} /> },
          { key: 'insights', label: 'AI Insights', count: data?.insights.topSkus.length ?? 0, icon: <BarChart3 size={16} /> },
        ]}
        activeTab={activeTab}
        onTabChange={(k) => setActiveTab(k as SellerTab)}
        noteTitle="AI Seller Protection"
        noteBody="Optimize net recovery, auto-apply safe restocks, draft CLIP-backed disputes, and simulate policy changes."
        kicker="Intelligent vendor hub"
        title="Seller Returns & Settlement Portal"
        subtitle="AI-assisted reverse logistics disposition, dispute copilot, replacement dispatch, and policy simulation."
        searchPlaceholder="Search case ID, order ID, SKU, or reason..."
        searchValue={searchTerm}
        onSearchChange={setSearchTerm}
        onRefresh={() => {
          setToast('');
          void loadOverview(selectedVendor);
        }}
        loading={loading}
        kpis={[
          {
            label: 'Active Returns',
            value: kpis?.totalReturns ?? 0,
            hint: `${kpis?.totalOrders ?? 0} total orders · ${kpis?.flaggedDisputeCount ?? 0} dispute alert(s)`,
            icon: <Store size={18} />,
            tone: 'blue',
          },
          {
            label: 'Return Rate',
            value: `${kpis?.returnRatePercent ?? 0}%`,
            hint: `${kpis?.autoRestockCount ?? 0} safe auto-restock`,
            icon: <TrendingUp size={18} />,
            tone: (kpis?.returnRatePercent ?? 0) >= 15 ? 'red' : 'green',
          },
          {
            label: 'Projected Recovery',
            value: formatUsd(kpis?.projectedRecoveryUsd ?? 0),
            hint: `${kpis?.actionRequiredCount ?? 0} pending action(s)`,
            icon: <Truck size={18} />,
            tone: 'amber',
          },
          {
            label: 'Net Refund Impact',
            value: formatUsd(kpis?.netRefundImpact ?? 0),
            hint: `Gross sales ${formatUsd(kpis?.grossSales ?? 0)}`,
            icon: <Wallet size={18} />,
            tone: 'blue',
          },
        ]}
        user={user}
        onLogout={logout}
      >
        {toast && <div className="sl-toast" role="status">{toast}</div>}
        {error && <div className="sl-alert-banner" role="alert"><AlertTriangle size={16} />{error}</div>}

        {data?.insights.spikeAlert && (
          <div className="sl-alert-banner">
            <AlertTriangle size={16} />
            <span>{data.insights.spikeAlert}</span>
          </div>
        )}

        <div className="sl-toolbar-row">
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <Store size={16} color="#2563eb" />
            {data?.scopedVendorId ? (
              <span style={{ fontSize: 13, fontWeight: 700 }}>
                Scoped Seller: {data.vendors[0]?.vendorName || data.scopedVendorId} ({data.scopedVendorId})
              </span>
            ) : (
              <>
                <label htmlFor="sl-vendor-select" style={{ fontSize: 13, fontWeight: 600 }}>
                  Seller Account View:
                </label>
                <select
                  id="sl-vendor-select"
                  className="sl-select"
                  value={selectedVendor}
                  onChange={(e) => setSelectedVendor(e.target.value)}
                >
                  <option value="ALL">All Vendors (Marketplace Overview)</option>
                  {(data?.vendors ?? []).map((v) => (
                    <option key={v.vendorId} value={v.vendorId}>
                      {v.vendorName} ({v.vendorId}) — {v.returnCount} returns / {v.orderCount} orders
                    </option>
                  ))}
                </select>
              </>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {activeTab === 'returns' && safeRestockIds.length > 0 && (
              <button
                type="button"
                className="sl-btn"
                onClick={() => void handleBulkAutoRestock()}
                disabled={submitting}
              >
                <Sparkles size={14} />
                Auto-Apply Safe Restocks ({safeRestockIds.length})
              </button>
            )}
            <button
              type="button"
              className="sl-btn sl-btn-secondary"
              onClick={() => setCopilotOpen((prev) => !prev)}
            >
              <Bot size={15} color="#2563eb" />
              {copilotOpen ? 'Hide AI Copilot' : 'Ask AI Copilot'}
            </button>
          </div>
        </div>

        {/* #3 Embedded Seller AI Copilot Chat */}
        {copilotOpen && (
          <section className="sl-copilot-panel" aria-label="Seller AI Copilot">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Bot size={18} color="#2563eb" />
                <strong style={{ fontSize: 14 }}>Seller AI Copilot</strong>
                <span style={{ fontSize: 11, color: '#64748b' }}>Scoped to your live returns, SKUs &amp; settlements</span>
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button type="button" className="sl-chip" onClick={() => void handleAskCopilot('Which returns should I restock vs dispute?')}>
                  Restock vs Dispute?
                </button>
                <button type="button" className="sl-chip" onClick={() => void handleAskCopilot('Why are my products getting returned and how do I reduce them?')}>
                  How to reduce returns?
                </button>
                <button type="button" className="sl-chip" onClick={() => void handleAskCopilot('Summarize my net recovery and refund impact.')}>
                  Recovery summary
                </button>
              </div>
            </div>

            <div className="sl-copilot-feed">
              {copilotMessages.map((m, i) => (
                <div
                  key={i}
                  className={`sl-copilot-msg ${m.role === 'user' ? 'sl-copilot-msg-user' : 'sl-copilot-msg-ai'}`}
                >
                  {m.text}
                </div>
              ))}
              {copilotLoading && <div className="sl-copilot-msg sl-copilot-msg-ai">Analyzing seller telemetry...</div>}
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleAskCopilot();
              }}
              style={{ display: 'flex', gap: 8 }}
            >
              <input
                type="text"
                className="sl-input"
                value={copilotInput}
                onChange={(e) => setCopilotInput(e.target.value)}
                placeholder="Ask anything about your returns, SKU defects, recovery value, or policies..."
                disabled={copilotLoading}
              />
              <button type="submit" className="sl-btn" disabled={copilotLoading || !copilotInput.trim()}>
                <SendHorizontal size={14} /> Ask
              </button>
            </form>
          </section>
        )}

        {loading ? (
          <div className="sl-table-wrap" aria-busy="true">
            <div className="sl-skeleton" />
            <div className="sl-skeleton" />
            <div className="sl-skeleton" />
          </div>
        ) : activeTab === 'returns' ? (
          filteredReturns.length === 0 ? (
            <div className="sl-state-box">No return cases found for the selected seller filter.</div>
          ) : (
            <div className="sl-table-wrap">
              <table className="sl-table">
                <thead>
                  <tr>
                    <th>Case / Order</th>
                    <th>Product</th>
                    <th>Seller</th>
                    <th>AI Optimizer &amp; Signals</th>
                    <th>QC / Disposition</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredReturns.map((item) => (
                    <tr key={item.caseId}>
                      <td>
                        <strong>{item.caseId}</strong>
                        <div style={{ fontSize: 12, color: '#64748b' }}>{item.orderId}</div>
                        <div style={{ fontSize: 11, color: '#64748b' }}>{formatUsd(item.orderAmount)}</div>
                      </td>
                      <td>
                        <PortalProductCell
                          name={item.productName}
                          subtitle={`${item.productId} · ${item.category || 'General'}`}
                          imageUrl={item.productImage}
                        />
                      </td>
                      <td>
                        <div style={{ fontWeight: 600 }}>{item.vendorName || item.vendorId || '—'}</div>
                        <div style={{ fontSize: 11, color: '#64748b' }}>{item.customerName || 'Customer'}</div>
                      </td>
                      <td>
                        <div style={{ fontWeight: 600, marginBottom: 4 }}>{item.returnReason}</div>
                        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                          <span className="sl-badge sl-badge-progress">{item.returnStatus}</span>
                          {item.aiDisposition && (
                            <span
                              className={`sl-badge ${
                                item.aiDisposition.recommendedAction === 'RESTOCK'
                                  ? 'sl-badge-done'
                                  : item.aiDisposition.recommendedAction === 'LIQUIDATE'
                                    ? 'sl-badge-pending'
                                    : 'sl-badge-progress'
                              }`}
                              title={item.aiDisposition.rationale}
                            >
                              <Sparkles size={11} />
                              AI: {item.aiDisposition.recommendedAction.replace('_', ' ')} (+{formatUsd(item.aiDisposition.netRecoveryUsd)})
                            </span>
                          )}
                          {item.disputeCopilot?.flagged && item.disputeStatus !== 'OPEN' && (
                            <span className="sl-badge sl-badge-failed" title={item.disputeCopilot.signals.join(' ')}>
                              <ShieldAlert size={11} />
                              Dispute Candidate ({item.disputeCopilot.severity})
                            </span>
                          )}
                        </div>
                      </td>
                      <td>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                          <span
                            className={`sl-badge ${
                              item.qcOutcome === 'Approved'
                                ? 'sl-badge-done'
                                : item.qcOutcome === 'Rejected'
                                  ? 'sl-badge-failed'
                                  : 'sl-badge-pending'
                            }`}
                          >
                            QC: {item.qcOutcome || item.qcStatus || 'Pending'}
                          </span>
                          {item.sellerDisposition && (
                            <span className="sl-badge sl-badge-progress">
                              {String(item.sellerDisposition).replace('_', ' ')}
                            </span>
                          )}
                          {item.disputeStatus === 'OPEN' && (
                            <span className="sl-badge sl-badge-failed">
                              <ShieldAlert size={11} />
                              Disputed ({item.disputeEscalationId})
                            </span>
                          )}
                        </div>
                      </td>
                      <td>
                        <button type="button" className="sl-btn" onClick={() => openReturnModal(item)}>
                          Manage / Inspect
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : activeTab === 'replacements' ? (
          filteredReplacements.length === 0 ? (
            <div className="sl-state-box">No replacement requests found for the selected seller filter.</div>
          ) : (
            <div className="sl-table-wrap">
              <table className="sl-table">
                <thead>
                  <tr>
                    <th>Case / Order</th>
                    <th>Product</th>
                    <th>Seller</th>
                    <th>Stock &amp; Status</th>
                    <th>Tracking / Agent</th>
                    <th>Action</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredReplacements.map((rep) => (
                    <tr key={rep.caseId}>
                      <td>
                        <strong>{rep.caseId}</strong>
                        <div style={{ fontSize: 12, color: '#64748b' }}>{rep.orderId}</div>
                      </td>
                      <td>
                        <PortalProductCell
                          name={rep.replacementProductName || rep.originalProductName}
                          subtitle={`Original: ${rep.originalProductName}`}
                          imageUrl={rep.productImage}
                        />
                      </td>
                      <td>
                        <div style={{ fontWeight: 600 }}>{rep.vendorName || rep.vendorId || '—'}</div>
                        <div style={{ fontSize: 11, color: '#64748b' }}>{rep.customerName || 'Customer'}</div>
                      </td>
                      <td>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                          <span className={`sl-badge ${rep.dispatched ? 'sl-badge-done' : 'sl-badge-pending'}`}>
                            {rep.dispatched ? 'DISPATCHED' : rep.status}
                          </span>
                          <span style={{ fontSize: 11, color: '#64748b' }}>
                            Stock: {rep.stockStatus || 'IN_STOCK'} ({rep.stockQuantity}) {rep.stockReserved ? '· Reserved' : ''}
                          </span>
                        </div>
                      </td>
                      <td>
                        {rep.trackingNumber ? (
                          <span style={{ fontWeight: 600, color: '#15803d' }}>AWB: {rep.trackingNumber}</span>
                        ) : (
                          <span style={{ color: '#64748b', fontSize: 12 }}>
                            {rep.deliveryAgentName || 'Awaiting seller dispatch'}
                          </span>
                        )}
                      </td>
                      <td>
                        {rep.dispatched ? (
                          <span className="sl-badge sl-badge-done">
                            <CheckCircle2 size={12} /> Dispatched
                          </span>
                        ) : (
                          <button
                            type="button"
                            className="sl-btn"
                            onClick={() => {
                              setSelectedReplacement(rep);
                              setTrackingNumber(`TRK-${rep.caseId.slice(-6)}`);
                              setRepNotes('');
                              setModalError('');
                            }}
                          >
                            Confirm &amp; Dispatch
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )
        ) : activeTab === 'settlements' ? (
          filteredSettlements.length === 0 ? (
            <div className="sl-state-box">No refund ledger transactions found for the selected seller filter.</div>
          ) : (
            <div className="sl-table-wrap">
              <table className="sl-table">
                <thead>
                  <tr>
                    <th>Refund / Case</th>
                    <th>Product &amp; Seller</th>
                    <th>Amount</th>
                    <th>Liability</th>
                    <th>Payout Status</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredSettlements.map((s) => {
                    const badge = liabilityBadge(s.liability);
                    return (
                      <tr key={s.id}>
                        <td>
                          <strong>{s.refundId}</strong>
                          <div style={{ fontSize: 12, color: '#64748b' }}>
                            {s.returnId} · {s.orderId}
                          </div>
                        </td>
                        <td>
                          <div style={{ fontWeight: 600 }}>{s.productName || 'Order Item'}</div>
                          <div style={{ fontSize: 11, color: '#64748b' }}>{s.vendorName || s.vendorId || '—'}</div>
                        </td>
                        <td>
                          <strong>{formatUsd(s.amount)}</strong>
                          <div style={{ fontSize: 11, color: '#64748b' }}>{s.paymentMethod}</div>
                        </td>
                        <td>
                          <span className={badge.cls}>{badge.label}</span>
                        </td>
                        <td>
                          <span
                            className={`sl-badge ${
                              s.status === 'Completed'
                                ? 'sl-badge-done'
                                : s.status === 'Failed'
                                  ? 'sl-badge-failed'
                                  : s.status === 'Processing'
                                    ? 'sl-badge-progress'
                                    : 'sl-badge-pending'
                            }`}
                          >
                            {s.status}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )
        ) : activeTab === 'policies' ? (
          <div className="sl-grid-2">
            <div className="sl-card">
              <h2 className="sl-card-title">Active Return Policies (Vendor Overrides &amp; Common)</h2>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {(data?.policies ?? []).slice(0, 10).map((p) => (
                  <div
                    key={p.policyRuleId}
                    style={{
                      padding: 10,
                      borderRadius: 10,
                      border: '1px solid #e2e8f0',
                      background: p.ruleType === 'VENDOR' ? '#eff6ff' : '#f8fafc',
                      fontSize: 12,
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                      <strong>{p.category} — {p.policyName}</strong>
                      <span className={`sl-badge ${p.ruleType === 'VENDOR' ? 'sl-badge-progress' : 'sl-badge-neutral'}`}>
                        {p.ruleType}{p.vendorName ? ` · ${p.vendorName}` : ''}
                      </span>
                    </div>
                    <div style={{ marginTop: 4, color: '#475569' }}>
                      Window: <strong>{p.returnWindowDays} days</strong> · Packaging: {p.packagingRequired ? 'Required' : 'Optional'} ·
                      Refund: {p.refundAllowed ? 'Yes' : 'No'} · Replacement: {p.replacementAllowed ? 'Yes' : 'No'}
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="sl-card">
              <h2 className="sl-card-title">Policy What-If Simulator &amp; Update Request</h2>
              <form onSubmit={handlePolicyRequestSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {!data?.scopedVendorId && (
                  <div className="sl-field">
                    <label htmlFor="pol-vendor">Vendor</label>
                    <select
                      id="pol-vendor"
                      className="sl-select"
                      value={polVendorId}
                      onChange={(e) => setPolVendorId(e.target.value)}
                    >
                      {(data?.vendors ?? []).map((v) => (
                        <option key={v.vendorId} value={v.vendorId}>{v.vendorName}</option>
                      ))}
                    </select>
                  </div>
                )}
                <div className="sl-field">
                  <label htmlFor="pol-cat">Category</label>
                  <input
                    id="pol-cat"
                    className="sl-input"
                    value={polCategory}
                    onChange={(e) => setPolCategory(e.target.value)}
                    placeholder="e.g. Electronics, Home & Kitchen, ALL"
                  />
                </div>
                <div className="sl-field">
                  <label htmlFor="pol-days">Proposed Return Window (Days)</label>
                  <input
                    id="pol-days"
                    type="number"
                    min={0}
                    max={365}
                    className="sl-input"
                    value={polWindowDays}
                    onChange={(e) => setPolWindowDays(e.target.value)}
                  />
                </div>
                <div style={{ display: 'flex', gap: 16, fontSize: 12, fontWeight: 600 }}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <input
                      type="checkbox"
                      checked={polRequirePkg}
                      onChange={(e) => setPolRequirePkg(e.target.checked)}
                    />
                    Original Packaging Required
                  </label>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <input
                      type="checkbox"
                      checked={polRequireSeal}
                      onChange={(e) => setPolRequireSeal(e.target.checked)}
                    />
                    Unbroken Seal Required
                  </label>
                </div>

                <button
                  type="button"
                  className="sl-btn sl-btn-secondary"
                  onClick={() => void handleSimulatePolicy()}
                  disabled={simLoading}
                >
                  <Wand2 size={14} color="#2563eb" />
                  {simLoading ? 'Simulating Historical Impact...' : 'Simulate What-If Impact'}
                </button>

                {simResult && (
                  <div className="sl-sim-result">
                    <div style={{ display: 'flex', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                      <span>Category Orders: <strong>{simResult.totalCategoryOrders}</strong></span>
                      <span>Returns: <strong>{simResult.totalCategoryReturns}</strong></span>
                      <span>Blocked: <strong>{simResult.blockedReturnsCount}</strong> ({simResult.customerImpactPct}%)</span>
                      <span style={{ color: '#15803d' }}>Est. Saved: <strong>{formatUsd(simResult.estimatedSavingsUsd)}</strong></span>
                    </div>
                    <div style={{ color: '#1e3a8a', fontWeight: 600 }}>{simResult.advisoryNote}</div>
                  </div>
                )}

                <div className="sl-field">
                  <label htmlFor="pol-notes">Justification / Notes for Admin</label>
                  <textarea
                    id="pol-notes"
                    className="sl-textarea"
                    value={polNotes}
                    onChange={(e) => setPolNotes(e.target.value)}
                    placeholder="Explain requested window, seal, or packaging policy adjustment..."
                  />
                </div>
                <button type="submit" className="sl-btn" disabled={submitting}>
                  {submitting ? 'Submitting...' : 'Submit Policy Change Request'}
                </button>
              </form>

              {(data?.policyRequests.length ?? 0) > 0 && (
                <div style={{ marginTop: 8, borderTop: '1px solid #e2e8f0', paddingTop: 10 }}>
                  <strong style={{ fontSize: 12 }}>Recent Policy Requests</strong>
                  <ul style={{ margin: '6px 0 0 16px', padding: 0, fontSize: 12, color: '#475569' }}>
                    {data?.policyRequests.map((req) => (
                      <li key={req.id}>
                        <strong>{req.category}</strong> ({req.requestedWindowDays}d) — {req.status}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div className="sl-card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
                <div>
                  <h2 className="sl-card-title">Gemini SKU Root-Cause &amp; Listing-Fix Advisor</h2>
                  <p style={{ margin: '4px 0 0', fontSize: 12, color: '#64748b' }}>
                    Analyze return reasons, QC remarks, and defect summaries with Gemini to uncover actionable catalog &amp; packaging fixes.
                  </p>
                </div>
                <button
                  type="button"
                  className="sl-btn"
                  onClick={() => void handleRunGeminiInsights()}
                  disabled={insightsLoading}
                >
                  <Sparkles size={14} />
                  {insightsLoading ? 'Analyzing with Gemini...' : 'Run Gemini Root-Cause Analysis'}
                </button>
              </div>

              {aiInsights && (
                <div className="sl-ai-box">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <strong>AI Executive Diagnosis</strong>
                    <span className="sl-badge sl-badge-progress">
                      {aiInsights.source === 'llm' ? 'Gemini Live Analysis' : 'Smart Heuristic Analysis'}
                    </span>
                  </div>
                  <p style={{ margin: 0, lineHeight: 1.5 }}>{aiInsights.executiveSummary}</p>
                  <div className="sl-grid-2" style={{ marginTop: 6 }}>
                    {aiInsights.skuRecommendations.map((rec) => (
                      <div
                        key={rec.productId}
                        style={{ padding: 10, borderRadius: 10, background: '#ffffff', border: '1px solid #bfdbfe', color: '#09090b' }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                          <strong>{rec.productName}</strong>
                          <span className="sl-badge sl-badge-done">Save ~{formatUsd(rec.estimatedMonthlySavingsUsd)}/mo</span>
                        </div>
                        <div style={{ marginTop: 5, fontSize: 12, color: '#475569' }}>
                          <div><strong>Root Cause:</strong> {rec.rootCause}</div>
                          <div><strong>Listing Fix:</strong> {rec.listingFix}</div>
                          <div><strong>Packaging Fix:</strong> {rec.packagingFix}</div>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="sl-grid-2">
              <div className="sl-card">
                <h2 className="sl-card-title">Top Returned SKUs</h2>
                {(data?.insights.topSkus.length ?? 0) === 0 ? (
                  <div style={{ fontSize: 13, color: '#64748b' }}>No return trends detected yet.</div>
                ) : (
                  data?.insights.topSkus.map((sku) => (
                    <div
                      key={sku.productId}
                      style={{ padding: 10, borderRadius: 10, border: '1px solid #e2e8f0', background: '#f8fafc', fontSize: 12 }}
                    >
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <strong>{sku.productName}</strong>
                        <span className="sl-badge sl-badge-pending">{sku.returnCount} return(s)</span>
                      </div>
                      <div style={{ color: '#64748b', marginTop: 3 }}>
                        SKU: {sku.productId} · Top Reason: <strong>{sku.topReason}</strong>
                      </div>
                      <div style={{ color: '#1d4ed8', marginTop: 4, fontWeight: 600 }}>
                        Suggestion: {sku.recommendation}
                      </div>
                    </div>
                  ))
                )}
              </div>

              <div className="sl-card">
                <h2 className="sl-card-title">Return Reason Breakdown</h2>
                {(data?.insights.reasonBreakdown.length ?? 0) === 0 ? (
                  <div style={{ fontSize: 13, color: '#64748b' }}>No return reasons recorded yet.</div>
                ) : (
                  data?.insights.reasonBreakdown.map((rb) => (
                    <div key={rb.reason} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, fontWeight: 600 }}>
                        <span>{rb.reason}</span>
                        <span>{rb.count}</span>
                      </div>
                      <div className="sl-bar-track">
                        <div
                          className="sl-bar-fill"
                          style={{ width: `${Math.round((rb.count / maxReasonCount) * 100)}%` }}
                        />
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        )}
      </PortalLayout>

      {selectedReturn && (
        <div
          className="sl-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="sl-ret-modal-title"
          onClick={() => setSelectedReturn(null)}
        >
          <div className="sl-modal" onClick={(e) => e.stopPropagation()}>
            <div className="sl-modal-head">
              <h2 id="sl-ret-modal-title" className="sl-modal-title">
                Return Case {selectedReturn.caseId}
              </h2>
              <button
                type="button"
                className="sl-close-btn"
                onClick={() => setSelectedReturn(null)}
                aria-label="Close modal"
              >
                ✕
              </button>
            </div>

            <div className="sl-info-box">
              <div><strong>Product:</strong> {selectedReturn.productName}</div>
              <div><strong>Order:</strong> {selectedReturn.orderId} ({formatUsd(selectedReturn.orderAmount)})</div>
              <div><strong>Seller:</strong> {selectedReturn.vendorName || selectedReturn.vendorId}</div>
              <div><strong>Reason:</strong> {selectedReturn.returnReason}</div>
              <div><strong>QC Outcome:</strong> {selectedReturn.qcOutcome || selectedReturn.qcStatus || 'Pending'}</div>
              <div><strong>Refund:</strong> {selectedReturn.refundStatus || 'Not queued'}</div>
            </div>

            {/* #1 AI Net-Recovery Advisor */}
            {selectedReturn.aiDisposition && (
              <div className="sl-ai-box">
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
                  <strong>
                    <Sparkles size={13} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                    AI Net-Recovery Advisor: {selectedReturn.aiDisposition.recommendedAction.replace('_', ' ')} ({formatUsd(selectedReturn.aiDisposition.netRecoveryUsd)} est. net · {selectedReturn.aiDisposition.resalePct}%)
                  </strong>
                  <button
                    type="button"
                    className="sl-chip"
                    disabled={submitting}
                    onClick={() => void handleDisposition(selectedReturn.aiDisposition!.recommendedAction)}
                  >
                    Accept AI Recommendation
                  </button>
                </div>
                <div>{selectedReturn.aiDisposition.rationale}</div>
              </div>
            )}

            {/* #2 AI Dispute Flag Banner */}
            {selectedReturn.disputeCopilot?.flagged && (
              <div className="sl-ai-box sl-ai-box-warn">
                <strong>
                  <ShieldAlert size={13} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                  AI Dispute Copilot ({selectedReturn.disputeCopilot.severity} Risk Signal)
                </strong>
                <ul style={{ margin: '2px 0 0 16px', padding: 0 }}>
                  {selectedReturn.disputeCopilot.signals.map((s, idx) => (
                    <li key={idx}>{s}</li>
                  ))}
                </ul>
              </div>
            )}

            {selectedReturn.qcRemarks && (
              <div style={{ fontSize: 12, padding: 10, borderRadius: 10, background: '#f8fafc', border: '1px solid #e2e8f0' }}>
                <strong>QC Remarks:</strong> {selectedReturn.qcRemarks}
              </div>
            )}

            {selectedReturn.customerImages.length > 0 && (
              <div>
                <strong style={{ fontSize: 13 }}>Evidence Photos</strong>
                <div className="sl-images-row" style={{ marginTop: 6 }}>
                  {selectedReturn.customerImages.map((src, i) => (
                    <img key={i} src={src} alt={`Evidence ${i + 1}`} className="sl-thumb" />
                  ))}
                </div>
              </div>
            )}

            {!disputeMode ? (
              <>
                <div className="sl-field">
                  <label htmlFor="sl-disp-notes">Disposition Notes (Optional)</label>
                  <input
                    id="sl-disp-notes"
                    className="sl-input"
                    value={dispNotes}
                    onChange={(e) => setDispNotes(e.target.value)}
                    placeholder="Add warehouse restock bin or RTV pickup instruction..."
                  />
                </div>

                {modalError && <p className="sl-error" role="alert">{modalError}</p>}

                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                  <button
                    type="button"
                    className="sl-btn"
                    disabled={submitting}
                    onClick={() => void handleDisposition('RESTOCK')}
                  >
                    Restock to Inventory
                  </button>
                  <button
                    type="button"
                    className="sl-btn sl-btn-secondary"
                    disabled={submitting}
                    onClick={() => void handleDisposition('RTV_PICKUP')}
                  >
                    Schedule RTV Pickup
                  </button>
                  <button
                    type="button"
                    className="sl-btn sl-btn-secondary"
                    disabled={submitting}
                    onClick={() => void handleDisposition('LIQUIDATE')}
                  >
                    Liquidate / Scrap
                  </button>
                  <button
                    type="button"
                    className="sl-btn sl-btn-danger"
                    style={{ marginLeft: 'auto' }}
                    disabled={submitting}
                    onClick={() => void handleOpenDisputeCopilot()}
                  >
                    <ShieldAlert size={14} /> AI Dispute Copilot
                  </button>
                </div>
              </>
            ) : (
              <form onSubmit={handleDisputeSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {draftLoading && (
                  <div className="sl-ai-box">Running CLIP visual similarity &amp; drafting dispute brief...</div>
                )}
                {disputeDraft && disputeDraft.clipSimilarity !== null && (
                  <div className="sl-ai-box">
                    <strong>CLIP Visual Match vs Catalog: {Math.round(disputeDraft.clipSimilarity * 100)}%</strong>
                  </div>
                )}
                <div className="sl-field">
                  <label htmlFor="sl-dispute-reason">Dispute Reason</label>
                  <select
                    id="sl-dispute-reason"
                    className="sl-select"
                    value={disputeReason}
                    onChange={(e) => setDisputeReason(e.target.value)}
                  >
                    <option value="Swapped / Empty Box Received">Swapped / Empty Box Received</option>
                    <option value="Customer-Induced Physical Damage">Customer-Induced Physical Damage</option>
                    <option value="Serial / IMEI Mismatch on RTV">Serial / IMEI Mismatch on RTV</option>
                    <option value="Missing Accessories / Packaging">Missing Accessories / Packaging</option>
                  </select>
                </div>
                <div className="sl-field">
                  <label htmlFor="sl-dispute-notes">Dispute Details (Escalates to Admin)</label>
                  <textarea
                    id="sl-dispute-notes"
                    className="sl-textarea"
                    value={disputeNotes}
                    onChange={(e) => setDisputeNotes(e.target.value)}
                    placeholder="Describe why this return should be disputed..."
                  />
                </div>
                {modalError && <p className="sl-error" role="alert">{modalError}</p>}
                <div style={{ display: 'flex', gap: 8 }}>
                  <button type="submit" className="sl-btn sl-btn-danger" disabled={submitting || draftLoading}>
                    {submitting ? 'Submitting Dispute...' : 'Submit Seller Dispute'}
                  </button>
                  <button
                    type="button"
                    className="sl-btn sl-btn-secondary"
                    onClick={() => setDisputeMode(false)}
                    disabled={submitting}
                  >
                    Back
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}

      {selectedReplacement && (
        <div
          className="sl-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="sl-rep-modal-title"
          onClick={() => setSelectedReplacement(null)}
        >
          <div className="sl-modal" onClick={(e) => e.stopPropagation()}>
            <div className="sl-modal-head">
              <h2 id="sl-rep-modal-title" className="sl-modal-title">
                Dispatch Replacement — {selectedReplacement.caseId}
              </h2>
              <button
                type="button"
                className="sl-close-btn"
                onClick={() => setSelectedReplacement(null)}
                aria-label="Close modal"
              >
                ✕
              </button>
            </div>
            <form onSubmit={handleDispatchReplacement} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="sl-info-box">
                <div><strong>Product:</strong> {selectedReplacement.replacementProductName || selectedReplacement.originalProductName}</div>
                <div><strong>Customer:</strong> {selectedReplacement.customerName || 'Customer'}</div>
                <div><strong>Stock:</strong> {selectedReplacement.stockStatus || 'IN_STOCK'} ({selectedReplacement.stockQuantity})</div>
              </div>
              <div className="sl-field">
                <label htmlFor="sl-trk">Tracking / AWB Number</label>
                <input
                  id="sl-trk"
                  className="sl-input"
                  value={trackingNumber}
                  onChange={(e) => setTrackingNumber(e.target.value)}
                  required
                />
              </div>
              <div className="sl-field">
                <label htmlFor="sl-rep-notes">Dispatch Notes (Optional)</label>
                <input
                  id="sl-rep-notes"
                  className="sl-input"
                  value={repNotes}
                  onChange={(e) => setRepNotes(e.target.value)}
                  placeholder="Courier partner or packaging note..."
                />
              </div>
              {modalError && <p className="sl-error" role="alert">{modalError}</p>}
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="submit" className="sl-btn" disabled={submitting}>
                  {submitting ? 'Dispatching...' : 'Confirm Stock & Dispatch'}
                </button>
                <button
                  type="button"
                  className="sl-btn sl-btn-secondary"
                  onClick={() => setSelectedReplacement(null)}
                  disabled={submitting}
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
