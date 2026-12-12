import { env } from "./config";
import { one, q } from "./db";
import { redactPii } from "./pii";
import { executeWebhookWithRetry } from "./queue";

export type ServiceNowTeam =
  | "DELIVERY_OPERATIONS"
  | "WAREHOUSE_OPERATIONS"
  | "QUALITY_CONTROL_TEAM"
  | "REPLACEMENT_OPERATIONS";

type TeamMemberRow = {
  id: string;
  employee_code: string;
  name: string;
  email: string;
  phone: string;
  city: string | null;
  assignment_group: string;
};

const TEAM_TO_GROUP: Record<ServiceNowTeam, string> = {
  DELIVERY_OPERATIONS: "Delivery Operations",
  WAREHOUSE_OPERATIONS: "Warehouse Operations",
  QUALITY_CONTROL_TEAM: "Quality Control Team",
  REPLACEMENT_OPERATIONS: "Replacement Operations",
};

const FALLBACK_MEMBER: Record<ServiceNowTeam, TeamMemberRow> = {
  DELIVERY_OPERATIONS: {
    id: "DA000001",
    employee_code: "AGT-US-0001",
    name: "Tyler Brooks",
    email: "kaviyaak1520@gmail.com",
    phone: "+15125550001",
    city: "Austin",
    assignment_group: "Delivery Operations",
  },
  WAREHOUSE_OPERATIONS: {
    id: "WH-MEM-001",
    employee_code: "EMP-WH-101",
    name: "Tyler Brooks",
    email: "kaviyaak1520@gmail.com",
    phone: "+15125550101",
    city: "Austin",
    assignment_group: "Warehouse Operations",
  },
  QUALITY_CONTROL_TEAM: {
    id: "QC-MEM-001",
    employee_code: "EMP-QC-201",
    name: "Ryan Murphy",
    email: "kaviyaak1520@gmail.com",
    phone: "+15125550201",
    city: "Austin",
    assignment_group: "Quality Control Team",
  },
  REPLACEMENT_OPERATIONS: {
    id: "REP-MEM-001",
    employee_code: "EMP-REP-301",
    name: "Dylan Hughes",
    email: "kaviyaak1520@gmail.com",
    phone: "+12065550301",
    city: "Seattle",
    assignment_group: "Replacement Operations",
  },
};

export async function pickTeamMember(team: ServiceNowTeam): Promise<TeamMemberRow> {
  const group = TEAM_TO_GROUP[team];
  const row = await one<TeamMemberRow>(
    `select id, employee_code, name, email, phone, city, assignment_group
       from app_team_members
      where assignment_group = $1 and active = true
      order by id asc
      limit 1`,
    [group]
  ).catch(() => null);
  return row ?? FALLBACK_MEMBER[team];
}

type WebhookResponse = {
  ok: boolean;
  status?: number;
  error?: string;
  ticketNumber?: string;
  sysId?: string;
};

function extractTicketFields(body: any): { ticketNumber?: string; sysId?: string } {
  const root = Array.isArray(body) ? body[0] : body;
  if (!root || typeof root !== "object") return {};
  const candidates = [root, root.result, root.data, root.ticket, root.incident, root.body, root.output].filter(
    (v) => v && typeof v === "object"
  );
  let ticketNumber: string | undefined;
  let sysId: string | undefined;
  for (const obj of candidates) {
    if (!ticketNumber) {
      const n =
        obj.ticket_number ??
        obj.ticketNumber ??
        obj.number ??
        obj.incident_number ??
        obj.incidentNumber ??
        obj.ticket_id ??
        obj.ticketId;
      if (typeof n === "string" && n.trim()) ticketNumber = n.trim();
    }
    if (!sysId) {
      const s = obj.sys_id ?? obj.sysId ?? obj.id;
      if (typeof s === "string" && s.trim()) sysId = s.trim();
    }
  }
  return { ticketNumber, sysId };
}

async function postServiceNowWebhook(payload: unknown, idempotencyKey?: string): Promise<WebhookResponse> {
  const headers: Record<string, string> = {};
  if (env.SNS_WORKBENCH_API_KEY) {
    headers.Authorization = `Bearer ${env.SNS_WORKBENCH_API_KEY}`;
    headers["x-api-key"] = env.SNS_WORKBENCH_API_KEY;
  }
  const res = await executeWebhookWithRetry(
    {
      jobName: "servicenow_webhook",
      url: env.SERVICENOW_WEBHOOK_URL,
      payload,
      headers,
      idempotencyKey,
      timeoutMs: env.WORKBENCH_TIMEOUT_MS,
      maxAttempts: 4,
    },
    async (entry) => {
      await q(
        `insert into app_webhook_dlq(job_name, url, idempotency_key, payload, attempts, last_status, last_error)
         values($1, $2, $3, $4::jsonb, $5, $6, $7)`,
        [entry.jobName, entry.url, entry.idempotencyKey ?? null, JSON.stringify(entry.payload), entry.attempts, entry.lastStatus ?? null, entry.lastError ?? null]
      ).catch(() => {});
    }
  );
  if (!res.ok) {
    console.error(redactPii(`[servicenow] ${env.SERVICENOW_WEBHOOK_URL} failed after ${res.attempts} attempt(s): ${res.error || res.status}`));
    return { ok: false, status: res.status, error: res.error || `HTTP ${res.status}` };
  }
  const { ticketNumber, sysId } = extractTicketFields(res.data);
  return { ok: true, status: res.status, ticketNumber, sysId };
}

function buildNewTicketPayload(
  team: ServiceNowTeam,
  customerId: string,
  orderId: string,
  member: TeamMemberRow
): Record<string, unknown> {
  const base = {
    ticket_type: "NEW_TICKET",
    team,
    customer_id: customerId,
    order_id: orderId,
    priority: "2",
    status: "Open",
    requested_by: "Retail Chatbot",
  };

  switch (team) {
    case "DELIVERY_OPERATIONS":
      return {
        ...base,
        ticket_title: "Delivery Agent Assignment Required",
        short_description: "Customer return pickup requires delivery agent assignment.",
        description:
          "Assign a delivery agent to collect the returned product from the customer's address and coordinate reverse pickup.",
        delivery_agent: {
          agent_id: member.id,
          employee_code: member.employee_code,
          agent_name: member.name,
          email: member.email,
          contact_number: member.phone,
          city: member.city || "Austin",
          logistics_provider: "UPS",
          agent_type: "REVERSE_PICKUP",
        },
      };
    case "WAREHOUSE_OPERATIONS":
      return {
        ...base,
        ticket_title: "Returned Product Warehouse Receiving",
        short_description: "Returned product requires warehouse receiving and verification.",
        description:
          "Receive the returned product at the warehouse, verify the package condition, and update warehouse inventory records.",
        warehouse_member: {
          id: member.id,
          employee_code: member.employee_code,
          name: member.name,
          email: member.email,
          phone: member.phone,
          city: member.city || "Austin",
          assignment_group: "Warehouse Operations",
        },
      };
    case "QUALITY_CONTROL_TEAM":
      return {
        ...base,
        ticket_title: "Returned Product QC Inspection",
        short_description: "Returned product requires quality inspection.",
        description:
          "Perform a detailed quality inspection of the returned product, verify its physical condition, and determine the appropriate disposition.",
        qc_member: {
          id: member.id,
          employee_code: member.employee_code,
          name: member.name,
          email: member.email,
          phone: member.phone,
          city: member.city || "Austin",
          assignment_group: "Quality Control Team",
        },
      };
    case "REPLACEMENT_OPERATIONS":
      return {
        ...base,
        ticket_title: "Replacement Order Processing",
        short_description: "Replacement product requires processing and delivery.",
        description:
          "The customer's replacement request has been approved. Process the replacement order, allocate replacement inventory, assign delivery resources, and arrange delivery.",
        replacement_member: {
          id: member.id,
          employee_code: member.employee_code,
          name: member.name,
          email: member.email,
          phone: member.phone,
          city: member.city || "Coimbatore",
        },
      };
  }
}

function buildCloseNotes(team: ServiceNowTeam, actorName: string): { close_notes: string; work_notes: string } {
  switch (team) {
    case "DELIVERY_OPERATIONS":
      return {
        close_notes:
          "Reverse pickup completed successfully. The delivery agent collected the returned product from the customer.",
        work_notes: `Delivery agent ${actorName} confirmed successful product pickup. Delivery operation completed.`,
      };
    case "WAREHOUSE_OPERATIONS":
      return {
        close_notes: "Returned product successfully received and verified at the warehouse.",
        work_notes: `Warehouse member ${actorName} confirmed product receiving and inventory update. Warehouse operation completed.`,
      };
    case "QUALITY_CONTROL_TEAM":
      return {
        close_notes:
          "Quality inspection completed successfully. Product condition verified and disposition decision recorded.",
        work_notes: `QC member ${actorName} completed the product inspection and submitted the final QC result.`,
      };
    case "REPLACEMENT_OPERATIONS":
      return {
        close_notes:
          "Replacement operation completed successfully. The replacement product has been delivered to the customer.",
        work_notes: `Replacement member ${actorName} confirmed successful replacement processing and delivery completion.`,
      };
  }
}

/**
 * Triggers NEW_TICKET on the ServiceNow webhook for the given team and stores
 * the returned ticket_number & sys_id so the later completion step can close it.
 */
export async function createServiceNowTicket(params: {
  returnId: string;
  orderId: string;
  customerId: string;
  team: ServiceNowTeam;
}): Promise<WebhookResponse> {
  try {
    const member = await pickTeamMember(params.team);
    const payload = buildNewTicketPayload(params.team, params.customerId, params.orderId, member);
    const result = await postServiceNowWebhook(payload);

    await q(
      `insert into app_servicenow_tickets(return_id, order_id, team, ticket_number, sys_id, member_name, status)
       values($1, $2, $3, $4, $5, $6, $7)
       on conflict(return_id, team) do update
       set ticket_number = coalesce(excluded.ticket_number, app_servicenow_tickets.ticket_number),
           sys_id = coalesce(excluded.sys_id, app_servicenow_tickets.sys_id),
           member_name = excluded.member_name,
           updated_at = now()`,
      [
        params.returnId,
        params.orderId,
        params.team,
        result.ticketNumber ?? null,
        result.sysId ?? null,
        member.name,
        result.ok ? "Open" : "Failed",
      ]
    );

    if (params.team === "WAREHOUSE_OPERATIONS" && result.ticketNumber) {
      await q("update app_warehouse_returns set service_now_ticket_id = $1 where return_id = $2", [
        result.ticketNumber,
        params.returnId,
      ]);
    }

    return result;
  } catch (err: any) {
    console.error(`[servicenow] createServiceNowTicket(${params.team}, ${params.returnId}) error:`, err?.message || err);
    return { ok: false, error: err?.message || "unexpected error" };
  }
}

/**
 * Triggers EXISTING_TICKET (incident_state: "Closed") on the ServiceNow webhook
 * using the stored ticket_number (and sys_id if present) and order_id for (returnId, team).
 */
export async function closeServiceNowTicket(params: {
  returnId: string;
  team: ServiceNowTeam;
  orderId?: string;
  actorName?: string | null;
}): Promise<WebhookResponse> {
  try {
    const ticket = await one<{
      order_id: string | null;
      ticket_number: string | null;
      sys_id: string | null;
      member_name: string | null;
    }>("select order_id, ticket_number, sys_id, member_name from app_servicenow_tickets where return_id = $1 and team = $2", [
      params.returnId,
      params.team,
    ]);

    let orderId = params.orderId || ticket?.order_id || null;
    if (!orderId) {
      const ret = await one<{ order_id: string }>("select order_id from return_requests where case_id = $1 limit 1", [
        params.returnId,
      ]).catch(() => null);
      orderId = ret?.order_id ?? null;
    }

    if (!ticket?.ticket_number && !orderId) {
      console.warn(
        `[servicenow] skipping EXISTING_TICKET for (${params.returnId}, ${params.team}): missing both ticket_number and order_id`
      );
      return { ok: false, error: "missing ticket_number and order_id" };
    }

    const actor = params.actorName?.trim() || ticket?.member_name || FALLBACK_MEMBER[params.team].name;
    const notes = buildCloseNotes(params.team, actor);

    const payload: Record<string, unknown> = {
      ticket_type: "EXISTING_TICKET",
      team: params.team,
      return_id: params.returnId,
      ...(orderId ? { order_id: orderId } : {}),
      ...(ticket?.ticket_number ? { ticket_number: ticket.ticket_number } : {}),
      ...(ticket?.sys_id ? { sys_id: ticket.sys_id } : {}),
      incident_state: "Closed",
      close_notes: notes.close_notes,
      work_notes: notes.work_notes,
      updated_by: "Retail Chatbot",
    };

    const result = await postServiceNowWebhook(payload);
    if (result.ok) {
      await q(
        "update app_servicenow_tickets set status = 'Closed', updated_at = now() where return_id = $1 and team = $2",
        [params.returnId, params.team]
      );
    }
    return result;
  } catch (err: any) {
    console.error(`[servicenow] closeServiceNowTicket(${params.team}, ${params.returnId}) error:`, err?.message || err);
    return { ok: false, error: err?.message || "unexpected error" };
  }
}
