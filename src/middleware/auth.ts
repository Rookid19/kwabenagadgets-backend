import type { NextFunction, Request, Response } from "express";
import { canAccess, type ModuleSlug, type Role } from "../access.js";
import { pool, queryOne, run } from "../db/pool.js";
import { forbidden, unauthorized } from "../lib/errors.js";
import { hashToken } from "../lib/passwords.js";
import type { Actor } from "../modules/audit/service.js";

export type AuthedStaff = {
  id: number;
  code: string;
  name: string;
  initials: string;
  username: string;
  role: Role;
  sessionId: number;
};

declare module "express-serve-static-core" {
  interface Request {
    staff?: AuthedStaff;
  }
}

type SessionRow = {
  session_id: number;
  id: number;
  code: string;
  name: string;
  initials: string;
  username: string;
  role: Role;
  idle_seconds: number;
};

/** Reads the bearer token and loads the signed-in staff member, or answers 401. */
export async function requireAuth(req: Request, _res: Response, next: NextFunction) {
  const match = /^Bearer\s+(\S+)$/i.exec(req.header("authorization") ?? "");
  if (!match?.[1]) throw unauthorized();
  const row = await queryOne<SessionRow>(
    pool,
    `SELECT s.id AS session_id, st.id, st.code, st.name, st.initials, st.username, st.role,
            TIMESTAMPDIFF(SECOND, s.last_used_at, UTC_TIMESTAMP(3)) AS idle_seconds
       FROM sessions s
       JOIN staff st ON st.id = s.staff_id
      WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > UTC_TIMESTAMP(3) AND st.active = 1`,
    [hashToken(match[1])],
  );
  if (!row) throw unauthorized("Your session has ended. Sign in again.");
  req.staff = {
    id: row.id,
    code: row.code,
    name: row.name,
    initials: row.initials,
    username: row.username,
    role: row.role,
    sessionId: row.session_id,
  };
  // Touch the session at most once a minute.
  if (Number(row.idle_seconds) >= 60) {
    await run(pool, "UPDATE sessions SET last_used_at = UTC_TIMESTAMP(3) WHERE id = ?", [row.session_id]);
  }
  next();
}

/** The signed-in staff member. Only call after requireAuth. */
export function staffOf(req: Request): AuthedStaff {
  if (!req.staff) throw unauthorized();
  return req.staff;
}

export const actorOf = (req: Request): Actor => {
  const staff = staffOf(req);
  return { id: staff.id, name: staff.name };
};

/** Lets the request through only when the role can open at least one of these screens. */
export function requireAccess(...slugs: ModuleSlug[]) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const { role } = staffOf(req);
    if (!slugs.some((slug) => canAccess(role, slug)))
      throw forbidden("Your role cannot open this part of KwabenaGadgets.");
    next();
  };
}

/** Lets the request through only when the check passes for the signed-in role. */
export function requireCapability(check: (role: Role) => boolean, message = "Your role cannot do this.") {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!check(staffOf(req).role)) throw forbidden(message);
    next();
  };
}
