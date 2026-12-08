import { z } from "zod";
import { canApproveCredit, type Role } from "../../access.js";
import { pool, query, queryOne, run, withTransaction, type Db } from "../../db/pool.js";
import { nextCode } from "../../lib/codes.js";
import { badRequest, conflict, forbidden, notFound } from "../../lib/errors.js";
import { money, round2 } from "../../lib/money.js";
import { amount, optionalText, pageQuery, text } from "../../lib/validate.js";
import { initialsOf } from "../staff/service.js";
import { logAudit, type Actor } from "../audit/service.js";

type CustomerRow = {
  id: string;
  name: string;
  initials: string;
  email: string;
  phone: string;
  type: "Retail" | "Wholesale";
  credit_limit: number;
  balance: number;
  orders_count: number;
  total_spent: number;
  active: number;
};

/** Credit limits are only for managers, the owner, and the super admin. */
export const customerView = (row: CustomerRow, role: Role) => ({
  id: row.id,
  name: row.name,
  initials: row.initials,
  email: row.email,
  phone: row.phone,
  type: row.type,
  ...(canApproveCredit(role) ? { creditLimit: row.credit_limit } : {}),
  balance: row.balance,
  orders: row.orders_count,
  spent: row.total_spent,
  active: Boolean(row.active),
});

export const customerQuery = pageQuery.extend({
  q: z.string().trim().min(1).max(100).optional(),
  type: z.enum(["Retail", "Wholesale"]).optional(),
  owing: z.enum(["true", "false"]).optional(),
});

export async function listCustomers(filter: z.output<typeof customerQuery>, role: Role) {
  const where = ["active = 1"];
  const params: unknown[] = [];
  if (filter.q) {
    const like = `%${filter.q.replace(/[%_\\]/g, "\\$&")}%`;
    where.push("(name LIKE ? OR email LIKE ? OR phone LIKE ? OR id LIKE ?)");
    params.push(like, like, like, like);
  }
  if (filter.type) (where.push("type = ?"), params.push(filter.type));
  if (filter.owing === "true") where.push("balance > 0");
  const clause = `WHERE ${where.join(" AND ")}`;
  const rows = await query<CustomerRow>(pool, `SELECT * FROM customers ${clause} ORDER BY name LIMIT ? OFFSET ?`, [
    ...params,
    filter.limit,
    filter.offset,
  ]);
  const total = await queryOne<{ n: number }>(pool, `SELECT COUNT(*) AS n FROM customers ${clause}`, params);
  return { total: Number(total?.n ?? 0), items: rows.map((row) => customerView(row, role)) };
}

export async function getCustomer(id: string, role: Role, db: Db = pool) {
  const row = await queryOne<CustomerRow>(db, "SELECT * FROM customers WHERE id = ?", [id]);
  if (!row) throw notFound("No customer with that id.");
  return customerView(row, role);
}

const emailField = z.union([z.literal(""), z.string().trim().email("That email address does not look right.").max(160)]);

export const createCustomerInput = z.object({
  name: text("Customer name", 160),
  email: emailField.default(""),
  phone: optionalText(40).default(""),
  type: z.enum(["Retail", "Wholesale"]).default("Retail"),
  creditLimit: amount("Credit limit").default(0),
});

export async function createCustomer(actor: Actor & { role: Role }, input: z.output<typeof createCustomerInput>) {
  if (input.creditLimit > 0) {
    if (!canApproveCredit(actor.role)) throw forbidden("Only a manager, the owner, or the super admin sets credit limits.");
    if (input.type !== "Wholesale") throw badRequest("Only wholesale buyers have a credit limit.");
  }
  return withTransaction(async (conn) => {
    const id = await nextCode(conn, "CUS-", 4);
    await run(
      conn,
      "INSERT INTO customers (id, name, initials, email, phone, type, credit_limit) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [id, input.name, initialsOf(input.name), input.email, input.phone, input.type, round2(input.creditLimit)],
    );
    await logAudit(conn, actor, {
      area: "Customers",
      action: "Customer added",
      detail: `${input.name} · ${input.type}`,
    });
    return getCustomer(id, actor.role, conn);
  });
}

export const updateCustomerInput = z
  .object({
    name: text("Customer name", 160),
    email: emailField,
    phone: optionalText(40),
    type: z.enum(["Retail", "Wholesale"]),
    active: z.boolean(),
  })
  .partial()
  .refine((value) => Object.keys(value).length > 0, "Nothing to change.");

export async function updateCustomer(actor: Actor & { role: Role }, id: string, input: z.output<typeof updateCustomerInput>) {
  return withTransaction(async (conn) => {
    const before = await queryOne<CustomerRow>(conn, "SELECT * FROM customers WHERE id = ? FOR UPDATE", [id]);
    if (!before) throw notFound("No customer with that id.");
    const type = input.type ?? before.type;
    if (type === "Retail" && before.credit_limit > 0)
      throw conflict("Remove this buyer's credit limit before making them a retail customer.");
    const name = input.name ?? before.name;
    const active = input.active ?? Boolean(before.active);
    if (!active && before.balance > 0)
      throw conflict(`${before.name} still owes ${money(before.balance)}. Settle it before closing the account.`);
    await run(
      conn,
      "UPDATE customers SET name = ?, initials = ?, email = ?, phone = ?, type = ?, active = ? WHERE id = ?",
      [name, initialsOf(name), input.email ?? before.email, input.phone ?? before.phone, type, active ? 1 : 0, id],
    );
    await logAudit(conn, actor, { area: "Customers", action: "Customer changed", detail: before.name });
    return getCustomer(id, actor.role, conn);
  });
}

export const creditLimitInput = z.object({ limit: amount("The credit limit") });

/** Only managers and above, only wholesale buyers, and never below what they already owe. */
export async function setCreditLimit(actor: Actor & { role: Role }, id: string, limit: number) {
  if (!canApproveCredit(actor.role))
    throw forbidden("Only a manager, the owner, or the super admin changes credit limits.");
  return withTransaction(async (conn) => {
    const customer = await queryOne<CustomerRow>(conn, "SELECT * FROM customers WHERE id = ? FOR UPDATE", [id]);
    if (!customer) throw notFound("No customer with that id.");
    if (customer.type !== "Wholesale") throw badRequest("Only wholesale buyers have a credit limit.");
    const next = round2(limit);
    if (next < customer.balance)
      throw badRequest(`${customer.name} still owes ${money(customer.balance)}. Set a limit at or above that.`);
    await run(conn, "UPDATE customers SET credit_limit = ? WHERE id = ?", [next, id]);
    await logAudit(conn, actor, {
      area: "Customers",
      action: "Credit limit changed",
      detail: `${customer.name} · ${money(customer.credit_limit)} → ${money(next)}`,
      level: "Sensitive",
    });
    return getCustomer(id, actor.role, conn);
  });
}
