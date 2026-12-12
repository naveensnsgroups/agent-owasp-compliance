import { FetchStreamTransport } from '@langchain/langgraph-sdk/react';

// All requests go through Vite's /api proxy (or same-origin) so httpOnly session cookies work cleanly.
const API_BASE = '/api';

export class APIError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'APIError';
    this.status = status;
  }
}

async function apiJson(path: string, options: RequestInit = {}) {
  try {
    const response = await fetch(`${API_BASE}${path}`, {
      credentials: 'include',
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...((options.headers as Record<string, string>) || {}),
      },
      ...options,
    });

    const data = await response.json().catch(() => null);

    if (!response.ok) {
      const errorMessage = data?.error || `Request failed with status ${response.status}`;
      throw new APIError(errorMessage, response.status);
    }

    return data;
  } catch (error) {
    if (error instanceof APIError) throw error;
    if (error?.name === 'TypeError' && error.message.toLowerCase().includes('fetch')) {
      throw new APIError('Unable to connect to the backend server. Please verify the backend is running.', 503);
    }
    throw new APIError(error?.message || 'An unexpected networking error occurred.');
  }
}

/**
 * Streams a chat turn from the LangGraph backend via @langchain/langgraph-sdk FetchStreamTransport.
 * Supports { sessionId, message }, { sessionId, edit }, { sessionId, resume: { approved } }, { sessionId, retry: true }.
 */
export async function streamChat(payload, signal, onEvent) {
  const transport = new FetchStreamTransport({
    apiUrl: `${API_BASE}/chat`,
    fetch: async (url: RequestInfo | URL, init?: RequestInit) => {
      const response = await fetch(url, { ...init, credentials: 'include' });
      if (!response.ok || !response.body) {
        const data = await response.json().catch(() => null);
        throw new APIError(data?.error || `Request failed with status ${response.status}`, response.status);
      }
      return response;
    },
    onRequest: (_url, init) => ({
      ...init,
      body: JSON.stringify(payload),
    }),
  });

  const stream = await transport.stream({
    input: null,
    context: undefined,
    command: undefined,
    signal,
  });

  for await (const evt of stream) {
    if (evt.event) {
      onEvent({ event: evt.event, data: evt.data });
    }
  }
}

/**
 * Authenticates customer credentials against the LangGraph PostgreSQL backend.
 */
export async function loginAgent(email, password, rememberMe = false) {
  const data = await apiJson('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ role: 'customer', email, password, rememberMe }),
  });

  if (!data?.user || data.user.role !== 'customer') {
    throw new APIError('Customer authentication failed.', 401);
  }

  return { user: data.user };
}

/**
 * Authenticates admin credentials against the LangGraph PostgreSQL backend.
 */
export async function adminLogin(email, password) {
  const data = await apiJson('/auth/login', {
    method: 'POST',
    body: JSON.stringify({ role: 'admin', email, password }),
  });

  if (!data?.user || data.user.role !== 'admin') {
    throw new APIError('Admin authentication failed.', 401);
  }

  return { user: data.user };
}

export async function logoutUser(role) {
  return apiJson('/auth/logout', {
    method: 'POST',
    body: role ? JSON.stringify({ role }) : undefined,
  });
}

export async function fetchCurrentUser() {
  return apiJson('/auth/me');
}

export async function fetchChatSessions() {
  return apiJson('/chat/sessions');
}

export async function fetchChatBottlenecks() {
  return apiJson('/chat/bottlenecks');
}

export async function fetchChatSessionMessages(sessionId) {
  return apiJson(`/chat/sessions/${encodeURIComponent(sessionId)}`);
}

export async function renameChatSession(sessionId, title) {
  return apiJson(`/chat/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ title }),
  });
}

export async function deleteChatSession(sessionId) {
  return apiJson(`/chat/sessions/${encodeURIComponent(sessionId)}`, {
    method: 'DELETE',
  });
}

export async function uploadChatImages(images) {
  return apiJson('/chat/upload', {
    method: 'POST',
    body: JSON.stringify(images),
  });
}

export async function validateEvidenceSlot(payload: {
  slot: 'front' | 'back' | 'damage';
  image: string;
  sessionId?: string | null;
  orderId?: string | null;
}) {
  return apiJson('/chat/validate-slot', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function addEscalationNote(escalationId: string, note: string) {
  return apiJson(`/chat/escalations/${encodeURIComponent(escalationId)}/note`, {
    method: 'POST',
    body: JSON.stringify({ note }),
  });
}

// ── Admin Policy Rules & Escalations ─────────────────────────────────────────
export async function fetchPolicyRules(): Promise<{ rules: any[]; conditionOptions?: any }> {
  const rules = await apiJson('/admin/policies');
  return { rules: Array.isArray(rules) ? rules : [] };
}

export async function resolvePolicyRule(category, vendorId = '') {
  const params = new URLSearchParams({ category });
  if (vendorId) params.set('vendor_id', vendorId);
  return apiJson(`/admin/policies/resolve?${params.toString()}`);
}

export async function fetchVendorsForRules() {
  const vendors = await apiJson('/admin/vendors');
  return { vendors: Array.isArray(vendors) ? vendors : [] };
}

export async function createPolicyRule(rule) {
  return apiJson('/admin/policies', {
    method: 'POST',
    body: JSON.stringify({
      rule_type: rule.rule_type || 'COMMON',
      vendor_id: rule.rule_type === 'VENDOR' ? (rule.vendor_id || null) : null,
      vendor_name: rule.rule_type === 'VENDOR' ? (rule.vendor_name || null) : null,
      policy_name: rule.policy_name,
      category: rule.category,
      return_window_days: Number(rule.return_window_days),
      allowed_conditions: rule.allowed_conditions,
      seal_requirement: rule.seal_requirement || '',
      packaging_required: Boolean(rule.packaging_required),
      accessories_required: Boolean(rule.accessories_required),
      refund_allowed: Boolean(rule.refund_allowed),
      replacement_allowed: Boolean(rule.replacement_allowed),
      exchange_allowed: Boolean(rule.exchange_allowed),
      high_risk_requires_manual_review: Boolean(rule.high_risk_requires_manual_review),
      active: Boolean(rule.active),
    }),
  });
}

export async function updatePolicyRule(id, rule) {
  return apiJson(`/admin/policies/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify({
      rule_type: rule.rule_type || 'COMMON',
      vendor_id: rule.rule_type === 'VENDOR' ? (rule.vendor_id || null) : null,
      vendor_name: rule.rule_type === 'VENDOR' ? (rule.vendor_name || null) : null,
      policy_name: rule.policy_name,
      category: rule.category,
      return_window_days: Number(rule.return_window_days),
      allowed_conditions: rule.allowed_conditions,
      seal_requirement: rule.seal_requirement || '',
      packaging_required: Boolean(rule.packaging_required),
      accessories_required: Boolean(rule.accessories_required),
      refund_allowed: Boolean(rule.refund_allowed),
      replacement_allowed: Boolean(rule.replacement_allowed),
      exchange_allowed: Boolean(rule.exchange_allowed),
      high_risk_requires_manual_review: Boolean(rule.high_risk_requires_manual_review),
      active: Boolean(rule.active),
    }),
  });
}

export async function fetchEscalations() {
  return apiJson('/admin/escalations');
}

export async function updateEscalation(id, payload) {
  return apiJson(`/admin/escalations/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export async function fetchAdminConversations() {
  return apiJson('/admin/conversations');
}

export async function getPopularQuestions() {
  const data = await apiJson('/chat/popular-questions');
  return Array.isArray(data?.questions) ? data.questions : [];
}

export async function fetchAdminConversationDetail(customerId, sessionId) {
  return apiJson(`/admin/conversations/${encodeURIComponent(customerId)}/${encodeURIComponent(sessionId)}`);
}
