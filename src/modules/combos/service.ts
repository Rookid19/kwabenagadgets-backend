import { z } from "zod";
import { canSetPrices, type Role } from "../../access.js";
import { pool, query, queryOne, run, withTransaction, type Db } from "../../db/pool.js";
import { nextCode } from "../../lib/codes.js";
import { badRequest, forbidden, notFound } from "../../lib/errors.js";
import { money, round2 } from "../../lib/money.js";
import { amount, text, wholeNumber } from "../../lib/validate.js";
import { logAudit, type Actor } from "../audit/service.js";

type ComboRow = {
  id: string;
  name: string;
  price: unknown;
  active: number;
};

type ComboLineRow = {
  product_id: string;
  product_name: string;
  quantity: number;
  stock: number;
};

export const comboInput = z.object({
  name: text("Name", 160),
  price: amount("Combo price").refine((value) => value > 0, "Enter a combo price greater than zero."),
  lines: z
    .array(
      z.object({
        productId: text("Product", 20),
        quantity: wholeNumber("Quantity").min(1, "Each combo line needs at least 1 unit."),
      }),
    )
    .min(1, "Add at least one product to the combo.")
    .max(20, "A combo can have at most 20 products."),
});

export const updateComboInput = comboInput
  .partial()
  .extend({
    active: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, "Nothing to change.");

function availableFrom(lines: { quantity: number; stock: number }[]) {
  if (!lines.length) return 0;
  return Math.min(...lines.map((line) => Math.floor(line.stock / line.quantity)));
}

async function linesOf(db: Db, comboId: string) {
  return query<ComboLineRow>(
    db,
    `SELECT cl.product_id, p.name AS product_name, cl.quantity, p.stock
       FROM combo_lines cl
       JOIN products p ON p.id = cl.product_id
      WHERE cl.combo_id = ?
      ORDER BY cl.id`,
    [comboId],
  );
}

export async function comboView(db: Db, id: string) {
  const row = await queryOne<ComboRow>(db, "SELECT * FROM combos WHERE id = ?", [id]);
  if (!row) throw notFound("No combo with that id.");
  const lines = await linesOf(db, id);
  return {
    id: row.id,
    name: row.name,
    price: round2(Number(row.price)),
    active: Boolean(row.active),
    available: availableFrom(lines),
    lines: lines.map((line) => ({
      productId: line.product_id,
      productName: line.product_name,
      quantity: line.quantity,
      stock: line.stock,
    })),
  };
}

export async function listCombos(includeInactive = false) {
  const rows = await query<ComboRow>(
    pool,
    includeInactive
      ? "SELECT * FROM combos ORDER BY id"
      : "SELECT * FROM combos WHERE active = 1 ORDER BY id",
  );
  const items = [];
  for (const row of rows) items.push(await comboView(pool, row.id));
  return { items };
}

async function replaceLines(
  conn: Db,
  comboId: string,
  lines: { productId: string; quantity: number }[],
) {
  const ids = [...new Set(lines.map((line) => line.productId))];
  if (ids.length !== lines.length) throw badRequest("Each product can only appear once in a combo.");
  for (const productId of ids.sort()) {
    const product = await queryOne<{ id: string; active: number }>(
      conn,
      "SELECT id, active FROM products WHERE id = ? FOR UPDATE",
      [productId],
    );
    if (!product || !product.active) throw notFound(`Product ${productId} is not available.`);
  }
  await run(conn, "DELETE FROM combo_lines WHERE combo_id = ?", [comboId]);
  for (const line of lines) {
    await run(conn, "INSERT INTO combo_lines (combo_id, product_id, quantity) VALUES (?, ?, ?)", [
      comboId,
      line.productId,
      line.quantity,
    ]);
  }
}

export async function createCombo(actor: Actor & { role: Role }, input: z.output<typeof comboInput>) {
  if (!canSetPrices(actor.role)) throw forbidden("Only the owner or a manager can create combos.");
  return withTransaction(async (conn) => {
    const id = await nextCode(conn, "CMB-", 3);
    await run(conn, "INSERT INTO combos (id, name, price) VALUES (?, ?, ?)", [
      id,
      input.name,
      round2(input.price),
    ]);
    await replaceLines(conn, id, input.lines);
    await logAudit(conn, actor, {
      area: "Products",
      action: "Combo added",
      detail: `${input.name} · ${money(input.price)} · ${input.lines.length} products`,
    });
    return comboView(conn, id);
  });
}

export async function updateCombo(
  actor: Actor & { role: Role },
  id: string,
  input: z.output<typeof updateComboInput>,
) {
  if (!canSetPrices(actor.role)) throw forbidden("Only the owner or a manager can change combos.");
  return withTransaction(async (conn) => {
    const before = await queryOne<ComboRow>(conn, "SELECT * FROM combos WHERE id = ? FOR UPDATE", [id]);
    if (!before) throw notFound("No combo with that id.");
    await run(
      conn,
      "UPDATE combos SET name = ?, price = ?, active = ? WHERE id = ?",
      [
        input.name ?? before.name,
        input.price !== undefined ? round2(input.price) : before.price,
        input.active === undefined ? before.active : input.active ? 1 : 0,
        id,
      ],
    );
    if (input.lines) await replaceLines(conn, id, input.lines);
    await logAudit(conn, actor, {
      area: "Products",
      action: "Combo changed",
      detail: `${input.name ?? before.name}`,
    });
    return comboView(conn, id);
  });
}

/** Locks combo lines and returns how many full combos can be sold from current stock. */
export async function lockComboForSale(conn: Db, comboId: string, quantity: number) {
  const combo = await queryOne<ComboRow>(conn, "SELECT * FROM combos WHERE id = ? FOR UPDATE", [
    comboId,
  ]);
  if (!combo || !combo.active) throw notFound("Choose a combo that is still for sale.");
  const lines = await query<ComboLineRow>(
    conn,
    `SELECT cl.product_id, p.name AS product_name, cl.quantity, p.stock
       FROM combo_lines cl
       JOIN products p ON p.id = cl.product_id
      WHERE cl.combo_id = ?
      ORDER BY cl.product_id
      FOR UPDATE`,
    [comboId],
  );
  if (!lines.length) throw badRequest("That combo has no products.");
  const available = availableFrom(lines);
  if (quantity > available)
    throw badRequest(
      `Only ${available} of ${combo.name} can be made from the stock on the shelf.`,
    );
  return {
    id: combo.id,
    name: combo.name,
    price: round2(Number(combo.price)),
    lines: lines.map((line) => ({
      productId: line.product_id,
      productName: line.product_name,
      quantity: line.quantity,
    })),
  };
}
