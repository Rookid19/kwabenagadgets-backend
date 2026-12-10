import { beforeEach, describe, expect, it } from "vitest";
import { pool, queryOne } from "../src/db/pool.js";
import { api, makeProduct, openTillRow, resetDb, signedIn, stockOf } from "./helpers.js";

beforeEach(async () => {
  await resetDb();
  await openTillRow();
});

async function seedInvoice() {
  await makeProduct({ id: "PRD-001", name: "Lattafa Khamrah", price: 100, cost: 60, stock: 10 });
  const sales = await signedIn("sales");
  const created = await api()
    .post("/sales/invoices")
    .set("Authorization", sales.bearer)
    .send({
      phone: "0245550141",
      lines: [{ productId: "PRD-001", quantity: 1, price: 100, free: false }],
      deliveryFee: 0,
    });
  return { sales, invoice: created.body as { id: string; charged: number } };
}

describe("MoMo screenshot to cashier", () => {
  it("lets sales attach a screenshot and the cashier mark it paid into MoMo", async () => {
    const { sales, invoice } = await seedInvoice();
    const attached = await api()
      .post(`/sales/${invoice.id}/payment-proof`)
      .set("Authorization", sales.bearer)
      .send({ fileName: "ama-momo.jpg", note: "Customer forwarded the MoMo SMS" });
    expect(attached.status).toBe(200);
    expect(attached.body).toMatchObject({
      status: "Awaiting payment",
      payment: "Pending",
      proof: { fileName: "ama-momo.jpg", verdict: "Submitted" },
    });
    expect(await stockOf("PRD-001")).toBe(10);

    const cashier = await signedIn("cashier");
    const paid = await api()
      .post(`/sales/${invoice.id}/confirm-payment`)
      .set("Authorization", cashier.bearer)
      .send({ account: "momo" });
    expect(paid.status).toBe(200);
    expect(paid.body).toMatchObject({
      status: "Ready for packing",
      payment: "Paid",
      proof: { verdict: "Verified", reviewedBy: cashier.name },
    });
    expect(paid.body.payments).toEqual([{ method: "MoMo", amount: 100 }]);
    const wallet = await queryOne<{ total: number }>(
      pool,
      "SELECT COALESCE(SUM(amount), 0) AS total FROM account_movements WHERE account = 'momo'",
    );
    expect(Number(wallet?.total)).toBe(100);
    const customer = await queryOne<{ total_spent: number; orders_count: number }>(
      pool,
      "SELECT total_spent, orders_count FROM customers WHERE phone = '0245550141'",
    );
    expect(Number(customer?.total_spent)).toBe(100);
    expect(Number(customer?.orders_count)).toBe(1);
  });

  it("refuses cashier confirm before a screenshot is attached, and keeps sales from marking paid", async () => {
    const { sales, invoice } = await seedInvoice();
    const cashier = await signedIn("cashier");
    expect(
      (
        await api()
          .post(`/sales/${invoice.id}/confirm-payment`)
          .set("Authorization", cashier.bearer)
          .send({ account: "momo" })
      ).status,
    ).toBe(400);
    await api()
      .post(`/sales/${invoice.id}/payment-proof`)
      .set("Authorization", sales.bearer)
      .send({ fileName: "ama-momo.jpg" });
    expect(
      (
        await api()
          .post(`/sales/${invoice.id}/confirm-payment`)
          .set("Authorization", sales.bearer)
          .send({ account: "momo" })
      ).status,
    ).toBe(403);
  });
});
