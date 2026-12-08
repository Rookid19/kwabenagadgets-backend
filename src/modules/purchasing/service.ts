import { z } from "zod";
import { canSetPrices, type Role } from "../../access.js";
import { pool, query, queryOne, run, withTransaction, type Db } from "../../db/pool.js";
import { nextCode } from "../../lib/codes.js";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors.js";
import { money, round2 } from "../../lib/money.js";
import { amount, optionalText, pageQuery, text, wholeNumber } from "../../lib/validate.js";
import { logAudit, type Actor } from "../audit/service.js";
import { addBatch, addSerials, moveStock } from "../stock/service.js";
import { assertFreshSerials } from "../stock/serials.js";

const today = () => new Date().toISOString().slice(0, 10);
const dateOnly = (value: Date | string | null) =>
  value === null ? null : typeof value === "string" ? value.slice(0, 10) : value.toISOString().slice(0, 10);

const isoDate = z
  .string({ error: "Enter the date as YYYY-MM-DD." })
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Enter the date as YYYY-MM-DD.")
  .refine((value) => !Number.isNaN(Date.parse(`${value}T00:00:00Z`)), "That date does not exist.");

/* ---------- Suppliers ---------- */

type SupplierRow = {
  id: string;
  name: string;
  contact: string;
  phone: string;
  supplies: string;
  lead_days: number;
  owed: number;
  last_order: Date | string | null;
  active: number;
};

const supplierView = (row: SupplierRow) => ({
  id: row.id,
  name: row.name,
  contact: row.contact,
  phone: row.phone,
  supplies: row.supplies,
  leadDays: row.lead_days,
  owed: row.owed,
  lastOrder: dateOnly(row.last_order),
  active: Boolean(row.active),
});

export async function listSuppliers() {
  const rows = await query<SupplierRow>(pool, "SELECT * FROM suppliers WHERE active = 1 ORDER BY id");
  return rows.map(supplierView);
}

export async function getSupplier(id: string, db: Db = pool) {
  const row = await queryOne<SupplierRow>(db, "SELECT * FROM suppliers WHERE id = ?", [id]);
  if (!row) throw notFound("No supplier with that id.");
  return supplierView(row);
}

export const createSupplierInput = z.object({
  name: text("Supplier name", 160),
  contact: optionalText(120).default(""),
  phone: optionalText(40).default(""),
  supplies: optionalText(200).default(""),
  leadDays: wholeNumber("Lead time").min(0, "Lead time cannot be negative.").max(365).default(0),
  owed: amount("Amount owed").default(0),
});

export async function createSupplier(actor: Actor & { role: Role }, input: z.output<typeof createSupplierInput>) {
  if (input.owed > 0 && !canSetPrices(actor.role))
    throw forbidden("Only the owner or a manager can record an amount owed.");
  return withTransaction(async (conn) => {
    const id = await nextCode(conn, "SUP-", 2);
    await run(
      conn,
      "INSERT INTO suppliers (id, name, contact, phone, supplies, lead_days, owed) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [id, input.name, input.contact, input.phone, input.supplies, input.leadDays, round2(input.owed)],
    );
    await logAudit(conn, actor, { area: "Suppliers", action: "Supplier added", detail: input.name });
    return getSupplier(id, conn);
  });
}

export const updateSupplierInput = z
  .object({
    name: text("Supplier name", 160),
    contact: optionalText(120),
    phone: optionalText(40),
    supplies: optionalText(200),
    leadDays: wholeNumber("Lead time").min(0).max(365),
    owed: amount("Amount owed"),
    active: z.boolean(),
  })
  .partial()
  .refine((value) => Object.keys(value).length > 0, "Nothing to change.");

export async function updateSupplier(actor: Actor & { role: Role }, id: string, input: z.output<typeof updateSupplierInput>) {
  if (input.owed !== undefined && !canSetPrices(actor.role))
    throw forbidden("Only the owner or a manager can change the amount owed.");
  return withTransaction(async (conn) => {
    const before = await queryOne<SupplierRow>(conn, "SELECT * FROM suppliers WHERE id = ? FOR UPDATE", [id]);
    if (!before) throw notFound("No supplier with that id.");
    await run(
      conn,
      "UPDATE suppliers SET name = ?, contact = ?, phone = ?, supplies = ?, lead_days = ?, owed = ?, active = ? WHERE id = ?",
      [
        input.name ?? before.name,
        input.contact ?? before.contact,
        input.phone ?? before.phone,
        input.supplies ?? before.supplies,
        input.leadDays ?? before.lead_days,
        input.owed !== undefined ? round2(input.owed) : before.owed,
        (input.active ?? Boolean(before.active)) ? 1 : 0,
        id,
      ],
    );
    if (input.owed !== undefined && round2(input.owed) !== before.owed)
      await logAudit(conn, actor, {
        area: "Suppliers",
        action: "Amount owed changed",
        detail: `${before.name}: ${money(before.owed)} → ${money(round2(input.owed))}`,
        level: "Sensitive",
      });
    else await logAudit(conn, actor, { area: "Suppliers", action: "Supplier changed", detail: before.name });
    return getSupplier(id, conn);
  });
}

/* ---------- Purchase orders ---------- */

export type PurchaseStatus = "Draft" | "Ordered" | "In transit" | "Received";

type OrderRow = {
  id: string;
  supplier_id: string;
  supplier_name: string;
  status: PurchaseStatus;
  ordered_on: Date | string | null;
  expected_on: Date | string | null;
  received_on: Date | string | null;
  created_by: string;
  received_by: string | null;
};

type LineRow = {
  order_id: string;
  line_no: number;
  product_id: string | null;
  name: string;
  quantity: number;
  unit_cost: number;
};

const orderSelect = `SELECT o.*, s.name AS supplier_name FROM purchase_orders o JOIN suppliers s ON s.id = o.supplier_id`;

function orderView(row: OrderRow, lines: LineRow[]) {
  const mine = lines
    .filter((line) => line.order_id === row.id)
    .sort((a, b) => a.line_no - b.line_no)
    .map((line) => ({
      itemId: line.product_id,
      name: line.name,
      quantity: line.quantity,
      unitCost: line.unit_cost,
    }));
  return {
    id: row.id,
    supplierId: row.supplier_id,
    supplier: row.supplier_name,
    status: row.status,
    ordered: dateOnly(row.ordered_on),
    expected: dateOnly(row.expected_on),
    received: dateOnly(row.received_on),
    createdBy: row.created_by,
    receivedBy: row.received_by,
    lines: mine,
    units: mine.reduce((sum, line) => sum + line.quantity, 0),
    total: round2(mine.reduce((sum, line) => sum + line.quantity * line.unitCost, 0)),
  };
}

async function linesFor(db: Db, ids: string[]) {
  if (!ids.length) return [];
  return query<LineRow>(db, "SELECT * FROM purchase_order_lines WHERE order_id IN (?) ORDER BY order_id, line_no", [ids]);
}

export const orderQuery = pageQuery.extend({
  status: z.enum(["Draft", "Ordered", "In transit", "Received"]).optional(),
  supplierId: z.string().trim().min(1).max(20).optional(),
});

export async function listOrders(filter: z.output<typeof orderQuery>) {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.status) (where.push("o.status = ?"), params.push(filter.status));
  if (filter.supplierId) (where.push("o.supplier_id = ?"), params.push(filter.supplierId));
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const rows = await query<OrderRow>(pool, `${orderSelect} ${clause} ORDER BY o.created_at DESC, o.id DESC LIMIT ? OFFSET ?`, [
    ...params,
    filter.limit,
    filter.offset,
  ]);
  const lines = await linesFor(pool, rows.map((row) => row.id));
  const total = await queryOne<{ n: number }>(pool, `SELECT COUNT(*) AS n FROM purchase_orders o ${clause}`, params);
  return { total: Number(total?.n ?? 0), items: rows.map((row) => orderView(row, lines)) };
}

export async function getOrder(id: string, db: Db = pool) {
  const row = await queryOne<OrderRow>(db, `${orderSelect} WHERE o.id = ?`, [id]);
  if (!row) throw notFound("No purchase order with that id.");
  return orderView(row, await linesFor(db, [id]));
}

export const draftOrderInput = z.object({
  supplierId: text("Choose a supplier.", 20),
  expected: isoDate.nullish(),
  lines: z
    .array(
      z.object({
        itemId: z.string().trim().min(1).max(20).nullish(),
        name: optionalText(160).optional(),
        quantity: wholeNumber("Quantity").min(1, "Enter how many to order.").max(100000),
        unitCost: amount("Unit cost"),
      }),
    )
    .min(1, "Add at least one item."),
});

/** A new purchase order is saved as a draft until someone places it with the supplier. */
export async function draftOrder(actor: Actor, input: z.output<typeof draftOrderInput>) {
  return withTransaction(async (conn) => {
    const supplier = await queryOne<{ id: string; name: string; active: number }>(
      conn,
      "SELECT id, name, active FROM suppliers WHERE id = ?",
      [input.supplierId],
    );
    if (!supplier || !supplier.active) throw badRequest("Choose a supplier.");
    const lines: { productId: string | null; name: string; quantity: number; unitCost: number }[] = [];
    for (const line of input.lines) {
      if (line.itemId) {
        const product = await queryOne<{ id: string; name: string }>(conn, "SELECT id, name FROM products WHERE id = ?", [line.itemId]);
        if (!product) throw badRequest(`No product with id ${line.itemId}.`);
        lines.push({ productId: product.id, name: product.name, quantity: line.quantity, unitCost: round2(line.unitCost) });
      } else {
        if (!line.name) throw badRequest("Name each item that is not in the catalogue yet.");
        lines.push({ productId: null, name: line.name, quantity: line.quantity, unitCost: round2(line.unitCost) });
      }
    }
    const id = await nextCode(conn, "PO-", 4);
    await run(
      conn,
      "INSERT INTO purchase_orders (id, supplier_id, status, expected_on, created_by) VALUES (?, ?, 'Draft', ?, ?)",
      [id, supplier.id, input.expected ?? null, actor.name],
    );
    let lineNo = 1;
    for (const line of lines)
      await run(
        conn,
        "INSERT INTO purchase_order_lines (order_id, line_no, product_id, name, quantity, unit_cost) VALUES (?, ?, ?, ?, ?, ?)",
        [id, lineNo++, line.productId, line.name, line.quantity, line.unitCost],
      );
    await logAudit(conn, actor, {
      area: "Purchasing",
      action: "Purchase order drafted",
      detail: `${id} · ${supplier.name} · ${lines.length} line${lines.length === 1 ? "" : "s"}`,
    });
    return getOrder(id, conn);
  });
}

async function lockOrder(conn: Parameters<Parameters<typeof withTransaction>[0]>[0], id: string) {
  const row = await queryOne<OrderRow>(conn, `${orderSelect} WHERE o.id = ? FOR UPDATE`, [id]);
  if (!row) throw notFound("No purchase order with that id.");
  return row;
}

export async function placeOrder(actor: Actor, id: string) {
  return withTransaction(async (conn) => {
    const order = await lockOrder(conn, id);
    if (order.status !== "Draft") throw conflict("Only a draft can be placed with the supplier.");
    await run(conn, "UPDATE purchase_orders SET status = 'Ordered', ordered_on = ? WHERE id = ?", [today(), id]);
    await run(conn, "UPDATE suppliers SET last_order = ? WHERE id = ?", [today(), order.supplier_id]);
    await logAudit(conn, actor, {
      area: "Purchasing",
      action: "Purchase order placed",
      detail: `${id} · ${order.supplier_name}`,
    });
    return getOrder(id, conn);
  });
}

export async function markInTransit(actor: Actor, id: string) {
  return withTransaction(async (conn) => {
    const order = await lockOrder(conn, id);
    if (order.status !== "Ordered")
      throw conflict("Only an order that has been placed can be marked on the way.");
    await run(conn, "UPDATE purchase_orders SET status = 'In transit' WHERE id = ?", [id]);
    await logAudit(conn, actor, {
      area: "Purchasing",
      action: "Purchase order on the way",
      detail: `${id} · ${order.supplier_name}`,
    });
    return getOrder(id, conn);
  });
}

export const receiveInput = z.object({
  /** Serial numbers for tracked products, keyed by product id. */
  serials: z.record(z.string(), z.array(z.string().max(60)).max(5000)).default({}),
});

/**
 * Receiving puts every line on the shelf and writes one batch per line with its unit cost.
 * Every line must already be a catalogue product, so the stock lands somewhere.
 */
export async function receiveOrder(actor: Actor, id: string, input: z.output<typeof receiveInput>) {
  return withTransaction(async (conn) => {
    const order = await lockOrder(conn, id);
    if (order.status !== "Ordered" && order.status !== "In transit")
      throw conflict("Only an order that is placed or on the way can be received.");
    const lines = await linesFor(conn, [id]);
    const missing = lines.filter((line) => !line.product_id);
    if (missing.length)
      throw badRequest(`Add ${missing.map((line) => line.name).join(", ")} to the catalogue before receiving this order.`);

    const wanted = new Map<string, number>();
    for (const line of lines) wanted.set(line.product_id!, (wanted.get(line.product_id!) ?? 0) + line.quantity);

    const products = await query<{ id: string; name: string; serial_tracked: number }>(
      conn,
      "SELECT id, name, serial_tracked FROM products WHERE id IN (?) FOR UPDATE",
      [[...wanted.keys()]],
    );
    const tracked = new Set(products.filter((product) => product.serial_tracked).map((product) => product.id));

    for (const productId of Object.keys(input.serials))
      if (!tracked.has(productId) || !wanted.has(productId))
        throw badRequest(`Serial numbers were sent for ${productId}, which is not a serial-tracked product on this order.`);

    // Check every list together, so a repeat across two products is caught too.
    const cleanedByProduct = new Map<string, string[]>();
    for (const product of products.filter((p) => tracked.has(p.id))) {
      const list = input.serials[product.id] ?? [];
      const need = wanted.get(product.id)!;
      const cleaned = list.map((item) => item.trim().toUpperCase()).filter(Boolean);
      if (cleaned.length !== need) throw badRequest(`Enter ${need} serial numbers for ${product.name}. ${cleaned.length} entered.`);
      cleanedByProduct.set(product.id, cleaned);
    }
    await assertFreshSerials(conn, [...cleanedByProduct.values()].flat());

    const received = today();
    const firstBatch = new Map<string, number>();
    for (const line of lines) {
      const batchId = await addBatch(conn, {
        productId: line.product_id!,
        productName: line.name,
        source: id,
        receivedOn: received,
        quantity: line.quantity,
        unitCost: line.unit_cost,
      });
      if (!firstBatch.has(line.product_id!)) firstBatch.set(line.product_id!, batchId);
    }
    for (const [productId, quantity] of wanted) {
      await addSerials(conn, productId, firstBatch.get(productId) ?? null, cleanedByProduct.get(productId) ?? []);
      await moveStock(conn, productId, quantity, {
        kind: "Received",
        reference: id,
        by: actor.name,
        note: `From ${order.supplier_name}`,
      });
    }
    await run(conn, "UPDATE purchase_orders SET status = 'Received', received_on = ?, received_by = ? WHERE id = ?", [
      received,
      actor.name,
      id,
    ]);
    const units = [...wanted.values()].reduce((sum, n) => sum + n, 0);
    await logAudit(conn, actor, {
      area: "Purchasing",
      action: "Purchase received",
      detail: `${id} · ${order.supplier_name} · ${units} unit${units === 1 ? "" : "s"} onto the shelf`,
    });
    return getOrder(id, conn);
  });
}
