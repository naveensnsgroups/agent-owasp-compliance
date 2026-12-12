import { useState, useRef, useEffect, useCallback, lazy, Suspense } from 'react';
import { CheckCircle, XCircle, AlertTriangle } from 'lucide-react';
import { ChatHeader } from './components/ChatHeader';
import { WelcomeScreen } from './components/WelcomeScreen';
import { ChatMessage } from './components/ChatMessage';
import { ChatInput } from './components/ChatInput';
import { streamChat, fetchCurrentUser, logoutUser, fetchChatSessions, fetchChatBottlenecks, fetchChatSessionMessages, renameChatSession, deleteChatSession, uploadChatImages } from './services/api';
import { LoginPage } from './components/LoginPage';
import { AdminLoginPage } from './components/AdminLoginPage';
const AdminDashboard = lazy(() => import('./components/AdminDashboard').then((m) => ({ default: m.AdminDashboard })));
import { AuthProvider } from './auth/AuthContext';
import { ProtectedRoute } from './auth/ProtectedRoute';
import { isPortalPath } from './auth/roles';
import { Login } from './components/Login/Login';
const DeliveryAgent = lazy(() => import('./components/DeliveryAgent/DeliveryAgent').then((m) => ({ default: m.DeliveryAgent })));
const Warehouse = lazy(() => import('./components/Warehouse/Warehouse').then((m) => ({ default: m.Warehouse })));
const QC = lazy(() => import('./components/QC/QC').then((m) => ({ default: m.QC })));
const Accountants = lazy(() => import('./components/Accountants/Accountants').then((m) => ({ default: m.Accountants })));
const Seller = lazy(() => import('./components/Seller/Seller').then((m) => ({ default: m.Seller })));

const TOOL_LABELS = {
  list_my_orders: 'Looking up your orders...',
  check_return_eligibility: 'Checking return eligibility...',
  get_return_policy: 'Reading the return policy...',
  get_my_cases: 'Checking your cases...',
  create_return_request: 'Preparing your return request...',
  check_fraud_and_evidence: 'Checking fraud score & verifying evidence...',
  escalate_to_human: 'Contacting our support team...',
  save_memory: 'Saving that for next time...',
  delete_memory: 'Updating preferences...',
};

function App() {
  const [currentPath, setCurrentPath] = useState(() => window.location.pathname);

  useEffect(() => {
    const onPopState = () => setCurrentPath(window.location.pathname);
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = useCallback((path: string) => {
    if (window.location.pathname !== path) {
      window.history.pushState(null, '', path);
      setCurrentPath(path);
    }
  }, []);

  const [sessionId, setSessionId] = useState(() => {
    const saved = sessionStorage.getItem('activeChatSessionId');
    if (saved) return saved;
    const fresh = crypto.randomUUID();
    sessionStorage.setItem('activeChatSessionId', fresh);
    return fresh;
  });
  const [sessions, setSessions] = useState<any[]>([]);
  const [messages, setMessages] = useState<any[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [statusText, setStatusText] = useState('');
  const [pendingConfirmation, setPendingConfirmation] = useState<any>(null);
  const [lastUserMessage, setLastUserMessage] = useState<{ text: string; image: any; labeledImages?: any } | string | null>(null);
  const abortControllerRef = useRef<AbortController | null>(null);

  // Track the product_id so CLIP can validate uploaded images reliably
  const [_confirmedProductId, setConfirmedProductId] = useState(() => {
    return sessionStorage.getItem('confirmedProductId') || null;
  });
  const [authChecking, setAuthChecking] = useState(true);
  const [isAuthenticated, setIsAuthenticated] = useState(false);
  const [agentEmail, setAgentEmail] = useState('');
  const [bottleneckAlerts, setBottleneckAlerts] = useState<any[]>([]);

  // ── Admin auth state ──────────────────────────────────────────────────────
  const [isAdminAuthenticated, setIsAdminAuthenticated] = useState(false);
  const [adminUsername, setAdminUsername] = useState('');

  const handleAdminLogin = (user) => {
    setIsAdminAuthenticated(true);
    setAdminUsername(user?.name || 'Admin');
    navigate('/admin/dashboard');
  };

  const handleAdminLogout = async () => {
    try { await logoutUser('admin'); } catch {}
    setIsAdminAuthenticated(false);
    setAdminUsername('');
    navigate('/admin/login');
  };

  const handleAuthError = (err) => {
    if (err?.status === 401 || err?.status === 403) {
      setIsAuthenticated(false);
      setAgentEmail('');
      setSessions([]);
      return true;
    }
    return false;
  };

  const loadSessions = async () => {
    try {
      const rows = await fetchChatSessions();
      setSessions(Array.isArray(rows) ? rows : []);
    } catch (err) {
      handleAuthError(err);
    }
  };

  // Verify session strictly with backend httpOnly cookie on initial load
  useEffect(() => {
    fetchCurrentUser()
      .then(async (res) => {
        const adminUser = res?.admin || (res?.user?.role === 'admin' ? res.user : null);
        const customerUser = res?.customer || (res?.user?.role === 'customer' ? res.user : null);
        if (adminUser) {
          setIsAdminAuthenticated(true);
          setAdminUsername(adminUser.name || 'Admin');
        }
        if (customerUser) {
          setIsAuthenticated(true);
          setAgentEmail(customerUser.name || '');
          const rows = await fetchChatSessions().catch(() => []);
          const list = Array.isArray(rows) ? rows : [];
          setSessions(list);
          const savedSid = sessionStorage.getItem('activeChatSessionId');
          const targetSid = savedSid && list.some((s) => s.session_id === savedSid) ? savedSid : list[0]?.session_id;
          if (targetSid) {
            await handleSelectSession(targetSid);
          }
        }
      })
      .catch(() => {})
      .finally(() => setAuthChecking(false));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Fetch proactive bottleneck/delay alerts and listen for real-time delay notifications
  useEffect(() => {
    if (!isAuthenticated) {
      setBottleneckAlerts([]);
      return;
    }
    fetchChatBottlenecks()
      .then((res) => {
        if (Array.isArray(res?.alerts)) setBottleneckAlerts(res.alerts);
      })
      .catch(() => {});

    const es = new EventSource('/api/chat/live-updates', { withCredentials: true });
    es.addEventListener('status_update', (event) => {
      try {
        const data = JSON.parse((event as MessageEvent).data);
        if (!data?.case_id || !String(data?.event_type || '').startsWith('DELAY_')) return;
        setBottleneckAlerts((prev) => {
          const exists = prev.some((a) => a.case_id === data.case_id && a.event_type === data.event_type);
          if (exists) return prev;
          return [
            {
              case_id: data.case_id,
              event_type: data.event_type,
              title: data.title,
              message: data.message,
              stage: data.stage,
              revised_eta: data.event_type === 'DELAY_PICKUP' ? '2–4 business days (reschedule available)' : '2–3 business days',
              can_reschedule: data.event_type === 'DELAY_PICKUP',
            },
            ...prev,
          ];
        });
      } catch {
        // ignore malformed SSE payload
      }
    });
    return () => es.close();
  }, [isAuthenticated]);

  const messagesEndRef = useRef(null);


  // Auto-scroll to the bottom of the feed whenever messages update or loading state changes
  useEffect(() => {
    if (messagesEndRef.current) {
      messagesEndRef.current.scrollIntoView({ behavior: 'smooth' });
    }
  }, [messages, isLoading]);

  const handleSendMessage = async (text, imageAttachment = null, extraProductId = null, labeledImages = null) => {
    const trimmed = text ? text.trim() : '';
    if (!trimmed && !imageAttachment) return;

    // Direct home command check
    if (!imageAttachment && (trimmed.toLowerCase() === 'home' || trimmed.toLowerCase() === '/home')) {
      handleHome();
      return;
    }

    if (extraProductId) {
      setConfirmedProductId(extraProductId);
      sessionStorage.setItem('confirmedProductId', extraProductId);
    }

    const imageList = Array.isArray(imageAttachment)
      ? imageAttachment
      : (imageAttachment ? [imageAttachment] : []);
    const primaryImage = imageList[0] || null;

    // Save for retry actions
    setLastUserMessage({ text: trimmed, image: imageAttachment, labeledImages });

    // Create user message
    const userMsgId = crypto.randomUUID();
    const newUserMessage = {
      id: userMsgId,
      sender: 'user',
      text: trimmed,
      image: primaryImage,
      images: imageList,
      labeledImages: labeledImages || null,
      timestamp: new Date(),
      status: 'sending',
    };

    const isCancelChoice = /\b(cancel|abort|stop)\b/i.test(trimmed) ||
                           trimmed.toLowerCase().includes('different item') ||
                           trimmed.toLowerCase().includes('choose another');

    if (isCancelChoice) {
      setConfirmedProductId(null);
      sessionStorage.removeItem('confirmedProductId');
      sessionStorage.removeItem('confirmedOrderId');
      sessionStorage.removeItem('confirmedProductImage');
    }

    // Mark the last AI message as clicked when the user selects a quick-reply or card option
    setMessages((prev) =>
      prev.map((msg, idx) =>
        idx === prev.length - 1 && msg.sender === 'ai'
          ? { ...msg, isClicked: true }
          : msg
      )
    );

    setMessages((prev) => [...prev, newUserMessage]);
    setIsLoading(true);
    setStatusText('Thinking...');
    setPendingConfirmation(null);

    const aiMsgId = crypto.randomUUID();
    let streamedText = '';
    let receivedInterrupt = null;
    let receivedProducts = null;
    let receivedRecommendations = null;
    let receivedCases = null;
    let receivedLiveUpdates = null;
    let receivedUiOptions = null;
    let receivedEscalation = null;

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      let payloadMessage = trimmed || (imageAttachment ? 'I have uploaded the product photo.' : '');
      if (labeledImages || imageList.length > 0) {
        const uploadPayload = labeledImages || {
          front: imageList[0] || null,
          back: imageList[1] || imageList[0] || null,
          damage: imageList[2] || imageList[0] || null,
        };
        const uploaded = await uploadChatImages(uploadPayload);
        const parts = [
          uploaded?.front_image_url ? `front_image_url="${uploaded.front_image_url}"` : '',
          uploaded?.back_image_url ? `back_image_url="${uploaded.back_image_url}"` : '',
          uploaded?.damage_image_url ? `damage_image_url="${uploaded.damage_image_url}"` : '',
        ].filter(Boolean);
        if (parts.length) {
          payloadMessage = `${payloadMessage}\n\n[Evidence photos: ${parts.join(', ')}]`;
        }
      }

      await streamChat({ sessionId, message: payloadMessage }, controller.signal, (evt) => {
        if (evt.event === 'status') {
          setStatusText(String(evt.data || 'Processing...'));
        } else if (evt.event === 'tools') {
          const toolNames = Array.isArray(evt.data) ? evt.data : [];
          const label = TOOL_LABELS[toolNames[0]] || 'Checking your details...';
          setStatusText(label);
        } else if (evt.event === 'products') {
          receivedProducts = Array.isArray(evt.data) ? evt.data : null;
          if (receivedProducts?.length) {
            setMessages((prev) => prev.map((m) => (m.id === aiMsgId ? { ...m, productCards: receivedProducts } : m)));
          }
        } else if (evt.event === 'cases') {
          receivedCases = Array.isArray(evt.data) ? evt.data : null;
          if (receivedCases?.length) {
            setMessages((prev) => prev.map((m) => (m.id === aiMsgId ? { ...m, caseTrackers: receivedCases } : m)));
          }
        } else if (evt.event === 'live_updates') {
          receivedLiveUpdates = Array.isArray(evt.data) ? evt.data : null;
          if (receivedLiveUpdates?.length) {
            setMessages((prev) => prev.map((m) => (m.id === aiMsgId ? { ...m, liveUpdates: receivedLiveUpdates } : m)));
          }
        } else if (evt.event === 'ui_options') {
          receivedUiOptions = Array.isArray(evt.data) ? evt.data : null;
          if (receivedUiOptions?.length) {
            setMessages((prev) => prev.map((m) => (m.id === aiMsgId ? { ...m, quickReplyOptions: receivedUiOptions } : m)));
          }
        } else if (evt.event === 'escalation') {
          receivedEscalation = evt.data?.escalation_id ? evt.data : null;
          if (receivedEscalation) {
            setMessages((prev) => prev.map((m) => (m.id === aiMsgId ? { ...m, escalationTicket: receivedEscalation } : m)));
          }
        } else if (evt.event === 'recommendations') {
          receivedRecommendations = Array.isArray(evt.data) ? evt.data : null;
          if (receivedRecommendations?.length) {
            setMessages((prev) => prev.map((m) => (m.id === aiMsgId ? { ...m, recommendedProducts: receivedRecommendations } : m)));
          }
        } else if (evt.event === 'token') {
          streamedText += evt.data;
          setMessages((prev) => {
            const exists = prev.some((m) => m.id === aiMsgId);
            if (exists) {
              return prev.map((m) =>
                m.id === aiMsgId
                  ? {
                      ...m,
                      text: streamedText,
                      ...(receivedProducts ? { productCards: receivedProducts } : {}),
                      ...(receivedRecommendations ? { recommendedProducts: receivedRecommendations } : {}),
                      ...(receivedCases ? { caseTrackers: receivedCases } : {}),
                      ...(receivedLiveUpdates ? { liveUpdates: receivedLiveUpdates } : {}),
                      ...(receivedUiOptions ? { quickReplyOptions: receivedUiOptions } : {}),
                      ...(receivedEscalation ? { escalationTicket: receivedEscalation } : {}),
                    }
                  : m
              );
            }
            return [
              ...prev,
              {
                id: aiMsgId,
                sender: 'ai',
                text: streamedText,
                ...(receivedProducts ? { productCards: receivedProducts } : {}),
                ...(receivedRecommendations ? { recommendedProducts: receivedRecommendations } : {}),
                ...(receivedCases ? { caseTrackers: receivedCases } : {}),
                ...(receivedLiveUpdates ? { liveUpdates: receivedLiveUpdates } : {}),
                ...(receivedUiOptions ? { quickReplyOptions: receivedUiOptions } : {}),
                ...(receivedEscalation ? { escalationTicket: receivedEscalation } : {}),
                timestamp: new Date(),
                status: 'sent',
              },
            ];
          });
        } else if (evt.event === 'replace') {
          streamedText = evt.data;
          setMessages((prev) => {
            const exists = prev.some((m) => m.id === aiMsgId);
            if (exists) {
              return prev.map((m) =>
                m.id === aiMsgId
                  ? {
                      ...m,
                      text: streamedText,
                      ...(receivedProducts ? { productCards: receivedProducts } : {}),
                      ...(receivedRecommendations ? { recommendedProducts: receivedRecommendations } : {}),
                      ...(receivedCases ? { caseTrackers: receivedCases } : {}),
                      ...(receivedLiveUpdates ? { liveUpdates: receivedLiveUpdates } : {}),
                      ...(receivedUiOptions ? { quickReplyOptions: receivedUiOptions } : {}),
                      ...(receivedEscalation ? { escalationTicket: receivedEscalation } : {}),
                    }
                  : m
              );
            }
            return [
              ...prev,
              {
                id: aiMsgId,
                sender: 'ai',
                text: streamedText,
                ...(receivedProducts ? { productCards: receivedProducts } : {}),
                ...(receivedRecommendations ? { recommendedProducts: receivedRecommendations } : {}),
                ...(receivedCases ? { caseTrackers: receivedCases } : {}),
                ...(receivedLiveUpdates ? { liveUpdates: receivedLiveUpdates } : {}),
                ...(receivedUiOptions ? { quickReplyOptions: receivedUiOptions } : {}),
                ...(receivedEscalation ? { escalationTicket: receivedEscalation } : {}),
                timestamp: new Date(),
                status: 'sent',
              },
            ];
          });
        } else if (evt.event === 'interrupt') {
          receivedInterrupt = evt.data;
          setPendingConfirmation(evt.data);
        } else if (evt.event === 'error') {
          const errText = evt.data?.message || 'Something went wrong while answering. Please try again.';
          setMessages((prev) => [
            ...prev,
            {
              id: aiMsgId,
              sender: 'ai',
              text: errText,
              timestamp: new Date(),
              status: 'sent',
            },
          ]);
        }
      });

      // Update user message status to 'sent'
      setMessages((prev) =>
        prev.map((msg) => (msg.id === userMsgId ? { ...msg, status: 'sent' } : msg))
      );

      // If no tokens were streamed and an interrupt arrived, ensure a helpful prompt is shown
      if (!streamedText && receivedInterrupt) {
        setMessages((prev) => [
          ...prev,
          {
            id: aiMsgId,
            sender: 'ai',
            text: 'Please review and confirm your return request below.',
            timestamp: new Date(),
            status: 'sent',
          },
        ]);
      }

    } catch (error) {
      if (error?.name === 'AbortError') return;
      if (handleAuthError(error)) return;
      console.warn('[Chat] Stream request failed:', error?.message || error);

      setMessages((prev) =>
        prev.map((msg) => (msg.id === userMsgId ? { ...msg, status: 'sent' } : msg))
      );

      const errorText =
        error?.status === 503
          ? '⚠️ Unable to reach the server. Please check your connection and try again.'
          : error?.message || 'Something went wrong. Please try again.';

      setMessages((prev) => [
        ...prev,
        {
          id: crypto.randomUUID(),
          sender: 'ai',
          text: errorText,
          timestamp: new Date(),
          status: 'sent',
        },
      ]);
    } finally {
      setIsLoading(false);
      setStatusText('');
      loadSessions();
    }
  };

  const handleEditLastMessage = async (newText) => {
    const trimmed = newText?.trim();
    if (!trimmed || isLoading || pendingConfirmation) return;

    const lastUserIdx = messages.findLastIndex((m) => m.sender === 'user');
    if (lastUserIdx < 0) return;

    setMessages((prev) =>
      prev.slice(0, lastUserIdx + 1).map((m, idx) =>
        idx === lastUserIdx ? { ...m, text: trimmed, status: 'sending' } : m
      )
    );
    setIsLoading(true);
    setStatusText('Updating message...');
    setPendingConfirmation(null);

    const aiMsgId = crypto.randomUUID();
    let streamedText = '';
    let receivedInterrupt = null;
    let receivedProducts = null;
    let receivedRecommendations = null;
    let receivedCases = null;
    let receivedLiveUpdates = null;
    let receivedUiOptions = null;
    let receivedEscalation = null;

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      await streamChat({ sessionId, edit: trimmed }, controller.signal, (evt) => {
        if (evt.event === 'status') {
          setStatusText(String(evt.data || 'Processing...'));
        } else if (evt.event === 'tools') {
          const toolNames = Array.isArray(evt.data) ? evt.data : [];
          setStatusText(TOOL_LABELS[toolNames[0]] || 'Checking your details...');
        } else if (evt.event === 'products') {
          receivedProducts = Array.isArray(evt.data) ? evt.data : null;
          if (receivedProducts?.length) {
            setMessages((prev) => prev.map((m) => (m.id === aiMsgId ? { ...m, productCards: receivedProducts } : m)));
          }
        } else if (evt.event === 'cases') {
          receivedCases = Array.isArray(evt.data) ? evt.data : null;
          if (receivedCases?.length) {
            setMessages((prev) => prev.map((m) => (m.id === aiMsgId ? { ...m, caseTrackers: receivedCases } : m)));
          }
        } else if (evt.event === 'live_updates') {
          receivedLiveUpdates = Array.isArray(evt.data) ? evt.data : null;
          if (receivedLiveUpdates?.length) {
            setMessages((prev) => prev.map((m) => (m.id === aiMsgId ? { ...m, liveUpdates: receivedLiveUpdates } : m)));
          }
        } else if (evt.event === 'ui_options') {
          receivedUiOptions = Array.isArray(evt.data) ? evt.data : null;
          if (receivedUiOptions?.length) {
            setMessages((prev) => prev.map((m) => (m.id === aiMsgId ? { ...m, quickReplyOptions: receivedUiOptions } : m)));
          }
        } else if (evt.event === 'escalation') {
          receivedEscalation = evt.data?.escalation_id ? evt.data : null;
          if (receivedEscalation) {
            setMessages((prev) => prev.map((m) => (m.id === aiMsgId ? { ...m, escalationTicket: receivedEscalation } : m)));
          }
        } else if (evt.event === 'recommendations') {
          receivedRecommendations = Array.isArray(evt.data) ? evt.data : null;
          if (receivedRecommendations?.length) {
            setMessages((prev) => prev.map((m) => (m.id === aiMsgId ? { ...m, recommendedProducts: receivedRecommendations } : m)));
          }
        } else if (evt.event === 'token') {
          streamedText += evt.data;
          setMessages((prev) => {
            const exists = prev.some((m) => m.id === aiMsgId);
            const extras = {
              ...(receivedProducts ? { productCards: receivedProducts } : {}),
              ...(receivedRecommendations ? { recommendedProducts: receivedRecommendations } : {}),
              ...(receivedCases ? { caseTrackers: receivedCases } : {}),
              ...(receivedLiveUpdates ? { liveUpdates: receivedLiveUpdates } : {}),
              ...(receivedUiOptions ? { quickReplyOptions: receivedUiOptions } : {}),
              ...(receivedEscalation ? { escalationTicket: receivedEscalation } : {}),
            };
            if (exists) {
              return prev.map((m) => (m.id === aiMsgId ? { ...m, text: streamedText, ...extras } : m));
            }
            return [...prev, { id: aiMsgId, sender: 'ai', text: streamedText, ...extras, timestamp: new Date(), status: 'sent' }];
          });
        } else if (evt.event === 'replace') {
          streamedText = evt.data;
          setMessages((prev) => {
            const exists = prev.some((m) => m.id === aiMsgId);
            const extras = {
              ...(receivedProducts ? { productCards: receivedProducts } : {}),
              ...(receivedRecommendations ? { recommendedProducts: receivedRecommendations } : {}),
              ...(receivedCases ? { caseTrackers: receivedCases } : {}),
              ...(receivedLiveUpdates ? { liveUpdates: receivedLiveUpdates } : {}),
              ...(receivedUiOptions ? { quickReplyOptions: receivedUiOptions } : {}),
              ...(receivedEscalation ? { escalationTicket: receivedEscalation } : {}),
            };
            if (exists) {
              return prev.map((m) => (m.id === aiMsgId ? { ...m, text: streamedText, ...extras } : m));
            }
            return [...prev, { id: aiMsgId, sender: 'ai', text: streamedText, ...extras, timestamp: new Date(), status: 'sent' }];
          });
        } else if (evt.event === 'interrupt') {
          receivedInterrupt = evt.data;
          setPendingConfirmation(evt.data);
        } else if (evt.event === 'error') {
          setMessages((prev) => [
            ...prev,
            { id: aiMsgId, sender: 'ai', text: evt.data?.message || 'Something went wrong while answering.', timestamp: new Date(), status: 'sent' },
          ]);
        }
      });

      setMessages((prev) => prev.map((m, idx) => (idx === lastUserIdx ? { ...m, status: 'sent' } : m)));
      if (!streamedText && receivedInterrupt) {
        setMessages((prev) => [
          ...prev,
          { id: aiMsgId, sender: 'ai', text: 'Please review and confirm your return request below.', timestamp: new Date(), status: 'sent' },
        ]);
      }
    } catch (error) {
      if (error?.name !== 'AbortError') {
        setMessages((prev) => [
          ...prev.map((m, idx) => (idx === lastUserIdx ? { ...m, status: 'sent' } : m)),
          { id: crypto.randomUUID(), sender: 'ai', text: error?.message || 'Failed to edit message.', timestamp: new Date(), status: 'sent' },
        ]);
      }
    } finally {
      setIsLoading(false);
      setStatusText('');
      loadSessions();
    }
  };

  const handleConfirmReturn = async (approved) => {
    if (!pendingConfirmation || isLoading) return;
    setPendingConfirmation(null);
    setIsLoading(true);
    setStatusText(approved ? 'Submitting your return request...' : 'Cancelling request...');

    const aiMsgId = crypto.randomUUID();
    let streamedText = '';
    let receivedRecommendations = null;

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      await streamChat({ sessionId, resume: { approved } }, controller.signal, (evt) => {
        if (evt.event === 'status') {
          setStatusText(String(evt.data || 'Processing...'));
        } else if (evt.event === 'tools') {
          const toolNames = Array.isArray(evt.data) ? evt.data : [];
          setStatusText(TOOL_LABELS[toolNames[0]] || 'Finalizing...');
        } else if (evt.event === 'recommendations') {
          receivedRecommendations = Array.isArray(evt.data) ? evt.data : null;
          if (receivedRecommendations?.length) {
            setMessages((prev) => prev.map((m) => (m.id === aiMsgId ? { ...m, recommendedProducts: receivedRecommendations } : m)));
          }
        } else if (evt.event === 'token') {
          streamedText += evt.data;
          setMessages((prev) => {
            const exists = prev.some((m) => m.id === aiMsgId);
            if (exists) {
              return prev.map((m) =>
                m.id === aiMsgId
                  ? { ...m, text: streamedText, ...(receivedRecommendations ? { recommendedProducts: receivedRecommendations } : {}) }
                  : m
              );
            }
            return [
              ...prev,
              {
                id: aiMsgId,
                sender: 'ai',
                text: streamedText,
                ...(receivedRecommendations ? { recommendedProducts: receivedRecommendations } : {}),
                timestamp: new Date(),
                status: 'sent',
              },
            ];
          });
        } else if (evt.event === 'replace') {
          streamedText = evt.data;
          setMessages((prev) => {
            const exists = prev.some((m) => m.id === aiMsgId);
            if (exists) {
              return prev.map((m) =>
                m.id === aiMsgId
                  ? { ...m, text: streamedText, ...(receivedRecommendations ? { recommendedProducts: receivedRecommendations } : {}) }
                  : m
              );
            }
            return [
              ...prev,
              {
                id: aiMsgId,
                sender: 'ai',
                text: streamedText,
                ...(receivedRecommendations ? { recommendedProducts: receivedRecommendations } : {}),
                timestamp: new Date(),
                status: 'sent',
              },
            ];
          });
        } else if (evt.event === 'interrupt') {
          setPendingConfirmation(evt.data);
        } else if (evt.event === 'error') {
          setMessages((prev) => [
            ...prev,
            {
              id: aiMsgId,
              sender: 'ai',
              text: evt.data?.message || 'Unable to process confirmation.',
              timestamp: new Date(),
              status: 'sent',
            },
          ]);
        }
      });
    } catch (error) {
      if (error?.name !== 'AbortError') {
        setMessages((prev) => [
          ...prev,
          {
            id: crypto.randomUUID(),
            sender: 'ai',
            text: error?.message || 'Failed to complete confirmation.',
            timestamp: new Date(),
            status: 'sent',
          },
        ]);
      }
    } finally {
      setIsLoading(false);
      setStatusText('');
      loadSessions();
    }
  };

  const handleRetry = async () => {
    if (isLoading) return;
    setIsLoading(true);
    setStatusText('Resuming...');
    const aiMsgId = crypto.randomUUID();
    let streamedText = '';
    let receivedCases = null;
    let receivedLiveUpdates = null;
    let receivedProducts = null;
    let receivedRecommendations = null;
    let receivedUiOptions = null;
    let receivedEscalation = null;

    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      await streamChat({ sessionId, retry: true }, controller.signal, (evt) => {
        if (evt.event === 'status') setStatusText(String(evt.data || 'Processing...'));
        else if (evt.event === 'tools') {
          const toolNames = Array.isArray(evt.data) ? evt.data : [];
          setStatusText(TOOL_LABELS[toolNames[0]] || 'Checking your details...');
        } else if (evt.event === 'products') {
          receivedProducts = Array.isArray(evt.data) ? evt.data : null;
          if (receivedProducts?.length) setMessages((prev) => prev.map((m) => (m.id === aiMsgId ? { ...m, productCards: receivedProducts } : m)));
        } else if (evt.event === 'cases') {
          receivedCases = Array.isArray(evt.data) ? evt.data : null;
          if (receivedCases?.length) setMessages((prev) => prev.map((m) => (m.id === aiMsgId ? { ...m, caseTrackers: receivedCases } : m)));
        } else if (evt.event === 'live_updates') {
          receivedLiveUpdates = Array.isArray(evt.data) ? evt.data : null;
          if (receivedLiveUpdates?.length) setMessages((prev) => prev.map((m) => (m.id === aiMsgId ? { ...m, liveUpdates: receivedLiveUpdates } : m)));
        } else if (evt.event === 'ui_options') {
          receivedUiOptions = Array.isArray(evt.data) ? evt.data : null;
          if (receivedUiOptions?.length) setMessages((prev) => prev.map((m) => (m.id === aiMsgId ? { ...m, quickReplyOptions: receivedUiOptions } : m)));
        } else if (evt.event === 'escalation') {
          receivedEscalation = evt.data?.escalation_id ? evt.data : null;
          if (receivedEscalation) setMessages((prev) => prev.map((m) => (m.id === aiMsgId ? { ...m, escalationTicket: receivedEscalation } : m)));
        } else if (evt.event === 'recommendations') {
          receivedRecommendations = Array.isArray(evt.data) ? evt.data : null;
          if (receivedRecommendations?.length) setMessages((prev) => prev.map((m) => (m.id === aiMsgId ? { ...m, recommendedProducts: receivedRecommendations } : m)));
        } else if (evt.event === 'token') {
          streamedText += evt.data;
          setMessages((prev) => {
            const exists = prev.some((m) => m.id === aiMsgId);
            const extras = {
              ...(receivedProducts ? { productCards: receivedProducts } : {}),
              ...(receivedRecommendations ? { recommendedProducts: receivedRecommendations } : {}),
              ...(receivedCases ? { caseTrackers: receivedCases } : {}),
              ...(receivedLiveUpdates ? { liveUpdates: receivedLiveUpdates } : {}),
              ...(receivedUiOptions ? { quickReplyOptions: receivedUiOptions } : {}),
              ...(receivedEscalation ? { escalationTicket: receivedEscalation } : {}),
            };
            return exists
              ? prev.map((m) => (m.id === aiMsgId ? { ...m, text: streamedText, ...extras } : m))
              : [...prev, { id: aiMsgId, sender: 'ai', text: streamedText, ...extras, timestamp: new Date(), status: 'sent' }];
          });
        } else if (evt.event === 'interrupt') {
          setPendingConfirmation(evt.data);
        } else if (evt.event === 'error') {
          setMessages((prev) => [
            ...prev,
            { id: aiMsgId, sender: 'ai', text: evt.data?.message || 'Unable to resume.', timestamp: new Date(), status: 'sent' },
          ]);
        }
      });
    } catch (error) {
      if (error?.name !== 'AbortError' && lastUserMessage) {
        if (typeof lastUserMessage === 'object') {
          handleSendMessage(lastUserMessage.text, lastUserMessage.image, null, lastUserMessage.labeledImages);
        } else {
          handleSendMessage(lastUserMessage);
        }
      }
    } finally {
      setIsLoading(false);
      setStatusText('');
    }
  };

  const handleSelectSession = async (targetSessionId) => {
    if (!targetSessionId || isLoading) return;
    try {
      const data = await fetchChatSessionMessages(targetSessionId);
      const loadedMessages = (data?.messages || []).map((m) => ({
        id: crypto.randomUUID(),
        sender: m.role === 'user' ? 'user' : 'ai',
        text: m.content,
        ...(Array.isArray(m.products) && m.products.length ? { productCards: m.products } : {}),
        ...(Array.isArray(m.recommendations) && m.recommendations.length ? { recommendedProducts: m.recommendations } : {}),
        ...(Array.isArray(m.cases) && m.cases.length ? { caseTrackers: m.cases } : {}),
        ...(Array.isArray(m.liveUpdates) && m.liveUpdates.length ? { liveUpdates: m.liveUpdates } : {}),
        ...(Array.isArray(m.quickReplyOptions) && m.quickReplyOptions.length ? { quickReplyOptions: m.quickReplyOptions } : {}),
        ...(m.escalation?.escalation_id ? { escalationTicket: m.escalation } : {}),
        timestamp: new Date(),
        status: 'sent',
      }));
      abortControllerRef.current?.abort();
      sessionStorage.setItem('activeChatSessionId', targetSessionId);
      setSessionId(targetSessionId);
      setMessages(loadedMessages);
      setPendingConfirmation(data?.pending || null);
      setStatusText('');
    } catch (err) {
      handleAuthError(err);
    }
  };

  const handleRenameSession = async (targetSessionId, newTitle) => {
    try {
      await renameChatSession(targetSessionId, newTitle);
      setSessions((prev) =>
        prev.map((s) => (s.session_id === targetSessionId ? { ...s, title: newTitle } : s))
      );
    } catch (err) {
      handleAuthError(err);
    }
  };

  const handleDeleteSession = async (targetSessionId) => {
    try {
      await deleteChatSession(targetSessionId);
      setSessions((prev) => prev.filter((s) => s.session_id !== targetSessionId));
      if (targetSessionId === sessionId) {
        handleNewChat();
      }
    } catch (err) {
      handleAuthError(err);
    }
  };

  const handleNewChat = () => {
    abortControllerRef.current?.abort();
    const freshId = crypto.randomUUID();
    sessionStorage.setItem('activeChatSessionId', freshId);
    setSessionId(freshId);
    setMessages([]);
    setPendingConfirmation(null);
    setStatusText('');
    setLastUserMessage('');
    setIsLoading(false);
    setConfirmedProductId(null);
    sessionStorage.removeItem('confirmedProductId');
    sessionStorage.removeItem('confirmedOrderId');
    sessionStorage.removeItem('confirmedProductImage');
  };

  /**
   * Home button handler: resets frontend to Welcome Screen with a fresh LangGraph session.
   */
  const handleHome = () => {
    handleNewChat();
  };

  const handleLogin = async (user) => {
    setIsAuthenticated(true);
    setAgentEmail(user?.name || '');
    const rows = await fetchChatSessions().catch(() => []);
    const list = Array.isArray(rows) ? rows : [];
    setSessions(list);
    if (list[0]?.session_id) {
      await handleSelectSession(list[0].session_id);
    }
  };

  const handleLogout = async () => {
    try { await logoutUser('customer'); } catch {}
    setIsAuthenticated(false);
    setAgentEmail('');
    setSessions([]);
    handleNewChat();
  };

  // ── Operations Portals (/login, /delivery-agent, /warehouse, /qc, /accountants) ──
  if (isPortalPath(currentPath)) {
    return (
      <AuthProvider onNavigate={navigate}>
        <Suspense fallback={<div className="p-6 text-center text-sm text-slate-500">Loading...</div>}>
          {currentPath === '/login' && <Login onNavigate={navigate} />}
          {currentPath === '/delivery-agent' && (
            <ProtectedRoute allowedRole="delivery_agent" onNavigate={navigate}>
              <DeliveryAgent />
            </ProtectedRoute>
          )}
          {currentPath === '/warehouse' && (
            <ProtectedRoute allowedRole="warehouse" onNavigate={navigate}>
              <Warehouse />
            </ProtectedRoute>
          )}
          {currentPath === '/qc' && (
            <ProtectedRoute allowedRole="qc" onNavigate={navigate}>
              <QC />
            </ProtectedRoute>
          )}
          {currentPath === '/accountants' && (
            <ProtectedRoute allowedRole="accountant" onNavigate={navigate}>
              <Accountants />
            </ProtectedRoute>
          )}
          {currentPath === '/seller' && (
            <ProtectedRoute allowedRole="seller" onNavigate={navigate}>
              <Seller />
            </ProtectedRoute>
          )}
        </Suspense>
      </AuthProvider>
    );
  }

  if (authChecking) {
    return (
      <div className="h-screen w-screen bg-sns-mesh flex items-center justify-center">
        <div className="w-8 h-8 rounded-full border-2 border-blue-600 border-t-transparent animate-spin" />
      </div>
    );
  }

  // ── Admin route handling ───────────────────────────────────────────────────
  if (currentPath === '/admin/login' || currentPath === '/admin') {
    // /admin redirects to login if not authenticated, else to dashboard
    if (currentPath === '/admin') {
      if (!isAdminAuthenticated) {
        navigate('/admin/login');
        return null;
      }
      navigate('/admin/dashboard');
      return null;
    }
    return <AdminLoginPage onLogin={handleAdminLogin} />;
  }

  if (currentPath.startsWith('/admin')) {
    if (!isAdminAuthenticated) {
      navigate('/admin/login');
      return null;
    }
    return (
      <Suspense fallback={<div className="p-6 text-center text-sm text-slate-500">Loading...</div>}>
        <AdminDashboard adminUsername={adminUsername} onLogout={handleAdminLogout} />
      </Suspense>
    );
  }

  if (!isAuthenticated) {
    return <LoginPage onLogin={handleLogin} />;
  }

  return (
    <div className="h-screen w-screen bg-sns-mesh flex flex-col overflow-hidden select-none">
      {/* Main Chat Deck Container */}
      <div className="w-full h-full flex flex-col overflow-hidden animate-fade-in-up">
        
        {/* Header Section */}
        <ChatHeader 
          onNewChat={handleHome} 
          hasMessages={messages.length > 0} 
          agentEmail={agentEmail}
          onLogout={handleLogout}
          onOpenAdmin={() => navigate('/admin/login')}
          sessions={sessions}
          currentSessionId={sessionId}
          onSelectSession={handleSelectSession}
          onRenameSession={handleRenameSession}
          onDeleteSession={handleDeleteSession}
          onRefreshSessions={loadSessions}
        />

        {/* Message Feed Area */}
        <div className="flex-1 overflow-y-auto px-4 sm:px-6 py-6 custom-scrollbar flex flex-col">
          {bottleneckAlerts.length > 0 && (
            <div className="w-full max-w-3xl mx-auto mb-4 flex flex-col gap-2">
              {bottleneckAlerts.map((alert) => (
                <div
                  key={`${alert.case_id}-${alert.event_type}`}
                  className="rounded-2xl border border-amber-300 bg-amber-50/90 px-4 py-3 shadow-xs flex flex-col gap-2 animate-fade-in-up"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-start gap-2.5">
                      <AlertTriangle size={16} className="text-amber-600 shrink-0 mt-0.5" />
                      <div>
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-xs font-bold text-amber-900">{alert.title}</span>
                          <span className="text-[10px] font-semibold bg-white border border-amber-200 text-amber-800 px-1.5 py-0.5 rounded">
                            {alert.case_id}
                          </span>
                          <span className="text-[11px] font-medium text-amber-800">
                            Revised ETA: {alert.revised_eta}
                          </span>
                        </div>
                        <p className="text-xs text-amber-900/90 mt-1">{alert.message}</p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        setBottleneckAlerts((prev) =>
                          prev.filter((a) => !(a.case_id === alert.case_id && a.event_type === alert.event_type))
                        )
                      }
                      className="text-amber-600 hover:text-amber-900 text-xs font-semibold cursor-pointer"
                    >
                      Dismiss
                    </button>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 pl-6">
                    {alert.can_reschedule && (
                      <button
                        type="button"
                        onClick={() => handleSendMessage(`Reschedule pickup for case ${alert.case_id}`)}
                        className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-amber-600 hover:bg-amber-700 text-white transition cursor-pointer"
                      >
                        Reschedule Pickup
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleSendMessage(`Track my return case ${alert.case_id}`)}
                      className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-white hover:bg-amber-100 text-amber-900 border border-amber-200 transition cursor-pointer"
                    >
                      View Case Status
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSendMessage(`Escalate delay on case ${alert.case_id} to a human agent`)}
                      className="px-2.5 py-1 rounded-lg text-[11px] font-semibold bg-white hover:bg-amber-100 text-amber-900 border border-amber-200 transition cursor-pointer"
                    >
                      Escalate Delay
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
          {messages.length === 0 ? (
            <WelcomeScreen onSelectPrompt={handleSendMessage} />
          ) : (
            <div className="w-full max-w-3xl mx-auto flex-1 flex flex-col justify-start">
              {(() => {
                const lastUserIdx = messages.findLastIndex((m) => m.sender === 'user');
                return messages.map((message, idx) => (
                  <ChatMessage
                    key={message.id}
                    message={message}
                    onRetry={handleRetry}
                    onQuickReply={handleSendMessage}
                    onResetSession={handleNewChat}
                    onHome={handleHome}
                    onUploadPhotos={(imgs, text, labeled) => handleSendMessage(text, imgs, null, labeled)}
                    canEdit={idx === lastUserIdx && !isLoading && !pendingConfirmation}
                    onEdit={handleEditLastMessage}
                    isLastMessage={idx === messages.length - 1 && !isLoading}
                  />
                ));
              })()}
              
              {/* Human-in-the-loop return confirmation card */}
              {pendingConfirmation && !isLoading && (
                <div className="my-3 bg-white border border-blue-200 rounded-2xl p-4 shadow-sm animate-fade-in-up">
                  <div className="flex items-start gap-3">
                    {pendingConfirmation.image_url && (
                      <img
                        src={pendingConfirmation.image_url}
                        alt={pendingConfirmation.product_name}
                        className="w-16 h-16 rounded-xl object-cover border border-slate-200 shrink-0"
                      />
                    )}
                    <div className="flex-1 min-w-0">
                      <p className="text-xs font-bold uppercase tracking-wider text-blue-600">
                        Confirm Return Request
                      </p>
                      <p className="text-sm font-semibold text-slate-900 mt-0.5">
                        {pendingConfirmation.product_name}
                      </p>
                      <p className="text-xs text-slate-500 mt-0.5">
                        Order: <span className="font-mono text-slate-700">{pendingConfirmation.order_id}</span> · Resolution: <span className="font-semibold text-slate-700">{pendingConfirmation.resolution}</span>
                      </p>
                      <p className="text-xs text-slate-600 mt-1">
                        Reason: {pendingConfirmation.reason}
                      </p>
                      {pendingConfirmation.requires_manual_review && (
                        <div className="mt-2 inline-flex items-center gap-1.5 text-[11px] font-medium text-amber-700 bg-amber-50 border border-amber-200 px-2.5 py-1 rounded-lg">
                          <AlertTriangle size={12} />
                          Requires manual review by support team
                        </div>
                      )}
                      {!pendingConfirmation.requires_manual_review && pendingConfirmation.instant_resolution && (
                        <div className="mt-2 inline-flex items-center gap-1.5 text-[11px] font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-1 rounded-lg">
                          <CheckCircle size={12} />
                          Instant Resolution — No pickup required
                        </div>
                      )}
                      {!pendingConfirmation.requires_manual_review && !pendingConfirmation.instant_resolution && pendingConfirmation.auto_approved && (
                        <div className="mt-2 inline-flex items-center gap-1.5 text-[11px] font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 px-2.5 py-1 rounded-lg">
                          <CheckCircle size={12} />
                          Auto-Approved (Low Risk)
                        </div>
                      )}
                      <div className="flex items-center gap-2 mt-3">
                        <button
                          type="button"
                          onClick={() => handleConfirmReturn(true)}
                          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold transition cursor-pointer shadow-xs"
                        >
                          <CheckCircle size={13} />
                          Confirm Return
                        </button>
                        <button
                          type="button"
                          onClick={() => handleConfirmReturn(false)}
                          className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold transition cursor-pointer"
                        >
                          <XCircle size={13} />
                          Cancel
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* Typing indicator bubble */}
              {isLoading && (
                <div className="flex flex-col gap-1">
                  {statusText && (
                    <p className="text-[11px] text-slate-500 font-medium pl-12 animate-pulse">
                      {statusText}
                    </p>
                  )}
                  <ChatMessage
                    message={{
                      id: 'typing-indicator',
                      sender: 'ai',
                      text: '',
                      timestamp: new Date(),
                      status: 'sent',
                      isTyping: true,
                    }}
                  />
                </div>
              )}
              
              {/* Target anchor to scroll to */}
              <div ref={messagesEndRef} className="h-2" />
            </div>
          )}
        </div>

        {/* User Input Section */}
        <ChatInput 
          onSendMessage={handleSendMessage} 
          isLoading={isLoading} 
          isBlocked={Boolean(pendingConfirmation)}
        />
      </div>
    </div>
  );
}

export default App;
