import type { NextFunction, Request, Response } from "express";
import { SignJWT, jwtVerify } from "jose";
import { env } from "./config";

export type PortalRole = "delivery_agent" | "warehouse" | "qc" | "accountant" | "seller";
export type User = { id: string; role: "customer" | "admin" | PortalRole; name: string; vendorId?: string | null };

export const SESSION_COOKIE = "rl_session";
export const SESSION_COOKIES: Record<User["role"], string> = {
  customer: "rl_customer_session",
  admin: "rl_admin_session",
  delivery_agent: "rl_delivery_session",
  warehouse: "rl_warehouse_session",
  qc: "rl_qc_session",
  accountant: "rl_accountant_session",
  seller: "rl_seller_session",
};
const key = new TextEncoder().encode(env.JWT_SECRET);

export const signSession = (u: User, ttlHours = env.SESSION_TTL_HOURS) =>
  new SignJWT({ role: u.role, name: u.name, vendorId: u.vendorId ?? null })
    .setSubject(u.id)
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime(`${ttlHours}h`)
    .sign(key);

async function verifyToken(token: string | undefined): Promise<User | null> {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, key, { algorithms: ["HS256"] });
    return {
      id: String(payload.sub),
      role: payload.role as User["role"],
      name: String(payload.name ?? ""),
      vendorId: typeof payload.vendorId === "string" && payload.vendorId ? payload.vendorId : null,
    };
  } catch {
    return null;
  }
}

function bearerToken(req: Request): string | undefined {
  const auth = req.headers.authorization;
  if (typeof auth === "string" && auth.startsWith("Bearer ")) return auth.slice(7).trim();
  return undefined;
}

export async function readSession(req: Request, role?: User["role"]): Promise<User | null> {
  const bearer = await verifyToken(bearerToken(req));
  if (role) {
    if (bearer && bearer.role === role) return bearer;
    const scoped = await verifyToken(req.cookies?.[SESSION_COOKIES[role]]);
    if (scoped && scoped.role === role) return scoped;
    const legacy = await verifyToken(req.cookies?.[SESSION_COOKIE]);
    return legacy?.role === role ? legacy : null;
  }
  return (
    bearer ??
    (await verifyToken(req.cookies?.[SESSION_COOKIES.customer])) ??
    (await verifyToken(req.cookies?.[SESSION_COOKIES.admin])) ??
    (await verifyToken(req.cookies?.[SESSION_COOKIES.delivery_agent])) ??
    (await verifyToken(req.cookies?.[SESSION_COOKIES.warehouse])) ??
    (await verifyToken(req.cookies?.[SESSION_COOKIES.qc])) ??
    (await verifyToken(req.cookies?.[SESSION_COOKIES.accountant])) ??
    (await verifyToken(req.cookies?.[SESSION_COOKIES.seller])) ??
    (await verifyToken(req.cookies?.[SESSION_COOKIE]))
  );
}

/** Route guard: 401 without a session, 403 for the wrong role. Sets res.locals.user. */
export const requireRole = (role: User["role"]) => async (req: Request, res: Response, next: NextFunction) => {
  const user = await readSession(req, role);
  if (!user) {
    const other = await readSession(req);
    return res.status(other ? 403 : 401).json({ error: other ? "Forbidden" : "Not authenticated" });
  }
  if (user.role !== role) return res.status(403).json({ error: "Forbidden" });
  res.locals.user = user;
  next();
};

const hits = new Map<string, number[]>();
/** Sliding-window limiter. shortcut: in-memory, so per process; move to Redis/Postgres when running more than one instance. */
export function rateLimited(key: string, max: number, windowMs: number) {
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  recent.push(now);
  hits.set(key, recent);
  if (hits.size > 10_000) for (const [k, v] of hits) if (now - v[v.length - 1] > windowMs) hits.delete(k);
  return recent.length > max;
}

export function clearRateLimit(key: string) {
  hits.delete(key);
}
