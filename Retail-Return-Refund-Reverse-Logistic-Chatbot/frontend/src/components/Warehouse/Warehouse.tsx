import { useState, useEffect, useCallback, type FormEvent } from 'react';
import { Package, Clock, CheckCircle2, Boxes, QrCode, AlertTriangle, Layers } from 'lucide-react';
import { usePortalAuth } from '../../auth/AuthContext';
import { fetchWarehouseReturns, verifyWarehouseReturnOtp, batchReceiveWarehouseReturns } from '../../services/portalApi';
import type { WarehouseReturnItem, WarehouseReturnStatus } from '../../types/portal';
import { PortalLayout, PortalProductCell } from '../PortalLayout';
import './Warehouse.css';

export function Warehouse() {
  const { user, logout } = usePortalAuth();
  const [items, setItems] = useState<WarehouseReturnItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [statusFilter, setStatusFilter] = useState<'ALL' | WarehouseReturnStatus>('ALL');
  const [selectedItem, setSelectedItem] = useState<WarehouseReturnItem | null>(null);
  const [otpInput, setOtpInput] = useState('');
  const [otpError, setOtpError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [toast, setToast] = useState('');
  const [scanCode, setScanCode] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [batchSubmitting, setBatchSubmitting] = useState(false);

  const loadReturns = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await fetchWarehouseReturns();
      setItems(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load warehouse returns.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadReturns();
  }, [loadReturns]);

  const filteredItems = items.filter((item) => {
    if (statusFilter !== 'ALL' && item.status !== statusFilter) return false;
    const q = searchTerm.trim().toLowerCase();
    if (!q) return true;
    return (
      item.returnId.toLowerCase().includes(q) ||
      item.orderId.toLowerCase().includes(q) ||
      item.productName.toLowerCase().includes(q)
    );
  });

  const openDetail = (item: WarehouseReturnItem) => {
    setSelectedItem(item);
    setOtpInput('');
    setOtpError('');
  };

  const handleBarcodeScan = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const code = scanCode.trim().toLowerCase();
    if (!code) {
      setToast('Please enter or scan a Return ID, Order ID, or SKU first.');
      return;
    }
    const match =
      items.find(
        (i) =>
          i.returnId.toLowerCase() === code ||
          i.orderId.toLowerCase() === code ||
          i.id.toLowerCase() === code ||
          i.productSku.toLowerCase() === code
      ) ??
      items.find(
        (i) =>
          i.returnId.toLowerCase().includes(code) ||
          i.orderId.toLowerCase().includes(code) ||
          i.productSku.toLowerCase().includes(code)
      );
    if (!match) {
      setToast(`No warehouse return found matching barcode/ID "${scanCode.trim()}".`);
      return;
    }
    setScanCode('');
    openDetail(match);
  };

  const toggleSelectId = (id: string) => {
    setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };

  const selectSameAgentBatch = () => {
    const awaiting = filteredItems.filter((i) => i.status === 'Awaiting Drop');
    if (!awaiting.length) {
      setToast("No 'Awaiting Drop' returns available for batch intake.");
      return;
    }
    const anchorAgent =
      (selectedIds.length ? awaiting.find((i) => selectedIds.includes(i.id))?.deliveryAgentName : awaiting[0].deliveryAgentName) ||
      awaiting[0].deliveryAgentName;
    const matchedIds = awaiting.filter((i) => i.deliveryAgentName === anchorAgent).map((i) => i.id);
    setSelectedIds(matchedIds);
    setToast(`Selected ${matchedIds.length} awaiting drop(s) for delivery agent ${anchorAgent}.`);
  };

  const handleBatchConfirm = async () => {
    if (!selectedIds.length || batchSubmitting) return;
    setBatchSubmitting(true);
    try {
      const res = await batchReceiveWarehouseReturns(selectedIds);
      setToast(res.message);
      setSelectedIds([]);
      await loadReturns();
    } catch (err) {
      setToast(err instanceof Error ? err.message : 'Batch intake failed.');
    } finally {
      setBatchSubmitting(false);
    }
  };

  const handleConfirmDrop = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!selectedItem) return;
    if (!otpInput.trim()) {
      setOtpError('Please enter the warehouse drop OTP.');
      return;
    }

    setSubmitting(true);
    setOtpError('');
    try {
      const res = await verifyWarehouseReturnOtp(selectedItem.id, otpInput);
      setToast(res.message);
      setSelectedItem(null);
      await loadReturns();
    } catch (err) {
      setOtpError(err instanceof Error ? err.message : 'OTP verification failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const awaitingCount = items.filter((i) => i.status === 'Awaiting Drop').length;
  const receivedCount = items.filter((i) => i.status === 'Received').length;
  const delayedCount = items.filter((i) => i.delayAlert).length;
  const totalUnits = items.reduce((sum, i) => sum + (Number(i.quantity) || 0), 0);

  return (
    <>
      <PortalLayout
        portalLabel="Warehouse Portal"
        navHeading="Receiving queue"
        tabs={[
          { key: 'ALL', label: 'All Returns', count: items.length, icon: <Boxes size={16} /> },
          { key: 'Awaiting Drop', label: 'Awaiting Drop', count: awaitingCount, icon: <Clock size={16} /> },
          { key: 'Received', label: 'Received', count: receivedCount, icon: <CheckCircle2 size={16} /> },
        ]}
        activeTab={statusFilter}
        onTabChange={(k) => setStatusFilter(k as 'ALL' | WarehouseReturnStatus)}
        noteTitle="Drop-off intake"
        noteBody="Verify the delivery agent's drop OTP to log receipt and route the item to Quality Control."
        kicker="Warehouse operations"
        title="Incoming Return Drops"
        subtitle="Confirm handoffs from delivery agents and forward received packages to QC inspection."
        searchPlaceholder="Search return ID, order ID, or product..."
        searchValue={searchTerm}
        onSearchChange={setSearchTerm}
        onRefresh={() => void loadReturns()}
        loading={loading}
        kpis={[
          { label: 'Total Incoming', value: items.length, hint: 'All tracked drops', icon: <Boxes size={18} />, tone: 'blue' },
          { label: 'Awaiting Drop', value: awaitingCount, hint: 'Pending agent handoff', icon: <Clock size={18} />, tone: 'amber' },
          { label: 'Sent to QC', value: receivedCount, hint: 'Verified & received', icon: <CheckCircle2 size={18} />, tone: 'green' },
          { label: 'Total Units', value: totalUnits, hint: 'Across all shipments', icon: <Package size={18} />, tone: 'blue' },
        ]}
        user={user}
        onLogout={logout}
      >
        {toast && (
          <div className="wh-toast wh-toast-success" role="status">
            {toast}
          </div>
        )}

        {/* Anomaly & Delay Alert Banner */}
        {delayedCount > 0 && (
          <div
            style={{
              marginBottom: 12,
              padding: '10px 14px',
              borderRadius: 12,
              border: '1px solid #fcd34d',
              background: '#fffbeb',
              color: '#92400e',
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              fontSize: 13,
              fontWeight: 600,
            }}
          >
            <AlertTriangle size={16} />
            <span>
              {delayedCount} package{delayedCount === 1 ? ' was' : 's were'} picked up by a delivery agent over 12h ago and {delayedCount === 1 ? 'is' : 'are'} still awaiting warehouse drop.
            </span>
          </div>
        )}

        {/* QR / Barcode Scan Auto-Intake & Batch Intake Toolbar */}
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 10,
            alignItems: 'center',
            justifyContent: 'space-between',
            marginBottom: 12,
            padding: '10px 14px',
            borderRadius: 12,
            border: '1px solid #e2e8f0',
            background: '#ffffff',
          }}
        >
          <form onSubmit={handleBarcodeScan} style={{ display: 'flex', gap: 8, flex: '1 1 280px', alignItems: 'center' }}>
            <QrCode size={18} color="#2563eb" />
            <input
              type="text"
              value={scanCode}
              onChange={(e) => setScanCode(e.target.value)}
              placeholder="Scan QR / AWB / Return ID (e.g. CASE000002)..."
              className="wh-input"
              style={{ marginBottom: 0, flex: 1 }}
            />
            <button type="submit" className="wh-action-btn" style={{ whiteSpace: 'nowrap' }}>
              Auto-Locate
            </button>
          </form>

          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <button
              type="button"
              className="wh-action-btn wh-action-btn-secondary"
              onClick={selectSameAgentBatch}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                opacity: awaitingCount === 0 ? 0.6 : 1,
              }}
              title={awaitingCount === 0 ? 'No Awaiting Drop items available' : 'Select all awaiting drops from the same delivery agent'}
            >
              <Layers size={14} />
              Select Agent Batch
            </button>
            {selectedIds.length > 0 && (
              <button
                type="button"
                className="wh-action-btn"
                onClick={() => void handleBatchConfirm()}
                disabled={batchSubmitting}
              >
                {batchSubmitting ? 'Confirming...' : `Batch Confirm (${selectedIds.length})`}
              </button>
            )}
          </div>
        </div>

        {loading ? (
          <div className="wh-table-wrap" aria-busy="true">
            <div className="wh-skeleton" />
            <div className="wh-skeleton" />
            <div className="wh-skeleton" />
          </div>
        ) : error ? (
          <div className="wh-state-box" role="alert">
            <p>{error}</p>
            <button type="button" className="wh-retry-btn" onClick={() => void loadReturns()}>
              Retry
            </button>
          </div>
        ) : filteredItems.length === 0 ? (
          <div className="wh-state-box">No incoming returns match your filter.</div>
        ) : (
          <div className="wh-table-wrap">
            <table className="wh-table">
              <thead>
                <tr>
                  <th style={{ width: 32 }}></th>
                  <th>Return / Order</th>
                  <th>Product</th>
                  <th>Qty</th>
                  <th>Delivery Agent</th>
                  <th>Routing &amp; Status</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {filteredItems.map((item) => (
                  <tr key={item.id}>
                    <td>
                      {item.status === 'Awaiting Drop' && (
                        <input
                          type="checkbox"
                          checked={selectedIds.includes(item.id)}
                          onChange={() => toggleSelectId(item.id)}
                          aria-label={`Select ${item.returnId}`}
                        />
                      )}
                    </td>
                    <td>
                      <strong>{item.returnId}</strong>
                      <div style={{ fontSize: 12, color: '#64748b' }}>{item.orderId}</div>
                    </td>
                    <td>
                      <PortalProductCell
                        name={item.productName}
                        subtitle={item.orderId}
                        imageUrl={item.productImage}
                      />
                    </td>
                    <td>{item.quantity}</td>
                    <td>{item.deliveryAgentName}</td>
                    <td>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <div>
                          <span className={`wh-badge ${item.status === 'Received' ? 'wh-badge-done' : 'wh-badge-pending'}`}>
                            {item.status}
                          </span>
                          {item.status === 'Received' && <span className="wh-qc-note">Routed</span>}
                        </div>
                        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                          {item.dispositionRoute === 'FAST_TRACK_RESTOCK' && (
                            <span style={{ fontSize: 10, fontWeight: 700, padding: '2px 6px', borderRadius: 6, background: '#ecfdf5', color: '#047857', border: '1px solid #a7f3d0' }}>
                              Fast-Track Restock
                            </span>
                          )}
                          {item.dispositionRoute === 'HIGH_RISK_INSPECTION' && (
                            <span style={{ fontSize: 10, fontWeight: 700, padding: '2px 6px', borderRadius: 6, background: '#fef2f2', color: '#b91c1c', border: '1px solid #fecaca' }}>
                              High-Risk Inspection
                            </span>
                          )}
                          {(!item.dispositionRoute || item.dispositionRoute === 'STANDARD_QC') && (
                            <span style={{ fontSize: 10, fontWeight: 700, padding: '2px 6px', borderRadius: 6, background: '#eff6ff', color: '#1d4ed8', border: '1px solid #bfdbfe' }}>
                              Standard QC
                            </span>
                          )}
                          {item.delayAlert && (
                            <span style={{ fontSize: 10, fontWeight: 700, padding: '2px 6px', borderRadius: 6, background: '#fffbeb', color: '#b45309', border: '1px solid #fde68a' }}>
                              SLA Delay ({item.hoursInTransit}h)
                            </span>
                          )}
                        </div>
                      </div>
                    </td>
                    <td>
                      <button
                        type="button"
                        className={`wh-action-btn ${item.status === 'Received' ? 'wh-action-btn-secondary' : ''}`}
                        onClick={() => openDetail(item)}
                      >
                        {item.status === 'Received' ? 'View' : 'Receive Drop'}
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
          className="wh-drawer-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="wh-drawer-title"
        >
          <div className="wh-drawer">
            <div className="wh-drawer-head">
              <h2 id="wh-drawer-title" className="wh-drawer-title">Return Drop Details</h2>
              <button
                type="button"
                className="wh-close-btn"
                aria-label="Close drawer"
                onClick={() => setSelectedItem(null)}
                disabled={submitting}
              >
                ×
              </button>
            </div>

            <div className="wh-detail-card">
              {selectedItem.productImage && (
                <img
                  src={selectedItem.productImage}
                  alt={selectedItem.productName}
                  className="wh-detail-img"
                />
              )}
              <div>
                <div><strong>Return ID:</strong> {selectedItem.returnId}</div>
                <div><strong>Order ID:</strong> {selectedItem.orderId}</div>
                <div><strong>Product:</strong> {selectedItem.productName} ({selectedItem.productSku})</div>
                <div><strong>Quantity:</strong> {selectedItem.quantity}</div>
                <div><strong>Delivery Agent:</strong> {selectedItem.deliveryAgentName}</div>
                <div><strong>Status:</strong> {selectedItem.status}</div>
                {selectedItem.serviceNowTicketId && (
                  <div><strong>ServiceNow Ticket:</strong> {selectedItem.serviceNowTicketId}</div>
                )}
              </div>
            </div>

            {selectedItem.status === 'Awaiting Drop' ? (
              <form onSubmit={handleConfirmDrop}>
                <label htmlFor="wh-otp-input" className="wh-label">
                  Warehouse Drop OTP
                </label>
                <input
                  id="wh-otp-input"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  className="wh-input"
                  value={otpInput}
                  onChange={(e) => {
                    setOtpInput(e.target.value);
                    if (otpError) setOtpError('');
                  }}
                  placeholder="Enter OTP from email"
                  disabled={submitting}
                  required
                />
                {otpError && <p className="wh-error" role="alert">{otpError}</p>}
                <button type="submit" className="wh-submit-btn" disabled={submitting}>
                  {submitting ? 'Verifying...' : 'Confirm Drop Received'}
                </button>
              </form>
            ) : (
              <div className="wh-toast wh-toast-success">
                Drop confirmed. Item has been Sent to QC.
              </div>
            )}
          </div>
        </div>
      )}
    </>
  );
}
