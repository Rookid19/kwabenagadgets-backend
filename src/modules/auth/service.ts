import { accessByRole } from "../../access.js";
import { config } from "../../config.js";
import { pool, queryOne, run, withTransaction } from "../../db/pool.js";
import { badRequest, tooManyAttempts, unauthorized } from "../../lib/errors.js";
import { decoyHash, hashSecret, newToken, verifySecret } from "../../lib/passwords.js";
import type { AuthedStaff } from "../../middleware/auth.js";
import { logAudit } from "../audit/service.js";
import { staffView, validateNewPassword, type StaffRow } from "../staff/service.js";

const genericFailure = "That username and PIN or password do not match.";

type SignInRow = StaffRow & { minutes_locked: number | null };

export async function signIn(input: { username: string; method: "pin" | "password"; secret: string }) {
  const row = await queryOne<SignInRow>(
    pool,
    `SELECT *, CASE WHEN locked_until IS NOT NULL AND locked_until > UTC_TIMESTAMP(3)
                    THEN CEIL(TIMESTAMPDIFF(SECOND, UTC_TIMESTAMP(3), locked_until) / 60) END AS minutes_locked
       FROM staff WHERE username = ?`,
    [input.username.trim().toLowerCase()],
  );

  if (row?.minutes_locked)
    throw tooManyAttempts(
      `Too many wrong attempts. Try again in ${row.minutes_locked} minute${row.minutes_locked === 1 ? "" : "s"}, or ask the owner to reset it.`,
    );

  const stored = row ? (input.method === "pin" ? row.pin_hash : row.password_hash) : null;
  const shapeOk = input.method === "pin" ? /^\d{4}$/.test(input.secret) : input.secret.length > 0;
  // Always do one hash check, so an unknown username takes as long as a wrong password.
  const canCheck = Boolean(row && row.active && shapeOk && stored);
  const matches = await verifySecret(input.secret, canCheck ? stored : await decoyHash).then(
    (ok) => canCheck && ok,
  );

  if (!row || !row.active || !matches) {
    if (row && row.active) await recordFailure(row);
    throw unauthorized(genericFailure);
  }

  const { token, hash } = newToken();
  await withTransaction(async (conn) => {
    await run(conn, "UPDATE staff SET failed_attempts = 0, locked_until = NULL WHERE id = ?", [row.id]);
    await run(
      conn,
      "INSERT INTO sessions (staff_id, token_hash, expires_at) VALUES (?, ?, DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? HOUR))",
      [row.id, hash, config.session.ttlHours],
    );
    // Housekeeping: sessions that ended more than a week ago are of no use to anyone.
    await run(conn, "DELETE FROM sessions WHERE expires_at < DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 7 DAY)");
  });
  const session = await queryOne<{ expires_at: Date }>(pool, "SELECT expires_at FROM sessions WHERE token_hash = ?", [hash]);
  return {
    token,
    expiresAt: session!.expires_at.toISOString(),
    staff: staffView(row),
    access: accessByRole[row.role],
  };
}

async function recordFailure(row: StaffRow) {
  await withTransaction(async (conn) => {
    await run(conn, "UPDATE staff SET failed_attempts = failed_attempts + 1 WHERE id = ?", [row.id]);
    const now = await queryOne<{ failed_attempts: number }>(conn, "SELECT failed_attempts FROM staff WHERE id = ?", [row.id]);
    if (Number(now?.failed_attempts ?? 0) >= config.signIn.maxFailures) {
      await run(
        conn,
        "UPDATE staff SET failed_attempts = 0, locked_until = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL ? MINUTE) WHERE id = ?",
        [config.signIn.lockMinutes, row.id],
      );
      await logAudit(conn, { id: null, name: "System" }, {
        area: "Team",
        action: "Sign-in locked",
        detail: `${row.name} (${row.username}) was locked for ${config.signIn.lockMinutes} minutes after ${config.signIn.maxFailures} wrong attempts`,
        level: "Sensitive",
      });
    }
  });
}

export async function signOut(staff: AuthedStaff) {
  await run(pool, "UPDATE sessions SET revoked_at = UTC_TIMESTAMP(3) WHERE id = ?", [staff.sessionId]);
}

export function currentStaff(staff: AuthedStaff) {
  return {
    staff: {
      id: staff.id,
      code: staff.code,
      name: staff.name,
      initials: staff.initials,
      username: staff.username,
      role: staff.role,
    },
    access: accessByRole[staff.role],
  };
}

async function requireOwnPassword(staff: AuthedStaff, password: string) {
  const row = await queryOne<StaffRow>(pool, "SELECT * FROM staff WHERE id = ?", [staff.id]);
  if (!row || !(await verifySecret(password, row.password_hash)))
    throw badRequest("Your current password is not right.");
}

/** Changing the password signs out every other device. */
export async function changePassword(staff: AuthedStaff, current: string, next: string) {
  await requireOwnPassword(staff, current);
  const problem = validateNewPassword(next);
  if (problem) throw badRequest(problem);
  if (next === current) throw badRequest("Choose a password you have not been using.");
  const hash = await hashSecret(next);
  await withTransaction(async (conn) => {
    await run(conn, "UPDATE staff SET password_hash = ? WHERE id = ?", [hash, staff.id]);
    await run(
      conn,
      "UPDATE sessions SET revoked_at = UTC_TIMESTAMP(3) WHERE staff_id = ? AND id <> ? AND revoked_at IS NULL",
      [staff.id, staff.sessionId],
    );
    await logAudit(conn, { id: staff.id, name: staff.name }, {
      area: "Team",
      action: "Password changed",
      detail: `${staff.name} changed their own password`,
      level: "Sensitive",
    });
  });
}

export async function changePin(staff: AuthedStaff, password: string, pin: string) {
  await requireOwnPassword(staff, password);
  const hash = await hashSecret(pin);
  await withTransaction(async (conn) => {
    await run(conn, "UPDATE staff SET pin_hash = ? WHERE id = ?", [hash, staff.id]);
    await logAudit(conn, { id: staff.id, name: staff.name }, {
      area: "Team",
      action: "PIN changed",
      detail: `${staff.name} changed their own PIN`,
      level: "Sensitive",
    });
  });
}
