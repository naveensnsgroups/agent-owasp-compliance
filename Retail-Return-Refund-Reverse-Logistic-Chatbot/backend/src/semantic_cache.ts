import { pool, q, one } from "./db";
import { GoogleGenerativeAIEmbeddings } from "@langchain/google-genai";
import { env } from "./config";
import { redactPii } from "./pii";

/**
 * Semantic Cache backed by pgvector.
 *
 * How it works:
 *  1. A new customer message is embedded with Gemini text-embedding-004.
 *  2. We search the `semantic_cache` table for a past question whose embedding
 *     has cosine similarity >= SIMILARITY_THRESHOLD to the new embedding.
 *  3. HIT  → return the cached reply instantly (no LLM call needed).
 *  4. MISS → let the LangGraph agent answer, then store the question embedding
 *            + the final reply for future lookups.
 *
 * Cache entries are scoped to the customer's role only (not per-customer),
 * since policy answers are the same for everyone.  Order/case-specific
 * questions naturally fall through because they contain unique IDs that never
 * match a past embedding closely enough.
 *
 * Table setup is handled by `setupDatabase()` in db.ts.
 */

const SIMILARITY_THRESHOLD = 0.92;   // cosine similarity [0,1]; tune as needed
const CACHE_TTL_HOURS = 24;           // discard entries older than this

export type CacheHit = { hit: true; reply: string; cacheId: string; latencyMs?: number };
export type CacheMiss = { hit: false };
export type CacheResult = CacheHit | CacheMiss;

const memoryCache = new Map<string, { reply: string; expiresAt: number }>();
let lastPolicyVersion = "";
const normalizeQuestion = (qText: string) => qText.trim().toLowerCase().replace(/\s+/g, " ");

async function syncPolicyVersion(): Promise<void> {
  try {
    const row = await one<{ v: string }>(
      "SELECT coalesce(max(effective_from), '') || ':' || count(*)::text AS v FROM policy_rules WHERE active"
    );
    const v = row?.v ?? "";
    if (lastPolicyVersion && v && v !== lastPolicyVersion) {
      memoryCache.clear();
      console.log("[semantic_cache] policy_rules changed — cleared in-memory cache");
    }
    if (v) lastPolicyVersion = v;
  } catch {
    // ignore if policy_rules is unavailable
  }
}

/** Only cache common/general/policy questions — never order-, case-, or account-specific queries. */
export function isCommonCacheableQuestion(question: string): boolean {
  const qText = question.trim();
  if (!qText || qText.length < 4) return false;
  if (/\b(?:ord|case|esc)\d+\b/i.test(qText)) return false;
  if (/\bmy\s+(?:order|orders|case|cases|return|refund|replacement|exchange|account|product|item)\b/i.test(qText)) return false;
  if (/\[evidence photos:/i.test(qText)) return false;
  return true;
}

export function clearSemanticMemoryCache() {
  memoryCache.clear();
}

let _embedder: GoogleGenerativeAIEmbeddings | null = null;
function getEmbedder() {
  if (!_embedder) {
    _embedder = new GoogleGenerativeAIEmbeddings({
      model: env.GEMINI_EMBED_MODEL,
      apiKey: env.GOOGLE_API_KEY!,
      ...(env.GEMINI_EMBED_MODEL.includes("gemini-embedding") ? { outputDimensionality: 768 } : {}),
    });
  }
  return _embedder;
}

/** Convert a float[] to Postgres vector literal `[0.1,0.2,...]` */
function toVectorLiteral(embedding: number[]): string {
  return `[${embedding.join(",")}]`;
}

/**
 * Look up a semantically similar question in the cache.
 * Returns a CacheHit with the cached reply, or CacheMiss.
 * Never throws — a cache failure must not break the chat turn.
 */
export async function semanticCacheLookup(question: string): Promise<CacheResult> {
  if (!env.GOOGLE_API_KEY || !env.SEMANTIC_CACHE_ENABLED) return { hit: false };
  if (!isCommonCacheableQuestion(question)) return { hit: false };

  const started = performance.now();
  await syncPolicyVersion();
  const norm = normalizeQuestion(question);
  const ttlHours = env.SEMANTIC_CACHE_TTL_HOURS;
  const ttlMs = ttlHours * 3_600_000;

  // 1. Sub-millisecond in-memory exact cache
  const mem = memoryCache.get(norm);
  if (mem && mem.expiresAt > Date.now()) {
    const latencyMs = Math.max(0.1, Number((performance.now() - started).toFixed(2)));
    console.log(`[semantic_cache] HIT (memory) in ${latencyMs}ms`);
    return { hit: true, reply: mem.reply, cacheId: "memory", latencyMs };
  }

  const threshold = env.SEMANTIC_CACHE_THRESHOLD;
  try {
    // 2. Fast DB exact-normalized lookup (avoids external embedding API latency)
    const exact = await one<{ id: number; reply: string }>(
      `SELECT id, reply
         FROM semantic_cache
        WHERE created_at > now() - interval '${ttlHours} hours'
          AND lower(trim(regexp_replace(question, '\\s+', ' ', 'g'))) = $1
        LIMIT 1`,
      [norm]
    );
    if (exact) {
      memoryCache.set(norm, { reply: exact.reply, expiresAt: Date.now() + ttlMs });
      const latencyMs = Number((performance.now() - started).toFixed(2));
      console.log(`[semantic_cache] HIT (db-exact) id=${exact.id} in ${latencyMs}ms`);
      void q("UPDATE semantic_cache SET hit_count = hit_count + 1 WHERE id = $1", [exact.id]);
      return { hit: true, reply: exact.reply, cacheId: String(exact.id), latencyMs };
    }

    // 3. Semantic pgvector cosine similarity lookup
    const [embedding] = await getEmbedder().embedDocuments([question]);
    const vec = toVectorLiteral(embedding);
    const row = await one<{ id: number; reply: string; similarity: number }>(
      `SELECT id, reply, 1 - (embedding <=> $1::vector) AS similarity
         FROM semantic_cache
        WHERE created_at > now() - interval '${ttlHours} hours'
          AND 1 - (embedding <=> $1::vector) >= $2
        ORDER BY embedding <=> $1::vector
        LIMIT 1`,
      [vec, threshold]
    );
    if (row) {
      memoryCache.set(norm, { reply: row.reply, expiresAt: Date.now() + ttlMs });
      const latencyMs = Number((performance.now() - started).toFixed(2));
      console.log(`[semantic_cache] HIT (pgvector) id=${row.id} similarity=${row.similarity.toFixed(4)} in ${latencyMs}ms`);
      void q("UPDATE semantic_cache SET hit_count = hit_count + 1 WHERE id = $1", [row.id]);
      return { hit: true, reply: row.reply, cacheId: String(row.id), latencyMs };
    }
    return { hit: false };
  } catch (e: any) {
    console.warn("[semantic_cache] lookup error:", e.message);
    return { hit: false };
  }
}

/**
 * Store a question/reply pair in the cache after a successful LLM turn.
 * Only stores common/general/policy replies (skips order/case/personal queries).
 */
export async function semanticCacheStore(question: string, reply: string): Promise<void> {
  if (!env.GOOGLE_API_KEY || !env.SEMANTIC_CACHE_ENABLED) return;
  if (!reply.trim() || !isCommonCacheableQuestion(question)) return;

  const safeQuestion = redactPii(question);
  const safeReply = redactPii(reply);
  const norm = normalizeQuestion(safeQuestion);
  memoryCache.set(norm, { reply: safeReply.slice(0, 4000), expiresAt: Date.now() + env.SEMANTIC_CACHE_TTL_HOURS * 3_600_000 });

  try {
    const [embedding] = await getEmbedder().embedDocuments([safeQuestion]);
    const vec = toVectorLiteral(embedding);
    await q(
      `INSERT INTO semantic_cache(question, embedding, reply)
       VALUES ($1, $2::vector, $3)
       ON CONFLICT DO NOTHING`,
      [safeQuestion.slice(0, 1000), vec, safeReply.slice(0, 4000)]
    );
    console.log("[semantic_cache] stored new entry");
  } catch (e: any) {
    console.warn("[semantic_cache] store error:", redactPii(e.message || ""));
  }
}
