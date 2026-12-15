import { z } from "zod";
import { canApproveSpend, canCountTill, type Role } from "../../access.js";
import {
  pool,
  query,
  queryOne,
  run,
  withTransaction,
  type Db,
} from "../../db/pool.js";
import { nextCode } from "../../lib/codes.js";
import {
  badRequest,
  conflict,
  forbidden,
  needsApproval,
  notFound,
} from "../../lib/errors.js";
import { money, round2 } from "../../lib/money.js";
import { amount, optionalText, text } from "../../lib/validate.js";
import { logAudit, type Actor } from "../audit/service.js";
import { postWalletMovement } from "../accounts/service.js";

/** Pay-outs above this need a manager, the owner, or the super admin to approve them. */
export const payoutApprovalLimit = 500;

export type TillRow = {
  id: string;
  cashier: string;
  opening: number;
  counted: number | null;
  variance: number | null;
  float_left: number | null;
  opened_by: string;
  opened_at: Date;
  closed_by: string | null;
  closed_at: Date | null;
};

export type TillView = {
  id: string;
  cashier: string;
  openedBy: string;
  openedAt: string;
  closedBy: string | null;
  closedAt: string | null;
  status: "Open" | "Closed";
  opening: number;
  /** Net cash from counter sales, after cash refunds. */
  cashSales: number;
  /** Money taken out of the drawer as pay-outs. Always positive. */
  payouts: number;
  /** What the drawer should hold before the count was banked. */
  expected: number;
  counted: number | null;
  /** Counted minus expected. Negative is short, positive is over. */
  variance: number | null;
  /** What was left in the drawer at close. Null while the till is open. */
  floatLeft: number | null;
  /** Cash sent to the bank from this till. */
  banked: number;
  /** What is in the drawer right now. After a close this is the float left. */
  drawer: number;
};

export const openInput = z.object({
  cashier: text("Cashier", 120),
  opening: amount("Opening float"),
});

export const payoutInput = z.object({
  amount: amount("Pay-out").refine(
    (value) => value > 0,
    "Enter the amount paid out.",
  ),
  note: text("Note for the pay-out", 300),
  approved: z.boolean().optional(),
});

export const closeInput = z.object({
  counted: amount("Cash counted"),
  floatLeft: amount("Float left in the drawer"),
  /** Optional. When given, the next till opens with the float left. */
  nextCashier: optionalText(120).optional(),
});

const num = (value: unknown) => round2(Number(value ?? 0));

async function readTill(db: Db, id: string): Promise<TillView> {
  const row = await queryOne<TillRow>(db, "SELECT * FROM tills WHERE id = ?", [
    id,
  ]);
  if (!row) throw notFound("No till with that id.");
  return viewOf(db, row);
}

async function viewOf(db: Db, row: TillRow): Promise<TillView> {
  const totals = await queryOne<{
    cash: unknown;
    payouts: unknown;
    total_all: unknown;
  }>(
    db,
    `SELECT
       COALESCE(SUM(CASE WHEN kind IN ('Cash sale','Cash refund') THEN amount ELSE 0 END), 0) AS cash,
       COALESCE(SUM(CASE WHEN kind = 'Pay-out' THEN -amount ELSE 0 END), 0) AS payouts,
       COALESCE(SUM(amount), 0) AS total_all
     FROM till_movements WHERE till_id = ?`,
    [row.id],
  );
  const banked = await queryOne<{ total: unknown }>(
    db,
    "SELECT COALESCE(SUM(amount), 0) AS total FROM bank_deposits WHERE till_id = ?",
    [row.id],
  );
  const cashSales = num(totals?.cash);
  const payouts = num(totals?.payouts);
  const opening = num(row.opening);
  return {
    id: row.id,
    cashier: row.cashier,
    openedBy: row.opened_by,
    openedAt: new Date(row.opened_at).toISOString(),
    closedBy: row.closed_by,
    closedAt: row.closed_at ? new Date(row.closed_at).toISOString() : null,
    status: row.closed_at ? "Closed" : "Open",
    opening,
    cashSales,
    payouts,
    expected: round2(opening + cashSales - payouts),
    counted: row.counted === null ? null : num(row.counted),
    variance: row.variance === null ? null : num(row.variance),
    floatLeft: row.float_left === null ? null : num(row.float_left),
    banked: num(banked?.total),
    drawer: round2(opening + num(totals?.total_all)),
  };
}

/** The tills to show: the open one first, then the most recent closed ones. */
export async function listTills() {
  const rows = await query<TillRow>(
    pool,
    "SELECT * FROM tills ORDER BY closed_at IS NULL DESC, opened_at DESC LIMIT 60",
  );
  return { items: await Promise.all(rows.map((row) => viewOf(pool, row))) };
}

export async function getTill(id: string) {
  return readTill(pool, id);
}

export type DepositView = {
  id: string;
  tillId: string;
  amount: number;
  by: string;
  madeAt: string;
};

/** Cash sent from the tills to the bank, newest first. */
export async function listDeposits() {
  const rows = await query<{
    id: string;
    till_id: string;
    amount: unknown;
    by_name: string;
    made_at: Date;
  }>(
    pool,
    "SELECT id, till_id, amount, by_name, made_at FROM bank_deposits ORDER BY made_at DESC, id DESC LIMIT 100",
  );
  const items: DepositView[] = rows.map((row) => ({
    id: row.id,
    tillId: row.till_id,
    amount: num(row.amount),
    by: row.by_name,
    madeAt: new Date(row.made_at).toISOString(),
  }));
  return {
    items,
    total: round2(items.reduce((sum, item) => sum + item.amount, 0)),
  };
}

/** Locks the open till for the rest of a transaction. Returns null when no till is open. */
async function lockOpenTill(conn: Db): Promise<TillRow | null> {
  return queryOne<TillRow>(
    conn,
    "SELECT * FROM tills WHERE closed_at IS NULL FOR UPDATE",
  );
}

/** Open till if one exists; does not throw when the drawer is closed. */
export async function findOpenTill(conn: Db) {
  return lockOpenTill(conn);
}

/**
 * Called from a refund (or anywhere cash must hit the drawer). Refuses when no till is open.
 */
export async function requireOpenTill(conn: Db, message: string) {
  const till = await lockOpenTill(conn);
  if (!till) throw conflict(message);
  return till;
}

/** Records cash in or out of the open till. Positive amounts come into the drawer. */
export async function recordTillMovement(
  conn: Db,
  till: TillRow,
  input: {
    kind: "Cash sale" | "Cash refund";
    amount: number;
    reference: string;
    by: string;
  },
) {
  await run(
    conn,
    "INSERT INTO till_movements (till_id, kind, amount, reference, by_name) VALUES (?, ?, ?, ?, ?)",
    [till.id, input.kind, round2(input.amount), input.reference, input.by],
  );
}

async function insertTill(
  conn: Db,
  cashier: string,
  opening: number,
  by: string,
) {
  const id = await nextCode(conn, "TIL-", 4);
  try {
    await run(
      conn,
      "INSERT INTO tills (id, cashier, opening, opened_by) VALUES (?, ?, ?, ?)",
      [id, cashier, round2(opening), by],
    );
  } catch (error) {
    if ((error as { code?: string }).code === "ER_DUP_ENTRY")
      throw conflict("A till is already open.");
    throw error;
  }
  return id;
}

export async function openTill(
  actor: Actor & { role: Role },
  input: z.output<typeof openInput>,
) {
  if (!canCountTill(actor.role))
    throw forbidden("Your role cannot open a till.");
  return withTransaction(async (conn) => {
    const open = await lockOpenTill(conn);
    if (open)
      throw conflict(
        `${open.id} is still open. Count it before opening another till.`,
      );
    const id = await insertTill(conn, input.cashier, input.opening, actor.name);
    await logAudit(conn, actor, {
      area: "Finance",
      action: "Till opened",
      detail: `${id} · ${input.cashier} · float ${money(input.opening)}`,
    });
    return readTill(conn, id);
  });
}

export async function payOut(
  actor: Actor & { role: Role },
  id: string,
  input: z.output<typeof payoutInput>,
) {
  if (!canCountTill(actor.role))
    throw forbidden("Your role cannot pay money out of the till.");
  if (input.approved && !canApproveSpend(actor.role))
    throw forbidden(
      "Only a manager, the owner, or the super admin can approve a pay-out.",
    );
  return withTransaction(async (conn) => {
    const till = await lockOpenTill(conn);
    if (!till || till.id !== id) throw conflict("That till is not open.");
    if (input.amount > payoutApprovalLimit && !input.approved)
      throw needsApproval(
        `Pay-outs above ${money(payoutApprovalLimit)} need approval from a manager.`,
      );
    const view = await viewOf(conn, till);
    if (round2(input.amount) > view.drawer + 0.001)
      throw badRequest(`Only ${money(view.drawer)} is expected in the drawer.`);
    await run(
      conn,
      "INSERT INTO till_movements (till_id, kind, amount, reference, note, by_name) VALUES (?, 'Pay-out', ?, ?, ?, ?)",
      [id, -round2(input.amount), "", input.note.trim(), actor.name],
    );
    await logAudit(conn, actor, {
      area: "Finance",
      action: "Till pay-out",
      detail: `${id} · ${money(input.amount)} · ${input.note.trim()}`,
      level: "Sensitive",
    });
    return readTill(conn, id);
  });
}

/**
 * Counts and closes a till. The difference from expected goes into the drawer as a cash-up,
 * the cash above the float is banked, and the float stays in the drawer. If a next cashier is
 * named, a new till opens with that float, in the same transaction.
 */
export async function closeTill(
  actor: Actor & { role: Role },
  id: string,
  input: z.output<typeof closeInput>,
) {
  if (!canCountTill(actor.role))
    throw forbidden("Your role cannot count the till.");
  const counted = round2(input.counted);
  const floatLeft = round2(input.floatLeft);
  if (floatLeft > counted + 0.001)
    throw badRequest(
      "The float you leave must be no more than the cash you counted.",
    );
  return withTransaction(async (conn) => {
    const till = await queryOne<TillRow>(
      conn,
      "SELECT * FROM tills WHERE id = ? FOR UPDATE",
      [id],
    );
    if (!till) throw notFound("No till with that id.");
    if (till.closed_at) throw conflict("This till is already closed.");

    const before = await viewOf(conn, till);
    const variance = round2(counted - before.expected);
    if (variance !== 0)
      await run(
        conn,
        "INSERT INTO till_movements (till_id, kind, amount, reference, note, by_name) VALUES (?, 'Cash-up', ?, '', 'Difference at close', ?)",
        [id, variance, actor.name],
      );
    const banked = round2(counted - floatLeft);
    let depositId: string | null = null;
    if (banked > 0) {
      depositId = await nextCode(conn, "BNK-", 4);
      await run(
        conn,
        "INSERT INTO bank_deposits (id, till_id, amount, by_name) VALUES (?, ?, ?, ?)",
        [depositId, id, banked, actor.name],
      );
      await run(
        conn,
        "INSERT INTO till_movements (till_id, kind, amount, reference, note, by_name) VALUES (?, 'Banked', ?, ?, 'Banked at close', ?)",
        [id, -banked, depositId, actor.name],
      );
      await postWalletMovement(conn, {
        account: "bank",
        amount: banked,
        kind: "Banked",
        reference: depositId,
        note: `From ${id}`,
        by: actor.name,
      });
    }
    await run(
      conn,
      "UPDATE tills SET counted = ?, variance = ?, float_left = ?, closed_by = ?, closed_at = CURRENT_TIMESTAMP(3) WHERE id = ?",
      [counted, variance, floatLeft, actor.name, id],
    );

    const nextName = input.nextCashier?.trim() ?? "";
    const nextId = nextName
      ? await insertTill(conn, nextName, floatLeft, actor.name)
      : null;

    await logAudit(conn, actor, {
      area: "Finance",
      action: "Till closed",
      detail: `${id} · counted ${money(counted)} · ${
        variance === 0
          ? "balanced"
          : `${variance < 0 ? "short" : "over"} ${money(Math.abs(variance))}`
      }`,
      level: variance === 0 ? "Info" : "Sensitive",
    });
    if (banked > 0)
      await logAudit(conn, actor, {
        area: "Finance",
        action: "Cash banked",
        detail: `${depositId} · ${money(banked)} from ${id} · float ${money(floatLeft)} left`,
      });
    return {
      closed: await readTill(conn, id),
      next: nextId ? await readTill(conn, nextId) : null,
      banked,
      variance,
    };
  });
}
