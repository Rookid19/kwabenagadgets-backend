import { z } from "zod";
import {
  canAccess,
  canApproveCredit,
  canConfirmMomoPayment,
  type Role,
} from "../../access.js";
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
import { assertScentMix, scentMixLabel } from "../scents/service.js";
import { initialsOf } from "../staff/service.js";
import { moveStock } from "../stock/service.js";
import { postWalletMovement } from "../accounts/service.js";
import { lockComboForSale } from "../combos/service.js";
import { recordTillMovement, requireOpenTill } from "../tills/service.js";

const canPackRole = (role: Role) =>
  role === "super_admin" ||
  role === "owner" ||
  role === "manager" ||
  role === "packer";

const packLabel = (units: number) =>
  units === 1 ? "Each" : `Pack of ${units}`;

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
  /** Chosen scent mix for assortable products. */
  scents?: { scentId: string; name: string; quantity: number }[];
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
  channel: "Retail" | "Wholesale" | "WhatsApp";
  status:
    | "Pending"
    | "Awaiting payment"
    | "Accepted"
    | "Payment checked"
    | "Ready for packing"
    | "Packing"
    | "Packed"
    | "Ready for rider"
    | "Out for delivery"
    | "Delivery failed"
    | "Processing"
    | "Delivered"
    | "Returned"
    | "Cancelled";
  packJob: {
    stage: "Packing" | "Packed" | "Verified";
    packer: string;
    checker: string | null;
    bags: number;
    scanned: Record<string, number>;
    missing: Record<string, string>;
  } | null;
  payment: "Pending" | "Paid" | "Credit";
  charged: number;
  finalAmount: number | null;
  note: string;
  /** Where a phone invoice is being delivered. Empty for counter sales. */
  location: string;
  /** Delivery charge on the invoice. Zero when there is none. */
  deliveryFee: number;
  /** Packed unpaid for Within Accra. Customer pays on delivery or MoMo later. */
  cashOnDelivery: boolean;
  /** Customer phone for WhatsApp invoices (used when editing a placed order). */
  phone: string;
  /** The rider who took this order for delivery, once one has. */
  rider: string | null;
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
    scents: { scentId: string | null; name: string; quantity: number }[];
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
  proof: {
    fileName: string;
    note: string;
    verdict: "Submitted" | "Verified" | "Rejected";
    submittedBy: string;
    reviewedBy: string | null;
    hasImage: boolean;
  } | null;
};

type PackJobView = NonNullable<SaleView["packJob"]>;

type SaleRow = {
  id: string;
  customer_id: string | null;
  customer_name: string;
  channel: "Retail" | "Wholesale" | "WhatsApp";
  status: SaleView["status"];
  payment: "Pending" | "Paid" | "Credit";
  charged: number;
  final_amount: number | null;
  note: string;
  delivery_location?: string;
  cash_on_delivery?: number;
  rider?: string | null;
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
  proof: SaleView["proof"] = null,
  packJob: SaleView["packJob"] = null,
  phone = "",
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
    location: row.delivery_location ?? "",
    deliveryFee: lines
      .filter((line) => line.name === "Delivery")
      .reduce((sum, line) => sum + line.price * line.quantity, 0),
    cashOnDelivery: Boolean(row.cash_on_delivery),
    phone,
    rider: row.rider ?? null,
    issuedBy: row.issued_by,
    createdAt: row.created_at.toISOString(),
    lines,
    payments,
    stock,
    buyer,
    proof,
    packJob,
  };
}

type ProofRow = {
  file_name: string;
  note: string;
  verdict: "Submitted" | "Verified" | "Rejected";
  submitted_by: string;
  reviewed_by: string | null;
  has_image?: number;
};

async function proofOf(db: Db, saleId: string): Promise<SaleView["proof"]> {
  const row = await queryOne<ProofRow>(
    db,
    "SELECT file_name, note, verdict, submitted_by, reviewed_by, image IS NOT NULL AS has_image FROM sale_payment_proofs WHERE sale_id = ?",
    [saleId],
  );
  if (!row) return null;
  return {
    fileName: row.file_name,
    note: row.note,
    verdict: row.verdict,
    submittedBy: row.submitted_by,
    reviewedBy: row.reviewed_by,
    hasImage: Boolean(row.has_image),
  };
}

type PackJobRow = {
  stage: PackJobView["stage"];
  packer: string;
  checker: string | null;
  bags: number;
  scanned_json: unknown;
  missing_json: unknown;
};

function asRecord(value: unknown): Record<string, number> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, number> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    const n = Number(entry);
    if (Number.isFinite(n)) out[key] = n;
  }
  return out;
}

function asStringRecord(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (typeof entry === "string") out[key] = entry;
  }
  return out;
}

async function packJobOf(db: Db, saleId: string): Promise<SaleView["packJob"]> {
  const row = await queryOne<PackJobRow>(
    db,
    "SELECT stage, packer, checker, bags, scanned_json, missing_json FROM sale_pack_jobs WHERE sale_id = ?",
    [saleId],
  );
  if (!row) return null;
  return {
    stage: row.stage,
    packer: row.packer,
    checker: row.checker,
    bags: row.bags,
    scanned: asRecord(
      typeof row.scanned_json === "string"
        ? JSON.parse(row.scanned_json)
        : row.scanned_json,
    ),
    missing: asStringRecord(
      typeof row.missing_json === "string"
        ? JSON.parse(row.missing_json)
        : row.missing_json,
    ),
  };
}

async function readSale(db: Db, id: string): Promise<SaleView> {
  const row = await queryOne<SaleRow>(db, "SELECT * FROM sales WHERE id = ?", [
    id,
  ]);
  if (!row) throw notFound("No sale with that id.");
  const lineRows = await query<{
    id: number;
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
    `SELECT id, product_id, combo_id, name, quantity, units_each, list_price, price, unit_cost, free
       FROM sale_lines WHERE sale_id = ? ORDER BY line_no`,
    [id],
  );
  const lineIds = lineRows.map((line) => line.id);
  const scentRows = lineIds.length
    ? await query<{
        sale_line_id: number;
        scent_id: string | null;
        scent_name: string;
        quantity: number;
      }>(
        db,
        `SELECT sale_line_id, scent_id, scent_name, quantity
           FROM sale_line_scents WHERE sale_line_id IN (?) ORDER BY id`,
        [lineIds],
      )
    : [];
  const scentsByLine = new Map<number, { scentId: string | null; name: string; quantity: number }[]>();
  for (const row of scentRows) {
    const list = scentsByLine.get(row.sale_line_id) ?? [];
    list.push({
      scentId: row.scent_id,
      name: row.scent_name,
      quantity: row.quantity,
    });
    scentsByLine.set(row.sale_line_id, list);
  }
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
        phone: string;
        balance: number;
        orders_count: number;
        total_spent: number;
      }>(
        db,
        "SELECT id, name, phone, balance, orders_count, total_spent FROM customers WHERE id = ?",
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
      scents: scentsByLine.get(line.id) ?? [],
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
    await proofOf(db, id),
    await packJobOf(db, id),
    buyer?.phone?.trim() || "",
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
        price: number;
        free: number;
      }>(
        pool,
        "SELECT sale_id, name, quantity, price, free FROM sale_lines WHERE sale_id IN (?) ORDER BY sale_id, line_no",
        [ids],
      )
    : [];
  const labels = new Map<string, string>();
  const fees = new Map<string, number>();
  for (const line of lineRows) {
    if (line.name === "Delivery") {
      fees.set(
        line.sale_id,
        Math.round(((fees.get(line.sale_id) ?? 0) + Number(line.price) * Number(line.quantity)) * 100) / 100,
      );
      continue;
    }
    const text = `${line.name}${line.quantity > 1 ? ` × ${line.quantity}` : ""}${line.free ? " (free)" : ""}`;
    labels.set(
      line.sale_id,
      labels.has(line.sale_id) ? `${labels.get(line.sale_id)}, ${text}` : text,
    );
  }
  const packRows = ids.length
    ? await query<PackJobRow & { sale_id: string }>(
        pool,
        `SELECT sale_id, stage, packer, checker, bags, scanned_json, missing_json
           FROM sale_pack_jobs WHERE sale_id IN (?)`,
        [ids],
      )
    : [];
  const packJobs = new Map<string, PackJobView>();
  for (const row of packRows) {
    packJobs.set(row.sale_id, {
      stage: row.stage,
      packer: row.packer,
      checker: row.checker,
      bags: row.bags,
      scanned: asRecord(
        typeof row.scanned_json === "string"
          ? JSON.parse(row.scanned_json)
          : row.scanned_json,
      ),
      missing: asStringRecord(
        typeof row.missing_json === "string"
          ? JSON.parse(row.missing_json)
          : row.missing_json,
      ),
    });
  }
  const proofRows = ids.length
    ? await query<ProofRow & { sale_id: string }>(
        pool,
        `SELECT sale_id, file_name, note, verdict, submitted_by, reviewed_by, image IS NOT NULL AS has_image
           FROM sale_payment_proofs WHERE sale_id IN (?)`,
        [ids],
      )
    : [];
  const proofs = new Map<string, NonNullable<SaleView["proof"]>>();
  for (const row of proofRows)
    proofs.set(row.sale_id, {
      fileName: row.file_name,
      note: row.note,
      verdict: row.verdict,
      submittedBy: row.submitted_by,
      reviewedBy: row.reviewed_by,
      hasImage: Boolean(row.has_image),
    });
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
      location: row.delivery_location ?? "",
      deliveryFee: fees.get(row.id) ?? 0,
      cashOnDelivery: Boolean(row.cash_on_delivery),
      rider: row.rider ?? null,
      issuedBy: row.issued_by,
      createdAt: row.created_at.toISOString(),
      packJob: packJobs.get(row.id) ?? null,
      proof: proofs.get(row.id) ?? null,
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
    if (row.status === "Pending" || row.channel === "WhatsApp")
      throw badRequest(
        "A pending WhatsApp invoice cannot be returned from the counter.",
      );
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
      if (line.scents?.length) {
        const inserted = await queryOne<{ id: number }>(
          conn,
          "SELECT LAST_INSERT_ID() AS id",
        );
        const saleLineId = Number(inserted?.id ?? 0);
        for (const scent of line.scents) {
          await run(
            conn,
            `INSERT INTO sale_line_scents (sale_line_id, scent_id, scent_name, quantity)
             VALUES (?, ?, ?, ?)`,
            [saleLineId, scent.scentId, scent.name, scent.quantity],
          );
        }
      }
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
        taken.set(
          part.productId,
          (taken.get(part.productId) ?? 0) + part.units,
        );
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

/** Lines on a phone invoice: products (or combos) the sales person agreed with the customer. */
const phoneInvoiceLine = z
  .object({
    productId: text("Choose a product.", 20).optional(),
    comboId: text("Choose a combo.", 20).optional(),
    quantity: wholeNumber("Quantity")
      .min(1, "Enter a whole quantity of 1 or more.")
      .max(10000),
    unitsEach: wholeNumber("Pack size").min(1).max(100).default(1),
    price: amount("Price"),
    free: z.boolean().default(false),
    /** Pack mix: which scents make up this quantity. Required when the product has linked scents. */
    scents: z
      .array(
        z.object({
          scentId: text("Scent", 20),
          quantity: wholeNumber("Scent quantity").min(1).max(10000),
        }),
      )
      .max(50)
      .optional(),
  })
  .refine(
    (line) => Boolean(line.productId) !== Boolean(line.comboId),
    "Each line must be either a product or a combo.",
  )
  .refine(
    (line) => !(line.comboId && line.scents && line.scents.length),
    "Combos do not take a scent mix.",
  );

/** Digits only; Ghana mobiles are matched on the last 9 digits. */
function phoneDigits(value: string) {
  return value.replace(/\D/g, "");
}

function phoneKey(value: string) {
  const digits = phoneDigits(value);
  if (!/^0\d{9}$/.test(digits))
    throw badRequest("Enter a 10-digit phone number starting with 0.");
  return digits.slice(-9);
}

/**
 * After the sales person agrees terms on WhatsApp or the phone, they raise an invoice.
 * Stock stays on the shelf until the order is accepted. No payment is recorded yet.
 * The customer is identified by phone number; a new retail buyer is opened if needed.
 */
export const phoneInvoiceInput = z.object({
  phone: text("Phone number", 40),
  lines: z
    .array(phoneInvoiceLine)
    .min(1, "Add at least one item.")
    .max(50, "An invoice can have at most 50 lines."),
  deliveryFee: amount("Delivery fee")
    .refine((value) => value >= 0, "Delivery fee cannot be negative.")
    .default(0),
  finalAmount: amount("Final amount").nullable().optional(),
  note: optionalText(300).default(""),
  location: optionalText(200).default(""),
  /** Within Accra: pack unpaid. The customer pays on delivery or MoMo later. */
  cashOnDelivery: z.boolean().default(false),
});

export async function createPhoneInvoice(
  actor: Actor & { role: Role },
  input: z.output<typeof phoneInvoiceInput>,
) {
  if (!canAccess(actor.role, "phone-orders"))
    throw forbidden("Your role cannot raise WhatsApp or phone invoices.");

  return withTransaction(async (conn) => {
    const phone = input.phone.trim();
    const key = phoneKey(phone);
    let customer = await queryOne<CustomerLock & { phone: string }>(
      conn,
      `SELECT id, name, type, credit_limit, balance, active, phone
         FROM customers
        WHERE active = 1
          AND RIGHT(REPLACE(REPLACE(REPLACE(phone, ' ', ''), '-', ''), '+', ''), 9) = ?
        ORDER BY id
        LIMIT 1
        FOR UPDATE`,
      [key],
    );
    if (!customer) {
      const id = await nextCode(conn, "CUS-", 4);
      await run(
        conn,
        "INSERT INTO customers (id, name, initials, email, phone, type, credit_limit) VALUES (?, ?, ?, '', ?, 'Retail', 0)",
        [id, phone, initialsOf(phone), phone],
      );
      await logAudit(conn, actor, {
        area: "Customers",
        action: "Customer added",
        detail: `${phone} · Retail · from WhatsApp invoice`,
      });
      customer = {
        id,
        name: phone,
        type: "Retail",
        credit_limit: 0,
        balance: 0,
        active: 1,
        phone,
      };
    }

    // WhatsApp invoices use the wholesale shelf as the list / default price book.
    const asWholesaleShelf: SaleInput = {
      channel: "Wholesale",
      customerId: customer.id,
      lines: input.lines.map((line) => ({
        productId: line.productId,
        comboId: line.comboId,
        quantity: line.quantity,
        unitsEach: line.unitsEach,
        price: line.price,
        free: line.free,
      })),
      finalAmount: input.finalAmount ?? null,
      payments: [],
      note: input.note,
      approved: false,
    };
    const prepared = await prepareLines(conn, asWholesaleShelf);
    for (let i = 0; i < prepared.length; i++) {
      const source = input.lines[i]!;
      const line = prepared[i]!;
      if (!line.productId) continue;
      const mix = await assertScentMix(
        conn,
        line.productId,
        line.quantity,
        (source.scents ?? []).map((item) => ({
          scentId: item.scentId,
          quantity: item.quantity,
        })),
      );
      if (mix.length) {
        const label = scentMixLabel(mix);
        prepared[i] = {
          ...line,
          name: `${line.name} (${label})`,
          scents: mix,
        };
      }
    }
    const itemsTotal = round2(
      prepared.reduce((sum, line) => sum + lineCharged(line), 0),
    );
    const deliveryFee = round2(input.deliveryFee);
    const beforeFinal = round2(itemsTotal + deliveryFee);
    const finalAmount = input.finalAmount ?? null;
    if (finalAmount !== null && finalAmount > beforeFinal + 0.001)
      throw badRequest(
        "The final amount cannot be more than the invoice total.",
      );
    const charged = round2(finalAmount ?? beforeFinal);
    const expected = round2(
      prepared.reduce((sum, line) => sum + lineExpected(line), 0) + deliveryFee,
    );
    const givenAway = round2(expected - charged);
    if (givenAway > 0.001 && !input.note.trim())
      throw badRequest("Record why this discount or free item was given.");

    if (input.cashOnDelivery && !/^Within Accra\b/.test(input.location.trim()))
      throw badRequest("Pay on delivery is only for Within Accra deliveries.");
    const id = await nextCode(conn, "CD-", 4);
    // Delivery before payment goes straight to packing — no cashier gate first.
    const status = input.cashOnDelivery ? "Ready for packing" : "Pending";
    await run(
      conn,
      `INSERT INTO sales (id, customer_id, customer_name, channel, status, payment, charged, final_amount, note, delivery_location, cash_on_delivery, issued_by)
       VALUES (?, ?, ?, 'WhatsApp', ?, 'Pending', ?, ?, ?, ?, ?, ?)`,
      [
        id,
        customer.id,
        customer.name,
        status,
        charged,
        finalAmount !== null && Math.abs(finalAmount - beforeFinal) > 0.001
          ? finalAmount
          : null,
        input.note.trim(),
        input.location.trim(),
        input.cashOnDelivery ? 1 : 0,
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
      if (line.scents?.length) {
        const inserted = await queryOne<{ id: number }>(
          conn,
          "SELECT LAST_INSERT_ID() AS id",
        );
        const saleLineId = Number(inserted?.id ?? 0);
        for (const scent of line.scents) {
          await run(
            conn,
            `INSERT INTO sale_line_scents (sale_line_id, scent_id, scent_name, quantity)
             VALUES (?, ?, ?, ?)`,
            [saleLineId, scent.scentId, scent.name, scent.quantity],
          );
        }
      }
    }
    if (deliveryFee > 0)
      await run(
        conn,
        `INSERT INTO sale_lines (sale_id, line_no, product_id, combo_id, name, quantity, units_each, list_price, price, unit_cost, free)
         VALUES (?, ?, NULL, NULL, 'Delivery', 1, 1, ?, ?, 0, 0)`,
        [id, lineNo++, deliveryFee, deliveryFee],
      );
    await logAudit(conn, actor, {
      area: "Sales",
      action: "Phone invoice created",
      detail: input.cashOnDelivery
        ? `${id} · ${money(charged)} · WhatsApp · pay on delivery · sent to packing`
        : `${id} · ${money(charged)} · WhatsApp · awaiting payment`,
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

const editablePhoneStatuses = new Set([
  "Pending",
  "Awaiting payment",
  "Accepted",
  "Ready for packing",
]);

/** Sales can change a WhatsApp invoice until it is paid or packing has started. */
export async function updatePhoneInvoice(
  actor: Actor & { role: Role },
  id: string,
  input: z.output<typeof phoneInvoiceInput>,
) {
  if (!canAccess(actor.role, "phone-orders"))
    throw forbidden("Your role cannot change WhatsApp or phone invoices.");

  return withTransaction(async (conn) => {
    const existing = await queryOne<SaleRow>(
      conn,
      "SELECT * FROM sales WHERE id = ? FOR UPDATE",
      [id],
    );
    if (!existing) throw notFound("No sale with that id.");
    if (existing.channel !== "WhatsApp")
      throw badRequest("Only WhatsApp / phone invoices can be edited this way.");
    if (existing.payment === "Paid")
      throw badRequest("This invoice is already paid. Raise a new one for changes.");
    if (!editablePhoneStatuses.has(existing.status))
      throw badRequest(
        `This order is ${existing.status.toLowerCase()} and can no longer be edited.`,
      );
    const packing = await packJobOf(conn, id);
    if (packing)
      throw badRequest("Packing has started. This order can no longer be edited.");

    const phone = input.phone.trim();
    const key = phoneKey(phone);
    let customer = await queryOne<CustomerLock & { phone: string }>(
      conn,
      `SELECT id, name, type, credit_limit, balance, active, phone
         FROM customers
        WHERE active = 1
          AND RIGHT(REPLACE(REPLACE(REPLACE(phone, ' ', ''), '-', ''), '+', ''), 9) = ?
        ORDER BY id
        LIMIT 1
        FOR UPDATE`,
      [key],
    );
    if (!customer) {
      const customerId = await nextCode(conn, "CUS-", 4);
      await run(
        conn,
        "INSERT INTO customers (id, name, initials, email, phone, type, credit_limit) VALUES (?, ?, ?, '', ?, 'Retail', 0)",
        [customerId, phone, initialsOf(phone), phone],
      );
      await logAudit(conn, actor, {
        area: "Customers",
        action: "Customer added",
        detail: `${phone} · Retail · from WhatsApp invoice edit`,
      });
      customer = {
        id: customerId,
        name: phone,
        type: "Retail",
        credit_limit: 0,
        balance: 0,
        active: 1,
        phone,
      };
    }

    const asWholesaleShelf: SaleInput = {
      channel: "Wholesale",
      customerId: customer.id,
      lines: input.lines.map((line) => ({
        productId: line.productId,
        comboId: line.comboId,
        quantity: line.quantity,
        unitsEach: line.unitsEach,
        price: line.price,
        free: line.free,
      })),
      finalAmount: input.finalAmount ?? null,
      payments: [],
      note: input.note,
      approved: false,
    };
    const prepared = await prepareLines(conn, asWholesaleShelf);
    for (let i = 0; i < prepared.length; i++) {
      const source = input.lines[i]!;
      const line = prepared[i]!;
      if (!line.productId) continue;
      const mix = await assertScentMix(
        conn,
        line.productId,
        line.quantity,
        (source.scents ?? []).map((item) => ({
          scentId: item.scentId,
          quantity: item.quantity,
        })),
      );
      if (mix.length) {
        const label = scentMixLabel(mix);
        prepared[i] = {
          ...line,
          name: `${line.name} (${label})`,
          scents: mix,
        };
      }
    }
    const itemsTotal = round2(
      prepared.reduce((sum, line) => sum + lineCharged(line), 0),
    );
    const deliveryFee = round2(input.deliveryFee);
    const beforeFinal = round2(itemsTotal + deliveryFee);
    const finalAmount = input.finalAmount ?? null;
    if (finalAmount !== null && finalAmount > beforeFinal + 0.001)
      throw badRequest(
        "The final amount cannot be more than the invoice total.",
      );
    const charged = round2(finalAmount ?? beforeFinal);
    const expected = round2(
      prepared.reduce((sum, line) => sum + lineExpected(line), 0) + deliveryFee,
    );
    const givenAway = round2(expected - charged);
    if (givenAway > 0.001 && !input.note.trim())
      throw badRequest("Record why this discount or free item was given.");

    if (input.cashOnDelivery && !/^Within Accra\b/.test(input.location.trim()))
      throw badRequest("Pay on delivery is only for Within Accra deliveries.");

    // Keep MoMo-awaiting status when a proof is already in; otherwise mirror create rules.
    let status = existing.status;
    if (input.cashOnDelivery) status = "Ready for packing";
    else if (existing.status === "Ready for packing") status = "Pending";
    else if (existing.status === "Awaiting payment") status = "Awaiting payment";
    else if (existing.status === "Accepted") status = "Accepted";
    else status = "Pending";

    await run(
      conn,
      `UPDATE sales
          SET customer_id = ?, customer_name = ?, status = ?, charged = ?, final_amount = ?,
              note = ?, delivery_location = ?, cash_on_delivery = ?
        WHERE id = ?`,
      [
        customer.id,
        customer.name,
        status,
        charged,
        finalAmount !== null && Math.abs(finalAmount - beforeFinal) > 0.001
          ? finalAmount
          : null,
        input.note.trim(),
        input.location.trim(),
        input.cashOnDelivery ? 1 : 0,
        id,
      ],
    );
    await run(conn, "DELETE FROM sale_lines WHERE sale_id = ?", [id]);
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
      if (line.scents?.length) {
        const inserted = await queryOne<{ id: number }>(
          conn,
          "SELECT LAST_INSERT_ID() AS id",
        );
        const saleLineId = Number(inserted?.id ?? 0);
        for (const scent of line.scents) {
          await run(
            conn,
            `INSERT INTO sale_line_scents (sale_line_id, scent_id, scent_name, quantity)
             VALUES (?, ?, ?, ?)`,
            [saleLineId, scent.scentId, scent.name, scent.quantity],
          );
        }
      }
    }
    if (deliveryFee > 0)
      await run(
        conn,
        `INSERT INTO sale_lines (sale_id, line_no, product_id, combo_id, name, quantity, units_each, list_price, price, unit_cost, free)
         VALUES (?, ?, NULL, NULL, 'Delivery', 1, 1, ?, ?, 0, 0)`,
        [id, lineNo++, deliveryFee, deliveryFee],
      );
    await logAudit(conn, actor, {
      area: "Sales",
      action: "Phone invoice updated",
      detail: `${id} · ${money(charged)} · WhatsApp · edited by sales`,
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

const proofImagePattern =
  /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/;
const maxProofImageBytes = 3 * 1024 * 1024;

export const paymentProofInput = z.object({
  fileName: text("Screenshot", 200),
  note: optionalText(300).default(""),
  /** The screenshot as a data URL. The admin shrinks it before it is sent. */
  image: z.string().max(6_000_000, "That picture is too large.").optional(),
});

function decodeProofImage(image: string | undefined) {
  if (!image) return null;
  const match = proofImagePattern.exec(image);
  if (!match) throw badRequest("Attach a JPG, PNG or WebP picture.");
  const data = Buffer.from(match[2]!, "base64");
  if (data.length > maxProofImageBytes)
    throw badRequest("That picture is too large. Use one under 3 MB.");
  return { type: match[1]!, data };
}

/**
 * Sales attaches the MoMo message screenshot the customer sent.
 * The invoice waits for the cashier to confirm and mark it paid.
 */
export async function attachPaymentProof(
  actor: Actor & { role: Role },
  id: string,
  input: z.output<typeof paymentProofInput>,
) {
  if (!canAccess(actor.role, "phone-orders"))
    throw forbidden(
      "Your role cannot attach MoMo screenshots to phone invoices.",
    );
  return withTransaction(async (conn) => {
    const row = await queryOne<SaleRow>(
      conn,
      "SELECT * FROM sales WHERE id = ? FOR UPDATE",
      [id],
    );
    if (!row) throw notFound("No invoice with that id.");
    if (row.channel !== "WhatsApp")
      throw badRequest("MoMo screenshots go with WhatsApp invoices.");
    if (row.payment === "Paid")
      throw badRequest("This invoice is already paid.");
    if (row.status === "Cancelled" || row.status === "Returned")
      throw badRequest("This invoice is closed.");
    const existing = await queryOne<{ verdict: string }>(
      conn,
      "SELECT verdict FROM sale_payment_proofs WHERE sale_id = ? FOR UPDATE",
      [id],
    );
    if (existing?.verdict === "Verified")
      throw badRequest("This MoMo payment is already verified.");
    const fileName = input.fileName.trim();
    if (!fileName) throw badRequest("Attach the MoMo screenshot.");
    const picture = decodeProofImage(input.image);
    if (existing)
      await run(
        conn,
        `UPDATE sale_payment_proofs
            SET file_name = ?, note = ?, image = ?, image_type = ?, verdict = 'Submitted',
                submitted_by = ?, reviewed_by = NULL, reviewed_at = NULL
          WHERE sale_id = ?`,
        [
          fileName,
          input.note.trim(),
          picture?.data ?? null,
          picture?.type ?? null,
          actor.name,
          id,
        ],
      );
    else
      await run(
        conn,
        `INSERT INTO sale_payment_proofs (sale_id, file_name, note, image, image_type, verdict, submitted_by)
         VALUES (?, ?, ?, ?, ?, 'Submitted', ?)`,
        [
          id,
          fileName,
          input.note.trim(),
          picture?.data ?? null,
          picture?.type ?? null,
          actor.name,
        ],
      );
    if (row.status === "Pending" || row.status === "Accepted")
      await run(
        conn,
        "UPDATE sales SET status = 'Awaiting payment' WHERE id = ?",
        [id],
      );
    await logAudit(conn, actor, {
      area: "Sales",
      action: "MoMo screenshot attached",
      detail: `${id} · ${fileName} · waiting for cashier`,
    });
    return readSale(conn, id);
  });
}

/** The picture sales attached, for whoever checks the payment. */
export async function proofImageOf(id: string) {
  const row = await queryOne<{
    image: Buffer | null;
    image_type: string | null;
  }>(
    pool,
    "SELECT image, image_type FROM sale_payment_proofs WHERE sale_id = ?",
    [id],
  );
  if (!row?.image || !row.image_type)
    throw notFound("No screenshot was attached to this invoice.");
  return { type: row.image_type, data: row.image };
}

export const confirmPaymentInput = z.object({
  account: z
    .enum(["momo", "bank", "cash"], {
      error: "Choose where the MoMo money landed.",
    })
    .default("momo"),
});

/**
 * Cashier checks the MoMo screenshot sales attached. If it matches, the invoice is marked paid
 * and the amount is posted to the MoMo (or chosen) account.
 */
export async function confirmMomoPayment(
  actor: Actor & { role: Role },
  id: string,
  input: z.output<typeof confirmPaymentInput>,
) {
  if (!canConfirmMomoPayment(actor.role))
    throw forbidden(
      "The online cashier, payments officer, manager, or owner marks MoMo as paid.",
    );
  return withTransaction(async (conn) => {
    const row = await queryOne<SaleRow>(
      conn,
      "SELECT * FROM sales WHERE id = ? FOR UPDATE",
      [id],
    );
    if (!row) throw notFound("No invoice with that id.");
    if (row.channel !== "WhatsApp")
      throw badRequest(
        "Only WhatsApp invoices use MoMo screenshot confirmation.",
      );
    if (row.payment === "Paid") throw conflict("This invoice is already paid.");
    const waiting =
      row.status === "Pending" ||
      row.status === "Awaiting payment" ||
      row.status === "Accepted";
    // COD / mid-delivery: customer paid MoMo to the shop while packing or with the rider.
    const inFlight = [
      "Ready for packing",
      "Packing",
      "Packed",
      "Ready for rider",
      "Out for delivery",
      "Delivery failed",
    ].includes(row.status);
    if (!waiting && !inFlight)
      throw badRequest("This invoice is not waiting for a MoMo check.");
    const proof = await queryOne<ProofRow & { id: number }>(
      conn,
      "SELECT id, file_name, note, verdict, submitted_by, reviewed_by FROM sale_payment_proofs WHERE sale_id = ? FOR UPDATE",
      [id],
    );
    if (!proof || proof.verdict === "Rejected")
      throw badRequest(
        "Sales must attach the MoMo screenshot before the online cashier marks it paid.",
      );
    await run(
      conn,
      `UPDATE sale_payment_proofs
          SET verdict = 'Verified', reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP(3)
        WHERE sale_id = ?`,
      [actor.name, id],
    );
    // Waiting invoices go to packing. In-flight ones keep their stage so the rider still sees them.
    if (waiting)
      await run(
        conn,
        "UPDATE sales SET status = 'Ready for packing', payment = 'Paid' WHERE id = ?",
        [id],
      );
    else
      await run(conn, "UPDATE sales SET payment = 'Paid' WHERE id = ?", [id]);
    await run(
      conn,
      "INSERT INTO sale_payments (sale_id, method, amount) VALUES (?, 'MoMo', ?)",
      [id, round2(row.charged)],
    );
    // The online cashier has no choice: online MoMo always goes into the MoMo wallet.
    const account = actor.role === "online_cashier" ? "momo" : input.account;
    if (account === "momo" || account === "bank")
      await postWalletMovement(conn, {
        account,
        amount: round2(row.charged),
        kind: "Sale",
        reference: id,
        note: `WhatsApp MoMo · ${proof.file_name}`,
        by: actor.name,
      });
    if (row.customer_id)
      await run(
        conn,
        `UPDATE customers
            SET orders_count = orders_count + 1,
                total_spent = total_spent + ?
          WHERE id = ?`,
        [round2(row.charged), row.customer_id],
      );
    await logAudit(conn, actor, {
      area: "Finance",
      action: "MoMo marked paid",
      detail: waiting
        ? `${id} · ${money(row.charged)} · ${proof.file_name} · sent to packing`
        : `${id} · ${money(row.charged)} · ${proof.file_name} · paid while ${row.status}`,
      level: "Sensitive",
    });
    return readSale(conn, id);
  });
}

/**
 * Sales marks a Within Accra invoice as pay on delivery and sends it straight to packing.
 * No cashier approval first — the customer pays at the door, or MoMo later for the cashier to verify.
 */
export async function sendToCashierCod(
  actor: Actor & { role: Role },
  id: string,
) {
  if (!canAccess(actor.role, "phone-orders"))
    throw forbidden("Your role cannot mark phone invoices as pay on delivery.");
  return withTransaction(async (conn) => {
    const row = await queryOne<SaleRow>(
      conn,
      "SELECT * FROM sales WHERE id = ? FOR UPDATE",
      [id],
    );
    if (!row) throw notFound("No invoice with that id.");
    if (row.channel !== "WhatsApp")
      throw badRequest(
        "Only WhatsApp invoices can be marked pay on delivery this way.",
      );
    if (row.payment === "Paid") throw conflict("This invoice is already paid.");
    if (row.status === "Cancelled" || row.status === "Returned")
      throw badRequest("This invoice is closed.");
    if (!/^Within Accra\b/.test(row.delivery_location ?? ""))
      throw badRequest("Pay on delivery is only for Within Accra deliveries.");
    if (row.cash_on_delivery && row.status === "Ready for packing")
      return readSale(conn, id);
    const proof = await queryOne<{ verdict: string }>(
      conn,
      "SELECT verdict FROM sale_payment_proofs WHERE sale_id = ?",
      [id],
    );
    if (proof && proof.verdict !== "Rejected")
      throw badRequest(
        "A MoMo screenshot is already with the cashier for this invoice.",
      );
    await run(
      conn,
      "UPDATE sales SET cash_on_delivery = 1, status = 'Ready for packing' WHERE id = ?",
      [id],
    );
    await logAudit(conn, actor, {
      area: "Sales",
      action: "Pay on delivery · sent to packing",
      detail: `${id} · ${money(row.charged)} unpaid · Within Accra · pay on delivery`,
    });
    return readSale(conn, id);
  });
}

/**
 * Cash on delivery: the online cashier approves an unpaid invoice for packing. No MoMo proof is
 * needed and no money is posted. The rider collects it at the door.
 */
export async function approveCashOnDelivery(
  actor: Actor & { role: Role },
  id: string,
) {
  if (!canConfirmMomoPayment(actor.role))
    throw forbidden(
      "The online cashier, payments officer, manager, or owner approves cash-on-delivery orders.",
    );
  return withTransaction(async (conn) => {
    const row = await queryOne<SaleRow>(
      conn,
      "SELECT * FROM sales WHERE id = ? FOR UPDATE",
      [id],
    );
    if (!row) throw notFound("No invoice with that id.");
    if (row.channel !== "WhatsApp" || !row.cash_on_delivery)
      throw badRequest(
        "Only cash-on-delivery invoices can be approved without a payment proof.",
      );
    if (row.payment === "Paid") throw conflict("This invoice is already paid.");
    const waiting =
      row.status === "Pending" ||
      row.status === "Awaiting payment" ||
      row.status === "Accepted";
    if (!waiting)
      throw badRequest("This invoice is not waiting for the cashier.");
    await run(
      conn,
      "UPDATE sales SET status = 'Ready for packing' WHERE id = ?",
      [id],
    );
    await logAudit(conn, actor, {
      area: "Sales",
      action: "Cash on delivery approved",
      detail: `${id} · ${money(row.charged)} unpaid · sent to packing · rider collects`,
      level: "Sensitive",
    });
    return readSale(conn, id);
  });
}

export const rejectPaymentInput = z.object({
  reason: text("Reason", 200),
});

/**
 * The online cashier cannot match the MoMo proof to the invoice. It goes back to sales with the
 * reason in the note, and sales attaches a clearer one.
 */
export async function rejectMomoPayment(
  actor: Actor & { role: Role },
  id: string,
  input: z.output<typeof rejectPaymentInput>,
) {
  if (!canConfirmMomoPayment(actor.role))
    throw forbidden(
      "The online cashier, payments officer, manager, or owner checks MoMo payments.",
    );
  return withTransaction(async (conn) => {
    const row = await queryOne<SaleRow>(
      conn,
      "SELECT * FROM sales WHERE id = ? FOR UPDATE",
      [id],
    );
    if (!row) throw notFound("No invoice with that id.");
    if (row.payment === "Paid") throw conflict("This invoice is already paid.");
    const proof = await queryOne<ProofRow>(
      conn,
      "SELECT file_name, note, verdict, submitted_by, reviewed_by FROM sale_payment_proofs WHERE sale_id = ? FOR UPDATE",
      [id],
    );
    if (!proof || proof.verdict !== "Submitted")
      throw badRequest("There is no MoMo proof waiting to be checked.");
    const reason = input.reason.trim();
    await run(
      conn,
      `UPDATE sale_payment_proofs
          SET verdict = 'Rejected', note = ?, reviewed_by = ?, reviewed_at = CURRENT_TIMESTAMP(3)
        WHERE sale_id = ?`,
      [`Rejected: ${reason}`.slice(0, 300), actor.name, id],
    );
    await logAudit(conn, actor, {
      area: "Finance",
      action: "MoMo proof rejected",
      detail: `${id} · ${proof.file_name} · ${reason}`,
      level: "Sensitive",
    });
    return readSale(conn, id);
  });
}

async function unitsNeeded(conn: Db, saleId: string) {
  const lines = await query<{
    product_id: string | null;
    combo_id: string | null;
    quantity: number;
    units_each: number;
    name: string;
  }>(
    conn,
    "SELECT product_id, combo_id, quantity, units_each, name FROM sale_lines WHERE sale_id = ? ORDER BY line_no",
    [saleId],
  );
  const needed = new Map<string, number>();
  for (const line of lines) {
    if (line.name === "Delivery") continue;
    if (line.product_id) {
      needed.set(
        line.product_id,
        (needed.get(line.product_id) ?? 0) + line.quantity * line.units_each,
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
      needed.set(
        part.product_id,
        (needed.get(part.product_id) ?? 0) + part.quantity * line.quantity,
      );
  }
  return needed;
}

/**
 * Packer starts a paid invoice from the packing bay list.
 * Stock is taken for packing the first time the job is opened.
 */
export async function startPackJob(actor: Actor & { role: Role }, id: string) {
  if (!canPackRole(actor.role))
    throw forbidden(
      "Packing is done by the packing team, a manager, or the owner.",
    );
  return withTransaction(async (conn) => {
    const row = await queryOne<SaleRow>(
      conn,
      "SELECT * FROM sales WHERE id = ? FOR UPDATE",
      [id],
    );
    if (!row) throw notFound("No invoice with that id.");
    if (row.channel !== "WhatsApp")
      throw badRequest("Only WhatsApp invoices are packed from this list.");
    if (row.payment !== "Paid" && !row.cash_on_delivery)
      throw badRequest("Only paid or cash-on-delivery invoices go to packing.");
    const packable =
      row.status === "Payment checked" ||
      row.status === "Ready for packing" ||
      row.status === "Packing";
    if (!packable)
      throw badRequest("This invoice is not on the packing list yet.");

    const existing = await queryOne<PackJobRow>(
      conn,
      "SELECT stage, packer, checker, bags, scanned_json, missing_json FROM sale_pack_jobs WHERE sale_id = ? FOR UPDATE",
      [id],
    );
    if (existing?.stage === "Verified")
      throw badRequest("This order has already been checked.");
    if (existing?.stage === "Packed") return readSale(conn, id);
    if (existing?.stage === "Packing" && existing.packer !== actor.name)
      throw conflict(`${existing.packer} is already packing this order.`);

    if (!existing) {
      const needed = await unitsNeeded(conn, id);
      for (const productId of [...needed.keys()].sort()) {
        const units = needed.get(productId)!;
        await moveStock(conn, productId, -units, {
          kind: "Taken for packing",
          reference: id,
          by: actor.name,
          note: "Reserved for packing bay",
        });
      }
      await run(
        conn,
        `INSERT INTO sale_pack_jobs (sale_id, stage, packer, bags, scanned_json, missing_json)
         VALUES (?, 'Packing', ?, 0, '{}', '{}')`,
        [id, actor.name],
      );
    }
    await run(conn, "UPDATE sales SET status = 'Packing' WHERE id = ?", [id]);
    await logAudit(conn, actor, {
      area: "Fulfilment",
      action: "Packing started",
      detail: `${id} · ${actor.name}`,
    });
    return readSale(conn, id);
  });
}

export const completePackInput = z.object({
  bags: wholeNumber("Bags").min(1, "Enter how many bags were packed.").max(100),
  scanned: z.record(z.string(), z.number().int().min(0)).default({}),
  missing: z.record(z.string(), z.string().max(200)).default({}),
});

/** Packer finishes the bag and sends it for a second-person check. */
export async function completePackJob(
  actor: Actor & { role: Role },
  id: string,
  input: z.output<typeof completePackInput>,
) {
  if (!canPackRole(actor.role))
    throw forbidden(
      "Packing is done by the packing team, a manager, or the owner.",
    );
  return withTransaction(async (conn) => {
    const row = await queryOne<SaleRow>(
      conn,
      "SELECT * FROM sales WHERE id = ? FOR UPDATE",
      [id],
    );
    if (!row) throw notFound("No invoice with that id.");
    const job = await queryOne<PackJobRow>(
      conn,
      "SELECT stage, packer, checker, bags, scanned_json, missing_json FROM sale_pack_jobs WHERE sale_id = ? FOR UPDATE",
      [id],
    );
    if (!job || job.stage !== "Packing")
      throw badRequest("Start packing this order before finishing it.");
    if (job.packer !== actor.name && actor.role === "packer")
      throw forbidden("Only the packer on this order can finish it.");
    await run(
      conn,
      `UPDATE sale_pack_jobs
          SET stage = 'Packed', bags = ?, scanned_json = ?, missing_json = ?
        WHERE sale_id = ?`,
      [
        input.bags,
        JSON.stringify(input.scanned),
        JSON.stringify(input.missing),
        id,
      ],
    );
    await run(conn, "UPDATE sales SET status = 'Packed' WHERE id = ?", [id]);
    await logAudit(conn, actor, {
      area: "Fulfilment",
      action: "Packing finished",
      detail: `${id} · ${input.bags} bag(s) · waiting for check`,
    });
    return readSale(conn, id);
  });
}

/**
 * The packer un-ticks "packed" before anyone has checked it. The order goes back to packing, with
 * the scanned items and bags kept. Once it is checked it cannot be undone here.
 */
export async function undoPackJob(actor: Actor & { role: Role }, id: string) {
  if (!canPackRole(actor.role))
    throw forbidden("Packing is done by the packing team, a manager, or the owner.");
  return withTransaction(async (conn) => {
    const row = await queryOne<SaleRow>(conn, "SELECT * FROM sales WHERE id = ? FOR UPDATE", [id]);
    if (!row) throw notFound("No invoice with that id.");
    const job = await queryOne<PackJobRow>(
      conn,
      "SELECT stage, packer, checker, bags, scanned_json, missing_json FROM sale_pack_jobs WHERE sale_id = ? FOR UPDATE",
      [id],
    );
    if (!job) throw badRequest("This order has not been packed.");
    if (job.stage === "Verified")
      throw badRequest("This order has already been checked, so it cannot be un-packed.");
    if (job.stage !== "Packed") throw badRequest("This order is not marked packed.");
    if (job.packer !== actor.name && actor.role === "packer")
      throw forbidden("Only the packer who ticked this order can un-tick it.");
    if (row.rider) throw conflict(`${row.rider} has already taken this order for delivery.`);
    await run(conn, "UPDATE sale_pack_jobs SET stage = 'Packing' WHERE sale_id = ?", [id]);
    await run(conn, "UPDATE sales SET status = 'Packing' WHERE id = ?", [id]);
    await logAudit(conn, actor, {
      area: "Fulfilment",
      action: "Packed un-ticked",
      detail: `${id} · un-ticked by ${actor.name} · back to packing`,
    });
    return readSale(conn, id);
  });
}

/** A second packer checks the bag; the order becomes ready for a rider. */
export async function checkPackJob(actor: Actor & { role: Role }, id: string) {
  if (!canPackRole(actor.role))
    throw forbidden(
      "Packing checks are done by the packing team, a manager, or the owner.",
    );
  return withTransaction(async (conn) => {
    const row = await queryOne<SaleRow>(
      conn,
      "SELECT * FROM sales WHERE id = ? FOR UPDATE",
      [id],
    );
    if (!row) throw notFound("No invoice with that id.");
    const job = await queryOne<PackJobRow>(
      conn,
      "SELECT stage, packer, checker, bags, scanned_json, missing_json FROM sale_pack_jobs WHERE sale_id = ? FOR UPDATE",
      [id],
    );
    if (!job || job.stage !== "Packed")
      throw badRequest("Finish packing before the check.");
    if (job.packer === actor.name)
      throw badRequest("A different person must check this bag.");
    await run(
      conn,
      "UPDATE sale_pack_jobs SET stage = 'Verified', checker = ? WHERE sale_id = ?",
      [actor.name, id],
    );
    await run(
      conn,
      "UPDATE sales SET status = 'Ready for rider' WHERE id = ?",
      [id],
    );
    await logAudit(conn, actor, {
      area: "Fulfilment",
      action: "Packing checked",
      detail: `${id} · checked by ${actor.name} · ready for rider`,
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
        throw badRequest(
          `${combo.name} cannot be charged above its combo price.`,
        );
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
      throw badRequest(
        `${product.name} is not sold in packs of ${line.unitsEach}.`,
      );
    const shelf =
      input.channel === "Wholesale" ? product.wholesale_price : product.price;
    if (shelf === null || product.cost === null)
      throw badRequest(
        `${product.name} has no ${input.channel.toLowerCase()} price yet. Set it under Pricing before selling.`,
      );
    const listPrice = round2(Number(shelf) * line.unitsEach);
    if (!line.free && line.price > listPrice + 0.001)
      throw badRequest(
        `${product.name} cannot be charged above its shelf price.`,
      );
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
  // Phone invoices do not take stock yet, but they must not be raised for empty shelves.
  const needed = new Map<string, number>();
  for (const line of prepared) {
    if (!line.productId) continue;
    for (const part of line.take)
      needed.set(
        part.productId,
        (needed.get(part.productId) ?? 0) + part.units,
      );
  }
  for (const productId of [...needed.keys()].sort()) {
    const product = byId.get(productId)!;
    const units = needed.get(productId)!;
    if (product.stock < units)
      throw badRequest(
        product.stock <= 0
          ? `${product.name} is out of stock.`
          : `${product.name} only has ${product.stock} in stock.`,
      );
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
