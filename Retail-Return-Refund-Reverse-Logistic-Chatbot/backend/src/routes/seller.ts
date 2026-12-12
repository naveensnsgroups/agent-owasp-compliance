import { Router } from "express";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { ensureSellerSchema, one, q } from "../db";
import { requireRole, type User } from "../http";
import { publishCustomerLiveUpdateByCase } from "../liveUpdates";
import { compareProductMatch } from "../productMatchService";
import {
  answerSellerCopilotQuestion,
  computeNetRecoveryRecommendation,
  evaluateDisputeSignals,
  generateGeminiSkuInsights,
} from "../sellerIntelligence";

function resolveVendorScope(user: User, requested?: unknown): string | null {
  if (user.vendorId) return user.vendorId;
  if (typeof requested === "string" && requested.trim() && requested.trim().toUpperCase() !== "ALL") {
    return requested.trim();
  }
  return null;
}

async function toBrowserImageUrl(imgPathOrUrl?: string | null): Promise<string | null> {
  if (!imgPathOrUrl || typeof imgPathOrUrl !== "string") return null;
  if (/^(?:data:image\/|https?:\/\/)/i.test(imgPathOrUrl)) return imgPathOrUrl;
  try {
    const buf = await fs.readFile(path.resolve(imgPathOrUrl));
    const ext = path.extname(imgPathOrUrl).toLowerCase().replace(".", "") || "jpeg";
    const mime = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
    return `data:${mime};base64,${buf.toString("base64")}`;
  } catch {
    return null;
  }
}

async function verifyCaseVendorAccess(
  caseId: string,
  scopedVendorId: string | null
): Promise<
  | { error: string; status: 403 | 404 }
  | {
      row: {
        case_id: string;
        order_id: string;
        customer_id: string;
        product_id: string;
        product_name: string;
        vendor_id: string | null;
      };
    }
> {
  const row = await one<{
    case_id: string;
    order_id: string;
    customer_id: string;
    product_id: string;
    product_name: string;
    vendor_id: string | null;
  }>(
    `select r.case_id, r.order_id, r.customer_id,
            coalesce(r.product_id, o.product_id) as product_id,
            coalesce(p.product_name, r.product_name) as product_name,
            coalesce(p.vendor_id, o.seller_id) as vendor_id
       from return_requests r
       left join orders o on o.order_id = r.order_id
       left join products p on p.product_id = coalesce(r.product_id, o.product_id)
      where r.case_id = $1
      limit 1`,
    [caseId]
  );
  if (!row) return { error: "Return case not found.", status: 404 as const };
  if (scopedVendorId && row.vendor_id !== scopedVendorId) {
    return { error: "Forbidden: case belongs to another seller.", status: 403 as const };
  }
  return { row };
}

export function sellerRouter() {
  const router = Router();
  router.use(requireRole("seller"));
  router.use(async (_req, _res, next) => {
    await ensureSellerSchema();
    next();
  });

  router.get("/overview", async (req, res) => {
    const user = res.locals.user as User;
    const vendorId = resolveVendorScope(user, req.query.vendorId);

    const [vendors, returnRows, replacementRows, refundRows, orderStats, policyRows, policyRequests] =
      await Promise.all([
        q<{
          vendorId: string;
          vendorCode: string;
          vendorName: string;
          city: string | null;
          state: string | null;
          returnSupported: boolean;
          replacementSupported: boolean;
          warrantySupported: boolean;
          orderCount: number;
          returnCount: number;
        }>(
          `select v.vendor_id as "vendorId",
                  v.vendor_code as "vendorCode",
                  v.vendor_name as "vendorName",
                  v.city, v.state,
                  coalesce(v.return_supported, true) as "returnSupported",
                  coalesce(v.replacement_supported, true) as "replacementSupported",
                  coalesce(v.warranty_supported, false) as "warrantySupported",
                  count(distinct o.order_id)::int as "orderCount",
                  count(distinct rr.case_id)::int as "returnCount"
             from vendors v
             left join products p on p.vendor_id = v.vendor_id
             left join orders o on o.product_id = p.product_id or o.seller_id = v.vendor_id
             left join return_requests rr on rr.order_id = o.order_id
            where ($1::text is null or v.vendor_id = $1)
            group by v.vendor_id, v.vendor_code, v.vendor_name, v.city, v.state,
                     v.return_supported, v.replacement_supported, v.warranty_supported
            order by count(distinct rr.case_id) desc, v.vendor_name asc`,
          [user.vendorId ?? null]
        ),
        q<any>(
          `select r.case_id as "caseId",
                  r.order_id as "orderId",
                  coalesce(r.product_id, o.product_id) as "productId",
                  coalesce(p.product_name, r.product_name) as "productName",
                  p.category,
                  p.image_url as "productImage",
                  coalesce(p.vendor_id, o.seller_id) as "vendorId",
                  v.vendor_name as "vendorName",
                  c.full_name as "customerName",
                  c.risk_profile as "riskProfile",
                  coalesce(o.total_amount, 0)::float8 as "orderAmount",
                  r.return_reason as "returnReason",
                  r.return_status as "returnStatus",
                  r.pickup_status as "pickupStatus",
                  r.replacement_requested as "replacementRequested",
                  r.disposition as "dbDisposition",
                  r.disposition_status as "dbDispositionStatus",
                  r.ai_defect_summary as "aiDefectSummary",
                  r.created_at as "createdAt",
                  w.status as "warehouseStatus",
                  w.received_at as "warehouseReceivedAt",
                  qc.status as "qcStatus",
                  qc.outcome as "qcOutcome",
                  qc.remarks as "qcRemarks",
                  qc.customer_images as "qcImages",
                  qc.image_validation_result as "imageValidationResult",
                  acc.status as "refundStatus",
                  acc.amount::float8 as "refundAmount",
                  acc.refund_id as "refundId",
                  rep.status as "replacementStatus",
                  rep.stock_reserved as "stockReserved",
                  sa.disposition_action as "sellerDisposition",
                  sa.disposition_notes as "sellerDispositionNotes",
                  sa.dispute_status as "disputeStatus",
                  sa.dispute_reason as "disputeReason",
                  sa.dispute_escalation_id as "disputeEscalationId",
                  sa.replacement_dispatched as "replacementDispatched",
                  sa.replacement_tracking as "replacementTracking"
             from return_requests r
             left join orders o on o.order_id = r.order_id
             left join products p on p.product_id = coalesce(r.product_id, o.product_id)
             left join vendors v on v.vendor_id = coalesce(p.vendor_id, o.seller_id)
             left join customers c on c.customer_id = r.customer_id
             left join app_warehouse_returns w on w.return_id = r.case_id
             left join app_qc_items qc on qc.return_id = r.case_id
             left join app_accountant_refunds acc on acc.return_id = r.case_id
             left join replacement_requests rep on rep.case_id = r.case_id
             left join app_seller_case_actions sa on sa.case_id = r.case_id
            where ($1::text is null or coalesce(p.vendor_id, o.seller_id) = $1)
            order by r.created_at desc`,
          [vendorId]
        ),
        q<any>(
          `select rep.case_id as "caseId",
                  rep.order_id as "orderId",
                  rep.original_product_id as "originalProductId",
                  coalesce(p.product_name, rep.original_product_name) as "originalProductName",
                  rep.replacement_product_id as "replacementProductId",
                  rep.replacement_product_name as "replacementProductName",
                  p.image_url as "productImage",
                  coalesce(p.vendor_id, o.seller_id) as "vendorId",
                  v.vendor_name as "vendorName",
                  c.full_name as "customerName",
                  rep.stock_status as "stockStatus",
                  coalesce(rep.stock_quantity, 0)::int as "stockQuantity",
                  coalesce(rep.stock_reserved, false) as "stockReserved",
                  rep.status,
                  rep.replacement_delivery_agent_name as "deliveryAgentName",
                  sa.replacement_dispatched as "dispatched",
                  sa.replacement_tracking as "trackingNumber",
                  rep.created_at as "createdAt"
             from replacement_requests rep
             left join orders o on o.order_id = rep.order_id
             left join products p on p.product_id = coalesce(rep.original_product_id, o.product_id)
             left join vendors v on v.vendor_id = coalesce(p.vendor_id, o.seller_id)
             left join customers c on c.customer_id = rep.customer_id
             left join app_seller_case_actions sa on sa.case_id = rep.case_id
            where ($1::text is null or coalesce(p.vendor_id, o.seller_id) = $1)
            order by rep.created_at desc`,
          [vendorId]
        ),
        q<any>(
          `select acc.id,
                  acc.refund_id as "refundId",
                  acc.return_id as "returnId",
                  acc.order_id as "orderId",
                  coalesce(p.product_name, r.product_name) as "productName",
                  coalesce(p.vendor_id, o.seller_id) as "vendorId",
                  v.vendor_name as "vendorName",
                  acc.customer_name as "customerName",
                  acc.amount::float8 as amount,
                  acc.payment_method as "paymentMethod",
                  acc.qc_result as "qcResult",
                  acc.status,
                  acc.failure_reason as "failureReason",
                  r.return_reason as "returnReason",
                  sa.dispute_status as "disputeStatus",
                  acc.updated_at as "updatedAt"
             from app_accountant_refunds acc
             left join return_requests r on r.case_id = acc.return_id
             left join orders o on o.order_id = acc.order_id
             left join products p on p.product_id = coalesce(r.product_id, o.product_id)
             left join vendors v on v.vendor_id = coalesce(p.vendor_id, o.seller_id)
             left join app_seller_case_actions sa on sa.case_id = acc.return_id
            where ($1::text is null or coalesce(p.vendor_id, o.seller_id) = $1)
            order by acc.updated_at desc`,
          [vendorId]
        ),
        one<{ totalOrders: number; grossSales: number }>(
          `select count(*)::int as "totalOrders",
                  coalesce(sum(o.total_amount), 0)::float8 as "grossSales"
             from orders o
             left join products p on p.product_id = o.product_id
            where ($1::text is null or coalesce(p.vendor_id, o.seller_id) = $1)`,
          [vendorId]
        ),
        q<any>(
          `select policy_rule_id as "policyRuleId",
                  policy_name as "policyName",
                  rule_type as "ruleType",
                  vendor_id as "vendorId",
                  vendor_name as "vendorName",
                  category,
                  return_window_days as "returnWindowDays",
                  allowed_conditions as "allowedConditions",
                  packaging_required as "packagingRequired",
                  seal_requirement as "sealRequirement",
                  accessories_required as "accessoriesRequired",
                  refund_allowed as "refundAllowed",
                  replacement_allowed as "replacementAllowed",
                  exchange_allowed as "exchangeAllowed",
                  active
             from policy_rules
            where active = true
              and ($1::text is null or rule_type = 'COMMON' or vendor_id = $1)
            order by case when rule_type = 'VENDOR' then 0 else 1 end, category asc`,
          [vendorId]
        ),
        q<any>(
          `select id, vendor_id as "vendorId", vendor_name as "vendorName", category,
                  requested_window_days as "requestedWindowDays", notes, status, created_at as "createdAt"
             from app_seller_policy_requests
            where ($1::text is null or vendor_id = $1)
            order by created_at desc
            limit 25`,
          [vendorId]
        ),
      ]);

    const returns = await Promise.all(
      returnRows.map(async (r: any) => {
        const ai = r.aiDefectSummary || null;
        const rawImgs: string[] = Array.isArray(r.qcImages) && r.qcImages.length
          ? r.qcImages
          : Array.isArray(ai?.evidence_images)
            ? ai.evidence_images
            : [];
        const customerImages = (await Promise.all(rawImgs.map((src) => toBrowserImageUrl(src)))).filter(
          (u): u is string => Boolean(u)
        );

        const risk = r.riskProfile || {};
        const riskScore = Number(risk.risk_score ?? 20);
        const isNonDamage = /SIZE_ISSUE|NOT_AS_EXPECTED|WRONG_ITEM/i.test(String(r.returnReason || ""));
        const effectiveDisposition = r.sellerDisposition || r.dbDisposition || null;
        const aiDisposition = computeNetRecoveryRecommendation({
          orderAmount: Number(r.orderAmount || 0),
          category: r.category,
          returnReason: r.returnReason,
          qcOutcome: r.qcOutcome,
          qcRemarks: r.qcRemarks,
          dbDisposition: r.dbDisposition,
          sellerDisposition: effectiveDisposition,
          disputeStatus: r.disputeStatus,
          riskProfile: risk,
          aiDefectSummary: ai,
        });
        const disputeCopilot = evaluateDisputeSignals({
          caseId: r.caseId,
          productName: r.productName,
          returnReason: r.returnReason,
          qcOutcome: r.qcOutcome,
          qcRemarks: r.qcRemarks,
          imageValidationResult: r.imageValidationResult,
          riskProfile: risk,
          aiDefectSummary: ai,
        });
        const autoRestockEligible =
          aiDisposition.safeForBulkAutoApply ||
          (r.qcOutcome === "Approved" && (isNonDamage || r.dbDisposition === "FAST_TRACK_RESTOCK") && riskScore < 70);

        return {
          ...r,
          customerImages,
          riskLevel: risk.risk_level || (riskScore >= 70 ? "HIGH" : riskScore >= 40 ? "MEDIUM" : "LOW"),
          autoRestockEligible,
          sellerDisposition: effectiveDisposition,
          aiDisposition,
          disputeCopilot,
        };
      })
    );

    const settlements = refundRows.map((s: any) => {
      const defectReason = /DAMAGED|DEFECT|WRONG_ITEM|MISSING/i.test(String(s.returnReason || ""));
      const liability: "SELLER_BORNE" | "DISPUTED" | "PLATFORM_ABSORBED" =
        s.disputeStatus === "OPEN"
          ? "DISPUTED"
          : s.qcResult === "Approved" && defectReason
            ? "SELLER_BORNE"
            : "PLATFORM_ABSORBED";
      return { ...s, liability };
    });

    // AI / SKU Defect & Return-Spike Analytics
    const skuMap = new Map<
      string,
      { productId: string; productName: string; category: string; count: number; reasons: Record<string, number> }
    >();
    const reasonCounts: Record<string, number> = {};
    for (const r of returns) {
      const reason = String(r.returnReason || "OTHER");
      reasonCounts[reason] = (reasonCounts[reason] || 0) + 1;
      const key = r.productId || r.productName || "UNKNOWN";
      const emptyReasons: Record<string, number> = {};
      const entry = skuMap.get(key) || {
        productId: r.productId || key,
        productName: r.productName || "Unknown Product",
        category: r.category || "General",
        count: 0,
        reasons: emptyReasons,
      };
      entry.count += 1;
      entry.reasons[reason] = (entry.reasons[reason] || 0) + 1;
      skuMap.set(key, entry);
    }

    const totalOrders = Number(orderStats?.totalOrders || 0);
    const returnRatePercent = totalOrders > 0 ? Math.round((returns.length / totalOrders) * 1000) / 10 : 0;
    const topSkus = [...skuMap.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 6)
      .map((s) => {
        const topReason = Object.entries(s.reasons).sort((a, b) => b[1] - a[1])[0]?.[0] || "OTHER";
        return {
          productId: s.productId,
          productName: s.productName,
          category: s.category,
          returnCount: s.count,
          topReason,
          recommendation:
            /DEFECT|DAMAGED/i.test(topReason)
              ? "Inspect supplier batch & protective packaging"
              : /SIZE|FIT/i.test(topReason)
                ? "Add clearer sizing guide on listing"
                : "Eligible for fast-track restock inspection",
        };
      });

    const netRefundImpact = settlements
      .filter((s: any) => s.status === "Completed" || s.status === "Processing")
      .reduce((sum: number, s: any) => sum + (Number(s.amount) || 0), 0);

    const actionRequiredCount =
      returns.filter((r: any) => !r.sellerDisposition && (r.qcOutcome === "Approved" || r.warehouseStatus === "Received"))
        .length + replacementRows.filter((rep: any) => !rep.dispatched && String(rep.status || "").toUpperCase() !== "DELIVERED").length;

    const safeRestockCount = returns.filter((r: any) => r.aiDisposition?.safeForBulkAutoApply).length;
    const projectedRecoveryUsd = Math.round(
      returns
        .filter((r: any) => !r.sellerDisposition)
        .reduce((sum: number, r: any) => sum + Number(r.aiDisposition?.netRecoveryUsd || 0), 0) * 100
    ) / 100;
    const flaggedDisputeCount = returns.filter(
      (r: any) => r.disputeCopilot?.flagged && r.disputeStatus !== "OPEN"
    ).length;

    res.json({
      scopedVendorId: user.vendorId ?? null,
      activeVendorFilter: vendorId ?? "ALL",
      vendors,
      kpis: {
        totalOrders,
        grossSales: Number(orderStats?.grossSales || 0),
        totalReturns: returns.length,
        returnRatePercent,
        actionRequiredCount,
        netRefundImpact,
        autoRestockCount: safeRestockCount,
        projectedRecoveryUsd,
        flaggedDisputeCount,
      },
      returns,
      replacements: replacementRows,
      settlements,
      policies: policyRows,
      policyRequests,
      insights: {
        topSkus,
        reasonBreakdown: Object.entries(reasonCounts)
          .map(([reason, count]) => ({ reason, count }))
          .sort((a, b) => b.count - a.count),
        spikeAlert:
          returnRatePercent >= 15
            ? `Return rate is ${returnRatePercent}% across ${totalOrders} orders — review top defective SKUs.`
            : null,
      },
    });
  });

  router.post("/returns/:caseId/disposition", async (req, res) => {
    const parsed = z
      .object({
        action: z.enum(["RESTOCK", "RTV_PICKUP", "LIQUIDATE"]),
        notes: z.string().max(500).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Invalid disposition payload." });

    const user = res.locals.user as User;
    const access = await verifyCaseVendorAccess(req.params.caseId, user.vendorId ?? null);
    if ("error" in access) return res.status(access.status).json({ error: access.error });

    const statusLabel =
      parsed.data.action === "RESTOCK"
        ? "RESTOCKED"
        : parsed.data.action === "RTV_PICKUP"
          ? "RTV_SCHEDULED"
          : "LIQUIDATED";

    await Promise.all([
      q(
        `insert into app_seller_case_actions(case_id, vendor_id, disposition_action, disposition_notes, updated_at)
         values($1, $2, $3, $4, now())
         on conflict (case_id) do update
           set disposition_action = excluded.disposition_action,
               disposition_notes = excluded.disposition_notes,
               vendor_id = coalesce(app_seller_case_actions.vendor_id, excluded.vendor_id),
               updated_at = now()`,
        [access.row.case_id, access.row.vendor_id, parsed.data.action, parsed.data.notes || null]
      ),
      q(
        "update return_requests set disposition = $1, disposition_status = $2, updated_at = $3 where case_id = $4",
        [parsed.data.action, statusLabel, new Date().toISOString(), access.row.case_id]
      ).catch(() => {}),
    ]);

    res.json({
      ok: true,
      disposition: parsed.data.action,
      message: `Case ${access.row.case_id} marked for ${parsed.data.action.replace("_", " ")}.`,
    });
  });

  router.post("/returns/:caseId/dispute", async (req, res) => {
    const parsed = z
      .object({
        reason: z.string().trim().min(3).max(200),
        notes: z.string().trim().min(5).max(1000),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Provide both dispute reason and details." });

    const user = res.locals.user as User;
    const access = await verifyCaseVendorAccess(req.params.caseId, user.vendorId ?? null);
    if ("error" in access) return res.status(access.status).json({ error: access.error });

    const escId = `ESC-SEL-${Date.now().toString().slice(-6)}`;
    await Promise.all([
      q(
        `insert into app_escalations(escalation_id, customer_id, session_id, reason, summary, case_id, status, notify_status)
         values($1, $2, $3, $4, $5, $6, 'OPEN', 'SELLER_DISPUTE')`,
        [
          escId,
          access.row.customer_id,
          `seller:${user.id}`,
          `Seller Dispute: ${parsed.data.reason}`,
          `${parsed.data.notes} (Vendor: ${access.row.vendor_id || "N/A"}, Product: ${access.row.product_name})`,
          access.row.case_id,
        ]
      ),
      q(
        `insert into app_seller_case_actions(case_id, vendor_id, dispute_status, dispute_reason, dispute_notes, dispute_escalation_id, updated_at)
         values($1, $2, 'OPEN', $3, $4, $5, now())
         on conflict (case_id) do update
           set dispute_status = 'OPEN',
               dispute_reason = excluded.dispute_reason,
               dispute_notes = excluded.dispute_notes,
               dispute_escalation_id = excluded.dispute_escalation_id,
               updated_at = now()`,
        [access.row.case_id, access.row.vendor_id, parsed.data.reason, parsed.data.notes, escId]
      ),
    ]);

    res.json({
      ok: true,
      escalationId: escId,
      message: `Dispute ${escId} opened and routed to Admin Escalations.`,
    });
  });

  router.post("/replacements/:caseId/dispatch", async (req, res) => {
    const parsed = z
      .object({
        trackingNumber: z.string().trim().min(3).max(80),
        notes: z.string().max(400).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Tracking / AWB number is required." });

    const user = res.locals.user as User;
    const rep = await one<{
      case_id: string;
      order_id: string;
      original_product_name: string;
      vendor_id: string | null;
    }>(
      `select rep.case_id, rep.order_id, rep.original_product_name, coalesce(p.vendor_id, o.seller_id) as vendor_id
         from replacement_requests rep
         left join orders o on o.order_id = rep.order_id
         left join products p on p.product_id = coalesce(rep.original_product_id, o.product_id)
        where rep.case_id = $1
        limit 1`,
      [req.params.caseId]
    );
    if (!rep) return res.status(404).json({ error: "Replacement request not found." });
    if (user.vendorId && rep.vendor_id !== user.vendorId) {
      return res.status(403).json({ error: "Forbidden: replacement belongs to another seller." });
    }

    await Promise.all([
      q(
        `update replacement_requests
            set stock_reserved = true,
                status = 'DISPATCHED',
                updated_at = $1
          where case_id = $2`,
        [new Date().toISOString(), rep.case_id]
      ).catch(() => {}),
      q(
        `insert into app_seller_case_actions(case_id, vendor_id, replacement_dispatched, replacement_tracking, updated_at)
         values($1, $2, true, $3, now())
         on conflict (case_id) do update
           set replacement_dispatched = true,
               replacement_tracking = excluded.replacement_tracking,
               updated_at = now()`,
        [rep.case_id, rep.vendor_id, parsed.data.trackingNumber]
      ),
    ]);

    void publishCustomerLiveUpdateByCase({
      caseId: rep.case_id,
      eventType: "REPLACEMENT_DISPATCHED",
      title: "Replacement Dispatched by Seller",
      message: `Your replacement for ${rep.original_product_name} (Case ${rep.case_id}) has been packed & dispatched by the seller. Tracking: ${parsed.data.trackingNumber}.`,
      stage: "Replacement Dispatched",
    });

    res.json({
      ok: true,
      message: `Replacement marked dispatched with tracking ${parsed.data.trackingNumber}.`,
    });
  });

  router.post("/policy-requests", async (req, res) => {
    const parsed = z
      .object({
        vendorId: z.string().trim().min(1),
        category: z.string().trim().min(1).max(120),
        requestedWindowDays: z.coerce.number().int().min(0).max(365),
        notes: z.string().trim().min(3).max(500),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Invalid policy request payload." });

    const user = res.locals.user as User;
    const effectiveVendorId = user.vendorId || parsed.data.vendorId;
    const vendor = await one<{ vendor_id: string; vendor_name: string }>(
      "select vendor_id, vendor_name from vendors where vendor_id = $1 limit 1",
      [effectiveVendorId]
    );
    if (!vendor) return res.status(404).json({ error: "Vendor not found." });

    const reqId = `POLREQ-${Date.now().toString().slice(-6)}`;
    await q(
      `insert into app_seller_policy_requests(id, vendor_id, vendor_name, category, requested_window_days, notes, status)
       values($1, $2, $3, $4, $5, $6, 'PENDING')`,
      [reqId, vendor.vendor_id, vendor.vendor_name, parsed.data.category, parsed.data.requestedWindowDays, parsed.data.notes]
    );

    res.json({
      ok: true,
      id: reqId,
      message: `Policy update request ${reqId} submitted for ${vendor.vendor_name} (${parsed.data.category}).`,
    });
  });

  // #1 Bulk Apply Safe AI Restocks
  router.post("/returns/bulk-auto-restock", async (req, res) => {
    const parsed = z.object({ caseIds: z.array(z.string().trim().min(1)).min(1).max(50) }).safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Select at least one case for bulk auto-restock." });

    const user = res.locals.user as User;
    let applied = 0;
    const skipped: string[] = [];

    for (const cid of parsed.data.caseIds) {
      const access = await verifyCaseVendorAccess(cid, user.vendorId ?? null);
      if ("error" in access) {
        skipped.push(cid);
        continue;
      }
      await Promise.all([
        q(
          `insert into app_seller_case_actions(case_id, vendor_id, disposition_action, disposition_notes, updated_at)
           values($1, $2, 'RESTOCK', 'AI Auto-Restock Optimizer (Bulk Applied)', now())
           on conflict (case_id) do update
             set disposition_action = 'RESTOCK',
                 disposition_notes = 'AI Auto-Restock Optimizer (Bulk Applied)',
                 vendor_id = coalesce(app_seller_case_actions.vendor_id, excluded.vendor_id),
                 updated_at = now()`,
          [access.row.case_id, access.row.vendor_id]
        ),
        q(
          "update return_requests set disposition = 'RESTOCK', disposition_status = 'RESTOCKED', updated_at = $1 where case_id = $2",
          [new Date().toISOString(), access.row.case_id]
        ).catch(() => {}),
      ]);
      applied++;
    }

    res.json({
      ok: true,
      appliedCount: applied,
      skippedCount: skipped.length,
      message: `AI Auto-Restock applied to ${applied} safe return(s)${skipped.length ? ` (${skipped.length} skipped)` : ""}.`,
    });
  });

  // #2 AI Dispute Copilot Draft (with live CLIP similarity check when images are present)
  router.post("/returns/:caseId/dispute-draft", async (req, res) => {
    const user = res.locals.user as User;
    const access = await verifyCaseVendorAccess(req.params.caseId, user.vendorId ?? null);
    if ("error" in access) return res.status(access.status).json({ error: access.error });

    const detail = await one<{
      caseId: string;
      productName: string;
      catalogImageUrl: string | null;
      returnReason: string | null;
      aiDefectSummary: any;
      qcOutcome: string | null;
      qcRemarks: string | null;
      qcImages: unknown;
      imageValidationResult: string | null;
      riskProfile: any;
      pickupPhotoPath: string | null;
    }>(
      `select r.case_id as "caseId",
              coalesce(p.product_name, r.product_name) as "productName",
              p.image_url as "catalogImageUrl",
              r.return_reason as "returnReason",
              r.ai_defect_summary as "aiDefectSummary",
              qc.outcome as "qcOutcome",
              qc.remarks as "qcRemarks",
              qc.customer_images as "qcImages",
              qc.image_validation_result as "imageValidationResult",
              c.risk_profile as "riskProfile",
              dt.proof_photo_path as "pickupPhotoPath"
         from return_requests r
         left join orders o on o.order_id = r.order_id
         left join products p on p.product_id = coalesce(r.product_id, o.product_id)
         left join customers c on c.customer_id = r.customer_id
         left join app_qc_items qc on qc.return_id = r.case_id
         left join lateral (
           select proof_photo_path from app_delivery_tasks
            where return_id = r.case_id and proof_photo_path is not null
            order by completed_at desc nulls last limit 1
         ) dt on true
        where r.case_id = $1
        limit 1`,
      [access.row.case_id]
    );

    if (!detail) return res.status(404).json({ error: "Return case details unavailable." });

    const copilot = evaluateDisputeSignals(detail);
    let clipSimilarity: number | null = null;
    const evidenceImg =
      detail.pickupPhotoPath ||
      (Array.isArray(detail.qcImages) ? detail.qcImages[0] : null) ||
      (Array.isArray(detail.aiDefectSummary?.evidence_images) ? detail.aiDefectSummary.evidence_images[0] : null);

    if (evidenceImg && detail.catalogImageUrl && typeof evidenceImg === "string") {
      try {
        clipSimilarity = await compareProductMatch(evidenceImg, detail.catalogImageUrl);
        if (clipSimilarity < 0.55) {
          copilot.signals.unshift(
            `CLIP visual verification scored ${Math.round(clipSimilarity * 100)}% similarity against catalog image.`
          );
          copilot.flagged = true;
          copilot.severity = "HIGH";
          copilot.suggestedReason = "Swapped / Empty Box Received";
          copilot.suggestedNotes = `AI Dispute Copilot flagged ${detail.caseId} (${detail.productName}): ${copilot.signals.join(" ")} Requesting admin escalation and payout hold.`;
        }
      } catch {
        // CLIP service unavailable; rely on stored signals
      }
    }

    res.json({ ...copilot, clipSimilarity });
  });

  // #3 Seller AI Copilot Chat
  router.post("/copilot/ask", async (req, res) => {
    const parsed = z
      .object({
        question: z.string().trim().min(2).max(1000),
        vendorId: z.string().optional(),
        history: z
          .array(z.object({ role: z.enum(["user", "assistant"]), text: z.string().max(2000) }))
          .max(12)
          .optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Please enter a question for the Seller Copilot." });

    const user = res.locals.user as User;
    const vendorId = resolveVendorScope(user, parsed.data.vendorId);

    const [orderStats, returns, settlements, policies] = await Promise.all([
      one<{ totalOrders: number; grossSales: number }>(
        `select count(*)::int as "totalOrders", coalesce(sum(o.total_amount), 0)::float8 as "grossSales"
           from orders o left join products p on p.product_id = o.product_id
          where ($1::text is null or coalesce(p.vendor_id, o.seller_id) = $1)`,
        [vendorId]
      ),
      q<any>(
        `select r.case_id as "caseId", r.order_id as "orderId", coalesce(r.product_id, o.product_id) as "productId",
                coalesce(p.product_name, r.product_name) as "productName", p.category,
                coalesce(p.vendor_id, o.seller_id) as "vendorId", v.vendor_name as "vendorName",
                coalesce(o.total_amount, 0)::float8 as "orderAmount",
                r.return_reason as "returnReason", r.return_status as "returnStatus",
                qc.outcome as "qcOutcome", qc.remarks as "qcRemarks",
                sa.disposition_action as "sellerDisposition", sa.dispute_status as "disputeStatus",
                c.risk_profile as "riskProfile"
           from return_requests r
           left join orders o on o.order_id = r.order_id
           left join products p on p.product_id = coalesce(r.product_id, o.product_id)
           left join vendors v on v.vendor_id = coalesce(p.vendor_id, o.seller_id)
           left join customers c on c.customer_id = r.customer_id
           left join app_qc_items qc on qc.return_id = r.case_id
           left join app_seller_case_actions sa on sa.case_id = r.case_id
          where ($1::text is null or coalesce(p.vendor_id, o.seller_id) = $1)
          order by r.created_at desc
          limit 25`,
        [vendorId]
      ),
      q<any>(
        `select acc.refund_id as "refundId", acc.return_id as "returnId", acc.amount::float8 as amount, acc.status,
                acc.qc_result as "qcResult", r.return_reason as "returnReason"
           from app_accountant_refunds acc
           left join return_requests r on r.case_id = acc.return_id
           left join orders o on o.order_id = acc.order_id
           left join products p on p.product_id = coalesce(r.product_id, o.product_id)
          where ($1::text is null or coalesce(p.vendor_id, o.seller_id) = $1)
          order by acc.updated_at desc limit 20`,
        [vendorId]
      ),
      q<any>(
        `select policy_name as "policyName", rule_type as "ruleType", category, return_window_days as "returnWindowDays"
           from policy_rules where active = true and ($1::text is null or rule_type = 'COMMON' or vendor_id = $1) limit 15`,
        [vendorId]
      ),
    ]);

    const totalOrders = Number(orderStats?.totalOrders || 0);
    const enrichedReturns = returns.map((r: any) => ({
      caseId: r.caseId,
      productId: r.productId,
      productName: r.productName,
      category: r.category,
      orderAmount: r.orderAmount,
      returnReason: r.returnReason,
      returnStatus: r.returnStatus,
      qcOutcome: r.qcOutcome,
      qcRemarks: r.qcRemarks,
      aiDisposition: computeNetRecoveryRecommendation(r),
      disputeFlagged: evaluateDisputeSignals(r).flagged,
    }));

    const netRefundImpact = settlements
      .filter((s: any) => s.status === "Completed" || s.status === "Processing")
      .reduce((sum: number, s: any) => sum + Number(s.amount || 0), 0);

    const context = {
      vendorScope: vendorId || "ALL_VENDORS",
      kpis: {
        totalOrders,
        grossSales: Number(orderStats?.grossSales || 0),
        totalReturns: returns.length,
        returnRatePercent: totalOrders > 0 ? Math.round((returns.length / totalOrders) * 1000) / 10 : 0,
        netRefundImpact,
        autoRestockCount: enrichedReturns.filter((r: any) => r.aiDisposition.safeForBulkAutoApply).length,
      },
      returns: enrichedReturns,
      settlements,
      policies,
    };

    const result = await answerSellerCopilotQuestion({
      question: parsed.data.question,
      history: parsed.data.history ?? [],
      context,
    });
    res.json(result);
  });

  // #4 Gemini SKU Root-Cause & Listing-Fix Insights
  router.post("/insights/analyze", async (req, res) => {
    const parsed = z.object({ vendorId: z.string().optional() }).safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Invalid request." });

    const user = res.locals.user as User;
    const vendorId = resolveVendorScope(user, parsed.data.vendorId);

    const [orderStats, returnRows, settlementRows] = await Promise.all([
      one<{ totalOrders: number }>(
        `select count(*)::int as "totalOrders"
           from orders o left join products p on p.product_id = o.product_id
          where ($1::text is null or coalesce(p.vendor_id, o.seller_id) = $1)`,
        [vendorId]
      ),
      q<any>(
        `select coalesce(r.product_id, o.product_id) as "productId",
                coalesce(p.product_name, r.product_name) as "productName",
                p.category, r.return_reason as "returnReason", qc.remarks as "qcRemarks"
           from return_requests r
           left join orders o on o.order_id = r.order_id
           left join products p on p.product_id = coalesce(r.product_id, o.product_id)
           left join app_qc_items qc on qc.return_id = r.case_id
          where ($1::text is null or coalesce(p.vendor_id, o.seller_id) = $1)`,
        [vendorId]
      ),
      q<any>(
        `select acc.amount::float8 as amount, acc.status
           from app_accountant_refunds acc
           left join return_requests r on r.case_id = acc.return_id
           left join orders o on o.order_id = acc.order_id
           left join products p on p.product_id = coalesce(r.product_id, o.product_id)
          where ($1::text is null or coalesce(p.vendor_id, o.seller_id) = $1)`,
        [vendorId]
      ),
    ]);

    const skuAgg = new Map<
      string,
      { productId: string; productName: string; category: string; returnCount: number; reasons: Record<string, number>; sampleRemarks: string[] }
    >();
    for (const r of returnRows) {
      const key = r.productId || r.productName || "UNKNOWN";
      const reasons: Record<string, number> = {};
      const sampleRemarks: string[] = [];
      const item = skuAgg.get(key) || {
        productId: r.productId || key,
        productName: r.productName || "Unknown Product",
        category: r.category || "General",
        returnCount: 0,
        reasons,
        sampleRemarks,
      };
      item.returnCount++;
      const reason = String(r.returnReason || "OTHER");
      item.reasons[reason] = (item.reasons[reason] || 0) + 1;
      if (r.qcRemarks && item.sampleRemarks.length < 3) item.sampleRemarks.push(String(r.qcRemarks));
      skuAgg.set(key, item);
    }

    const skus = [...skuAgg.values()]
      .sort((a, b) => b.returnCount - a.returnCount)
      .slice(0, 6)
      .map((s) => ({
        productId: s.productId,
        productName: s.productName,
        category: s.category,
        returnCount: s.returnCount,
        topReason: Object.entries(s.reasons).sort((a, b) => b[1] - a[1])[0]?.[0] || "OTHER",
        sampleRemarks: s.sampleRemarks,
      }));

    const totalOrders = Number(orderStats?.totalOrders || 0);
    const totalReturns = returnRows.length;
    const netRefundImpact = settlementRows
      .filter((s: any) => s.status === "Completed" || s.status === "Processing")
      .reduce((sum: number, s: any) => sum + Number(s.amount || 0), 0);

    const analysis = await generateGeminiSkuInsights({
      vendorLabel: vendorId || "Marketplace Seller Portfolio",
      kpis: {
        totalOrders,
        totalReturns,
        returnRatePercent: totalOrders > 0 ? Math.round((totalReturns / totalOrders) * 1000) / 10 : 0,
        netRefundImpact,
      },
      skus,
    });

    res.json(analysis);
  });

  // #5 Policy What-If Simulator
  router.post("/policies/simulate", async (req, res) => {
    const parsed = z
      .object({
        vendorId: z.string().optional(),
        category: z.string().trim().min(1).max(120),
        proposedWindowDays: z.coerce.number().int().min(0).max(365),
        requirePackaging: z.boolean().default(true),
        requireSeal: z.boolean().default(false),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Invalid simulation parameters." });

    const user = res.locals.user as User;
    const vendorId = resolveVendorScope(user, parsed.data.vendorId);
    const catFilter = parsed.data.category.toUpperCase() === "ALL" ? null : parsed.data.category;

    const [ordCountRow, retRows] = await Promise.all([
      one<{ cnt: number }>(
        `select count(*)::int as cnt
           from orders o left join products p on p.product_id = o.product_id
          where ($1::text is null or coalesce(p.vendor_id, o.seller_id) = $1)
            and ($2::text is null or lower(coalesce(p.category, '')) = lower($2))`,
        [vendorId, catFilter]
      ),
      q<{
        caseId: string;
        orderAmount: number;
        returnReason: string | null;
        deliveredAt: string | null;
        createdAt: string;
        qcRemarks: string | null;
      }>(
        `select r.case_id as "caseId",
                coalesce(o.total_amount, 0)::float8 as "orderAmount",
                r.return_reason as "returnReason",
                o.delivered_at as "deliveredAt",
                r.created_at as "createdAt",
                qc.remarks as "qcRemarks"
           from return_requests r
           left join orders o on o.order_id = r.order_id
           left join products p on p.product_id = coalesce(r.product_id, o.product_id)
           left join app_qc_items qc on qc.return_id = r.case_id
          where ($1::text is null or coalesce(p.vendor_id, o.seller_id) = $1)
            and ($2::text is null or lower(coalesce(p.category, '')) = lower($2))`,
        [vendorId, catFilter]
      ),
    ]);

    let blockedByWindow = 0;
    let blockedByPackagingOrSeal = 0;
    let estimatedSavingsUsd = 0;
    let baselinePayoutAtRisk = 0;

    for (const r of retRows) {
      const amt = Number(r.orderAmount || 0);
      baselinePayoutAtRisk += amt;

      const daysAfterDelivery =
        r.deliveredAt && r.createdAt
          ? Math.max(0, Math.round((new Date(r.createdAt).getTime() - new Date(r.deliveredAt).getTime()) / 86_400_000))
          : 0;
      const reason = String(r.returnReason || "").toUpperCase();
      const remarks = String(r.qcRemarks || "").toLowerCase();

      const failsWindow = daysAfterDelivery > parsed.data.proposedWindowDays;
      const isPreferenceReturn = /SIZE_ISSUE|NOT_AS_EXPECTED|CHANGED_MIND/.test(reason);
      const missingPkgOrSeal =
        (parsed.data.requirePackaging && /missing packaging|no box|unboxed/.test(remarks)) ||
        (parsed.data.requireSeal && isPreferenceReturn);

      if (failsWindow) {
        blockedByWindow++;
        estimatedSavingsUsd += amt;
      } else if (missingPkgOrSeal) {
        blockedByPackagingOrSeal++;
        estimatedSavingsUsd += amt;
      }
    }

    const totalCategoryReturns = retRows.length;
    const totalCategoryOrders = Number(ordCountRow?.cnt || 0);
    const blockedReturnsCount = blockedByWindow + blockedByPackagingOrSeal;
    const customerImpactPct =
      totalCategoryReturns > 0 ? Math.round((blockedReturnsCount / totalCategoryReturns) * 1000) / 10 : 0;

    const advisoryNote =
      customerImpactPct >= 50
        ? `High friction alert: ${customerImpactPct}% of historical ${parsed.data.category} returns would be rejected under a ${parsed.data.proposedWindowDays}-day window${parsed.data.requireSeal ? " + unbroken seal" : ""}. Consider keeping defects exempt.`
        : blockedReturnsCount > 0
          ? `Balanced policy: blocks ${blockedReturnsCount} late/unsealed return(s) saving $${estimatedSavingsUsd.toFixed(2)} while keeping ${100 - customerImpactPct}% of eligible buyer returns intact.`
          : `All ${totalCategoryReturns} historical ${parsed.data.category} return(s) fall within the ${parsed.data.proposedWindowDays}-day window (${totalCategoryOrders} category orders).`;

    res.json({
      category: parsed.data.category,
      proposedWindowDays: parsed.data.proposedWindowDays,
      totalCategoryOrders,
      totalCategoryReturns,
      baselinePayoutAtRisk: Math.round(baselinePayoutAtRisk * 100) / 100,
      blockedReturnsCount,
      blockedByWindow,
      blockedByPackagingOrSeal,
      estimatedSavingsUsd: Math.round(estimatedSavingsUsd * 100) / 100,
      customerImpactPct,
      advisoryNote,
    });
  });

  return router;
}
