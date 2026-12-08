import { beforeEach, describe, expect, it } from "vitest";
import { pool, query, queryOne } from "../src/db/pool.js";
import {
  api,
  auditActions,
  makeProduct,
  openTillRow,
  resetDb,
  signedIn,
  stockOf,
} from "./helpers.js";

beforeEach(async () => {
  await resetDb();
  await openTillRow();
});

async function makeCustomer(
  input: {
    id?: string;
    name?: string;
    type?: "Retail" | "Wholesale";
    limit?: number;
    balance?: number;
  } = {},
) {
  const id = input.id ?? "CUS-0001";
  const name = input.name ?? "Ama Mensah";
  await pool.query(
    `INSERT INTO customers (id, name, initials, type, credit_limit, balance) VALUES (?, ?, 'AM', ?, ?, ?)`,
    [id, name, input.type ?? "Retail", input.limit ?? 0, input.balance ?? 0],
  );
  return { id, name };
}

const sell = (bearer: string, body: object) =>
  api().post("/sales").set("Authorization", bearer).send(body);

const retail = (productId = "PRD-001", extra: object = {}) => ({
  channel: "Retail",
  lines: [{ productId, quantity: 1, unitsEach: 1, price: 100, free: false }],
  payments: [{ method: "Cash", amount: 100 }],
  note: "",
  ...extra,
});

describe("counter sales", () => {
  it("takes the units off the shelf, counts them as sold, and writes the sale", async () => {
    await makeProduct({
      id: "PRD-001",
      name: "Lattafa Khamrah · 100ml",
      price: 100,
      cost: 60,
      stock: 10,
    });
    await makeCustomer();
    const cashier = await signedIn("cashier");
    const res = await sell(
      cashier.bearer,
      retail("PRD-001", { customerId: "CUS-0001" }),
    );
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: "CD-0001",
      invoiceId: "INV-0001",
      customer: "Ama Mensah",
      channel: "Retail",
      status: "Delivered",
      payment: "Paid",
      charged: 100,
      issuedBy: cashier.name,
    });
    expect(res.body.lines[0]).toMatchObject({
      itemId: "PRD-001",
      quantity: 1,
      listPrice: 100,
      price: 100,
      unitCost: 60,
    });
    expect(res.body.stock).toEqual([{ id: "PRD-001", stock: 9, sold: 1 }]);
    expect(res.body.buyer).toMatchObject({ balance: 0, orders: 1, spent: 100 });
    expect(await stockOf("PRD-001")).toBe(9);
    const movement = await queryOne<{
      kind: string;
      quantity_change: number;
      reference: string;
    }>(
      pool,
      "SELECT kind, quantity_change, reference FROM stock_movements WHERE kind = 'Sale'",
    );
    expect(movement).toMatchObject({
      kind: "Sale",
      quantity_change: -1,
      reference: "CD-0001",
    });
    expect(await auditActions()).toContain("Completed sale");
  });

  it("refuses a sale the shelf cannot cover, and saves nothing", async () => {
    await makeProduct({
      id: "PRD-001",
      name: "Lattafa Khamrah · 100ml",
      price: 100,
      stock: 1,
    });
    const cashier = await signedIn("cashier");
    const res = await sell(
      cashier.bearer,
      retail("PRD-001", {
        lines: [
          {
            productId: "PRD-001",
            quantity: 2,
            unitsEach: 1,
            price: 100,
            free: false,
          },
        ],
        payments: [{ method: "Cash", amount: 200 }],
      }),
    );
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/only has 1/);
    expect(await stockOf("PRD-001")).toBe(1);
    expect(await queryOne(pool, "SELECT id FROM sales")).toBeNull();
  });

  it("charges the wholesale pack price and adds credit to what the buyer owes", async () => {
    await makeProduct({
      id: "PRD-002",
      name: "California Scents · Cherry",
      price: 2850,
      cost: 2100,
      stock: 20,
    });
    await makeCustomer({
      id: "CUS-0002",
      name: "Nana Perfumes",
      type: "Wholesale",
      limit: 20000,
      balance: 1000,
    });
    const sales = await signedIn("sales");
    const res = await sell(sales.bearer, {
      channel: "Wholesale",
      customerId: "CUS-0002",
      lines: [
        {
          productId: "PRD-002",
          quantity: 1,
          unitsEach: 6,
          price: 15600,
          free: false,
        },
      ],
      payments: [{ method: "Credit", amount: 15600 }],
      note: "",
    });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      channel: "Wholesale",
      status: "Processing",
      payment: "Credit",
      charged: 15600,
    });
    expect(res.body.lines[0]).toMatchObject({
      name: "California Scents · Cherry · Box of 6",
      listPrice: 15600,
      unitCost: 12600,
    });
    expect(res.body.buyer.balance).toBe(16600);
    expect(await stockOf("PRD-002")).toBe(14);
  });

  it("holds a sale that would pass the credit limit, and saves it once a manager approves", async () => {
    await makeProduct({
      id: "PRD-001",
      name: "Lattafa Khamrah · 100ml",
      price: 100,
      stock: 5,
    });
    await makeCustomer({ type: "Wholesale", limit: 50, balance: 0 });
    const sales = await signedIn("sales");
    const body = {
      channel: "Wholesale",
      customerId: "CUS-0001",
      lines: [
        {
          productId: "PRD-001",
          quantity: 1,
          unitsEach: 1,
          price: 100,
          free: false,
        },
      ],
      payments: [{ method: "Credit", amount: 100 }],
      note: "",
    };
    const held = await sell(sales.bearer, body);
    expect(held.status).toBe(409);
    expect(held.body.code).toBe("approval");
    expect(held.body.message).toMatch(/above the/);
    expect(await stockOf("PRD-001")).toBe(5);

    const forced = await sell(sales.bearer, { ...body, approved: true });
    expect(forced.status).toBe(403);
    expect(await stockOf("PRD-001")).toBe(5);

    const manager = await signedIn("manager");
    const done = await sell(manager.bearer, { ...body, approved: true });
    expect(done.status).toBe(201);
    expect(done.body.buyer.balance).toBe(100);
    expect(await stockOf("PRD-001")).toBe(4);
  });

  it("needs a reason for a discount, and will not charge above the shelf price", async () => {
    await makeProduct({
      id: "PRD-001",
      name: "Lattafa Khamrah · 100ml",
      price: 100,
      stock: 5,
    });
    const cashier = await signedIn("cashier");
    const cheap = await sell(
      cashier.bearer,
      retail("PRD-001", {
        lines: [
          {
            productId: "PRD-001",
            quantity: 1,
            unitsEach: 1,
            price: 80,
            free: false,
          },
        ],
        payments: [{ method: "Cash", amount: 80 }],
      }),
    );
    expect(cheap.status).toBe(400);
    expect(cheap.body.message).toMatch(/why this discount/);

    const explained = await sell(
      cashier.bearer,
      retail("PRD-001", {
        lines: [
          {
            productId: "PRD-001",
            quantity: 1,
            unitsEach: 1,
            price: 80,
            free: false,
          },
        ],
        payments: [{ method: "Cash", amount: 80 }],
        note: "Bottle was dusty",
      }),
    );
    expect(explained.status).toBe(201);
    expect(await auditActions()).toContain("Discount or free item given");

    const high = await sell(
      cashier.bearer,
      retail("PRD-001", {
        lines: [
          {
            productId: "PRD-001",
            quantity: 1,
            unitsEach: 1,
            price: 120,
            free: false,
          },
        ],
        payments: [{ method: "Cash", amount: 120 }],
      }),
    );
    expect(high.status).toBe(400);
    expect(high.body.message).toMatch(/shelf price/);
  });

  it("marks serial numbers sold with the sale", async () => {
    await makeProduct({
      id: "PRD-001",
      name: "Lattafa Khamrah · 100ml",
      price: 100,
      stock: 3,
      tracked: true,
    });
    const cashier = await signedIn("cashier");
    const res = await sell(
      cashier.bearer,
      retail("PRD-001", {
        lines: [
          {
            productId: "PRD-001",
            quantity: 2,
            unitsEach: 1,
            price: 100,
            free: false,
          },
        ],
        payments: [{ method: "Cash", amount: 200 }],
      }),
    );
    expect(res.status).toBe(201);
    const serials = await query<{ status: string; reference: string }>(
      pool,
      "SELECT status, reference FROM serial_units WHERE product_id = 'PRD-001' ORDER BY serial",
    );
    expect(
      serials.filter(
        (unit) => unit.status === "Sold" && unit.reference === "CD-0001",
      ),
    ).toHaveLength(2);
    expect(serials.filter((unit) => unit.status === "In stock")).toHaveLength(
      1,
    );
  });

  it("lets a cashier sell retail, and keeps them off wholesale", async () => {
    await makeProduct({
      id: "PRD-001",
      name: "Lattafa Khamrah · 100ml",
      price: 100,
      stock: 2,
    });
    await makeCustomer({ type: "Wholesale", limit: 500 });
    const cashier = await signedIn("cashier");
    const walkIn = await sell(cashier.bearer, retail());
    expect(walkIn.status).toBe(201);
    expect(walkIn.body.customer).toBe("Walk-in");
    expect(walkIn.body.buyer).toBeNull();

    const wholesale = await sell(cashier.bearer, {
      channel: "Wholesale",
      customerId: "CUS-0001",
      lines: [
        {
          productId: "PRD-001",
          quantity: 1,
          unitsEach: 1,
          price: 100,
          free: false,
        },
      ],
      payments: [{ method: "Cash", amount: 100 }],
    });
    expect(wholesale.status).toBe(403);
  });

  it("refuses the counter to a rider", async () => {
    const rider = await signedIn("rider");
    const res = await sell(rider.bearer, retail());
    expect(res.status).toBe(403);
  });
});

describe("returns", () => {
  it("puts the units and their serial numbers back, and will not return the sale twice", async () => {
    await makeProduct({
      id: "PRD-001",
      name: "Lattafa Khamrah · 100ml",
      price: 100,
      stock: 3,
      tracked: true,
    });
    const cashier = await signedIn("cashier");
    const sale = await sell(
      cashier.bearer,
      retail("PRD-001", {
        lines: [
          {
            productId: "PRD-001",
            quantity: 2,
            unitsEach: 1,
            price: 100,
            free: false,
          },
        ],
        payments: [{ method: "Cash", amount: 200 }],
      }),
    );
    expect(sale.status).toBe(201);

    const back = await api()
      .post("/sales/CD-0001/return")
      .set("Authorization", cashier.bearer);
    expect(back.status).toBe(200);
    expect(back.body).toMatchObject({
      id: "CD-0001",
      status: "Returned",
      charged: 200,
    });
    expect(back.body.stock).toEqual([{ id: "PRD-001", stock: 3, sold: 0 }]);
    expect(await stockOf("PRD-001")).toBe(3);
    const serials = await query<{ status: string; reference: string }>(
      pool,
      "SELECT status, reference FROM serial_units WHERE product_id = 'PRD-001'",
    );
    expect(
      serials.every(
        (unit) => unit.status === "In stock" && unit.reference === "",
      ),
    ).toBe(true);
    expect(await auditActions()).toContain("Sale returned");

    const again = await api()
      .post("/sales/CD-0001/return")
      .set("Authorization", cashier.bearer);
    expect(again.status).toBe(409);
    expect(again.body.message).toMatch(/already been returned/);
    expect(await stockOf("PRD-001")).toBe(3);
  });

  it("takes the credit off what the buyer owes", async () => {
    await makeProduct({
      id: "PRD-001",
      name: "Lattafa Khamrah · 100ml",
      price: 100,
      stock: 2,
    });
    await makeCustomer({ type: "Wholesale", limit: 500, balance: 40 });
    const sales = await signedIn("sales");
    await sell(sales.bearer, {
      channel: "Wholesale",
      customerId: "CUS-0001",
      lines: [
        {
          productId: "PRD-001",
          quantity: 1,
          unitsEach: 1,
          price: 100,
          free: false,
        },
      ],
      payments: [{ method: "Credit", amount: 100 }],
      note: "",
    });
    const back = await api()
      .post("/sales/CD-0001/return")
      .set("Authorization", sales.bearer);
    expect(back.status).toBe(200);
    expect(back.body.buyer).toMatchObject({ balance: 40, orders: 0, spent: 0 });
  });

  it("keeps a cashier from returning a wholesale sale", async () => {
    await makeProduct({
      id: "PRD-001",
      name: "Lattafa Khamrah · 100ml",
      price: 100,
      stock: 2,
    });
    await makeCustomer({ type: "Wholesale", limit: 500 });
    const sales = await signedIn("sales");
    await sell(sales.bearer, {
      channel: "Wholesale",
      customerId: "CUS-0001",
      lines: [
        {
          productId: "PRD-001",
          quantity: 1,
          unitsEach: 1,
          price: 100,
          free: false,
        },
      ],
      payments: [{ method: "Cash", amount: 100 }],
    });
    const cashier = await signedIn("cashier");
    const res = await api()
      .post("/sales/CD-0001/return")
      .set("Authorization", cashier.bearer);
    expect(res.status).toBe(403);
    expect(await stockOf("PRD-001")).toBe(1);
  });
});
