import type {
  AccountantRefundItem,
  AuthSession,
  DeliveryTask,
  DeliveryTaskStatus,
  DeliveryTaskType,
  OtpVerifyResponse,
  QCChecklistItem,
  QCItem,
  QCOutcome,
  SellerDispositionAction,
  SellerDisputeDraftResponse,
  SellerInsightsAnalysisResponse,
  SellerOverviewResponse,
  SellerPolicySimulationResponse,
  WarehouseReturnItem,
} from '../types/portal';

const API_BASE = import.meta.env.VITE_API_BASE_URL || '/api';
const SESSION_STORAGE_KEY = 'rl_portal_session';

let onUnauthorized: (() => void) | null = null;

export function registerUnauthorizedHandler(handler: () => void): void {
  onUnauthorized = handler;
}

export class PortalApiError extends Error {
  status: number;
  constructor(message: string, status = 500) {
    super(message);
    this.name = 'PortalApiError';
    this.status = status;
  }
}

export function getStoredSession(): AuthSession | null {
  try {
    const raw = sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AuthSession>;
    if (parsed.token && parsed.user?.email && parsed.user?.role) {
      return parsed as AuthSession;
    }
    return null;
  } catch {
    return null;
  }
}

export function saveStoredSession(session: AuthSession): void {
  sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
}

export function clearStoredSession(): void {
  sessionStorage.removeItem(SESSION_STORAGE_KEY);
}

async function requestJson<T>(path: string, options: RequestInit = {}): Promise<T> {
  const session = getStoredSession();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(session?.token ? { Authorization: `Bearer ${session.token}` } : {}),
    ...((options.headers as Record<string, string>) || {}),
  };

  const response = await fetch(`${API_BASE}${path}`, {
    credentials: 'include',
    ...options,
    headers,
  });

  if (response.status === 401) {
    onUnauthorized?.();
    throw new PortalApiError('Session expired. Please sign in again.', 401);
  }

  const data = (await response.json().catch(() => null)) as { error?: string; message?: string } | null;
  if (!response.ok) {
    throw new PortalApiError(data?.error || data?.message || `Request failed (${response.status})`, response.status);
  }

  return data as T;
}

// ── Auth ──────────────────────────────────────────────────────────────────────
export async function portalLoginRequest(email: string, password: string): Promise<AuthSession> {
  return requestJson<AuthSession>('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ email: email.trim().toLowerCase(), password }),
  });
}

// ── Delivery Agent ────────────────────────────────────────────────────────────
export async function fetchDeliveryTasks(
  type?: DeliveryTaskType,
  status?: DeliveryTaskStatus
): Promise<DeliveryTask[]> {
  const params = new URLSearchParams();
  if (type) params.set('type', type);
  if (status) params.set('status', status);
  const qs = params.toString();
  return requestJson<DeliveryTask[]>(`/delivery/tasks${qs ? `?${qs}` : ''}`);
}

export async function verifyDeliveryTaskOtp(
  id: string,
  otp: string,
  photo: string
): Promise<OtpVerifyResponse> {
  return requestJson<OtpVerifyResponse>(`/delivery/tasks/${encodeURIComponent(id)}/verify-otp`, {
    method: 'POST',
    body: JSON.stringify({ otp: otp.trim(), photo }),
  });
}

export async function verifyDeliveryPhoto(
  id: string,
  photo: string
): Promise<{ ok: boolean; status: 'passed' | 'failed'; message: string; similarity?: number; serial_detected?: string | null }> {
  return requestJson(`/delivery/tasks/${encodeURIComponent(id)}/verify-photo`, {
    method: 'POST',
    body: JSON.stringify({ photo }),
  });
}

export async function reportDeliveryException(
  id: string,
  reason: 'NO_SHOW' | 'UNREACHABLE' | 'ADDRESS_ISSUE' = 'NO_SHOW'
): Promise<{ ok: boolean; message: string }> {
  return requestJson(`/delivery/tasks/${encodeURIComponent(id)}/exception`, {
    method: 'POST',
    body: JSON.stringify({ reason }),
  });
}

// ── Warehouse ─────────────────────────────────────────────────────────────────
export async function fetchWarehouseReturns(): Promise<WarehouseReturnItem[]> {
  return requestJson<WarehouseReturnItem[]>('/warehouse/returns');
}

export async function verifyWarehouseReturnOtp(id: string, otp: string): Promise<OtpVerifyResponse> {
  return requestJson<OtpVerifyResponse>(`/warehouse/returns/${encodeURIComponent(id)}/verify-otp`, {
    method: 'POST',
    body: JSON.stringify({ otp: otp.trim() }),
  });
}

export async function batchReceiveWarehouseReturns(
  ids: string[]
): Promise<{ ok: boolean; count: number; message: string }> {
  return requestJson('/warehouse/returns/batch-receive', {
    method: 'POST',
    body: JSON.stringify({ ids }),
  });
}

// ── QC ────────────────────────────────────────────────────────────────────────
export async function fetchQCItems(): Promise<QCItem[]> {
  return requestJson<QCItem[]>('/qc/items');
}

export async function submitQCResult(
  id: string,
  payload: { outcome: QCOutcome; checklist: QCChecklistItem[]; remarks: string }
): Promise<QCItem> {
  return requestJson<QCItem>(`/qc/items/${encodeURIComponent(id)}/result`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

// ── Accountants ───────────────────────────────────────────────────────────────
export async function fetchAccountantRefunds(): Promise<AccountantRefundItem[]> {
  return requestJson<AccountantRefundItem[]>('/accountants/refunds');
}

export async function confirmAccountantRefund(id: string): Promise<AccountantRefundItem> {
  return requestJson<AccountantRefundItem>(`/accountants/refunds/${encodeURIComponent(id)}/confirm`, {
    method: 'POST',
  });
}

export async function smartRetryAccountantRefund(
  id: string,
  action: 'retry' | 'fallback_link' = 'retry',
  alternateMethod?: string
): Promise<{ ok: boolean; message: string; refund?: AccountantRefundItem }> {
  return requestJson(`/accountants/refunds/${encodeURIComponent(id)}/smart-retry`, {
    method: 'POST',
    body: JSON.stringify({ action, alternateMethod }),
  });
}

export async function fetchAccountantDailyLedger(): Promise<{
  generatedAt: string;
  completedCount: number;
  completedTotal: number;
  processingCount: number;
  processingTotal: number;
  pendingCount: number;
  pendingTotal: number;
  failedCount: number;
  failedTotal: number;
  stuckCount: number;
  flaggedDiscrepancies: Array<{ refundId: string; returnId: string; issue: string }>;
}> {
  return requestJson('/accountants/daily-ledger');
}

// ── Seller ────────────────────────────────────────────────────────────────────
export async function fetchSellerOverview(vendorId?: string): Promise<SellerOverviewResponse> {
  const qs = vendorId && vendorId !== 'ALL' ? `?vendorId=${encodeURIComponent(vendorId)}` : '';
  return requestJson<SellerOverviewResponse>(`/seller/overview${qs}`);
}

export async function submitSellerDisposition(
  caseId: string,
  action: SellerDispositionAction,
  notes?: string
): Promise<{ ok: boolean; disposition: SellerDispositionAction; message: string }> {
  return requestJson(`/seller/returns/${encodeURIComponent(caseId)}/disposition`, {
    method: 'POST',
    body: JSON.stringify({ action, notes }),
  });
}

export async function submitSellerDispute(
  caseId: string,
  reason: string,
  notes: string
): Promise<{ ok: boolean; escalationId: string; message: string }> {
  return requestJson(`/seller/returns/${encodeURIComponent(caseId)}/dispute`, {
    method: 'POST',
    body: JSON.stringify({ reason, notes }),
  });
}

export async function dispatchSellerReplacement(
  caseId: string,
  trackingNumber: string,
  notes?: string
): Promise<{ ok: boolean; message: string }> {
  return requestJson(`/seller/replacements/${encodeURIComponent(caseId)}/dispatch`, {
    method: 'POST',
    body: JSON.stringify({ trackingNumber, notes }),
  });
}

export async function submitSellerPolicyRequest(payload: {
  vendorId: string;
  category: string;
  requestedWindowDays: number;
  notes: string;
}): Promise<{ ok: boolean; id: string; message: string }> {
  return requestJson('/seller/policy-requests', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function bulkAutoRestockSellerReturns(
  caseIds: string[]
): Promise<{ ok: boolean; appliedCount: number; skippedCount: number; message: string }> {
  return requestJson('/seller/returns/bulk-auto-restock', {
    method: 'POST',
    body: JSON.stringify({ caseIds }),
  });
}

export async function fetchSellerDisputeDraft(caseId: string): Promise<SellerDisputeDraftResponse> {
  return requestJson(`/seller/returns/${encodeURIComponent(caseId)}/dispute-draft`, {
    method: 'POST',
  });
}

export async function askSellerCopilot(
  question: string,
  vendorId?: string,
  history: Array<{ role: 'user' | 'assistant'; text: string }> = []
): Promise<{ answer: string; source: 'llm' | 'fallback' }> {
  return requestJson('/seller/copilot/ask', {
    method: 'POST',
    body: JSON.stringify({
      question,
      vendorId: vendorId && vendorId !== 'ALL' ? vendorId : undefined,
      history,
    }),
  });
}

export async function analyzeSellerSkuInsights(vendorId?: string): Promise<SellerInsightsAnalysisResponse> {
  return requestJson('/seller/insights/analyze', {
    method: 'POST',
    body: JSON.stringify({ vendorId: vendorId && vendorId !== 'ALL' ? vendorId : undefined }),
  });
}

export async function simulateSellerPolicy(payload: {
  vendorId?: string;
  category: string;
  proposedWindowDays: number;
  requirePackaging: boolean;
  requireSeal: boolean;
}): Promise<SellerPolicySimulationResponse> {
  return requestJson('/seller/policies/simulate', {
    method: 'POST',
    body: JSON.stringify({
      ...payload,
      vendorId: payload.vendorId && payload.vendorId !== 'ALL' ? payload.vendorId : undefined,
    }),
  });
}
