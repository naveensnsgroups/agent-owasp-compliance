import { env } from "./config";
import { q } from "./db";
import { redactPii } from "./pii";
import { executeWebhookWithRetry } from "./queue";

export type NotifyResult = { ok: boolean; status?: number; error?: string };

/** Short delivery status stored next to the record that triggered the email. */
export const deliveryStatus = (r: NotifyResult) => (r.ok ? "sent" : `failed: ${r.status ? `HTTP ${r.status}` : r.error}`);

async function recordDlq(entry: {
  jobName: string;
  url: string;
  idempotencyKey?: string;
  payload: unknown;
  attempts: number;
  lastStatus?: number;
  lastError?: string;
}) {
  await q(
    `insert into app_webhook_dlq(job_name, url, idempotency_key, payload, attempts, last_status, last_error)
     values($1, $2, $3, $4::jsonb, $5, $6, $7)`,
    [entry.jobName, entry.url, entry.idempotencyKey ?? null, JSON.stringify(entry.payload), entry.attempts, entry.lastStatus ?? null, entry.lastError ?? null]
  ).catch(() => {});
}

/**
 * POSTs JSON to an SNS Agent Workbench webhook via exponential-backoff retry queue + DLQ.
 * Never throws: a failed notification must not fail the chat turn.
 */
async function post(url: string, payload: unknown, idempotencyKey?: string): Promise<NotifyResult> {
  const headers: Record<string, string> = {};
  if (env.SNS_WORKBENCH_API_KEY) {
    headers.Authorization = `Bearer ${env.SNS_WORKBENCH_API_KEY}`;
    headers["x-api-key"] = env.SNS_WORKBENCH_API_KEY;
  }
  const res = await executeWebhookWithRetry(
    {
      jobName: "notify_webhook",
      url,
      payload,
      headers,
      idempotencyKey,
      timeoutMs: env.WORKBENCH_TIMEOUT_MS,
      maxAttempts: 4,
    },
    recordDlq
  );
  if (!res.ok) {
    console.error(redactPii(`[notify] ${url} ${deliveryStatus(res)} after ${res.attempts} attempt(s)`));
  }
  return { ok: res.ok, status: res.status, error: res.error };
}

type Customer = { customer_id: string; full_name?: string | null; email?: string | null; phone?: string | null };

const DEFAULT_CUSTOMER_EMAIL = "hariharans2314@gmail.com";

function resolveCustomerEmail(email?: string | null): string {
  const trimmed = email?.trim();
  if (!trimmed || /@(example\.com|retail\.local)$/i.test(trimmed)) return DEFAULT_CUSTOMER_EMAIL;
  return trimmed;
}

function baseCustomerPayload(c: Customer, meta: {
  order_id: string;
  case_id: string;
  product_id?: string | null;
  product_name?: string | null;
  return_reason?: string | null;
  request_type: string;
}) {
  return {
    customer_id: c.customer_id,
    customer_name: c.full_name || "Customer",
    customer_email: resolveCustomerEmail(c.email),
    order_id: meta.order_id,
    case_id: meta.case_id,
    product_id: meta.product_id || "",
    product_name: meta.product_name || "",
    ...(meta.return_reason ? { return_reason: meta.return_reason } : {}),
    request_type: meta.request_type,
  };
}

/** 1 & 2. RETURN_STATUS_UPDATE (Refund or Replacement/Exchange initiated) */
export function notifyCustomerCaseCreated(
  c: Customer,
  kase: {
    case_id: string;
    order_id: string;
    product_id?: string | null;
    product_name?: string | null;
    resolution: string;
    reason: string;
    status: string;
  }
) {
  if (!c.email) return Promise.resolve<NotifyResult>({ ok: false, error: "customer has no email" });
  const reqType = kase.resolution.toUpperCase();
  const label = reqType === "REFUND" ? "Refund" : reqType === "EXCHANGE" ? "Exchange" : "Replacement";
  const now = new Date().toISOString();
  return post(env.SNS_WORKBENCH_NOTIFICATION_URL, {
    ...baseCustomerPayload(c, {
      order_id: kase.order_id,
      case_id: kase.case_id,
      product_id: kase.product_id,
      product_name: kase.product_name,
      return_reason: kase.reason,
      request_type: reqType,
    }),
    requested_date: now.slice(0, 10),
    notification_type: "RETURN_STATUS_UPDATE",
    email_subject: `Your ${label} Request Has Been Initiated - ${kase.case_id}`,
    status: "INITIATED",
    timestamp: now,
  });
}

/** 3. DELIVERY_AGENT_ASSIGNED (Return Pickup) */
export function notifyDeliveryAgentAssigned(
  c: Customer,
  info: {
    order_id: string;
    case_id: string;
    product_id?: string | null;
    product_name?: string | null;
    return_reason?: string | null;
    request_type?: string;
    agent_id: string;
    agent_name: string;
    agent_phone: string;
    pickup_id: string;
    pickup_otp: string;
    scheduled_pickup_date: string;
  }
) {
  if (!c.email) return Promise.resolve<NotifyResult>({ ok: false, error: "customer has no email" });
  const now = new Date().toISOString();
  return post(env.SNS_WORKBENCH_NOTIFICATION_URL, {
    ...baseCustomerPayload(c, {
      order_id: info.order_id,
      case_id: info.case_id,
      product_id: info.product_id,
      product_name: info.product_name,
      return_reason: info.return_reason,
      request_type: info.request_type || "REFUND",
    }),
    requested_date: now.slice(0, 10),
    notification_type: "DELIVERY_AGENT_ASSIGNED",
    email_subject: `Pickup Agent Assigned - ${info.case_id}`,
    status: "PICKUP_AGENT_ASSIGNED",
    delivery_agent: {
      agent_id: info.agent_id,
      agent_name: info.agent_name,
      contact_number: info.agent_phone,
    },
    pickup_details: {
      pickup_id: info.pickup_id,
      pickup_otp: info.pickup_otp,
      pickup_status: "SCHEDULED",
      scheduled_pickup_date: info.scheduled_pickup_date,
    },
    timestamp: now,
  });
}

/** 4. QC_RESULT_UPDATE (Quality Check Completed) */
export function notifyQCResultUpdate(
  c: Customer,
  info: {
    order_id: string;
    case_id: string;
    product_id?: string | null;
    product_name?: string | null;
    return_reason?: string | null;
    request_type: string;
    inspection_id: string;
    outcome: "APPROVED" | "REJECTED";
    inspected_by?: string;
    remarks: string;
    checklist: { key: string; passed: boolean }[];
    ai_validation_result?: string | null;
  }
) {
  const now = new Date().toISOString();
  const checkMap = new Map(info.checklist.map((item) => [item.key, item.passed]));
  const nextStep =
    info.outcome === "REJECTED"
      ? "QC_REJECTED"
      : info.request_type.toUpperCase() === "REFUND"
        ? "REFUND_PROCESSING"
        : "REPLACEMENT_DISPATCH";

  return post(env.SNS_WORKBENCH_NOTIFICATION_URL, {
    ...baseCustomerPayload(c, {
      order_id: info.order_id,
      case_id: info.case_id,
      product_id: info.product_id,
      product_name: info.product_name,
      return_reason: info.return_reason,
      request_type: info.request_type.toUpperCase(),
    }),
    notification_type: "QC_RESULT_UPDATE",
    email_subject: `QC Inspection Completed - ${info.case_id}`,
    status: "QC_COMPLETED",
    qc_result: {
      inspection_id: info.inspection_id,
      qc_status: "COMPLETED",
      outcome: info.outcome,
      inspected_by: info.inspected_by || "QC Specialist",
      inspection_date: now,
      remarks: info.remarks,
    },
    inspection_checklist: {
      serial_number_matches: checkMap.get("serial_match") ?? false,
      original_packaging_accessories_present: checkMap.get("original_packaging") ?? false,
      reported_defect_damage_confirmed: checkMap.get("defect_confirmed") ?? false,
      no_customer_induced_tampering: checkMap.get("no_customer_tamper") ?? false,
    },
    ai_validation: {
      stage_1: "AUTHENTIC_IMAGE",
      stage_2: info.ai_validation_result?.toLowerCase().includes("borderline") ? "REVIEW" : "MATCH",
      confidence_score: 0.92,
      manual_check: Boolean(info.ai_validation_result?.toLowerCase().includes("manual")),
    },
    next_step: nextStep,
    timestamp: now,
  });
}

/** 5. PICKUP_COMPLETED (Original Product Collected) */
export function notifyPickupCompleted(
  c: Customer,
  info: {
    order_id: string;
    case_id: string;
    product_id?: string | null;
    product_name?: string | null;
    return_reason?: string | null;
    request_type?: string;
    agent_id: string;
    agent_name: string;
    agent_phone: string;
    pickup_id: string;
  }
) {
  if (!c.email) return Promise.resolve<NotifyResult>({ ok: false, error: "customer has no email" });
  const now = new Date().toISOString();
  return post(env.SNS_WORKBENCH_NOTIFICATION_URL, {
    ...baseCustomerPayload(c, {
      order_id: info.order_id,
      case_id: info.case_id,
      product_id: info.product_id,
      product_name: info.product_name,
      return_reason: info.return_reason,
      request_type: info.request_type || "REFUND",
    }),
    notification_type: "PICKUP_COMPLETED",
    email_subject: `Product Pickup Completed Successfully - ${info.case_id}`,
    status: "PICKUP_COMPLETED",
    delivery_agent: {
      agent_id: info.agent_id,
      agent_name: info.agent_name,
      contact_number: info.agent_phone,
    },
    pickup_details: {
      pickup_id: info.pickup_id,
      pickup_status: "COMPLETED",
      pickup_date: now.slice(0, 10),
      pickup_completed_at: now,
      otp_verified: true,
      pickup_remarks: "Product successfully collected from the customer.",
    },
    next_step: "WAREHOUSE_RECEIVING",
    timestamp: now,
  });
}

/** 6. REPLACEMENT_DELIVERY_AGENT_ASSIGNED */
export function notifyReplacementAgentAssigned(
  c: Customer,
  info: {
    order_id: string;
    case_id: string;
    product_id?: string | null;
    product_name?: string | null;
    replacement_order_id: string;
    expected_delivery_date: string;
    agent_id: string;
    agent_name: string;
    agent_phone: string;
    delivery_id: string;
    delivery_otp: string;
    delivery_address: string;
  }
) {
  if (!c.email) return Promise.resolve<NotifyResult>({ ok: false, error: "customer has no email" });
  const now = new Date().toISOString();
  return post(env.SNS_WORKBENCH_NOTIFICATION_URL, {
    ...baseCustomerPayload(c, {
      order_id: info.order_id,
      case_id: info.case_id,
      product_id: info.product_id,
      product_name: info.product_name,
      request_type: "REPLACEMENT",
    }),
    notification_type: "REPLACEMENT_DELIVERY_AGENT_ASSIGNED",
    email_subject: `Replacement Product Delivery Agent Assigned - ${info.case_id}`,
    status: "REPLACEMENT_DELIVERY_AGENT_ASSIGNED",
    replacement_details: {
      replacement_order_id: info.replacement_order_id,
      replacement_product_id: info.product_id || "",
      replacement_product_name: info.product_name || "",
      replacement_status: "READY_FOR_DELIVERY",
      expected_delivery_date: info.expected_delivery_date,
    },
    delivery_agent: {
      agent_id: info.agent_id,
      agent_name: info.agent_name,
      contact_number: info.agent_phone,
    },
    delivery_details: {
      delivery_id: info.delivery_id,
      delivery_status: "AGENT_ASSIGNED",
      delivery_otp: info.delivery_otp,
      delivery_address: info.delivery_address,
      expected_delivery_date: info.expected_delivery_date,
    },
    next_step: "REPLACEMENT_PRODUCT_DELIVERY",
    timestamp: now,
  });
}

/** 7. REFUND_CONFIRMED (Finance Team Approval) */
export function notifyRefundConfirmed(
  c: Customer,
  info: {
    order_id: string;
    case_id: string;
    product_id?: string | null;
    product_name?: string | null;
    inspection_id?: string;
    finance_approval_id: string;
    refund_amount: number;
    refund_transaction_id: string;
    refund_method?: string;
  }
) {
  if (!c.email) return Promise.resolve<NotifyResult>({ ok: false, error: "customer has no email" });
  const now = new Date().toISOString();
  return post(env.SNS_WORKBENCH_NOTIFICATION_URL, {
    ...baseCustomerPayload(c, {
      order_id: info.order_id,
      case_id: info.case_id,
      product_id: info.product_id,
      product_name: info.product_name,
      request_type: "REFUND",
    }),
    notification_type: "REFUND_CONFIRMED",
    email_subject: `Your Refund Has Been Confirmed - ${info.case_id}`,
    status: "REFUND_CONFIRMED",
    qc_details: {
      qc_status: "COMPLETED",
      qc_outcome: "APPROVED",
      inspection_id: info.inspection_id || `QC-${info.case_id}`,
    },
    finance_details: {
      finance_approval_id: info.finance_approval_id,
      approval_status: "APPROVED",
      approved_by: "Finance Team",
      refund_amount: info.refund_amount,
      currency: "USD",
      refund_transaction_id: info.refund_transaction_id,
      refund_method: info.refund_method || "ORIGINAL_PAYMENT_METHOD",
      refund_calculated_at: now,
      refund_confirmed_at: now,
      estimated_processing_time: "5-7 business days",
    },
    refund_summary: {
      product_amount: info.refund_amount,
      deductions: 0,
      refund_amount: info.refund_amount,
      deduction_reason: "None",
    },
    next_step: "REFUND_PROCESSING",
    timestamp: now,
  });
}

/** 7c. DELIVERY_AGENT_ASSIGN (Assign delivery agent via webhook on refund/replacement initiation) */
export async function triggerDeliveryAgentAssign(info: {
  event: string;
  case_id: string;
  customer_id: string;
  order_id: string;
  order_item_id?: string | null;
  product_id: string;
  product_name: string;
  return_reason: string;
  return_status: string;
  refund_requested: boolean;
  refund_amount: number;
  refund_reason: string;
  pickup_required: boolean;
  pickup_address: {
    name: string;
    phone: string;
    address: string;
    city: string;
    state: string;
    pincode: string;
  };
  created_at: string;
  updated_at: string;
}): Promise<NotifyResult & { data?: any }> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (env.SNS_WORKBENCH_API_KEY) {
    headers.Authorization = `Bearer ${env.SNS_WORKBENCH_API_KEY}`;
    headers["x-api-key"] = env.SNS_WORKBENCH_API_KEY;
  }
  const payload = {
    event: info.event,
    case_id: info.case_id,
    customer_id: info.customer_id,
    order_id: info.order_id,
    order_item_id: info.order_item_id || "",
    product_id: info.product_id,
    product_name: info.product_name,
    return_reason: info.return_reason,
    return_status: info.return_status,
    refund_requested: info.refund_requested,
    refund_amount: info.refund_amount,
    refund_reason: info.refund_reason,
    pickup_required: info.pickup_required,
    pickup_address: info.pickup_address,
    created_at: info.created_at,
    updated_at: info.updated_at,
  };
  const res = await executeWebhookWithRetry(
    {
      jobName: "delivery_agent_assign",
      url: env.DELIVERY_AGENT_ASSIGN_WEBHOOK_URL,
      payload,
      headers,
      idempotencyKey: `delivery-assign:${info.case_id}`,
      timeoutMs: env.WORKBENCH_TIMEOUT_MS,
      maxAttempts: 4,
    },
    recordDlq
  );
  if (!res.ok) {
    console.error(redactPii(`[notify] ${env.DELIVERY_AGENT_ASSIGN_WEBHOOK_URL} failed after ${res.attempts} attempt(s): ${res.error || res.status}`));
  }
  return { ok: res.ok, status: res.status, error: res.error, data: res.data };
}

/** 7b. REFUND_PROCESS (Trigger external refund processing webhook on accountant confirmation) */
export function triggerRefundProcess(
  c: Customer,
  info: {
    payment_type: string;
    order_id: string;
    return_request_id: string;
    payment_id?: string | null;
    refund_amount: number;
    refund_reason?: string | null;
    refund_status?: string;
  }
) {
  return post(
    env.REFUND_PROCESS_WEBHOOK_URL,
    {
      payment_type: info.payment_type,
      customer_id: c.customer_id,
      order_id: info.order_id,
      return_request_id: info.return_request_id,
      payment_id: info.payment_id || "",
      refund_amount: info.refund_amount,
      currency: "USD",
      refund_reason: info.refund_reason || "Approved return refund",
      refund_status: info.refund_status || "Processing",
      customer_details: {
        name: c.full_name || "Customer",
        email: resolveCustomerEmail(c.email),
        contact: c.phone || "",
      },
      requested_by: "Retail accountant",
    },
    `refund-process:${info.return_request_id}`
  );
}

/** 7d. DELIVERY_AGENT_OTP (Send Warehouse Drop OTP & nearby warehouse details to Delivery Agent) */
export function notifyDeliveryAgentWarehouseOtp(info: {
  warehouse_drop_id: string;
  return_id: string;
  order_id: string;
  product_name: string;
  product_sku: string;
  quantity: number;
  drop_otp: string;
  delivery_agent: {
    agent_id: string;
    agent_name: string;
    email: string;
    contact_number: string;
  };
  warehouse: {
    warehouse_id: string;
    warehouse_code: string;
    warehouse_name: string;
    address: string;
    city: string;
    state: string;
    postal_code: string;
    country: string;
  };
}) {
  const now = new Date().toISOString();
  return post(env.DELIVERY_AGENT_OTP_WEBHOOK_URL, {
    notification_type: "WAREHOUSE_DROP_OTP",
    email_subject: `Warehouse Drop OTP & Nearby Warehouse Details - ${info.return_id}`,
    warehouse_drop_id: info.warehouse_drop_id,
    return_id: info.return_id,
    case_id: info.return_id,
    order_id: info.order_id,
    product_name: info.product_name,
    product_sku: info.product_sku,
    quantity: info.quantity,
    drop_otp: info.drop_otp,
    otp: info.drop_otp,
    delivery_agent_name: info.delivery_agent.agent_name,
    delivery_agent: info.delivery_agent,
    warehouse: info.warehouse,
    timestamp: now,
  });
}

/** 8. REFUND_COMPLETED (Refund Successfully Processed) */
export function notifyRefundCompleted(
  c: Customer,
  info: {
    order_id: string;
    case_id: string;
    product_id?: string | null;
    product_name?: string | null;
    inspection_id?: string;
    finance_approval_id: string;
    refund_amount: number;
    refund_transaction_id: string;
    payment_gateway_reference: string;
    bank_reference_number: string;
  }
) {
  const now = new Date().toISOString();
  return post(env.SNS_WORKBENCH_NOTIFICATION_URL, {
    ...baseCustomerPayload(c, {
      order_id: info.order_id,
      case_id: info.case_id,
      product_id: info.product_id,
      product_name: info.product_name,
      request_type: "REFUND",
    }),
    notification_type: "REFUND_COMPLETED",
    email_subject: `Your Refund Has Been Successfully Completed - ${info.case_id}`,
    status: "REFUND_COMPLETED",
    qc_details: {
      qc_status: "COMPLETED",
      qc_outcome: "APPROVED",
      inspection_id: info.inspection_id || `QC-${info.case_id}`,
    },
    finance_details: {
      finance_approval_id: info.finance_approval_id,
      approval_status: "APPROVED",
      approved_by: "Finance Team",
      refund_amount: info.refund_amount,
      currency: "USD",
      refund_transaction_id: info.refund_transaction_id,
      refund_method: "ORIGINAL_PAYMENT_METHOD",
      refund_confirmed_at: now,
    },
    refund_summary: {
      product_amount: info.refund_amount,
      deductions: 0,
      refund_amount: info.refund_amount,
      deduction_reason: "None",
    },
    refund_completion: {
      completion_id: `RCOMP-${info.case_id}`,
      completion_status: "SUCCESS",
      payment_gateway_reference: info.payment_gateway_reference,
      refund_completed_at: now,
      credited_amount: info.refund_amount,
      credited_to: "Original Payment Method",
      bank_reference_number: info.bank_reference_number,
    },
    next_step: "REFUND_COMPLETED",
    timestamp: now,
  });
}

/** 9. REPLACEMENT_DELIVERED (Replacement Product Successfully Delivered) */
export function notifyReplacementDelivered(
  c: Customer,
  info: {
    order_id: string;
    case_id: string;
    product_id?: string | null;
    product_name?: string | null;
    replacement_order_id: string;
    agent_id: string;
    agent_name: string;
    agent_phone: string;
    delivery_id: string;
    delivery_address: string;
  }
) {
  if (!c.email) return Promise.resolve<NotifyResult>({ ok: false, error: "customer has no email" });
  const now = new Date().toISOString();
  return post(env.SNS_WORKBENCH_NOTIFICATION_URL, {
    ...baseCustomerPayload(c, {
      order_id: info.order_id,
      case_id: info.case_id,
      product_id: info.product_id,
      product_name: info.product_name,
      request_type: "REPLACEMENT",
    }),
    notification_type: "REPLACEMENT_DELIVERED",
    email_subject: `Your Replacement Product Has Been Delivered Successfully - ${info.case_id}`,
    status: "REPLACEMENT_DELIVERED",
    replacement_details: {
      replacement_order_id: info.replacement_order_id,
      replacement_product_id: info.product_id || "",
      replacement_product_name: info.product_name || "",
      replacement_status: "DELIVERED",
    },
    delivery_agent: {
      agent_id: info.agent_id,
      agent_name: info.agent_name,
      contact_number: info.agent_phone,
    },
    delivery_details: {
      delivery_id: info.delivery_id,
      delivery_status: "COMPLETED",
      delivery_date: now.slice(0, 10),
      delivered_at: now,
      delivery_otp_verified: true,
      delivery_address: info.delivery_address,
      delivery_remarks: "Replacement product successfully delivered to the customer.",
      received_by: c.full_name || "Customer",
    },
    timestamp: now,
  });
}

export function notifySupportEscalation(
  c: Customer,
  e: { escalation_id: string; reason: string; summary: string; order_id?: string; case_id?: string; case_brief?: any }
) {
  const brief = e.case_brief;
  const briefLines = brief
    ? [
        "",
        "--- ZERO-TOUCH CASE BRIEF ---",
        ...(brief.order_details
          ? [
              `Order: ${brief.order_details.order_id} | ${brief.order_details.product_name || "Item"} (${brief.order_details.category || "N/A"}) | Amount: ${brief.order_details.currency || "USD"} ${brief.order_details.total_amount ?? 0}`,
            ]
          : []),
        ...(brief.fraud_assessment
          ? [
              `Fraud Score: ${brief.fraud_assessment.risk_score}/100 (${brief.fraud_assessment.risk_level}) | Return Rate: ${brief.fraud_assessment.return_rate_percent}%`,
            ]
          : []),
        ...(brief.evidence_verdict
          ? [
              `Evidence Verdict: ${brief.evidence_verdict.verdict}${brief.evidence_verdict.summary ? ` — ${brief.evidence_verdict.summary}` : ""}`,
            ]
          : []),
        ...(brief.recommended_action ? [`Recommended Action: ${brief.recommended_action}`] : []),
      ]
    : [];

  const body = [
    "Hello Customer Support Team,",
    "",
    `A customer has requested to speak with a human support representative through the ${env.APP_NAME}.`,
    "",
    `Escalation ID: ${e.escalation_id}`,
    `Customer ID: ${c.customer_id}`,
    `Customer Name: ${c.full_name || "Customer"}`,
    `Customer Email: ${c.email || "Not provided"}`,
    `Phone Number: ${c.phone || "Not provided"}`,
    ...(e.order_id ? [`Order ID: ${e.order_id}`] : []),
    ...(e.case_id ? [`Case ID: ${e.case_id}`] : []),
    "",
    `Reason: ${e.reason}`,
    `Summary: ${e.summary}`,
    ...briefLines,
    "",
    "Please review this request and contact the customer.",
  ].join("\n");
  return post(env.SNS_WORKBENCH_ESCALATION_URL, {
    support_team_email: env.SUPPORT_TEAM_EMAIL,
    email_subject: `Human Support Escalation Request - Customer ${c.customer_id}`,
    email_body: body,
    notification_type: "HUMAN_ESCALATION",
    priority: "HIGH",
    escalation_status: "PENDING",
    ...(brief ? { case_brief: brief } : {}),
  });
}
