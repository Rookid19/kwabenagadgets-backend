import { z } from "zod";
import { canManageStock, canSetPrices, type Role } from "../../access.js";
import { pool, query, queryOne, run, withTransaction, type Db } from "../../db/pool.js";
import { nextCode } from "../../lib/codes.js";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors.js";
import { text } from "../../lib/validate.js";
import { logAudit, type Actor } from "../audit/service.js";

export const canManageScents = (role: Role) => canSetPrices(role) || canManageStock(role);

type ScentRow = { id: string; name: string; active: number };

export type ScentView = {
  id: string;
  name: string;
  active: boolean;
  productIds: string[];
  productNames: string[];
};

export const scentInput = z.object({
  name: text("Scent name", 120),
  productIds: z.array(text("Product", 20)).max(200).default([]),
  active: z.boolean().default(true),
});

export const updateScentInput = z
  .object({
    name: text("Scent name", 120).optional(),
    productIds: z.array(text("Product", 20)).max(200).optional(),
    active: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, "Nothing to change.");

/** Many scent names for one or more products, submitted together. */
export const bulkScentsInput = z.object({
  productIds: z
    .array(text("Product", 20))
    .min(1, "Pick at least one product.")
    .max(200),
  names: z
    .array(z.string().max(120, "Scent name is too long."))
    .min(1, "Enter at least one scent name.")
    .max(100, "You can attach at most 100 scents at once.")
    .transform((raw) => {
      const seen = new Set<string>();
      const names: string[] = [];
      for (const item of raw) {
        const name = item.trim().replace(/\s+/g, " ");
        if (!name) continue;
        const key = name.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        names.push(name);
      }
      return names;
    })
    .pipe(z.array(text("Scent name", 120)).min(1, "Enter at least one scent name.")),
});

async function productNamesOf(db: Db, ids: string[]) {
  if (!ids.length) return new Map<string, string>();
  const rows = await query<{ id: string; name: string }>(
    db,
    "SELECT id, name FROM products WHERE id IN (?)",
    [ids],
  );
  return new Map(rows.map((row) => [row.id, row.name]));
}

async function linksOf(db: Db, scentIds: string[]) {
  if (!scentIds.length) return new Map<string, string[]>();
  const rows = await query<{ scent_id: string; product_id: string }>(
    db,
    "SELECT scent_id, product_id FROM product_scents WHERE scent_id IN (?) ORDER BY product_id",
    [scentIds],
  );
  const map = new Map<string, string[]>();
  for (const row of rows) {
    const list = map.get(row.scent_id) ?? [];
    list.push(row.product_id);
    map.set(row.scent_id, list);
  }
  return map;
}

async function scentView(db: Db, row: ScentRow): Promise<ScentView> {
  const links = await linksOf(db, [row.id]);
  const productIds = links.get(row.id) ?? [];
  const names = await productNamesOf(db, productIds);
  return {
    id: row.id,
    name: row.name,
    active: Boolean(row.active),
    productIds,
    productNames: productIds.map((id) => names.get(id) ?? id),
  };
}

export async function listScents(includeInactive = false) {
  const rows = await query<ScentRow>(
    pool,
    includeInactive
      ? "SELECT * FROM scents ORDER BY name"
      : "SELECT * FROM scents WHERE active = 1 ORDER BY name",
  );
  const links = await linksOf(
    pool,
    rows.map((row) => row.id),
  );
  const productIds = [...new Set([...links.values()].flat())];
  const names = await productNamesOf(pool, productIds);
  return {
    items: rows.map((row) => {
      const ids = links.get(row.id) ?? [];
      return {
        id: row.id,
        name: row.name,
        active: Boolean(row.active),
        productIds: ids,
        productNames: ids.map((id) => names.get(id) ?? id),
      } satisfies ScentView;
    }),
  };
}

export async function getScent(id: string) {
  const row = await queryOne<ScentRow>(pool, "SELECT * FROM scents WHERE id = ?", [id]);
  if (!row) throw notFound("No scent with that id.");
  return scentView(pool, row);
}

/** Scents linked to one product — what the cart offers under that line. */
export async function scentsForProduct(productId: string) {
  const product = await queryOne<{ id: string }>(
    pool,
    "SELECT id FROM products WHERE id = ? AND active = 1",
    [productId],
  );
  if (!product) throw notFound("No product with that id.");
  const rows = await query<{ id: string; name: string }>(
    pool,
    `SELECT s.id, s.name
       FROM product_scents ps
       JOIN scents s ON s.id = ps.scent_id
      WHERE ps.product_id = ? AND s.active = 1
      ORDER BY s.name`,
    [productId],
  );
  return { items: rows };
}

/** All product → scent links, for the cart to attach mini text without N+1 calls. */
export async function scentsByProduct() {
  const rows = await query<{ product_id: string; id: string; name: string }>(
    pool,
    `SELECT ps.product_id, s.id, s.name
       FROM product_scents ps
       JOIN scents s ON s.id = ps.scent_id
      WHERE s.active = 1
      ORDER BY ps.product_id, s.name`,
  );
  const map: Record<string, { id: string; name: string }[]> = {};
  for (const row of rows) {
    const list = map[row.product_id] ?? [];
    list.push({ id: row.id, name: row.name });
    map[row.product_id] = list;
  }
  return { byProduct: map };
}

async function replaceProductLinks(conn: Db, scentId: string, productIds: string[]) {
  const unique = [...new Set(productIds)];
  for (const productId of unique) {
    const product = await queryOne<{ id: string; active: number }>(
      conn,
      "SELECT id, active FROM products WHERE id = ? FOR UPDATE",
      [productId],
    );
    if (!product || !product.active)
      throw notFound(`Product ${productId} is not available.`);
  }
  await run(conn, "DELETE FROM product_scents WHERE scent_id = ?", [scentId]);
  for (const productId of unique) {
    await run(conn, "INSERT INTO product_scents (product_id, scent_id) VALUES (?, ?)", [
      productId,
      scentId,
    ]);
  }
}

export async function createScent(
  actor: Actor & { role: Role },
  input: z.output<typeof scentInput>,
) {
  if (!canManageScents(actor.role))
    throw forbidden("Only the owner, a manager, or stock can manage scents.");
  return withTransaction(async (conn) => {
    const name = input.name.trim();
    const taken = await queryOne<{ id: string }>(
      conn,
      "SELECT id FROM scents WHERE name = ? FOR UPDATE",
      [name],
    );
    if (taken) throw conflict("A scent with that name already exists.");
    const id = await nextCode(conn, "SCT-", 4);
    await run(conn, "INSERT INTO scents (id, name, active) VALUES (?, ?, ?)", [
      id,
      name,
      input.active ? 1 : 0,
    ]);
    await replaceProductLinks(conn, id, input.productIds);
    await logAudit(conn, actor, {
      area: "Catalogue",
      action: "Scent created",
      detail: `${id} · ${name} · ${input.productIds.length} product(s)`,
    });
    const row = await queryOne<ScentRow>(conn, "SELECT * FROM scents WHERE id = ?", [id]);
    return scentView(conn, row!);
  });
}

/**
 * Attach many scents to one product in a single submit.
 * Existing scent names are reused and only the product link is added.
 */
export async function attachScentsToProduct(
  actor: Actor & { role: Role },
  input: z.output<typeof bulkScentsInput>,
) {
  if (!canManageScents(actor.role))
    throw forbidden("Only the owner, a manager, or stock can manage scents.");
  return withTransaction(async (conn) => {
    const productIds = [...new Set(input.productIds)];
    const products: { id: string; name: string }[] = [];
    for (const productId of productIds) {
      const product = await queryOne<{ id: string; name: string; active: number }>(
        conn,
        "SELECT id, name, active FROM products WHERE id = ? FOR UPDATE",
        [productId],
      );
      if (!product || !product.active) throw notFound(`No product with id ${productId}.`);
      products.push({ id: product.id, name: product.name });
    }

    const names = input.names;
    if (!names.length) throw badRequest("Enter at least one scent name.");

    let created = 0;
    let linked = 0;
    const items: ScentView[] = [];
    for (const name of names) {
      let row = await queryOne<ScentRow>(
        conn,
        "SELECT * FROM scents WHERE name = ? FOR UPDATE",
        [name],
      );
      if (!row) {
        const id = await nextCode(conn, "SCT-", 4);
        await run(conn, "INSERT INTO scents (id, name, active) VALUES (?, ?, 1)", [id, name]);
        row = await queryOne<ScentRow>(conn, "SELECT * FROM scents WHERE id = ?", [id]);
        created += 1;
      }
      const scentId = row!.id;
      for (const product of products) {
        const already = await queryOne<{ n: number }>(
          conn,
          "SELECT COUNT(*) AS n FROM product_scents WHERE product_id = ? AND scent_id = ?",
          [product.id, scentId],
        );
        if (!Number(already?.n)) {
          await run(conn, "INSERT INTO product_scents (product_id, scent_id) VALUES (?, ?)", [
            product.id,
            scentId,
          ]);
          linked += 1;
        }
      }
      items.push(await scentView(conn, row!));
    }
    await logAudit(conn, actor, {
      area: "Catalogue",
      action: "Scents attached to products",
      detail: `${products.map((p) => p.id).join(", ")} · ${names.length} scent(s) · ${created} new · ${linked} linked`,
    });
    return {
      productIds: products.map((p) => p.id),
      productNames: products.map((p) => p.name),
      created,
      linked,
      items,
    };
  });
}

export async function deleteScent(actor: Actor & { role: Role }, id: string) {
  if (!canManageScents(actor.role))
    throw forbidden("Only the owner, a manager, or stock can manage scents.");
  return withTransaction(async (conn) => {
    const row = await queryOne<ScentRow>(
      conn,
      "SELECT * FROM scents WHERE id = ? FOR UPDATE",
      [id],
    );
    if (!row) throw notFound("No scent with that id.");
    await run(conn, "UPDATE sale_line_scents SET scent_id = NULL WHERE scent_id = ?", [id]);
    await run(conn, "DELETE FROM product_scents WHERE scent_id = ?", [id]);
    await run(conn, "DELETE FROM scents WHERE id = ?", [id]);
    await logAudit(conn, actor, {
      area: "Catalogue",
      action: "Scent deleted",
      detail: `${id} · ${row.name}`,
    });
    return { id, name: row.name };
  });
}

export async function updateScent(
  actor: Actor & { role: Role },
  id: string,
  input: z.output<typeof updateScentInput>,
) {
  if (!canManageScents(actor.role))
    throw forbidden("Only the owner, a manager, or stock can manage scents.");
  return withTransaction(async (conn) => {
    const row = await queryOne<ScentRow>(
      conn,
      "SELECT * FROM scents WHERE id = ? FOR UPDATE",
      [id],
    );
    if (!row) throw notFound("No scent with that id.");
    if (input.name !== undefined) {
      const name = input.name.trim();
      const taken = await queryOne<{ id: string }>(
        conn,
        "SELECT id FROM scents WHERE name = ? AND id <> ? FOR UPDATE",
        [name, id],
      );
      if (taken) throw conflict("A scent with that name already exists.");
      await run(conn, "UPDATE scents SET name = ? WHERE id = ?", [name, id]);
    }
    if (input.active !== undefined)
      await run(conn, "UPDATE scents SET active = ? WHERE id = ?", [input.active ? 1 : 0, id]);
    if (input.productIds !== undefined) await replaceProductLinks(conn, id, input.productIds);
    await logAudit(conn, actor, {
      area: "Catalogue",
      action: "Scent updated",
      detail: `${id} · ${input.name?.trim() ?? row.name}`,
    });
    const next = await queryOne<ScentRow>(conn, "SELECT * FROM scents WHERE id = ?", [id]);
    return scentView(conn, next!);
  });
}

/** Checks a line's scent mix against the product links. Used when raising an invoice. */
export async function assertScentMix(
  db: Db,
  productId: string,
  lineQty: number,
  mix: { scentId: string; quantity: number }[],
) {
  // Empty mix is allowed: the shop will put any linked scent.
  if (!mix.length) return [] as { scentId: string; name: string; quantity: number }[];
  const total = mix.reduce((sum, item) => sum + item.quantity, 0);
  if (total !== lineQty)
    throw badRequest(
      `Scent quantities must add up to ${lineQty} (you have ${total}).`,
    );
  const allowed = await query<{ id: string; name: string }>(
    db,
    `SELECT s.id, s.name
       FROM product_scents ps
       JOIN scents s ON s.id = ps.scent_id
      WHERE ps.product_id = ? AND s.active = 1`,
    [productId],
  );
  const byId = new Map(allowed.map((row) => [row.id, row.name]));
  const seen = new Set<string>();
  const resolved: { scentId: string; name: string; quantity: number }[] = [];
  for (const item of mix) {
    if (seen.has(item.scentId)) throw badRequest("Each scent can only appear once on a line.");
    seen.add(item.scentId);
    if (item.quantity < 1) throw badRequest("Each scent quantity must be at least 1.");
    const name = byId.get(item.scentId);
    if (!name) throw badRequest(`That scent is not available on this product.`);
    resolved.push({ scentId: item.scentId, name, quantity: item.quantity });
  }
  return resolved;
}

export function scentMixLabel(mix: { name: string; quantity: number }[]) {
  if (!mix.length) return "";
  return mix.map((item) => `${item.name} × ${item.quantity}`).join(" · ");
}
