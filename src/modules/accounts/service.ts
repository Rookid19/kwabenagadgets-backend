import { z } from "zod";
import { canApproveSpend, canSpend, type Role } from "../../access.js";
import {
  pool,
  query,
  queryOne,
  run,
  withTransaction,
  type Db,
} from "../../db/pool.js";
import { nextCode } from "../../lib/codes.js";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors.js";
import { money, round2 } from "../../lib/money.js";
import { amount, optionalText } from "../../lib/validate.js";
import { logAudit, type Actor } from "../audit/service.js";

/** Transfers above this wait for a manager, the owner, or the super admin to approve them. */
export const approvalLimit = 500;

/** Cash is not an account here. Its balance is what the latest till holds. */
export const walletIds = ["momo", "bank", "card"] as const;
export type WalletId = (typeof walletIds)[number];
export const walletNames: Record<WalletId, string> = {
  momo: "MoMo wallet",
  bank: "Bank account",
  card: "Card settlement",
};

export const transferInput = z.object({
  from: z.enum(walletIds),
  to: z.enum(walletIds),
  amount: amount("Amount").refine(
    (value) => value > 0,
    "Enter an amount greater than zero.",
  ),
  note: optionalText(300).optional(),
});

export const decideInput = z.object({
  decision: z.enum(["Approve", "Reject"]),
});

type MovementRow = {
  id: string | number;
  account: WalletId;
  amount: unknown;
  kind: string;
  reference: string;
  note: string;
  by_name: string;
  occurred_at: Date;
};

type TransferRow = {
  id: string;
  from_account: WalletId;
  to_account: WalletId;
  amount: unknown;
  note: string;
  status: string;
  requested_by: string;
  decided_by: string | null;
  created_at: Date;
};

const num = (value: unknown) => round2(Number(value ?? 0));
const iso = (value: Date) => new Date(value).toISOString();

/**
 * Money movements that change a wallet are queued behind one shared lock, so two transfers
 * can never both pass the balance check on the same money.
 */
async function lockMoney(conn: Db) {
  await run(
    conn,
    "INSERT INTO counters (prefix, value) VALUES ('MOV-', 0) ON DUPLICATE KEY UPDATE value = value",
  );
  await queryOne(
    conn,
    "SELECT value FROM counters WHERE prefix = 'MOV-' FOR UPDATE",
  );
}

/** Records one movement on a wallet. Used by counter sales, refunds, banking and transfers. */
export async function postWalletMovement(
  conn: Db,
  input: {
    account: WalletId;
    amount: number;
    kind: "Sale" | "Refund" | "Transfer" | "Banked";
    reference: string;
    note?: string;
    by: string;
  },
) {
  await run(
    conn,
    "INSERT INTO account_movements (account, amount, kind, reference, note, by_name) VALUES (?, ?, ?, ?, ?, ?)",
    [
      input.account,
      round2(input.amount),
      input.kind,
      input.reference,
      input.note ?? "",
      input.by,
    ],
  );
}

async function walletBalance(db: Db, wallet: WalletId) {
  const row = await queryOne<{ total: unknown }>(
    db,
    "SELECT COALESCE(SUM(amount), 0) AS total FROM account_movements WHERE account = ?",
    [wallet],
  );
  return num(row?.total);
}

/** What is in the cash drawer now: the latest till's opening float plus its movements. */
async function drawerNow(db: Db) {
  const row = await queryOne<{ opening: unknown; total: unknown }>(
    db,
    `SELECT t.opening,
            COALESCE((SELECT SUM(m.amount) FROM till_movements m WHERE m.till_id = t.id), 0) AS total
       FROM tills t
      ORDER BY t.opened_at DESC, t.id DESC
      LIMIT 1`,
  );
  return row ? round2(num(row.opening) + num(row.total)) : 0;
}

async function assertCovers(db: Db, wallet: WalletId, value: number) {
  const have = await walletBalance(db, wallet);
  if (value > have + 0.001)
    throw badRequest(
      `The ${walletNames[wallet]} has ${money(have)}, which is not enough to move ${money(value)}.`,
    );
}

async function postPair(
  conn: Db,
  transfer: {
    id: string;
    from: WalletId;
    to: WalletId;
    amount: number;
    note: string;
    by: string;
  },
) {
  await postWalletMovement(conn, {
    account: transfer.from,
    amount: -transfer.amount,
    kind: "Transfer",
    reference: transfer.id,
    note: transfer.note,
    by: transfer.by,
  });
  await postWalletMovement(conn, {
    account: transfer.to,
    amount: transfer.amount,
    kind: "Transfer",
    reference: transfer.id,
    note: transfer.note,
    by: transfer.by,
  });
}

async function transferView(db: Db, id: string) {
  const row = await queryOne<TransferRow>(
    db,
    "SELECT * FROM transfers WHERE id = ?",
    [id],
  );
  if (!row) throw notFound("No transfer with that id.");
  return {
    id: row.id,
    from: row.from_account,
    to: row.to_account,
    amount: num(row.amount),
    note: row.note,
    status: row.status,
    requestedBy: row.requested_by,
    decidedBy: row.decided_by,
    createdAt: iso(row.created_at),
  };
}

/** Moves money between two wallets. Above the limit it waits for an approver. */
export async function recordTransfer(
  actor: Actor & { role: Role },
  input: z.output<typeof transferInput>,
) {
  if (!canSpend(actor.role))
    throw forbidden("Your role cannot move money between accounts.");
  if (input.from === input.to)
    throw badRequest("Choose two different accounts.");
  const value = round2(input.amount);
  const note = input.note?.trim() ?? "";
  return withTransaction(async (conn) => {
    await lockMoney(conn);
    const id = await nextCode(conn, "TRF-", 4);
    const waiting = value > approvalLimit && !canApproveSpend(actor.role);
    if (!waiting) await assertCovers(conn, input.from, value);
    const label = note || `Moved to ${walletNames[input.to]}`;
    await run(
      conn,
      `INSERT INTO transfers (id, from_account, to_account, amount, note, status, requested_by, decided_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        input.from,
        input.to,
        value,
        label,
        waiting ? "Waiting approval" : "Posted",
        actor.name,
        waiting ? null : actor.name,
      ],
    );
    if (!waiting)
      await postPair(conn, {
        id,
        from: input.from,
        to: input.to,
        amount: value,
        note: label,
        by: actor.name,
      });
    await logAudit(conn, actor, {
      area: "Finance",
      action: waiting ? "Transfer waiting approval" : "Money moved",
      detail: `${id} · ${money(value)} · ${walletNames[input.from]} to ${walletNames[input.to]}`,
      level: "Sensitive",
    });
    return transferView(conn, id);
  });
}

/** A manager, the owner, or the super admin approves or rejects a waiting transfer. */
export async function decideTransfer(
  actor: Actor & { role: Role },
  id: string,
  input: z.output<typeof decideInput>,
) {
  if (!canApproveSpend(actor.role))
    throw forbidden(
      "Only a manager, the owner, or the super admin can decide a transfer.",
    );
  return withTransaction(async (conn) => {
    await lockMoney(conn);
    const row = await queryOne<TransferRow>(
      conn,
      "SELECT * FROM transfers WHERE id = ? FOR UPDATE",
      [id],
    );
    if (!row) throw notFound("No transfer with that id.");
    if (row.status !== "Waiting approval")
      throw conflict("That transfer is no longer waiting for approval.");
    const value = num(row.amount);
    if (input.decision === "Reject") {
      await run(
        conn,
        "UPDATE transfers SET status = 'Rejected', decided_by = ? WHERE id = ?",
        [actor.name, id],
      );
      await logAudit(conn, actor, {
        area: "Finance",
        action: "Transfer rejected",
        detail: `${id} · ${money(value)}`,
        level: "Sensitive",
      });
    } else {
      await assertCovers(conn, row.from_account, value);
      await postPair(conn, {
        id,
        from: row.from_account,
        to: row.to_account,
        amount: value,
        note: row.note,
        by: row.requested_by,
      });
      await run(
        conn,
        "UPDATE transfers SET status = 'Posted', decided_by = ? WHERE id = ?",
        [actor.name, id],
      );
      await logAudit(conn, actor, {
        area: "Finance",
        action: "Transfer approved",
        detail: `${id} · ${money(value)}`,
        level: "Sensitive",
      });
    }
    return transferView(conn, id);
  });
}

/** Balances, the newest movements, and the newest transfers. */
export async function accountsView(db: Db = pool) {
  const movements = await query<MovementRow>(
    db,
    "SELECT id, account, amount, kind, reference, note, by_name, occurred_at FROM account_movements ORDER BY id DESC LIMIT 100",
  );
  const transfers = await query<TransferRow>(
    db,
    "SELECT * FROM transfers ORDER BY created_at DESC, id DESC LIMIT 50",
  );
  const waiting = await queryOne<{ total: unknown }>(
    db,
    "SELECT COUNT(*) AS total FROM transfers WHERE status = 'Waiting approval'",
  );
  return {
    balances: {
      cash: await drawerNow(db),
      momo: await walletBalance(db, "momo"),
      bank: await walletBalance(db, "bank"),
      card: await walletBalance(db, "card"),
    },
    waiting: Number(waiting?.total ?? 0),
    movements: movements.map((row) => ({
      id: String(row.id),
      account: row.account,
      amount: num(row.amount),
      kind: row.kind,
      reference: row.reference,
      note: row.note,
      by: row.by_name,
      at: iso(row.occurred_at),
    })),
    transfers: transfers.map((row) => ({
      id: row.id,
      from: row.from_account,
      to: row.to_account,
      amount: num(row.amount),
      note: row.note,
      status: row.status,
      requestedBy: row.requested_by,
      decidedBy: row.decided_by,
      createdAt: iso(row.created_at),
    })),
  };
}
