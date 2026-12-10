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

describe("MoMo screenshot to online cashier", () => {
  it("lets sales attach a screenshot and the online cashier mark it paid into MoMo", async () => {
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

    const online = await signedIn("online_cashier");
    const paid = await api()
      .post(`/sales/${invoice.id}/confirm-payment`)
      .set("Authorization", online.bearer)
      .send({ account: "momo" });
    expect(paid.status).toBe(200);
    expect(paid.body).toMatchObject({
      status: "Ready for packing",
      payment: "Paid",
      proof: { verdict: "Verified", reviewedBy: online.name },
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

  it("refuses online cashier confirm before a screenshot is attached, and keeps sales from marking paid", async () => {
    const { sales, invoice } = await seedInvoice();
    const online = await signedIn("online_cashier");
    expect(
      (
        await api()
          .post(`/sales/${invoice.id}/confirm-payment`)
          .set("Authorization", online.bearer)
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

  it("keeps the POS cashier out of online payments, and the online cashier out of the till", async () => {
    const { sales, invoice } = await seedInvoice();
    await api()
      .post(`/sales/${invoice.id}/payment-proof`)
      .set("Authorization", sales.bearer)
      .send({ fileName: "ama-momo.jpg" });
    const pos = await signedIn("cashier");
    expect(
      (
        await api()
          .post(`/sales/${invoice.id}/confirm-payment`)
          .set("Authorization", pos.bearer)
          .send({ account: "momo" })
      ).status,
    ).toBe(403);
    const online = await signedIn("online_cashier");
    expect((await api().get("/customers").set("Authorization", online.bearer)).status).toBe(403);
    expect(
      (
        await api()
          .post("/sales")
          .set("Authorization", online.bearer)
          .send({ lines: [], payments: [] })
      ).status,
    ).toBeGreaterThanOrEqual(400);
  });

  it("always posts the online cashier's confirmation to the MoMo wallet", async () => {
    const { sales, invoice } = await seedInvoice();
    await api()
      .post(`/sales/${invoice.id}/payment-proof`)
      .set("Authorization", sales.bearer)
      .send({ fileName: "ama-momo.jpg" });
    const online = await signedIn("online_cashier");
    const paid = await api()
      .post(`/sales/${invoice.id}/confirm-payment`)
      .set("Authorization", online.bearer)
      .send({ account: "bank" });
    expect(paid.status).toBe(200);
    const rows = await queryOne<{ momo: number; bank: number }>(
      pool,
      `SELECT COALESCE(SUM(CASE WHEN account = 'momo' THEN amount END), 0) AS momo,
              COALESCE(SUM(CASE WHEN account = 'bank' THEN amount END), 0) AS bank
         FROM account_movements`,
    );
    expect(Number(rows?.momo)).toBe(100);
    expect(Number(rows?.bank)).toBe(0);
  });

  it("shows the sent proof in the order list, so the online cashier sees it after signing in", async () => {
    const { sales, invoice } = await seedInvoice();
    await api()
      .post(`/sales/${invoice.id}/payment-proof`)
      .set("Authorization", sales.bearer)
      .send({ fileName: "ama-momo.jpg" });
    const online = await signedIn("online_cashier");
    const list = await api().get("/sales?limit=50").set("Authorization", online.bearer);
    expect(list.status).toBe(200);
    const row = list.body.items.find((item: { id: string }) => item.id === invoice.id);
    expect(row.proof).toMatchObject({ fileName: "ama-momo.jpg", verdict: "Submitted" });
  });

  it("lets the online cashier send a proof back with a reason, and sales can send a new one", async () => {
    const { sales, invoice } = await seedInvoice();
    await api()
      .post(`/sales/${invoice.id}/payment-proof`)
      .set("Authorization", sales.bearer)
      .send({ fileName: "blurry.jpg" });
    const online = await signedIn("online_cashier");
    const noReason = await api()
      .post(`/sales/${invoice.id}/reject-payment`)
      .set("Authorization", online.bearer)
      .send({});
    expect(noReason.status).toBe(400);
    expect(
      (
        await api()
          .post(`/sales/${invoice.id}/reject-payment`)
          .set("Authorization", sales.bearer)
          .send({ reason: "Not mine" })
      ).status,
    ).toBe(403);
    const rejected = await api()
      .post(`/sales/${invoice.id}/reject-payment`)
      .set("Authorization", online.bearer)
      .send({ reason: "Amount is GH₵ 90, invoice is GH₵ 100" });
    expect(rejected.status).toBe(200);
    expect(rejected.body.proof).toMatchObject({
      verdict: "Rejected",
      note: "Rejected: Amount is GH₵ 90, invoice is GH₵ 100",
    });
    // A rejected proof cannot be marked paid.
    expect(
      (
        await api()
          .post(`/sales/${invoice.id}/confirm-payment`)
          .set("Authorization", online.bearer)
          .send({})
      ).status,
    ).toBe(400);
    const again = await api()
      .post(`/sales/${invoice.id}/payment-proof`)
      .set("Authorization", sales.bearer)
      .send({ fileName: "clear.jpg" });
    expect(again.body.proof).toMatchObject({ fileName: "clear.jpg", verdict: "Submitted" });
  });

  it("stores the screenshot picture and shows it to the online cashier", async () => {
    const { sales, invoice } = await seedInvoice();
    // A 1x1 PNG.
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const bad = await api()
      .post(`/sales/${invoice.id}/payment-proof`)
      .set("Authorization", sales.bearer)
      .send({ fileName: "x.gif", image: "data:image/gif;base64,R0lGODlhAQABAAAAACw=" });
    expect(bad.status).toBe(400);
    const attached = await api()
      .post(`/sales/${invoice.id}/payment-proof`)
      .set("Authorization", sales.bearer)
      .send({ fileName: "ama-momo.png", image: `data:image/png;base64,${png}` });
    expect(attached.status).toBe(200);
    expect(attached.body.proof).toMatchObject({ fileName: "ama-momo.png", hasImage: true });

    const online = await signedIn("online_cashier");
    const image = await api()
      .get(`/sales/${invoice.id}/payment-proof/image`)
      .set("Authorization", online.bearer);
    expect(image.status).toBe(200);
    expect(image.headers["content-type"]).toContain("image/png");
    expect(Buffer.from(image.body).toString("base64")).toBe(png);
    expect((await api().get(`/sales/${invoice.id}/payment-proof/image`)).status).toBe(401);

    const list = await api().get("/sales?limit=50").set("Authorization", online.bearer);
    const row = list.body.items.find((item: { id: string }) => item.id === invoice.id);
    expect(row.proof.hasImage).toBe(true);
  });
});
