import { Pool } from "pg";
import bcrypt from "bcryptjs";
import { PostgresSaver } from "@langchain/langgraph-checkpoint-postgres";
import { PostgresStore } from "@langchain/langgraph-checkpoint-postgres/store";
import { env } from "./config";
import { CASE_ID_PATTERN, CATEGORY_ALLOWED_CONDITIONS } from "./domain";

const ssl = { verify: true, "no-verify": { rejectUnauthorized: false }, disable: false }[env.PG_SSL];

export const pool = new Pool({ connectionString: env.PG_URI, ssl, max: env.PG_POOL_MAX });

export const q = async <T = any>(sql: string, params: unknown[] = []) => (await pool.query(sql, params)).rows as T[];
export const one = async <T = any>(sql: string, params: unknown[] = []) => (await q<T>(sql, params))[0];

/** LangGraph's Postgres checkpointer on the shared pool: short-term memory (one thread per chat session). */
export const createCheckpointer = () => new PostgresSaver(pool);

/** LangGraph's Postgres Store: long-term memory shared across a customer's conversations. It manages its own small pool. */
export const createStore = () => new PostgresStore({ connectionOptions: { connectionString: env.PG_URI, ssl, max: 2 }, ensureTables: false });

const CASE_TABLES = ["return_requests", "refund_requests", "replacement_requests"];
const APP_TABLES = [
  "app_admins",
  "app_portal_users",
  "app_team_members",
  "app_delivery_tasks",
  "app_warehouse_returns",
  "app_qc_items",
  "app_accountant_refunds",
  "app_chat_sessions",
  "app_chat_live_updates",
  "app_escalations",
  "app_servicenow_tickets",
  "app_seller_case_actions",
  "app_seller_policy_requests",
];

let sellerSchemaReady: Promise<void> | null = null;
/** Ensures seller portal tables and vendor_id column exist (idempotent). */
export function ensureSellerSchema(): Promise<void> {
  if (!sellerSchemaReady) {
    sellerSchemaReady = (async () => {
      await q("alter table app_portal_users add column if not exists vendor_id text");
      await q(`create table if not exists app_seller_case_actions(
        case_id text primary key,
        vendor_id text,
        disposition_action text,
        disposition_notes text,
        dispute_status text,
        dispute_reason text,
        dispute_notes text,
        dispute_escalation_id text,
        replacement_dispatched boolean not null default false,
        replacement_tracking text,
        updated_at timestamptz default now()
      )`);
      await q(`create table if not exists app_seller_policy_requests(
        id text primary key,
        vendor_id text not null,
        vendor_name text,
        category text not null,
        requested_window_days int not null,
        notes text,
        status text not null default 'PENDING',
        created_at timestamptz default now()
      )`);
      await q("alter table app_seller_case_actions enable row level security").catch(() => {});
      await q("alter table app_seller_policy_requests enable row level security").catch(() => {});
    })().catch((err) => {
      sellerSchemaReady = null;
      throw err;
    });
  }
  return sellerSchemaReady;
}

/**
 * One-time schema setup, run at deploy time with `npm run db:setup` (not on every start, per the LangGraph
 * persistence docs). Idempotent. Business tables (customers, orders, policy_rules, ...) come from the migration script.
 */
export async function setupDatabase() {
  await q(`create table if not exists app_admins(
    id serial primary key, email text unique not null, name text, password_hash text not null, created_at timestamptz default now())`);
  await q(`create table if not exists app_portal_users(
    id serial primary key, email text unique not null, name text not null, role text not null, password_hash text not null,
    vendor_id text, active boolean not null default true, created_at timestamptz default now())`);
  await ensureSellerSchema();
  await q(`create table if not exists app_team_members(
    id text primary key, assignment_group text not null, employee_code text unique not null,
    name text not null, email text not null, phone text not null, city text,
    active boolean not null default true, servicenow_user_sys_id text, servicenow_group_sys_id text,
    created_at timestamptz default now())`);
  await q("alter table app_team_members drop constraint if exists app_team_members_email_key");
  await q(`create table if not exists app_delivery_tasks(
    id text primary key, return_id text not null, order_id text not null, product_name text not null, product_sku text not null,
    quantity int not null default 1, task_type text not null, customer_name text not null, phone text not null, address text not null,
    status text not null default 'Pending', otp_hash text not null, otp_attempts int not null default 0,
    proof_photo_path text, completed_at timestamptz, created_at timestamptz default now())`);
  await q("alter table app_delivery_tasks add column if not exists proof_photo_path text");
  await q(`create table if not exists app_warehouse_returns(
    id text primary key, return_id text not null, order_id text not null, product_name text not null, product_sku text not null,
    quantity int not null default 1, delivery_agent_name text not null, status text not null default 'Awaiting Drop',
    service_now_ticket_id text, otp_hash text not null, otp_attempts int not null default 0,
    received_at timestamptz, created_at timestamptz default now())`);
  await q(`create table if not exists app_qc_items(
    id text primary key, return_id text not null, order_id text not null, product_name text not null, product_sku text not null,
    reason text not null, request_type text not null, status text not null default 'Pending',
    customer_images jsonb not null default '[]'::jsonb, image_validation_result text,
    checklist jsonb, outcome text, remarks text, submitted_at timestamptz, created_at timestamptz default now())`);
  await q(`create table if not exists app_accountant_refunds(
    id text primary key, refund_id text unique not null, return_id text not null, order_id text not null,
    customer_name text not null, customer_email text not null, amount numeric(12,2) not null,
    payment_method text not null, qc_result text not null, status text not null default 'Pending Confirmation',
    failure_reason text, updated_at timestamptz default now(), created_at timestamptz default now())`);
  await q(`create table if not exists app_chat_sessions(
    customer_id text not null, session_id text not null, title text not null,
    created_at timestamptz default now(), updated_at timestamptz default now(), primary key(customer_id, session_id))`);
  await q(`create table if not exists app_chat_live_updates(
    id bigserial primary key, customer_id text not null, session_id text, case_id text not null,
    event_type text not null, title text not null, message text not null, stage text,
    created_at timestamptz default now())`);
  await q(`create table if not exists app_escalations(
    id bigserial primary key, escalation_id text unique not null, customer_id text not null, session_id text not null,
    reason text, summary text, case_id text, notified_at timestamptz default now(), status text default 'OPEN',
    resolved_at timestamptz, resolved_by text, notes text)`);
  await q("alter table app_escalations add column if not exists notify_status text");
  await q("alter table app_escalations add column if not exists case_brief jsonb");
  await q(`create table if not exists app_servicenow_tickets(
    id bigserial primary key,
    return_id text not null,
    order_id text not null,
    team text not null,
    ticket_number text,
    sys_id text,
    member_name text,
    status text not null default 'Open',
    created_at timestamptz default now(),
    updated_at timestamptz default now(),
    unique(return_id, team)
  )`);

  // Ensure refund_requests supports the full refund payload columns
  if ((await one("select to_regclass('refund_requests') is not null as ok"))?.ok) {
    await q("alter table refund_requests add column if not exists product_id text");
    await q("alter table refund_requests add column if not exists product_name text");
    await q("alter table refund_requests add column if not exists return_reason text");
    await q("alter table refund_requests add column if not exists refund_amount numeric(12,2)");
    await q("alter table refund_requests add column if not exists refund_currency text");
    await q("alter table refund_requests add column if not exists refund_reason text");
    await q("alter table refund_requests add column if not exists refund_status text");
    await q("alter table refund_requests add column if not exists return_status text");
    await q("alter table refund_requests add column if not exists pickup_required boolean default true");
  }

  // Semantic cache: pgvector table for caching LLM answers to similar questions.
  try {
    await q("create extension if not exists vector");
    await q(`create table if not exists semantic_cache(
      id         bigserial primary key,
      question   text not null,
      embedding  vector(768) not null,
      reply      text not null,
      hit_count  integer not null default 0,
      created_at timestamptz not null default now()
    )`);
    // IVFFlat index for fast approximate nearest-neighbour cosine search.
    await q(`create index if not exists semantic_cache_embedding_idx
      on semantic_cache using ivfflat (embedding vector_cosine_ops) with (lists = 100)`);
    await q("alter table semantic_cache enable row level security").catch(() => {});
  } catch {
    // pgvector extension not installed in minimal or test environments
  }

  await q(`create table if not exists app_evidence_hashes(
    id bigserial primary key,
    customer_id text not null,
    order_id text,
    sha256 text not null,
    fingerprint text,
    slot text,
    created_at timestamptz not null default now()
  )`);
  await q("create index if not exists app_evidence_hashes_sha_idx on app_evidence_hashes(sha256)");
  await q("create index if not exists app_evidence_hashes_cust_idx on app_evidence_hashes(customer_id)");
  await q("alter table app_evidence_hashes enable row level security").catch(() => {});

  await q("alter table app_qc_items add column if not exists ai_defect_summary jsonb").catch(() => {});
  await q("alter table return_requests add column if not exists ai_defect_summary jsonb").catch(() => {});

  await q(`create table if not exists app_webhook_dlq(
    id bigserial primary key,
    job_name text not null,
    url text not null,
    idempotency_key text,
    payload jsonb not null,
    attempts integer not null default 0,
    last_status integer,
    last_error text,
    status text not null default 'FAILED',
    created_at timestamptz not null default now(),
    updated_at timestamptz not null default now()
  )`);
  await q("alter table app_webhook_dlq enable row level security").catch(() => {});

  await q(`create table if not exists app_idempotency_keys(
    key text primary key,
    case_id text,
    result jsonb,
    created_at timestamptz not null default now()
  )`);
  await q("alter table app_idempotency_keys enable row level security").catch(() => {});

  await q(`create table if not exists app_conversation_memory(
    id bigserial primary key,
    customer_id text not null,
    session_id text not null,
    role text not null,
    content text not null,
    extracted jsonb,
    created_at timestamptz not null default now()
  )`);
  await q("create index if not exists app_conv_mem_cust_idx on app_conversation_memory(customer_id, created_at desc)").catch(() => {});
  await q("alter table app_conversation_memory enable row level security").catch(() => {});

  await q(`create table if not exists app_frequent_questions(
    normalized_question text primary key,
    display_question text not null,
    ask_count integer not null default 1,
    customer_ids jsonb not null default '[]'::jsonb,
    updated_at timestamptz not null default now()
  )`);
  await q("alter table app_frequent_questions enable row level security").catch(() => {});

  // Supabase exposes public tables over PostgREST; RLS with no policies keeps these server-only.
  for (const t of APP_TABLES) await q(`alter table ${t} enable row level security`).catch(() => {});

  // Performance indexes for customer order lookups, case checks, and live updates.
  await q("create index if not exists idx_orders_customer_date on orders(customer_id, order_date desc)").catch(() => {});
  await q("create index if not exists idx_refund_requests_customer_case on refund_requests(customer_id, case_id)").catch(() => {});
  await q("create index if not exists idx_replacement_requests_customer_case on replacement_requests(customer_id, case_id)").catch(() => {});
  await q("create index if not exists idx_live_updates_customer_case_created on app_chat_live_updates(customer_id, case_id, created_at)").catch(() => {});

  // Policy rules: support COMMON (fallback) and VENDOR-specific rules, deduplicate per category, and enforce logical conditions.
  await q("alter table policy_rules add column if not exists rule_type text not null default 'COMMON'");
  await q("alter table policy_rules add column if not exists vendor_id text");
  await q("alter table policy_rules add column if not exists vendor_name text");
  await q(`delete from policy_rules a using policy_rules b
    where a.rule_type='COMMON' and b.rule_type='COMMON'
      and lower(a.category)=lower(b.category) and a.policy_rule_id > b.policy_rule_id`);
  for (const [cat, conds] of Object.entries(CATEGORY_ALLOWED_CONDITIONS)) {
    await q("update policy_rules set allowed_conditions=$1::jsonb where lower(category)=lower($2)", [JSON.stringify(conds), cat]);
  }
  await q("create unique index if not exists policy_rules_common_cat_uq on policy_rules (lower(category)) where rule_type='COMMON'");
  await q("create unique index if not exists policy_rules_vendor_cat_uq on policy_rules (vendor_id, lower(category)) where rule_type='VENDOR'");

  // Auto-invalidate semantic_cache whenever policy_rules is inserted, updated, or deleted in PostgreSQL
  await q(`
    create or replace function invalidate_semantic_cache_on_policy_change()
    returns trigger language plpgsql as $$
    begin
      if to_regclass('semantic_cache') is not null then
        delete from semantic_cache;
      end if;
      return null;
    end;
    $$;
  `).catch(() => {});
  await q(`
    drop trigger if exists policy_rules_cache_invalidate_trg on policy_rules;
    create trigger policy_rules_cache_invalidate_trg
    after insert or update or delete on policy_rules
    for each statement execute function invalidate_semantic_cache_on_policy_change();
  `).catch(() => {});

  // Case ids come from a sequence so concurrent requests can never get the same id.
  await q("create sequence if not exists app_case_seq");
  const maxExisting = CASE_TABLES.map(
    (t) => `select coalesce(max(substring(case_id from 5)::int), 0) n from ${t} where case_id ~ '${CASE_ID_PATTERN}'`
  ).join(" union all ");
  await q(`select setval('app_case_seq', greatest(m, 1), m > 0) from (select max(n) m from (${maxExisting}) s) x`);

  // One-time carry-over of the session list from the old app_chat_messages table (messages themselves live in the checkpointer).
  if ((await one("select to_regclass('app_chat_messages') t")).t)
    await q(`insert into app_chat_sessions(customer_id,session_id,title,created_at,updated_at)
      select customer_id, session_id, left(coalesce((array_agg(content order by id) filter (where role='user'))[1], 'Chat'), 80), min(created_at), max(created_at)
      from app_chat_messages group by customer_id, session_id
      on conflict do nothing`);

  if (env.ADMIN_EMAIL && env.ADMIN_PASSWORD)
    await q("insert into app_admins(email,name,password_hash) values($1,'Administrator',$2) on conflict(email) do nothing", [
      env.ADMIN_EMAIL.toLowerCase(),
      await bcrypt.hash(env.ADMIN_PASSWORD, 10),
    ]);

  const portalSeeds: Array<{ email?: string; password?: string; role: string; name: string; vendorId?: string | null }> = [
    { email: env.DELIVERY_EMAIL, password: env.DELIVERY_PASSWORD, role: "delivery_agent", name: "Delivery Agent" },
    { email: env.WAREHOUSE_EMAIL, password: env.WAREHOUSE_PASSWORD, role: "warehouse", name: "Warehouse Staff" },
    { email: env.QC_EMAIL, password: env.QC_PASSWORD, role: "qc", name: "QC Specialist" },
    { email: env.ACCOUNTANT_EMAIL, password: env.ACCOUNTANT_PASSWORD, role: "accountant", name: "Accountant" },
    {
      email: env.SELLER_EMAIL || "seller@retail.local",
      password: env.SELLER_PASSWORD || env.DELIVERY_PASSWORD,
      role: "seller",
      name: "Seller Partner",
      vendorId: env.SELLER_VENDOR_ID || null,
    },
  ];
  for (const seed of portalSeeds) {
    if (seed.email && seed.password) {
      await q(
        "insert into app_portal_users(email,name,role,password_hash,vendor_id) values($1,$2,$3,$4,$5) on conflict(email) do nothing",
        [seed.email.toLowerCase(), seed.name, seed.role, await bcrypt.hash(seed.password, 10), seed.vendorId ?? null]
      );
    }
  }

  if (Number((await one("select count(*)::int c from app_team_members")).c) === 0) {
    // Sync initial Delivery Operations members from existing delivery_agents table when available
    const existingAgents = await q<{
      delivery_agent_id: string;
      employee_code: string;
      name: string;
      phone: string;
      city: string | null;
    }>(
      `select delivery_agent_id, employee_code, name, phone, service_area->>'city' as city
         from delivery_agents where active = true order by delivery_agent_id`
    ).catch(() => []);

    const teamEmails = [
      "kaviyaak1520@gmail.com",
      "kaviyaa1504@gmail.com",
      "hariharans2314@gmail.com",
      "kaviya.cn.ihub@snsgroups.com",
    ];
    for (let i = 0; i < existingAgents.length; i++) {
      const a = existingAgents[i];
      await q(
        `insert into app_team_members(id,assignment_group,employee_code,name,email,phone,city)
         values($1,'Delivery Operations',$2,$3,$4,$5,$6) on conflict do nothing`,
        [a.delivery_agent_id, a.employee_code, a.name, teamEmails[i % teamEmails.length], a.phone, a.city]
      );
    }

    await q(
      `insert into app_team_members(id,assignment_group,employee_code,name,email,phone,city) values
       ('WH-MEM-001','Warehouse Operations','EMP-WH-101','Tyler Brooks','kaviyaak1520@gmail.com','+15125550101','Austin'),
       ('WH-MEM-002','Warehouse Operations','EMP-WH-102','Hannah Reed','kaviyaa1504@gmail.com','+12065550102','Seattle'),
       ('WH-MEM-003','Warehouse Operations','EMP-WH-103','Caleb Foster','hariharans2314@gmail.com','+13125550103','Chicago'),
       ('WH-MEM-004','Warehouse Operations','EMP-WH-104','Chloe Bennett','kaviya.cn.ihub@snsgroups.com','+12125550104','New York'),
       ('QC-MEM-001','Quality Control Team','EMP-QC-201','Ryan Murphy','kaviyaak1520@gmail.com','+15125550201','Austin'),
       ('QC-MEM-002','Quality Control Team','EMP-QC-202','Grace Cooper','kaviyaa1504@gmail.com','+12065550202','Seattle'),
       ('QC-MEM-003','Quality Control Team','EMP-QC-203','Nathan Price','hariharans2314@gmail.com','+13125550203','Chicago'),
       ('QC-MEM-004','Quality Control Team','EMP-QC-204','Zoe Sanders','kaviya.cn.ihub@snsgroups.com','+14085550204','San Jose'),
       ('REP-MEM-001','Replacement Operations','EMP-REP-301','Dylan Hughes','kaviyaak1520@gmail.com','+12065550301','Seattle'),
       ('REP-MEM-002','Replacement Operations','EMP-REP-302','Lily Ross','kaviyaa1504@gmail.com','+15125550302','Austin'),
       ('REP-MEM-003','Replacement Operations','EMP-REP-303','Connor Jenkins','hariharans2314@gmail.com','+13125550303','Chicago'),
       ('REP-MEM-004','Replacement Operations','EMP-REP-304','Natalie Perry','kaviya.cn.ihub@snsgroups.com','+13035550304','Denver')
       on conflict do nothing`
    );
  }

  await createCheckpointer().setup();
  const store = createStore();
  await store.setup();
  await store.stop();
}

/** Startup check: the database is reachable and has been set up. */
export async function checkDatabase() {
  const row = await one(
    `select ${[...APP_TABLES, "checkpoints", "store"].map((t, i) => `to_regclass('${t}') is not null t${i}`).join(", ")},
            to_regclass('app_case_seq') is not null seq,
            exists(select 1 from information_schema.columns where table_name='app_escalations' and column_name='notify_status') col`
  );
  if (Object.values(row).some((v) => !v)) throw new Error("Database is not set up (or is out of date). Run: npm run db:setup");
}
