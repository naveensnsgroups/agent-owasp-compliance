import { createHash, randomBytes, randomInt } from "node:crypto";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { tool } from "@langchain/core/tools";
import type { RunnableConfig } from "@langchain/core/runnables";
import { getStore, interrupt } from "@langchain/langgraph";
import { pool, q, one } from "../db";
import {
  AUTO_APPROVE_MAX_ORDER_VALUE,
  CASE_ID_SQL,
  CASE_STATUS,
  CLOSED_CASE_STATUSES,
  HIGH_VALUE_MANUAL_REVIEW_AMOUNT,
  INSTANT_RESOLUTION_MAX_ORDER_VALUE,
  LIST_LIMITS,
  LOW_RISK_MAX_SCORE,
  MANUAL_REVIEW_RISK_SCORE,
  MEMORY_LIMIT,
  PARTIAL_REFUND_RATIO,
  RESOLUTIONS,
  memoryNamespace,
  type Resolution,
} from "../domain";
import { deliveryStatus, notifyCustomerCaseCreated, notifyDeliveryAgentAssigned, notifySupportEscalation, triggerDeliveryAgentAssign } from "../notify";
import { evaluateCustomerFraudRisk, runFullEvidencePipeline } from "../fraud";
import { createServiceNowTicket, pickTeamMember } from "../servicenow";

/**
 * Every tool is scoped to the logged-in customer. The ids come from the run config set by the
 * server (never from the model), so a prompt-injected model cannot reach another customer's data.
 */
function caller(config: RunnableConfig) {
  const { customer_id, session_id } = config.configurable ?? {};
  if (!customer_id || !session_id) throw new Error("Tool called without customer context");
  return { cid: String(customer_id), sid: String(session_id) };
}

/** Business rules for returning one order item, evaluated against the live policy table. */
async function checkEligibility(cid: string, orderId: string) {
  const o = await one(
    `select o.order_id,o.order_status,o.delivered_at,o.total_amount,o.currency,o.product_id,p.product_name,p.category,p.vendor_id,p.image_url,
            p.returnable,p.replacement_allowed prod_repl,p.exchange_allowed prod_exch
       from orders o left join products p on p.product_id=o.product_id
      where o.order_id=$1 and o.customer_id=$2`,
    [orderId, cid]
  );
  if (!o) return { found: false as const, eligible: false, reasons: ["No such order on your account."] };

  const [item, policy, customer] = await Promise.all([
    one("select order_item_id,return_status from order_items where order_id=$1 and customer_id=$2 limit 1", [orderId, cid]),
    one(
      `select * from policy_rules
        where active and lower(category)=lower($1)
          and ((rule_type='VENDOR' and vendor_id=$2) or rule_type='COMMON')
        order by case when rule_type='VENDOR' then 0 else 1 end, effective_from desc
        limit 1`,
      [o.category ?? "", o.vendor_id ?? null]
    ),
    one("select risk_profile from customers where customer_id=$1", [cid]),
  ]);
  const [openRefund, openRepl, openReturn] = await Promise.all([
    one<{ case_id: string; status: string }>(
      "select case_id, status from refund_requests where customer_id=$1 and order_id=$2 and coalesce(status,'') <> all($3) order by created_at desc limit 1",
      [cid, orderId, CLOSED_CASE_STATUSES]
    ),
    one<{ case_id: string; status: string }>(
      "select case_id, status from replacement_requests where customer_id=$1 and order_id=$2 and coalesce(status,'') <> all($3) order by created_at desc limit 1",
      [cid, orderId, CLOSED_CASE_STATUSES]
    ),
    one<{
      case_id: string;
      return_status: string;
      replacement_requested: boolean | null;
      refund_requested: boolean | null;
    }>(
      `select case_id, return_status, replacement_requested, refund_requested
         from return_requests
        where customer_id=$1
          and (order_id=$2 ${item?.order_item_id ? "or order_item_id=$3" : ""})
          and coalesce(return_status,'') <> all($${item?.order_item_id ? 4 : 3})
        order by created_at desc
        limit 1`,
      item?.order_item_id ? [cid, orderId, item.order_item_id, CLOSED_CASE_STATUSES] : [cid, orderId, CLOSED_CASE_STATUSES]
    ),
  ]);

  const existingRequest = openRefund
    ? { case_id: openRefund.case_id, type: "refund", status: openRefund.status }
    : openRepl
      ? { case_id: openRepl.case_id, type: "replacement", status: openRepl.status }
      : openReturn
        ? {
            case_id: openReturn.case_id,
            type: openReturn.replacement_requested ? "replacement" : "refund",
            status: openReturn.return_status,
          }
        : null;

  const delivered = o.order_status === "DELIVERED" && o.delivered_at;
  const days = delivered ? Math.floor((Date.now() - new Date(o.delivered_at).getTime()) / 86_400_000) : null;
  const reasons: string[] = [];
  if (!delivered) reasons.push(`Order is not delivered yet (status ${o.order_status}).`);
  if (o.returnable === false) reasons.push("This product is marked non-returnable.");
  if (!policy) reasons.push(`No active return policy found for category ${o.category}.`);
  if (policy && days !== null && days > Number(policy.return_window_days))
    reasons.push(`Return window of ${policy.return_window_days} days has passed (${days} days since delivery).`);
  if (item?.return_status === "RETURNED") reasons.push("This item was already returned.");
  if (existingRequest) {
    reasons.push(
      `This product is already requested: a ${existingRequest.type} request is already initiated (open case ${existingRequest.case_id}, status: ${existingRequest.status}).`
    );
  }

  const risk = customer?.risk_profile ?? {};
  const riskScore = Number(risk.risk_score ?? 0);
  const riskLevel = String(
    risk.risk_level ?? (riskScore >= MANUAL_REVIEW_RISK_SCORE ? "HIGH" : riskScore >= LOW_RISK_MAX_SCORE ? "MEDIUM" : "LOW")
  ).toUpperCase();
  const orderValue = Number(o.total_amount ?? 0);
  const isLowRisk = riskLevel === "LOW" && riskScore < LOW_RISK_MAX_SCORE;
  const isHighRisk = riskLevel === "HIGH" || riskScore >= MANUAL_REVIEW_RISK_SCORE;
  const requiresManualReview = !!(
    policy?.high_risk_requires_manual_review &&
    (isHighRisk || orderValue >= HIGH_VALUE_MANUAL_REVIEW_AMOUNT)
  );
  const autoApproveEligible =
    reasons.length === 0 && isLowRisk && !requiresManualReview && orderValue <= AUTO_APPROVE_MAX_ORDER_VALUE;
  const instantCreditEligible =
    reasons.length === 0 &&
    isLowRisk &&
    !requiresManualReview &&
    Boolean(policy?.refund_allowed) &&
    o.returnable !== false &&
    orderValue <= INSTANT_RESOLUTION_MAX_ORDER_VALUE;
  const partialRefundAmount = Math.round(orderValue * PARTIAL_REFUND_RATIO * 100) / 100;

  const options: Record<Resolution, boolean> = {
    REFUND: !!(policy?.refund_allowed && o.returnable !== false),
    REPLACEMENT: !!(policy?.replacement_allowed && o.prod_repl),
    EXCHANGE: !!(policy?.exchange_allowed && o.prod_exch),
    INSTANT_STORE_CREDIT: instantCreditEligible,
    PARTIAL_REFUND: instantCreditEligible,
  };
  const windowExpired = Boolean(policy && days !== null && days > Number(policy.return_window_days));
  const warrantyCategories = /electronic|appliance|mobile|laptop|tv|refrigerator|washing|air\s*fryer/i;
  const warrantyEligible = windowExpired && days !== null && days <= 365 && warrantyCategories.test(String(o.category || o.product_name || ""));
  const nextBestActions = windowExpired
    ? [
        ...(warrantyEligible
          ? [
              {
                action: "WARRANTY_REPAIR_SUPPORT",
                label: "Check Manufacturer Warranty / Repair Support",
                reason: `Delivered ${days} days ago (within 365-day standard warranty window for ${o.category}).`,
              },
            ]
          : []),
        {
          action: "ESCALATE_TO_HUMAN",
          label: "Raise Support Exception Ticket (ServiceNow)",
          reason: "A support specialist can review an exception or warranty claim for your order.",
        },
      ]
    : [];

  return {
    found: true as const,
    eligible: reasons.length === 0,
    reasons,
    order_id: o.order_id as string,
    order_item_id: item?.order_item_id as string | undefined,
    product_id: o.product_id as string,
    product_name: o.product_name as string,
    image_url: o.image_url as string | null,
    category: o.category as string,
    total_amount: Number(o.total_amount ?? 0),
    currency: (o.currency as string | null) || "USD",
    delivered_at: o.delivered_at,
    days_since_delivery: days,
    return_window_days: policy ? Number(policy.return_window_days) : null,
    allowed_reasons: (policy?.allowed_conditions ?? []) as string[],
    options,
    existing_request: existingRequest,
    next_best_actions: nextBestActions,
    requires_manual_review: requiresManualReview,
    smart_decision: {
      decision: requiresManualReview
        ? "MANUAL_REVIEW"
        : autoApproveEligible
          ? "AUTO_APPROVED"
          : "STANDARD_REVIEW",
      risk_level: riskLevel,
      risk_score: riskScore,
      order_value: orderValue,
      category: o.category as string,
      auto_approve_eligible: autoApproveEligible,
      instant_credit_eligible: instantCreditEligible,
      instant_store_credit_amount: orderValue,
      partial_refund_eligible: instantCreditEligible,
      partial_refund_amount: partialRefundAmount,
    },
  };
}

const recentDefectSummaries = new Map<string, unknown>();

/** Inserts the case rows in one transaction; the id comes from a sequence so concurrent requests never collide. */
async function createCase(
  cid: string,
  e: Awaited<ReturnType<typeof checkEligibility>> & { found: true },
  reason: string,
  resolution: Resolution,
  replacementProduct?: { product_id?: string | null; product_name?: string | null }
) {
  const client = await pool.connect();
  const idempotencyKey = `return:${cid}:${e.order_id}:${resolution}`;
  try {
    await client.query("begin");
    const existingIdem = await client
      .query(
        `select k.case_id, r.return_status
           from app_idempotency_keys k
           join return_requests r on r.case_id = k.case_id
          where k.key = $1 and upper(coalesce(r.return_status, '')) not in ('CANCELLED', 'REJECTED')
          limit 1`,
        [idempotencyKey]
      )
      .catch(() => ({ rows: [] as any[] }));
    if (existingIdem.rows.length > 0) {
      await client.query("rollback");
      return { case_id: existingIdem.rows[0].case_id as string, status: existingIdem.rows[0].return_status as string, idempotent_replay: true };
    }

    const { rows } = await client.query(CASE_ID_SQL);
    const caseId: string = rows[0].id;
    const now = new Date().toISOString();
    const isInstantResolution = resolution === "INSTANT_STORE_CREDIT" || resolution === "PARTIAL_REFUND";
    const isAutoApproved = !e.requires_manual_review && Boolean((e as any).smart_decision?.auto_approve_eligible);
    const status = e.requires_manual_review
      ? CASE_STATUS.manualReview
      : isInstantResolution
        ? CASE_STATUS.instantResolved
        : isAutoApproved
          ? CASE_STATUS.autoApproved
          : CASE_STATUS.requested;
    const id = () => randomBytes(12).toString("hex");
    const defectSummary = recentDefectSummaries.get(`${cid}:${e.order_id}`) ?? null;
    const isRefundLike = resolution === "REFUND" || isInstantResolution;
    const computedRefundAmount =
      resolution === "PARTIAL_REFUND"
        ? Math.round((e.total_amount ?? 0) * PARTIAL_REFUND_RATIO * 100) / 100
        : (e.total_amount ?? 0);
    const refundLabel =
      resolution === "INSTANT_STORE_CREDIT"
        ? "Instant Store Credit"
        : resolution === "PARTIAL_REFUND"
          ? "Partial Refund"
          : "Refund";
    const refundStatusValue =
      resolution === "INSTANT_STORE_CREDIT"
        ? "STORE_CREDIT_ISSUED"
        : resolution === "PARTIAL_REFUND"
          ? "PARTIAL_REFUND_ISSUED"
          : "PENDING";

    await client.query(
      `insert into return_requests(_id,case_id,customer_id,order_id,order_item_id,product_id,product_name,return_reason,return_status,replacement_requested,refund_requested,ai_defect_summary,created_at,updated_at)
       values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13,$13)`,
      [id(), caseId, cid, e.order_id, e.order_item_id, e.product_id, e.product_name, reason, status, !isRefundLike, isRefundLike, defectSummary ? JSON.stringify(defectSummary) : null, now]
    );
    recentDefectSummaries.delete(`${cid}:${e.order_id}`);
    if (isRefundLike) {
      await client.query(
        `insert into refund_requests(
           _id, case_id, customer_id, order_id, order_item_id,
           original_product_id, original_product_name, product_id, product_name,
           request, return_reason, refund_amount, refund_currency, refund_reason,
           refund_status, return_status, pickup_required, status,
           created_at, updated_at, stock_reserved
         )
         values($1,$2,$3,$4,$5,$6,$7,$6,$7,$8,$9,$10,$11,$9,$12,$13,$14,$13,$15,$15,false)`,
        [
          id(),
          caseId,
          cid,
          e.order_id,
          e.order_item_id,
          e.product_id,
          e.product_name,
          refundLabel,
          reason,
          computedRefundAmount,
          e.currency || "USD",
          refundStatusValue,
          status,
          !isInstantResolution,
          now,
        ]
      );
    } else {
      const replProdId = replacementProduct?.product_id || e.product_id;
      const replProdName = replacementProduct?.product_name || e.product_name;
      const stock = Number((await client.query("select coalesce(sum(available_quantity),0) n from product_variants where product_id=$1", [replProdId])).rows[0].n);
      await client.query(
        `insert into replacement_requests(
           _id, case_id, customer_id, order_id, order_item_id,
           original_product_id, original_product_name, replacement_product_id, replacement_product_name,
           stock_status, stock_quantity, request, status, created_at, updated_at, stock_reserved
         )
         values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'REQUESTED',$13,$13,false)`,
        [id(), caseId, cid, e.order_id, e.order_item_id, e.product_id, e.product_name, replProdId, replProdName, stock > 0 ? "IN_STOCK" : "OUT_OF_STOCK", stock, resolution === "EXCHANGE" ? "Exchange" : "Replacement", now]
      );
    }
    await client
      .query(
        `insert into app_idempotency_keys(key, case_id, result, created_at)
         values($1, $2, $3::jsonb, now())
         on conflict(key) do update set case_id = excluded.case_id, result = excluded.result, created_at = now()`,
        [idempotencyKey, caseId, JSON.stringify({ case_id: caseId, status })]
      )
      .catch(() => {});
    await client.query("commit");
    return { case_id: caseId, status };
  } catch (err) {
    await client.query("rollback");
    throw err;
  } finally {
    client.release();
  }
}

const listMyOrders = tool(
  async ({ status, limit }, config) => {
    const cid = caller(config).cid;
    const effectiveLimit = Math.max(limit, LIST_LIMITS.orders.max);
    const rows = await q(
      `select o.order_id,o.order_date,o.order_status,o.total_amount,o.currency,o.delivered_at,o.product_id,p.product_name,p.category,p.image_url
         from orders o left join products p on p.product_id=o.product_id
        where o.customer_id=$1 and ($2::text is null or o.order_status=$2)
        order by o.order_date desc limit $3`,
      [cid, status ?? null, effectiveLimit]
    );
    const orders = await Promise.all(
      rows.map(async (r) => {
        const elig = await checkEligibility(cid, r.order_id);
        return {
          ...r,
          eligible_status: elig.eligible ? "ELIGIBLE" : "NOT_ELIGIBLE",
          existing_request: elig.found ? elig.existing_request : null,
          elapsed_days: elig.found ? elig.days_since_delivery : null,
          return_window_days: elig.found ? elig.return_window_days : null,
          allowed_options: elig.eligible ? elig.options : { REFUND: false, REPLACEMENT: false, EXCHANGE: false },
          ineligible_reasons: elig.eligible ? [] : elig.reasons,
        };
      })
    );
    orders.sort((a, b) => (a.eligible_status === "ELIGIBLE" ? 0 : 1) - (b.eligible_status === "ELIGIBLE" ? 0 : 1));
    return orders;
  },
  {
    name: "list_my_orders",
    description: "List the customer's recent orders, newest first. Use it to find which order a return is about.",
    schema: z.object({
      status: z.string().optional().describe("Optional order status filter, e.g. DELIVERED"),
      limit: z.number().int().min(1).max(LIST_LIMITS.orders.max).default(LIST_LIMITS.orders.default),
    }),
  }
);

const checkReturnEligibility = tool(async ({ order_id }, config) => checkEligibility(caller(config).cid, order_id), {
  name: "check_return_eligibility",
  description:
    "Check whether one of the customer's orders can be returned, and which resolutions (REFUND/REPLACEMENT/EXCHANGE) and reasons are allowed.",
  schema: z.object({ order_id: z.string() }),
});

const getReturnPolicy = tool(
  async ({ category, vendor_id, query }, config) => {
    const cid = caller(config).cid;
    const searchTerm = (query || category || "").trim();

    // 1. Exact category match first, then hybrid BM25/ts_rank + keyword ILIKE fallback across policy_rules
    let rows = await q(
      `select policy_name,rule_type,vendor_id,vendor_name,category,return_window_days,allowed_conditions,packaging_required,seal_requirement,accessories_required,
              refund_allowed,replacement_allowed,exchange_allowed,high_risk_requires_manual_review
         from policy_rules
        where active and lower(category)=lower($1)
          and ($2::text is null or (rule_type='VENDOR' and vendor_id=$2) or rule_type='COMMON')
        order by case when rule_type='VENDOR' then 0 else 1 end, effective_from desc`,
      [category, vendor_id ?? null]
    );

    if (!rows.length && searchTerm) {
      rows = await q(
        `select policy_name,rule_type,vendor_id,vendor_name,category,return_window_days,allowed_conditions,packaging_required,seal_requirement,accessories_required,
                refund_allowed,replacement_allowed,exchange_allowed,high_risk_requires_manual_review,
                ts_rank(
                  to_tsvector('english', coalesce(category,'') || ' ' || coalesce(policy_name,'') || ' ' || coalesce(vendor_name,'') || ' ' || coalesce(allowed_conditions::text,'')),
                  plainto_tsquery('english', $1)
                ) as rank
           from policy_rules
          where active
            and (
              to_tsvector('english', coalesce(category,'') || ' ' || coalesce(policy_name,'') || ' ' || coalesce(vendor_name,'') || ' ' || coalesce(allowed_conditions::text,'')) @@ plainto_tsquery('english', $1)
              or category ilike '%' || $1 || '%'
              or policy_name ilike '%' || $1 || '%'
              or coalesce(vendor_name,'') ilike '%' || $1 || '%'
            )
            and ($2::text is null or (rule_type='VENDOR' and vendor_id=$2) or rule_type='COMMON')
          order by rank desc, case when rule_type='VENDOR' then 0 else 1 end, effective_from desc
          limit 5`,
        [searchTerm, vendor_id ?? null]
      ).catch(() => []);
    }

    if (!rows.length) {
      const categories = await q("select distinct category from policy_rules where active order by 1");
      return { error: `No active policy for "${category}".`, available_categories: categories.map((r) => r.category) };
    }

    // 2. Personalize policy answer with the customer's matching recent delivered orders in that category
    const matchedCategories = Array.from(new Set(rows.map((r: any) => String(r.category || "")).filter(Boolean)));
    const matchingOrders = cid && matchedCategories.length
      ? await q(
          `select o.order_id, o.order_status, o.delivered_at, o.vendor_id, p.product_name, p.category,
                  greatest(0, floor(extract(epoch from (now() - o.delivered_at::timestamptz)) / 86400))::int as days_since_delivery
             from orders o
             join products p on p.product_id = o.product_id
            where o.customer_id = $1
              and lower(p.category) = any($2::text[])
            order by o.order_date desc
            limit 3`,
          [cid, matchedCategories.map((c) => c.toLowerCase())]
        ).catch(() => [])
      : [];

    const policies = vendor_id ? [rows[0]] : rows;
    return {
      policies,
      matching_customer_orders: matchingOrders.map((o: any) => {
        const rule = policies.find((r: any) => r.vendor_id && r.vendor_id === o.vendor_id) || policies[0];
        const windowDays = Number(rule?.return_window_days ?? 0);
        const daysSince = o.delivered_at ? Number(o.days_since_delivery ?? 0) : null;
        return {
          order_id: o.order_id,
          product_name: o.product_name,
          category: o.category,
          delivered_at: o.delivered_at,
          days_since_delivery: daysSince,
          applicable_window_days: windowDays,
          within_return_window: daysSince !== null ? daysSince <= windowDays : null,
        };
      }),
    };
  },
  {
    name: "get_return_policy",
    description:
      "Search active return/refund/replacement/exchange policies (hybrid keyword + full-text search across category, vendor, and conditions) and personalize against the customer's matching orders.",
    schema: z.object({
      category: z.string().describe("Product category or topic, e.g. Footwear, Electronics"),
      vendor_id: z.string().optional().describe("Optional vendor_id to check vendor-specific override"),
      query: z.string().optional().describe("Optional natural-language policy query for hybrid search"),
    }),
  }
);

type TrackerStep = {
  key: string;
  label: string;
  status: "done" | "current" | "pending" | "failed";
};

function buildCaseTrackers(
  returns: any[],
  refunds: any[],
  replacements: any[],
  deliveryTasks: any[],
  warehouseReturns: any[],
  qcItems: any[],
  accountantRefunds: any[]
) {
  const byCase = new Map<string, any>();

  for (const r of returns) {
    byCase.set(r.case_id, {
      case_id: r.case_id,
      order_id: r.order_id,
      product_name: r.product_name,
      request_type: "RETURN",
      return_status: r.return_status,
      pickup_status: r.pickup_status || null,
      created_at: r.created_at,
    });
  }
  for (const rf of refunds) {
    const existing = byCase.get(rf.case_id) ?? {
      case_id: rf.case_id,
      order_id: rf.order_id,
      product_name: rf.product_name,
      created_at: rf.created_at,
    };
    byCase.set(rf.case_id, {
      ...existing,
      request_type: "REFUND",
      refund_status: rf.status,
      refund_amount: rf.refund_amount ?? existing.refund_amount ?? null,
    });
  }
  for (const rp of replacements) {
    const existing = byCase.get(rp.case_id) ?? {
      case_id: rp.case_id,
      order_id: rp.order_id,
      product_name: rp.product_name,
      created_at: rp.created_at,
    };
    byCase.set(rp.case_id, {
      ...existing,
      request_type: "REPLACEMENT",
      replacement_status: rp.status,
      replacement_product_name: rp.replacement_product_name,
    });
  }

  const delMap = new Map<string, any>();
  for (const d of deliveryTasks) {
    if (!delMap.has(d.return_id) || d.task_type === "pickup") delMap.set(d.return_id, d);
  }
  const whMap = new Map(warehouseReturns.map((w) => [w.return_id, w]));
  const qcMap = new Map(qcItems.map((c) => [c.return_id, c]));
  const accMap = new Map(accountantRefunds.map((a) => [a.return_id, a]));

  return Array.from(byCase.values()).map((c) => {
    const del = delMap.get(c.case_id);
    const wh = whMap.get(c.case_id);
    const qc = qcMap.get(c.case_id);
    const acc = accMap.get(c.case_id);

    const rawStatuses = [c.return_status, c.refund_status, c.replacement_status].filter(Boolean).map((s) => String(s).toUpperCase());
    const isCancelled = rawStatuses.some((s) => s === "CANCELLED");
    const isRejected = rawStatuses.some((s) => s === "REJECTED");

    const pickupCompleted =
      del?.status === "Completed" ||
      String(c.pickup_status || "").toUpperCase() === "COMPLETED" ||
      String(c.pickup_status || "").toUpperCase() === "PICKED_UP" ||
      Boolean(wh);
    const pickupScheduled = Boolean(del) || Boolean(c.pickup_status) || pickupCompleted;
    const whReceived = wh?.status === "Received" || Boolean(qc);
    const qcPassed = qc?.outcome === "Approved" || qc?.qc_status === "Passed";
    const qcFailed = qc?.outcome === "Rejected" || qc?.qc_status === "Failed";
    const qcDone = qcPassed || qcFailed;
    const accDone = acc?.status === "Completed" || rawStatuses.some((s) => s === "COMPLETED" || s === "REFUNDED" || s === "REPLACED");
    const accFailed = acc?.status === "Failed";
    const repDispatched = rawStatuses.some((s) => s === "DISPATCHED" || s === "REPLACEMENT_DISPATCHED");

    const finalLabel = c.request_type === "REPLACEMENT" ? "Replacement Completed" : "Refund Completed";

    let steps: TrackerStep[];
    if (isCancelled || isRejected) {
      steps = [
        { key: "requested", label: "Requested", status: "done" },
        { key: "pickup_scheduled", label: "Pickup Scheduled", status: "pending" },
        { key: "picked_up", label: "Picked Up", status: "pending" },
        { key: "warehouse", label: "Warehouse Received", status: "pending" },
        { key: "qc", label: "QC", status: "pending" },
        { key: "completed", label: isCancelled ? "Cancelled" : "Rejected", status: "failed" },
      ];
    } else {
      steps = [
        { key: "requested", label: "Requested", status: "done" },
        {
          key: "pickup_scheduled",
          label: "Pickup Scheduled",
          status: pickupCompleted ? "done" : pickupScheduled ? "current" : "pending",
        },
        {
          key: "picked_up",
          label: "Picked Up",
          status: whReceived ? "done" : pickupCompleted ? "done" : pickupScheduled ? "pending" : "pending",
        },
        {
          key: "warehouse",
          label: "Warehouse Received",
          status: qcDone ? "done" : whReceived ? "done" : pickupCompleted ? "current" : "pending",
        },
        {
          key: "qc",
          label: qcFailed ? "QC Failed" : qcPassed ? "QC Passed" : "QC",
          status: qcFailed ? "failed" : qcPassed ? "done" : whReceived ? "current" : "pending",
        },
        {
          key: "completed",
          label: accFailed ? "Refund Failed" : finalLabel,
          status: accFailed ? "failed" : accDone ? "done" : qcPassed ? "current" : "pending",
        },
      ];
      if (pickupCompleted && !whReceived) {
        steps[2].status = "done";
        steps[3].status = "current";
      }
    }

    const overallStatus = isCancelled
      ? "Cancelled"
      : isRejected
        ? "Rejected"
        : accDone
          ? finalLabel
          : accFailed
            ? "Refund Failed"
            : qcFailed
              ? "QC Failed"
              : repDispatched
                ? "Replacement Dispatched"
                : qcPassed
                  ? "QC Passed"
                : whReceived
                  ? "At Warehouse (QC Pending)"
                  : pickupCompleted
                    ? "Picked Up"
                    : pickupScheduled
                      ? "Pickup Scheduled"
                      : c.return_status || c.refund_status || c.replacement_status || "Requested";

    const stageTimestamp =
      acc?.updated_at ?? qc?.submitted_at ?? qc?.created_at ?? wh?.received_at ?? wh?.created_at ?? del?.completed_at ?? del?.created_at ?? c.created_at ?? null;
    const hoursInStage = stageTimestamp ? Math.max(0, Math.round((Date.now() - new Date(stageTimestamp).getTime()) / 3_600_000)) : null;
    const isTerminal = isCancelled || isRejected || accDone || accFailed || qcFailed;

    let bottleneckNote: string | null = null;
    if (!isTerminal && hoursInStage !== null && hoursInStage >= 24) {
      const daysStuck = Math.max(1, Math.floor(hoursInStage / 24));
      if (whReceived && !qcDone) {
        bottleneckNote = `Pending QC at the return warehouse for ${daysStuck} day(s).`;
      } else if (pickupScheduled && !pickupCompleted) {
        bottleneckNote = `Pickup pending with delivery agent for ${daysStuck} day(s).`;
      } else if (qcPassed && !accDone && c.request_type !== "REPLACEMENT") {
        bottleneckNote = `Awaiting finance refund processing for ${daysStuck} day(s).`;
      }
    }

    const estimatedCompletion = isTerminal
      ? null
      : accDone
        ? "Completed"
        : qcPassed
          ? c.request_type === "REPLACEMENT"
            ? repDispatched
              ? "1–3 business days (replacement dispatched)"
              : "2–4 business days (replacement dispatch)"
            : "1–2 business days (finance payout)"
          : whReceived
            ? "2–3 business days (QC & payout)"
            : "3–5 business days (pickup, QC & payout)";

    return {
      case_id: c.case_id,
      order_id: c.order_id,
      product_name: c.product_name,
      request_type: c.request_type,
      overall_status: overallStatus,
      pickup_status: del?.status ?? c.pickup_status ?? null,
      pickup_otp_note: del?.status === "Pending" ? "Pickup OTP sent to your email" : null,
      warehouse_name: wh ? "Return Warehouse" : null,
      qc_status: qc?.outcome ?? qc?.status ?? null,
      refund_amount: acc?.amount ?? c.refund_amount ?? null,
      refund_status: acc?.status ?? c.refund_status ?? null,
      hours_in_current_stage: hoursInStage,
      bottleneck_note: bottleneckNote,
      estimated_completion: estimatedCompletion,
      steps,
    };
  });
}

const getMyCases = tool(
  async ({ case_id }, config) => {
    const { cid } = caller(config);
    const filter = case_id ? "and r.case_id=$3" : "";
    const params = case_id ? [cid, LIST_LIMITS.cases, case_id] : [cid, LIST_LIMITS.cases];
    const [returns, refunds, replacements] = await Promise.all([
      q(`select r.case_id,r.order_id,r.product_name,r.return_reason,r.return_status,r.pickup_status,r.created_at from return_requests r where r.customer_id=$1 ${filter} order by r.created_at desc limit $2`, params),
      q(`select r.case_id,r.order_id,r.original_product_name product_name,r.refund_amount,r.status,r.created_at from refund_requests r where r.customer_id=$1 ${filter} order by r.created_at desc limit $2`, params),
      q(`select r.case_id,r.order_id,r.original_product_name product_name,r.replacement_product_name,r.stock_status,r.status,r.created_at from replacement_requests r where r.customer_id=$1 ${filter} order by r.created_at desc limit $2`, params),
    ]);
    if (case_id && !returns.length && !refunds.length && !replacements.length) return { error: `No case ${case_id} on your account.` };

    const caseIds = Array.from(
      new Set([...returns, ...refunds, ...replacements].map((r: any) => r.case_id).filter(Boolean))
    );
    const [deliveryTasks, warehouseReturns, qcItems, accountantRefunds, liveUpdates] = caseIds.length
      ? await Promise.all([
          q(`select return_id, task_type, status, completed_at, created_at from app_delivery_tasks where return_id = any($1)`, [caseIds]).catch(() => []),
          q(`select return_id, status, received_at, created_at from app_warehouse_returns where return_id = any($1)`, [caseIds]).catch(() => []),
          q(`select return_id, status, outcome, remarks, submitted_at, created_at from app_qc_items where return_id = any($1)`, [caseIds]).catch(() => []),
          q(`select return_id, status, amount, payment_method, failure_reason, updated_at, created_at from app_accountant_refunds where return_id = any($1)`, [caseIds]).catch(() => []),
          q(
            `select id, case_id, event_type, title, message, stage, created_at
               from app_chat_live_updates
              where customer_id=$1 and case_id = any($2)
              order by created_at asc limit 50`,
            [cid, caseIds]
          ).catch(() => []),
        ])
      : [[], [], [], [], []];

    const trackers = buildCaseTrackers(returns, refunds, replacements, deliveryTasks, warehouseReturns, qcItems, accountantRefunds);
    return { returns, refunds, replacements, trackers, live_updates: liveUpdates };
  },
  {
    name: "get_my_cases",
    description: "List the customer's return, refund and replacement cases, or the details of one case id (e.g. CASE000012).",
    schema: z.object({ case_id: z.string().optional() }),
  }
);

const createReturnRequest = tool(
  async ({ order_id, reason, resolution, replacement_product_id, replacement_product_name }, config) => {
    const { cid } = caller(config);
    // On resume this tool runs again from the top, so eligibility is re-checked against fresh data before anything is written.
    const e = await checkEligibility(cid, order_id);
    if (!e.found || !e.eligible) return { error: "Not eligible", reasons: e.reasons };
    if (!e.options[resolution]) return { error: `${resolution} is not allowed for this item.`, options: e.options };
    const allowedReason = e.allowed_reasons.find((r) => r.toLowerCase() === reason.toLowerCase());
    if (!allowedReason) return { error: "Reason not allowed by policy.", allowed_reasons: e.allowed_reasons };

    // Human-in-the-loop: pause the graph until the customer confirms or cancels in the UI.
    const isInstantResolution = resolution === "INSTANT_STORE_CREDIT" || resolution === "PARTIAL_REFUND";
    const isAutoApproved = !e.requires_manual_review && Boolean((e as any).smart_decision?.auto_approve_eligible);
    const decision = interrupt({
      type: "confirm_return",
      order_id,
      product_name: replacement_product_name ? `${e.product_name} → ${replacement_product_name}` : e.product_name,
      image_url: e.image_url,
      reason: allowedReason,
      resolution,
      requires_manual_review: e.requires_manual_review,
      auto_approved: isAutoApproved,
      instant_resolution: isInstantResolution,
    }) as { approved?: boolean };
    if (!decision?.approved) return { cancelled: true, message: "The customer cancelled. No case was created." };

    const created = await createCase(cid, e, allowedReason, resolution, {
      product_id: replacement_product_id,
      product_name: replacement_product_name,
    });
    const customer = await one("select customer_id,full_name,email,phone from customers where customer_id=$1", [cid]);
    if (customer)
      void notifyCustomerCaseCreated(customer, {
        ...created,
        order_id,
        product_id: e.product_id,
        product_name: e.product_name,
        resolution,
        reason: allowedReason,
      });

    if (created.status === CASE_STATUS.manualReview && customer && !(created as any).idempotent_replay) {
      const { sid } = caller(config);
      const escId = "ESC" + createHash("sha256").update(`${cid}:${created.case_id}`).digest("hex").slice(0, 10).toUpperCase();
      const escReason = `Manual review required for ${resolution} (${allowedReason})`;
      const escSummary = `${resolution} request ${created.case_id} for ${e.product_name} (Order ${order_id}) was flagged for manual review by policy/risk rules. Reason: ${allowedReason}.`;
      const escCreated = await one(
        `insert into app_escalations(escalation_id,customer_id,session_id,reason,summary,case_id)
         values($1,$2,$3,$4,$5,$6) on conflict(escalation_id) do nothing returning escalation_id`,
        [escId, cid, sid, escReason.slice(0, 500), escSummary.slice(0, 2000), created.case_id]
      ).catch(() => null);
      if (escCreated) {
        void notifySupportEscalation(customer, {
          escalation_id: escId,
          reason: escReason,
          summary: escSummary,
          order_id,
          case_id: created.case_id,
        }).then((sent) =>
          q("update app_escalations set notify_status=$1 where escalation_id=$2", [deliveryStatus(sent), escId]).catch(() => {})
        );
      }
    }

    if (!(created as any).idempotent_replay && !isInstantResolution) {
      const existingDelivery = await one("select id from app_delivery_tasks where return_id=$1 and task_type='pickup' limit 1", [
        created.case_id,
      ]);
      if (!existingDelivery) {
        const delId = `DEL-${Date.now().toString().slice(-6)}`;
        const pickupOtp = String(randomInt(100000, 999999));
        const otpHash = await bcrypt.hash(pickupOtp, 10);
        await q(
          `insert into app_delivery_tasks(id, return_id, order_id, product_name, product_sku, quantity, task_type, customer_name, phone, address, status, otp_hash)
           values($1, $2, $3, $4, $5, 1, 'pickup', $6, $7, $8, 'Pending', $9)`,
          [
            delId,
            created.case_id,
            order_id,
            e.product_name,
            e.product_id,
            customer?.full_name || "Customer",
            customer?.phone || "",
            "Registered Customer Address",
            otpHash,
          ]
        );
        const agent = await pickTeamMember("DELIVERY_OPERATIONS");
        if (customer) {
          void notifyDeliveryAgentAssigned(customer, {
            order_id,
            case_id: created.case_id,
            product_id: e.product_id,
            product_name: e.product_name,
            return_reason: allowedReason,
            request_type: resolution,
            agent_id: agent.id,
            agent_name: agent.name,
            agent_phone: agent.phone,
            pickup_id: delId,
            pickup_otp: pickupOtp,
            scheduled_pickup_date: new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
          });
        }
        void createServiceNowTicket({
          returnId: created.case_id,
          orderId: order_id,
          customerId: cid,
          team: "DELIVERY_OPERATIONS",
        });

        const nowIso = new Date().toISOString();
        void triggerDeliveryAgentAssign({
          event: resolution === "REFUND" ? "REFUND_REQUEST" : "REPLACEMENT_REQUEST",
          case_id: created.case_id,
          customer_id: cid,
          order_id,
          order_item_id: e.order_item_id ?? "",
          product_id: e.product_id,
          product_name: e.product_name,
          return_reason: allowedReason,
          return_status: created.status,
          refund_requested: resolution === "REFUND",
          refund_amount: e.total_amount ?? 0,
          refund_reason: allowedReason,
          pickup_required: true,
          pickup_address: {
            name: customer?.full_name || "Customer",
            phone: customer?.phone || "",
            address: "Registered Customer Address",
            city: agent.city || "",
            state: "",
            pincode: "",
          },
          created_at: nowIso,
          updated_at: nowIso,
        }).then(async (res) => {
          const d = res.data?.delivery_agent ?? res.data?.result ?? res.data?.data ?? res.data;
          const agId = d?.delivery_agent_id ?? d?.agent_id ?? agent.id;
          const agName = d?.delivery_agent_name ?? d?.agent_name ?? d?.name ?? agent.name;
          const agPhone = d?.delivery_agent_phone ?? d?.contact_number ?? d?.phone ?? agent.phone;
          const provider = d?.logistics_provider ?? "UPS";
          await q(
            `update return_requests
                set delivery_agent_id = $1,
                    delivery_agent_name = $2,
                    delivery_agent_phone = $3,
                    logistics_provider = $4,
                    pickup_status = 'ASSIGNED',
                    updated_at = $5
              where case_id = $6`,
            [agId, agName, agPhone, provider, new Date().toISOString(), created.case_id]
          ).catch(() => {});
        });
      }
    }
    return {
      ...created,
      resolution,
      auto_approved: isAutoApproved,
      instant_resolution: isInstantResolution,
      next_step:
        resolution === "INSTANT_STORE_CREDIT"
          ? "Instant store credit issued immediately. No pickup is required."
          : resolution === "PARTIAL_REFUND"
            ? "Instant partial refund (50%) issued immediately. You can keep the item with no pickup required."
            : created.status === CASE_STATUS.manualReview
              ? "A support agent will review the request."
              : isAutoApproved
                ? "Your return is auto-approved based on low risk and order eligibility. Pickup has been scheduled."
                : "Pickup will be scheduled after approval.",
    };
  },
  {
    name: "create_return_request",
    description:
      "Raise a return/refund/replacement/exchange case. For physical damage/defect reasons (DAMAGED, DEFECTIVE, SCRATCH_ITEM, MISSING_PARTS, EXPIRED), call this AFTER the 3 verification photos pass check_fraud_and_evidence. For NOT_AS_EXPECTED, WRONG_ITEM, or SIZE_ISSUE, call this directly once the order, reason, and allowed resolution are known. The customer is asked to confirm in the app before anything is written.",
    schema: z.object({
      order_id: z.string(),
      reason: z.string().describe("One of allowed_reasons from check_return_eligibility"),
      resolution: z.enum(RESOLUTIONS),
      replacement_product_id: z.string().optional().describe("Optional alternative replacement product_id chosen by the customer when original item is out of stock"),
      replacement_product_name: z.string().optional().describe("Optional alternative replacement product_name chosen by the customer when original item is out of stock"),
    }),
  }
);

async function buildEscalationCaseBrief(params: {
  cid: string;
  orderId?: string | null;
  caseId?: string | null;
  reason: string;
}) {
  const { cid, orderId, caseId, reason } = params;

  let resolvedOrderId = orderId || null;
  let returnRow: any = null;
  if (caseId) {
    returnRow = await one(
      `select case_id, order_id, product_name, return_reason, return_status, ai_defect_summary
         from return_requests where customer_id=$1 and case_id=$2 limit 1`,
      [cid, caseId]
    ).catch(() => null);
    if (!resolvedOrderId && returnRow?.order_id) resolvedOrderId = returnRow.order_id;
  }

  const orderRow = resolvedOrderId
    ? await one(
        `select o.order_id, o.order_status, o.total_amount, o.currency, o.delivered_at, p.product_name, p.category
           from orders o left join products p on p.product_id=o.product_id
          where o.customer_id=$1 and o.order_id=$2 limit 1`,
        [cid, resolvedOrderId]
      ).catch(() => null)
    : await one(
        `select o.order_id, o.order_status, o.total_amount, o.currency, o.delivered_at, p.product_name, p.category
           from orders o left join products p on p.product_id=o.product_id
          where o.customer_id=$1 order by o.delivered_at desc nulls last limit 1`,
        [cid]
      ).catch(() => null);

  const fraud = await evaluateCustomerFraudRisk(cid).catch(() => null);
  const qcRow = caseId
    ? await one<{ status: string; outcome: string | null; remarks: string | null }>(
        "select status, outcome, remarks from app_qc_items where return_id=$1 limit 1",
        [caseId]
      ).catch(() => null)
    : null;

  const recentDefect = resolvedOrderId ? (recentDefectSummaries.get(`${cid}:${resolvedOrderId}`) as any) : null;
  const aiSummary = returnRow?.ai_defect_summary ?? recentDefect ?? null;

  const evidenceVerdict = qcRow?.outcome
    ? {
        verdict: qcRow.outcome === "Approved" ? "APPROVED" : "REJECTED",
        defect_detected: qcRow.outcome === "Approved",
        summary: qcRow.remarks || `QC ${qcRow.outcome}`,
      }
    : aiSummary
      ? {
          verdict: aiSummary.is_blurry
            ? "REVIEW"
            : aiSummary.defect_detected && aiSummary.matches_claimed_reason
              ? "APPROVED"
              : "REVIEW",
          defect_detected: Boolean(aiSummary.defect_detected),
          severity: aiSummary.severity || "NONE",
          summary: aiSummary.summary || "AI visual inspection completed.",
        }
      : {
          verdict: "NO_EVIDENCE_SUBMITTED",
          defect_detected: false,
          summary: "No verification photos submitted yet.",
        };

  const daysSinceDelivery = orderRow?.delivered_at
    ? Math.floor((Date.now() - new Date(orderRow.delivered_at).getTime()) / 86_400_000)
    : null;

  let recommendedAction = "Review customer brief and resolve within 2-hour SLA.";
  if (fraud && (fraud.fraud_flag || fraud.risk_score >= MANUAL_REVIEW_RISK_SCORE)) {
    recommendedAction = "Manual verification required: high customer risk score — verify photo authenticity and serial/model before payout.";
  } else if (evidenceVerdict.verdict === "APPROVED") {
    recommendedAction = "Approve return/refund immediately — evidence verified and customer risk is low.";
  } else if (daysSinceDelivery !== null && daysSinceDelivery > 30) {
    recommendedAction = "Order is outside standard return window — offer a one-time store credit exception or manufacturer warranty referral.";
  } else if (/delay|stuck|pending|pickup/i.test(reason)) {
    recommendedAction = "Expedite logistics/warehouse handoff and send updated pickup/ETA confirmation to customer.";
  }

  return {
    generated_at: new Date().toISOString(),
    order_details: orderRow
      ? {
          order_id: orderRow.order_id,
          product_name: orderRow.product_name,
          category: orderRow.category,
          total_amount: Number(orderRow.total_amount ?? 0),
          currency: orderRow.currency || "USD",
          order_status: orderRow.order_status,
          days_since_delivery: daysSinceDelivery,
        }
      : null,
    fraud_assessment: fraud
      ? {
          risk_score: fraud.risk_score,
          risk_level: fraud.risk_level,
          return_rate_percent: fraud.return_rate_percent,
          fraud_flag: fraud.fraud_flag,
        }
      : null,
    evidence_verdict: evidenceVerdict,
    recommended_action: recommendedAction,
  };
}

const escalateToHuman = tool(
  async ({ reason, summary, order_id, case_id }, config) => {
    const { cid, sid } = caller(config);
    const customer = await one("select customer_id,full_name,email,phone from customers where customer_id=$1", [cid]);
    if (!customer) return { error: "Customer not found." };
    // Derived from the tool call id: if a confirm/cancel resume re-runs this step, the escalation (and its email) is not repeated.
    const callId = config.toolCall?.id ?? randomBytes(8).toString("hex");
    const escalation_id = "ESC" + createHash("sha256").update(`${cid}:${callId}`).digest("hex").slice(0, 10).toUpperCase();
    const caseBrief = await buildEscalationCaseBrief({ cid, orderId: order_id, caseId: case_id, reason });

    let created: any = null;
    try {
      created = await one(
        `insert into app_escalations(escalation_id,customer_id,session_id,reason,summary,case_id,case_brief) values($1,$2,$3,$4,$5,$6,$7::jsonb)
         on conflict(escalation_id) do nothing returning escalation_id`,
        [escalation_id, cid, sid, reason.slice(0, 500), summary.slice(0, 2000), case_id ?? null, JSON.stringify(caseBrief)]
      );
    } catch {
      created = await one(
        `insert into app_escalations(escalation_id,customer_id,session_id,reason,summary,case_id) values($1,$2,$3,$4,$5,$6)
         on conflict(escalation_id) do nothing returning escalation_id`,
        [escalation_id, cid, sid, reason.slice(0, 500), summary.slice(0, 2000), case_id ?? null]
      );
    }
    if (!created) {
      const existing = await one("select notify_status, status from app_escalations where escalation_id=$1", [escalation_id]);
      return {
        escalation_id,
        support_notified: existing?.notify_status === "sent",
        status: existing?.status || "OPEN",
        expected_sla: "Within 2 business hours",
        reason,
        case_id: case_id ?? null,
        case_brief: caseBrief,
      };
    }
    const sent = await notifySupportEscalation(customer, { escalation_id, reason, summary, order_id, case_id, case_brief: caseBrief });
    await q("update app_escalations set notify_status=$1 where escalation_id=$2", [deliveryStatus(sent), escalation_id]);
    return {
      escalation_id,
      support_notified: sent.ok,
      status: "OPEN",
      expected_sla: "Within 2 business hours",
      reason,
      case_id: case_id ?? null,
      case_brief: caseBrief,
    };
  },
  {
    name: "escalate_to_human",
    description:
      "Hand the conversation to a human support agent: records an escalation and emails the support team. Use when the customer asks for a human or you cannot resolve the issue.",
    schema: z.object({
      reason: z.string().describe("One sentence: why this is escalated"),
      summary: z.string().describe("2-3 sentence summary of the conversation for the support team"),
      order_id: z.string().optional(),
      case_id: z.string().optional(),
    }),
  }
);

/* ---- Long-term memory, written "in the hot path" (LangGraph memory docs): facts the customer wants kept across conversations ---- */

const saveMemory = tool(
  async ({ fact }, config) => {
    const { cid } = caller(config);
    const store = getStore()!;
    const ns = memoryNamespace(cid);
    const text = fact.trim().slice(0, 300);
    // Same fact -> same key, so repeating it does not create duplicates.
    const memory_id = createHash("sha256").update(text.toLowerCase()).digest("hex").slice(0, 10);
    const existing = await store.search(ns, { limit: MEMORY_LIMIT });
    if (existing.length >= MEMORY_LIMIT && !existing.some((m) => m.key === memory_id))
      return { error: `Memory is full (${MEMORY_LIMIT} items). Ask the customer which saved item to forget first.` };
    await store.put(ns, memory_id, { text, saved_at: new Date().toISOString() });
    return { saved: true, memory_id };
  },
  {
    name: "save_memory",
    description:
      "Remember one lasting fact or preference about the customer for future conversations (e.g. preferred contact channel or language, a recurring issue). Never store payment details, passwords or other sensitive data.",
    schema: z.object({ fact: z.string().min(3).describe("One short sentence, written about the customer, e.g. 'Prefers to be contacted by email.'") }),
  }
);

const deleteMemory = tool(
  async ({ memory_id }, config) => {
    const { cid } = caller(config);
    const store = getStore()!;
    if (!(await store.get(memoryNamespace(cid), memory_id))) return { error: "No saved memory with that id." };
    await store.delete(memoryNamespace(cid), memory_id);
    return { deleted: true, memory_id };
  },
  {
    name: "delete_memory",
    description: "Forget one saved memory about the customer, by the id shown in square brackets in the remembered list.",
    schema: z.object({ memory_id: z.string() }),
  }
);

const checkFraudAndEvidence = tool(
  async ({ order_id, reason, front_image_url, back_image_url, damage_image_url, unboxing_video_url }, config) => {
    const { cid } = caller(config);
    const [customerFraud, orderInfo, elig] = await Promise.all([
      evaluateCustomerFraudRisk(cid),
      one(
        `select o.order_id, o.delivered_at, p.product_name, p.image_url as catalog_image_url,
                pv.model_number, pv.barcode
           from orders o
           left join products p on p.product_id=o.product_id
           left join product_variants pv on pv.product_id=o.product_id
          where o.order_id=$1 and o.customer_id=$2
          limit 1`,
        [order_id, cid]
      ),
      checkEligibility(cid, order_id),
    ]);

    if (!orderInfo) return { error: `Order ${order_id} not found on your account.` };

    const pipelineResult = await runFullEvidencePipeline({
      front_image_url,
      back_image_url,
      damage_image_url,
      unboxing_video_url,
      claimed_reason: reason,
      catalog_image_url: orderInfo.catalog_image_url,
      expected_product_name: orderInfo.product_name || "Unknown Product",
      customer_id: cid,
      order_id,
      delivered_at: orderInfo.delivered_at,
      expected_model_number: orderInfo.model_number,
      expected_barcode: orderInfo.barcode,
    });

    const evidenceImages = [front_image_url, back_image_url, damage_image_url].filter(Boolean);
    recentDefectSummaries.set(`${cid}:${order_id}`, {
      ...(pipelineResult.ai_defect_summary ?? {
        is_blurry: false,
        blur_reason: null,
        extracted_model_or_serial: null,
        matches_expected_variant: null,
        defect_detected: pipelineResult.stage3_defect_check?.passed ?? false,
        defect_type: reason,
        severity: "MEDIUM",
        matches_claimed_reason: true,
        summary: pipelineResult.routing_reason || "Evidence checked.",
      }),
      evidence_images: evidenceImages,
    });

    const isRejected = pipelineResult.final_decision.startsWith("REJECTED");
    const isReview = pipelineResult.final_decision === "REVIEW" || customerFraud.requires_manual_review;

    return {
      order_id,
      product_name: orderInfo.product_name,
      catalog_image: orderInfo.catalog_image_url,
      customer_risk_profile: {
        loyalty_tier: customerFraud.loyalty_tier,
        total_orders: customerFraud.total_orders,
        total_returns: customerFraud.total_returns,
        total_refunds: customerFraud.total_refunds,
        total_replacements: customerFraud.total_replacements,
        return_rate_percent: customerFraud.return_rate_percent,
        risk_level: customerFraud.risk_level,
        risk_score: customerFraud.risk_score,
        flagged_fraud: customerFraud.fraud_flag,
        reasons: customerFraud.reasons,
      },
      stage1_authenticity: pipelineResult.stage1_authenticity,
      stage2_product_match: pipelineResult.stage2_product_match,
      stage3_defect_check: pipelineResult.stage3_defect_check,
      final_decision: pipelineResult.final_decision,
      rejection_reason: pipelineResult.rejection_reason,
      confidence_score: pipelineResult.confidence_score ?? null,
      routing_decision: pipelineResult.routing_decision ?? (isRejected ? "REJECTED" : isReview ? "MANUAL_REVIEW" : "AUTO_APPROVE"),
      routing_reason: pipelineResult.routing_reason ?? null,
      ai_defect_summary: pipelineResult.ai_defect_summary ?? null,
      requires_manual_review: isReview && !isRejected,
      db_eligibility: elig.found
        ? {
            eligible: elig.eligible,
            reasons: elig.reasons,
            refund_allowed: elig.options.REFUND,
            replacement_allowed: elig.options.REPLACEMENT,
            exchange_allowed: elig.options.EXCHANGE,
          }
        : null,
      notes: pipelineResult.notes,
      summary: isRejected
        ? `Request Blocked: ${pipelineResult.rejection_reason}`
        : isReview
        ? "Submitted for manual specialist review (borderline match or elevated customer risk)."
        : "All visual evidence and fraud criteria passed successfully.",
    };
  },
  {
    name: "check_fraud_and_evidence",
    description:
      "Full 3-stage validation pipeline: 1. Sightengine AI authenticity check (detects GenAI / DALL-E / Midjourney fakes), 2. OpenAI CLIP visual catalog matching (cosine similarity), 3. CLIP Zero-Shot damage defect verification, plus customer fraud analysis.",
    schema: z.object({
      order_id: z.string().describe("Order ID of the claimed item"),
      reason: z.string().describe("Claimed issue reason: Damaged, Scratches, Wrong Item, etc."),
      front_image_url: z.string().describe("URL or file path of the front product photo"),
      back_image_url: z.string().describe("URL or file path of the back product photo (serial numbers/labels)"),
      damage_image_url: z.string().describe("URL or file path showing the specific damage, scratch or defect"),
      unboxing_video_url: z.string().optional().describe("URL or reference to the recorded unboxing video"),
    }),
  }
);

const cancelReturnRequest = tool(
  async ({ case_id }, config) => {
    const { cid } = caller(config);
    const target = case_id
      ? await one(
          "select case_id, order_id, product_name, return_status from return_requests where customer_id=$1 and case_id=$2",
          [cid, case_id]
        )
      : await one(
          "select case_id, order_id, product_name, return_status from return_requests where customer_id=$1 and coalesce(return_status,'') <> all($2) order by created_at desc limit 1",
          [cid, CLOSED_CASE_STATUSES]
        );
    if (!target) return { cancelled: false, message: "No open return request was found to cancel." };
    if (CLOSED_CASE_STATUSES.includes(String(target.return_status).toUpperCase())) {
      return { cancelled: false, message: `Case ${target.case_id} is already ${target.return_status}.` };
    }
    const now = new Date().toISOString();
    await Promise.all([
      q("update return_requests set return_status='CANCELLED', updated_at=$1 where customer_id=$2 and case_id=$3", [now, cid, target.case_id]),
      q("update refund_requests set status='CANCELLED', updated_at=$1 where customer_id=$2 and case_id=$3", [now, cid, target.case_id]),
      q("update replacement_requests set status='CANCELLED', updated_at=$1 where customer_id=$2 and case_id=$3", [now, cid, target.case_id]),
    ]);
    return { cancelled: true, case_id: target.case_id, order_id: target.order_id, product_name: target.product_name, status: "CANCELLED" };
  },
  {
    name: "cancel_return_request",
    description: "Cancel an open return/refund/replacement case for the customer. Use when the customer asks to cancel an existing open case.",
    schema: z.object({ case_id: z.string().optional().describe("Optional case_id (e.g. CASE000012). Defaults to the latest open case.") }),
  }
);

const checkReplacementStockAndAlternatives = tool(
  async ({ product_id, category }, config) => {
    const cid = caller(config).cid;
    const stockRow = await one<{ n: number }>(
      "select coalesce(sum(available_quantity), 0)::int n from product_variants where product_id = $1",
      [product_id]
    );
    const available = Number(stockRow?.n ?? 0);

    let variants: any[] = [];
    try {
      variants = await q(
        `select sku_id, variant_name, color, model_number, size, storage, unit_price, available_quantity
           from product_variants
          where product_id = $1 and available_quantity > 0
          order by available_quantity desc
          limit 5`,
        [product_id]
      );
    } catch {
      variants = await q(
        "select product_id, available_quantity from product_variants where product_id = $1 and available_quantity > 0 limit 5",
        [product_id]
      );
    }

    if (available > 0) {
      return { in_stock: true, product_id, available_quantity: available, variants };
    }

    const prod = await one<{ category: string | null; base_price: number | null; brand: string | null }>(
      "select category, base_price, brand from products where product_id = $1",
      [product_id]
    ).catch(() => null);
    const cat = category || prod?.category || "";
    const refPrice = Number(prod?.base_price ?? 0);
    let alternatives: any[] = [];
    try {
      alternatives = await q(
        `with cust_cats as (
           select distinct lower(p2.category) as cat
             from orders o2 join products p2 on p2.product_id = o2.product_id
            where o2.customer_id = $4
         )
         select p.product_id, p.product_name, p.category, p.brand, p.base_price, p.image_url,
                pv.color, pv.model_number, pv.variant_name, pv.available_quantity::int as available_quantity
           from products p
           join product_variants pv on pv.product_id = p.product_id
          where pv.available_quantity > 0
            and p.product_id <> $1
            and ($2::text = '' or lower(p.category) = lower($2))
          order by
            case when lower(p.category) in (select cat from cust_cats) then 0 else 1 end,
            abs(coalesce(p.base_price, 0) - $3) asc,
            pv.available_quantity desc,
            p.product_id asc
          limit 4`,
        [product_id, cat, refPrice, cid]
      );
    } catch {
      alternatives = await q(
        `select p.product_id, p.product_name, p.category, p.image_url,
                sum(pv.available_quantity)::int as available_quantity
           from products p
           join product_variants pv on pv.product_id = p.product_id
          where pv.available_quantity > 0
            and p.product_id <> $1
            and ($2::text = '' or lower(p.category) = lower($2))
          group by p.product_id, p.product_name, p.category, p.image_url
          order by available_quantity desc
          limit 4`,
        [product_id, cat]
      );
    }

    if (alternatives.length === 0) {
      alternatives = await q(
        `select p.product_id, p.product_name, p.category, p.brand, p.base_price, p.image_url,
                pv.color, pv.model_number, pv.variant_name, pv.available_quantity::int as available_quantity
           from products p
           join product_variants pv on pv.product_id = p.product_id
          where pv.available_quantity > 0
            and p.product_id <> $1
          order by abs(coalesce(p.base_price, 0) - $2) asc, pv.available_quantity desc, p.product_id asc
          limit 4`,
        [product_id, refPrice]
      ).catch(() => []);
    }

    const [custRow, latestOrder] = await Promise.all([
      one<{ risk_profile: any }>("select risk_profile from customers where customer_id = $1", [cid]).catch(() => null),
      one<{ total_amount: number | null; currency: string | null }>(
        "select total_amount, currency from orders where customer_id = $1 and product_id = $2 order by delivered_at desc nulls last limit 1",
        [cid, product_id]
      ).catch(() => null),
    ]);
    const risk = custRow?.risk_profile ?? {};
    const riskScore = Number(risk.risk_score ?? 0);
    const riskLevel = String(risk.risk_level ?? (riskScore >= MANUAL_REVIEW_RISK_SCORE ? "HIGH" : riskScore >= LOW_RISK_MAX_SCORE ? "MEDIUM" : "LOW")).toUpperCase();
    const orderVal = Number(latestOrder?.total_amount ?? refPrice ?? 0);
    const instantEligible = riskLevel === "LOW" && riskScore < LOW_RISK_MAX_SCORE && orderVal > 0 && orderVal <= INSTANT_RESOLUTION_MAX_ORDER_VALUE;
    const partialAmt = Math.round(orderVal * PARTIAL_REFUND_RATIO * 100) / 100;

    const instant_refund_options = [
      ...(instantEligible
        ? [
            { resolution: "INSTANT_STORE_CREDIT", label: "Instant Store Credit (100%, no pickup wait)", amount: orderVal },
            { resolution: "PARTIAL_REFUND", label: "Instant Partial Refund (50%, keep item)", amount: partialAmt },
          ]
        : []),
      { resolution: "REFUND", label: "Full Refund", amount: orderVal },
    ];

    return {
      in_stock: false,
      product_id,
      available_quantity: 0,
      message: "This product is currently out of stock for replacement.",
      alternatives,
      instant_refund_options,
    };
  },
  {
    name: "check_replacement_stock_and_alternatives",
    description:
      "Check stock availability for a replacement product. If out of stock, returns personalized related in-stock products ranked by category, price band, and customer purchase history.",
    schema: z.object({
      product_id: z.string(),
      category: z.string().optional(),
    }),
  }
);

const getTrendingProducts = tool(
  async ({ exclude_product_id, category, limit }, config) => {
    const cid = caller(config).cid;
    const refProd = exclude_product_id
      ? await one<{ base_price: number | null }>("select base_price from products where product_id=$1", [exclude_product_id]).catch(() => null)
      : null;
    const refPrice = Number(refProd?.base_price ?? 0);

    let items: any[] = [];
    try {
      items = await q(
        `with cust_hist as (
           select distinct lower(p2.category) as cat, lower(coalesce(p2.brand, '')) as brand
             from orders o2 join products p2 on p2.product_id = o2.product_id
            where o2.customer_id = $4
         )
         select p.product_id, p.product_name, p.category, p.brand, p.base_price, p.image_url,
                coalesce(sum(pv.available_quantity), 0)::int as available_quantity
           from products p
           join product_variants pv on pv.product_id = p.product_id
          where pv.available_quantity > 0
            and ($1::text is null or p.product_id <> $1)
          group by p.product_id, p.product_name, p.category, p.brand, p.base_price, p.image_url
          order by
            case when $2::text is not null and lower(p.category) = lower($2) then 0
                 when lower(p.category) in (select cat from cust_hist) then 1
                 else 2 end,
            case when $5::numeric > 0 then abs(coalesce(p.base_price, 0) - $5::numeric) else 0 end asc,
            available_quantity desc,
            p.product_id asc
          limit $3`,
        [exclude_product_id ?? null, category ?? null, limit, cid, refPrice]
      );
    } catch {
      items = await q(
        `select p.product_id, p.product_name, p.category, p.image_url,
                coalesce(sum(pv.available_quantity), 0)::int as available_quantity
           from products p
           join product_variants pv on pv.product_id = p.product_id
          where pv.available_quantity > 0
            and ($1::text is null or p.product_id <> $1)
          group by p.product_id, p.product_name, p.category, p.image_url
          order by available_quantity desc
          limit $2`,
        [exclude_product_id ?? null, limit]
      );
    }
    return { trending_products: items };
  },
  {
    name: "get_trending_products",
    description:
      "Fetch personalized in-stock products ranked by category, price band, and customer purchase history to recommend after a refund.",
    schema: z.object({
      exclude_product_id: z.string().optional(),
      category: z.string().optional(),
      limit: z.number().int().min(1).max(6).default(3),
    }),
  }
);

const reschedulePickup = tool(
  async ({ case_id, pickup_date, pickup_slot, pickup_address }, config) => {
    const { cid } = caller(config);
    const target = case_id
      ? await one(
          `select case_id, order_id, product_name, return_status, pickup_status
             from return_requests
            where customer_id=$1 and case_id=$2 limit 1`,
          [cid, case_id]
        )
      : await one(
          `select case_id, order_id, product_name, return_status, pickup_status
             from return_requests
            where customer_id=$1 and upper(return_status) not in ('CANCELLED','REJECTED','COMPLETED','CLOSED','REFUNDED','REPLACED')
            order by created_at desc limit 1`,
          [cid]
        );
    if (!target) return { error: case_id ? `No return case ${case_id} found on your account.` : "No open return case found to reschedule." };
    if (CLOSED_CASE_STATUSES.includes(String(target.return_status || "").toUpperCase())) {
      return { error: `Case ${target.case_id} is already ${target.return_status} and cannot be rescheduled.` };
    }

    const delTask = await one<{ id: string; status: string; address: string }>(
      "select id, status, address from app_delivery_tasks where return_id=$1 and task_type='pickup' limit 1",
      [target.case_id]
    );
    if (delTask?.status === "Completed" || String(target.pickup_status || "").toUpperCase() === "COMPLETED") {
      return { error: `Pickup for ${target.case_id} is already completed and cannot be rescheduled.` };
    }

    const now = new Date().toISOString();
    const newAddress = pickup_address?.trim() || delTask?.address || "Registered Customer Address";
    if (delTask) {
      await q("update app_delivery_tasks set address=$1 where id=$2", [newAddress, delTask.id]);
    }
    await q("update return_requests set pickup_status='RESCHEDULED', updated_at=$1 where customer_id=$2 and case_id=$3", [
      now,
      cid,
      target.case_id,
    ]);

    return {
      rescheduled: true,
      case_id: target.case_id,
      order_id: target.order_id,
      product_name: target.product_name,
      pickup_date: pickup_date || new Date(Date.now() + 86_400_000).toISOString().slice(0, 10),
      pickup_slot: pickup_slot || "Morning (9 AM - 12 PM)",
      pickup_address: newAddress,
    };
  },
  {
    name: "reschedule_pickup",
    description: "Reschedule pickup date/time slot or update the pickup address for an open return case before pickup is completed.",
    schema: z.object({
      case_id: z.string().optional().describe("Optional case_id (e.g. CASE000012). Defaults to the latest open return case."),
      pickup_date: z.string().optional().describe("Requested pickup date (YYYY-MM-DD)"),
      pickup_slot: z.string().optional().describe("Preferred time slot, e.g. Morning (9 AM - 12 PM), Afternoon (12 PM - 4 PM), Evening (4 PM - 8 PM)"),
      pickup_address: z.string().optional().describe("Updated pickup address if the customer wants to change it"),
    }),
  }
);

const updateReturnRequest = tool(
  async ({ case_id, new_resolution }, config) => {
    const { cid } = caller(config);
    const target = case_id
      ? await one(
          `select case_id, order_id, product_id, product_name, return_reason, return_status, pickup_status, replacement_requested
             from return_requests
            where customer_id=$1 and case_id=$2 limit 1`,
          [cid, case_id]
        )
      : await one(
          `select case_id, order_id, product_id, product_name, return_reason, return_status, pickup_status, replacement_requested
             from return_requests
            where customer_id=$1 and upper(return_status) not in ('CANCELLED','REJECTED','COMPLETED','CLOSED','REFUNDED','REPLACED')
            order by created_at desc limit 1`,
          [cid]
        );
    if (!target) return { error: case_id ? `No return case ${case_id} found on your account.` : "No open return case found to update." };
    if (CLOSED_CASE_STATUSES.includes(String(target.return_status || "").toUpperCase())) {
      return { error: `Case ${target.case_id} is already ${target.return_status} and cannot be modified.` };
    }

    const delTask = await one<{ status: string }>(
      "select status from app_delivery_tasks where return_id=$1 and task_type='pickup' limit 1",
      [target.case_id]
    );
    if (delTask?.status === "Completed" || String(target.pickup_status || "").toUpperCase() === "COMPLETED") {
      return { error: `Pickup for ${target.case_id} is already completed; resolution cannot be switched now.` };
    }

    const currentResolution = target.replacement_requested ? "REPLACEMENT" : "REFUND";
    if (currentResolution === new_resolution) {
      return { updated: false, message: `Case ${target.case_id} is already set to ${new_resolution}.`, case_id: target.case_id };
    }

    const prod = await one<{ category: string | null; vendor_id: string | null }>(
      "select category, vendor_id from products where product_id=$1",
      [target.product_id]
    ).catch(() => null);
    if (prod?.category) {
      const rule = await one<{ refund_allowed: boolean; replacement_allowed: boolean }>(
        `select refund_allowed, replacement_allowed from policy_rules
          where active and lower(category)=lower($1)
            and (rule_type='COMMON' or vendor_id=$2)
          order by case when rule_type='VENDOR' and vendor_id=$2 then 0 else 1 end
          limit 1`,
        [prod.category, prod.vendor_id ?? ""]
      ).catch(() => null);
      if (rule) {
        if (new_resolution === "REFUND" && !rule.refund_allowed) return { error: "Refund is not allowed by policy for this category." };
        if (new_resolution === "REPLACEMENT" && !rule.replacement_allowed) return { error: "Replacement is not allowed by policy for this category." };
      }
    }

    if (new_resolution === "REPLACEMENT") {
      const stockRow = await one<{ n: number }>(
        "select coalesce(sum(available_quantity), 0)::int n from product_variants where product_id=$1",
        [target.product_id]
      ).catch(() => ({ n: 1 }));
      if (Number(stockRow?.n ?? 0) <= 0) {
        return { error: `${target.product_name} is currently out of stock for replacement.` };
      }
    }

    const now = new Date().toISOString();
    await q(
      "update return_requests set replacement_requested=$1, refund_requested=$2, updated_at=$3 where customer_id=$4 and case_id=$5",
      [new_resolution === "REPLACEMENT", new_resolution === "REFUND", now, cid, target.case_id]
    );

    if (new_resolution === "REPLACEMENT") {
      await q("update refund_requests set status='CANCELLED', updated_at=$1 where customer_id=$2 and case_id=$3", [now, cid, target.case_id]);
      const existingRep = await one("select case_id from replacement_requests where case_id=$1 limit 1", [target.case_id]);
      if (existingRep) {
        await q("update replacement_requests set status='INITIATED', updated_at=$1 where customer_id=$2 and case_id=$3", [now, cid, target.case_id]);
      } else {
        await q(
          `insert into replacement_requests(case_id, customer_id, order_id, original_product_id, original_product_name, replacement_product_id, replacement_product_name, stock_status, status, created_at, updated_at)
           values($1, $2, $3, $4, $5, $4, $5, 'IN_STOCK', 'INITIATED', $6, $6)`,
          [target.case_id, cid, target.order_id, target.product_id, target.product_name, now]
        ).catch(() => {});
      }
    } else {
      await q("update replacement_requests set status='CANCELLED', updated_at=$1 where customer_id=$2 and case_id=$3", [now, cid, target.case_id]);
      const existingRef = await one("select case_id from refund_requests where case_id=$1 limit 1", [target.case_id]);
      if (existingRef) {
        await q("update refund_requests set status='INITIATED', updated_at=$1 where customer_id=$2 and case_id=$3", [now, cid, target.case_id]);
      } else {
        const orderRow = await one<{ total_amount: number }>("select total_amount from orders where order_id=$1 limit 1", [target.order_id]).catch(() => null);
        await q(
          `insert into refund_requests(case_id, customer_id, order_id, product_id, product_name, original_product_name, refund_amount, status, created_at, updated_at)
           values($1, $2, $3, $4, $5, $5, $6, 'INITIATED', $7, $7)`,
          [target.case_id, cid, target.order_id, target.product_id, target.product_name, orderRow?.total_amount ?? 0, now]
        ).catch(() => {});
      }
    }

    return {
      updated: true,
      case_id: target.case_id,
      order_id: target.order_id,
      product_name: target.product_name,
      previous_resolution: currentResolution,
      new_resolution,
    };
  },
  {
    name: "update_return_request",
    description: "Switch an open return case between REFUND and REPLACEMENT before pickup is completed.",
    schema: z.object({
      case_id: z.string().optional().describe("Optional case_id (e.g. CASE000012). Defaults to the latest open return case."),
      new_resolution: z.enum(["REFUND", "REPLACEMENT"]).describe("Target resolution type in English: REFUND or REPLACEMENT"),
    }),
  }
);

export const tools = [listMyOrders, checkReturnEligibility, getReturnPolicy, getMyCases, checkFraudAndEvidence, createReturnRequest, cancelReturnRequest, reschedulePickup, updateReturnRequest, checkReplacementStockAndAlternatives, getTrendingProducts, escalateToHuman, saveMemory, deleteMemory];

export const POLICY_TOOLS = [getReturnPolicy];
export const ORDER_CASE_TOOLS = [listMyOrders, checkReturnEligibility, getMyCases, cancelReturnRequest, reschedulePickup, updateReturnRequest];
export const RETURN_EVIDENCE_TOOLS = [listMyOrders, checkReturnEligibility, checkFraudAndEvidence, createReturnRequest, cancelReturnRequest, reschedulePickup, updateReturnRequest, checkReplacementStockAndAlternatives, getTrendingProducts];
export const GENERAL_SUPPORT_TOOLS = [listMyOrders, getMyCases, getReturnPolicy, escalateToHuman, saveMemory, deleteMemory];
