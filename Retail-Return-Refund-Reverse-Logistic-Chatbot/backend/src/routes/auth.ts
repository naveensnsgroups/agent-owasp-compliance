import { Router } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { env } from "../config";
import { ensureSellerSchema, one } from "../db";
import { SESSION_COOKIE, SESSION_COOKIES, clearRateLimit, rateLimited, readSession, signSession, type PortalRole, type User } from "../http";

const PORTAL_ROLES: PortalRole[] = ["delivery_agent", "warehouse", "qc", "accountant", "seller"];

const loginBody = z.object({
  role: z.enum(["customer", "admin", "delivery_agent", "warehouse", "qc", "accountant", "seller"]).optional(),
  email: z.string().email(),
  password: z.string().min(1),
  rememberMe: z.boolean().optional(),
});

const accountantLoginBody = z.object({
  email: z.string().email(),
  password: z.string().min(1),
  rememberMe: z.boolean().optional(),
});

async function authenticatePortalUser(email: string, password: string, expectedRole?: PortalRole) {
  await ensureSellerSchema();
  const row = await one<{
    id: number;
    email: string;
    name: string;
    role: string;
    password_hash: string;
    vendor_id: string | null;
  }>(
    "select id,email,name,role,password_hash,vendor_id from app_portal_users where lower(email)=lower($1) and active=true",
    [email]
  );
  if (!row || !PORTAL_ROLES.includes(row.role as PortalRole)) return null;
  if (expectedRole && row.role !== expectedRole) return null;
  if (!(await bcrypt.compare(password, row.password_hash))) return null;
  const portalRole = row.role as PortalRole;
  return {
    user: {
      id: `${portalRole}:${row.id}`,
      role: portalRole,
      name: row.name || portalRole,
      vendorId: row.vendor_id ?? null,
    },
    email: row.email,
  };
}

export function authRouter() {
  const router = Router();

  router.post("/accountants/login", async (req, res) => {
    const parsed = accountantLoginBody.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Valid email and password are required." });
    const { email, password, rememberMe } = parsed.data;
    if (rateLimited("login:" + email.toLowerCase(), env.LOGIN_MAX_ATTEMPTS, env.LOGIN_WINDOW_MINUTES * 60_000))
      return res.status(429).json({ error: "Too many attempts. Try again in a few minutes." });

    const auth = await authenticatePortalUser(email, password, "accountant");
    if (!auth) return res.status(401).json({ error: "Invalid credentials." });
    clearRateLimit("login:" + email.toLowerCase());

    const ttlHours = rememberMe ? Math.max(env.SESSION_TTL_HOURS, 24 * 7) : env.SESSION_TTL_HOURS;
    const token = await signSession(auth.user, ttlHours);
    res.cookie(SESSION_COOKIES.accountant, token, {
      httpOnly: true,
      sameSite: "lax",
      secure: env.NODE_ENV === "production",
      path: "/",
      maxAge: ttlHours * 3600 * 1000,
    });
    res.json({ token, user: { ...auth.user, email: auth.email } });
  });

  router.post("/login", async (req, res) => {
    const parsed = loginBody.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "Email and password are required." });
    const { role, email, password, rememberMe } = parsed.data;
    if (rateLimited("login:" + email.toLowerCase(), env.LOGIN_MAX_ATTEMPTS, env.LOGIN_WINDOW_MINUTES * 60_000))
      return res.status(429).json({ error: "Too many attempts. Try again in a few minutes." });

    let user: User | null = null;
    let resolvedEmail = email.trim().toLowerCase();
    if (role === "customer") {
      const c = await one("select customer_id,full_name,email,password,account_status from customers where lower(email)=lower($1)", [email]);
      if (c?.password && String(c.account_status).toUpperCase() === "ACTIVE" && (await bcrypt.compare(password, c.password))) {
        user = { id: c.customer_id, role, name: c.full_name };
        resolvedEmail = c.email ?? resolvedEmail;
      }
    } else if (role === "admin") {
      const a = await one("select id,name,email,password_hash from app_admins where lower(email)=lower($1)", [email]);
      if (a && (await bcrypt.compare(password, a.password_hash))) {
        user = { id: `admin:${a.id}`, role, name: a.name || "Admin" };
        resolvedEmail = a.email ?? resolvedEmail;
      }
    } else {
      const auth = await authenticatePortalUser(email, password, role);
      if (auth) {
        user = auth.user;
        resolvedEmail = auth.email;
      }
    }
    if (!user) return res.status(401).json({ error: "Invalid credentials." });
    clearRateLimit("login:" + email.toLowerCase());

    const ttlHours = rememberMe ? Math.max(env.SESSION_TTL_HOURS, 24 * 7) : env.SESSION_TTL_HOURS;
    const token = await signSession(user, ttlHours);
    res.cookie(SESSION_COOKIES[user.role], token, {
      httpOnly: true,
      sameSite: "lax",
      secure: env.NODE_ENV === "production",
      path: "/",
      maxAge: ttlHours * 3600 * 1000,
    });
    res.json({ token, user: { ...user, email: resolvedEmail } });
  });

  router.post("/logout", (req, res) => {
    const role: unknown = req.body?.role;
    if (typeof role === "string" && role in SESSION_COOKIES) {
      res.clearCookie(SESSION_COOKIES[role as User["role"]], { path: "/" });
    } else {
      for (const cookieName of Object.values(SESSION_COOKIES)) {
        res.clearCookie(cookieName, { path: "/" });
      }
    }
    res.clearCookie(SESSION_COOKIE, { path: "/" });
    res.json({ ok: true });
  });

  router.get("/me", async (req, res) => {
    const [customer, admin, accountant] = await Promise.all([
      readSession(req, "customer"),
      readSession(req, "admin"),
      readSession(req, "accountant"),
    ]);
    const c = customer?.role === "customer" ? customer : null;
    const a = admin?.role === "admin" ? admin : null;
    const acc = accountant?.role === "accountant" ? accountant : null;
    res.json({ user: c ?? a ?? acc, customer: c, admin: a, accountant: acc });
  });

  return router;
}
