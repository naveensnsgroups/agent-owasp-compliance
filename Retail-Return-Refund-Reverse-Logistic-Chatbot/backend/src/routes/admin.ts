import { Router } from "express";
import { z } from "zod";
import type { ChatGraph } from "../agent/graph";
import { q, one } from "../db";
import { ESCALATION_STATUSES, LIST_LIMITS, RULE_TYPES, invalidConditionsForCategory } from "../domain";
import { requireRole } from "../http";
import { clearSemanticMemoryCache } from "../semantic_cache";
import { pendingConfirmation, transcript } from "./chat";

const policy = z.object({
  rule_type: z.enum(RULE_TYPES).default("COMMON"),
  vendor_id: z.string().trim().max(100).nullable().optional(),
  vendor_name: z.string().trim().max(200).nullable().optional(),
  policy_name: z.string().trim().min(1).max(200),
  category: z.string().trim().min(1).max(200),
  return_window_days: z.coerce.number().int().min(0).max(3650),
  allowed_conditions: z.array(z.string().trim().toUpperCase().min(1)).min(1, "Select at least one allowed condition"),
  seal_requirement: z.string().max(200).default(""),
  packaging_required: z.boolean(),
  accessories_required: z.boolean(),
  refund_allowed: z.boolean(),
  replacement_allowed: z.boolean(),
  exchange_allowed: z.boolean(),
  high_risk_requires_manual_review: z.boolean(),
  active: z.boolean(),
});
const COLUMNS = Object.keys(policy.shape);
const escalationUpdate = z.object({ status: z.enum(ESCALATION_STATUSES), notes: z.string().max(2000).optional() });

async function normalizePolicyPayload(data: z.infer<typeof policy>) {
  const invalid = invalidConditionsForCategory(data.category, data.allowed_conditions);
  if (invalid.length) {
    return { error: `Invalid condition(s) for ${data.category}: ${invalid.join(", ")}` };
  }
  if (data.rule_type === "VENDOR") {
    if (!data.vendor_id) return { error: "vendor_id is required for VENDOR rules." };
    const vendor = await one("select vendor_id, vendor_name from vendors where vendor_id=$1", [data.vendor_id]);
    if (!vendor) return { error: `Vendor ${data.vendor_id} not found.` };
    return { data: { ...data, vendor_id: vendor.vendor_id, vendor_name: vendor.vendor_name } };
  }
  return { data: { ...data, vendor_id: null, vendor_name: null } };
}

export function adminRouter(graph: ChatGraph) {
  const router = Router();
  router.use(requireRole("admin"));

  router.get("/vendors", async (_req, res) =>
    res.json(await q("select vendor_id, vendor_name, city from vendors order by vendor_name"))
  );

  router.get("/policies", async (_req, res) =>
    res.json(await q("select * from policy_rules order by rule_type, category, policy_rule_id"))
  );

  router.get("/policies/resolve", async (req, res) => {
    const category = String(req.query.category ?? "").trim();
    const vendorId = String(req.query.vendor_id ?? "").trim() || null;
    if (!category) return res.status(400).json({ error: "category is required." });
    const rule = await one(
      `select * from policy_rules
        where active and lower(category)=lower($1)
          and ((rule_type='VENDOR' and vendor_id=$2) or rule_type='COMMON')
        order by case when rule_type='VENDOR' then 0 else 1 end, effective_from desc
        limit 1`,
      [category, vendorId]
    );
    res.json({ rule: rule ?? null });
  });

  router.post("/policies", async (req, res) => {
    const p = policy.safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: p.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
    const norm = await normalizePolicyPayload(p.data);
    if ("error" in norm) return res.status(400).json({ error: norm.error });

    const values = COLUMNS.map((c) => (c === "allowed_conditions" ? JSON.stringify(norm.data.allowed_conditions) : norm.data[c as keyof typeof norm.data]));
    try {
      const row = await one(
        `insert into policy_rules(_id,policy_rule_id,effective_from,${COLUMNS.join(",")})
         select id, id, now()::text, ${COLUMNS.map((_, i) => `$${i + 1}`).join(",")}
           from (select 'POL' || lpad((coalesce(max(substring(policy_rule_id from 4)::int),0)+1)::text, 6, '0') id
                   from policy_rules where policy_rule_id ~ '^POL[0-9]+$') n
         returning policy_rule_id`,
        values
      );
      clearSemanticMemoryCache();
      void q("delete from semantic_cache").catch(() => {});
      res.json({ ok: true, id: row.policy_rule_id });
    } catch (e: any) {
      if (e?.code === "23505") {
        return res.status(409).json({
          error: norm.data.rule_type === "VENDOR"
            ? `A VENDOR policy already exists for ${norm.data.vendor_name} in ${norm.data.category}.`
            : `A COMMON policy already exists for ${norm.data.category}.`,
        });
      }
      throw e;
    }
  });

  router.put("/policies/:id", async (req, res) => {
    const p = policy.safeParse(req.body);
    if (!p.success) return res.status(400).json({ error: p.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") });
    const norm = await normalizePolicyPayload(p.data);
    if ("error" in norm) return res.status(400).json({ error: norm.error });

    const values = COLUMNS.map((c) => (c === "allowed_conditions" ? JSON.stringify(norm.data.allowed_conditions) : norm.data[c as keyof typeof norm.data]));
    try {
      const row = await one(
        `update policy_rules set ${COLUMNS.map((c, i) => `${c}=$${i + 2}`).join(",")} where policy_rule_id=$1 returning policy_rule_id`,
        [req.params.id, ...values]
      );
      if (!row) return res.status(404).json({ error: "Policy not found." });
      clearSemanticMemoryCache();
      void q("delete from semantic_cache").catch(() => {});
      res.json({ ok: true });
    } catch (e: any) {
      if (e?.code === "23505") {
        return res.status(409).json({
          error: norm.data.rule_type === "VENDOR"
            ? `A VENDOR policy already exists for ${norm.data.vendor_name} in ${norm.data.category}.`
            : `A COMMON policy already exists for ${norm.data.category}.`,
        });
      }
      throw e;
    }
  });

  router.get("/escalations", async (_req, res) =>
    res.json(
      await q(
        `select e.*,c.full_name,c.email from app_escalations e left join customers c on c.customer_id=e.customer_id order by e.notified_at desc limit ${LIST_LIMITS.adminRows}`
      )
    )
  );

  router.put("/escalations/:id", async (req, res) => {
    const u = escalationUpdate.safeParse(req.body);
    if (!u.success) return res.status(400).json({ error: "Invalid status." });
    const row = await one(
      `update app_escalations set status=$1, notes=coalesce($2,notes), resolved_by=$3,
              resolved_at=case when $1='RESOLVED' then now() else null end
        where escalation_id=$4 returning escalation_id`,
      [u.data.status, u.data.notes ?? null, res.locals.user.id, req.params.id]
    );
    if (!row) return res.status(404).json({ error: "Escalation not found." });
    res.json({ ok: true });
  });

  router.get("/conversations", async (_req, res) =>
    res.json(
      await q(
        `select s.customer_id,c.full_name,s.session_id,s.title,s.updated_at
           from app_chat_sessions s left join customers c on c.customer_id=s.customer_id
          order by s.updated_at desc limit ${LIST_LIMITS.adminRows}`
      )
    )
  );

  router.get("/conversations/:customerId/:sessionId", async (req, res) => {
    const state = await graph.getState({ configurable: { thread_id: `${req.params.customerId}:${req.params.sessionId}` } });
    res.json({ messages: transcript(state.values.messages), pending: pendingConfirmation(state) });
  });

  return router;
}
