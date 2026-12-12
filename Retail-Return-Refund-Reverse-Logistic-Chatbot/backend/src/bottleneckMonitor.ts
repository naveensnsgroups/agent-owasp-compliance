import { q, one } from "./db";
import { CLOSED_CASE_STATUSES } from "./domain";
import { publishCustomerLiveUpdateByCase } from "./liveUpdates";

export type BottleneckAlert = {
  case_id: string;
  order_id: string;
  product_name: string;
  customer_id: string;
  event_type: "DELAY_PICKUP" | "DELAY_WAREHOUSE_INTAKE" | "DELAY_QC_BACKLOG" | "DELAY_REFUND_PAYOUT";
  title: string;
  message: string;
  stage: string;
  hours_delayed: number;
  revised_eta: string;
  can_reschedule: boolean;
};

const STALL_THRESHOLD_HOURS = 24;

export async function detectCustomerBottlenecks(customerId?: string): Promise<BottleneckAlert[]> {
  const closedList = CLOSED_CASE_STATUSES.map((s) => s.toUpperCase());
  const rows = await q<{
    case_id: string;
    order_id: string;
    product_name: string;
    customer_id: string;
    return_status: string;
    pickup_status: string | null;
    replacement_requested: boolean | null;
    created_at: string;
    updated_at: string | null;
  }>(
    `select case_id, order_id, product_name, customer_id, return_status, pickup_status, replacement_requested, created_at, updated_at
       from return_requests
      where ($1::text is null or customer_id = $1)
        and upper(coalesce(return_status, '')) <> all($2)
      order by created_at desc
      limit 50`,
    [customerId ?? null, closedList]
  ).catch(() => []);

  if (!rows.length) return [];

  const caseIds = rows.map((r) => r.case_id);
  const [deliveryTasks, warehouseReturns, qcItems, accountantRefunds] = await Promise.all([
    q(`select return_id, status, completed_at, created_at from app_delivery_tasks where return_id = any($1) and task_type = 'pickup'`, [caseIds]).catch(() => []),
    q(`select return_id, status, received_at, created_at from app_warehouse_returns where return_id = any($1)`, [caseIds]).catch(() => []),
    q(`select return_id, status, outcome, submitted_at, created_at from app_qc_items where return_id = any($1)`, [caseIds]).catch(() => []),
    q(`select return_id, status, updated_at, created_at from app_accountant_refunds where return_id = any($1)`, [caseIds]).catch(() => []),
  ]);

  const delMap = new Map<string, any>(deliveryTasks.map((d: any) => [d.return_id, d]));
  const whMap = new Map<string, any>(warehouseReturns.map((w: any) => [w.return_id, w]));
  const qcMap = new Map<string, any>(qcItems.map((c: any) => [c.return_id, c]));
  const accMap = new Map<string, any>(accountantRefunds.map((a: any) => [a.return_id, a]));

  const alerts: BottleneckAlert[] = [];
  const now = Date.now();

  for (const r of rows) {
    const del = delMap.get(r.case_id);
    const wh = whMap.get(r.case_id);
    const qc = qcMap.get(r.case_id);
    const acc = accMap.get(r.case_id);

    const pickupCompleted =
      del?.status === "Completed" ||
      String(r.pickup_status || "").toUpperCase() === "COMPLETED" ||
      String(r.pickup_status || "").toUpperCase() === "PICKED_UP" ||
      Boolean(wh);
    const whReceived = wh?.status === "Received" || Boolean(qc);
    const qcDone = Boolean(qc?.outcome) || qc?.status === "Completed";
    const qcApproved = qc?.outcome === "Approved";
    const accPending = acc && acc.status === "Pending Confirmation";

    const hoursSince = (ts?: string | null) =>
      ts ? Math.max(0, Math.round((now - new Date(ts).getTime()) / 3_600_000)) : 0;

    if (!pickupCompleted) {
      const hrs = hoursSince(del?.created_at ?? r.created_at);
      if (hrs >= STALL_THRESHOLD_HOURS) {
        const revisedEta = "2–4 business days (you can reschedule pickup below)";
        alerts.push({
          case_id: r.case_id,
          order_id: r.order_id,
          product_name: r.product_name,
          customer_id: r.customer_id,
          event_type: "DELAY_PICKUP",
          title: "Pickup Delayed",
          message: `Pickup for ${r.product_name} (Case ${r.case_id}) has been pending for ${Math.floor(hrs / 24)} day(s). Revised ETA: ${revisedEta}.`,
          stage: "Pickup Scheduled",
          hours_delayed: hrs,
          revised_eta: revisedEta,
          can_reschedule: true,
        });
      }
    } else if (!whReceived) {
      const hrs = hoursSince(del?.completed_at ?? wh?.created_at ?? r.updated_at ?? r.created_at);
      if (hrs >= STALL_THRESHOLD_HOURS) {
        const revisedEta = "3–4 business days (in transit to warehouse)";
        alerts.push({
          case_id: r.case_id,
          order_id: r.order_id,
          product_name: r.product_name,
          customer_id: r.customer_id,
          event_type: "DELAY_WAREHOUSE_INTAKE",
          title: "Warehouse Intake Pending",
          message: `Your ${r.product_name} (Case ${r.case_id}) is taking longer than usual to check in at the return warehouse. Revised ETA: ${revisedEta}.`,
          stage: "Picked Up",
          hours_delayed: hrs,
          revised_eta: revisedEta,
          can_reschedule: false,
        });
      }
    } else if (!qcDone) {
      const hrs = hoursSince(qc?.created_at ?? wh?.received_at ?? r.updated_at ?? r.created_at);
      if (hrs >= STALL_THRESHOLD_HOURS) {
        const revisedEta = "2–3 business days (QC backlog)";
        alerts.push({
          case_id: r.case_id,
          order_id: r.order_id,
          product_name: r.product_name,
          customer_id: r.customer_id,
          event_type: "DELAY_QC_BACKLOG",
          title: "Quality Check Backlog",
          message: `Quality inspection for ${r.product_name} (Case ${r.case_id}) is experiencing a warehouse QC backlog (${Math.floor(hrs / 24)} day(s) in queue). Revised ETA: ${revisedEta}.`,
          stage: "Warehouse Received",
          hours_delayed: hrs,
          revised_eta: revisedEta,
          can_reschedule: false,
        });
      }
    } else if (qcApproved && accPending && !r.replacement_requested) {
      const hrs = hoursSince(acc?.created_at ?? qc?.submitted_at ?? r.updated_at);
      if (hrs >= STALL_THRESHOLD_HOURS) {
        const revisedEta = "1–2 business days (finance payout queue)";
        alerts.push({
          case_id: r.case_id,
          order_id: r.order_id,
          product_name: r.product_name,
          customer_id: r.customer_id,
          event_type: "DELAY_REFUND_PAYOUT",
          title: "Refund Payout Pending",
          message: `Your approved refund for ${r.product_name} (Case ${r.case_id}) is awaiting finance confirmation. Revised ETA: ${revisedEta}.`,
          stage: "QC Passed",
          hours_delayed: hrs,
          revised_eta: revisedEta,
          can_reschedule: false,
        });
      }
    }
  }

  return alerts;
}

export async function scanAndNotifyBottlenecks(): Promise<number> {
  const alerts = await detectCustomerBottlenecks();
  let sentCount = 0;

  for (const a of alerts) {
    const recent = await one<{ id: number }>(
      `select id from app_chat_live_updates
        where case_id = $1 and event_type = $2
          and created_at >= now() - interval '24 hours'
        limit 1`,
      [a.case_id, a.event_type]
    ).catch(() => null);

    if (!recent) {
      await publishCustomerLiveUpdateByCase({
        caseId: a.case_id,
        eventType: a.event_type,
        title: a.title,
        message: a.message,
        stage: a.stage,
      });
      sentCount++;
    }
  }
  return sentCount;
}

export function startBottleneckMonitor(intervalMs = 15 * 60 * 1000): () => void {
  const initial = setTimeout(() => void scanAndNotifyBottlenecks().catch(() => {}), 10_000);
  initial.unref();
  const timer = setInterval(() => void scanAndNotifyBottlenecks().catch(() => {}), intervalMs);
  timer.unref();
  return () => {
    clearTimeout(initial);
    clearInterval(timer);
  };
}
