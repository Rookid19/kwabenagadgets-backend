import { beforeEach, describe, expect, it } from "vitest";
import { pool, queryOne } from "../src/db/pool.js";
import { api, makeProduct, openTillRow, resetDb, signedIn, stockOf } from "./helpers.js";

beforeEach(async () => {
  await resetDb();
  await openTillRow();
});

describe("WhatsApp phone invoices", () => {
  it("lets sales raise a pending invoice without taking stock", async () => {
    await makeProduct({ id: "PRD-001", name: "Lattafa Khamrah", price: 100, cost: 60, stock: 10 });
    await pool.query(
      `INSERT INTO customers (id, name, initials, type, credit_limit, balance, phone) VALUES ('CUS-0001', 'Ama Mensah', 'AM', 'Retail', 0, 0, '0245550141')`,
    );
    const sales = await signedIn("sales");
    const res = await api()
      .post("/sales/invoices")
      .set("Authorization", sales.bearer)
      .send({
        phone: "024 555 0141",
        lines: [{ productId: "PRD-001", quantity: 2, unitsEach: 1, price: 95, free: false }],
        deliveryFee: 20,
        note: "Agreed 95 each on WhatsApp",
      });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: "CD-0001",
      invoiceId: "INV-0001",
      customer: "Ama Mensah",
      channel: "WhatsApp",
      status: "Pending",
      payment: "Pending",
      charged: 210,
      issuedBy: sales.name,
    });
    expect(res.body.lines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ itemId: "PRD-001", quantity: 2, price: 95, listPrice: 100 }),
        expect.objectContaining({ name: "Delivery", price: 20 }),
      ]),
    );
    expect(await stockOf("PRD-001")).toBe(10);
    expect(res.body.payments).toEqual([]);
  });

  it("keeps the delivery location on the invoice and in the order list", async () => {
    await makeProduct({ id: "PRD-001", name: "Lattafa Khamrah", price: 100, cost: 60, stock: 5 });
    const sales = await signedIn("sales");
    const res = await api()
      .post("/sales/invoices")
      .set("Authorization", sales.bearer)
      .send({
        phone: "0551234567",
        lines: [{ productId: "PRD-001", quantity: 1, price: 100, free: false }],
        location: "  East Legon, near the mall  ",
      });
    expect(res.status).toBe(201);
    expect(res.body.location).toBe("East Legon, near the mall");
    const list = await api().get("/sales").set("Authorization", sales.bearer);
    expect(list.body.items[0]).toMatchObject({ id: res.body.id, location: "East Legon, near the mall" });
  });

  it("refuses a phone number that is not 10 digits starting with 0", async () => {
    await makeProduct({ id: "PRD-001", name: "Lattafa Khamrah", price: 100, cost: 60, stock: 5 });
    const sales = await signedIn("sales");
    for (const phone of ["024555014", "02455501411", "2245550141", "+233245550141"]) {
      const res = await api()
        .post("/sales/invoices")
        .set("Authorization", sales.bearer)
        .send({
          phone,
          lines: [{ productId: "PRD-001", quantity: 1, price: 100, free: false }],
        });
      expect(res.status, phone).toBe(400);
    }
  });

  it("opens a new customer from the phone number when none exists yet", async () => {
    await makeProduct({ id: "PRD-001", name: "Lattafa Khamrah", price: 100, cost: 60, stock: 5 });
    const sales = await signedIn("sales");
    const res = await api()
      .post("/sales/invoices")
      .set("Authorization", sales.bearer)
      .send({
        phone: "0551234567",
        lines: [{ productId: "PRD-001", quantity: 1, price: 100, free: false }],
      });
    expect(res.status).toBe(201);
    expect(res.body.customer).toBe("0551234567");
    const customer = await queryOne<{ phone: string; type: string }>(
      pool,
      "SELECT phone, type FROM customers WHERE phone = '0551234567'",
    );
    expect(customer).toMatchObject({ phone: "0551234567", type: "Retail" });
  });

  it("needs a phone number and a note when the price is cut", async () => {
    await makeProduct({ id: "PRD-001", name: "Lattafa Khamrah", price: 100, cost: 60, stock: 5 });
    const sales = await signedIn("sales");
    expect(
      (
        await api()
          .post("/sales/invoices")
          .set("Authorization", sales.bearer)
          .send({
            phone: "0245550141",
            lines: [{ productId: "PRD-001", quantity: 1, price: 80, free: false }],
            note: "",
          })
      ).status,
    ).toBe(400);
    expect(
      (
        await api()
          .post("/sales/invoices")
          .set("Authorization", sales.bearer)
          .send({
            lines: [{ productId: "PRD-001", quantity: 1, price: 100, free: false }],
          })
      ).status,
    ).toBe(400);
  });

  it("refuses an invoice when the product has no stock", async () => {
    await makeProduct({ id: "PRD-001", name: "Lattafa Khamrah", price: 100, cost: 60, stock: 0 });
    const sales = await signedIn("sales");
    const res = await api()
      .post("/sales/invoices")
      .set("Authorization", sales.bearer)
      .send({
        phone: "0245550141",
        lines: [{ productId: "PRD-001", quantity: 1, price: 100, free: false }],
      });
    expect(res.status).toBe(400);
    expect(String(res.body.error ?? res.body.message ?? "")).toMatch(/out of stock/i);
  });

  it("keeps phone invoices to roles that can open WhatsApp & phone", async () => {
    await makeProduct({ id: "PRD-001", price: 100, cost: 60, stock: 5 });
    const packer = await signedIn("packer");
    expect(
      (
        await api()
          .post("/sales/invoices")
          .set("Authorization", packer.bearer)
          .send({
            phone: "0245550141",
            lines: [{ productId: "PRD-001", quantity: 1, price: 100, free: false }],
          })
      ).status,
    ).toBe(403);
  });

  it("refuses returning a pending WhatsApp invoice from the counter", async () => {
    await makeProduct({ id: "PRD-001", price: 100, cost: 60, stock: 5 });
    const sales = await signedIn("sales");
    await api()
      .post("/sales/invoices")
      .set("Authorization", sales.bearer)
      .send({
        phone: "0245550199",
        lines: [{ productId: "PRD-001", quantity: 1, price: 100, free: false }],
      });
    const manager = await signedIn("manager");
    const back = await api()
      .post("/sales/CD-0001/return")
      .set("Authorization", manager.bearer);
    expect(back.status).toBe(400);
    expect(await queryOne<{ status: string }>(pool, "SELECT status FROM sales WHERE id = 'CD-0001'"))
      .toMatchObject({ status: "Pending" });
  });
});
