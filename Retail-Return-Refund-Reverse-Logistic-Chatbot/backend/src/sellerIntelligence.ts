import { HumanMessage, SystemMessage } from "@langchain/core/messages";
import { z } from "zod";
import { createChatModel } from "./llm";

export type SellerAiDisposition = {
  recommendedAction: "RESTOCK" | "RTV_PICKUP" | "LIQUIDATE";
  netRecoveryUsd: number;
  resalePct: number;
  rationale: string;
  safeForBulkAutoApply: boolean;
};

export type SellerDisputeCopilot = {
  flagged: boolean;
  severity: "HIGH" | "MEDIUM" | "NONE";
  signals: string[];
  suggestedReason: string;
  suggestedNotes: string;
};

/**
 * #1 AI Net-Recovery Disposition Optimizer
 * Computes expected net recovery across RESTOCK, RTV_PICKUP, and LIQUIDATE.
 */
export function computeNetRecoveryRecommendation(item: {
  orderAmount: number;
  category?: string | null;
  returnReason?: string | null;
  qcOutcome?: string | null;
  qcRemarks?: string | null;
  dbDisposition?: string | null;
  sellerDisposition?: string | null;
  disputeStatus?: string | null;
  riskProfile?: any;
  aiDefectSummary?: any;
}): SellerAiDisposition {
  const amt = Math.max(0, Number(item.orderAmount || 0));
  const cat = String(item.category || "").toLowerCase();
  const reason = String(item.returnReason || "").toUpperCase();
  const remarks = String(item.qcRemarks || "").toLowerCase();
  const riskScore = Number(item.riskProfile?.risk_score ?? 20);
  const ai = item.aiDefectSummary || null;

  const isPerishable = /grocery|beauty|food|cosmetic|perishable/.test(cat);
  const isNonDamage = /SIZE_ISSUE|NOT_AS_EXPECTED|WRONG_ITEM|CHANGED_MIND/.test(reason);
  const severeDamage =
    /shattered|broken|burnt|liquid|missing parts|unusable|tamper/.test(remarks) ||
    /DAMAGED_IN_TRANSIT|DEFECTIVE/.test(reason) && ai?.defect_detected === true;

  // Estimated handling/shipping costs
  const reverseShipCost = Math.min(18, Math.max(5, Math.round(amt * 0.08 * 100) / 100));
  const qcRestockFee = 4;

  const restockNet = isPerishable || severeDamage
    ? -999
    : Math.max(0, Math.round((amt * (isNonDamage ? 0.92 : 0.78) - qcRestockFee) * 100) / 100);
  const rtvNet = Math.max(0, Math.round((amt * 0.65 - reverseShipCost) * 100) / 100);
  const liquidateNet = Math.max(0, Math.round((amt * (isPerishable ? 0.1 : 0.25)) * 100) / 100);

  let recommendedAction: "RESTOCK" | "RTV_PICKUP" | "LIQUIDATE" = "RTV_PICKUP";
  let netRecoveryUsd = rtvNet;
  let resalePct = 65;
  let rationale = "";

  if (isPerishable) {
    recommendedAction = "LIQUIDATE";
    netRecoveryUsd = liquidateNet;
    resalePct = 10;
    rationale = `Perishable/hygiene category (${item.category || "Restricted"}) — cannot restock; salvage/liquidate minimizes reverse-shipping loss.`;
  } else if (item.qcOutcome === "Rejected") {
    recommendedAction = "RTV_PICKUP";
    netRecoveryUsd = rtvNet;
    resalePct = 65;
    rationale = "QC rejected claim — route back to seller (RTV) or open a dispute before issuing credit.";
  } else if (restockNet >= rtvNet && restockNet >= liquidateNet && !severeDamage) {
    recommendedAction = "RESTOCK";
    netRecoveryUsd = restockNet;
    resalePct = isNonDamage ? 92 : 78;
    rationale = isNonDamage
      ? `Non-damage return (${item.returnReason || "fit/preference"}) — direct warehouse restock recovers ~${resalePct}% ($${restockNet.toFixed(2)}) and saves $${reverseShipCost.toFixed(2)} RTV shipping.`
      : `Resalable unit — restock recovers ~$${restockNet.toFixed(2)} net vs $${rtvNet.toFixed(2)} for RTV pickup.`;
  } else if (amt > 0 && amt <= 25 && severeDamage) {
    recommendedAction = "LIQUIDATE";
    netRecoveryUsd = liquidateNet;
    resalePct = 25;
    rationale = `Low-value damaged unit ($${amt.toFixed(2)}) — reverse logistics shipping ($${reverseShipCost.toFixed(2)}) exceeds recovery; liquidate locally.`;
  } else {
    recommendedAction = "RTV_PICKUP";
    netRecoveryUsd = rtvNet;
    resalePct = 65;
    rationale = `Reported defect/damage requires vendor inspection or refurbishment — schedule RTV pickup (~$${rtvNet.toFixed(2)} net recovery).`;
  }

  const alreadyHandled = Boolean(item.sellerDisposition);
  const safeForBulkAutoApply =
    !alreadyHandled &&
    recommendedAction === "RESTOCK" &&
    item.qcOutcome !== "Rejected" &&
    item.disputeStatus !== "OPEN" &&
    riskScore < 70 &&
    !severeDamage;

  return {
    recommendedAction,
    netRecoveryUsd,
    resalePct,
    rationale,
    safeForBulkAutoApply,
  };
}

/**
 * #2 AI Dispute & Return-Fraud Copilot
 * Aggregates risk profile, QC flags, image authenticity, and AI variant checks.
 */
export function evaluateDisputeSignals(item: {
  caseId: string;
  productName: string;
  returnReason?: string | null;
  qcOutcome?: string | null;
  qcRemarks?: string | null;
  imageValidationResult?: string | null;
  riskProfile?: any;
  aiDefectSummary?: any;
}): SellerDisputeCopilot {
  const signals: string[] = [];
  const risk = item.riskProfile || {};
  const riskScore = Number(risk.risk_score ?? 20);
  const val = String(item.imageValidationResult || "");
  const remarks = String(item.qcRemarks || "");
  const ai = item.aiDefectSummary || null;

  if (riskScore >= 70 || risk.fraud_flag) {
    signals.push(`High-risk buyer profile (risk score ${riskScore}/100${risk.qc_rejections ? `, ${risk.qc_rejections} prior QC rejections` : ""}).`);
  }
  if (/mismatch|wrong_product|rejected_wrong_product/i.test(val) || /mismatch|wrong item|empty box|swapped/i.test(remarks)) {
    signals.push("Product mismatch / wrong or swapped item flagged in image or QC review.");
  }
  if (/ai_image|rejected_ai_image|tamper/i.test(val) || /tamper|customer-induced/i.test(remarks)) {
    signals.push("Potential AI-generated evidence or customer-induced tampering detected.");
  }
  if (ai?.matches_expected_variant === false) {
    signals.push("Back-label OCR / variant check did not match catalog SKU.");
  }
  if (item.qcOutcome === "Rejected") {
    signals.push(`Physical QC rejected return (${remarks || "failed verification"}).`);
  }

  const severity: "HIGH" | "MEDIUM" | "NONE" =
    signals.length >= 2 || (signals.length === 1 && (riskScore >= 70 || item.qcOutcome === "Rejected"))
      ? "HIGH"
      : signals.length === 1
        ? "MEDIUM"
        : "NONE";

  const suggestedReason =
    /empty box|mismatch|wrong|swapped/i.test(signals.join(" "))
      ? "Swapped / Empty Box Received"
      : /tamper|customer-induced|ai/i.test(signals.join(" "))
        ? "Customer-Induced Physical Damage"
        : /serial|ocr|variant/i.test(signals.join(" "))
          ? "Serial / IMEI Mismatch on RTV"
          : "Missing Accessories / Packaging";

  const suggestedNotes = signals.length
    ? `AI Dispute Copilot flagged ${item.caseId} (${item.productName}): ${signals.join(" ")} Requesting admin escalation and payout hold pending RTV inspection.`
    : `Disputing return ${item.caseId} (${item.productName}) for manual admin review.`;

  return {
    flagged: signals.length > 0,
    severity,
    signals,
    suggestedReason,
    suggestedNotes,
  };
}

/**
 * #4 Gemini SKU Root-Cause & Listing-Fix Generator (with deterministic fallback)
 */
export async function generateGeminiSkuInsights(params: {
  vendorLabel: string;
  kpis: { totalOrders: number; totalReturns: number; returnRatePercent: number; netRefundImpact: number };
  skus: Array<{ productId: string; productName: string; category: string; returnCount: number; topReason: string; sampleRemarks: string[] }>;
}): Promise<{
  source: "llm" | "heuristic";
  executiveSummary: string;
  skuRecommendations: Array<{
    productId: string;
    productName: string;
    rootCause: string;
    listingFix: string;
    packagingFix: string;
    estimatedMonthlySavingsUsd: number;
  }>;
}> {
  const heuristic = () => ({
    source: "heuristic" as const,
    executiveSummary: `${params.vendorLabel} currently has ${params.kpis.totalReturns} return(s) across ${params.kpis.totalOrders} orders (${params.kpis.returnRatePercent}% return rate). Focusing on packaging reinforcement and clearer listing specs for top returned SKUs can cut avoidable returns.`,
    skuRecommendations: params.skus.map((s) => ({
      productId: s.productId,
      productName: s.productName,
      rootCause: `Primary return driver is ${s.topReason}${s.sampleRemarks[0] ? ` (${s.sampleRemarks[0]})` : ""}.`,
      listingFix: /SIZE|FIT|EXPECT/i.test(s.topReason)
        ? "Add exact dimensions, compatibility table, and high-res lifestyle photos."
        : "Highlight key specs, warranty coverage, and setup checklist in bullet #1.",
      packagingFix: /DAMAG|DEFECT/i.test(s.topReason)
        ? "Upgrade inner cushioning/corner guards and add pre-ship seal QC check."
        : "Include tamper-evident outer seal and 'Check compatibility before opening' insert.",
      estimatedMonthlySavingsUsd: Math.max(25, s.returnCount * 35),
    })),
  });

  if (!params.skus.length) return heuristic();

  try {
    const model = createChatModel().withStructuredOutput(
      z.object({
        executiveSummary: z.string(),
        skuRecommendations: z.array(
          z.object({
            productId: z.string(),
            productName: z.string(),
            rootCause: z.string(),
            listingFix: z.string(),
            packagingFix: z.string(),
            estimatedMonthlySavingsUsd: z.number(),
          })
        ),
      })
    );

    const prompt = `Analyze returns for seller "${params.vendorLabel}" (${params.kpis.totalReturns} returns / ${params.kpis.totalOrders} orders, ${params.kpis.returnRatePercent}% rate, $${params.kpis.netRefundImpact.toFixed(2)} refund impact).\nSKUs:\n${JSON.stringify(params.skus, null, 2)}\nProvide a crisp executiveSummary and concrete rootCause, listingFix, packagingFix, and realistic estimatedMonthlySavingsUsd for each SKU.`;

    const res = await Promise.race([
      model.invoke([
        new SystemMessage("You are a senior e-commerce reverse-logistics & catalog quality AI advisor. Be specific and concise."),
        new HumanMessage(prompt),
      ]),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 9000)),
    ]);

    if (res && Array.isArray(res.skuRecommendations) && res.skuRecommendations.length > 0) {
      return {
        source: "llm",
        executiveSummary: res.executiveSummary,
        skuRecommendations: res.skuRecommendations,
      };
    }
  } catch {
    // fallback cleanly to heuristic
  }
  return heuristic();
}

/**
 * #3 Seller AI Copilot Chat
 */
export async function answerSellerCopilotQuestion(params: {
  question: string;
  history: Array<{ role: "user" | "assistant"; text: string }>;
  context: unknown;
}): Promise<{ answer: string; source: "llm" | "fallback" }> {
  try {
    const model = createChatModel();
    const msgs = [
      new SystemMessage(
        `You are the embedded Seller AI Copilot inside an enterprise Refund & Reverse Logistics portal.
Answer strictly using the SELLER_DATA JSON provided below. Cite exact Case IDs, SKUs, amounts, and QC/dispute signals when relevant. Be concise, actionable, and use bullet points. Do not invent orders or cases not in SELLER_DATA.

SELLER_DATA:
${JSON.stringify(params.context)}`
      ),
      ...params.history.slice(-6).map((h) =>
        h.role === "user" ? new HumanMessage(h.text) : new SystemMessage(h.text)
      ),
      new HumanMessage(params.question),
    ];

    const res = await Promise.race([
      model.invoke(msgs),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 12000)),
    ]);

    const content = typeof res?.content === "string"
      ? res.content
      : Array.isArray(res?.content)
        ? res.content.map((c: any) => c?.text || "").join("")
        : "";
    if (content.trim()) {
      return { answer: content.trim(), source: "llm" };
    }
  } catch {
    // fallback below
  }

  const ctx = params.context as any;
  const k = ctx?.kpis || {};
  const top = ctx?.topSkus?.[0];
  return {
    source: "fallback",
    answer: `Based on your current seller metrics (${k.totalReturns ?? 0} returns across ${k.totalOrders ?? 0} orders, ${k.returnRatePercent ?? 0}% return rate, $${Number(k.netRefundImpact ?? 0).toFixed(2)} refund impact):${top ? `\n- **Top Returned SKU:** ${top.productName} (${top.productId}) — ${top.returnCount} return(s), primary reason: ${top.topReason}.` : ""}\n- **Action Queue:** ${k.actionRequiredCount ?? 0} case(s) awaiting disposition or replacement dispatch, and ${k.autoRestockCount ?? 0} safe auto-restock candidate(s).`,
  };
}
