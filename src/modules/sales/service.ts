import { z } from "zod";
import { canAccess, canApproveCredit, type Role } from "../../access.js";
import {
  pool,
  query,
  queryOne,
  run,
  withTransaction,
  type Db,
} from "../../db/pool.js";
import { nextCode } from "../../lib/codes.js";
import {
  badRequest,
  conflict,
  forbidden,
  needsApproval,
  notFound,
} from "../../lib/errors.js";
import { money, round2 } from "../../lib/money.js";
import {
  amount,
  optionalText,
  pageQuery,
  text,
  wholeNumber,
} from "../../lib/validate.js";
import { logAudit, type Actor } from "../audit/service.js";
import { initialsOf } from "../staff/service.js";
import { moveStock } from "../stock/service.js";
import { postWalletMovement } from "../accounts/service.js";
import { lockComboForSale } from "../combos/service.js";
import { recordTillMovement, requireOpenTill } from "../tills/service.js";

const packLabel = (units: number) => (units === 1 ? "Each" : `Pack of ${units}`);

/** Packs the counter offers. Retail and wholesale both sell by the unit for now. */
function packsFor(_productId: string, _channel: "Retail" | "Wholesale") {
  return [1];
}

const payMethods = ["Cash", "MoMo", "Card", "Credit"] as const;

export const saleInput = z.object({
  channel: z.enum(["Retail", "Wholesale"], {
    error: "Choose retail or wholesale.",
  }),
  customerId: text("Customer", 20).optional(),
  lines: z
    .array(
      z
        .object({
          productId: text("Choose a product.", 20).optional(),
          comboId: text("Choose a combo.", 20).optional(),
          quantity: wholeNumber("Quantity")
            .min(1, "Enter a whole quantity of 1 or more.")
            .max(10000),
          unitsEach: wholeNumber("Pack size").min(1).max(100).default(1),
          price: amount("Price"),
          free: z.boolean().default(false),
        })
        .refine(
          (line) => Boolean(line.productId) !== Boolean(line.comboId),
          "Each line must be either a product or a combo.",
        ),
    )
    .min(1, "Add at least one item.")
    .max(50, "A sale can have at most 50 lines."),
  finalAmount: amount("Final amount").nullable().optional(),
  payments: z
    .array(
      z.object({
        method: z.enum(payMethods, { error: "Choose how this part was paid." }),
        amount: amount("Payment").refine(
          (value) => value > 0,
          "Each payment needs an amount above zero.",
        ),
      }),
    )
    .max(6)
    .default([]),
  note: optionalText(300).default(""),
  approved: z.boolean().default(false),
});

type SaleInput = z.output<typeof saleInput>;

type CustomerLock = {
  id: string;
  name: string;
  type: "Retail" | "Wholesale";
  credit_limit: number;
  balance: number;
  active: number;
};

type ProductLock = {
  id: string;
  name: string;
  price: number | null;
  wholesale_price: number | null;
  cost: number | null;
  stock: number;
  active: number;
};

type PreparedLine = {
  productId: string | null;
  comboId: string | null;
  name: string;
  quantity: number;
  unitsEach: number;
  listPrice: number;
  price: number;
  unitCost: number;
  free: boolean;
  /** Units to take from each product when this line is a combo. */
  take: { productId: string; units: number }[];
};

const lineCharged = (line: PreparedLine) =>
  line.free ? 0 : round2(line.price * line.quantity);
const lineExpected = (line: PreparedLine) =>
  round2(line.listPrice * line.quantity);

export type SaleView = {
  id: string;
  invoiceId: string;
  customerId: string | null;
  customer: string;
  initials: string;
  channel: "Retail" | "Wholesale";
  status: "Delivered" | "Processing" | "Returned";
  payment: "Paid" | "Credit";
  charged: number;
  finalAmount: number | null;
  note: string;
  issuedBy: string;
  createdAt: string;
  lines: {
    itemId: string;
    name: string;
    quantity: number;
    unitsEach: number;
    listPrice: number;
    price: number;
    unitCost: number;
    free: boolean;
  }[];
  payments: { method: (typeof payMethods)[number]; amount: number }[];
  stock: { id: string; stock: number; sold: number }[];
  buyer: {
    id: string;
    name: string;
    balance: number;
    orders: number;
    spent: number;
  } | null;
};

type SaleRow = {
  id: string;
  customer_id: string | null;
  customer_name: string;
  channel: "Retail" | "Wholesale";
  status: "Delivered" | "Processing" | "Returned";
  payment: "Paid" | "Credit";
  charged: number;
  final_amount: number | null;
  note: string;
  issued_by: string;
  created_at: Date;
};

const invoiceIdFor = (saleId: string) => `INV-${saleId.replace(/^CD-/, "")}`;

function saleView(
  row: SaleRow,
  lines: SaleView["lines"],
  payments: SaleView["payments"],
  stock: SaleView["stock"],
  buyer: SaleView["buyer"],
): SaleView {
  return {
    id: row.id,
    invoiceId: invoiceIdFor(row.id),
    customerId: row.customer_id,
    customer: row.customer_name,
    initials: initialsOf(row.customer_name),
    channel: row.channel,
    status: row.status,
    payment: row.payment,
    charged: row.charged,
    finalAmount: row.final_amount,
    note: row.note,
    issuedBy: row.issued_by,
    createdAt: row.created_at.toISOString(),
    lines,
    payments,
    stock,
    buyer,
  };
}

async function readSale(db: Db, id: string): Promise<SaleView> {
  const row = await queryOne<SaleRow>(db, "SELECT * FROM sales WHERE id = ?", [
    id,
  ]);
  if (!row) throw notFound("No sale with that id.");
  const lineRows = await query<{
    product_id: string | null;
    combo_id: string | null;
    name: string;
    quantity: number;
    units_each: number;
    list_price: number;
    price: number;
    unit_cost: number;
    free: number;
  }>(
    db,
    `SELECT product_id, combo_id, name, quantity, units_each, list_price, price, unit_cost, free
       FROM sale_lines WHERE sale_id = ? ORDER BY line_no`,
    [id],
  );
  const payments = await query<{
    method: SaleView["payments"][number]["method"];
    amount: number;
  }>(
    db,
    "SELECT method, amount FROM sale_payments WHERE sale_id = ? ORDER BY id",
    [id],
  );
  const productIds = [
    ...new Set(lineRows.map((line) => line.product_id).filter(Boolean)),
  ] as string[];
  const stock = productIds.length
    ? await query<{ id: string; stock: number; sold: number }>(
        db,
        "SELECT id, stock, sold FROM products WHERE id IN (?)",
        [productIds],
      )
    : [];
  const buyer = row.customer_id
    ? await queryOne<{
        id: string;
        name: string;
        balance: number;
        orders_count: number;
        total_spent: number;
      }>(
        db,
        "SELECT id, name, balance, orders_count, total_spent FROM customers WHERE id = ?",
        [row.customer_id],
      )
    : null;
  return saleView(
    row,
    lineRows.map((line) => ({
      itemId: line.product_id ?? line.combo_id ?? "",
      name: line.name,
      quantity: line.quantity,
      unitsEach: line.units_each,
      listPrice: line.list_price,
      price: line.price,
      unitCost: round2(line.unit_cost * line.units_each),
      free: Boolean(line.free),
    })),
    payments,
    stock,
    buyer
      ? {
          id: buyer.id,
          name: buyer.name,
          balance: buyer.balance,
          orders: buyer.orders_count,
          spent: buyer.total_spent,
        }
      : null,
  );
}

export const saleQuery = pageQuery;

export async function listSales(filter: z.output<typeof saleQuery>) {
  const rows = await query<SaleRow>(
    pool,
    "SELECT * FROM sales ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?",
    [filter.limit, filter.offset],
  );
  const total = await queryOne<{ n: number }>(
    pool,
    "SELECT COUNT(*) AS n FROM sales",
  );
  const ids = rows.map((row) => row.id);
  const lineRows = ids.length
    ? await query<{
        sale_id: string;
        name: string;
        quantity: number;
        free: number;
      }>(
        pool,
        "SELECT sale_id, name, quantity, free FROM sale_lines WHERE sale_id IN (?) ORDER BY sale_id, line_no",
        [ids],
      )
    : [];
  const labels = new Map<string, string>();
  for (const line of lineRows) {
    const text = `${line.name}${line.quantity > 1 ? ` × ${line.quantity}` : ""}${line.free ? " (free)" : ""}`;
    labels.set(
      line.sale_id,
      labels.has(line.sale_id) ? `${labels.get(line.sale_id)}, ${text}` : text,
    );
  }
  return {
    total: Number(total?.n ?? 0),
    items: rows.map((row) => ({
      id: row.id,
      invoiceId: invoiceIdFor(row.id),
      customer: row.customer_name,
      initials: initialsOf(row.customer_name),
      product: labels.get(row.id) ?? "",
      channel: row.channel,
      status: row.status,
      payment: row.payment,
      charged: row.charged,
      issuedBy: row.issued_by,
      createdAt: row.created_at.toISOString(),
    })),
  };
}

/**
 * Puts a whole sale back. The shelf count, the serial numbers and any credit on the
 * customer's account all reverse together. A second return is refused.
 */
export async function returnSale(actor: Actor & { role: Role }, id: string) {
  return withTransaction(async (conn) => {
    const row = await queryOne<SaleRow>(
      conn,
      "SELECT * FROM sales WHERE id = ? FOR UPDATE",
      [id],
    );
    if (!row) throw notFound("No sale with that id.");
    const screen =
      row.channel === "Retail" ? "retail-sales" : "wholesale-sales";
    if (!canAccess(actor.role, screen))
      throw forbidden(
        `Your role cannot return a ${row.channel.toLowerCase()} sale.`,
      );
    if (row.status === "Returned")
      throw conflict("This sale has already been returned.");

    const lines = await query<{
      product_id: string | null;
      combo_id: string | null;
      quantity: number;
      units_each: number;
    }>(
      conn,
      "SELECT product_id, combo_id, quantity, units_each FROM sale_lines WHERE sale_id = ?",
      [id],
    );
    const taken = new Map<string, number>();
    for (const line of lines) {
      if (line.product_id) {
        taken.set(
          line.product_id,
          (taken.get(line.product_id) ?? 0) + line.quantity * line.units_each,
        );
        continue;
      }
      if (!line.combo_id) continue;
      const parts = await query<{ product_id: string; quantity: number }>(
        conn,
        "SELECT product_id, quantity FROM combo_lines WHERE combo_id = ?",
        [line.combo_id],
      );
      for (const part of parts)
        taken.set(
          part.product_id,
          (taken.get(part.product_id) ?? 0) + part.quantity * line.quantity,
        );
    }
    for (const productId of [...taken.keys()].sort()) {
      const units = taken.get(productId) ?? 0;
      await moveStock(conn, productId, units, {
        kind: "Return",
        reference: id,
        by: actor.name,
      });
      await run(
        conn,
        "UPDATE products SET sold = IF(sold < ?, 0, sold - ?) WHERE id = ?",
        [units, units, productId],
      );
    }

    const payments = await query<{ method: string; amount: number }>(
      conn,
      "SELECT method, amount FROM sale_payments WHERE sale_id = ?",
      [id],
    );
    const credit = round2(
      payments
        .filter((part) => part.method === "Credit")
        .reduce((sum, part) => sum + part.amount, 0),
    );
    const cash = round2(
      payments
        .filter((part) => part.method === "Cash")
        .reduce((sum, part) => sum + part.amount, 0),
    );
    const till =
      cash > 0
        ? await requireOpenTill(conn, "Open a till to pay the cash back.")
        : null;
    if (till && cash > 0)
      await recordTillMovement(conn, till, {
        kind: "Cash refund",
        amount: -cash,
        reference: id,
        by: actor.name,
      });
    if (row.customer_id)
      await run(
        conn,
        `UPDATE customers
            SET balance = GREATEST(0, balance - ?),
                orders_count = IF(orders_count < 1, 0, orders_count - 1),
                total_spent = GREATEST(0, total_spent - ?)
          WHERE id = ?`,
        [credit, row.charged, row.customer_id],
      );
    for (const part of payments)
      if (part.method === "MoMo" || part.method === "Card")
        await postWalletMovement(conn, {
          account: part.method === "MoMo" ? "momo" : "card",
          amount: -round2(part.amount),
          kind: "Refund",
          reference: id,
          by: actor.name,
        });
    await run(conn, "UPDATE sales SET status = 'Returned' WHERE id = ?", [id]);
    await logAudit(conn, actor, {
      area: "Sales",
      action: "Sale returned",
      detail: `${id} · ${money(row.charged)} refunded`,
      level: "Sensitive",
    });
    return readSale(conn, id);
  });
}

export async function getSale(id: string) {
  return readSale(pool, id);
}

/**
 * Records a counter sale. The shelf, the serial numbers and the amount the customer owes
 * all change together, or not at all. The price is worked out here, so a lower price sent
 * by the counter is a discount and has to be explained.
 */
export async function createSale(
  actor: Actor & { role: Role },
  input: SaleInput,
) {
  const screen =
    input.channel === "Retail" ? "retail-sales" : "wholesale-sales";
  if (!canAccess(actor.role, screen))
    throw forbidden(`Your role cannot sell ${input.channel.toLowerCase()}.`);
  if (input.approved && !canApproveCredit(actor.role))
    throw forbidden(
      "Only a manager, the owner, or the super admin can approve credit over the limit.",
    );

  return withTransaction(async (conn) => {
    const customer = await lockedCustomer(conn, input);
    const prepared = await prepareLines(conn, input);
    const itemsTotal = round2(
      prepared.reduce((sum, line) => sum + lineCharged(line), 0),
    );
    const finalAmount = input.finalAmount ?? null;
    if (finalAmount !== null && finalAmount > itemsTotal + 0.001)
      throw badRequest("The final amount cannot be more than the items total.");
    const charged = round2(finalAmount ?? itemsTotal);
    const expected = round2(
      prepared.reduce((sum, line) => sum + lineExpected(line), 0),
    );
    const givenAway = round2(expected - charged);
    if (givenAway > 0.001 && !input.note.trim())
      throw badRequest("Record why this discount or free item was given.");
    checkPayments(charged, input);

    const credit = round2(
      input.payments
        .filter((part) => part.method === "Credit")
        .reduce((sum, part) => sum + part.amount, 0),
    );
    const cash = round2(
      input.payments
        .filter((part) => part.method === "Cash")
        .reduce((sum, part) => sum + part.amount, 0),
    );
    const till =
      cash > 0
        ? await requireOpenTill(conn, "Open a till before taking cash.")
        : null;
    if (credit > 0) {
      if (!customer || customer.type !== "Wholesale")
        throw badRequest("Credit is only for wholesale buyers.");
      const nextBalance = round2(customer.balance + credit);
      if (nextBalance > customer.credit_limit + 0.001 && !input.approved) {
        const shown = (value: number) => value.toLocaleString("en-GH");
        throw needsApproval(
          `${customer.name} would owe GH₵ ${shown(nextBalance)}, above the GH₵ ${shown(customer.credit_limit)} limit.`,
        );
      }
    }

    const id = await nextCode(conn, "CD-", 4);
    const payment = credit > 0 ? "Credit" : "Paid";
    const status = credit > 0 ? "Processing" : "Delivered";
    await run(
      conn,
      `INSERT INTO sales (id, customer_id, customer_name, channel, status, payment, charged, final_amount, note, issued_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        customer?.id ?? null,
        customer?.name ?? "Walk-in",
        input.channel,
        status,
        payment,
        charged,
        finalAmount !== null && Math.abs(finalAmount - itemsTotal) > 0.001
          ? finalAmount
          : null,
        input.note.trim(),
        actor.name,
      ],
    );
    let lineNo = 1;
    for (const line of prepared) {
      const label =
        line.unitsEach === 1
          ? line.name
          : `${line.name} · ${packLabel(line.unitsEach)}`;
      await run(
        conn,
        `INSERT INTO sale_lines (sale_id, line_no, product_id, combo_id, name, quantity, units_each, list_price, price, unit_cost, free)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          id,
          lineNo++,
          line.productId,
          line.comboId,
          label,
          line.quantity,
          line.unitsEach,
          line.listPrice,
          line.free ? 0 : line.price,
          line.unitCost,
          line.free ? 1 : 0,
        ],
      );
    }
    for (const part of input.payments)
      await run(
        conn,
        "INSERT INTO sale_payments (sale_id, method, amount) VALUES (?, ?, ?)",
        [id, part.method, round2(part.amount)],
      );
    if (till && cash > 0)
      await recordTillMovement(conn, till, {
        kind: "Cash sale",
        amount: cash,
        reference: id,
        by: actor.name,
      });
    for (const part of input.payments)
      if (part.method === "MoMo" || part.method === "Card")
        await postWalletMovement(conn, {
          account: part.method === "MoMo" ? "momo" : "card",
          amount: round2(part.amount),
          kind: "Sale",
          reference: id,
          by: actor.name,
        });

    const taken = new Map<string, number>();
    for (const line of prepared)
      for (const part of line.take)
        taken.set(part.productId, (taken.get(part.productId) ?? 0) + part.units);
    for (const productId of [...taken.keys()].sort()) {
      const units = taken.get(productId)!;
      await moveStock(conn, productId, -units, {
        kind: "Sale",
        reference: id,
        by: actor.name,
      });
      await run(conn, "UPDATE products SET sold = sold + ? WHERE id = ?", [
        units,
        productId,
      ]);
    }
    if (customer) {
      await run(
        conn,
        "UPDATE customers SET balance = balance + ?, orders_count = orders_count + 1, total_spent = total_spent + ? WHERE id = ?",
        [credit, charged, customer.id],
      );
    }

    await logAudit(conn, actor, {
      area: "Sales",
      action: "Completed sale",
      detail: `${id} · ${money(charged)} · ${input.channel}`,
    });
    if (givenAway > 0.001)
      await logAudit(conn, actor, {
        area: "Sales",
        action: "Discount or free item given",
        detail: `${id} · ${money(givenAway)} off list price`,
        level: "Sensitive",
      });
    return readSale(conn, id);
  });
}

async function lockedCustomer(
  conn: Db,
  input: SaleInput,
): Promise<CustomerLock | null> {
  if (!input.customerId) {
    if (input.channel !== "Retail")
      throw badRequest("Choose a wholesale buyer.");
    return null;
  }
  const customer = await queryOne<CustomerLock>(
    conn,
    "SELECT id, name, type, credit_limit, balance, active FROM customers WHERE id = ? FOR UPDATE",
    [input.customerId],
  );
  if (!customer || !customer.active) throw notFound("Choose a customer.");
  if (input.channel === "Wholesale" && customer.type !== "Wholesale")
    throw badRequest("Choose a wholesale buyer.");
  return customer;
}

async function prepareLines(
  conn: Db,
  input: SaleInput,
): Promise<PreparedLine[]> {
  const productIds = [
    ...new Set(input.lines.map((line) => line.productId).filter(Boolean)),
  ].sort() as string[];
  const products =
    productIds.length === 0
      ? []
      : await query<ProductLock>(
          conn,
          "SELECT id, name, price, wholesale_price, cost, stock, active FROM products WHERE id IN (?) FOR UPDATE",
          [productIds],
        );
  const byId = new Map(products.map((product) => [product.id, product]));
  const prepared: PreparedLine[] = [];
  for (const line of input.lines) {
    if (line.comboId) {
      if (line.free) throw badRequest("A combo cannot be given away as free.");
      const combo = await lockComboForSale(conn, line.comboId, line.quantity);
      const listPrice = combo.price;
      if (line.price > listPrice + 0.001)
        throw badRequest(`${combo.name} cannot be charged above its combo price.`);
      prepared.push({
        productId: null,
        comboId: combo.id,
        name: combo.name,
        quantity: line.quantity,
        unitsEach: 1,
        listPrice,
        price: round2(line.price),
        unitCost: 0,
        free: false,
        take: combo.lines.map((part) => ({
          productId: part.productId,
          units: part.quantity * line.quantity,
        })),
      });
      continue;
    }
    const product = byId.get(line.productId!);
    if (!product || !product.active)
      throw notFound("Choose a product that is still for sale.");
    if (!packsFor(product.id, input.channel).includes(line.unitsEach))
      throw badRequest(`${product.name} is not sold in packs of ${line.unitsEach}.`);
    const shelf =
      input.channel === "Wholesale" ? product.wholesale_price : product.price;
    if (shelf === null || product.cost === null)
      throw badRequest(
        `${product.name} has no ${input.channel.toLowerCase()} price yet. Set it under Pricing before selling.`,
      );
    const listPrice = round2(Number(shelf) * line.unitsEach);
    if (!line.free && line.price > listPrice + 0.001)
      throw badRequest(`${product.name} cannot be charged above its shelf price.`);
    prepared.push({
      productId: product.id,
      comboId: null,
      name: product.name,
      quantity: line.quantity,
      unitsEach: line.unitsEach,
      listPrice,
      price: line.free ? 0 : round2(line.price),
      unitCost: Number(product.cost),
      free: line.free,
      take: [{ productId: product.id, units: line.quantity * line.unitsEach }],
    });
  }
  return prepared;
}

function checkPayments(charged: number, input: SaleInput) {
  if (charged <= 0.001) return;
  if (!input.payments.length) throw badRequest("Add a payment.");
  for (const part of input.payments) {
    if (part.method === "Credit" && input.channel !== "Wholesale")
      throw badRequest("Credit is only for wholesale buyers.");
  }
  const paid = round2(
    input.payments.reduce((sum, part) => sum + part.amount, 0),
  );
  if (paid + 0.001 < charged)
    throw badRequest("The payments do not cover the sale.");
  if (paid > charged + 0.001)
    throw badRequest("The payments are more than the amount due.");
}
