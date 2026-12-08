import { z } from "zod";
import { isRole, roleLabels, roles, type Role } from "../../access.js";
import { pool, query, queryOne, run, withTransaction } from "../../db/pool.js";
import { nextCode } from "../../lib/codes.js";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors.js";
import { hashSecret } from "../../lib/passwords.js";
import { text } from "../../lib/validate.js";
import { logAudit, type Actor } from "../audit/service.js";

export type StaffRow = {
  id: number;
  code: string;
  name: string;
  initials: string;
  username: string;
  role: Role;
  pin_hash: string | null;
  password_hash: string;
  active: number;
  failed_attempts: number;
  locked_until: Date | null;
  created_at: Date;
};

export const staffView = (row: StaffRow) => ({
  id: row.id,
  code: row.code,
  name: row.name,
  initials: row.initials,
  username: row.username,
  role: row.role,
  roleLabel: roleLabels[row.role],
  active: Boolean(row.active),
  hasPin: Boolean(row.pin_hash),
  createdAt: row.created_at.toISOString(),
});

export const initialsOf = (name: string) =>
  name
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word[0]!.toUpperCase())
    .join("");

/** Same rules as the admin sign-in screen. */
export function validateNewPassword(password: string) {
  if (password.length < 8) return "Use at least 8 characters.";
  if (password.length > 200) return "That password is too long.";
  return null;
}

export const passwordField = z
  .string({ error: "Enter a password." })
  .superRefine((value, ctx) => {
    const problem = validateNewPassword(value);
    if (problem) ctx.addIssue({ code: "custom", message: problem });
  });

export const pinField = z
  .string({ error: "Enter a 4-digit PIN." })
  .regex(/^\d{4}$/, "The PIN must be 4 digits.");

export const usernameField = z
  .string({ error: "Enter a username." })
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9._-]{3,30}$/, "Use 3 to 30 letters, numbers, dots, dashes or underscores.");

export const roleField = z.string({ error: "Choose a role." }).refine(isRole, "Choose a valid role.");

export const createStaffInput = z.object({
  name: text("Name", 120),
  username: usernameField,
  role: roleField,
  password: passwordField,
  pin: pinField.optional(),
});

export const updateStaffInput = z.object({
  name: text("Name", 120).optional(),
  role: roleField.optional(),
  active: z.boolean().optional(),
});

/** Super admins and owners are the top two roles. Only a super admin may touch a super admin. */
function assertMayManage(actor: { id: number; role: Role }, target: Role) {
  if (target === "super_admin" && actor.role !== "super_admin")
    throw forbidden("Only a super admin can manage a super admin account.");
}

export async function listStaff() {
  const rows = await query<StaffRow>(pool, "SELECT * FROM staff ORDER BY id");
  return rows.map(staffView);
}

export async function getStaff(id: number) {
  const row = await queryOne<StaffRow>(pool, "SELECT * FROM staff WHERE id = ?", [id]);
  if (!row) throw notFound("No staff member with that id.");
  return row;
}

export async function createStaff(actor: { id: number; name: string; role: Role }, input: z.output<typeof createStaffInput>) {
  assertMayManage(actor, input.role as Role);
  const passwordHash = await hashSecret(input.password);
  const pinHash = input.pin ? await hashSecret(input.pin) : null;
  return withTransaction(async (conn) => {
    const taken = await queryOne(conn, "SELECT id FROM staff WHERE username = ?", [input.username]);
    if (taken) throw conflict("That username is already used by another staff member.");
    const code = await nextCode(conn, "STF-", 3);
    const result = await run(
      conn,
      "INSERT INTO staff (code, name, initials, username, role, pin_hash, password_hash) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [code, input.name, initialsOf(input.name), input.username, input.role, pinHash, passwordHash],
    );
    await logAudit(conn, actor, {
      area: "Team",
      action: "Staff account created",
      detail: `${input.name} (${input.username}) as ${roleLabels[input.role as Role]}`,
      level: "Sensitive",
    });
    const row = await queryOne<StaffRow>(conn, "SELECT * FROM staff WHERE id = ?", [result.insertId]);
    return staffView(row!);
  });
}

export async function updateStaff(
  actor: { id: number; name: string; role: Role },
  id: number,
  input: z.output<typeof updateStaffInput>,
) {
  return withTransaction(async (conn) => {
    const target = await queryOne<StaffRow>(conn, "SELECT * FROM staff WHERE id = ? FOR UPDATE", [id]);
    if (!target) throw notFound("No staff member with that id.");
    assertMayManage(actor, target.role);
    const nextRole = (input.role as Role | undefined) ?? target.role;
    const nextActive = input.active ?? Boolean(target.active);
    assertMayManage(actor, nextRole);
    if (target.id === actor.id && (nextRole !== target.role || !nextActive))
      throw badRequest("You cannot change your own role or turn off your own account.");
    // The shop can never be left without a super admin: only a super admin may change one,
    // and nobody may change their own role or turn off their own account.
    const name = input.name ?? target.name;
    await run(conn, "UPDATE staff SET name = ?, initials = ?, role = ?, active = ? WHERE id = ?", [
      name,
      initialsOf(name),
      nextRole,
      nextActive ? 1 : 0,
      id,
    ]);
    if (!nextActive) await run(conn, "UPDATE sessions SET revoked_at = UTC_TIMESTAMP(3) WHERE staff_id = ? AND revoked_at IS NULL", [id]);
    // A role change takes effect on the very next request, but old tokens keep the account, so end them.
    if (nextRole !== target.role)
      await run(conn, "UPDATE sessions SET revoked_at = UTC_TIMESTAMP(3) WHERE staff_id = ? AND revoked_at IS NULL", [id]);
    const changes: string[] = [];
    if (name !== target.name) changes.push(`name ${target.name} → ${name}`);
    if (nextRole !== target.role) changes.push(`role ${roleLabels[target.role]} → ${roleLabels[nextRole]}`);
    if (nextActive !== Boolean(target.active)) changes.push(nextActive ? "turned on" : "turned off");
    if (changes.length)
      await logAudit(conn, actor, {
        area: "Team",
        action: "Staff account changed",
        detail: `${target.name}: ${changes.join(", ")}`,
        level: "Sensitive",
      });
    const row = await queryOne<StaffRow>(conn, "SELECT * FROM staff WHERE id = ?", [id]);
    return staffView(row!);
  });
}

/** A manager-level reset. Ends every session the person has, so the new secret is the only way in. */
export async function resetSecret(
  actor: { id: number; name: string; role: Role },
  id: number,
  change: { password?: string; pin?: string },
) {
  const target = await getStaff(id);
  assertMayManage(actor, target.role);
  const passwordHash = change.password ? await hashSecret(change.password) : null;
  const pinHash = change.pin ? await hashSecret(change.pin) : null;
  await withTransaction(async (conn) => {
    if (passwordHash) await run(conn, "UPDATE staff SET password_hash = ? WHERE id = ?", [passwordHash, id]);
    if (pinHash) await run(conn, "UPDATE staff SET pin_hash = ? WHERE id = ?", [pinHash, id]);
    await run(conn, "UPDATE staff SET failed_attempts = 0, locked_until = NULL WHERE id = ?", [id]);
    await run(conn, "UPDATE sessions SET revoked_at = UTC_TIMESTAMP(3) WHERE staff_id = ? AND revoked_at IS NULL", [id]);
    await logAudit(conn, actor, {
      area: "Team",
      action: change.password ? "Password reset" : "PIN reset",
      detail: `${target.name} (${target.username})`,
      level: "Sensitive",
    });
  });
}

export const roleList = roles;
export type { Actor };
