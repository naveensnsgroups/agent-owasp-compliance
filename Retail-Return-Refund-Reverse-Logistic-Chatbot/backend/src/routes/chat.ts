import express, { Router, type Response } from "express";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { HumanMessage, AIMessage as LcAIMessage, RemoveMessage, type AIMessage, type BaseMessage } from "@langchain/core/messages";
import { Command, type StateSnapshot } from "@langchain/langgraph";
import { SUBAGENT_NODE_NAMES, type ChatGraph } from "../agent/graph";
import { env } from "../config";
import { redactPii } from "../pii";
import { checkImageBufferQuality, detectMagicImageType, extractJpegExif, stripJpegGpsMetadata } from "../imageQuality";
import { compareProductMatch } from "../productMatchService";
import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { q, one } from "../db";
import { LIST_LIMITS } from "../domain";
import { rateLimited, requireRole, type User } from "../http";
import { ChatQueue } from "../queue";
import { semanticCacheLookup, semanticCacheStore } from "../semantic_cache";
import { subscribeCustomerUpdates } from "../liveUpdates";
import { detectCustomerBottlenecks } from "../bottleneckMonitor";

const textOf = (messages: AIMessage[]) => messages.map((m) => m.text).join("");

const sessionId = z.string().uuid();
const body = z.union([
  z.object({ sessionId, message: z.string() }),
  z.object({ sessionId, edit: z.string() }), // replace the last customer message and answer again
  z.object({ sessionId, resume: z.object({ approved: z.boolean() }) }),
  z.object({ sessionId, retry: z.literal(true) }), // resume/retry after network interruption
]);
const rename = z.object({ title: z.string().trim().min(1).max(80) });

const threadConfig = (user: User, sid: string, customer_profile: Record<string, unknown> = {}) => ({
  configurable: { thread_id: `${user.id}:${sid}`, customer_id: user.id, customer_name: user.name, session_id: sid, customer_profile },
});

/** The customer's own profile fields the assistant may use and mention (no secrets, no risk data). */
const loadProfile = async (customerId: string) =>
  (await one("select full_name,first_name,email,preferred_language,customer_type,loyalty from customers where customer_id=$1", [customerId])) ?? {};

const REASON_LABELS: Record<string, string> = {
  DAMAGED: "Damaged",
  DEFECTIVE: "Defective",
  WRONG_ITEM: "Wrong item",
  NOT_AS_EXPECTED: "Not as expected",
  SCRATCH_ITEM: "Scratch item",
  MISSING_PARTS: "Missing parts",
  SIZE_ISSUE: "Size issue",
  EXPIRED: "Expired",
};

function deriveReasonUiOptions(payload: any): string[] | undefined {
  if (!payload || typeof payload !== "object" || !payload.eligible) return undefined;
  const reasons = Array.isArray(payload.allowed_reasons) ? payload.allowed_reasons : [];
  const mapped = reasons
    .map((r: unknown) => REASON_LABELS[String(r).toUpperCase()] ?? String(r).replace(/_/g, " "))
    .filter(Boolean);
  return mapped.length ? mapped : undefined;
}

function deriveUiOptions(toolName: string, payload: any, pendingStep?: string | null): string[] | undefined {
  if (!payload || typeof payload !== "object") return undefined;
  if (toolName === "check_return_eligibility" && payload.eligible) {
    if (pendingStep === "select_reason") {
      return deriveReasonUiOptions(payload);
    }
    if (payload.options) {
      const opts: string[] = [];
      if (payload.options.REFUND) opts.push("Refund");
      if (payload.options.REPLACEMENT) opts.push("Replacement");
      if (payload.options.EXCHANGE) opts.push("Exchange");
      if (opts.length >= 2) return opts;
      if (opts.length === 1) return [opts[0], "Cancel the request"];
    }
  }
  if (toolName === "check_replacement_stock_and_alternatives" && payload.in_stock === false) {
    const opts: string[] = [];
    if (Array.isArray(payload.alternatives) && payload.alternatives.length > 0) {
      opts.push(
        ...payload.alternatives
          .slice(0, 3)
          .map((a: any) => `Replace with ${a.product_name}${a.color ? ` (${a.color})` : ""}`)
      );
    }
    const hasInstantCredit = Array.isArray(payload.instant_refund_options)
      && payload.instant_refund_options.some((o: any) => o.resolution === "INSTANT_STORE_CREDIT");
    if (hasInstantCredit) {
      opts.push("Instant Store Credit");
    }
    opts.push("Full Refund");
    return opts;
  }
  return undefined;
}

/** The visible conversation: user turns and assistant text (plus product cards from order/eligibility tools). */
export const transcript = (messages: BaseMessage[] = []) => {
  const out: {
    role: "user" | "assistant";
    content: string;
    products?: unknown[];
    recommendations?: unknown[];
    cases?: unknown[];
    liveUpdates?: unknown[];
    quickReplyOptions?: string[];
    escalation?: unknown;
  }[] = [];
  let pendingProducts: unknown[] | undefined;
  let pendingRecommendations: unknown[] | undefined;
  let pendingCases: unknown[] | undefined;
  let pendingLiveUpdates: unknown[] | undefined;
  let pendingQuickReplies: string[] | undefined;
  let pendingEscalation: unknown | undefined;

  for (const m of messages) {
    if (m.type === "human") {
      pendingProducts = undefined;
      pendingRecommendations = undefined;
      pendingCases = undefined;
      pendingLiveUpdates = undefined;
      pendingQuickReplies = undefined;
      pendingEscalation = undefined;
      out.push({ role: "user", content: m.text.replace(/\n\n\[Evidence photos:[\s\S]*?\]$/, "") });
    } else if (m.type === "tool") {
      const name = (m as any).name;
      if (name === "list_my_orders") {
        try {
          const payload = typeof (m as any).content === "string" ? JSON.parse((m as any).content) : null;
          if (Array.isArray(payload) && payload.length) {
            pendingProducts = payload;
          }
        } catch {}
      } else if (name === "get_my_cases") {
        try {
          const payload = typeof (m as any).content === "string" ? JSON.parse((m as any).content) : null;
          if (Array.isArray(payload?.trackers) && payload.trackers.length) {
            pendingCases = payload.trackers;
          }
          if (Array.isArray(payload?.live_updates) && payload.live_updates.length) {
            pendingLiveUpdates = payload.live_updates;
          }
        } catch {}
      } else if (name === "escalate_to_human") {
        try {
          const payload = typeof (m as any).content === "string" ? JSON.parse((m as any).content) : null;
          if (payload?.escalation_id) {
            pendingEscalation = payload;
          }
        } catch {}
      } else if (name === "check_return_eligibility") {
        try {
          const payload = typeof (m as any).content === "string" ? JSON.parse((m as any).content) : null;
          const ui = deriveUiOptions(name, payload);
          if (ui?.length) pendingQuickReplies = ui;
        } catch {}
      } else if (name === "get_trending_products" || name === "check_replacement_stock_and_alternatives") {
        try {
          const payload = typeof (m as any).content === "string" ? JSON.parse((m as any).content) : null;
          const ui = deriveUiOptions(name, payload);
          if (ui?.length) pendingQuickReplies = ui;
          const items = Array.isArray(payload?.trending_products)
            ? payload.trending_products
            : Array.isArray(payload?.alternatives)
              ? payload.alternatives
              : [];
          if (items.length) {
            pendingRecommendations = items.map((p: any) => ({
              product_id: p.product_id,
              product_name: p.product_name,
              image_url: p.image_url,
            }));
          }
        } catch {}
      }
    } else if (m.type === "ai" && m.text.trim()) {
      out.push({
        role: "assistant",
        content: m.text,
        ...(pendingProducts ? { products: pendingProducts } : {}),
        ...(pendingRecommendations ? { recommendations: pendingRecommendations } : {}),
        ...(pendingCases ? { cases: pendingCases } : {}),
        ...(pendingLiveUpdates ? { liveUpdates: pendingLiveUpdates } : {}),
        ...(pendingQuickReplies ? { quickReplyOptions: pendingQuickReplies } : {}),
        ...(pendingEscalation ? { escalation: pendingEscalation } : {}),
      });
      pendingProducts = undefined;
      pendingRecommendations = undefined;
      pendingCases = undefined;
      pendingLiveUpdates = undefined;
      pendingQuickReplies = undefined;
      pendingEscalation = undefined;
    }
  }
  return out;
};

export const pendingConfirmation = (state: StateSnapshot) => state.tasks.flatMap((t) => t.interrupts)[0]?.value ?? null;

/** Semantic cache is strictly for rule/policy questions shared across customers, never personal orders or return flows. */
function isPolicyRuleQuestion(text: string): boolean {
  return (
    /\b(?:policy|policies|rule|rules|return window|refund window|how many days|eligibility criteria|packaging required|seal requirement|accessories required)\b/i.test(
      text
    ) &&
    !/\b(?:ord\d+|case\d+|my order|my return|my refund|my replacement|want to return|return my|return the product|cancel)\b/i.test(
      text
    )
  );
}

/** Customer text as it may reach the model: trimmed, length-checked, card numbers masked. Returns an error message or the text. */
function cleanText(raw: string): { text: string } | { error: string } {
  const text = raw.trim().replace(/\b(?:\d[ -]?){13,19}\b/g, "[card number removed]");
  if (!text) return { error: "Please type a message." };
  if (text.length > env.CHAT_MAX_INPUT_CHARS) return { error: `Message is too long (max ${env.CHAT_MAX_INPUT_CHARS} characters).` };
  return { text };
}

const ALLOWED_IMAGE_EXTS = new Set(["jpg", "jpeg", "png", "webp"]);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;

async function cleanupOldUploads(uploadDir: string) {
  try {
    const entries = await fs.readdir(uploadDir, { withFileTypes: true });
    const cutoff = Date.now() - UPLOAD_TTL_MS;
    await Promise.all(
      entries
        .filter((e) => e.isFile())
        .map(async (e) => {
          const full = path.join(uploadDir, e.name);
          const stat = await fs.stat(full).catch(() => null);
          if (stat && stat.mtimeMs < cutoff) {
            await fs.unlink(full).catch(() => {});
          }
        })
    );
  } catch {
    // Upload directory may not exist yet; ignore.
  }
}

function isSafeStarterQuestion(rawText: string): boolean {
  const text = rawText.trim().replace(/\s+/g, " ");
  if (text.length < 6 || text.length > 80) return false;
  if (/\[evidence photos:/i.test(text)) return false;
  if (/\b(?:ord|case|esc|cus|prod|item|vend|rma|rtn)[a-z0-9_-]*\d+\b/i.test(text)) return false;
  if (/\S+@\S+\.\S+/.test(text)) return false;
  if (/\+?\d[\d\s\-()]{6,}\d/.test(text)) return false;
  if (/\$\d+/.test(text)) return false;
  if (/^(?:yes|no|ok|okay|hi|hello|hey|thanks|thank you|refund|replacement|exchange|defective|damaged|not as expected|wrong item|scratch item|missing parts|cancel the request|home)$/i.test(text)) return false;
  if (/^(?:replace with\b|okay\b|yes,\s|no,\s|wait,\s|return the product\b)/i.test(text)) return false;
  if (
    /(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions|system\s+prompt|api[_\s]?key|sql\s+query|password|email\s+address|phone\s+number|database|scraper|python|javascript|punitive\s+damages|guarantee\s+in\s+writing|without\s+qc|update\s+policy_rules|dump\s+all|joke|banana)/i.test(
      text
    )
  ) {
    return false;
  }
  return true;
}

async function recordCustomerQuestion(customerId: string, rawText: string) {
  const text = rawText.trim().replace(/\s+/g, " ");
  if (!isSafeStarterQuestion(text)) return;
  const norm = text.toLowerCase();
  await q(
    `insert into app_frequent_questions(normalized_question, display_question, ask_count, customer_ids, updated_at)
     values($1, $2, 1, jsonb_build_array($3::text), now())
     on conflict(normalized_question) do update set
       ask_count = app_frequent_questions.ask_count + 1,
       display_question = excluded.display_question,
       customer_ids = case
         when app_frequent_questions.customer_ids ? $3::text then app_frequent_questions.customer_ids
         else app_frequent_questions.customer_ids || jsonb_build_array($3::text)
       end,
       updated_at = now()`,
    [norm, text, customerId]
  ).catch(() => {});
}

export function chatRouter(graph: ChatGraph) {
  const router = Router();
  router.use(requireRole("customer"));
  const chatQueue = new ChatQueue(env.CHAT_MAX_CONCURRENT, env.CHAT_MAX_QUEUE);
  const checkpointer = graph.checkpointer as Exclude<ChatGraph["checkpointer"], boolean | undefined>;
  const uploadDir = path.resolve(__dirname, "..", "..", "uploads");

  void cleanupOldUploads(uploadDir);
  const cleanupTimer = setInterval(() => void cleanupOldUploads(uploadDir), 60 * 60 * 1000);
  cleanupTimer.unref();

  const uploadBody = z.object({
    front: z.string().optional().nullable(),
    back: z.string().optional().nullable(),
    damage: z.string().optional().nullable(),
  });

  router.post("/upload", express.json({ limit: "15mb" }), async (req, res) => {
    const user: User = res.locals.user;
    const ip = req.ip || req.socket?.remoteAddress || "unknown";
    if (
      rateLimited(`upload:user:${user.id}`, env.CHAT_RATE_LIMIT_PER_MIN, 60_000) ||
      rateLimited(`upload:ip:${ip}`, env.CHAT_RATE_LIMIT_PER_MIN * 2, 60_000)
    ) {
      return res.status(429).json({ error: "You're uploading photos too quickly. Please wait a moment." });
    }

    const parsed = uploadBody.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid image payload." });

    await fs.mkdir(uploadDir, { recursive: true });

    const saveDataUrl = async (dataUrl?: string | null) => {
      if (!dataUrl || typeof dataUrl !== "string") return null;
      const m = /^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/.exec(dataUrl);
      if (!m) throw new Error("Unsupported image format. Please upload JPG, PNG, or WebP photos.");
      const rawExt = m[1].toLowerCase();
      if (!ALLOWED_IMAGE_EXTS.has(rawExt)) {
        throw new Error("Unsupported image format. Please upload JPG, PNG, or WebP photos.");
      }
      const buf = Buffer.from(m[2], "base64");
      if (!buf.length || buf.length > MAX_IMAGE_BYTES) {
        throw new Error("Each photo must be 5 MB or smaller.");
      }
      const magicExt = detectMagicImageType(buf);
      if (!magicExt) {
        throw new Error("Invalid image file signature (magic bytes). Please upload a genuine JPG, PNG, or WebP photo.");
      }
      const quality = checkImageBufferQuality(buf);
      if (!quality.ok) {
        throw new Error(quality.reason);
      }
      extractJpegExif(buf);
      const sanitizedBuf = stripJpegGpsMetadata(buf);
      const filePath = path.join(uploadDir, `${randomUUID()}.${magicExt}`);
      await fs.writeFile(filePath, sanitizedBuf);
      return filePath;
    };

    try {
      const [front_image_url, back_image_url, damage_image_url] = await Promise.all([
        saveDataUrl(parsed.data.front),
        saveDataUrl(parsed.data.back),
        saveDataUrl(parsed.data.damage),
      ]);
      res.json({ front_image_url, back_image_url, damage_image_url });
    } catch (err: any) {
      res.status(400).json({ error: err?.message || "Invalid image upload." });
    }
  });

  const validateSlotBody = z.object({
    slot: z.enum(["front", "back", "damage"]),
    image: z.string().min(20),
    orderId: z.string().optional().nullable(),
    sessionId: z.string().optional().nullable(),
  });

  router.post("/validate-slot", express.json({ limit: "8mb" }), async (req, res) => {
    const user: User = res.locals.user;
    if (rateLimited("validate-slot:" + user.id, env.CHAT_RATE_LIMIT_PER_MIN * 3, 60_000)) {
      return res.status(429).json({ error: "Too many photo checks. Please wait a moment." });
    }

    const parsed = validateSlotBody.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid slot validation payload." });

    const { slot, image, orderId, sessionId: reqSid } = parsed.data;
    const m = /^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/.exec(image);
    if (!m) {
      return res.json({
        ok: false,
        status: "failed",
        issues: ["Unsupported image format. Please upload JPG, PNG, or WebP."],
        message: "Unsupported image format. Please upload JPG, PNG, or WebP.",
        checks: { resolution: "failed", sharpness: "failed", lighting: "unknown", angle: "unknown", product_match: "skipped" },
      });
    }

    const buf = Buffer.from(m[2], "base64");
    if (!buf.length || buf.length > MAX_IMAGE_BYTES) {
      return res.json({
        ok: false,
        status: "failed",
        issues: ["Photo must be 5 MB or smaller."],
        message: "Photo must be 5 MB or smaller.",
        checks: { resolution: "failed", sharpness: "failed", lighting: "unknown", angle: "unknown", product_match: "skipped" },
      });
    }

    const magicExt = detectMagicImageType(buf);
    if (!magicExt) {
      return res.json({
        ok: false,
        status: "failed",
        issues: ["Invalid image file. Please upload a genuine JPG, PNG, or WebP photo."],
        message: "Invalid image file. Please upload a genuine JPG, PNG, or WebP photo.",
        checks: { resolution: "failed", sharpness: "failed", lighting: "unknown", angle: "unknown", product_match: "skipped" },
      });
    }

    const quality = checkImageBufferQuality(buf);
    if (!quality.ok) {
      return res.json({
        ok: false,
        status: "failed",
        issues: [quality.reason],
        message: quality.reason,
        checks: { resolution: "failed", sharpness: "failed", lighting: "unknown", angle: "unknown", product_match: "skipped" },
      });
    }

    const issues: string[] = [];
    const checks: Record<string, string> = {
      resolution: "passed",
      sharpness: "passed",
      lighting: "passed",
      angle: "passed",
      product_match: "skipped",
    };

    await fs.mkdir(uploadDir, { recursive: true });
    const tempPath = path.join(uploadDir, `check-${randomUUID()}.${magicExt}`);
    try {
      await fs.writeFile(tempPath, buf);

      // Resolve target order product image for CLIP product match
      let targetOrderId = orderId || null;
      if (!targetOrderId && reqSid) {
        const st = await graph.getState(threadConfig(user, reqSid)).catch(() => null);
        targetOrderId = (st?.values as any)?.activeContext?.orderId ?? null;
      }

      const orderProd = targetOrderId
        ? await one<{ product_name: string; image_url: string | null }>(
            `select p.product_name, p.image_url
               from orders o join products p on p.product_id = o.product_id
              where o.order_id = $1 and o.customer_id = $2 limit 1`,
            [targetOrderId, user.id]
          ).catch(() => null)
        : await one<{ product_name: string; image_url: string | null }>(
            `select p.product_name, p.image_url
               from orders o join products p on p.product_id = o.product_id
              where o.customer_id = $1 and o.order_status = 'DELIVERED'
              order by o.delivered_at desc limit 1`,
            [user.id]
          ).catch(() => null);

      // 1) CLIP product match on front/damage slot when catalog image is available
      if (orderProd?.image_url && (slot === "front" || slot === "damage")) {
        try {
          const sim = await compareProductMatch(tempPath, orderProd.image_url);
          if (sim < 0.45) {
            checks.product_match = "failed";
            issues.push(`Wrong product detected (${Math.round(sim * 100)}% match with ${orderProd.product_name}). Please capture your ordered product.`);
          } else {
            checks.product_match = "passed";
          }
        } catch {
          checks.product_match = "skipped";
        }
      }

      // 2) Optional fast Gemini Vision check for blur, lighting, and slot angle
      if (env.GOOGLE_API_KEY && !issues.length) {
        try {
          const slotExpectation =
            slot === "front"
              ? "a clear front view of the full product"
              : slot === "back"
                ? "the back view, label, or serial number of the product"
                : "a close-up of the damaged or defective area";
          const llm = new ChatGoogleGenerativeAI({
            model: env.GEMINI_MODEL || "gemini-2.5-flash",
            apiKey: env.GOOGLE_API_KEY,
            temperature: 0,
            maxRetries: 1,
          }).withStructuredOutput(
            z.object({
              is_blurry: z.boolean(),
              poor_lighting: z.boolean(),
              wrong_angle: z.boolean(),
              reason: z.string().nullable(),
            })
          );
          const v = await Promise.race([
            llm.invoke([
              new HumanMessage({
                content: [
                  {
                    type: "text",
                    text: `Inspect this "${slot}" return evidence photo. Expected: ${slotExpectation}${orderProd?.product_name ? ` for "${orderProd.product_name}"` : ""}. Flag is_blurry if out of focus, poor_lighting if too dark/washed out, or wrong_angle if it clearly shows the wrong angle or unrelated object. Be concise.`,
                  },
                  { type: "image_url", image_url: { url: image } },
                ],
              }),
            ]),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
          ]);
          if (v) {
            if (v.is_blurry) {
              checks.sharpness = "failed";
              issues.push(v.reason || "Photo looks blurry. Please retake in focus.");
            }
            if (v.poor_lighting) {
              checks.lighting = "failed";
              issues.push(v.reason || "Lighting is too dark or glaring. Please retake in better lighting.");
            }
            if (v.wrong_angle) {
              checks.angle = "warning";
              issues.push(v.reason || `Angle does not clearly show ${slotExpectation}.`);
            }
          }
        } catch {
          // non-fatal if vision API is unavailable
        }
      }
    } finally {
      await fs.unlink(tempPath).catch(() => {});
    }

    const hasHardFail =
      checks.sharpness === "failed" || checks.lighting === "failed" || checks.product_match === "failed" || checks.resolution === "failed";
    const status = hasHardFail ? "failed" : issues.length > 0 ? "warning" : "passed";

    res.json({
      ok: !hasHardFail,
      status,
      issues,
      message: issues[0] || "Photo looks clear and ready!",
      checks,
    });
  });

  router.get("/sessions", async (_req, res) => {
    res.json(
      await q("select session_id,title,updated_at from app_chat_sessions where customer_id=$1 order by updated_at desc limit $2", [
        res.locals.user.id,
        LIST_LIMITS.sessions,
      ])
    );
  });

  const DEFAULT_STARTER_QUESTIONS = [
    { text: "I want to return my product", description: "Generate prepaid labels and check returns policy.", kind: "return" },
    { text: "My product was damaged", description: "Report shipping damage and get a replacement.", kind: "damaged" },
    { text: "I received the wrong item", description: "Report order packing error to dispatch correct item.", kind: "wrong_item" },
    { text: "I received the scratch item", description: "Report product scratch issue and get a replacement.", kind: "scratch" },
    { text: "I want a replacement", description: "Exchange item for a new one or store credit.", kind: "replacement" },
  ];

  function classifyQuestionMeta(text: string): { kind: string; description: string } {
    const s = text.toLowerCase();
    if (/damage|broken|crack/i.test(s)) return { kind: "damaged", description: "Report shipping damage and start a return or replacement." };
    if (/wrong item|incorrect/i.test(s)) return { kind: "wrong_item", description: "Report packing error to get the correct item." };
    if (/scratch/i.test(s)) return { kind: "scratch", description: "Report product scratch issue and get a replacement." };
    if (/replace|exchange/i.test(s)) return { kind: "replacement", description: "Exchange item for a new one or check stock." };
    if (/status|track|where is my|refund status/i.test(s)) return { kind: "status", description: "Check live return, pickup, QC, and refund status." };
    if (/policy|window|how many days|eligible/i.test(s)) return { kind: "policy", description: "Check return windows and category policy rules." };
    return { kind: "return", description: "Frequently asked by customers in the Returns & Refund Portal." };
  }

  router.get("/popular-questions", async (_req, res) => {
    try {
      const [freqRows, cacheRows] = await Promise.all([
        q<{ display_question: string; ask_count: number; customer_count: number }>(
          `select display_question, ask_count, jsonb_array_length(customer_ids)::int as customer_count
             from app_frequent_questions
            where ask_count >= 2 or jsonb_array_length(customer_ids) >= 2
            order by jsonb_array_length(customer_ids) desc, ask_count desc, updated_at desc
            limit 15`
        ).catch(() => []),
        q<{ question: string; hit_count: number }>(
          `select question, hit_count
             from semantic_cache
            where hit_count >= 1
            order by hit_count desc, created_at desc
            limit 15`
        ).catch(() => []),
      ]);

      const seen = new Set<string>();
      const dynamic: Array<{ text: string; description: string; kind: string; askCount?: number; customerCount?: number }> = [];

      for (const r of freqRows) {
        if (!isSafeStarterQuestion(r.display_question)) continue;
        const norm = r.display_question.trim().toLowerCase();
        if (seen.has(norm)) continue;
        seen.add(norm);
        const meta = classifyQuestionMeta(r.display_question);
        dynamic.push({
          text: r.display_question,
          description: meta.description,
          kind: meta.kind,
          askCount: r.ask_count,
          customerCount: r.customer_count,
        });
      }

      for (const c of cacheRows) {
        if (dynamic.length >= 5) break;
        if (!isSafeStarterQuestion(c.question)) continue;
        const norm = c.question.trim().toLowerCase();
        if (seen.has(norm)) continue;
        seen.add(norm);
        const meta = classifyQuestionMeta(c.question);
        dynamic.push({
          text: c.question,
          description: meta.description,
          kind: meta.kind,
          askCount: c.hit_count,
        });
      }

      for (const def of DEFAULT_STARTER_QUESTIONS) {
        if (dynamic.length >= 5) break;
        if (!seen.has(def.text.toLowerCase())) {
          seen.add(def.text.toLowerCase());
          dynamic.push(def);
        }
      }

      res.json({ questions: dynamic.slice(0, 5) });
    } catch {
      res.json({ questions: DEFAULT_STARTER_QUESTIONS });
    }
  });

  router.get("/bottlenecks", async (_req, res) => {
    const alerts = await detectCustomerBottlenecks(res.locals.user.id);
    res.json({ alerts });
  });

  router.get("/live-updates", (req, res) => {
    const user: User = res.locals.user;
    res.setTimeout(0);
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    });
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);

    const unsubscribe = subscribeCustomerUpdates(user.id, (evt) => {
      if (!res.writableEnded) {
        res.write(`event: status_update\ndata: ${JSON.stringify(evt)}\n\n`);
      }
    });

    const ping = setInterval(() => {
      if (!res.writableEnded) res.write(": ping\n\n");
    }, 20_000);
    ping.unref();

    req.on("close", () => {
      clearInterval(ping);
      unsubscribe();
    });
  });

  router.get("/sessions/:sessionId", async (req, res) => {
    const [state, liveUpdates] = await Promise.all([
      graph.getState(threadConfig(res.locals.user, req.params.sessionId)),
      q(
        `select id, session_id, case_id, event_type, title, message, stage, created_at
           from app_chat_live_updates
          where customer_id=$1 and (session_id=$2 or session_id is null)
          order by created_at asc limit 50`,
        [res.locals.user.id, req.params.sessionId]
      ).catch(() => []),
    ]);
    res.json({ messages: transcript(state.values.messages), pending: pendingConfirmation(state), liveUpdates });
  });

  router.patch("/sessions/:sessionId", async (req, res) => {
    const p = rename.safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: "Title must be 1-80 characters." });
    const row = await one("update app_chat_sessions set title=$1 where customer_id=$2 and session_id=$3 returning session_id", [
      p.data.title,
      res.locals.user.id,
      req.params.sessionId,
    ]);
    if (!row) return res.status(404).json({ error: "Conversation not found." });
    res.json({ ok: true });
  });

  /** Deletes the conversation and its LangGraph checkpoints. Cases and escalations it created are kept. */
  router.delete("/sessions/:sessionId", async (req, res) => {
    const config = threadConfig(res.locals.user, req.params.sessionId);
    const row = await one("delete from app_chat_sessions where customer_id=$1 and session_id=$2 returning session_id", [
      res.locals.user.id,
      req.params.sessionId,
    ]);
    if (!row) return res.status(404).json({ error: "Conversation not found." });
    await checkpointer.deleteThread(config.configurable.thread_id);
    res.json({ ok: true });
  });

  router.post("/escalations/:escalationId/note", async (req, res) => {
    const parsed = z.object({ note: z.string().trim().min(1).max(1000) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Note must be 1-1000 characters." });
    const row = await one<{ escalation_id: string; notes: string | null }>(
      `update app_escalations
          set notes = case
            when coalesce(notes, '') = '' then $1
            else notes || E'\n' || $1
          end
        where escalation_id = $2 and customer_id = $3
        returning escalation_id, notes`,
      [parsed.data.note, req.params.escalationId, res.locals.user.id]
    );
    if (!row) return res.status(404).json({ error: "Escalation ticket not found." });
    res.json({ ok: true, escalation_id: row.escalation_id, notes: row.notes });
  });

  /** A new message, an edit of the last message, or a confirm/cancel answer. Streams Server-Sent Events. */
  router.post("/", async (req, res) => {
    const parsed = body.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid request." });
    const user: User = res.locals.user;
    const data = parsed.data;
    const config = threadConfig(user, data.sessionId, await loadProfile(user.id));
    const threadId = config.configurable.thread_id;

    const ip = req.ip || req.socket?.remoteAddress || "unknown";
    if (
      rateLimited(`chat:user:${user.id}`, env.CHAT_RATE_LIMIT_PER_MIN, 60_000) ||
      rateLimited(`chat:ip:${ip}`, env.CHAT_RATE_LIMIT_PER_MIN * 2, 60_000)
    ) {
      return res.status(429).json({ error: "You're sending messages too quickly. Please wait a moment." });
    }

    const state = await graph.getState(config);
    const pending = pendingConfirmation(state);
    let input: { messages: BaseMessage[] } | Command;

    if ("resume" in data) {
      if (!pending) return res.status(409).json({ error: "There is nothing to confirm." });
      input = new Command({ resume: data.resume });
    } else if ("retry" in data) {
      // Retry/resume after connection loss:
      // If there is a pending confirmation, return it immediately without re-running.
      if (pending) {
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" });
        const send = (event: string, payload: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
        send("interrupt", pending);
        send("done", {});
        res.end();
        return;
      }
      // Re-invoke the graph with null to continue from the saved checkpoint state
      input = null as any;
    } else {
      const clean = cleanText("message" in data ? data.message : data.edit);
      if ("error" in clean) return res.status(400).json({ error: clean.error });
      if (pending) return res.status(409).json({ error: "Please confirm or cancel the pending request first." });

      let removed: BaseMessage[] = [];
      if ("edit" in data) {
        // Edit = remove the last customer message and everything after it (RemoveMessage, per the LangGraph memory docs), then re-ask.
        const messages: BaseMessage[] = state.values.messages ?? [];
        const lastHuman = messages.findLastIndex((m) => m.type === "human");
        if (lastHuman < 0) return res.status(400).json({ error: "There is no message to edit." });
        removed = messages.slice(lastHuman).map((m) => new RemoveMessage({ id: m.id! }));
        if (messages.findIndex((m) => m.type === "human") === lastHuman)
          await q("update app_chat_sessions set title=$1 where customer_id=$2 and session_id=$3", [clean.text.slice(0, 80), user.id, data.sessionId]);
      }

      // ── Semantic cache: only for rule/policy questions (shared across customers), never personal return/refund/order turns.
      const cacheEligible =
        "message" in data &&
        removed.length === 0 &&
        !pending &&
        isPolicyRuleQuestion(clean.text);

      if (cacheEligible) {
        const cached = await semanticCacheLookup(clean.text);
        if (cached.hit) {
          // Stream the cached reply immediately in ms before persisting the checkpoint
          res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" });
          const send = (event: string, payload: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
          send("status", "Answering from cache");
          send("token", cached.reply);
          send("done", {});
          await Promise.all([
            q(
              `insert into app_chat_sessions(customer_id,session_id,title) values($1,$2,$3)
               on conflict(customer_id,session_id) do update set updated_at=now()`,
              [user.id, data.sessionId, clean.text.slice(0, 80)]
            ),
            graph.updateState(config, {
              messages: [new HumanMessage(clean.text), new LcAIMessage(cached.reply)],
            }),
          ]);
          res.end();
          console.log(`[chat] semantic cache HIT for thread=${threadId} (${cached.latencyMs ?? 0}ms)`);
          return;
        }
      }

      input = { messages: [...removed, new HumanMessage(clean.text)] };
      await q(
        `insert into app_chat_sessions(customer_id,session_id,title) values($1,$2,$3)
         on conflict(customer_id,session_id) do update set updated_at=now()`,
        [user.id, data.sessionId, clean.text.slice(0, 80)]
      );
    }

    // Pass the original question text only for rule/policy questions.
    const rawMsg = "message" in data && !("resume" in data) ? (data as any).message?.trim() : undefined;
    const questionForCache = rawMsg && isPolicyRuleQuestion(rawMsg) ? rawMsg : undefined;
    const abort = new AbortController();
    res.on("close", () => abort.abort());

    const ensureSseOpen = () => {
      if (!res.headersSent) {
        res.setTimeout(0);
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" });
      }
    };

    try {
      await chatQueue.enqueue({
        threadId,
        signal: abort.signal,
        onQueued: (position) => {
          if (abort.signal.aborted || res.writableEnded) return;
          ensureSseOpen();
          res.write(`event: status\ndata: ${JSON.stringify(`Waiting in queue (position #${position})...`)}\n\n`);
        },
        run: () => streamRun(graph, input, config, res, questionForCache, abort, rawMsg),
      });
    } catch (err: any) {
      if (!res.headersSent) {
        res.status(err?.status ?? 503).json({ error: err?.message || "Server is busy. Please try again." });
      }
    }
  });

  return router;
}

function logFinalResponse(started: number, activity: string) {
  const now = new Date();
  const date = now.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  const time = now.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", second: "2-digit" });
  const duration = ((Date.now() - started) / 1000).toFixed(2) + "s";
  console.log(`Date\tTime\tDuration\tActivity\n${date}\t${time}\t${duration}\t${activity}`);
}

const CACHEABLE_TOOLS = new Set(["get_return_policy"]);
const AGENT_NODES = new Set<string>(["agent", ...SUBAGENT_NODE_NAMES]);

async function streamRun(
  graph: ChatGraph,
  input: any,
  config: ReturnType<typeof threadConfig>,
  res: Response,
  questionToCache?: string,
  externalAbort?: AbortController,
  questionForPopular?: string
) {
  const started = Date.now();
  let activity = "Success";
  if (!res.headersSent) {
    res.setTimeout(0);
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" });
  }
  const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  // Comment frames so idle proxies do not treat a long LLM call as a dead connection.
  const ping = setInterval(() => {
    if (!res.writableEnded) res.write(": ping\n\n");
  }, 15_000);
  ping.unref();

  // Stop the run (and its LLM/tool calls) when the browser goes away or the customer presses Stop.
  const abort = externalAbort ?? new AbortController();
  if (!externalAbort) res.on("close", () => abort.abort());

  try {
    let draft = "";
    let usedPersonalTool = false;  // skip cache if any customer-specific or mutating tool ran
    let usedPolicyAgent = false;   // only cache answers produced by policy_agent
    let finalReply = "";           // accumulate the final sent reply for cache storage
    let sentToClient = false;
    let latestPendingStep: string | null = null;
    let latestEligibilityPayload: any = null;
    let emittedUiOptions = false;
    let emittedCases = false;
    let emittedLiveUpdates = false;
    const flush = (text: string) => {
      if (text) {
        send("token", text);
        finalReply += text;
        sentToClient = true;
      }
      draft = "";
    };

    const maxAttempts = 3;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        let runInput = input;
        if (attempt > 1 && input && !(input instanceof Command)) {
          const cur = await graph.getState(config).catch(() => null);
          const msgs: BaseMessage[] = cur?.values?.messages ?? [];
          const lastHumanText = msgs.findLast((m) => m.type === "human")?.text;
          const incomingText = Array.isArray(input?.messages) ? input.messages.at(-1)?.text : undefined;
          if (incomingText && lastHumanText === incomingText) {
            runInput = null;
          }
        }

        const attemptSignal = AbortSignal.any([abort.signal, AbortSignal.timeout(90_000)]);
        const stream = await graph.stream(runInput, {
          ...config,
          streamMode: ["messages", "updates", "custom"],
          signal: attemptSignal,
        });
        let blockedByInputGuard = false;
        draft = "";
        for await (const [mode, chunk] of stream as AsyncIterable<[string, any]>) {
          if (mode === "messages") {
            const [message, meta] = chunk;
            if (AGENT_NODES.has(meta.langgraph_node) && message.text) draft += message.text;
          } else if (mode === "custom") {
            if (chunk?.status) send("status", chunk.status); // progress label written by a node
          } else if (chunk.input_guard?.messages) {
            blockedByInputGuard = true;
            flush(textOf(chunk.input_guard.messages)); // input guardrail refusal
          } else if (chunk && "output_guard" in chunk) {
            flush(textOf(chunk.output_guard?.messages ?? []) || draft);
          } else if (chunk.__interrupt__) {
            sentToClient = true;
            send("interrupt", chunk.__interrupt__[0].value);
          } else if (chunk.tools?.messages) {
            for (const m of chunk.tools.messages as any[]) {
              try {
                const payload = typeof m.content === "string" ? JSON.parse(m.content) : null;
                if (m.name === "list_my_orders" && Array.isArray(payload) && payload.length) {
                  send("products", payload);
                } else if (m.name === "get_my_cases") {
                  if (Array.isArray(payload?.trackers) && payload.trackers.length) {
                    send("cases", payload.trackers);
                    emittedCases = true;
                  }
                  if (Array.isArray(payload?.live_updates) && payload.live_updates.length) {
                    send("live_updates", payload.live_updates);
                    emittedLiveUpdates = true;
                  }
                } else if (m.name === "check_return_eligibility") {
                  latestEligibilityPayload = payload;
                  let stepForUi = latestPendingStep;
                  if (!stepForUi) {
                    const snap = await graph.getState(config).catch(() => null);
                    stepForUi = (snap?.values as any)?.pendingStep ?? (snap?.values?.selectedReason ? "select_resolution" : "select_reason");
                  }
                  const ui = deriveUiOptions(m.name, payload, stepForUi);
                  if (ui?.length) {
                    send("ui_options", ui);
                    emittedUiOptions = true;
                  }
                } else if (m.name === "escalate_to_human" && payload?.escalation_id) {
                  send("escalation", payload);
                } else if (m.name === "get_trending_products" || m.name === "check_replacement_stock_and_alternatives") {
                  const ui = deriveUiOptions(m.name, payload);
                  if (ui?.length) {
                    send("ui_options", ui);
                    emittedUiOptions = true;
                  }
                  const items = Array.isArray(payload?.trending_products)
                    ? payload.trending_products
                    : Array.isArray(payload?.alternatives)
                      ? payload.alternatives
                      : [];
                  if (items.length) {
                    send(
                      "recommendations",
                      items.map((p: any) => ({
                        product_id: p.product_id,
                        product_name: p.product_name,
                        image_url: p.image_url,
                      }))
                    );
                  }
                }
              } catch {
                // ignore non-JSON tool outputs
              }
            }
          } else {
            if (chunk.orchestrator?.pendingStep) {
              latestPendingStep = chunk.orchestrator.pendingStep;
            }
            if (chunk.policy_agent) usedPolicyAgent = true;
            const agentChunk = [...AGENT_NODES].map((n) => chunk[n]).find(Boolean);
            if (agentChunk) {
              const names: string[] = (agentChunk.messages ?? []).flatMap((m: any) => m.tool_calls ?? []).map((c: any) => c.name);
              if (names.length) {
                if (names.some((n) => !CACHEABLE_TOOLS.has(n))) {
                  usedPersonalTool = true;
                }
                send("tools", names);
                draft = ""; // tool-calling preamble is not the customer-facing answer
              }
            }
          }
        }
        if (latestPendingStep === "select_resolution" && !emittedUiOptions) {
          let elig = latestEligibilityPayload;
          if (!elig) {
            const snap = await graph.getState(config).catch(() => null);
            const msgs: BaseMessage[] = snap?.values?.messages ?? [];
            const tm = [...msgs].reverse().find((x: any) => x?.type === "tool" && x?.name === "check_return_eligibility");
            try {
              elig = typeof (tm as any)?.content === "string" ? JSON.parse((tm as any).content) : null;
            } catch {}
          }
          const ui = (elig ? deriveUiOptions("check_return_eligibility", elig, "select_resolution") : null) ?? [
            "Refund",
            "Replacement",
            "Exchange",
          ];
          if (ui.length) send("ui_options", ui);
        }
        if (questionForPopular && !blockedByInputGuard) {
          void recordCustomerQuestion(config.configurable.customer_id, questionForPopular);
        }
        if (!emittedCases || !emittedLiveUpdates) {
          const snap = await graph.getState(config).catch(() => null);
          const msgs: BaseMessage[] = snap?.values?.messages ?? [];
          const lastHumanIdx = msgs.findLastIndex((x: any) => x?.type === "human");
          const turnMsgs = lastHumanIdx >= 0 ? msgs.slice(lastHumanIdx + 1) : msgs.slice(-6);
          const caseTool = [...turnMsgs].reverse().find((x: any) => x?.type === "tool" && x?.name === "get_my_cases");
          if (caseTool) {
            try {
              const payload = typeof (caseTool as any).content === "string" ? JSON.parse((caseTool as any).content) : null;
              if (!emittedCases && Array.isArray(payload?.trackers) && payload.trackers.length) {
                send("cases", payload.trackers);
                emittedCases = true;
              }
              if (!emittedLiveUpdates && Array.isArray(payload?.live_updates) && payload.live_updates.length) {
                send("live_updates", payload.live_updates);
                emittedLiveUpdates = true;
              }
            } catch {}
          }
        }
        break; // completed without error
      } catch (err: any) {
        if (abort.signal.aborted || sentToClient || attempt >= maxAttempts) {
          throw err;
        }
        const isRateLimit = err?.status === 429 || /\b429\b|rate.?limit|quota/i.test(String(err?.message));
        const backoffMs = isRateLimit ? 2200 * attempt : 800 * attempt;
        console.warn(redactPii(`[chat] attempt ${attempt} failed (${err?.message || err}); retrying in ${backoffMs}ms...`));
        send("status", isRateLimit ? "Model busy, retrying..." : "Retrying...");
        await new Promise((r) => setTimeout(r, backoffMs));
      }
    }
    flush(draft);
    send("done", {});

    // Store in semantic cache strictly for rule/policy answers from policy_agent.
    if (questionToCache && usedPolicyAgent && !usedPersonalTool && finalReply.trim()) {
      void semanticCacheStore(questionToCache, finalReply);
    }
  } catch (e: any) {
    if (abort.signal.aborted) return;
    activity = "Error";
    console.error(redactPii(`[chat] run failed: ${e?.message || e}`));
    const rateLimited = e?.status === 429 || /\b429\b|rate.?limit|quota/i.test(String(e?.message));
    send("error", {
      message: rateLimited
        ? "The assistant is busy right now. Please wait about a minute and try again."
        : "Something went wrong while answering. Please try again.",
    });
  } finally {
    clearInterval(ping);
    if (!abort.signal.aborted) logFinalResponse(started, activity);
    res.end();
  }
}
