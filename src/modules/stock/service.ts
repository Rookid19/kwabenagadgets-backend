import type { PoolConnection } from "mysql2/promise";
import { z } from "zod";
import { pool, query, queryOne, run, withTransaction, type Db } from "../../db/pool.js";
import { formatCode } from "../../lib/codes.js";
import { badRequest, conflict, notFound } from "../../lib/errors.js";
import { optionalText, pageQuery, text, wholeNumber } from "../../lib/validate.js";
import { logAudit, type Actor } from "../audit/service.js";
import { applySerialMove, serialStatuses } from "./serials.js";

export const stockKinds = [
  "Opening balance",
  "Sale",
  "Return",
  "Exchange",
  "Reserved",
  "Released",
  "Taken for packing",
  "Order changed",
  "Received",
  "Adjustment",
] as const;
export type StockKind = (typeof stockKinds)[number];

export const adjustmentReasons = [
  "Restock",
  "Damaged",
  "Lost",
  "Found",
  "Count correction",
  "Other",
] as const;

/** A product is low when the shelf is at or under this many units. Same as the admin. */
export const LOW_STOCK_AT = 8;

export type StockMeta = { kind: StockKind; reference: string; by: string; note?: string };

type ProductLock = { id: string; name: string; stock: number; serial_tracked: number };

/**
 * The only way stock changes. Locks the product row, refuses to go below zero, moves the serial
 * records of tracked products, updates the shelf count, and writes one line to the movement log.
 * Call it inside a transaction so the whole sale, receipt or adjustment lands together or not at all.
 */
export async function moveStock(conn: PoolConnection, productId: string, change: number, meta: StockMeta) {
  if (!Number.isInteger(change) || change === 0) throw badRequest("Enter how many units to add or take off.");
  const product = await queryOne<ProductLock>(
    conn,
    "SELECT id, name, stock, serial_tracked FROM products WHERE id = ? FOR UPDATE",
    [productId],
  );
  if (!product) throw notFound(`No product with id ${productId}.`);
  if (product.stock + change < 0)
    throw conflict(`${product.name} only has ${product.stock} on the shelf.`);
  if (product.serial_tracked) await applySerialMove(conn, product, change, meta.kind, meta.reference);
  const balance = product.stock + change;
  await run(conn, "UPDATE products SET stock = ? WHERE id = ?", [balance, productId]);
  const result = await run(
    conn,
    `INSERT INTO stock_movements (product_id, product_name, quantity_change, balance, kind, reference, by_name, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [productId, product.name, change, balance, meta.kind, meta.reference.slice(0, 40), meta.by.slice(0, 120), (meta.note ?? "").slice(0, 300)],
  );
  return { balance, movementId: result.insertId };
}

/** Records stock that arrived together at one unit cost. */
export async function addBatch(
  conn: PoolConnection,
  batch: { productId: string; productName: string; source: string; receivedOn: string; quantity: number; unitCost: number },
) {
  const result = await run(
    conn,
    "INSERT INTO batches (product_id, product_name, source, received_on, quantity, unit_cost) VALUES (?, ?, ?, ?, ?, ?)",
    [batch.productId, batch.productName, batch.source, batch.receivedOn, batch.quantity, batch.unitCost],
  );
  return result.insertId;
}

/** Puts new serial records on the shelf. The caller has already checked them with `assertFreshSerials`. */
export async function addSerials(conn: PoolConnection, productId: string, batchId: number | null, serials: string[]) {
  for (const serial of serials)
    await run(conn, "INSERT INTO serial_units (serial, product_id, batch_id) VALUES (?, ?, ?)", [serial, productId, batchId]);
}

/* ---------- Adjustments ---------- */

export const adjustInput = z.object({
  productId: text("Choose a product to adjust.", 20),
  change: wholeNumber("The change")
    .refine((value) => value !== 0, "Enter how many units to add or take off."),
  reason: z.enum(adjustmentReasons, { error: "Choose a reason." }),
  note: optionalText(250).default(""),
});

/** Manual stock changes need a reason, and cannot take the shelf below zero. The note is optional. */
export async function adjustStock(actor: Actor, input: z.output<typeof adjustInput>) {
  return withTransaction(async (conn) => {
    const product = await queryOne<ProductLock>(
      conn,
      "SELECT id, name, stock, serial_tracked FROM products WHERE id = ? FOR UPDATE",
      [input.productId],
    );
    if (!product) throw notFound("Choose a product to adjust.");
    if (product.serial_tracked && input.change > 0)
      throw badRequest(
        `${product.name} is tracked by serial number. New units come in on a purchase order, with their serial numbers.`,
      );
    const detailNote = input.note.trim()
      ? `${input.reason}: ${input.note.trim()}`
      : input.reason;
    const { balance, movementId } = await moveStock(conn, product.id, input.change, {
      kind: "Adjustment",
      reference: "Manual",
      by: actor.name,
      note: detailNote,
    });
    await logAudit(conn, actor, {
      area: "Stock",
      action: "Stock adjusted",
      detail: `${product.name} ${input.change > 0 ? "+" : ""}${input.change} · ${detailNote}`,
      level: "Sensitive",
    });
    return { movement: await movementById(conn, movementId), balance };
  });
}

/* ---------- Reading ---------- */

type MovementRow = {
  id: number;
  occurred_at: Date;
  product_id: string;
  product_name: string;
  quantity_change: number;
  balance: number;
  kind: StockKind;
  reference: string;
  by_name: string;
  note: string;
};

const movementView = (row: MovementRow) => ({
  id: formatCode("MOV-", row.id, 4),
  at: row.occurred_at.toISOString(),
  productId: row.product_id,
  productName: row.product_name,
  change: row.quantity_change,
  balance: row.balance,
  kind: row.kind,
  reference: row.reference,
  by: row.by_name,
  note: row.note,
});

async function movementById(db: Db, id: number) {
  const row = await queryOne<MovementRow>(db, "SELECT * FROM stock_movements WHERE id = ?", [id]);
  return movementView(row!);
}

export const movementQuery = pageQuery.extend({
  productId: z.string().trim().min(1).max(20).optional(),
  kind: z.enum(stockKinds).optional(),
  reference: z.string().trim().min(1).max(40).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});

export async function listMovements(filter: z.output<typeof movementQuery>) {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.productId) (where.push("product_id = ?"), params.push(filter.productId));
  if (filter.kind) (where.push("kind = ?"), params.push(filter.kind));
  if (filter.reference) (where.push("reference = ?"), params.push(filter.reference));
  if (filter.from) (where.push("occurred_at >= ?"), params.push(filter.from));
  if (filter.to) (where.push("occurred_at < ?"), params.push(filter.to));
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const rows = await query<MovementRow>(
    pool,
    `SELECT * FROM stock_movements ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, filter.limit, filter.offset],
  );
  const total = await queryOne<{ n: number }>(pool, `SELECT COUNT(*) AS n FROM stock_movements ${clause}`, params);
  return { total: Number(total?.n ?? 0), items: rows.map(movementView) };
}

type BatchRow = {
  id: number;
  product_id: string;
  product_name: string;
  source: string;
  received_on: Date | string;
  quantity: number;
  unit_cost: number;
};

const dateOnly = (value: Date | string) =>
  typeof value === "string" ? value.slice(0, 10) : value.toISOString().slice(0, 10);

export const batchView = (row: BatchRow) => ({
  id: formatCode("BAT-", row.id, 4),
  productId: row.product_id,
  productName: row.product_name,
  source: row.source,
  received: dateOnly(row.received_on),
  quantity: row.quantity,
  unitCost: row.unit_cost,
});

export async function listBatches(productId?: string) {
  const rows = await query<BatchRow>(
    pool,
    `SELECT * FROM batches ${productId ? "WHERE product_id = ?" : ""} ORDER BY id DESC`,
    productId ? [productId] : [],
  );
  return rows.map(batchView);
}

export const serialQuery = pageQuery.extend({
  productId: z.string().trim().min(1).max(20).optional(),
  status: z.enum(serialStatuses).optional(),
  q: optionalText(60).optional(),
});

export async function listSerials(filter: z.output<typeof serialQuery>) {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.productId) (where.push("s.product_id = ?"), params.push(filter.productId));
  if (filter.status) (where.push("s.status = ?"), params.push(filter.status));
  if (filter.q) (where.push("(s.serial LIKE ? OR s.reference LIKE ?)"), params.push(`%${filter.q}%`, `%${filter.q}%`));
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const rows = await query<{
    serial: string;
    product_id: string;
    product_name: string;
    batch_id: number | null;
    status: string;
    reference: string;
  }>(
    pool,
    `SELECT s.serial, s.product_id, p.name AS product_name, s.batch_id, s.status, s.reference
       FROM serial_units s JOIN products p ON p.id = s.product_id
       ${clause} ORDER BY s.serial LIMIT ? OFFSET ?`,
    [...params, filter.limit, filter.offset],
  );
  const total = await queryOne<{ n: number }>(pool, `SELECT COUNT(*) AS n FROM serial_units s ${clause}`, params);
  return {
    total: Number(total?.n ?? 0),
    items: rows.map((row) => ({
      serial: row.serial,
      productId: row.product_id,
      productName: row.product_name,
      batch: row.batch_id ? formatCode("BAT-", row.batch_id, 4) : "",
      status: row.status,
      reference: row.reference,
    })),
  };
}
