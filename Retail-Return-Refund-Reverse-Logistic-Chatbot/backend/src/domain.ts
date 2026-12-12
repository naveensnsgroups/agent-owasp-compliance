/** Business rules of the returns domain, in one place. These are product decisions, not deployment settings. */

export const RESOLUTIONS = ["REFUND", "REPLACEMENT", "EXCHANGE", "INSTANT_STORE_CREDIT", "PARTIAL_REFUND"] as const;
export type Resolution = (typeof RESOLUTIONS)[number];

export const RULE_TYPES = ["COMMON", "VENDOR"] as const;
export type RuleType = (typeof RULE_TYPES)[number];

/** Logical allowed return conditions per product category. */
export const CATEGORY_ALLOWED_CONDITIONS: Record<string, readonly string[]> = {
  Fashion: ["DAMAGED", "DEFECTIVE", "WRONG_ITEM", "SIZE_ISSUE", "NOT_AS_EXPECTED"],
  Footwear: ["DAMAGED", "DEFECTIVE", "WRONG_ITEM", "SIZE_ISSUE", "NOT_AS_EXPECTED"],
  Electronics: ["DAMAGED", "DEFECTIVE", "WRONG_ITEM", "NOT_AS_EXPECTED", "SCRATCH_ITEM", "MISSING_PARTS"],
  "Home Appliances": ["DAMAGED", "DEFECTIVE", "WRONG_ITEM", "NOT_AS_EXPECTED", "SCRATCH_ITEM", "MISSING_PARTS"],
  Beauty: ["DAMAGED", "DEFECTIVE", "WRONG_ITEM", "NOT_AS_EXPECTED", "EXPIRED"],
  Grocery: ["DAMAGED", "WRONG_ITEM", "NOT_AS_EXPECTED", "EXPIRED"],
};

export function invalidConditionsForCategory(category: string, conditions: string[]): string[] {
  const key = Object.keys(CATEGORY_ALLOWED_CONDITIONS).find((k) => k.toLowerCase() === category.trim().toLowerCase());
  if (!key) return [];
  const allowed = new Set(CATEGORY_ALLOWED_CONDITIONS[key]);
  return conditions.filter((c) => !allowed.has(c.toUpperCase()));
}

/** Case statuses that no longer block a new request for the same item. */
export const CLOSED_CASE_STATUSES = ["RESTOCKED", "REJECTED", "CLOSED", "COMPLETED", "CANCELLED", "REFUNDED"];

/** A customer at or above this risk score (or with risk_level HIGH) needs manual review when the policy says so. */
export const MANUAL_REVIEW_RISK_SCORE = 70;
export const LOW_RISK_MAX_SCORE = 40;
export const AUTO_APPROVE_MAX_ORDER_VALUE = 1500;
export const INSTANT_RESOLUTION_MAX_ORDER_VALUE = 2500;
export const HIGH_VALUE_MANUAL_REVIEW_AMOUNT = 10000;
export const PARTIAL_REFUND_RATIO = 0.5;

export const CASE_STATUS = {
  manualReview: "PENDING_MANUAL_REVIEW",
  requested: "RETURN_REQUESTED",
  autoApproved: "AUTO_APPROVED",
  instantResolved: "COMPLETED",
} as const;
export const ESCALATION_STATUSES = ["OPEN", "IN_PROGRESS", "RESOLVED"] as const;

/** Ids: CASE000123 (from a DB sequence) and ESC + 10 hex characters. */
export const CASE_ID_SQL = "select 'CASE' || lpad(nextval('app_case_seq')::text, 6, '0') id";
export const CASE_ID_PATTERN = "^CASE[0-9]+$";

/** Long-term memory (LangGraph Store): one namespace per customer, at most MEMORY_LIMIT short facts. */
export const memoryNamespace = (customerId: string) => ["customers", customerId, "memories"];
export const MEMORY_LIMIT = 20;

/** Result sizes the agent sees. */
export const LIST_LIMITS = { orders: { default: 8, max: 20 }, cases: 10, adminRows: 100, sessions: 50 } as const;
