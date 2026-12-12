import { Router } from "express";
import fs from "node:fs/promises";
import path from "node:path";
import { randomInt, randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { one, q } from "../db";
import { requireRole } from "../http";
import {
  notifyDeliveryAgentWarehouseOtp,
  notifyPickupCompleted,
  notifyQCResultUpdate,
  notifyRefundCompleted,
  notifyRefundConfirmed,
  notifyReplacementAgentAssigned,
  notifyReplacementDelivered,
  triggerDeliveryAgentAssign,
  triggerRefundProcess,
} from "../notify";
import { closeServiceNowTicket, createServiceNowTicket, pickTeamMember } from "../servicenow";
import { publishCustomerLiveUpdateByCase } from "../liveUpdates";
import { evaluateCustomerFraudRisk, recordQcFraudOutcome } from "../fraud";
import { env } from "../config";
import { checkImageBufferQuality, detectMagicImageType } from "../imageQuality";
import { compareProductMatch } from "../productMatchService";
import { HumanMessage } from "@langchain/core/messages";
import { ChatGoogleGenerativeAI } from "@langchain/google-genai";

async function lookupOrderCustomer(orderId: string) {
  return one<{
    customer_id: string;
    full_name: string | null;
    email: string | null;
    phone: string | null;
    product_id: string | null;
    product_name: string | null;
    total_amount: number | null;
  }>(
    `select c.customer_id, c.full_name, c.email, c.phone, o.product_id, p.product_name, o.total_amount::float8 as total_amount
       from orders o
       join customers c on c.customer_id = o.customer_id
       left join products p on p.product_id = o.product_id
      where o.order_id = $1`,
    [orderId]
  );
}

const MAX_OTP_ATTEMPTS = 3;
const ALLOWED_IMAGE_EXTS = new Set(["jpg", "jpeg", "png", "webp"]);
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const otpBody = z.object({
  otp: z.string().trim().min(1, "OTP is required."),
});

const deliveryOtpBody = z.object({
  otp: z.string().trim().min(1, "OTP is required."),
  photo: z.string().min(1, "Product photo is required before verifying OTP."),
});

const qcResultBody = z.object({
  outcome: z.enum(["Approved", "Rejected"]),
  checklist: z.array(
    z.object({
      key: z.string(),
      label: z.string(),
      passed: z.boolean(),
    })
  ),
  remarks: z.string().trim().min(1, "Remarks are required."),
});

export function deliveryRouter() {
  const router = Router();
  router.use(requireRole("delivery_agent"));

  router.get("/tasks", async (req, res) => {
    const type = typeof req.query.type === "string" && req.query.type ? req.query.type : null;
    const status = typeof req.query.status === "string" && req.query.status ? req.query.status : null;
    const rows = await q(
      `select t.id, t.return_id as "returnId", t.order_id as "orderId",
              coalesce(pt.product_name, p.product_name, t.product_name) as "productName",
              coalesce(nullif(t.product_sku, ''), p.product_id) as "productSku",
              t.quantity, t.task_type as "type",
              coalesce(c.full_name, t.customer_name) as "customerName",
              coalesce(c.phone, t.phone) as phone,
              t.address, t.status,
              t.created_at as "createdAt",
              coalesce(o.total_amount, 0)::float8 as "orderAmount",
              t.completed_at as "completedAt", coalesce(pt.image_url, p.image_url) as "productImage"
         from app_delivery_tasks t
         left join products pt on pt.product_id = t.product_sku
         left join orders o on o.order_id = t.order_id
         left join products p on p.product_id = o.product_id
         left join customers c on c.customer_id = o.customer_id
        where ($1::text is null or t.task_type = $1)
          and ($2::text is null or t.status = $2)
        order by t.created_at desc, t.id asc`,
      [type, status]
    );

    const nowMs = Date.now();
    const enriched = rows.map((r: any) => {
      const addr = String(r.address || "");
      const pinMatch = addr.match(/\b(\d{5,6})\b/);
      const pincode = pinMatch ? pinMatch[1] : "000000";
      const areaParts = addr.split(",").map((s) => s.trim()).filter(Boolean);
      const area = areaParts.length >= 2 ? areaParts[areaParts.length - 2] : areaParts[0] || "Local Zone";
      const hoursOpen = r.createdAt ? Math.max(0, Math.round((nowMs - new Date(r.createdAt).getTime()) / 3_600_000)) : 0;
      const orderAmt = Number(r.orderAmount || 0);
      const isOpen = r.status !== "Completed";

      const priority: "SLA_BREACH" | "HIGH_VALUE" | "URGENT" | "STANDARD" = !isOpen
        ? "STANDARD"
        : hoursOpen >= 24
          ? "SLA_BREACH"
          : orderAmt >= 5000
            ? "HIGH_VALUE"
            : hoursOpen >= 12
              ? "URGENT"
              : "STANDARD";
      const priorityScore =
        priority === "SLA_BREACH" ? 100 : priority === "HIGH_VALUE" ? 75 : priority === "URGENT" ? 50 : 10;

      return {
        ...r,
        pincode,
        routeZone: pincode !== "000000" ? `${area} (${pincode})` : area,
        hoursOpen,
        priority,
        priorityScore,
      };
    });

    // AI Route & Stop Sequencing: open jobs sorted by SLA/value priority first, then grouped by pincode/area
    enriched.sort((a: any, b: any) => {
      const aDone = a.status === "Completed" ? 1 : 0;
      const bDone = b.status === "Completed" ? 1 : 0;
      if (aDone !== bDone) return aDone - bDone;
      if (!aDone && b.priorityScore !== a.priorityScore) return b.priorityScore - a.priorityScore;
      if (!aDone && a.pincode !== b.pincode) return a.pincode.localeCompare(b.pincode);
      return String(a.createdAt || "").localeCompare(String(b.createdAt || ""));
    });

    let stopCounter = 1;
    const sequenced = enriched.map((t: any) => ({
      ...t,
      routeStop: t.status !== "Completed" ? stopCounter++ : null,
    }));

    res.json(sequenced);
  });

  router.post("/tasks/:id/verify-photo", async (req, res) => {
    const parsed = z.object({ photo: z.string().min(20) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Invalid photo payload." });

    const match = /^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/.exec(parsed.data.photo);
    if (!match || !ALLOWED_IMAGE_EXTS.has(match[1].toLowerCase())) {
      return res.json({ ok: false, status: "failed", message: "Unsupported image format. Capture a JPG, PNG, or WebP photo." });
    }
    const buf = Buffer.from(match[2], "base64");
    if (!buf.length || buf.length > MAX_IMAGE_BYTES) {
      return res.json({ ok: false, status: "failed", message: "Photo must be 5 MB or smaller." });
    }
    if (!detectMagicImageType(buf)) {
      return res.json({ ok: false, status: "failed", message: "Invalid image file. Please retake the photo." });
    }
    const quality = checkImageBufferQuality(buf);
    if (!quality.ok) {
      return res.json({ ok: false, status: "failed", message: quality.reason });
    }

    const task = await one<{
      id: string;
      order_id: string;
      product_name: string;
      product_sku: string;
    }>("select id, order_id, product_name, product_sku from app_delivery_tasks where id = $1", [req.params.id]);
    if (!task) return res.status(404).json({ error: "Delivery task not found." });

    const prod = await one<{ product_name: string; image_url: string | null }>(
      `select p.product_name, p.image_url
         from products p
        where p.product_id = $1
           or p.product_id = (select product_id from orders where order_id = $2 limit 1)
        limit 1`,
      [task.product_sku || "", task.order_id]
    ).catch(() => null);

    const uploadDir = path.resolve(__dirname, "..", "..", "uploads");
    await fs.mkdir(uploadDir, { recursive: true });
    const tempPath = path.join(uploadDir, `doorstep_${task.id}_${randomUUID()}.jpg`);
    let similarity: number | undefined;
    let serialDetected: string | null = null;

    try {
      await fs.writeFile(tempPath, buf);

      if (prod?.image_url) {
        try {
          similarity = await compareProductMatch(tempPath, prod.image_url);
          if (similarity < 0.45) {
            return res.json({
              ok: false,
              status: "failed",
              similarity,
              message: `Wrong product detected at doorstep (${Math.round(similarity * 100)}% match with ${prod.product_name}). Verify item before collecting OTP.`,
            });
          }
        } catch {
          // CLIP unavailable; continue to vision/quality result
        }
      }

      if (env.GOOGLE_API_KEY) {
        try {
          const llm = new ChatGoogleGenerativeAI({
            model: env.GEMINI_MODEL || "gemini-2.5-flash",
            apiKey: env.GOOGLE_API_KEY,
            temperature: 0,
            maxRetries: 1,
          }).withStructuredOutput(
            z.object({
              is_wrong_product: z.boolean(),
              is_blurry: z.boolean(),
              serial_or_label: z.string().nullable(),
              reason: z.string().nullable(),
            })
          );
          const v = await Promise.race([
            llm.invoke([
              new HumanMessage({
                content: [
                  {
                    type: "text",
                    text: `Doorstep pickup/delivery verification for "${prod?.product_name || task.product_name}". Flag is_wrong_product if this clearly shows a completely different product/empty box, is_blurry if unreadable, and extract serial_or_label if visible.`,
                  },
                  { type: "image_url", image_url: { url: parsed.data.photo } },
                ],
              }),
            ]),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 5000)),
          ]);
          if (v) {
            serialDetected = v.serial_or_label || null;
            if (v.is_wrong_product) {
              return res.json({
                ok: false,
                status: "failed",
                similarity,
                serial_detected: serialDetected,
                message: v.reason || `Doorstep check flagged a product mismatch against ${prod?.product_name || task.product_name}.`,
              });
            }
            if (v.is_blurry) {
              return res.json({
                ok: false,
                status: "failed",
                similarity,
                serial_detected: serialDetected,
                message: v.reason || "Photo is too blurry for doorstep verification. Please retake.",
              });
            }
          }
        } catch {
          // non-fatal
        }
      }
    } finally {
      await fs.unlink(tempPath).catch(() => {});
    }

    res.json({
      ok: true,
      status: "passed",
      similarity,
      serial_detected: serialDetected,
      message: serialDetected
        ? `Doorstep AI Verified (Serial/Label: ${serialDetected}). Ready for OTP.`
        : "Doorstep AI Verified: Product matches order. Ready for OTP.",
    });
  });

  router.post("/tasks/:id/exception", async (req, res) => {
    const parsed = z
      .object({
        reason: z.enum(["NO_SHOW", "UNREACHABLE", "ADDRESS_ISSUE"]).default("NO_SHOW"),
        notes: z.string().max(500).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Invalid exception payload." });

    const task = await one<{ id: string; return_id: string; order_id: string; product_name: string; status: string }>(
      "select id, return_id, order_id, product_name, status from app_delivery_tasks where id = $1",
      [req.params.id]
    );
    if (!task) return res.status(404).json({ error: "Delivery task not found." });
    if (task.status === "Completed") return res.status(400).json({ error: "Completed task cannot be marked as exception." });

    await Promise.all([
      q("update app_delivery_tasks set status = 'Pending', otp_attempts = 0 where id = $1", [task.id]),
      q("update return_requests set pickup_status = 'RESCHEDULE_REQUIRED', updated_at = $1 where case_id = $2", [
        new Date().toISOString(),
        task.return_id,
      ]).catch(() => {}),
    ]);

    const reasonText =
      parsed.data.reason === "UNREACHABLE"
        ? "unreachable by phone"
        : parsed.data.reason === "ADDRESS_ISSUE"
          ? "address unavailable"
          : "not available at doorstep";

    void publishCustomerLiveUpdateByCase({
      caseId: task.return_id,
      eventType: "DELAY_PICKUP",
      title: "Customer Unavailable — Reschedule Pickup",
      message: `Our delivery agent could not complete pickup for ${task.product_name} (Case ${task.return_id}) because customer was ${reasonText}. Tap Reschedule Pickup to choose a new slot.`,
      stage: "Reschedule Required",
    });

    res.json({
      ok: true,
      message: "Exception logged. Task re-queued and automated reschedule prompt sent to customer chatbot.",
    });
  });

  router.post("/tasks/:id/verify-otp", async (req, res) => {
    const parsed = deliveryOtpBody.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join("; ") });
    }

    const match = /^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/.exec(parsed.data.photo);
    if (!match || !ALLOWED_IMAGE_EXTS.has(match[1].toLowerCase())) {
      return res.status(400).json({ error: "Please capture a valid JPG, PNG, or WebP product photo." });
    }
    const photoBuf = Buffer.from(match[2], "base64");
    if (!photoBuf.length || photoBuf.length > MAX_IMAGE_BYTES) {
      return res.status(400).json({ error: "Product photo must be 5 MB or smaller." });
    }

    const task = await one<{
      id: string;
      return_id: string;
      order_id: string;
      product_name: string;
      product_sku: string;
      quantity: number;
      task_type: string;
      address: string;
      status: string;
      otp_hash: string;
      otp_attempts: number;
    }>(
      "select id, return_id, order_id, product_name, product_sku, quantity, task_type, address, status, otp_hash, otp_attempts from app_delivery_tasks where id = $1",
      [req.params.id]
    );
    if (!task) return res.status(404).json({ error: "Delivery task not found." });
    if (task.status === "Completed") return res.status(400).json({ error: "Task is already completed." });
    if (task.otp_attempts >= MAX_OTP_ATTEMPTS) {
      return res.status(429).json({ error: "Maximum OTP attempts exceeded. Contact dispatch support." });
    }

    const ok = await bcrypt.compare(parsed.data.otp, task.otp_hash);
    if (!ok) {
      const nextAttempts = task.otp_attempts + 1;
      await q("update app_delivery_tasks set otp_attempts = $1 where id = $2", [nextAttempts, task.id]);
      const remaining = MAX_OTP_ATTEMPTS - nextAttempts;
      return res.status(remaining > 0 ? 400 : 429).json({
        error:
          remaining > 0
            ? `Incorrect OTP. ${remaining} attempt${remaining === 1 ? "" : "s"} remaining.`
            : "Maximum OTP attempts exceeded. Contact dispatch support.",
      });
    }

    const uploadDir = path.resolve(__dirname, "..", "..", "uploads");
    await fs.mkdir(uploadDir, { recursive: true });
    const ext = match[1].toLowerCase() === "jpeg" ? "jpg" : match[1].toLowerCase();
    const photoPath = path.join(uploadDir, `delivery_${task.id}_${randomUUID()}.${ext}`);
    await fs.writeFile(photoPath, photoBuf);

    await q(
      "update app_delivery_tasks set status = 'Completed', proof_photo_path = $2, completed_at = now() where id = $1",
      [task.id, photoPath]
    );

    const orderCust = await lookupOrderCustomer(task.order_id);

    // Automatically route completed pickup tasks to Warehouse as Awaiting Drop
    if (task.task_type !== "replacement") {
      const existingWh = await one("select id from app_warehouse_returns where return_id = $1 limit 1", [task.return_id]);
      if (!existingWh) {
        const whId = `WH-${Date.now().toString().slice(-6)}`;
        const dropOtp = String(randomInt(100000, 999999));
        const dropOtpHash = await bcrypt.hash(dropOtp, 10);
        const delAgent = await pickTeamMember("DELIVERY_OPERATIONS");
        const agentName =
          res.locals.user?.name && res.locals.user.name !== "Delivery Agent" ? res.locals.user.name : delAgent.name;
        await q(
          `insert into app_warehouse_returns(id, return_id, order_id, product_name, product_sku, quantity, delivery_agent_name, status, otp_hash)
           values($1, $2, $3, $4, $5, $6, $7, 'Awaiting Drop', $8)`,
          [whId, task.return_id, task.order_id, task.product_name, task.product_sku, task.quantity, agentName, dropOtpHash]
        );
        console.info(`[warehouse] created drop ${whId} for ${task.return_id} (OTP generated for Workbench email)`);

        // Dynamic Risk-Based Workflow Routing on pickup scan
        const pickupRisk = orderCust?.customer_id
          ? await evaluateCustomerFraudRisk(orderCust.customer_id).catch(() => null)
          : null;
        if (pickupRisk?.workflow_tier === "LOW_RISK") {
          const retMeta = await one<{ replacement_requested: boolean }>(
            "select replacement_requested from return_requests where case_id = $1 limit 1",
            [task.return_id]
          ).catch(() => null);
          if (!retMeta?.replacement_requested) {
            const existingQc = await one("select id from app_qc_items where return_id = $1 limit 1", [task.return_id]);
            if (!existingQc) {
              const qcId = `QC-${Date.now().toString().slice(-6)}`;
              await q(
                `insert into app_qc_items(id, return_id, order_id, product_name, product_sku, reason, request_type, status, outcome, remarks, submitted_at)
                 values($1, $2, $3, $4, $5, 'Low-risk fast-track pickup', 'Refund', 'Completed', 'Approved', 'Low Risk: skipped heavy manual QC after pickup scan', now())`,
                [qcId, task.return_id, task.order_id, task.product_name, task.product_sku]
              ).catch(() => {});
            }
            const existingAcc = await one("select id from app_accountant_refunds where return_id = $1 limit 1", [task.return_id]);
            if (!existingAcc) {
              const accId = `ACC-${Date.now().toString().slice(-6)}`;
              const refId = `REF-${Date.now().toString().slice(-6)}`;
              const orderAmt = await one<{ total_amount: number }>("select total_amount from orders where order_id = $1 limit 1", [task.order_id]).catch(() => null);
              await q(
                `insert into app_accountant_refunds(id, refund_id, return_id, order_id, customer_name, customer_email, amount, payment_method, qc_result, status)
                 values($1, $2, $3, $4, $5, $6, $7, 'Original Payment Method', 'Approved', 'Pending Confirmation')`,
                [accId, refId, task.return_id, task.order_id, orderCust?.full_name || "Customer", orderCust?.email || "", Number(orderAmt?.total_amount ?? 0)]
              ).catch(() => {});
            }
          }
        }
        void createServiceNowTicket({
          returnId: task.return_id,
          orderId: task.order_id,
          customerId: orderCust?.customer_id || task.return_id,
          team: "WAREHOUSE_OPERATIONS",
        });
        const hasWarehouses = Boolean(
          (await one<{ ok: boolean }>("select to_regclass('warehouses') is not null as ok").catch(() => null))?.ok
        );
        const whRow = hasWarehouses
          ? await one<{
              warehouse_id: string;
              warehouse_code: string;
              warehouse_name: string;
              address: any;
            }>(
              `select w.warehouse_id, w.warehouse_code, w.warehouse_name, w.address
                 from warehouses w
                 left join orders o on o.order_id = $1
                where w.status = 'ACTIVE'
                order by case
                  when o.warehouse_id is not null and w.warehouse_id = o.warehouse_id then 0
                  when lower(coalesce(w.address->>'city', '')) = lower($2) then 1
                  when w.warehouse_type = 'RETURN_CENTER' then 2
                  else 3
                end, w.warehouse_id asc
                limit 1`,
              [task.order_id, delAgent.city || ""]
            ).catch(() => null)
          : null;

        const whAddr = whRow?.address ?? {};
        const warehouseInfo = {
          warehouse_id: whRow?.warehouse_id || "WH000001",
          warehouse_code: whRow?.warehouse_code || "US-AUS-RET-001",
          warehouse_name: whRow?.warehouse_name || "Austin Return Center 1",
          address: [whAddr.line1, whAddr.city, whAddr.state, whAddr.postal_code].filter(Boolean).join(", ") || "100 Logistics Pkwy, Austin, Texas 78701",
          city: whAddr.city || "Austin",
          state: whAddr.state || "Texas",
          postal_code: whAddr.postal_code || "78701",
          country: whAddr.country || "United States",
        };

        await q(
          `update return_requests
              set warehouse_id = $1,
                  warehouse_name = $2,
                  warehouse_city = $3,
                  warehouse_state = $4,
                  warehouse_postal_code = $5,
                  updated_at = $6
            where case_id = $7`,
          [
            warehouseInfo.warehouse_id,
            warehouseInfo.warehouse_name,
            warehouseInfo.city,
            warehouseInfo.state,
            warehouseInfo.postal_code,
            new Date().toISOString(),
            task.return_id,
          ]
        ).catch(() => {});

        void notifyDeliveryAgentWarehouseOtp({
          warehouse_drop_id: whId,
          return_id: task.return_id,
          order_id: task.order_id,
          product_name: task.product_name,
          product_sku: task.product_sku,
          quantity: task.quantity,
          drop_otp: dropOtp,
          delivery_agent: {
            agent_id: delAgent.id,
            agent_name: delAgent.name,
            email: delAgent.email,
            contact_number: delAgent.phone,
          },
          warehouse: warehouseInfo,
        });
      }
    }

    const agentName = res.locals.user?.name || "Delivery Agent";
    const agentId = res.locals.user?.id || "delivery_agent";
    if (task.task_type === "replacement") {
      const nowIso = new Date().toISOString();
      await Promise.all([
        q("update orders set order_status = 'DELIVERED', delivered_at = $1 where order_id = $2", [nowIso, task.order_id]).catch(() => {}),
        q("update replacement_requests set status = 'DELIVERED', updated_at = $1 where case_id = $2", [nowIso, task.return_id]).catch(() => {}),
        q("update return_requests set return_status = 'COMPLETED', updated_at = $1 where case_id = $2", [nowIso, task.return_id]).catch(() => {}),
      ]);
      void closeServiceNowTicket({
        returnId: task.return_id,
        team: "REPLACEMENT_OPERATIONS",
        orderId: task.order_id,
        actorName: agentName,
      });
      if (orderCust) {
        const delTeam = await pickTeamMember("DELIVERY_OPERATIONS").catch(() => null);
        void notifyReplacementDelivered(orderCust, {
          order_id: task.order_id,
          case_id: task.return_id,
          product_id: orderCust.product_id || task.product_sku,
          product_name: orderCust.product_name || task.product_name,
          replacement_order_id: task.order_id,
          agent_id: agentId,
          agent_name: agentName,
          agent_phone: delTeam?.phone || "",
          delivery_id: task.id,
          delivery_address: task.address,
        });
      }
      void publishCustomerLiveUpdateByCase({
        caseId: task.return_id,
        eventType: "REPLACEMENT_DELIVERED",
        title: "Replacement Delivered",
        message: `Your replacement ${task.product_name} (Order ${task.order_id}, Case ${task.return_id}) has been delivered.`,
        stage: "Completed",
      });
      return res.json({
        ok: true,
        message: `Replacement delivered to customer (Order ${task.order_id}) and marked Completed.`,
        status: "Completed",
      });
    } else {
      void closeServiceNowTicket({
        returnId: task.return_id,
        team: "DELIVERY_OPERATIONS",
        actorName: agentName,
      });
      if (orderCust) {
        void notifyPickupCompleted(orderCust, {
          order_id: task.order_id,
          case_id: task.return_id,
          product_id: orderCust.product_id || task.product_sku,
          product_name: orderCust.product_name || task.product_name,
          agent_id: agentId,
          agent_name: agentName,
          agent_phone: orderCust.phone || "",
          pickup_id: task.id,
        });
      }
      void publishCustomerLiveUpdateByCase({
        caseId: task.return_id,
        eventType: "PICKUP_COMPLETED",
        title: "Pickup Completed",
        message: `Your ${task.product_name} (Case ${task.return_id}) has been picked up and is on its way to the return warehouse.`,
        stage: "Picked Up",
      });
    }

    res.json({
      ok: true,
      message: "Product photo saved and OTP verified. Added to Warehouse for drop verification.",
      status: "Completed",
    });
  });

  return router;
}

async function processWarehouseDropReceived(
  item: { id: string; return_id: string; order_id: string; product_name: string; product_sku: string },
  actorName?: string | null
) {
  await q("update app_warehouse_returns set status = 'Received', received_at = now() where id = $1", [item.id]);

  void closeServiceNowTicket({
    returnId: item.return_id,
    team: "WAREHOUSE_OPERATIONS",
    actorName,
  });

  const existingQc = await one("select id from app_qc_items where return_id = $1 limit 1", [item.return_id]);
  const retReq = await one<{
    replacement_requested: boolean;
    return_reason: string | null;
    ai_defect_summary: unknown;
  }>("select replacement_requested, return_reason, ai_defect_summary from return_requests where case_id = $1 limit 1", [
    item.return_id,
  ]).catch(() => null);

  const whCust = await lookupOrderCustomer(item.order_id);
  const whRisk = whCust?.customer_id ? await evaluateCustomerFraudRisk(whCust.customer_id).catch(() => null) : null;
  const isNonDamage = /SIZE_ISSUE|NOT_AS_EXPECTED|WRONG_ITEM/i.test(String(retReq?.return_reason || ""));
  const aiDef = (retReq?.ai_defect_summary as any) || null;
  const evidenceImages = Array.isArray(aiDef?.evidence_images) ? aiDef.evidence_images.filter(Boolean) : [];
  const clearDefectConfirmed = Boolean(aiDef?.defect_detected && aiDef?.matches_claimed_reason && !aiDef?.is_blurry);
  const lowValueOrder = Number(whCust?.total_amount ?? 0) <= 2500;
  const autoApproveClearCase = whRisk?.workflow_tier === "LOW_RISK" && lowValueOrder && (isNonDamage || clearDefectConfirmed);
  const disposition =
    whRisk?.workflow_tier === "HIGH_RISK"
      ? "HIGH_RISK_INSPECTION"
      : autoApproveClearCase
        ? "FAST_TRACK_RESTOCK"
        : "STANDARD_QC";

  if (!existingQc) {
    const qcId = `QC-${Date.now().toString().slice(-6)}-${Math.floor(Math.random() * 90 + 10)}`;
    const reqType = retReq?.replacement_requested ? "Replacement" : "Refund";
    if (disposition === "FAST_TRACK_RESTOCK") {
      await q(
        `insert into app_qc_items(id, return_id, order_id, product_name, product_sku, reason, request_type, status, outcome, remarks, submitted_at, customer_images, ai_defect_summary)
         values($1, $2, $3, $4, $5, $6, $7, 'Completed', 'Approved', $8, now(), $9::jsonb, $10::jsonb)`,
        [
          qcId,
          item.return_id,
          item.order_id,
          item.product_name,
          item.product_sku,
          clearDefectConfirmed ? "Auto-Approved (Low Risk + Clear Defect)" : "Fast-Track Restock (Low Risk)",
          reqType,
          clearDefectConfirmed
            ? "Auto-approved: Low-risk order with AI-confirmed defect across customer & pickup evidence."
            : "Auto-routed to Fast-Track Restock",
          JSON.stringify(evidenceImages),
          retReq?.ai_defect_summary ? JSON.stringify(retReq.ai_defect_summary) : null,
        ]
      );
      if (reqType === "Refund") {
        const existingAcc = await one("select id from app_accountant_refunds where return_id = $1 limit 1", [item.return_id]);
        if (!existingAcc) {
          const accId = `ACC-${Date.now().toString().slice(-6)}`;
          const refId = `REF-${Date.now().toString().slice(-6)}`;
          const amt = Number(whCust?.total_amount ?? 0);
          await q(
            `insert into app_accountant_refunds(id, refund_id, return_id, order_id, customer_name, customer_email, amount, payment_method, qc_result, status)
             values($1, $2, $3, $4, $5, $6, $7, 'Original Payment Method', 'Approved', 'Pending Confirmation')`,
            [accId, refId, item.return_id, item.order_id, whCust?.full_name || "Customer", whCust?.email || "", amt]
          ).catch(() => {});
          if (amt > 0 && amt <= 2500 && whRisk?.workflow_tier === "LOW_RISK") {
            const accRow = await one<any>(
              "select id, refund_id, return_id, order_id, customer_name, customer_email, amount::float8 as amount, payment_method, status from app_accountant_refunds where id = $1",
              [accId]
            ).catch(() => null);
            if (accRow) {
              const guard = await checkRefundGuards(accRow);
              if (!guard.guardBlocked) {
                void executeRefundPayout(accRow);
              }
            }
          }
        }
      }
    } else {
      const qcReason =
        disposition === "HIGH_RISK_INSPECTION"
          ? "HIGH RISK: Escalated to Senior QC — mandatory unboxing & serial verification"
          : "Warehouse drop received";
      await q(
        `insert into app_qc_items(id, return_id, order_id, product_name, product_sku, reason, request_type, status, customer_images, ai_defect_summary)
         values($1, $2, $3, $4, $5, $6, $7, 'Pending', $8::jsonb, $9::jsonb)`,
        [
          qcId,
          item.return_id,
          item.order_id,
          item.product_name,
          item.product_sku,
          qcReason,
          reqType,
          JSON.stringify(evidenceImages),
          retReq?.ai_defect_summary ? JSON.stringify(retReq.ai_defect_summary) : null,
        ]
      );
      void createServiceNowTicket({
        returnId: item.return_id,
        orderId: item.order_id,
        customerId: whCust?.customer_id || item.return_id,
        team: "QUALITY_CONTROL_TEAM",
      });
    }
  }

  void publishCustomerLiveUpdateByCase({
    caseId: item.return_id,
    eventType: "WAREHOUSE_RECEIVED",
    title: "Received at Warehouse",
    message:
      disposition === "FAST_TRACK_RESTOCK"
        ? `Your ${item.product_name} (Case ${item.return_id}) arrived at the warehouse and was fast-tracked for restock.`
        : `Your ${item.product_name} (Case ${item.return_id}) has arrived at the warehouse and is queued for Quality Control.`,
    stage: "Warehouse Received",
  });

  return disposition;
}

export function warehouseRouter() {
  const router = Router();
  router.use(requireRole("warehouse"));

  router.get("/returns", async (_req, res) => {
    const rows = await q(
      `select w.id, w.return_id as "returnId", w.order_id as "orderId",
              coalesce(p.product_name, w.product_name) as "productName",
              coalesce(p.product_id, w.product_sku) as "productSku",
              p.image_url as "productImage",
              p.category,
              r.return_reason as "returnReason",
              c.risk_profile as "riskProfile",
              w.quantity, w.delivery_agent_name as "deliveryAgentName",
              w.status, w.service_now_ticket_id as "serviceNowTicketId",
              w.received_at as "receivedAt", w.created_at as "createdAt"
         from app_warehouse_returns w
         left join orders o on o.order_id = w.order_id
         left join products p on p.product_id = o.product_id
         left join customers c on c.customer_id = o.customer_id
         left join return_requests r on r.case_id = w.return_id
        order by w.created_at desc, w.id asc`
    );

    const nowMs = Date.now();
    const enriched = rows.map((row: any) => {
      const risk = row.riskProfile ?? {};
      const riskScore = Number(risk.risk_score ?? 20);
      const riskLevel = String(risk.risk_level ?? (riskScore >= 70 ? "HIGH" : riskScore >= 40 ? "MEDIUM" : "LOW")).toUpperCase();
      const isNonDamage = /SIZE_ISSUE|NOT_AS_EXPECTED|WRONG_ITEM/i.test(String(row.returnReason || ""));
      const isPerishable = /grocery|beauty/i.test(String(row.category || ""));

      const dispositionRoute: "FAST_TRACK_RESTOCK" | "STANDARD_QC" | "HIGH_RISK_INSPECTION" =
        riskLevel === "HIGH" || riskScore >= 70 || risk.fraud_flag === true
          ? "HIGH_RISK_INSPECTION"
          : riskLevel === "LOW" && riskScore < 40 && isNonDamage && !isPerishable
            ? "FAST_TRACK_RESTOCK"
            : "STANDARD_QC";

      const hoursInTransit = row.createdAt ? Math.max(0, Math.round((nowMs - new Date(row.createdAt).getTime()) / 3_600_000)) : 0;
      const delayAlert = row.status === "Awaiting Drop" && hoursInTransit >= 12;

      return {
        id: row.id,
        returnId: row.returnId,
        orderId: row.orderId,
        productName: row.productName,
        productSku: row.productSku,
        productImage: row.productImage,
        quantity: row.quantity,
        deliveryAgentName: row.deliveryAgentName,
        status: row.status,
        serviceNowTicketId: row.serviceNowTicketId,
        receivedAt: row.receivedAt,
        createdAt: row.createdAt,
        dispositionRoute,
        hoursInTransit,
        delayAlert,
      };
    });

    res.json(enriched);
  });

  router.post("/returns/batch-receive", async (req, res) => {
    const parsed = z.object({ ids: z.array(z.string().min(1)).min(1).max(50) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Select at least one awaiting drop." });

    const items = await q<{
      id: string;
      return_id: string;
      order_id: string;
      product_name: string;
      product_sku: string;
      status: string;
    }>(
      "select id, return_id, order_id, product_name, product_sku, status from app_warehouse_returns where id = any($1) and status = 'Awaiting Drop'",
      [parsed.data.ids]
    );

    if (!items.length) return res.status(400).json({ error: "No Awaiting Drop items matched selection." });

    for (const item of items) {
      await processWarehouseDropReceived(item, res.locals.user?.name);
    }

    res.json({
      ok: true,
      count: items.length,
      message: `Batch intake complete: ${items.length} return drop(s) received and routed.`,
    });
  });

  router.post("/returns/:id/verify-otp", async (req, res) => {
    const parsed = otpBody.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "OTP is required." });

    const item = await one<{
      id: string;
      return_id: string;
      order_id: string;
      product_name: string;
      product_sku: string;
      status: string;
      otp_hash: string;
      otp_attempts: number;
    }>(
      "select id, return_id, order_id, product_name, product_sku, status, otp_hash, otp_attempts from app_warehouse_returns where id = $1",
      [req.params.id]
    );
    if (!item) return res.status(404).json({ error: "Warehouse return not found." });
    if (item.status === "Received") return res.status(400).json({ error: "Return already received." });
    if (item.otp_attempts >= MAX_OTP_ATTEMPTS) {
      return res.status(429).json({ error: "Maximum OTP attempts exceeded. Request a fresh drop OTP." });
    }

    const ok = await bcrypt.compare(parsed.data.otp, item.otp_hash);
    if (!ok) {
      const nextAttempts = item.otp_attempts + 1;
      await q("update app_warehouse_returns set otp_attempts = $1 where id = $2", [nextAttempts, item.id]);
      const remaining = MAX_OTP_ATTEMPTS - nextAttempts;
      return res.status(remaining > 0 ? 400 : 429).json({
        error:
          remaining > 0
            ? `Incorrect OTP. ${remaining} attempt${remaining === 1 ? "" : "s"} remaining.`
            : "Maximum OTP attempts exceeded. Request a fresh drop OTP.",
      });
    }

    const disposition = await processWarehouseDropReceived(item, res.locals.user?.name);
    res.json({
      ok: true,
      message:
        disposition === "FAST_TRACK_RESTOCK"
          ? "Drop confirmed. Auto-routed to Fast-Track Restock."
          : disposition === "HIGH_RISK_INSPECTION"
            ? "Drop confirmed. Routed to High-Risk / Senior QC Inspection."
            : "Drop confirmed. Item sent to Standard QC.",
      status: "Received",
      dispositionRoute: disposition,
    });
  });

  return router;
}

export function qcRouter() {
  const router = Router();
  router.use(requireRole("qc"));

  router.get("/pickup-photo/:returnId", async (req, res) => {
    const row = await one<{ proof_photo_path: string | null }>(
      "select proof_photo_path from app_delivery_tasks where return_id = $1 and proof_photo_path is not null order by completed_at desc nulls last limit 1",
      [req.params.returnId]
    );
    if (!row?.proof_photo_path) return res.status(404).json({ error: "No pickup photo found." });
    res.sendFile(path.resolve(row.proof_photo_path), (err) => {
      if (err && !res.headersSent) res.status(404).json({ error: "Pickup photo file unavailable." });
    });
  });

  router.get("/items", async (_req, res) => {
    const toBrowserImageUrl = async (imgPathOrUrl?: string | null): Promise<string | null> => {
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
    };

    const rows = await q(
      `select q.id, q.return_id as "returnId", q.order_id as "orderId",
              coalesce(p.product_name, q.product_name) as "productName",
              coalesce(p.product_id, q.product_sku) as "productSku",
              p.image_url as "catalogImageUrl",
              dt.proof_photo_path as "pickupPhotoPath",
              c.risk_profile as "riskProfile",
              q.reason, q.request_type as "requestType", q.status,
              q.customer_images as "rawCustomerImages",
              r.ai_defect_summary as "returnAiSummary",
              q.image_validation_result as "imageValidationResult",
              q.ai_defect_summary as "aiDefectSummary",
              q.checklist, q.outcome, q.remarks, q.submitted_at as "submittedAt"
         from app_qc_items q
         left join orders o on o.order_id = q.order_id
         left join products p on p.product_id = o.product_id
         left join customers c on c.customer_id = o.customer_id
         left join return_requests r on r.case_id = q.return_id
         left join lateral (
           select proof_photo_path from app_delivery_tasks
            where return_id = q.return_id and proof_photo_path is not null
            order by completed_at desc nulls last limit 1
         ) dt on true
        order by q.created_at desc, q.id asc`
    );

    const enriched = await Promise.all(
      rows.map(async (row: any) => {
        const ai = row.aiDefectSummary || row.returnAiSummary || null;
        const storedImgs: string[] = Array.isArray(row.rawCustomerImages) ? row.rawCustomerImages : [];
        const aiImgs: string[] = Array.isArray(ai?.evidence_images) ? ai.evidence_images : [];
        const rawCustomerList = storedImgs.length > 0 ? storedImgs : aiImgs;
        const customerImages = (await Promise.all(rawCustomerList.map((src) => toBrowserImageUrl(src)))).filter(
          (u): u is string => Boolean(u)
        );
        const pickupPhotoUrl = await toBrowserImageUrl(row.pickupPhotoPath);

        const risk = row.riskProfile || {};
        const riskScore = Number(risk.risk_score ?? 20);
        const valText = String(row.imageValidationResult || "");
        const clipMismatch = /mismatch|rejected_wrong_product|wrong_product/i.test(valText);
        const aiRejected = /rejected_ai_image|ai_generated/i.test(valText);

        const serialOk = ai?.matches_expected_variant !== false;
        const packagingOk = !/missing_parts|missing packaging/i.test(String(row.reason || "")) && !clipMismatch;
        const defectOk = ai ? Boolean(ai.defect_detected && ai.matches_claimed_reason) : !/no defect/i.test(valText);
        const noTamperOk = !aiRejected && riskScore < 70 && !risk.fraud_flag;

        const warnings: string[] = [];
        if (clipMismatch) warnings.push("CLIP/Vision detected a potential product mismatch against catalog reference.");
        if (aiRejected) warnings.push("Stage 1 Authenticity flagged potential AI-generated or tampered evidence.");
        if (ai?.matches_expected_variant === false) warnings.push("Back-label OCR serial/model does not match expected catalog variant.");
        if (ai?.is_blurry) warnings.push("Submitted evidence photo was flagged as blurry.");
        if (riskScore >= 70 || risk.fraud_flag) warnings.push(`High customer risk score (${riskScore}/100) — inspect physical item carefully.`);

        const checklist = [
          { key: "serial_match", label: "Serial number matches order record", passed: serialOk },
          { key: "original_packaging", label: "Original packaging & accessories present", passed: packagingOk },
          { key: "defect_confirmed", label: "Reported defect / damage confirmed", passed: defectOk },
          { key: "no_customer_tamper", label: "No signs of customer-induced tampering", passed: noTamperOk },
        ];
        const passedCount = checklist.filter((c) => c.passed).length;
        const suggestedOutcome: "Approved" | "Rejected" =
          passedCount >= 3 && !clipMismatch && !aiRejected && serialOk ? "Approved" : "Rejected";
        const confidence = Math.max(
          45,
          Math.min(98, Math.round((passedCount / 4) * 75 + (ai ? 15 : 0) + (pickupPhotoUrl ? 8 : 0) - warnings.length * 10))
        );

        const failedLabels = checklist.filter((c) => !c.passed).map((c) => c.label);
        const suggestedRejectionRemarks = failedLabels.length
          ? `Rejected per return policy: failed verification on ${failedLabels.join("; ")}.${warnings[0] ? ` (${warnings[0]})` : ""}`
          : "Rejected per QC inspection policy: item failed physical verification criteria.";

        return {
          ...row,
          customerImages,
          pickupPhotoUrl,
          aiSuggestion: {
            checklist,
            suggestedOutcome,
            confidence,
            warnings,
            suggestedRejectionRemarks,
          },
        };
      })
    );

    res.json(enriched);
  });

  router.post("/items/:id/result", async (req, res) => {
    const parsed = qcResultBody.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join("; ") });
    }

    const existing = await one<{
      id: string;
      status: string;
      return_id: string;
      order_id: string;
      product_name: string;
      product_sku: string;
      reason: string;
      request_type: string;
      image_validation_result: string | null;
    }>(
      "select id, status, return_id, order_id, product_name, product_sku, reason, request_type, image_validation_result from app_qc_items where id = $1",
      [req.params.id]
    );
    if (!existing) return res.status(404).json({ error: "QC item not found." });
    if (existing.status === "Completed") return res.status(409).json({ error: "QC result already submitted." });

    const updated = await one(
      `update app_qc_items
          set status = 'Completed',
              outcome = $2,
              checklist = $3::jsonb,
              remarks = $4,
              submitted_at = now()
        where id = $1
        returning id, return_id as "returnId", order_id as "orderId", product_name as "productName",
                  product_sku as "productSku", reason, request_type as "requestType", status,
                  customer_images as "customerImages", image_validation_result as "imageValidationResult",
                  checklist, outcome, remarks, submitted_at as "submittedAt"`,
      [existing.id, parsed.data.outcome, JSON.stringify(parsed.data.checklist), parsed.data.remarks]
    );

    void closeServiceNowTicket({
      returnId: existing.return_id,
      team: "QUALITY_CONTROL_TEAM",
      actorName: res.locals.user?.name,
    });

    const qcCust = await lookupOrderCustomer(existing.order_id);

    if (parsed.data.outcome === "Approved" && existing.request_type.toLowerCase() === "refund") {
      const existingRefund = await one("select id from app_accountant_refunds where return_id = $1 limit 1", [existing.return_id]);
      if (!existingRefund) {
        const suffix = Date.now().toString().slice(-5);
        const accId = `ACC-${suffix}`;
        const amt = Number(qcCust?.total_amount ?? 0);
        await q(
          `insert into app_accountant_refunds(id, refund_id, return_id, order_id, customer_name, customer_email, amount, payment_method, qc_result, status)
           values($1, $2, $3, $4, $5, $6, $7, 'Original Payment Method', 'Approved', 'Pending Confirmation')`,
          [
            accId,
            `REF-2026-${suffix}`,
            existing.return_id,
            existing.order_id,
            qcCust?.full_name || "Customer",
            qcCust?.email || "customer@retail.local",
            amt,
          ]
        );
        if (amt > 0 && amt <= 2500 && qcCust?.customer_id) {
          const qcRisk = await evaluateCustomerFraudRisk(qcCust.customer_id).catch(() => null);
          if (qcRisk?.workflow_tier === "LOW_RISK") {
            const accRow = await one<any>(
              "select id, refund_id, return_id, order_id, customer_name, customer_email, amount::float8 as amount, payment_method, status from app_accountant_refunds where id = $1",
              [accId]
            ).catch(() => null);
            if (accRow) {
              const guard = await checkRefundGuards(accRow);
              if (!guard.guardBlocked) {
                void executeRefundPayout(accRow);
              }
            }
          }
        }
      }
    } else if (
      parsed.data.outcome === "Approved" &&
      (existing.request_type === "Replacement" || existing.request_type === "Exchange")
    ) {
      const existingRepl = await one(
        "select id from app_delivery_tasks where return_id = $1 and task_type = 'replacement' limit 1",
        [existing.return_id]
      );
      if (!existingRepl) {
        const [replReq, origOrder, custAddr] = await Promise.all([
          one<{ replacement_product_id: string | null; replacement_product_name: string | null }>(
            "select replacement_product_id, replacement_product_name from replacement_requests where case_id = $1 limit 1",
            [existing.return_id]
          ).catch(() => null),
          one<{
            customer_id: string;
            product_id: string;
            vendor_id: string | null;
            currency: string | null;
            shipping_address_id: string | null;
            warehouse_id: string | null;
          }>(
            "select customer_id, product_id, vendor_id, currency, shipping_address_id, warehouse_id from orders where order_id = $1 limit 1",
            [existing.order_id]
          ).catch(() => null),
          qcCust?.customer_id
            ? one<{
                address_line1: string | null;
                city: string | null;
                state: string | null;
                postal_code: string | null;
              }>(
                "select address_line1, city, state, postal_code from customer_addresses where customer_id = $1 order by is_default desc limit 1",
                [qcCust.customer_id]
              ).catch(() => null)
            : Promise.resolve(null),
        ]);

        const replProductId = replReq?.replacement_product_id || qcCust?.product_id || origOrder?.product_id || existing.product_sku;
        const replProductName = replReq?.replacement_product_name || qcCust?.product_name || existing.product_name;
        const formattedAddress = custAddr
          ? [custAddr.address_line1, custAddr.city, custAddr.state, custAddr.postal_code].filter(Boolean).join(", ")
          : "Registered Customer Address";

        // Generate a new sequential Order ID in `orders` for the replacement shipment
        const nextOrdRow = await one<{ id: string }>(
          `select 'ORD' || lpad((coalesce(max(substring(order_id from 4)::int), 0) + 1)::text, 6, '0') as id
             from orders where order_id ~ '^ORD[0-9]+$'`
        ).catch(() => null);
        const newOrderId = nextOrdRow?.id || `ORD${Date.now().toString().slice(-6)}`;
        const nowIso = new Date().toISOString();
        const delId = `DEL-${Date.now().toString().slice(-6)}`;
        const newOrderItemId = `OI-${Date.now().toString().slice(-6)}`;

        if (origOrder?.customer_id) {
          await q(
            `insert into orders(
               _id, order_id, customer_id, product_id, vendor_id, order_date, order_status,
               shipping_fee, tax_amount, discount_amount, total_amount, currency, payment_status,
               delivery_id, shipping_address_id, warehouse_id, created_at
             )
             values($1, $2, $3, $4, $5, $6, 'OUT_FOR_DELIVERY', 0, 0, 0, 0, $7, 'REPLACEMENT', $8, $9, $10, $6)`,
            [
              newOrderId,
              newOrderId,
              origOrder.customer_id,
              replProductId,
              origOrder.vendor_id,
              nowIso,
              origOrder.currency || "USD",
              delId,
              origOrder.shipping_address_id,
              origOrder.warehouse_id,
            ]
          ).catch(() => {});

          await q(
            `insert into order_items(_id, order_item_id, order_id, customer_id, product_id, return_status)
             values($1, $1, $2, $3, $4, 'NOT_RETURNED')`,
            [newOrderItemId, newOrderId, origOrder.customer_id, replProductId]
          ).catch(() => {});
        }

        await Promise.all([
          q("update replacement_requests set status = 'DISPATCHED', updated_at = $1 where case_id = $2", [nowIso, existing.return_id]).catch(() => {}),
          q("update return_requests set return_status = 'REPLACEMENT_DISPATCHED', updated_at = $1 where case_id = $2", [nowIso, existing.return_id]).catch(() => {}),
        ]);

        const deliveryOtp = String(randomInt(100000, 999999));
        const otpHash = await bcrypt.hash(deliveryOtp, 10);
        await q(
          `insert into app_delivery_tasks(id, return_id, order_id, product_name, product_sku, quantity, task_type, customer_name, phone, address, status, otp_hash)
           values($1, $2, $3, $4, $5, 1, 'replacement', $6, $7, $8, 'Pending', $9)`,
          [
            delId,
            existing.return_id,
            newOrderId,
            replProductName,
            replProductId,
            qcCust?.full_name || "Customer",
            qcCust?.phone || "",
            formattedAddress,
            otpHash,
          ]
        );

        const repMember = await pickTeamMember("REPLACEMENT_OPERATIONS");
        void triggerDeliveryAgentAssign({
          event: "REPLACEMENT_DELIVERY",
          case_id: existing.return_id,
          customer_id: qcCust?.customer_id || origOrder?.customer_id || existing.return_id,
          order_id: newOrderId,
          order_item_id: newOrderItemId,
          product_id: replProductId,
          product_name: replProductName,
          return_reason: existing.reason,
          return_status: "REPLACEMENT_DISPATCHED",
          refund_requested: false,
          refund_amount: 0,
          refund_reason: existing.reason,
          pickup_required: false,
          pickup_address: {
            name: qcCust?.full_name || "Customer",
            phone: qcCust?.phone || "",
            address: formattedAddress,
            city: custAddr?.city || repMember.city || "Austin",
            state: custAddr?.state || "Texas",
            pincode: custAddr?.postal_code || "78701",
          },
          created_at: nowIso,
          updated_at: nowIso,
        });

        if (qcCust) {
          void notifyReplacementAgentAssigned(qcCust, {
            order_id: newOrderId,
            case_id: existing.return_id,
            product_id: replProductId,
            product_name: replProductName,
            replacement_order_id: newOrderId,
            expected_delivery_date: new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10),
            agent_id: repMember.id,
            agent_name: repMember.name,
            agent_phone: repMember.phone,
            delivery_id: delId,
            delivery_otp: deliveryOtp,
            delivery_address: formattedAddress,
          });
        }
        void createServiceNowTicket({
          returnId: existing.return_id,
          orderId: newOrderId,
          customerId: qcCust?.customer_id || existing.return_id,
          team: "REPLACEMENT_OPERATIONS",
        });
      }
    }

    const qcTargetCustomer = qcCust ?? {
      customer_id: existing.return_id,
      full_name: "Customer",
      email: null,
    };
    void notifyQCResultUpdate(qcTargetCustomer, {
      order_id: existing.order_id,
      case_id: existing.return_id,
      product_id: (qcCust?.product_id) || existing.product_sku,
      product_name: (qcCust?.product_name) || existing.product_name,
      return_reason: existing.reason,
      request_type: existing.request_type,
      inspection_id: existing.id,
      outcome: parsed.data.outcome === "Approved" ? "APPROVED" : "REJECTED",
      inspected_by: res.locals.user?.name || "QC Specialist",
      remarks: parsed.data.remarks,
      checklist: parsed.data.checklist,
      ai_validation_result: existing.image_validation_result,
    });

    const qcApproved = parsed.data.outcome === "Approved";
    if (!qcApproved && qcCust?.customer_id) {
      void recordQcFraudOutcome({
        customerId: qcCust.customer_id,
        caseId: existing.return_id,
        outcome: "Rejected",
        reason: parsed.data.remarks || existing.reason,
      });
    }
    void publishCustomerLiveUpdateByCase({
      caseId: existing.return_id,
      eventType: qcApproved ? "QC_PASSED" : "QC_FAILED",
      title: qcApproved ? "Quality Check Passed" : "Quality Check Failed",
      message: qcApproved
        ? `Quality inspection passed for ${existing.product_name} (Case ${existing.return_id}). ${existing.request_type === "Replacement" ? "Replacement dispatch is being arranged." : "Refund processing has started."}`
        : `Quality inspection failed for ${existing.product_name} (Case ${existing.return_id})${parsed.data.remarks ? `: ${parsed.data.remarks}` : "."}`,
      stage: qcApproved ? "QC Passed" : "QC Failed",
    });

    res.json(updated);
  });

  return router;
}

async function checkRefundGuards(row: {
  id: string;
  return_id: string;
  order_id: string;
  amount: number;
}) {
  const flags: string[] = [];
  const [ord, repl, dupPayout] = await Promise.all([
    one<{ total_amount: number }>("select total_amount::float8 as total_amount from orders where order_id = $1 limit 1", [row.order_id]).catch(() => null),
    one<{ case_id: string; status: string }>(
      "select case_id, status from replacement_requests where case_id = $1 and upper(coalesce(status,'')) not in ('CANCELLED','REJECTED') limit 1",
      [row.return_id]
    ).catch(() => null),
    one<{ id: string; refund_id: string }>(
      "select id, refund_id from app_accountant_refunds where return_id = $1 and id <> $2 and status in ('Completed', 'Processing') limit 1",
      [row.return_id, row.id]
    ).catch(() => null),
  ]);

  if (ord && Number(row.amount) > Number(ord.total_amount) + 0.01) {
    flags.push(`Over-refund: amount ($${Number(row.amount).toFixed(2)}) exceeds order value ($${Number(ord.total_amount).toFixed(2)}).`);
  }
  if (repl) {
    flags.push(`Replacement already active/dispatched (${repl.status}) for case ${row.return_id}.`);
  }
  if (dupPayout) {
    flags.push(`Duplicate payout ${dupPayout.refund_id} already exists for case ${row.return_id}.`);
  }
  return { guardFlags: flags, guardBlocked: flags.length > 0 };
}

async function executeRefundPayout(existing: {
  id: string;
  refund_id: string;
  return_id: string;
  order_id: string;
  customer_name: string;
  customer_email: string;
  amount: number;
  payment_method: string;
}) {
  const updated = await one(
    `update app_accountant_refunds
        set status = 'Processing',
            failure_reason = null,
            updated_at = now()
      where id = $1
      returning id, refund_id as "refundId", return_id as "returnId", order_id as "orderId",
                customer_name as "customerName", customer_email as "customerEmail",
                amount::float8 as amount, payment_method as "paymentMethod",
                qc_result as "qcResult", status, failure_reason as "failureReason",
                updated_at as "updatedAt"`,
    [existing.id]
  );

  const refCust = (await lookupOrderCustomer(existing.order_id)) ?? {
    customer_id: existing.return_id,
    full_name: existing.customer_name,
    email: existing.customer_email,
  };
  const retReasonRow = await one<{ return_reason: string | null }>(
    "select return_reason from return_requests where case_id = $1 limit 1",
    [existing.return_id]
  ).catch(() => null);

  void Promise.all([
    notifyRefundConfirmed(refCust, {
      order_id: existing.order_id,
      case_id: existing.return_id,
      product_id: "product_id" in refCust ? refCust.product_id : null,
      product_name: "product_name" in refCust ? refCust.product_name : null,
      finance_approval_id: existing.id,
      refund_amount: Number(existing.amount),
      refund_transaction_id: existing.refund_id,
      refund_method: existing.payment_method,
    }),
    triggerRefundProcess(refCust, {
      payment_type: existing.payment_method,
      order_id: existing.order_id,
      return_request_id: existing.return_id,
      payment_id: existing.refund_id,
      refund_amount: Number(existing.amount),
      refund_reason: retReasonRow?.return_reason || "Approved return refund",
      refund_status: "Processing",
    }),
  ]);

  void publishCustomerLiveUpdateByCase({
    caseId: existing.return_id,
    eventType: "REFUND_CONFIRMED",
    title: "Refund Initiated",
    message: `Your refund of $${Number(existing.amount).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} for Case ${existing.return_id} has been confirmed and initiated via ${existing.payment_method}.`,
    stage: "Refund Completed",
  });

  return updated;
}

export function accountantsRouter() {
  const router = Router();
  router.use(requireRole("accountant"));

  router.get("/daily-ledger", async (_req, res) => {
    const hasRefundTx = Boolean(
      (await one<{ ok: boolean }>("select to_regclass('refund_transactions') is not null as ok").catch(() => null))?.ok
    );

    const rows = hasRefundTx
      ? await q<{
          id: string;
          refund_id: string;
          return_id: string;
          order_id: string;
          amount: number;
          status: string;
          failure_reason: string | null;
          updated_at: string;
        }>(
          `select r.id, r.refund_id, r.return_id, r.order_id, r.amount::float8 as amount,
                  case
                    when r.status <> 'Pending Confirmation' and lower(coalesce(rt.payment_link_status, '')) = 'paid' then 'Completed'
                    else r.status
                  end as status,
                  r.failure_reason, coalesce(rt.updated_at, r.updated_at) as updated_at
             from app_accountant_refunds r
             left join lateral (
               select rt.payment_link_status, rt.updated_at
                 from refund_transactions rt
                where (rt.return_request_id is not null and rt.return_request_id = r.return_id)
                   or (rt.refund_id is not null and rt.refund_id = r.refund_id)
                   or (rt.order_id is not null and rt.order_id = r.order_id and rt.return_request_id is null and coalesce(rt.updated_at, rt.created_at) >= r.updated_at)
                order by rt.updated_at desc nulls last, rt.created_at desc nulls last
                limit 1
             ) rt on true
           union all
           select rt.id::text as id,
                  coalesce(nullif(rt.refund_id, ''), rt.payment_link_id, rt.id::text) as refund_id,
                  coalesce(rt.return_request_id, '-') as return_id,
                  coalesce(rt.order_id, '-') as order_id,
                  coalesce(rt.amount_paid, rt.amount, 0)::float8 as amount,
                  'Completed' as status,
                  null::text as failure_reason,
                  coalesce(rt.updated_at, rt.created_at, now()) as updated_at
             from refund_transactions rt
            where lower(coalesce(rt.payment_link_status, '')) = 'paid'
              and not exists (
                select 1 from app_accountant_refunds r
                 where (rt.return_request_id is not null and r.return_id = rt.return_request_id)
                    or (rt.order_id is not null and r.order_id = rt.order_id)
                    or (rt.refund_id is not null and r.refund_id = rt.refund_id)
              )
           order by updated_at desc`
        )
      : await q<{
          id: string;
          refund_id: string;
          return_id: string;
          order_id: string;
          amount: number;
          status: string;
          failure_reason: string | null;
          updated_at: string;
        }>(
          "select id, refund_id, return_id, order_id, amount::float8 as amount, status, failure_reason, updated_at from app_accountant_refunds order by updated_at desc"
        );

    const nowMs = Date.now();
    const summary = {
      generatedAt: new Date().toISOString(),
      completedCount: 0,
      completedTotal: 0,
      processingCount: 0,
      processingTotal: 0,
      pendingCount: 0,
      pendingTotal: 0,
      failedCount: 0,
      failedTotal: 0,
      stuckCount: 0,
      flaggedDiscrepancies: [] as Array<{ refundId: string; returnId: string; issue: string }>,
    };

    for (const r of rows) {
      const amt = Number(r.amount || 0);
      if (r.status === "Completed") {
        summary.completedCount++;
        summary.completedTotal += amt;
      } else if (r.status === "Processing") {
        summary.processingCount++;
        summary.processingTotal += amt;
        const hrs = r.updated_at ? (nowMs - new Date(r.updated_at).getTime()) / 3_600_000 : 0;
        if (hrs >= 24) {
          summary.stuckCount++;
          summary.flaggedDiscrepancies.push({
            refundId: r.refund_id,
            returnId: r.return_id,
            issue: `Stuck in Processing for ${Math.floor(hrs)}h`,
          });
        }
      } else if (r.status === "Failed") {
        summary.failedCount++;
        summary.failedTotal += amt;
        summary.flaggedDiscrepancies.push({
          refundId: r.refund_id,
          returnId: r.return_id,
          issue: r.failure_reason || "Gateway payout failed",
        });
      } else {
        summary.pendingCount++;
        summary.pendingTotal += amt;
      }

      const guard = await checkRefundGuards(r);
      for (const flag of guard.guardFlags) {
        summary.flaggedDiscrepancies.push({
          refundId: r.refund_id,
          returnId: r.return_id,
          issue: flag,
        });
      }
    }

    res.json(summary);
  });

  router.get("/refunds", async (_req, res) => {
    const hasRefundTx = Boolean(
      (await one<{ ok: boolean }>("select to_regclass('refund_transactions') is not null as ok").catch(() => null))?.ok
    );

    if (!hasRefundTx) {
      const rows = await q(
        `select id, refund_id as "refundId", return_id as "returnId", order_id as "orderId",
                customer_name as "customerName", customer_email as "customerEmail",
                amount::float8 as amount, payment_method as "paymentMethod",
                qc_result as "qcResult", status, failure_reason as "failureReason",
                updated_at as "updatedAt"
           from app_accountant_refunds
          order by updated_at desc, id asc`
      );
      return res.json(rows);
    }

    const rows = await q<{
      id: string;
      refundId: string;
      returnId: string;
      orderId: string;
      customerName: string;
      customerEmail: string;
      amount: number;
      paymentMethod: string;
      qcResult: string;
      status: string;
      failureReason: string | null;
      updatedAt: string;
      paymentLinkStatus: string | null;
      paymentId: string | null;
      paymentLinkId: string | null;
      refundStatus: string | null;
      shortUrl: string | null;
      amountPaid: number | null;
      prevStatus?: string | null;
    }>(
      `with matched as (
         select r.id, r.refund_id as "refundId", r.return_id as "returnId", r.order_id as "orderId",
                r.customer_name as "customerName", r.customer_email as "customerEmail",
                r.amount::float8 as amount, r.payment_method as "paymentMethod",
                r.qc_result as "qcResult",
                r.status as "prevStatus",
                case
                  when r.status <> 'Pending Confirmation' and lower(coalesce(rt.payment_link_status, '')) = 'paid' then 'Completed'
                  else r.status
                end as status,
                r.failure_reason as "failureReason",
                coalesce(rt.updated_at, r.updated_at) as "updatedAt",
                case when r.status <> 'Pending Confirmation' then rt.payment_link_status else null end as "paymentLinkStatus",
                rt.payment_id as "paymentId",
                rt.payment_link_id as "paymentLinkId",
                rt.refund_status as "refundStatus",
                rt.short_url as "shortUrl",
                rt.amount_paid::float8 as "amountPaid"
           from app_accountant_refunds r
           left join lateral (
             select rt.payment_link_status, rt.payment_id, rt.payment_link_id,
                    rt.refund_status, rt.short_url, rt.amount_paid, rt.updated_at
               from refund_transactions rt
              where (rt.return_request_id is not null and rt.return_request_id = r.return_id)
                 or (rt.refund_id is not null and rt.refund_id = r.refund_id)
                 or (rt.order_id is not null and rt.order_id = r.order_id and rt.return_request_id is null and coalesce(rt.updated_at, rt.created_at) >= r.updated_at)
              order by rt.updated_at desc nulls last, rt.created_at desc nulls last
              limit 1
           ) rt on true
       ),
       standalone_paid as (
         select rt.id::text as id,
                coalesce(nullif(rt.refund_id, ''), rt.payment_link_id, rt.id::text) as "refundId",
                coalesce(rt.return_request_id, '-') as "returnId",
                coalesce(rt.order_id, '-') as "orderId",
                coalesce(c.full_name, rt.customer_id, 'Customer') as "customerName",
                coalesce(c.email, 'customer@retail.local') as "customerEmail",
                coalesce(rt.amount_paid, rt.amount, 0)::float8 as amount,
                'Razorpay Payment Link' as "paymentMethod",
                'Approved' as "qcResult",
                'Completed' as "prevStatus",
                'Completed' as status,
                null::text as "failureReason",
                coalesce(rt.updated_at, rt.created_at, now()) as "updatedAt",
                rt.payment_link_status as "paymentLinkStatus",
                rt.payment_id as "paymentId",
                rt.payment_link_id as "paymentLinkId",
                rt.refund_status as "refundStatus",
                rt.short_url as "shortUrl",
                rt.amount_paid::float8 as "amountPaid"
           from refund_transactions rt
           left join customers c on c.customer_id = rt.customer_id
          where lower(coalesce(rt.payment_link_status, '')) = 'paid'
            and not exists (
              select 1 from app_accountant_refunds r
               where (rt.return_request_id is not null and r.return_id = rt.return_request_id)
                  or (rt.order_id is not null and r.order_id = rt.order_id)
                  or (rt.refund_id is not null and r.refund_id = rt.refund_id)
            )
       )
       select * from matched
       union all
       select * from standalone_paid
       order by "updatedAt" desc, id asc`
    );

    // Sync any newly-paid rows to 'Completed' atomically and fire REFUND_COMPLETED once
    for (const row of rows) {
      if (row.status === "Completed" && row.prevStatus && row.prevStatus !== "Completed") {
        const transitioned = await one<{ id: string }>(
          `update app_accountant_refunds
              set status = 'Completed', failure_reason = null, updated_at = now()
            where id = $1 and status <> 'Completed'
            returning id`,
          [row.id]
        ).catch(() => null);
        if (transitioned) {
          const refCust = (await lookupOrderCustomer(row.orderId)) ?? {
            customer_id: row.returnId,
            full_name: row.customerName,
            email: row.customerEmail,
          };
          void notifyRefundCompleted(refCust, {
            order_id: row.orderId,
            case_id: row.returnId,
            product_id: "product_id" in refCust ? refCust.product_id : null,
            product_name: "product_name" in refCust ? refCust.product_name : null,
            finance_approval_id: row.id,
            refund_amount: Number(row.amount),
            refund_transaction_id: row.refundId,
            payment_gateway_reference: row.paymentId || row.paymentLinkId || row.refundId,
            bank_reference_number: row.paymentId || row.refundId,
          });
        }
      }
      delete row.prevStatus;
    }

    const withGuards = await Promise.all(
      rows.map(async (row) => {
        if (row.status === "Completed") return { ...row, guardFlags: [], guardBlocked: false };
        const guard = await checkRefundGuards({
          id: row.id,
          return_id: row.returnId,
          order_id: row.orderId,
          amount: Number(row.amount || 0),
        });
        return { ...row, ...guard };
      })
    );

    res.json(withGuards);
  });

  router.post("/refunds/:id/smart-retry", async (req, res) => {
    const parsed = z
      .object({
        action: z.enum(["retry", "fallback_link"]).default("retry"),
        alternateMethod: z.string().max(80).optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: "Invalid retry payload." });

    const existing = await one<{
      id: string;
      refund_id: string;
      return_id: string;
      order_id: string;
      customer_name: string;
      customer_email: string;
      amount: number;
      payment_method: string;
      status: string;
      failure_reason: string | null;
    }>(
      "select id, refund_id, return_id, order_id, customer_name, customer_email, amount::float8 as amount, payment_method, status, failure_reason from app_accountant_refunds where id = $1",
      [req.params.id]
    );
    if (!existing) return res.status(404).json({ error: "Refund record not found." });

    const guard = await checkRefundGuards(existing);
    if (guard.guardBlocked) {
      return res.status(409).json({ error: guard.guardFlags.join(" ") });
    }

    if (parsed.data.action === "fallback_link") {
      await publishCustomerLiveUpdateByCase({
        caseId: existing.return_id,
        eventType: "PAYOUT_FALLBACK",
        title: "Choose Alternate Refund Method",
        message: `Your refund of $${Number(existing.amount).toFixed(2)} for Case ${existing.return_id} could not complete via ${existing.payment_method}${existing.failure_reason ? ` (${existing.failure_reason})` : ""}. Reply in chat to switch to UPI or Instant Store Credit.`,
        stage: "Action Required",
      });
      return res.json({
        ok: true,
        message: `Sent alternate payout link (UPI / Store Credit) to customer chatbot for ${existing.return_id}.`,
      });
    }

    if (parsed.data.alternateMethod) {
      await q("update app_accountant_refunds set payment_method = $1 where id = $2", [
        parsed.data.alternateMethod,
        existing.id,
      ]);
      existing.payment_method = parsed.data.alternateMethod;
    }

    const updated = await executeRefundPayout(existing);
    res.json({ ok: true, refund: updated, message: `Smart retry triggered for ${existing.refund_id}.` });
  });

  router.post("/refunds/:id/confirm", async (req, res) => {
    const existing = await one<{
      id: string;
      refund_id: string;
      return_id: string;
      order_id: string;
      customer_name: string;
      customer_email: string;
      amount: number;
      payment_method: string;
      status: string;
    }>(
      "select id, refund_id, return_id, order_id, customer_name, customer_email, amount::float8 as amount, payment_method, status from app_accountant_refunds where id = $1",
      [req.params.id]
    );
    if (!existing) return res.status(404).json({ error: "Refund record not found." });
    if (existing.status === "Completed") return res.status(400).json({ error: "Refund is already completed." });

    const guard = await checkRefundGuards(existing);
    if (guard.guardBlocked) {
      return res.status(409).json({ error: `Blocked by Duplicate/Over-Refund Guard: ${guard.guardFlags.join(" ")}` });
    }

    const updated = await executeRefundPayout(existing);
    res.json(updated);
  });

  return router;
}
