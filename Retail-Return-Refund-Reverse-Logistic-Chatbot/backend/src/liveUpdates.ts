import { EventEmitter } from "node:events";
import { one, q } from "./db";

export type LiveUpdateEvent = {
  id: number;
  customer_id: string;
  session_id: string | null;
  case_id: string;
  event_type: string;
  title: string;
  message: string;
  stage: string;
  created_at: string;
};

const emitter = new EventEmitter();
emitter.setMaxListeners(200);

export function subscribeCustomerUpdates(customerId: string, listener: (evt: LiveUpdateEvent) => void): () => void {
  const channel = `customer:${customerId}`;
  emitter.on(channel, listener);
  return () => emitter.off(channel, listener);
}

/**
 * Finds the customer's customer_id from return_requests / refund_requests / replacement_requests by case_id,
 * persists a live status update linked to their latest chat session, and broadcasts it over SSE.
 */
export async function publishCustomerLiveUpdateByCase(params: {
  caseId: string;
  eventType: string;
  title: string;
  message: string;
  stage: string;
}): Promise<void> {
  try {
    const row =
      (await one<{ customer_id: string }>("select customer_id from return_requests where case_id=$1 limit 1", [params.caseId])) ??
      (await one<{ customer_id: string }>("select customer_id from refund_requests where case_id=$1 limit 1", [params.caseId])) ??
      (await one<{ customer_id: string }>("select customer_id from replacement_requests where case_id=$1 limit 1", [params.caseId]));

    if (!row?.customer_id) return;

    const latestSession = await one<{ session_id: string }>(
      "select session_id from app_chat_sessions where customer_id=$1 order by updated_at desc limit 1",
      [row.customer_id]
    ).catch(() => null);

    const inserted = await one<LiveUpdateEvent>(
      `insert into app_chat_live_updates(customer_id, session_id, case_id, event_type, title, message, stage)
       values($1, $2, $3, $4, $5, $6, $7)
       returning id, customer_id, session_id, case_id, event_type, title, message, stage, created_at`,
      [row.customer_id, latestSession?.session_id ?? null, params.caseId, params.eventType, params.title, params.message, params.stage]
    ).catch(() => null);

    const payload: LiveUpdateEvent = inserted ?? {
      id: Date.now(),
      customer_id: row.customer_id,
      session_id: latestSession?.session_id ?? null,
      case_id: params.caseId,
      event_type: params.eventType,
      title: params.title,
      message: params.message,
      stage: params.stage,
      created_at: new Date().toISOString(),
    };

    emitter.emit(`customer:${row.customer_id}`, payload);
  } catch (err) {
    console.warn("[liveUpdates] failed to publish update:", err);
  }
}
