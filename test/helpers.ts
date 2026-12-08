import request from "supertest";
import { createApp } from "../src/app.js";
import type { Role } from "../src/access.js";
import { config } from "../src/config.js";
import { clearAll } from "../src/db/seed.js";
import { pool, queryOne, run } from "../src/db/pool.js";
import { hashSecret, newToken } from "../src/lib/passwords.js";
import {
  addBatch,
  addSerials,
  moveStock,
} from "../src/modules/stock/service.js";
import { initialsOf } from "../src/modules/staff/service.js";

export const app = createApp();
export const api = () => request(app);

export const TEST_PASSWORD = "test-password-1";
export const TEST_PIN = "1234";

let hashes: Promise<{ password: string; pin: string }> | undefined;
const sharedHashes = () =>
  (hashes ??= Promise.all([
    hashSecret(TEST_PASSWORD),
    hashSecret(TEST_PIN),
  ]).then(([password, pin]) => ({ password, pin })));

/** Empties every table. Only ever runs against the test database. */
export async function resetDb() {
  if (!config.mysql.database.endsWith("_test"))
    throw new Error("Tests must run against the _test database.");
  await clearAll(pool);
}

let counter = 0;

/** Creates an active staff member with a known password and PIN. */
export async function makeStaff(
  role: Role,
  overrides: { username?: string; name?: string; active?: boolean } = {},
) {
  counter += 1;
  const username = overrides.username ?? `${role.replace("_", "")}${counter}`;
  const name = overrides.name ?? `Test ${role} ${counter}`;
  const { password, pin } = await sharedHashes();
  const result = await run(
    pool,
    "INSERT INTO staff (code, name, initials, username, role, pin_hash, password_hash, active) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [
      `T-${counter}`,
      name,
      initialsOf(name),
      username,
      role,
      pin,
      password,
      overrides.active === false ? 0 : 1,
    ],
  );
  return { id: result.insertId, username, name, role };
}

/** A signed-in staff member: the account plus a live session token, without going through login. */
export async function signedIn(
  role: Role,
  overrides: Parameters<typeof makeStaff>[1] = {},
) {
  const staff = await makeStaff(role, overrides);
  const { token, hash } = newToken();
  await run(
    pool,
    "INSERT INTO sessions (staff_id, token_hash, expires_at) VALUES (?, ?, DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 1 HOUR))",
    [staff.id, hash],
  );
  return { ...staff, token, bearer: `Bearer ${token}` };
}

/** Opens a till directly in the database, so cash sales and refunds have a drawer to use. */
export async function openTillRow(opening = 0, cashier = "Till cashier") {
  await run(
    pool,
    "INSERT INTO tills (id, cashier, opening, opened_by) VALUES ('TIL-0001', ?, ?, 'Test')",
    [cashier, opening],
  );
  return "TIL-0001";
}

/** Inserts a product directly, with its opening stock, batch and serial numbers. */
export async function makeProduct(
  input: {
    id?: string;
    name?: string;
    category?: string;
    price?: number;
    cost?: number;
    stock?: number;
    tracked?: boolean;
  } = {},
) {
  counter += 1;
  const id = input.id ?? `PRD-T${counter}`;
  const name = input.name ?? `Test product ${counter}`;
  const stock = input.stock ?? 0;
  const tracked = input.tracked ?? false;
  const price = input.price ?? 100;
  const cost = input.cost ?? 60;
  await run(
    pool,
    "INSERT INTO products (id, name, category, price, wholesale_price, cost, serial_tracked) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [
      id,
      name,
      input.category ?? "Smartphones",
      price,
      price,
      cost,
      tracked ? 1 : 0,
    ],
  );
  const conn = await pool.getConnection();
  try {
    if (stock > 0) {
      const batchId = await addBatch(conn, {
        productId: id,
        productName: name,
        source: "Opening balance",
        receivedOn: "2026-11-01",
        quantity: stock,
        unitCost: input.cost ?? 60,
      });
      if (tracked)
        await addSerials(
          conn,
          id,
          batchId,
          Array.from({ length: stock }, (_, i) => `${id}-S${i + 1}`),
        );
      await moveStock(conn, id, stock, {
        kind: "Opening balance",
        reference: "Opening balance",
        by: "Test",
      });
    }
  } finally {
    conn.release();
  }
  return { id, name };
}

export async function makeSupplier(name = `Supplier ${++counter}`) {
  const id = `SUP-T${counter}`;
  await run(pool, "INSERT INTO suppliers (id, name) VALUES (?, ?)", [id, name]);
  return { id, name };
}

export const stockOf = async (productId: string) =>
  Number(
    (
      await queryOne<{ stock: number }>(
        pool,
        "SELECT stock FROM products WHERE id = ?",
        [productId],
      )
    )?.stock,
  );

export async function auditActions() {
  const rows = await pool.query("SELECT action FROM audit_log ORDER BY id");
  return (rows[0] as { action: string }[]).map((row) => row.action);
}
