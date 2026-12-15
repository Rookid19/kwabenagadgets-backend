import { z } from "zod";
import { canManageStock, canSetPrices, type Role } from "../../access.js";
import { pool, query, queryOne, run, withTransaction, type Db } from "../../db/pool.js";
import { nextCode } from "../../lib/codes.js";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors.js";
import { money, round2 } from "../../lib/money.js";
import { amount, optionalText, pageQuery, text, wholeNumber } from "../../lib/validate.js";
import { logAudit, type Actor } from "../audit/service.js";
import { addBatch, addSerials, LOW_STOCK_AT, moveStock } from "../stock/service.js";
import { assertFreshSerials } from "../stock/serials.js";

type ProductRow = {
  id: string;
  name: string;
  category: string;
  price: number | null;
  wholesale_price: number | null;
  cost: number | null;
  stock: number;
  sold: number;
  family: string | null;
  variant: string | null;
  serial_tracked: number;
  active: number;
};

const numOrNull = (value: unknown) => (value === null || value === undefined ? null : round2(Number(value)));

/** Cost is what the shop paid. Only roles that handle stock or prices see it. */
export const canSeeCost = (role: Role) => canSetPrices(role) || canManageStock(role);

export const productView = (row: ProductRow, role: Role) => {
  const price = numOrNull(row.price);
  const wholesalePrice = numOrNull(row.wholesale_price);
  const cost = numOrNull(row.cost);
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    price,
    wholesalePrice,
    ...(canSeeCost(role) ? { cost } : {}),
    stock: row.stock,
    sold: row.sold,
    family: row.family,
    variant: row.variant,
    serialTracked: Boolean(row.serial_tracked),
    active: Boolean(row.active),
    low: row.stock <= LOW_STOCK_AT,
    /** Ready for the retail counter when retail price and cost are set. */
    sellableRetail: price !== null && cost !== null,
    /** Ready for the wholesale counter when wholesale price and cost are set. */
    sellableWholesale: wholesalePrice !== null && cost !== null,
  };
};

export const productQuery = pageQuery.extend({
  limit: z.coerce.number().int().min(1).max(500).default(200),
  q: z.string().trim().min(1).max(100).optional(),
  category: z.string().trim().min(1).max(60).optional(),
  low: z.enum(["true", "false"]).optional(),
  includeInactive: z.enum(["true", "false"]).optional(),
});

export async function listProducts(filter: z.output<typeof productQuery>, role: Role) {
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.includeInactive !== "true") where.push("active = 1");
  if (filter.q) {
    const like = `%${filter.q.replace(/[%_\\]/g, "\\$&")}%`;
    where.push("(name LIKE ? OR id LIKE ? OR family LIKE ?)");
    params.push(like, like, like);
  }
  if (filter.category) (where.push("category = ?"), params.push(filter.category));
  if (filter.low === "true") (where.push("stock <= ?"), params.push(LOW_STOCK_AT));
  const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const rows = await query<ProductRow>(
    pool,
    `SELECT * FROM products ${clause} ORDER BY id LIMIT ? OFFSET ?`,
    [...params, filter.limit, filter.offset],
  );
  const total = await queryOne<{ n: number }>(
    pool,
    `SELECT COUNT(*) AS n FROM products ${clause}`,
    params,
  );
  return { total: Number(total?.n ?? 0), items: rows.map((row) => productView(row, role)) };
}

export async function getProduct(id: string, role: Role, db: Db = pool) {
  const row = await queryOne<ProductRow>(db, "SELECT * FROM products WHERE id = ?", [id]);
  if (!row) throw notFound("No product with that id.");
  return productView(row, role);
}

export async function listCategories() {
  const rows = await query<{ category: string }>(
    pool,
    "SELECT DISTINCT category FROM products WHERE active = 1 ORDER BY category",
  );
  return rows.map((row) => row.category);
}

/* ---------- Create (no prices yet) ---------- */

export const createProductInput = z.object({
  name: text("Name", 160),
  category: text("Category", 60),
  family: optionalText(120).optional(),
  variant: optionalText(60).optional(),
  serialTracked: z.boolean().default(false),
  openingStock: wholeNumber("Opening stock").min(0, "Opening stock cannot be negative.").default(0),
  serials: z.array(z.string().max(60)).max(5000).optional(),
});

async function assertNameFree(db: Db, name: string, exceptId?: string) {
  const clash = await queryOne<{ id: string }>(
    db,
    "SELECT id FROM products WHERE LOWER(name) = LOWER(?) AND id <> ? LIMIT 1",
    [name, exceptId ?? ""],
  );
  if (clash) throw conflict(`${name} is already in the catalogue (${clash.id}).`);
}

export async function createProduct(
  actor: Actor & { role: Role },
  input: z.output<typeof createProductInput>,
) {
  const serials = input.serials ?? [];
  if (input.openingStock > 0 && input.serialTracked && serials.length !== input.openingStock)
    throw badRequest(`Enter ${input.openingStock} serial numbers. ${serials.length} entered.`);
  if (!input.serialTracked && serials.length)
    throw badRequest("Serial numbers only go with serial-tracked products.");
  if (input.serialTracked && input.openingStock === 0 && serials.length)
    throw badRequest("Serial numbers go with opening stock. Set the opening stock first.");

  return withTransaction(async (conn) => {
    await assertNameFree(conn, input.name);
    const id = await nextCode(conn, "PRD-", 3);
    await run(
      conn,
      `INSERT INTO products (id, name, category, price, wholesale_price, cost, family, variant, serial_tracked)
       VALUES (?, ?, ?, NULL, NULL, NULL, ?, ?, ?)`,
      [
        id,
        input.name,
        input.category,
        input.family || null,
        input.variant || null,
        input.serialTracked ? 1 : 0,
      ],
    );
    if (input.openingStock > 0) {
      const cleaned = input.serialTracked ? await assertFreshSerials(conn, serials) : [];
      const batchId = await addBatch(conn, {
        productId: id,
        productName: input.name,
        source: "Opening balance",
        receivedOn: new Date().toISOString().slice(0, 10),
        quantity: input.openingStock,
        unitCost: 0,
      });
      await addSerials(conn, id, batchId, cleaned);
      await moveStock(conn, id, input.openingStock, {
        kind: "Opening balance",
        reference: "Opening balance",
        by: actor.name,
      });
    }
    await logAudit(conn, actor, {
      area: "Products",
      action: "Product added",
      detail: `${input.name}${input.openingStock ? ` · ${input.openingStock} on the shelf` : ""} · prices not set yet`,
    });
    return getProduct(id, actor.role, conn);
  });
}

/* ---------- Pricing (cost + retail + wholesale) ---------- */

export const pricingInput = z.object({
  cost: amount("Cost"),
  price: amount("Retail price"),
  wholesalePrice: amount("Wholesale price"),
});

/** Owner or manager sets cost, retail and wholesale together. Until then the product cannot be sold. */
export async function setProductPricing(
  actor: Actor & { role: Role },
  id: string,
  input: z.output<typeof pricingInput>,
) {
  if (!canSetPrices(actor.role))
    throw forbidden("Only the owner or a manager can set prices and costs.");
  return withTransaction(async (conn) => {
    const before = await queryOne<ProductRow>(conn, "SELECT * FROM products WHERE id = ? FOR UPDATE", [
      id,
    ]);
    if (!before) throw notFound("No product with that id.");
    const cost = round2(input.cost);
    const price = round2(input.price);
    const wholesalePrice = round2(input.wholesalePrice);
    await run(
      conn,
      "UPDATE products SET cost = ?, price = ?, wholesale_price = ? WHERE id = ?",
      [cost, price, wholesalePrice, id],
    );
    await logAudit(conn, actor, {
      area: "Products",
      action: "Price set",
      detail: `${before.name}: cost ${money(cost)} · retail ${money(price)} · wholesale ${money(wholesalePrice)}`,
      level: "Sensitive",
    });
    return getProduct(id, actor.role, conn);
  });
}

export const bulkPricingInput = z.object({
  items: z
    .array(
      z.object({
        id: text("Product id", 20),
        cost: amount("Cost"),
        price: amount("Retail price"),
        wholesalePrice: amount("Wholesale price"),
      }),
    )
    .min(1, "Add at least one product.")
    .max(500, "Too many products in one save."),
});

/** Spreadsheet pricing: save many products in one round-trip. */
export async function setBulkProductPricing(
  actor: Actor & { role: Role },
  input: z.output<typeof bulkPricingInput>,
) {
  if (!canSetPrices(actor.role))
    throw forbidden("Only the owner or a manager can set prices and costs.");

  return withTransaction(async (conn) => {
    const updated: Awaited<ReturnType<typeof getProduct>>[] = [];
    for (const item of input.items) {
      const before = await queryOne<ProductRow>(conn, "SELECT * FROM products WHERE id = ? FOR UPDATE", [
        item.id,
      ]);
      if (!before) throw notFound(`No product with id ${item.id}.`);
      const cost = round2(item.cost);
      const price = round2(item.price);
      const wholesalePrice = round2(item.wholesalePrice);
      await run(
        conn,
        "UPDATE products SET cost = ?, price = ?, wholesale_price = ? WHERE id = ?",
        [cost, price, wholesalePrice, item.id],
      );
      updated.push(await getProduct(item.id, actor.role, conn));
    }
    await logAudit(conn, actor, {
      area: "Products",
      action: "Bulk prices set",
      detail: `${updated.length} product${updated.length === 1 ? "" : "s"} priced from the sheet`,
      level: "Sensitive",
    });
    return { items: updated };
  });
}

/* ---------- Update catalogue details (not prices) ---------- */

export const updateProductInput = z
  .object({
    name: text("Name", 160),
    category: text("Category", 60),
    family: optionalText(120).nullable(),
    variant: optionalText(60).nullable(),
    active: z.boolean(),
  })
  .partial()
  .refine((value) => Object.keys(value).length > 0, "Nothing to change.");

export async function updateProduct(
  actor: Actor & { role: Role },
  id: string,
  input: z.output<typeof updateProductInput>,
) {
  if (!canManageStock(actor.role))
    throw forbidden("Your role cannot change products.");
  return withTransaction(async (conn) => {
    const before = await queryOne<ProductRow>(conn, "SELECT * FROM products WHERE id = ? FOR UPDATE", [
      id,
    ]);
    if (!before) throw notFound("No product with that id.");
    if (input.name !== undefined) await assertNameFree(conn, input.name, id);
    const next = {
      name: input.name ?? before.name,
      category: input.category ?? before.category,
      family: input.family !== undefined ? input.family || null : before.family,
      variant: input.variant !== undefined ? input.variant || null : before.variant,
      active: input.active ?? Boolean(before.active),
    };
    await run(
      conn,
      "UPDATE products SET name = ?, category = ?, family = ?, variant = ?, active = ? WHERE id = ?",
      [next.name, next.category, next.family, next.variant, next.active ? 1 : 0, id],
    );
    const other: string[] = [];
    if (next.name !== before.name) other.push(`name ${before.name} → ${next.name}`);
    if (next.category !== before.category) other.push(`category ${before.category} → ${next.category}`);
    if (next.family !== before.family || next.variant !== before.variant) other.push("variant details");
    if (next.active !== Boolean(before.active))
      other.push(next.active ? "put back on sale" : "taken off sale");
    if (other.length)
      await logAudit(conn, actor, {
        area: "Products",
        action: "Product changed",
        detail: `${before.name}: ${other.join(", ")}`,
      });
    return getProduct(id, actor.role, conn);
  });
}
