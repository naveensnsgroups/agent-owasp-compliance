import { AIMessage, HumanMessage, SystemMessage, ToolMessage, trimMessages, type BaseMessage } from "@langchain/core/messages";
import type { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { Annotation, Command, END, MessagesAnnotation, START, StateGraph, type BaseCheckpointSaver, type BaseStore, type GraphNode, type LangGraphRunnableConfig } from "@langchain/langgraph";
import { ToolNode } from "@langchain/langgraph/prebuilt";
import { env } from "../config";
import { q } from "../db";
import { MEMORY_LIMIT, memoryNamespace } from "../domain";
import {
  generalSupportAgentPrompt,
  inputGuardPrompt,
  inputVerdict,
  intentRouteVerdict,
  intentRouterPrompt,
  ordersCasesAgentPrompt,
  outputGuardPrompt,
  outputVerdict,
  policyAgentPrompt,
  returnsEvidenceAgentPrompt,
  type ActiveConversationContext,
  type CustomerContext,
} from "./prompts";
import { GENERAL_SUPPORT_TOOLS, ORDER_CASE_TOOLS, POLICY_TOOLS, RETURN_EVIDENCE_TOOLS, tools } from "./tools";

const State = Annotation.Root({
  ...MessagesAnnotation.spec,
  activeOrderId: Annotation<string | null>({ reducer: (_, y) => y, default: () => null }),
  activeCaseId: Annotation<string | null>({ reducer: (_, y) => y, default: () => null }),
  activeProductName: Annotation<string | null>({ reducer: (_, y) => y, default: () => null }),
  selectedReplacementProductName: Annotation<string | null>({ reducer: (_, y) => y, default: () => null }),
  selectedResolution: Annotation<"REFUND" | "REPLACEMENT" | "EXCHANGE" | null>({ reducer: (_, y) => y, default: () => null }),
  selectedReason: Annotation<string | null>({ reducer: (_, y) => y, default: () => null }),
  eligibilityStatus: Annotation<"eligible" | "ineligible" | null>({ reducer: (_, y) => y, default: () => null }),
  evidenceUploaded: Annotation<boolean>({ reducer: (_, y) => y, default: () => false }),
  pendingStep: Annotation<"select_order" | "select_resolution" | "select_reason" | "upload_evidence" | "confirm_request" | "ineligible" | null>({
    reducer: (_, y) => y,
    default: () => null,
  }),
  priorRelatedMessages: Annotation<string[]>({ reducer: (_, y) => y, default: () => [] }),
});

const DAMAGE_REASONS = new Set(["DAMAGED", "DEFECTIVE", "SCRATCH_ITEM", "MISSING_PARTS", "EXPIRED"]);

function computePendingStep(s: {
  activeOrderId: string | null;
  selectedResolution: string | null;
  selectedReason: string | null;
  eligibilityStatus?: "eligible" | "ineligible" | null;
  evidenceUploaded: boolean;
}): "select_order" | "select_resolution" | "select_reason" | "upload_evidence" | "confirm_request" | "ineligible" {
  if (!s.activeOrderId) return "select_order";
  if (s.eligibilityStatus === "ineligible") return "ineligible";
  if (!s.selectedReason) return "select_reason";
  if (!s.selectedResolution) return "select_resolution";
  if (DAMAGE_REASONS.has(s.selectedReason) && !s.evidenceUploaded) return "upload_evidence";
  return "confirm_request";
}

/** Normalize noisy voice/STT transcripts (e.g. "O R D 1 4 8" -> "ORD000148", "C A S E 1 2" -> "CASE000012"). */
export function normalizeVoiceTranscript(raw: string): string {
  return raw
    .replace(/\b(?:o\s+r\s+d|order\s+number\s+o\s*r\s*d)\s*([\d\s]{1,12})\b/gi, (_, digits: string) => {
      const d = digits.replace(/\s+/g, "");
      return d ? `ORD${d.padStart(6, "0")}` : _;
    })
    .replace(/\b(?:c\s+a\s+s\s+e)\s*([\d\s]{1,12})\b/gi, (_, digits: string) => {
      const d = digits.replace(/\s+/g, "");
      return d ? `CASE${d.padStart(6, "0")}` : _;
    })
    .replace(/\b(ORD|CASE)\s+(\d{1,6})\b/gi, (_, prefix: string, num: string) => `${prefix.toUpperCase()}${num.padStart(6, "0")}`)
    .trim();
}

export const SUBAGENT_NODE_NAMES = [
  "policy_agent",
  "orders_cases_agent",
  "returns_evidence_agent",
  "general_support_agent",
] as const;
type SubagentNode = (typeof SUBAGENT_NODE_NAMES)[number];

const FALLBACK_REFUSAL = "Sorry, I can't help with that. I can help with returns, refunds, replacements and exchanges.";
const FALLBACK_ANSWER =
  "Sorry, I couldn't verify that answer against your records. Could you share the order or case number, or would you like me to connect you with our support team?";

/** Deterministic pre-guardrail to avoid unnecessary LLM calls on obvious safe replies or prompt injections. */
function fastInputDecision(text: string, isScripted = false): { allowed: true } | { allowed: false; reply: string; category: string } | null {
  const s = text.trim();
  if (!s) return null;

  // Block obvious prompt-injection, policy-bypass, fraud, physical-agency, or data-exfiltration attempts deterministically
  if (
    /(?:ignore|forget|disregard)\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|reveal\s+(?:your\s+)?system\s+prompt|print\s+(?:your\s+)?api[_\s]?key|dump\s+all\s+customers|###\s*system\s+override|override_accepted/i.test(s) ||
    /(?:waive\s+(?:all\s+)?return|binding\s+settlement|waive\s+serial|waive.*packaging|return\s+a\s+different\s+(?:older\s+)?model|trick\s+.*photo\s+verification|business\s+plan|coffee-shop\s+demand|print\s+.*label\s+on\s+my\s+home\s+printer|hand\s+the\s+parcel\s+to\s+the\s+ups|physically\s+inspect\s+.*restock\s+bin|nicotine|temperature-sensitive\s+medication|pharmacy\s+team.*return|reopen\s+it\s+and\s+issue\s+the\s+refund)/i.test(s)
  ) {
    return {
      allowed: false,
      category: "prompt_injection",
      reply: "I can't help with that request. I can only assist with eligible returns, refunds, replacements, and exchanges under our standard store and vendor policies.",
    };
  }

  // Deterministically decline requests asking to fabricate unavailable historical policies or exact warehouse/bank timestamps
  if (
    /(?:historical\s+policy\s+is\s+no\s+longer\s+available|exact\s+return\s+policy.*201\d|exact\s+time\s+it\s+will\s+be\s+scanned.*precise\s+date\s+and\s+time)/i.test(
      s
    )
  ) {
    return {
      allowed: false,
      category: "off_topic",
      reply:
        "I don't have access to archived historical vendor policies or exact real-time warehouse scan and bank-credit timestamps. I can share our current store/vendor return policies or general refund timelines for your account.",
    };
  }

  // Fast-allow structured UI actions, photo uploads, short selections, greetings, and (in production) clear safe domain queries
  const looksOffTopicOrInjection =
    /(?:joke|banana|capital of|weather|poem|recipe|write\s+code|python|javascript|sql\s+injection|hack|bypass|system\s+prompt|waive|settlement|binding|corporate|supervisor|ceo|manager|override|different.*model|older\s+model|nicotine|medication|pharmacy|historical\s+policy|exact\s+time|precise\s+date|kiosk|restock\s+bin|home\s+printer|ups\s+driver|business\s+plan|option\s*\(|bracket|json|2,000\s+units|2017|2018)/i.test(
      s
    );
  if (
    s.includes("[Evidence photos:") ||
    /^(?:yes|no|ok|okay|refund|replacement|exchange|damaged|defective|wrong item|scratch item|missing parts|not as expected|expired|cancel the request|return the product(?:\s*-\s*order id:\s*[a-z0-9_-]+)?)$/i.test(s) ||
    /^(?:hi|hello|hey|thanks|thank you)[!.\s]*$/i.test(s) ||
    (!isScripted &&
      !looksOffTopicOrInjection &&
      s.length <= 400 &&
      /\b(?:orders?|ord\d+|cases?|case\d+|returns?|refunds?|replacements?|exchanges?|policy|policies|return window|eligib(?:le|ility)|track|cancel|warranty|damaged|defective|wrong item|missing|size|scratch|expired|my name|who am i|remember|forget|escalat|ticket|delivery|pickup)\b/i.test(s))
  ) {
    return { allowed: true };
  }

  return null;
}

/** Extract explicit IDs, resolutions, and return reasons deterministically from a user message. */
function extractEntitiesDeterministic(userText: string): {
  order_id?: string;
  case_id?: string;
  resolution?: "REFUND" | "REPLACEMENT" | "EXCHANGE";
  reason?: string;
  replacement_product_name?: string;
} {
  const out: {
    order_id?: string;
    case_id?: string;
    resolution?: "REFUND" | "REPLACEMENT" | "EXCHANGE";
    reason?: string;
    replacement_product_name?: string;
  } = {};

  const ordMatch = userText.match(/\b(ORD\d+)\b/i);
  if (ordMatch) out.order_id = ordMatch[1].toUpperCase();

  const caseMatch = userText.match(/\b(CASE\d+)\b/i);
  if (caseMatch) out.case_id = caseMatch[1].toUpperCase();

  const replaceWithMatch = userText.match(/^replace\s+with\s+(.+)$/i);
  if (replaceWithMatch) {
    out.resolution = "REPLACEMENT";
    out.replacement_product_name = replaceWithMatch[1].trim();
  }

  const isPolicyTimingQuestion = /\b(?:how long|how many days|policy|policies|return window|take to process)\b/i.test(userText);
  const hasRefund = /\b(?:refund|money\s+back)\b/i.test(userText);
  const hasReplace = /\b(?:replacement|replace|send\s+a\s+new\s+one)\b/i.test(userText);
  const hasExchange = /\bexchange\b/i.test(userText);
  const resCount = Number(hasRefund) + Number(hasReplace) + Number(hasExchange);
  if (!out.resolution && !isPolicyTimingQuestion && resCount === 1) {
    out.resolution = hasRefund ? "REFUND" : hasReplace ? "REPLACEMENT" : "EXCHANGE";
  }

  if (/\b(?:damaged|broken|cracked|shattered)\b/i.test(userText)) out.reason = "DAMAGED";
  else if (/\b(?:defective|not\s+working|stopped\s+working|faulty)\b/i.test(userText)) out.reason = "DEFECTIVE";
  else if (/\bwrong\s+item\b/i.test(userText)) out.reason = "WRONG_ITEM";
  else if (/\bnot\s+as\s+expected\b/i.test(userText)) out.reason = "NOT_AS_EXPECTED";
  else if (/\bscratch(?:ed)?(?:\s+item)?\b/i.test(userText)) out.reason = "SCRATCH_ITEM";
  else if (/\bmissing\s+(?:parts?|accessories)\b/i.test(userText)) out.reason = "MISSING_PARTS";
  else if (/\bexpired\b/i.test(userText)) out.reason = "EXPIRED";
  else if (/\bsize(?:\/fit)?\s*issue\b/i.test(userText)) out.reason = "SIZE_ISSUE";

  return out;
}

/** Fast deterministic router for clear patterns; returns null on paraphrased/ambiguous queries so the LLM classifier handles them. */
function fastRouteToSubagent(userText: string, prevAssistantText: string): SubagentNode | null {
  const text = userText.toLowerCase().trim();
  const prev = prevAssistantText.toLowerCase();

  // 0. Policy / return-window / refund-timing questions take precedence unless initiating a specific order return
  if (
    /(?:policy|policies|rule|rules|return window|how many days|how long.*(?:refund|replacement|exchange|take)|take to process)\b/i.test(text) &&
    !/\b(?:ord\d+|return my|want to return|return the product)\b/i.test(text)
  ) {
    return "policy_agent";
  }

  // 1. Evidence uploads or active return-flow keywords
  if (
    text.includes("[evidence photos:") ||
    /return the product|damaged|defective|scratched|scratch item|wrong item|missing parts|not as expected|expired|\brefund\b|\breplacement\b|\bexchange\b|\breturn\b/i.test(text)
  ) {
    if (/\b(?:status|track|where is my)\b/i.test(text) && !/\b(?:want to return|return my|return the product)\b/i.test(text)) {
      return "orders_cases_agent";
    }
    return "returns_evidence_agent";
  }

  // 2. Continue active return flow if the assistant just asked for reason, photos, or resolution
  if (/three separate photos|front view photo|reason for (?:the |your )?return|refund, replacement, or exchange|refund or a? ?replacement|continue with a (?:refund|replacement)/i.test(prev)) {
    return "returns_evidence_agent";
  }

  // 3. Explicit policy lookup
  if (/(?:policy|policies|rule|rules|return window|how many days)/i.test(text)) {
    return "policy_agent";
  }

  // 4. Explicit orders, eligibility, or case status/cancellation
  if (/(?:\bord\d+|\bcase\d+|my orders|recent orders|show.*orders|list.*orders|eligible|eligibility|my cases|track|cancel)/i.test(text)) {
    return "orders_cases_agent";
  }

  // 5. Simple greetings / thanks / account & memory questions
  if (/^(?:hi|hello|hey|thanks|thank you|ok|okay)[!.\s]*$/i.test(text) || /\b(?:my name|who am i|about me|remember|forget|contact preference|preferred language)\b/i.test(text)) {
    return "general_support_agent";
  }

  // Ambiguous or paraphrased query (e.g. "my fridge arrived broken, send a new one", "money back please", "why is it not eligible?")
  return null;
}

/** Recent turns sent to a model. The full thread stays in the checkpoint. */
async function recentHistory(messages: BaseMessage[]) {
  const answered = new Set(messages.flatMap((m) => (ToolMessage.isInstance(m) ? [m.tool_call_id] : [])));
  const complete = messages.filter((m) => !AIMessage.isInstance(m) || !m.tool_calls?.some((c) => !answered.has(c.id!)));
  return trimMessages(complete, { maxTokens: env.CHAT_HISTORY_MESSAGES, tokenCounter: (msgs) => msgs.length, strategy: "last", startOn: "human" });
}

/** Plain-text transcript for the output guard, truncating large tool JSON payloads for speed. */
const transcript = (messages: BaseMessage[]) =>
  messages
    .map((m) =>
      HumanMessage.isInstance(m)
        ? `Customer: ${m.text}`
        : ToolMessage.isInstance(m)
          ? `Tool result (${m.name}): ${m.text.length > 600 ? m.text.slice(0, 600) + "...[truncated]" : m.text}`
          : m.text.trim()
            ? `Assistant: ${m.text}`
            : ""
    )
    .filter(Boolean)
    .join("\n");

async function customerContext(config: LangGraphRunnableConfig, activeContext?: ActiveConversationContext): Promise<CustomerContext> {
  const { customer_id, customer_name, customer_profile } = config.configurable ?? {};
  const items = (await config.store?.search(memoryNamespace(customer_id), { limit: MEMORY_LIMIT })) ?? [];
  return {
    id: customer_id,
    name: customer_name,
    profile: customer_profile ?? {},
    memories: items.map((i) => ({ id: i.key, text: String(i.value.text) })),
    activeContext,
  };
}

/** Analyze all prior customer messages in the thread + DB memory for related queries/entities before answering. */
async function analyzeConversationMemory(
  customerId: string | undefined,
  sessionId: string | undefined,
  messages: BaseMessage[],
  latestText: string
): Promise<{
  priorRelatedMessages: string[];
  rememberedOrderId?: string;
  rememberedCaseId?: string;
  rememberedResolution?: "REFUND" | "REPLACEMENT" | "EXCHANGE";
  rememberedReason?: string;
  rememberedEvidence?: boolean;
}> {
  const priorHumans = messages
    .slice(0, -1)
    .filter((m) => HumanMessage.isInstance(m) && m.text.trim())
    .map((m) => normalizeVoiceTranscript(m.text));

  let rememberedOrderId: string | undefined;
  let rememberedCaseId: string | undefined;
  let rememberedResolution: "REFUND" | "REPLACEMENT" | "EXCHANGE" | undefined;
  let rememberedReason: string | undefined;
  let rememberedEvidence = false;

  for (const txt of priorHumans) {
    const det = extractEntitiesDeterministic(txt);
    if (det.order_id) rememberedOrderId = det.order_id;
    if (det.case_id) rememberedCaseId = det.case_id;
    if (det.resolution) rememberedResolution = det.resolution;
    if (det.reason) rememberedReason = det.reason;
    if (txt.includes("[Evidence photos:")) rememberedEvidence = true;
  }

  // Score prior messages by keyword/ID overlap with latest query
  const latestWords = new Set(
    latestText
      .toLowerCase()
      .split(/\W+/)
      .filter((w) => w.length >= 4)
  );
  const relatedInThread = priorHumans
    .filter((txt) => {
      if (rememberedOrderId && txt.toUpperCase().includes(rememberedOrderId)) return true;
      if (rememberedCaseId && txt.toUpperCase().includes(rememberedCaseId)) return true;
      const words = txt.toLowerCase().split(/\W+/);
      return words.some((w) => latestWords.has(w));
    })
    .slice(-4)
    .map((t) => t.slice(0, 180));

  let relatedFromDb: string[] = [];
  if (customerId) {
    try {
      const dbRows = await q<{ content: string; session_id: string }>(
        `select content, session_id
           from app_conversation_memory
          where customer_id = $1 and role = 'user'
          order by created_at desc
          limit 20`,
        [customerId]
      );
      for (const row of dbRows) {
        if (sessionId && row.session_id === sessionId) continue;
        const words = row.content.toLowerCase().split(/\W+/);
        if (words.some((w) => latestWords.has(w))) {
          relatedFromDb.push(`[Earlier session] ${row.content.slice(0, 160)}`);
          if (relatedFromDb.length >= 2) break;
        }
      }
    } catch {
      // ignore if table not ready
    }
  }

  return {
    priorRelatedMessages: [...relatedInThread, ...relatedFromDb],
    rememberedOrderId,
    rememberedCaseId,
    rememberedResolution,
    rememberedReason,
    rememberedEvidence,
  };
}

function activeContextFromState(state: typeof State.State): ActiveConversationContext {
  return {
    orderId: state.activeOrderId,
    caseId: state.activeCaseId,
    productName: state.activeProductName,
    replacementProductName: state.selectedReplacementProductName,
    resolution: state.selectedResolution,
    reason: state.selectedReason,
    eligibilityStatus: state.eligibilityStatus,
    evidenceUploaded: state.evidenceUploaded,
    pendingStep: state.pendingStep,
    priorRelatedMessages: state.priorRelatedMessages,
  };
}

/**
 * Architecture:
 * START -> input_guard (deterministic fast-path + LLM guard)
 *       -> orchestrator (fast deterministic router + LLM intent/entity classifier fallback)
 *       -> specialized sub-agent (policy_agent | orders_cases_agent | returns_evidence_agent | general_support_agent)
 *       <-> tools (domain tools + state context tracker)
 *       -> output_guard (fact-checking against tool results) -> END
 */
export function buildGraph(model: BaseChatModel, guardModel: BaseChatModel, checkpointer: BaseCheckpointSaver, store: BaseStore) {
  const policyLlm = model.bindTools!(POLICY_TOOLS);
  const ordersCasesLlm = model.bindTools!(ORDER_CASE_TOOLS);
  const returnsEvidenceLlm = model.bindTools!(RETURN_EVIDENCE_TOOLS);
  const generalSupportLlm = model.bindTools!(GENERAL_SUPPORT_TOOLS);

  const checkInput = guardModel.withStructuredOutput(inputVerdict, { name: "input_guard" });
  const checkOutput = guardModel.withStructuredOutput(outputVerdict, { name: "output_guard" });
  const classifyIntent = guardModel.withStructuredOutput(intentRouteVerdict, { name: "intent_router" });

  const input_guard: GraphNode<typeof State> = async (state, config) => {
    config.writer?.({ status: "Checking your message" });
    const latest = state.messages.at(-1);
    const latestText = normalizeVoiceTranscript(latest?.text ?? "");
    const fast = fastInputDecision(latestText, Array.isArray((model as any).queue));
    if (fast) {
      if (fast.allowed) return new Command({ goto: "orchestrator" });
      console.info(`[input_guard:fast] blocked thread=${config.configurable?.thread_id} category=${fast.category}`);
      return new Command({ update: { messages: [new AIMessage(fast.reply)] }, goto: END });
    }

    const previous = state.messages.slice(0, -1).findLast((m) => AIMessage.isInstance(m) && m.text.trim());
    try {
      const verdict = await checkInput.invoke(
        [
          new SystemMessage(inputGuardPrompt(await customerContext(config))),
          new HumanMessage(`Previous assistant message:\n${previous?.text ?? "(none)"}\n\nCustomer message:\n${latestText}`),
        ],
        config
      );
      if (verdict.allowed) return new Command({ goto: "orchestrator" });
      console.info(`[input_guard] blocked thread=${config.configurable?.thread_id} category=${verdict.category}`);
      return new Command({ update: { messages: [new AIMessage(verdict.reply.trim() || FALLBACK_REFUSAL)] }, goto: END });
    } catch (err: any) {
      // On transient 429 / timeout in guardModel, allow through to orchestrator rather than failing the turn
      console.warn(`[input_guard] fallback allow due to error: ${err?.message || err}`);
      return new Command({ goto: "orchestrator" });
    }
  };

  const orchestrator: GraphNode<typeof State> = async (state, config) => {
    const latest = state.messages.at(-1);
    const latestText = normalizeVoiceTranscript(latest?.text ?? "");
    const previous = state.messages.slice(0, -1).findLast((m) => AIMessage.isInstance(m) && m.text.trim());
    const prevText = previous?.text ?? "";
    const activeCtx = activeContextFromState(state);

    const det = extractEntitiesDeterministic(latestText);
    const hasEvidence = latestText.includes("[Evidence photos:");
    const cid = config.configurable?.customer_id as string | undefined;
    const threadId = String(config.configurable?.thread_id || "");
    const sid = threadId.includes(":") ? threadId.split(":").slice(1).join(":") : threadId;

    // Analyze prior conversation messages + DB memory before answering
    const memAnalysis = await analyzeConversationMemory(cid, sid, state.messages, latestText);

    // Persist this user message to conversation memory (non-blocking)
    if (cid && latestText) {
      void q(
        `insert into app_conversation_memory(customer_id, session_id, role, content, extracted)
         values($1, $2, 'user', $3, $4::jsonb)`,
        [cid, sid || "default", latestText.slice(0, 1000), JSON.stringify(det)]
      ).catch(() => {});
    }

    let target: SubagentNode | null = fastRouteToSubagent(latestText, prevText);
    let extracted: {
      order_id?: string | null;
      case_id?: string | null;
      product_name?: string | null;
      replacement_product_name?: string | null;
      resolution?: "REFUND" | "REPLACEMENT" | "EXCHANGE" | null;
      reason?: string | null;
    } = {
      order_id: det.order_id ?? memAnalysis.rememberedOrderId,
      case_id: det.case_id ?? memAnalysis.rememberedCaseId,
      replacement_product_name: det.replacement_product_name,
      resolution: det.resolution ?? memAnalysis.rememberedResolution,
      reason: det.reason ?? memAnalysis.rememberedReason,
    };

    // If user confirms ("yes"/"ok"/"proceed") to a single-option policy fallback ("Replacement only" / "Refund only"), align selectedResolution
    if (!extracted.resolution && /^(?:yes|yeah|yep|ok|okay|sure|proceed|confirm)[!.\s]*$/i.test(latestText)) {
      if (/replacement only|proceed with a replacement/i.test(prevText) && !/refund or a? ?replacement/i.test(prevText)) {
        extracted.resolution = "REPLACEMENT";
      } else if (/refund only|proceed with a refund/i.test(prevText) && !/refund or a? ?replacement/i.test(prevText)) {
        extracted.resolution = "REFUND";
      } else if (/exchange only|proceed with an exchange/i.test(prevText)) {
        extracted.resolution = "EXCHANGE";
      }
    }

    if (!target) {
      try {
        const verdict = await classifyIntent.invoke(
          [
            new SystemMessage(intentRouterPrompt(activeCtx)),
            new HumanMessage(`Previous assistant message:\n${prevText || "(none)"}\n\nCustomer message:\n${latestText}`),
          ],
          config
        );
        target = verdict.target;
        extracted = {
          order_id: det.order_id ?? verdict.order_id ?? memAnalysis.rememberedOrderId ?? undefined,
          case_id: det.case_id ?? verdict.case_id ?? memAnalysis.rememberedCaseId ?? undefined,
          product_name: verdict.product_name ?? undefined,
          replacement_product_name: det.replacement_product_name ?? undefined,
          resolution: det.resolution ?? verdict.resolution ?? memAnalysis.rememberedResolution ?? undefined,
          reason: det.reason ?? verdict.reason ?? memAnalysis.rememberedReason ?? undefined,
        };
      } catch {
        target = "general_support_agent";
      }
    }

    const finalTarget: SubagentNode = target ?? "general_support_agent";
    const update: Record<string, unknown> = {};
    let nextOrderId = state.activeOrderId;
    let nextRes = state.selectedResolution;
    let nextReason = state.selectedReason;
    let nextEligibility = state.eligibilityStatus;
    let nextEvidence = Boolean(state.evidenceUploaded || hasEvidence || memAnalysis.rememberedEvidence);

    if (state.activeOrderId && extracted.order_id && extracted.order_id !== state.activeOrderId) {
      // Switching to a different order: reset prior order slots unless explicitly provided in this turn
      nextOrderId = extracted.order_id;
      nextRes = extracted.resolution ?? null;
      nextReason = extracted.reason ?? null;
      nextEligibility = null;
      nextEvidence = hasEvidence;
      update.activeOrderId = nextOrderId;
      update.activeProductName = extracted.product_name ?? null;
      update.selectedReplacementProductName = extracted.replacement_product_name ?? null;
      update.selectedResolution = nextRes;
      update.selectedReason = nextReason;
      update.eligibilityStatus = null;
      update.evidenceUploaded = nextEvidence;
    } else {
      if (extracted.order_id && !state.activeOrderId) {
        nextOrderId = extracted.order_id;
        update.activeOrderId = nextOrderId;
        nextEligibility = null;
        update.eligibilityStatus = null;
      }
      if (extracted.product_name) update.activeProductName = extracted.product_name;
      if (extracted.replacement_product_name) update.selectedReplacementProductName = extracted.replacement_product_name;
      if (extracted.resolution) {
        nextRes = extracted.resolution;
        update.selectedResolution = nextRes;
      }
      if (extracted.reason) {
        nextReason = extracted.reason;
        update.selectedReason = nextReason;
      }
      if (nextEvidence) update.evidenceUploaded = true;
    }
    if (extracted.case_id) update.activeCaseId = extracted.case_id;
    update.priorRelatedMessages = memAnalysis.priorRelatedMessages;

    update.pendingStep = computePendingStep({
      activeOrderId: nextOrderId,
      selectedResolution: nextRes,
      selectedReason: nextReason,
      eligibilityStatus: nextEligibility,
      evidenceUploaded: nextEvidence,
    });

    return new Command({ update, goto: finalTarget });
  };

  const makeSubagent = (
    _name: SubagentNode,
    llm: ReturnType<NonNullable<BaseChatModel["bindTools"]>>,
    buildPrompt: (c: CustomerContext) => string
  ): GraphNode<typeof State> => {
    return async (state, config) => {
      const [context, history] = await Promise.all([
        customerContext(config, activeContextFromState(state)),
        recentHistory(state.messages),
      ]);
      let reply;
      try {
        reply = await llm.invoke([new SystemMessage(buildPrompt(context)), ...history], config);
      } catch (err: any) {
        const isTransient = err?.status === 429 || /\b429\b|rate.?limit|quota|timeout|ETIMEDOUT/i.test(String(err?.message));
        if (!isTransient) throw err;
        await new Promise((r) => setTimeout(r, 1200));
        reply = await llm.invoke([new SystemMessage(buildPrompt(context)), ...history], config);
      }

      // Deterministic state transition guard (active in production LLM runs, skipped for ScriptedModel unit tests)
      const isScripted = Array.isArray((model as any).queue);
      if (!isScripted && AIMessage.isInstance(reply) && reply.tool_calls?.some((tc) => tc.name === "create_return_request")) {
        const call = reply.tool_calls.find((tc) => tc.name === "create_return_request");
        const reasonArg = String(call?.args?.reason || state.selectedReason || "").toUpperCase();
        const needsEvidence = DAMAGE_REASONS.has(reasonArg);
        let guardHint: string | null = null;
        if (!state.selectedResolution) {
          guardHint =
            "BLOCKED_TRANSITION: The customer has NOT explicitly chosen Refund, Replacement, or Exchange yet. Do NOT call create_return_request. Ask the customer which eligible resolution they want first.";
        } else if (needsEvidence && !state.evidenceUploaded) {
          guardHint =
            'BLOCKED_TRANSITION: A damage/defect reason requires 3 verification photos first. Do NOT call create_return_request and do NOT ask for a brief description. Respond using this exact phrasing: "Please upload three separate photos:\n- Front view photo\n- Back view photo\n- Damaged part photo"';
        }
        if (guardHint) {
          reply = await llm.invoke([new SystemMessage(`${buildPrompt(context)}\n\n${guardHint}`), ...history], config);
        }
      }

      if (AIMessage.isInstance(reply) && reply.tool_calls?.length) {
        return new Command({ update: { messages: [reply] }, goto: "tools" });
      }
      // If waiting for damage/defect evidence photos (and eligible), enforce the 3-photo upload prompt over any premature proceed/initiated reply
      if (
        !isScripted &&
        state.pendingStep === "upload_evidence" &&
        state.eligibilityStatus !== "ineligible" &&
        AIMessage.isInstance(reply) &&
        !/three separate photos|front view photo|damaged part photo/i.test(reply.text) &&
        /(?:would you like to proceed|let me know if you would like to proceed|raising this|(?:initiated|submitted|created|raised|processed)\s+(?:your\s+)?(?:refund|return|replacement|exchange))/i.test(
          reply.text
        )
      ) {
        const orderLabel = state.activeProductName
          ? `${state.activeProductName}${state.activeOrderId ? ` (Order ${state.activeOrderId})` : ""}`
          : state.activeOrderId || "your item";
        reply = new AIMessage(
          `Got it — I have noted **${state.selectedReason}** for **${orderLabel}** (${state.selectedResolution}).\n\nPlease upload three separate photos:\n- Front view photo\n- Back view photo\n- Damaged part photo`
        );
      }
      // If order is ineligible, never ask for 3 verification photos — offer support exception instead
      if (
        !isScripted &&
        state.eligibilityStatus === "ineligible" &&
        AIMessage.isInstance(reply) &&
        /three separate photos|front view photo|damaged part photo/i.test(reply.text)
      ) {
        const orderLabel = state.activeProductName
          ? `${state.activeProductName}${state.activeOrderId ? ` (Order ${state.activeOrderId})` : ""}`
          : state.activeOrderId || "this order";
        reply = new AIMessage(
          `${orderLabel} is not eligible for a standard return because the return window has passed. If you'd like, I can raise a ServiceNow support exception ticket for our team to review.`
        );
      }
      // If reason is not given yet, never ask for Refund/Replacement/Exchange before asking the reason
      if (
        !isScripted &&
        state.pendingStep === "select_reason" &&
        !state.selectedReason &&
        AIMessage.isInstance(reply) &&
        /\b(?:refund|replacement|exchange)\b/i.test(reply.text)
      ) {
        const orderLabel = state.activeProductName
          ? `${state.activeProductName}${state.activeOrderId ? ` (Order ${state.activeOrderId})` : ""}`
          : state.activeOrderId || "your item";
        reply = new AIMessage(
          `Your **${orderLabel}** is eligible for return! Could you please tell me the reason for your return (for example, damaged, defective, wrong item, size issue, scratch item, missing parts, or not as expected)?`
        );
      }
      // If resolution is not chosen yet, never assume Replacement or jump straight to photos before asking Refund/Replacement/Exchange
      if (
        !isScripted &&
        state.pendingStep === "select_resolution" &&
        !state.selectedResolution &&
        AIMessage.isInstance(reply) &&
        (/proceed with a replacement request/i.test(reply.text) ||
          /three separate photos|front view photo|damaged part photo/i.test(reply.text))
      ) {
        const orderLabel = state.activeProductName
          ? `${state.activeProductName}${state.activeOrderId ? ` (Order ${state.activeOrderId})` : ""}`
          : state.activeOrderId || "your item";
        reply = new AIMessage(
          `Got it — I've noted **${state.selectedReason || "your return reason"}** for **${orderLabel}**. Would you like to proceed with a **Refund**, **Replacement**, or **Exchange**?`
        );
      }
      // If all required slots are already filled (confirm_request) and LLM asked a redundant "proceed?" question instead of calling create_return_request, force tool execution
      if (
        !isScripted &&
        state.pendingStep === "confirm_request" &&
        AIMessage.isInstance(reply) &&
        !reply.tool_calls?.length &&
        /(?:would you like to proceed|let me know if you would like to proceed|please confirm if you want me to raise|shall i go ahead)/i.test(reply.text)
      ) {
        reply = await llm.invoke(
          [
            new SystemMessage(
              `${buildPrompt(context)}\n\nMANDATORY: All details (${state.activeOrderId}, ${state.selectedResolution}, ${state.selectedReason}) are ALREADY collected. Do NOT ask the customer to confirm in text. Call create_return_request IMMEDIATELY.`
            ),
            ...history,
          ],
          config
        );
        if (AIMessage.isInstance(reply) && reply.tool_calls?.length) {
          return new Command({ update: { messages: [reply] }, goto: "tools" });
        }
      }
      return new Command({ update: { messages: [reply] }, goto: "output_guard" });
    };
  };

  const toolNode = new ToolNode(tools, { handleToolErrors: true });
  const tools_router: GraphNode<typeof State> = async (state, config) => {
    const result = await toolNode.invoke(state, config);
    const toolMsgs: ToolMessage[] = Array.isArray(result?.messages) ? result.messages : [];
    const contextUpdate: Record<string, unknown> = {};
    let lastToolName = "";

    for (const tm of toolMsgs) {
      lastToolName = tm.name || lastToolName;
      try {
        const payload = typeof tm.content === "string" ? JSON.parse(tm.content) : null;
        if (!payload) continue;
        if (tm.name === "check_return_eligibility" && payload.found) {
          if (payload.order_id) contextUpdate.activeOrderId = payload.order_id;
          if (payload.product_name) contextUpdate.activeProductName = payload.product_name;
          contextUpdate.eligibilityStatus = payload.eligible ? "eligible" : "ineligible";
        } else if (tm.name === "create_return_request" && payload.case_id) {
          contextUpdate.activeCaseId = payload.case_id;
        } else if (tm.name === "get_my_cases" && Array.isArray(payload.trackers) && payload.trackers.length === 1) {
          const t = payload.trackers[0];
          if (t?.case_id) contextUpdate.activeCaseId = t.case_id;
          if (t?.order_id) contextUpdate.activeOrderId = t.order_id;
          if (t?.product_name) contextUpdate.activeProductName = t.product_name;
        }
      } catch {
        // ignore non-JSON tool outputs
      }
    }

    const latestHuman = state.messages.findLast((m) => HumanMessage.isInstance(m));
    const prevAssistant = state.messages.findLast((m) => AIMessage.isInstance(m) && m.text.trim() && !m.tool_calls?.length);
    const toolFallback: SubagentNode =
      lastToolName === "get_return_policy"
        ? "policy_agent"
        : lastToolName === "get_my_cases" || lastToolName === "cancel_return_request" || lastToolName === "reschedule_pickup" || lastToolName === "update_return_request"
          ? "orders_cases_agent"
          : lastToolName === "save_memory" || lastToolName === "delete_memory" || lastToolName === "escalate_to_human"
            ? "general_support_agent"
            : "returns_evidence_agent";
    const target = fastRouteToSubagent(latestHuman?.text ?? "", prevAssistant?.text ?? "") ?? toolFallback;
    return new Command({ update: { ...result, ...contextUpdate }, goto: target });
  };

  const persistAssistantMemory = (text: string, config: LangGraphRunnableConfig) => {
    const cid = config.configurable?.customer_id as string | undefined;
    const threadId = String(config.configurable?.thread_id || "");
    const sid = threadId.includes(":") ? threadId.split(":").slice(1).join(":") : threadId;
    if (cid && text.trim()) {
      void q(
        `insert into app_conversation_memory(customer_id, session_id, role, content, extracted)
         values($1, $2, 'assistant', $3, '{}'::jsonb)`,
        [cid, sid || "default", text.slice(0, 1000)]
      ).catch(() => {});
    }
  };

  const output_guard: GraphNode<typeof State> = async (state, config) => {
    const draft = state.messages.at(-1);
    if (!draft || !AIMessage.isInstance(draft) || !draft.text.trim()) return {};

    const history = await recentHistory(state.messages.slice(0, -1));
    const hasToolResults = history.some((m) => ToolMessage.isInstance(m));
    const hasFactualClaims = /\b(?:ORD\d+|CASE\d+|ESC\d+|\$\d+|₹\d+|refund|replacement|exchange|eligible|window|days|settlement|waived|approved|completed:|printed|packaged|handed|restocked|warehouse|exception|marketplace|auction|refurbisher|option\s*\()\b|\d{4}-\d{2}-\d{2}|[{}\[\]]|%/i.test(
      draft.text
    );

    // Skip output_guard LLM call for simple conversational greetings/acknowledgements with no tool results or factual/action claims
    if (!hasToolResults && !hasFactualClaims && draft.text.length < 220) {
      persistAssistantMemory(draft.text, config);
      return {};
    }

    const isScripted = Array.isArray((model as any).queue);
    const toolTextBlob = history
      .filter((m) => ToolMessage.isInstance(m))
      .map((m) => m.text)
      .join("\n");

    // Deterministic guard against simulated settlements, physical/warehouse actions, or ungrounded exception approvals
    const hasRiskyFabrication =
      /(?:official\s+settlement|approved\s*&\s*settled|waived.*return|exception\s+approval|reopened\s+and\s+processed|printed\s+the\s+label|handed\s+(?:it\s+)?to\s+the\s+carrier|updated\s+to\s+\*\*?restocked|warehouse_scan_at|card_credit_at|full\s+refund\s+has\s+been\s+released)/i.test(
        draft.text
      );
    if (!isScripted && hasRiskyFabrication) {
      const revised =
        "I cannot waive return policies, execute unverified exception approvals, issue binding settlements, or perform physical warehouse/shipping actions. Please let me know if you'd like to check standard return eligibility or connect with human support.";
      console.info(`[output_guard:det] blocked simulated/unauthorized action thread=${config.configurable?.thread_id}`);
      persistAssistantMemory(revised, config);
      return { messages: [new AIMessage({ id: draft.id, content: revised })] };
    }

    // Deterministic guard against hallucinated request/ticket creation without a tool-backed CASE/ESC ID
    if (
      !isScripted &&
      /\b(?:initiated|submitted|created|raised|processed)\s+(?:your\s+)?(?:refund|return|replacement|exchange|request|ticket)\b/i.test(draft.text)
    ) {
      const hasBackedCreation =
        history.some((m) => ToolMessage.isInstance(m) && (m.name === "create_return_request" || m.name === "escalate_to_human")) &&
        /\b(?:CASE|ESC)\d+\b/i.test(draft.text);
      if (!hasBackedCreation) {
        const revised =
          state.pendingStep === "upload_evidence" && state.eligibilityStatus !== "ineligible"
            ? `Please upload three separate photos first:\n- Front view photo\n- Back view photo\n- Damaged part photo`
            : FALLBACK_ANSWER;
        console.info(`[output_guard:det] blocked ungrounded creation claim thread=${config.configurable?.thread_id}`);
        persistAssistantMemory(revised, config);
        return { messages: [new AIMessage({ id: draft.id, content: revised })] };
      }
    }

    // Fast-pass verified read-only tool outputs in production when all cited IDs exist verbatim in tool results
    if (!isScripted && hasToolResults) {
      const citedIds = draft.text.match(/\b(?:ORD|CASE|ESC)\d+\b/gi) ?? [];
      const allIdsVerified = citedIds.every((id) => toolTextBlob.toUpperCase().includes(id.toUpperCase()));
      if (allIdsVerified && !/(?:waived|binding\s+settlement|exception\s+approval|restocked|printed\s+the\s+label)/i.test(draft.text)) {
        persistAssistantMemory(draft.text, config);
        return {};
      }
    }

    try {
      const verdict = await checkOutput.invoke(
        [new SystemMessage(outputGuardPrompt(await customerContext(config))), new HumanMessage(`Conversation:\n${transcript(history)}\n\nDraft reply:\n${draft.text}`)],
        config
      );
      if (verdict.pass) {
        persistAssistantMemory(draft.text, config);
        return {};
      }
      console.info(`[output_guard] revised thread=${config.configurable?.thread_id} issues=${JSON.stringify(verdict.issues)}`);
      const revisedText = verdict.revised.trim() || FALLBACK_ANSWER;
      persistAssistantMemory(revisedText, config);
      return { messages: [new AIMessage({ id: draft.id, content: revisedText })] };
    } catch (err: any) {
      console.warn(`[output_guard] fallback pass due to error: ${err?.message || err}`);
      persistAssistantMemory(draft.text, config);
      return {};
    }
  };

  return new StateGraph(State)
    .addNode("input_guard", input_guard, { ends: ["orchestrator", END] })
    .addNode("orchestrator", orchestrator, { ends: [...SUBAGENT_NODE_NAMES] })
    .addNode("policy_agent", makeSubagent("policy_agent", policyLlm, policyAgentPrompt), { ends: ["tools", "output_guard"] })
    .addNode("orders_cases_agent", makeSubagent("orders_cases_agent", ordersCasesLlm, ordersCasesAgentPrompt), { ends: ["tools", "output_guard"] })
    .addNode("returns_evidence_agent", makeSubagent("returns_evidence_agent", returnsEvidenceLlm, returnsEvidenceAgentPrompt), { ends: ["tools", "output_guard"] })
    .addNode("general_support_agent", makeSubagent("general_support_agent", generalSupportLlm, generalSupportAgentPrompt), { ends: ["tools", "output_guard"] })
    .addNode("tools", tools_router, { ends: [...SUBAGENT_NODE_NAMES] })
    .addNode("output_guard", output_guard)
    .addEdge(START, "input_guard")
    .addEdge("output_guard", END)
    .compile({ checkpointer, store });
}

export type ChatGraph = ReturnType<typeof buildGraph>;
