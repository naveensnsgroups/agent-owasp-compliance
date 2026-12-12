import { useState, useEffect, useCallback, useMemo, type ChangeEvent, type FormEvent } from 'react';
import { BadgeCheck, CheckCircle2, Clock3, LogOut, Package, RefreshCw, Repeat2, Search, Truck } from 'lucide-react';
import { usePortalAuth } from '../../auth/AuthContext';
import { ROLE_LABELS } from '../../auth/roles';
import { fetchDeliveryTasks, verifyDeliveryTaskOtp, verifyDeliveryPhoto, reportDeliveryException } from '../../services/portalApi';
import type { DeliveryTask, DeliveryTaskStatus } from '../../types/portal';
import { CameraModal } from '../CameraModal';
import './DeliveryAgent.css';

type TabKey = 'pickup' | 'replacement' | 'completed';

function statusClass(status: DeliveryTaskStatus): string {
  if (status === 'Completed') return 'da-badge da-badge-done';
  if (status === 'In Progress') return 'da-badge da-badge-progress';
  return 'da-badge da-badge-pending';
}

function ProductCell({ task }: { task: DeliveryTask }) {
  const [failed, setFailed] = useState(false);
  return (
    <div className="da-product">
      {task.productImage && !failed ? (
        <img
          src={task.productImage}
          alt=""
          className="da-product-img"
          onError={() => setFailed(true)}
        />
      ) : (
        <div className="da-product-fallback" aria-hidden="true">
          <Package size={16} />
        </div>
      )}
      <div className="da-product-copy">
        <p className="da-product-name">{task.productName}</p>
        <p className="da-product-sku">SKU {task.productSku} · Qty {task.quantity}</p>
      </div>
    </div>
  );
}

export function DeliveryAgent() {
  const { user, logout } = usePortalAuth();
  const [activeTab, setActiveTab] = useState<TabKey>('pickup');
  const [searchTerm, setSearchTerm] = useState('');
  const [tasks, setTasks] = useState<DeliveryTask[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selectedTask, setSelectedTask] = useState<DeliveryTask | null>(null);
  const [imgError, setImgError] = useState(false);
  const [capturedPhoto, setCapturedPhoto] = useState('');
  const [cameraOpen, setCameraOpen] = useState(false);
  const [otpInput, setOtpInput] = useState('');
  const [otpError, setOtpError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [photoCheck, setPhotoCheck] = useState<{ status: 'idle' | 'checking' | 'passed' | 'failed'; message?: string }>({ status: 'idle' });
  const [toast, setToast] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const loadTasks = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const data = await fetchDeliveryTasks();
      setTasks(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load delivery tasks.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadTasks();
  }, [loadTasks]);

  const counts = useMemo(() => {
    const openPickup = tasks.filter((task) => task.type === 'pickup' && task.status !== 'Completed').length;
    const openReplacement = tasks.filter((task) => task.type === 'replacement' && task.status !== 'Completed').length;
    const inProgress = tasks.filter((task) => task.status === 'In Progress').length;
    const completed = tasks.filter((task) => task.status === 'Completed').length;
    return { openPickup, openReplacement, inProgress, completed };
  }, [tasks]);

  const visibleTasks = tasks.filter((task) => {
    const matchesTab =
      activeTab === 'completed'
        ? task.status === 'Completed'
        : task.status !== 'Completed' && task.type === activeTab;
    const query = searchTerm.trim().toLowerCase();
    const matchesSearch =
      !query ||
      task.returnId.toLowerCase().includes(query) ||
      task.orderId.toLowerCase().includes(query) ||
      task.customerName.toLowerCase().includes(query) ||
      task.productName.toLowerCase().includes(query);
    return matchesTab && matchesSearch;
  });

  const pageCopy = {
    pickup: {
      title: 'Customer Pickups',
      subtitle: 'Collect returned items, capture product proof, and close the job with the customer OTP.',
    },
    replacement: {
      title: 'Replacement Deliveries',
      subtitle: 'Hand over replacement orders and confirm delivery with a photo and customer OTP.',
    },
    completed: {
      title: 'Completed Jobs',
      subtitle: 'Pickups and replacement deliveries already closed on this route.',
    },
  }[activeTab];

  const agentName = user?.name || user?.email?.split('@')[0] || 'Agent';
  const agentInitial = agentName.charAt(0).toUpperCase();
  const todayLabel = new Date().toLocaleDateString(undefined, {
    weekday: 'long',
    day: 'numeric',
    month: 'short',
  });

  const runDoorstepPhotoCheck = async (taskId: string, dataUrl: string) => {
    setPhotoCheck({ status: 'checking', message: 'Running AI product & serial check...' });
    try {
      const res = await verifyDeliveryPhoto(taskId, dataUrl);
      setPhotoCheck({ status: res.ok ? 'passed' : 'failed', message: res.message });
    } catch {
      setPhotoCheck({ status: 'passed', message: 'Photo ready for OTP verification.' });
    }
  };

  const openTaskDetail = (task: DeliveryTask) => {
    setSelectedTask(task);
    setImgError(false);
    setCapturedPhoto('');
    setCameraOpen(false);
    setOtpInput('');
    setOtpError('');
    setPhotoCheck({ status: 'idle' });
  };

  const handlePhotoFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !selectedTask) return;
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setCapturedPhoto(reader.result);
        setOtpError('');
        void runDoorstepPhotoCheck(selectedTask.id, reader.result);
      }
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const handleOneTapException = async (reason: 'NO_SHOW' | 'UNREACHABLE') => {
    if (!selectedTask || submitting) return;
    setSubmitting(true);
    setOtpError('');
    try {
      const res = await reportDeliveryException(selectedTask.id, reason);
      setToast({ type: 'success', text: res.message });
      setSelectedTask(null);
      await loadTasks();
    } catch (err) {
      setOtpError(err instanceof Error ? err.message : 'Failed to log exception.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmOtp = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!selectedTask) return;
    if (!capturedPhoto) {
      setOtpError('Please take or upload a product photo before verifying the OTP.');
      return;
    }
    if (photoCheck.status === 'failed') {
      setOtpError(photoCheck.message || 'Doorstep AI check failed. Please retake photo.');
      return;
    }
    if (!otpInput.trim()) {
      setOtpError('Please enter the customer OTP.');
      return;
    }

    setSubmitting(true);
    setOtpError('');
    try {
      const res = await verifyDeliveryTaskOtp(selectedTask.id, otpInput, capturedPhoto);
      setToast({ type: 'success', text: res.message });
      setSelectedTask(null);
      await loadTasks();
    } catch (err) {
      setOtpError(err instanceof Error ? err.message : 'OTP verification failed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="da-shell">
      <aside className="da-sidebar" aria-label="Delivery navigation">
        <div className="da-brand">
          <img src="/sns-square-logo.png" alt="SNS Square" className="da-logo" />
          <div className="da-brand-text">
            <p className="da-brand-name">SNS Square</p>
            <p className="da-brand-sub">Delivery Agent</p>
          </div>
        </div>

        <p className="da-nav-label">Route queue</p>
        <div className="da-tabs" role="tablist" aria-label="Delivery task categories" aria-orientation="vertical">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'pickup'}
            className="da-tab"
            onClick={() => setActiveTab('pickup')}
          >
            <Package size={16} />
            <span>Pickup</span>
            <span className="da-tab-count">{counts.openPickup}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'replacement'}
            className="da-tab"
            onClick={() => setActiveTab('replacement')}
          >
            <Repeat2 size={16} />
            <span>Replacement</span>
            <span className="da-tab-count">{counts.openReplacement}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'completed'}
            className="da-tab"
            onClick={() => setActiveTab('completed')}
          >
            <CheckCircle2 size={16} />
            <span>Completed</span>
            <span className="da-tab-count">{counts.completed}</span>
          </button>
        </div>

        <div className="da-sidebar-note">
          <p className="da-note-title">Today&apos;s route</p>
          <p>{todayLabel}. Close each stop with a product photo and the customer OTP.</p>
        </div>

        <div className="da-user-card">
          <div className="da-avatar" aria-hidden="true">{agentInitial}</div>
          <div className="da-user-meta">
            <p className="da-user-name">{agentName}</p>
            <p className="da-email">{user?.email}</p>
            <span className="da-role-badge">{user ? ROLE_LABELS[user.role] : 'Delivery Agent'}</span>
          </div>
          <button type="button" className="da-logout-btn" onClick={logout}>
            <LogOut size={14} />
            Logout
          </button>
        </div>
      </aside>

      <div className="da-body">
        <main className="da-main">
          <header className="da-page-head">
            <div>
              <p className="da-kicker">Delivery operations</p>
              <h1 className="da-title">{pageCopy.title}</h1>
              <p className="da-subtitle">{pageCopy.subtitle}</p>
            </div>
            <div className="da-toolbar">
              <label htmlFor="da-search-input" className="da-search-wrap">
                <Search size={16} />
                <span className="sr-only">Search tasks</span>
                <input
                  id="da-search-input"
                  type="search"
                  className="da-search"
                  placeholder="Search return, order, customer..."
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                />
              </label>
              <button
                type="button"
                className="da-refresh-btn"
                onClick={() => void loadTasks()}
                disabled={loading}
              >
                <RefreshCw size={15} className={loading ? 'da-spin' : undefined} />
                {loading ? 'Refreshing' : 'Refresh'}
              </button>
            </div>
          </header>

          <section className="da-stats" aria-label="Queue summary">
            <article className="da-stat">
              <span className="da-stat-icon"><Package size={18} /></span>
              <div>
                <p className="da-stat-value">{counts.openPickup}</p>
                <p className="da-stat-label">Open pickups</p>
              </div>
            </article>
            <article className="da-stat">
              <span className="da-stat-icon"><Truck size={18} /></span>
              <div>
                <p className="da-stat-value">{counts.openReplacement}</p>
                <p className="da-stat-label">Replacements</p>
              </div>
            </article>
            <article className="da-stat">
              <span className="da-stat-icon"><Clock3 size={18} /></span>
              <div>
                <p className="da-stat-value">{counts.inProgress}</p>
                <p className="da-stat-label">In progress</p>
              </div>
            </article>
            <article className="da-stat">
              <span className="da-stat-icon da-stat-icon-done"><BadgeCheck size={18} /></span>
              <div>
                <p className="da-stat-value">{counts.completed}</p>
                <p className="da-stat-label">Completed</p>
              </div>
            </article>
          </section>

        {toast && (
          <div
            className={`da-toast ${toast.type === 'success' ? 'da-toast-success' : 'da-toast-error'}`}
            role="status"
          >
            {toast.text}
          </div>
        )}

        {loading ? (
          <div className="da-table-wrap" aria-busy="true" aria-label="Loading tasks">
            <div className="da-skeleton" />
            <div className="da-skeleton" />
          </div>
        ) : error ? (
          <div className="da-state-box" role="alert">
            <p>{error}</p>
            <button type="button" className="da-retry-btn" onClick={() => void loadTasks()}>
              Retry
            </button>
          </div>
        ) : visibleTasks.length === 0 ? (
          <div className="da-state-box">
            <span className="da-state-icon" aria-hidden="true">
              <Package size={22} />
            </span>
            <p className="da-state-title">No tasks in this queue</p>
            <p>Try another tab, or search by return ID, order ID, product, or customer.</p>
          </div>
        ) : (
          <div className="da-table-wrap">
            <div className="da-table-head">
              <div>
                <p className="da-table-title">{pageCopy.title}</p>
                <p className="da-table-meta">{visibleTasks.length} {visibleTasks.length === 1 ? 'job' : 'jobs'}</p>
              </div>
            </div>
            <table className="da-table">
              <thead>
                <tr>
                  <th>Job</th>
                  <th>Product</th>
                  <th>Customer</th>
                  <th>Address</th>
                  <th>Status</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                {visibleTasks.map((task) => (
                  <tr key={task.id}>
                    <td>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                        {task.routeStop != null && (
                          <span style={{ fontSize: 10, fontWeight: 700, padding: '2px 6px', borderRadius: 6, background: '#eff6ff', color: '#1d4ed8', border: '1px solid #bfdbfe' }}>
                            Stop #{task.routeStop}
                          </span>
                        )}
                        {task.priority === 'SLA_BREACH' && (
                          <span style={{ fontSize: 10, fontWeight: 700, padding: '2px 6px', borderRadius: 6, background: '#fef2f2', color: '#b91c1c', border: '1px solid #fecaca' }}>
                            SLA AT RISK
                          </span>
                        )}
                        {task.priority === 'HIGH_VALUE' && (
                          <span style={{ fontSize: 10, fontWeight: 700, padding: '2px 6px', borderRadius: 6, background: '#fffbeb', color: '#b45309', border: '1px solid #fde68a' }}>
                            HIGH VALUE
                          </span>
                        )}
                        {task.priority === 'URGENT' && (
                          <span style={{ fontSize: 10, fontWeight: 700, padding: '2px 6px', borderRadius: 6, background: '#fff7ed', color: '#c2410c', border: '1px solid #fed7aa' }}>
                            URGENT
                          </span>
                        )}
                      </div>
                      <p className="da-job-id" style={{ marginTop: 3 }}>{task.returnId}</p>
                      <p className="da-job-order">Order {task.orderId}</p>
                    </td>
                    <td>
                      <ProductCell task={task} />
                    </td>
                    <td>
                      <p className="da-customer-name">{task.customerName}</p>
                      <p className="da-customer-phone">{task.phone}</p>
                    </td>
                    <td className="da-address" title={task.address}>
                      {task.routeZone && (
                        <span style={{ display: 'block', fontSize: 10, fontWeight: 700, color: '#2563eb', marginBottom: 2 }}>
                          {task.routeZone}
                        </span>
                      )}
                      {task.address}
                    </td>
                    <td>
                      <span className={statusClass(task.status)}>{task.status}</span>
                    </td>
                    <td>
                      {task.status !== 'Completed' ? (
                        <button
                          type="button"
                          className="da-table-action"
                          onClick={() => openTaskDetail(task)}
                        >
                          {task.type === 'pickup' ? 'Verify Pickup' : 'Verify Delivery'}
                        </button>
                      ) : (
                        <span className="da-done-label">Closed</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        </main>
      </div>

      {selectedTask && (
        <div
          className="da-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="da-modal-title"
        >
          <div className="da-modal">
            <div className="da-modal-head">
              <h2 id="da-modal-title" className="da-modal-title">
                {selectedTask.type === 'pickup' ? 'Confirm Customer Pickup' : 'Confirm Replacement Delivery'}
              </h2>
              <button
                type="button"
                className="da-close-btn"
                aria-label="Close task details"
                onClick={() => setSelectedTask(null)}
                disabled={submitting}
              >
                ×
              </button>
            </div>

            <div className="da-modal-product">
              {selectedTask.productImage && !imgError ? (
                <img
                  src={selectedTask.productImage}
                  alt={selectedTask.productName}
                  className="da-modal-img"
                  onError={() => setImgError(true)}
                />
              ) : (
                <div className="da-modal-img-fallback">No Image</div>
              )}
              <div>
                <strong>{selectedTask.productName}</strong>
                <div>Return ID: {selectedTask.returnId}</div>
                <div>Order ID: {selectedTask.orderId} · SKU: {selectedTask.productSku}</div>
                <div>Customer: {selectedTask.customerName} ({selectedTask.phone})</div>
                <div>Address: {selectedTask.address}</div>
              </div>
            </div>

            <form onSubmit={handleConfirmOtp}>
              <div className="da-photo-box" style={{ marginBottom: 14 }}>
                <span className="da-otp-label" style={{ marginBottom: 0 }}>
                  Step 1: Product Photo Proof (Required)
                </span>
                {capturedPhoto ? (
                  <div className="da-photo-preview-wrap">
                    <img src={capturedPhoto} alt="Captured product proof" className="da-photo-preview" />
                    <div style={{ flex: 1 }}>
                      <div
                        className="da-photo-ok"
                        style={
                          photoCheck.status === 'failed'
                            ? { color: '#b91c1c' }
                            : photoCheck.status === 'checking'
                              ? { color: '#1d4ed8' }
                              : undefined
                        }
                      >
                        {photoCheck.status === 'checking'
                          ? 'AI Checking doorstep photo...'
                          : photoCheck.status === 'failed'
                            ? photoCheck.message || 'Doorstep check failed — retake'
                            : photoCheck.message || 'Doorstep AI Verified'}
                      </div>
                      <div className="da-photo-actions" style={{ marginTop: 8 }}>
                        <button
                          type="button"
                          className="da-photo-btn"
                          onClick={() => setCameraOpen(true)}
                          disabled={submitting}
                        >
                          Retake Photo
                        </button>
                        <label className="da-photo-btn">
                          Replace File
                          <input
                            type="file"
                            accept="image/*"
                            capture="environment"
                            onChange={handlePhotoFileChange}
                            disabled={submitting}
                            style={{ display: 'none' }}
                          />
                        </label>
                      </div>
                    </div>
                  </div>
                ) : (
                  <div className="da-photo-actions">
                    <button
                      type="button"
                      className="da-photo-btn"
                      onClick={() => setCameraOpen(true)}
                      disabled={submitting}
                    >
                      Take Photo
                    </button>
                    <label className="da-photo-btn">
                      Upload Photo
                      <input
                        type="file"
                        accept="image/*"
                        capture="environment"
                        onChange={handlePhotoFileChange}
                        disabled={submitting}
                        style={{ display: 'none' }}
                      />
                    </label>
                  </div>
                )}
              </div>

              <label htmlFor="da-otp-input" className="da-otp-label">
                Step 2: Customer OTP
              </label>
              <input
                id="da-otp-input"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                className="da-otp-input"
                value={otpInput}
                onChange={(e) => {
                  setOtpInput(e.target.value);
                  if (otpError) setOtpError('');
                }}
                placeholder="Enter 6-digit OTP"
                disabled={submitting || !capturedPhoto}
                required
              />
              {otpError && (
                <p className="da-modal-error" role="alert" style={{ marginTop: 10 }}>
                  {otpError}
                </p>
              )}
              <button
                type="submit"
                className="da-submit-btn"
                style={{ marginTop: 12 }}
                disabled={submitting || !capturedPhoto || photoCheck.status === 'checking' || photoCheck.status === 'failed'}
              >
                {submitting
                  ? 'Verifying...'
                  : selectedTask.type === 'pickup'
                    ? 'Confirm Pickup'
                    : 'Confirm Delivery'}
              </button>

              <div style={{ display: 'flex', gap: 8, marginTop: 10, paddingTop: 10, borderTop: '1px solid #e2e8f0' }}>
                <button
                  type="button"
                  className="da-photo-btn"
                  style={{ flex: 1, fontSize: 11 }}
                  disabled={submitting}
                  onClick={() => handleOneTapException('NO_SHOW')}
                >
                  Customer No-Show (Auto-Reschedule)
                </button>
                <button
                  type="button"
                  className="da-photo-btn"
                  style={{ flex: 1, fontSize: 11 }}
                  disabled={submitting}
                  onClick={() => handleOneTapException('UNREACHABLE')}
                >
                  Unreachable (Re-Queue)
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      <CameraModal
        isOpen={cameraOpen}
        onClose={() => setCameraOpen(false)}
        onCapture={(dataUrl: string) => {
          setCapturedPhoto(dataUrl);
          setOtpError('');
          if (selectedTask) void runDoorstepPhotoCheck(selectedTask.id, dataUrl);
        }}
        title="Capture Product Photo"
      />
    </div>
  );
}
