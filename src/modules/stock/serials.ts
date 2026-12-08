import type { PoolConnection } from "mysql2/promise";
import { query, run } from "../../db/pool.js";
import { conflict } from "../../lib/errors.js";

/**
 * Serial numbers for phones and headphones. Every unit on the shelf of a tracked product has a row.
 * Stock moves carry their serials with them, so the shop can say which unit went to which order.
 * Mirrors `mock-serials.ts` in the admin app.
 */

export const serialStatuses = ["In stock", "Reserved", "Sold", "Written off"] as const;
export type SerialStatus = (typeof serialStatuses)[number];

/** Units that come back from a customer or an order go back to stock and clear their link. */
export const releaseKinds = new Set(["Return", "Released", "Exchange", "Order changed"]);

/** Units that leave the shelf take a serial, and that serial is marked with this status. */
export const takeStatus: Record<string, SerialStatus> = {
  Sale: "Sold",
  Exchange: "Sold",
  Reserved: "Reserved",
  "Taken for packing": "Reserved",
  "Order changed": "Reserved",
  Adjustment: "Written off",
};

type Product = { id: string; name: string };

/**
 * Moves the serial records to match a stock change on a serial-tracked product.
 * Throws when the register cannot cover the move, so stock and serials never drift apart.
 */
export async function applySerialMove(
  conn: PoolConnection,
  product: Product,
  change: number,
  kind: string,
  reference: string,
) {
  if (change > 0 && releaseKinds.has(kind)) {
    const linked = await query<{ serial: string }>(
      conn,
      `SELECT serial FROM serial_units
        WHERE product_id = ? AND reference = ? AND status IN ('Reserved', 'Sold')
        ORDER BY serial DESC LIMIT ? FOR UPDATE`,
      [product.id, reference, change],
    );
    if (linked.length < change)
      throw conflict(
        `${product.name} cannot go back to stock: only ${linked.length} of ${change} serial numbers are linked to ${reference}.`,
      );
    await run(conn, "UPDATE serial_units SET status = 'In stock', reference = '' WHERE serial IN (?)", [
      linked.map((unit) => unit.serial),
    ]);
    return;
  }
  const status = takeStatus[kind];
  if (change < 0 && status) {
    const need = -change;
    const free = await query<{ serial: string }>(
      conn,
      `SELECT serial FROM serial_units
        WHERE product_id = ? AND status = 'In stock' ORDER BY serial LIMIT ? FOR UPDATE`,
      [product.id, need],
    );
    if (free.length < need)
      throw conflict(
        `${product.name} needs ${need} serial numbers in stock, but only ${free.length} are recorded.`,
      );
    await run(conn, "UPDATE serial_units SET status = ?, reference = ? WHERE serial IN (?)", [
      status,
      reference,
      free.map((unit) => unit.serial),
    ]);
  }
}

/** Splits what someone typed or scanned into serial numbers. One per line, comma or space. */
export function parseSerials(text: string) {
  return text
    .split(/[\s,]+/)
    .map((item) => item.trim().toUpperCase())
    .filter(Boolean);
}

/** Cleans a list of serial numbers: trimmed, upper case, no blanks. */
export const cleanSerials = (list: string[]) =>
  list.map((item) => item.trim().toUpperCase()).filter(Boolean);

/** Checks a list for repeats and for serials already on record. Returns the cleaned list. */
export async function assertFreshSerials(conn: PoolConnection, list: string[]) {
  const cleaned = cleanSerials(list);
  const repeated = cleaned.find((serial, index) => cleaned.indexOf(serial) !== index);
  if (repeated) throw conflict(`Serial ${repeated} appears twice in the list.`);
  if (cleaned.length) {
    const known = await query<{ serial: string }>(
      conn,
      "SELECT serial FROM serial_units WHERE serial IN (?) FOR UPDATE",
      [cleaned],
    );
    if (known[0]) throw conflict(`Serial ${known[0].serial} is already on record. Check the box and the list.`);
  }
  return cleaned;
}
