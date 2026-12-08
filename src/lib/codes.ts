import { queryOne, run, type Db } from "../db/pool.js";

/**
 * Hands out the next running code for a prefix, such as PRD-007 or PO-0090.
 * The counter row is updated atomically, so two requests can never receive the same code.
 */
export async function nextCode(db: Db, prefix: string, width: number) {
  await run(
    db,
    "INSERT INTO counters (prefix, value) VALUES (?, LAST_INSERT_ID(1)) ON DUPLICATE KEY UPDATE value = LAST_INSERT_ID(value + 1)",
    [prefix],
  );
  const row = await queryOne<{ n: number }>(db, "SELECT LAST_INSERT_ID() AS n");
  return formatCode(prefix, Number(row?.n ?? 1), width);
}

export const formatCode = (prefix: string, n: number, width: number) =>
  `${prefix}${String(n).padStart(width, "0")}`;

/** Makes sure the counter is at least this number. Used by the seed script. */
export async function raiseCounter(db: Db, prefix: string, value: number) {
  await run(
    db,
    "INSERT INTO counters (prefix, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = GREATEST(value, VALUES(value))",
    [prefix, value],
  );
}
