import fs from "node:fs/promises";
import path from "node:path";
import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { z } from "zod";
import { env } from "./config";
import { one, q } from "./db";
import {
  checkAndRecordEvidenceHash,
  checkImageBufferQuality,
  computeSha256,
  computeVisualFingerprint,
  extractJpegExif,
  type ExifMetadata,
} from "./imageQuality";
import { compareProductMatch, checkDefectZeroShot } from "./productMatchService";

export type CustomerFraudAssessment = {
  customer_id: string;
  loyalty_tier: string;
  total_orders: number;
  total_returns: number;
  total_refunds: number;
  total_replacements: number;
  return_rate_percent: number;
  refund_rate_percent: number;
  risk_level: "LOW" | "MEDIUM" | "HIGH";
  workflow_tier: "LOW_RISK" | "MEDIUM_RISK" | "HIGH_RISK";
  risk_score: number;
  fraud_flag: boolean;
  requires_manual_review: boolean;
  reasons: string[];
};

export type AiDefectSummary = {
  is_blurry: boolean;
  blur_reason: string | null;
  extracted_model_or_serial: string | null;
  matches_expected_variant: boolean | null;
  defect_detected: boolean;
  defect_type: string;
  severity: "NONE" | "LOW" | "MEDIUM" | "HIGH";
  matches_claimed_reason: boolean;
  summary: string;
};

export type ComprehensiveEvidenceResult = {
  stage1_authenticity: {
    passed: boolean;
    is_ai_generated: boolean;
    ai_generated_score: number;
    outcome: "AUTHENTIC" | "REJECTED_AI_IMAGE" | "REVIEW_FALLBACK";
    details?: any;
  };
  stage2_product_match: {
    passed: boolean;
    similarity: number;
    outcome: "MATCH" | "REVIEW" | "REJECTED_WRONG_PRODUCT";
    match_threshold: number;
    review_threshold: number;
    stock_screenshot_suspected?: boolean;
  };
  stage3_defect_check: {
    passed: boolean;
    defect_score: number;
    pristine_score: number;
    outcome: "APPROVED" | "REJECTED_NO_DEFECT" | "SKIPPED_NOT_DAMAGE";
  };
  final_decision:
    | "APPROVED"
    | "REVIEW"
    | "REJECTED_AI_IMAGE"
    | "REJECTED_WRONG_PRODUCT"
    | "REJECTED_NO_DEFECT"
    | "REJECTED_MISSING_IMAGES"
    | "REJECTED_DUPLICATE_IMAGES"
    | "REJECTED_BLURRY_IMAGES";
  rejection_reason?: string;
  confidence_score?: number;
  routing_decision?: "AUTO_APPROVE" | "MANUAL_REVIEW" | "REJECTED";
  routing_reason?: string;
  ai_defect_summary?: AiDefectSummary | null;
  exif_metadata?: ExifMetadata[];
  notes: string[];
};

const geminiVisionSchema = z.object({
  is_blurry: z.boolean().describe("True if any submitted product photo is noticeably blurry, out of focus, or unreadable"),
  blur_reason: z.string().nullable().describe("Short reason if blurry, else null"),
  extracted_model_or_serial: z.string().nullable().describe("Model number, serial number, or barcode text visible on the back/label photo, else null"),
  matches_expected_variant: z.boolean().nullable().describe("True if extracted model/serial matches expected model/barcode, false if clearly mismatched, null if not visible"),
  defect_detected: z.boolean().describe("True if physical damage, scratch, defect, or missing parts are visible"),
  defect_type: z.string().describe("Short defect category, e.g. 'Broken hinge', 'Scratched panel', 'None'"),
  severity: z.enum(["NONE", "LOW", "MEDIUM", "HIGH"]),
  matches_claimed_reason: z.boolean().describe("True if the visible issue is consistent with the claimed return reason"),
  summary: z.string().describe("Concise 1-2 sentence inspection summary for the QC specialist"),
});

async function toDataUrl(imgPathOrUrl: string): Promise<string | null> {
  if (/^data:image\//i.test(imgPathOrUrl)) return imgPathOrUrl;
  if (/^https?:\/\//i.test(imgPathOrUrl)) return imgPathOrUrl;
  try {
    const buf = await fs.readFile(imgPathOrUrl);
    const ext = path.extname(imgPathOrUrl).toLowerCase().replace(".", "") || "jpeg";
    const mime = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
    return `data:${mime};base64,${buf.toString("base64")}`;
  } catch {
    return null;
  }
}

async function analyzeEvidenceWithGemini(params: {
  front_image_url: string;
  back_image_url: string;
  damage_image_url: string;
  claimed_reason: string;
  expected_product_name: string;
  expected_model_number?: string | null;
  expected_barcode?: string | null;
}): Promise<AiDefectSummary | null> {
  if (!env.GOOGLE_API_KEY) return null;
  try {
    const urls = await Promise.all([
      toDataUrl(params.front_image_url),
      toDataUrl(params.back_image_url),
      toDataUrl(params.damage_image_url),
    ]);
    const validUrls = urls.filter((u): u is string => Boolean(u));
    if (!validUrls.length) return null;

    const visionModel = new ChatGoogleGenerativeAI({
      model: env.GEMINI_MODEL || "gemini-2.5-flash",
      apiKey: env.GOOGLE_API_KEY,
      temperature: 0,
    }).withStructuredOutput(geminiVisionSchema, { name: "evidence_vision_check" });

    const contentParts: any[] = [
      {
        type: "text",
        text: `Inspect these 3 return evidence photos (Front, Back, Damage) for "${params.expected_product_name}".
Claimed reason: ${params.claimed_reason}.
Expected model number: ${params.expected_model_number || "unknown"}, expected barcode: ${params.expected_barcode || "unknown"}.
1. Check if any photo is blurry/out of focus.
2. Read any model/serial/barcode text on the back/label photo.
3. Summarize the visible defect and severity for the QC team.`,
      },
      ...validUrls.map((url) => ({ type: "image_url", image_url: { url } })),
    ];

    const res = await Promise.race([
      visionModel.invoke([
        new SystemMessage("You are a strict e-commerce QC & evidence inspection vision assistant."),
        new HumanMessage({ content: contentParts }),
      ]),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 12_000)),
    ]);
    return res as AiDefectSummary | null;
  } catch {
    return null;
  }
}

/**
 * Stage 1: AI-Generated Image & Fraud Detection (Sightengine API)
 * Calls Sightengine with models=genai to verify if the photo is an authentic camera photo
 * or an artificially generated fake image (Midjourney, DALL-E, etc.).
 * Rejection rule: If any customer photo is flagged as AI-generated, reject with REJECTED_AI_IMAGE.
 */
async function checkAuthenticitySightengine(imageUrls: string[]): Promise<{
  passed: boolean;
  is_ai_generated: boolean;
  ai_generated_score: number;
  outcome: "AUTHENTIC" | "REJECTED_AI_IMAGE" | "REVIEW_FALLBACK";
  details?: any;
}> {
  if (!env.SIGHTENGINE_API_USER || !env.SIGHTENGINE_API_SECRET) {
    return {
      passed: true,
      is_ai_generated: false,
      ai_generated_score: 0,
      outcome: "REVIEW_FALLBACK",
    };
  }

  try {
    const checks = await Promise.all(
      imageUrls.map(async (imgPathOrUrl) => {
        let res: Response;
        if (/^https?:\/\//i.test(imgPathOrUrl)) {
          const endpoint = new URL("https://api.sightengine.com/1.0/check.json");
          endpoint.searchParams.set("api_user", env.SIGHTENGINE_API_USER!);
          endpoint.searchParams.set("api_secret", env.SIGHTENGINE_API_SECRET!);
          endpoint.searchParams.set("models", "genai");
          endpoint.searchParams.set("url", imgPathOrUrl);
          res = await fetch(endpoint.toString(), { method: "GET", signal: AbortSignal.timeout(12000) });
        } else {
          const buf = await fs.readFile(imgPathOrUrl);
          const form = new FormData();
          form.append("api_user", env.SIGHTENGINE_API_USER!);
          form.append("api_secret", env.SIGHTENGINE_API_SECRET!);
          form.append("models", "genai");
          form.append("media", new Blob([buf], { type: "image/jpeg" }), path.basename(imgPathOrUrl));
          res = await fetch("https://api.sightengine.com/1.0/check.json", {
            method: "POST",
            body: form,
            signal: AbortSignal.timeout(12000),
          });
        }
        if (!res.ok) return { aiScore: 0, data: null, ok: false };
        const data: any = await res.json();
        return { aiScore: Number(data?.type?.ai_generated ?? 0), data, ok: true };
      })
    );

    let maxAiScore = 0;
    let rawDetails: any = null;
    for (const c of checks) {
      if (c.data) rawDetails = c.data;
      if (c.aiScore > maxAiScore) maxAiScore = c.aiScore;
      if (c.aiScore >= 0.6) {
        return {
          passed: false,
          is_ai_generated: true,
          ai_generated_score: c.aiScore,
          outcome: "REJECTED_AI_IMAGE",
          details: c.data,
        };
      }
    }

    const anyFailed = checks.some((c) => !c.ok);
    return {
      passed: true,
      is_ai_generated: false,
      ai_generated_score: maxAiScore,
      outcome: anyFailed ? "REVIEW_FALLBACK" : "AUTHENTIC",
      details: rawDetails,
    };
  } catch (err: any) {
    console.warn("[Sightengine Fallback]", err?.message || err);
    return {
      passed: true,
      is_ai_generated: false,
      ai_generated_score: 0,
      outcome: "REVIEW_FALLBACK",
    };
  }
}

/**
 * Stage 2: Product Identity & Visual Matching (OpenAI CLIP ViT-B/32)
 * Compares customer front image with the catalog product image.
 * Thresholds:
 *   >= MATCH_THRESHOLD (0.62) -> MATCH -> Product confirmed
 *   >= REVIEW_THRESHOLD (0.48) -> REVIEW -> Sent to human agent
 *   < REVIEW_THRESHOLD -> NOT_MATCH -> REJECTED_WRONG_PRODUCT
 */
async function checkProductMatchCLIP(
  customerFrontUrl: string,
  catalogImageUrl?: string | null
): Promise<{
  passed: boolean;
  similarity: number;
  outcome: "MATCH" | "REVIEW" | "REJECTED_WRONG_PRODUCT";
  match_threshold: number;
  review_threshold: number;
  stock_screenshot_suspected?: boolean;
}> {
  const matchThreshold = env.CLIP_MATCH_THRESHOLD;
  const reviewThreshold = env.CLIP_REVIEW_THRESHOLD;

  if (!catalogImageUrl) {
    return {
      passed: true,
      similarity: 0.55,
      outcome: "REVIEW",
      match_threshold: matchThreshold,
      review_threshold: reviewThreshold,
    };
  }

  try {
    const similarity = await compareProductMatch(customerFrontUrl, catalogImageUrl);
    if (similarity > 0.96) {
      return {
        passed: true,
        similarity,
        outcome: "REVIEW",
        match_threshold: matchThreshold,
        review_threshold: reviewThreshold,
        stock_screenshot_suspected: true,
      };
    }
    if (similarity >= matchThreshold) {
      return { passed: true, similarity, outcome: "MATCH", match_threshold: matchThreshold, review_threshold: reviewThreshold };
    } else if (similarity >= reviewThreshold) {
      return { passed: true, similarity, outcome: "REVIEW", match_threshold: matchThreshold, review_threshold: reviewThreshold };
    } else {
      return { passed: false, similarity, outcome: "REJECTED_WRONG_PRODUCT", match_threshold: matchThreshold, review_threshold: reviewThreshold };
    }
  } catch (err: any) {
    console.warn("[CLIP Match Fallback]", err?.message || err);
    return {
      passed: true,
      similarity: 0.55,
      outcome: "REVIEW",
      match_threshold: matchThreshold,
      review_threshold: reviewThreshold,
    };
  }
}

/**
 * Stage 3: Damage & Defect Verification (CLIP Zero-Shot)
 * If physical damage/scratch/defect is claimed, tests damage photo against defect prompts.
 * Rejection rule: If customer claims damage but photo shows a pristine, intact product, flag REJECTED_NO_DEFECT.
 */
async function checkDefectCLIP(
  damageImageUrl: string,
  claimedReason: string
): Promise<{
  passed: boolean;
  defect_score: number;
  pristine_score: number;
  outcome: "APPROVED" | "REJECTED_NO_DEFECT" | "SKIPPED_NOT_DAMAGE";
}> {
  const isDamageClaim = /damage|broken|scratch|crack|defect|torn|shattered/i.test(claimedReason);
  if (!isDamageClaim) {
    return { passed: true, defect_score: 0, pristine_score: 0, outcome: "SKIPPED_NOT_DAMAGE" };
  }

  const defectRes = await checkDefectZeroShot(damageImageUrl, claimedReason);
  if (!defectRes.has_defect && defectRes.pristine_score > 0.65) {
    return {
      passed: false,
      defect_score: defectRes.defect_score,
      pristine_score: defectRes.pristine_score,
      outcome: "REJECTED_NO_DEFECT",
    };
  }
  return {
    passed: true,
    defect_score: defectRes.defect_score,
    pristine_score: defectRes.pristine_score,
    outcome: "APPROVED",
  };
}

/**
 * Full Multi-Stage Image & Defect Pipeline:
 * 1. Authenticity check via Sightengine (genai)
 * 2. Product Identity match via OpenAI CLIP ViT-B/32
 * 3. Defect verification via CLIP Zero-Shot
 */
export async function runFullEvidencePipeline(params: {
  front_image_url: string;
  back_image_url: string;
  damage_image_url: string;
  unboxing_video_url?: string;
  claimed_reason: string;
  catalog_image_url?: string | null;
  expected_product_name: string;
  customer_id?: string;
  order_id?: string;
  delivered_at?: string | null;
  expected_model_number?: string | null;
  expected_barcode?: string | null;
}): Promise<ComprehensiveEvidenceResult> {
  const notes: string[] = [];
  const exifList: ExifMetadata[] = [];
  let exifPredatesDelivery = false;

  // Verify all 3 separate views exist
  if (!params.front_image_url || !params.back_image_url || !params.damage_image_url) {
    return {
      stage1_authenticity: { passed: false, is_ai_generated: false, ai_generated_score: 0, outcome: "AUTHENTIC" },
      stage2_product_match: { passed: false, similarity: 0, outcome: "REJECTED_WRONG_PRODUCT", match_threshold: 0.62, review_threshold: 0.48 },
      stage3_defect_check: { passed: false, defect_score: 0, pristine_score: 0, outcome: "REJECTED_NO_DEFECT" },
      final_decision: "REJECTED_MISSING_IMAGES",
      rejection_reason: "All 3 separate photos (front, back, and damage area) are required.",
      confidence_score: 0,
      routing_decision: "REJECTED",
      routing_reason: "Missing mandatory evidence photos.",
      notes: ["Missing mandatory photos."],
    };
  }

  // Reject duplicate URLs submitted across multiple slots
  if (
    params.front_image_url === params.back_image_url ||
    params.front_image_url === params.damage_image_url ||
    params.back_image_url === params.damage_image_url
  ) {
    return {
      stage1_authenticity: { passed: false, is_ai_generated: false, ai_generated_score: 0, outcome: "AUTHENTIC" },
      stage2_product_match: { passed: false, similarity: 0, outcome: "REJECTED_WRONG_PRODUCT", match_threshold: 0.62, review_threshold: 0.48 },
      stage3_defect_check: { passed: false, defect_score: 0, pristine_score: 0, outcome: "REJECTED_NO_DEFECT" },
      final_decision: "REJECTED_DUPLICATE_IMAGES",
      rejection_reason: "Duplicate photos detected. Please upload 3 distinct angles (front, back, and damaged area).",
      confidence_score: 0,
      routing_decision: "REJECTED",
      routing_reason: "Duplicate photos submitted across slots.",
      notes: ["Rejected: duplicate image URLs detected."],
    };
  }

  // 0. Server-side buffer quality (blur/resolution), EXIF timestamp, and cross-case duplicate hash checks
  let exifDeviceMismatch = false;
  const slotEntries: Array<{ slot: string; target: string }> = [
    { slot: "front", target: params.front_image_url },
    { slot: "back", target: params.back_image_url },
    { slot: "damage", target: params.damage_image_url },
  ];
  for (const entry of slotEntries) {
    if (!/^https?:\/\//i.test(entry.target) && !/^data:/i.test(entry.target)) {
      try {
        const buf = await fs.readFile(entry.target);
        const bufQ = checkImageBufferQuality(buf);
        if (!bufQ.ok) {
          return {
            stage1_authenticity: { passed: false, is_ai_generated: false, ai_generated_score: 0, outcome: "AUTHENTIC" },
            stage2_product_match: { passed: false, similarity: 0, outcome: "REJECTED_WRONG_PRODUCT", match_threshold: 0.62, review_threshold: 0.48 },
            stage3_defect_check: { passed: false, defect_score: 0, pristine_score: 0, outcome: "REJECTED_NO_DEFECT" },
            final_decision: "REJECTED_BLURRY_IMAGES",
            rejection_reason: bufQ.reason,
            confidence_score: 0,
            routing_decision: "REJECTED",
            routing_reason: bufQ.reason,
            notes: [`Rejected (${entry.slot}): ${bufQ.reason}`],
          };
        }
        const exif = extractJpegExif(buf);
        exifList.push(exif);
        if (exif.capturedAt && params.delivered_at) {
          const capMs = new Date(exif.capturedAt).getTime();
          const delMs = new Date(params.delivered_at).getTime();
          if (!Number.isNaN(capMs) && !Number.isNaN(delMs) && capMs < delMs - 3_600_000) {
            exifPredatesDelivery = true;
            notes.push(`EXIF timestamp (${exif.capturedAt}) on ${entry.slot} photo predates order delivery (${params.delivered_at}).`);
          }
        }
        if (params.customer_id) {
          const dup = await checkAndRecordEvidenceHash({
            customerId: params.customer_id,
            orderId: params.order_id,
            sha256: computeSha256(buf),
            fingerprint: computeVisualFingerprint(buf),
            slot: entry.slot,
          });
          if (dup.duplicate) {
            return {
              stage1_authenticity: { passed: false, is_ai_generated: false, ai_generated_score: 0, outcome: "AUTHENTIC" },
              stage2_product_match: { passed: false, similarity: 0, outcome: "REJECTED_WRONG_PRODUCT", match_threshold: 0.62, review_threshold: 0.48 },
              stage3_defect_check: { passed: false, defect_score: 0, pristine_score: 0, outcome: "REJECTED_NO_DEFECT" },
              final_decision: "REJECTED_DUPLICATE_IMAGES",
              rejection_reason: `This ${entry.slot} photo was already used in a previous return request${dup.priorOrderId ? ` (${dup.priorOrderId})` : ""}. Please take and upload fresh photos.`,
              confidence_score: 0,
              routing_decision: "REJECTED",
              routing_reason: "Cross-case duplicate photo hash detected.",
              exif_metadata: exifList,
              notes: [`Rejected: ${entry.slot} photo matches hash from prior order ${dup.priorOrderId || "unknown"}.`],
            };
          }
        }
      } catch {
        // ignore unreadable local path; downstream stages will handle
      }
    }
  }

  const deviceSet = new Set(
    exifList
      .map((e) => [e.cameraMake, e.cameraModel].filter(Boolean).join(" ").trim())
      .filter(Boolean)
  );
  if (deviceSet.size > 1) {
    exifDeviceMismatch = true;
    notes.push(`Mismatched camera devices detected across evidence photos (${[...deviceSet].join(" vs ")}).`);
  }
  if (exifList.length === 3 && exifList.every((e) => !e.hasExif)) {
    notes.push("All submitted photos lack camera EXIF metadata (possible screenshots or stripped metadata).");
  }

  // Run Stage 1 (Sightengine parallel) + Stage 2 (CLIP) + Gemini Vision (blur, OCR, defect summary) concurrently
  const [stage1, stage2, geminiSummary] = await Promise.all([
    checkAuthenticitySightengine([params.front_image_url, params.back_image_url, params.damage_image_url]),
    checkProductMatchCLIP(params.front_image_url, params.catalog_image_url),
    analyzeEvidenceWithGemini({
      front_image_url: params.front_image_url,
      back_image_url: params.back_image_url,
      damage_image_url: params.damage_image_url,
      claimed_reason: params.claimed_reason,
      expected_product_name: params.expected_product_name,
      expected_model_number: params.expected_model_number,
      expected_barcode: params.expected_barcode,
    }),
  ]);

  if (geminiSummary?.is_blurry) {
    const blurMsg = geminiSummary.blur_reason
      ? `The uploaded photo is blurry (${geminiSummary.blur_reason}). Please upload a clearer, sharper photo.`
      : "The uploaded photo is blurry or out of focus. Please upload a clearer, sharper photo.";
    return {
      stage1_authenticity: stage1,
      stage2_product_match: stage2,
      stage3_defect_check: { passed: false, defect_score: 0, pristine_score: 0, outcome: "REJECTED_NO_DEFECT" },
      final_decision: "REJECTED_BLURRY_IMAGES",
      rejection_reason: blurMsg,
      confidence_score: 0,
      routing_decision: "REJECTED",
      routing_reason: blurMsg,
      ai_defect_summary: geminiSummary,
      exif_metadata: exifList,
      notes: [`Rejected: ${blurMsg}`],
    };
  }

  if (!stage1.passed) {
    return {
      stage1_authenticity: stage1,
      stage2_product_match: stage2,
      stage3_defect_check: { passed: false, defect_score: 0, pristine_score: 0, outcome: "REJECTED_NO_DEFECT" },
      final_decision: "REJECTED_AI_IMAGE",
      rejection_reason: "Authentic camera photo required. The submitted photo was detected as AI-generated.",
      ai_defect_summary: geminiSummary,
      exif_metadata: exifList,
      notes: ["Rejected at Stage 1: AI-generated image detected."],
    };
  }
  notes.push(
    stage1.outcome === "REVIEW_FALLBACK"
      ? "Stage 1 Fallback: Sightengine unavailable, routed for manual review."
      : "Stage 1 Passed: Authentic camera photo confirmed."
  );

  if (stage2.outcome === "REJECTED_WRONG_PRODUCT") {
    return {
      stage1_authenticity: stage1,
      stage2_product_match: stage2,
      stage3_defect_check: { passed: false, defect_score: 0, pristine_score: 0, outcome: "REJECTED_NO_DEFECT" },
      final_decision: "REJECTED_WRONG_PRODUCT",
      rejection_reason: `Product mismatch: The uploaded item does not match the catalog product (${stage2.similarity.toFixed(2)} similarity).`,
      ai_defect_summary: geminiSummary,
      exif_metadata: exifList,
      notes: ["Rejected at Stage 2: Product visual mismatch against catalog."],
    };
  }
  if (stage2.stock_screenshot_suspected) {
    notes.push(`Stage 2 Warning: Photo closely matches catalog listing (${stage2.similarity.toFixed(2)}); manual review flagged.`);
  } else {
    notes.push(`Stage 2: Product match evaluated as ${stage2.outcome} (similarity: ${stage2.similarity.toFixed(2)}).`);
  }

  if (geminiSummary?.extracted_model_or_serial) {
    notes.push(
      `Back-view OCR detected "${geminiSummary.extracted_model_or_serial}"${
        geminiSummary.matches_expected_variant === false ? " (mismatch with catalog variant!)" : ""
      }.`
    );
  }

  // 3. Stage 3: Defect & Damage Check (with graceful fallback)
  let stage3: ComprehensiveEvidenceResult["stage3_defect_check"];
  try {
    stage3 = await checkDefectCLIP(params.damage_image_url, params.claimed_reason);
  } catch (err: any) {
    console.warn("[CLIP Defect Fallback]", err?.message || err);
    stage3 = { passed: true, defect_score: 0.5, pristine_score: 0.3, outcome: "APPROVED" };
    notes.push("Stage 3 Fallback: CLIP defect check unavailable; using Gemini Vision / manual review.");
  }
  if (!stage3.passed && !geminiSummary?.defect_detected) {
    return {
      stage1_authenticity: stage1,
      stage2_product_match: stage2,
      stage3_defect_check: stage3,
      final_decision: "REJECTED_NO_DEFECT",
      rejection_reason: "Claimed damage not detected: Photo shows an undamaged/pristine item.",
      ai_defect_summary: geminiSummary,
      exif_metadata: exifList,
      notes: ["Rejected at Stage 3: No visible physical damage found in photo."],
    };
  }
  notes.push(`Stage 3: Defect verified (${stage3.outcome}).`);

  if (params.unboxing_video_url) {
    notes.push("Unboxing video provided.");
  } else {
    notes.push("Unboxing video not provided.");
  }

  const authScore = Math.max(0, Math.min(1, 1 - Number(stage1.ai_generated_score || 0)));
  const matchScore = Math.max(0, Math.min(1, Number(stage2.similarity || 0)));
  const defectScore = stage3.outcome === "SKIPPED_NOT_DAMAGE" ? 0.85 : Math.max(0, Math.min(1, Number(stage3.defect_score || 0)));
  const confidenceScore = Math.round((authScore * 0.35 + matchScore * 0.4 + defectScore * 0.25) * 100);

  const needsManualReview =
    stage1.outcome === "REVIEW_FALLBACK" ||
    stage2.outcome === "REVIEW" ||
    Boolean(stage2.stock_screenshot_suspected) ||
    exifPredatesDelivery ||
    exifDeviceMismatch ||
    geminiSummary?.matches_expected_variant === false ||
    confidenceScore < 65;

  const finalDecision = needsManualReview ? "REVIEW" : "APPROVED";
  const routingDecision = finalDecision === "APPROVED" ? "AUTO_APPROVE" : "MANUAL_REVIEW";
  const routingReason =
    finalDecision === "APPROVED"
      ? `High verification confidence (${confidenceScore}/100): authentic photo, catalog match, and defect verified.`
      : `Routed to QC/manual review (${confidenceScore}/100): ${notes.slice(-2).join(" ")}`;

  return {
    stage1_authenticity: stage1,
    stage2_product_match: stage2,
    stage3_defect_check: stage3,
    final_decision: finalDecision,
    confidence_score: confidenceScore,
    routing_decision: routingDecision,
    routing_reason: routingReason,
    ai_defect_summary: geminiSummary,
    exif_metadata: exifList,
    notes,
  };
}

/**
 * Assesses customer fraud risk using the live customer statistics from the database.
 */
export async function evaluateCustomerFraudRisk(customerId: string): Promise<CustomerFraudAssessment> {
  const customer = await one(
    "select customer_id, loyalty, risk_profile, return_statistics from customers where customer_id=$1",
    [customerId]
  );
  if (!customer) {
    return {
      customer_id: customerId,
      loyalty_tier: "UNKNOWN",
      total_orders: 0,
      total_returns: 0,
      total_refunds: 0,
      total_replacements: 0,
      return_rate_percent: 0,
      refund_rate_percent: 0,
      risk_level: "HIGH",
      workflow_tier: "HIGH_RISK",
      risk_score: 90,
      fraud_flag: true,
      requires_manual_review: true,
      reasons: ["Customer record not found."],
    };
  }

  const loyalty = customer.loyalty ?? {};
  const risk = customer.risk_profile ?? {};
  const stats = customer.return_statistics ?? {};

  const tier: string = String(loyalty.tier || "BRONZE").toUpperCase();
  const totalOrders: number = Number(stats.total_orders || 0);
  const totalReturns: number = Number(stats.total_returns || 0);
  const totalRefunds: number = Number(stats.total_refunds || 0);
  const totalReplacements: number = Number(stats.total_replacements || 0);

  const returnRate = totalOrders > 0 ? (totalReturns / totalOrders) * 100 : totalReturns > 0 ? 100 : 0;
  const refundRate = totalOrders > 0 ? (totalRefunds / totalOrders) * 100 : totalRefunds > 0 ? 100 : 0;

  const reasons: string[] = [];
  let calculatedScore: number = Number(risk.risk_score || 20);

  if (returnRate > 40 && totalOrders >= 3) {
    calculatedScore += 30;
    reasons.push(`High return rate of ${returnRate.toFixed(1)}% (${totalReturns}/${totalOrders} orders).`);
  }

  if (totalRefunds >= 3 && totalRefunds > totalReplacements * 2) {
    calculatedScore += 20;
    reasons.push(`Frequent refund requests (${totalRefunds} refunds vs ${totalReplacements} replacements).`);
  }

  if (tier === "BRONZE" && (totalReturns + totalRefunds >= 2) && totalOrders <= 3) {
    calculatedScore += 25;
    reasons.push("Bronze tier new account with multiple return claims.");
  }

  // Behavioral & velocity anomaly scoring from live order/return history
  const [recentOrders, recentReturns] = await Promise.all([
    q<{ order_id: string; total_amount: number; delivered_at: string | null }>(
      "select order_id, total_amount, delivered_at from orders where customer_id=$1 order by delivered_at desc nulls last limit 25",
      [customerId]
    ).catch(() => []),
    q<{ order_id: string; return_reason: string | null; created_at: string }>(
      "select order_id, return_reason, created_at from return_requests where customer_id=$1 order by created_at desc limit 25",
      [customerId]
    ).catch(() => []),
  ]);

  if (recentOrders.length > 0 && recentReturns.length > 0) {
    const orderById = new Map(recentOrders.map((o) => [o.order_id, o]));
    const avgOrderVal = recentOrders.reduce((s, o) => s + Number(o.total_amount || 0), 0) / recentOrders.length;
    const returnedVals = recentReturns.map((r) => Number(orderById.get(r.order_id)?.total_amount || 0)).filter((v) => v > 0);
    const avgReturnedVal = returnedVals.length ? returnedVals.reduce((s, v) => s + v, 0) / returnedVals.length : 0;

    if (avgReturnedVal >= 5000 || (avgOrderVal > 0 && avgReturnedVal >= avgOrderVal * 1.5 && recentReturns.length >= 2)) {
      calculatedScore += 15;
      reasons.push(`High-value item targeting detected (avg returned value ${Math.round(avgReturnedVal)}).`);
    }

    const damageOrMissingCount = recentReturns.filter((r) =>
      /DAMAGED|DEFECTIVE|MISSING_PARTS|NOT_RECEIVED/i.test(String(r.return_reason || ""))
    ).length;
    if (damageOrMissingCount >= 2) {
      calculatedScore += 15;
      reasons.push(`Repeated damage/missing-item claims (${damageOrMissingCount} recent claims).`);
    }

    const nowMs = Date.now();
    const rapidSpikeCount = recentReturns.filter((r) => {
      const o = orderById.get(r.order_id);
      const createdMs = new Date(r.created_at).getTime();
      const recent14d = !Number.isNaN(createdMs) && nowMs - createdMs <= 14 * 86_400_000;
      const within24hOfDelivery =
        o?.delivered_at && !Number.isNaN(createdMs) && createdMs - new Date(o.delivered_at).getTime() <= 86_400_000;
      return recent14d && within24hOfDelivery;
    }).length;
    if (rapidSpikeCount >= 2) {
      calculatedScore += 20;
      reasons.push(`Rapid post-delivery return velocity spike (${rapidSpikeCount} returns within 24h of delivery in 14d).`);
    }
  }

  const qcRejections = Number(risk.qc_rejections || 0);
  if (qcRejections > 0) {
    calculatedScore += qcRejections * 25;
    reasons.push(`Prior QC fraud/rejection history (${qcRejections} rejected return(s)).`);
  }

  if (tier === "PLATINUM" || tier === "GOLD") {
    calculatedScore = Math.max(0, calculatedScore - 20);
  }

  calculatedScore = Math.max(0, Math.min(100, calculatedScore));
  const fraudFlag = risk.fraud_flag === true || calculatedScore >= 70;
  const riskLevel: "LOW" | "MEDIUM" | "HIGH" = calculatedScore >= 70 ? "HIGH" : calculatedScore >= 40 ? "MEDIUM" : "LOW";
  const workflowTier: "LOW_RISK" | "MEDIUM_RISK" | "HIGH_RISK" =
    riskLevel === "HIGH" ? "HIGH_RISK" : riskLevel === "MEDIUM" ? "MEDIUM_RISK" : "LOW_RISK";
  const requiresManualReview = fraudFlag || riskLevel === "HIGH";

  return {
    customer_id: customerId,
    loyalty_tier: tier,
    total_orders: totalOrders,
    total_returns: totalReturns,
    total_refunds: totalRefunds,
    total_replacements: totalReplacements,
    return_rate_percent: Math.round(returnRate),
    refund_rate_percent: Math.round(refundRate),
    risk_level: riskLevel,
    workflow_tier: workflowTier,
    risk_score: calculatedScore,
    fraud_flag: fraudFlag,
    requires_manual_review: requiresManualReview,
    reasons,
  };
}

/**
 * Closed-loop fraud learning: feeds QC rejection outcomes (e.g. empty box, wrong item, tampering)
 * back into customers.risk_profile so repeat offenders are automatically flagged on future requests.
 */
export async function recordQcFraudOutcome(params: {
  customerId: string;
  caseId: string;
  outcome: "Approved" | "Rejected";
  reason?: string | null;
}): Promise<void> {
  if (params.outcome !== "Rejected" || !params.customerId) return;
  try {
    const cust = await one<{ risk_profile: any }>("select risk_profile from customers where customer_id=$1", [params.customerId]);
    if (!cust) return;
    const prev = cust.risk_profile ?? {};
    const prevRejections = Number(prev.qc_rejections || 0);
    const nextRejections = prevRejections + 1;
    const nextScore = Math.min(100, Number(prev.risk_score || 20) + 25);
    const updatedProfile = {
      ...prev,
      qc_rejections: nextRejections,
      risk_score: nextScore,
      risk_level: nextScore >= 70 ? "HIGH" : nextScore >= 40 ? "MEDIUM" : "LOW",
      fraud_flag: true,
      last_qc_rejection_case: params.caseId,
      last_qc_rejection_reason: params.reason || "QC inspection rejected",
      last_qc_rejection_at: new Date().toISOString(),
    };
    await q("update customers set risk_profile = $1::jsonb where customer_id = $2", [
      JSON.stringify(updatedProfile),
      params.customerId,
    ]);
  } catch (err) {
    console.warn("[fraud] recordQcFraudOutcome failed:", err);
  }
}
