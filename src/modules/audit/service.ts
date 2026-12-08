import { query, queryOne, run, type Db } from "../../db/pool.js";
import { formatCode } from "../../lib/codes.js";

export type AuditLevel = "Info" | "Sensitive";
/** Who did something. Null id for system events such as an automatic lockout. */
export type Actor = { id: number | null; name: string };

export type AuditRow = {
  id: number;
  occurred_at: Date;
  staff_id: number | null;
  staff_name: string;
  area: string;
  action: string;
  detail: string;
  level: AuditLevel;
};

export const auditCode = (id: number) => formatCode("AUD-", id, 4);

/** Adds one line to the audit log. Pass the transaction connection so it commits with the change it records. */
export async function logAudit(
  db: Db,
  actor: Actor,
  entry: { area: string; action: string; detail: string; level?: AuditLevel },
) {
  await run(
    db,
    "INSERT INTO audit_log (staff_id, staff_name, area, action, detail, level) VALUES (?, ?, ?, ?, ?, ?)",
    [
      actor.id,
      actor.name.slice(0, 120),
      entry.area.slice(0, 30),
      entry.action.slice(0, 80),
      entry.detail.slice(0, 500),
      entry.level ?? "Info",
    ],
  );
}

export const auditView = (row: AuditRow) => ({
  id: auditCode(row.id),
  at: row.occurred_at.toISOString(),
  staffId: row.staff_id,
  by: row.staff_name,
  area: row.area,
  action: row.action,
  detail: row.detail,
  level: row.level,
});

export type AuditFilter = {
  area?: string | undefined;
  level?: AuditLevel | undefined;
  q?: string | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  limit: number;
  offset: number;
};

/** Newest first. */
export async function listAudit(db: Db, filter: AuditFilter) {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.area) {
    where.push("area = ?");
    params.push(filter.area);
  }
  if (filter.level) {
    where.push("level = ?");
    params.push(filter.level);
  }
  if (filter.q) {
    where.push("(action LIKE ? OR detail LIKE ? OR staff_name LIKE ?)");
    const like = `%${filter.q.replace(/[%_\\]/g, "\\$&")}%`;
    params.push(like, like, like);
  }
  if (filter.from) {
    where.push("occurred_at >= ?");
    params.push(filter.from);
  }
  if (filter.to) {
    where.push("occurred_at < ?");
    params.push(filter.to);
  }
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const rows = await query<AuditRow>(
    db,
    `SELECT * FROM audit_log ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, filter.limit, filter.offset],
  );
  const total = await queryOne<{ n: number }>(db, `SELECT COUNT(*) AS n FROM audit_log ${clause}`, params);
  return { total: Number(total?.n ?? 0), items: rows.map(auditView) };
}
