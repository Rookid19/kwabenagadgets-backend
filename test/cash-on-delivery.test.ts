import { beforeEach, describe, expect, it } from "vitest";
import { pool, queryOne } from "../src/db/pool.js";
import {
  api,
  makeProduct,
  openTillRow,
  resetDb,
  signedIn,
  stockOf,
} from "./helpers.js";

beforeEach(async () => {
  await resetDb();
  await openTillRow();
  await makeProduct({
    id: "PRD-001",
    name: "Lattafa Khamrah",
    price: 100,
    cost: 60,
    stock: 10,
  });
});

async function invoice(cashOnDelivery: boolean) {
  const sales = await signedIn("sales");
  const res = await api()
    .post("/sales/invoices")
    .set("Authorization", sales.bearer)
    .send({
      phone: "0245550141",
      lines: [{ productId: "PRD-001", quantity: 1, price: 100, free: false }],
      deliveryFee: 0,
      location: "Within Accra · East Legon",
      cashOnDelivery,
    });
  expect(res.status).toBe(201);
  return { sales, id: res.body.id as string, body: res.body };
}

describe("cash on delivery (within Accra)", () => {
  it("creates an unpaid invoice ready for packing, with no proof", async () => {
    const { body } = await invoice(true);
    expect(body).toMatchObject({
      status: "Ready for packing",
      payment: "Pending",
      cashOnDelivery: true,
      proof: null,
    });
  });

  it("does not flag an ordinary invoice", async () => {
    const { body } = await invoice(false);
    expect(body.cashOnDelivery).toBe(false);
  });

  it("lets the packer start it unpaid without a cashier approval", async () => {
    const { id } = await invoice(true);
    const moved = await queryOne<{ n: number }>(
      pool,
      "SELECT COUNT(*) AS n FROM account_movements",
    );
    expect(Number(moved?.n)).toBe(0);

    const packer = await signedIn("packer");
    const started = await api()
      .post(`/sales/${id}/pack/start`)
      .set("Authorization", packer.bearer)
      .send({});
    expect(started.status).toBe(200);
    expect(started.body.status).toBe("Packing");
    expect(await stockOf("PRD-001")).toBe(9);
  });

  it("shows the flag in the order list for the cashier", async () => {
    const { id } = await invoice(true);
    const online = await signedIn("online_cashier");
    const list = await api()
      .get("/sales?limit=50")
      .set("Authorization", online.bearer);
    const row = list.body.items.find((item: { id: string }) => item.id === id);
    expect(row).toMatchObject({ cashOnDelivery: true, payment: "Pending" });
  });

  it("keeps sales and the POS cashier from approving it", async () => {
    const { sales, id } = await invoice(true);
    const pos = await signedIn("cashier");
    expect(
      (
        await api()
          .post(`/sales/${id}/approve-cod`)
          .set("Authorization", sales.bearer)
      ).status,
    ).toBe(403);
    expect(
      (
        await api()
          .post(`/sales/${id}/approve-cod`)
          .set("Authorization", pos.bearer)
      ).status,
    ).toBe(403);
  });
});

describe("outside Accra still needs a proof", () => {
  it("refuses the COD approval for an ordinary invoice", async () => {
    const { id } = await invoice(false);
    const online = await signedIn("online_cashier");
    const res = await api()
      .post(`/sales/${id}/approve-cod`)
      .set("Authorization", online.bearer);
    expect(res.status).toBe(400);
  });

  it("refuses to mark an ordinary invoice paid before a screenshot, and keeps it out of packing", async () => {
    const { id } = await invoice(false);
    const online = await signedIn("online_cashier");
    const paid = await api()
      .post(`/sales/${id}/confirm-payment`)
      .set("Authorization", online.bearer)
      .send({ account: "momo" });
    expect(paid.status).toBe(400);
    const packer = await signedIn("packer");
    expect(
      (
        await api()
          .post(`/sales/${id}/pack/start`)
          .set("Authorization", packer.bearer)
          .send({})
      ).status,
    ).toBe(400);
  });

  it("refuses to mark a COD invoice paid without a screenshot too", async () => {
    const { id } = await invoice(true);
    const online = await signedIn("online_cashier");
    const paid = await api()
      .post(`/sales/${id}/confirm-payment`)
      .set("Authorization", online.bearer)
      .send({ account: "momo" });
    expect(paid.status).toBe(400);
  });
});

async function plainInvoice(location: string) {
  const sales = await signedIn("sales");
  const res = await api()
    .post("/sales/invoices")
    .set("Authorization", sales.bearer)
    .send({
      phone: "0245550142",
      lines: [{ productId: "PRD-001", quantity: 1, price: 100, free: false }],
      deliveryFee: 0,
      location,
    });
  expect(res.status).toBe(201);
  return { sales, id: res.body.id as string };
}

describe("marking an existing Within Accra invoice pay on delivery", () => {
  it("lets sales mark it pay on delivery and send it straight to packing", async () => {
    const { sales, id } = await plainInvoice("Within Accra · Madina");
    const sent = await api()
      .post(`/sales/${id}/pay-on-delivery`)
      .set("Authorization", sales.bearer);
    expect(sent.status).toBe(200);
    expect(sent.body).toMatchObject({
      cashOnDelivery: true,
      payment: "Pending",
      status: "Ready for packing",
    });
  });

  it("refuses an Outside Accra invoice", async () => {
    const { sales, id } = await plainInvoice("Outside Accra · Kumasi");
    const sent = await api()
      .post(`/sales/${id}/pay-on-delivery`)
      .set("Authorization", sales.bearer);
    expect(sent.status).toBe(400);
    const row = await queryOne<{ cash_on_delivery: number }>(
      pool,
      "SELECT cash_on_delivery FROM sales WHERE id = ?",
      [id],
    );
    expect(row?.cash_on_delivery).toBe(0);
  });

  it("refuses once a MoMo screenshot is already with the cashier", async () => {
    const { sales, id } = await plainInvoice("Within Accra · Madina");
    await api()
      .post(`/sales/${id}/payment-proof`)
      .set("Authorization", sales.bearer)
      .send({ fileName: "momo.png", note: "" })
      .expect(200);
    const sent = await api()
      .post(`/sales/${id}/pay-on-delivery`)
      .set("Authorization", sales.bearer);
    expect(sent.status).toBe(400);
  });
});

describe("delivery fee on orders", () => {
  it("returns the delivery fee on create and in the list", async () => {
    const sales = await signedIn("sales");
    const created = await api()
      .post("/sales/invoices")
      .set("Authorization", sales.bearer)
      .send({
        phone: "0245550141",
        lines: [{ productId: "PRD-001", quantity: 1, price: 100, free: false }],
        deliveryFee: 15,
        location: "Within Accra · Osu",
      });
    expect(created.status).toBe(201);
    expect(created.body.deliveryFee).toBe(15);
    expect(created.body.charged).toBe(115);

    const online = await signedIn("online_cashier");
    const list = await api()
      .get("/sales?limit=50")
      .set("Authorization", online.bearer);
    const row = list.body.items.find((item: { id: string }) => item.id === created.body.id);
    expect(row.deliveryFee).toBe(15);
  });
});

describe("MoMo paid while the rider has the order", () => {
  it("marks paid without sending the order back to packing", async () => {
    const { sales, id } = await invoice(true);
    const packer = await signedIn("packer");
    await api().post(`/sales/${id}/pack/start`).set("Authorization", packer.bearer).send({});
    // Attach a MoMo proof while packing (customer paid the shop).
    const proof = await api()
      .post(`/sales/${id}/payment-proof`)
      .set("Authorization", sales.bearer)
      .send({ fileName: "door-momo.png", note: "Paid at door to shop" });
    expect(proof.status).toBe(200);

    const online = await signedIn("online_cashier");
    const paid = await api()
      .post(`/sales/${id}/confirm-payment`)
      .set("Authorization", online.bearer)
      .send({ account: "momo" });
    expect(paid.status).toBe(200);
    expect(paid.body).toMatchObject({ payment: "Paid", status: "Packing", cashOnDelivery: true });
  });
});
