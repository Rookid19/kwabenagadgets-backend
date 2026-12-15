import type { Role } from "../../access.js";
import { pool, query, queryOne, run, withTransaction } from "../../db/pool.js";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors.js";
import { money } from "../../lib/money.js";
import { logAudit, type Actor } from "../audit/service.js";
import { initialsOf } from "../staff/service.js";

/** Packed orders a rider can take. Packed means the packer ticked it; the check can come later. */
const openStatuses = ["Packed", "Ready for rider"] as const;

export type DeliveryView = {
  id: string;
  customer: string;
  initials: string;
  product: string;
  items: { name: string; quantity: number }[];
  channel: "WhatsApp";
  status: string;
  payment: "Pending" | "Paid" | "Credit";
  amount: number;
  location: string;
  cashOnDelivery: boolean;
  /** Staff who raised the phone invoice. */
  placedBy: string | null;
  rider: string | null;
  packedBy: string | null;
  checked: boolean;
  bags: number;
  createdAt: string;
};

type Row = {
  id: string;
  customer_name: string;
  status: string;
  payment: "Pending" | "Paid" | "Credit";
  charged: number;
  delivery_location: string | null;
  cash_on_delivery: number;
  issued_by: string | null;
  rider: string | null;
  created_at: Date;
  packer: string | null;
  stage: string | null;
  bags: number | null;
};

const WITHIN_ACCRA = /^Within Accra\b/;

async function viewsOf(rows: Row[]): Promise<DeliveryView[]> {
  const ids = rows.map((row) => row.id);
  const lineRows = ids.length
    ? await query<{ sale_id: string; name: string; quantity: number }>(
        pool,
        "SELECT sale_id, name, quantity FROM sale_lines WHERE sale_id IN (?) AND name <> 'Delivery' ORDER BY sale_id, line_no",
        [ids],
      )
    : [];
  const items = new Map<string, { name: string; quantity: number }[]>();
  for (const line of lineRows)
    items.set(line.sale_id, [
      ...(items.get(line.sale_id) ?? []),
      { name: line.name, quantity: line.quantity },
    ]);
  return rows.map((row) => {
    const list = items.get(row.id) ?? [];
    return {
      id: row.id,
      customer: row.customer_name,
      initials: initialsOf(row.customer_name),
      product: list.map((item) => `${item.name}${item.quantity > 1 ? ` × ${item.quantity}` : ""}`).join(", "),
      items: list,
      channel: "WhatsApp" as const,
      status: row.status,
      payment: row.payment,
      amount: row.charged,
      location: row.delivery_location ?? "",
      cashOnDelivery: Boolean(row.cash_on_delivery),
      placedBy: row.issued_by,
      rider: row.rider,
      packedBy: row.packer,
      checked: row.stage === "Verified",
      bags: row.bags ?? 0,
      createdAt: row.created_at.toISOString(),
    };
  });
}

const select = `SELECT s.id, s.customer_name, s.status, s.payment, s.charged, s.delivery_location,
       s.cash_on_delivery, s.issued_by, s.rider, s.created_at, j.packer, j.stage, j.bags
  FROM sales s
  LEFT JOIN sale_pack_jobs j ON j.sale_id = s.id
 WHERE s.channel = 'WhatsApp'
   AND s.delivery_location LIKE 'Within Accra%'`;

/** Every packed Within Accra order that has not gone out yet, with who has it. Oldest first. */
export async function listDeliveries(): Promise<DeliveryView[]> {
  const rows = await query<Row>(
    pool,
    `${select} AND s.status IN (?) ORDER BY s.created_at ASC, s.id ASC`,
    [[...openStatuses]],
  );
  return viewsOf(rows);
}

async function readOne(id: string) {
  const [view] = await viewsOf(await query<Row>(pool, `${select} AND s.id = ?`, [id]));
  if (!view) throw notFound("No Within Accra order with that id.");
  return view;
}

/** A rider takes a packed order. The first rider wins; the rest are told it is taken. */
export async function claimDelivery(actor: Actor & { role: Role }, id: string) {
  if (actor.role !== "rider")
    throw forbidden("Only a rider takes an order for delivery.");
  await withTransaction(async (conn) => {
    const row = await queryOne<{
      status: string;
      channel: string;
      delivery_location: string | null;
      rider: string | null;
      charged: number;
    }>(conn, "SELECT status, channel, delivery_location, rider, charged FROM sales WHERE id = ? FOR UPDATE", [id]);
    if (!row) throw notFound("No invoice with that id.");
    if (row.channel !== "WhatsApp" || !WITHIN_ACCRA.test(row.delivery_location ?? ""))
      throw badRequest("Riders take Within Accra orders.");
    if (!(openStatuses as readonly string[]).includes(row.status))
      throw badRequest("This order is not packed yet.");
    if (row.rider) {
      if (row.rider === actor.name) return;
      throw conflict(`${row.rider} has already taken this order.`);
    }
    await run(
      conn,
      "UPDATE sales SET rider = ?, rider_claimed_at = UTC_TIMESTAMP() WHERE id = ? AND rider IS NULL",
      [actor.name, id],
    );
    await logAudit(conn, actor, {
      area: "Fulfilment",
      action: "Rider took delivery",
      detail: `${id} · ${money(row.charged)} · ${actor.name}`,
    });
  });
  return readOne(id);
}

/** The rider who took it hands it back to the pool. A manager or the owner can do it for them. */
export async function releaseDelivery(actor: Actor & { role: Role }, id: string) {
  await withTransaction(async (conn) => {
    const row = await queryOne<{ status: string; rider: string | null }>(
      conn,
      "SELECT status, rider FROM sales WHERE id = ? FOR UPDATE",
      [id],
    );
    if (!row) throw notFound("No invoice with that id.");
    if (!row.rider) return;
    const boss = actor.role === "manager" || actor.role === "owner" || actor.role === "super_admin";
    if (row.rider !== actor.name && !boss)
      throw forbidden("Only the rider who took this order can give it back.");
    if (!(openStatuses as readonly string[]).includes(row.status))
      throw badRequest("This order has already gone out.");
    await run(conn, "UPDATE sales SET rider = NULL, rider_claimed_at = NULL WHERE id = ?", [id]);
    await logAudit(conn, actor, {
      area: "Fulfilment",
      action: "Rider gave delivery back",
      detail: `${id} · ${row.rider} · back on the list`,
    });
  });
  return readOne(id);
}
