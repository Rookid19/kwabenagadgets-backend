import { beforeEach, describe, expect, it } from "vitest";
import { api, makeProduct, openTillRow, resetDb, signedIn, stockOf } from "./helpers.js";
import { pool } from "../src/db/pool.js";

beforeEach(async () => {
  await resetDb();
  await openTillRow();
});

async function paidInvoice() {
  await makeProduct({ id: "PRD-001", name: "Lattafa Khamrah", price: 100, cost: 60, stock: 10 });
  const sales = await signedIn("sales");
  const created = await api()
    .post("/sales/invoices")
    .set("Authorization", sales.bearer)
    .send({
      phone: "0245550141",
      lines: [{ productId: "PRD-001", quantity: 2, price: 100, free: false }],
      deliveryFee: 0,
    });
  await api()
    .post(`/sales/${created.body.id}/payment-proof`)
    .set("Authorization", sales.bearer)
    .send({ fileName: "ama-momo.jpg" });
  const cashier = await signedIn("online_cashier");
  const paid = await api()
    .post(`/sales/${created.body.id}/confirm-payment`)
    .set("Authorization", cashier.bearer)
    .send({ account: "momo" });
  return { id: created.body.id as string, paid: paid.body as { status: string; payment: string } };
}

describe("packing bay after MoMo paid", () => {
  it("puts the paid invoice on Ready for packing and lets a packer start, finish, and check it", async () => {
    const { id, paid } = await paidInvoice();
    expect(paid).toMatchObject({ status: "Ready for packing", payment: "Paid" });
    expect(await stockOf("PRD-001")).toBe(10);

    const packer = await signedIn("packer");
    const started = await api()
      .post(`/sales/${id}/pack/start`)
      .set("Authorization", packer.bearer)
      .send({});
    expect(started.status).toBe(200);
    expect(started.body).toMatchObject({
      status: "Packing",
      packJob: { stage: "Packing", packer: packer.name, bags: 0 },
    });
    expect(await stockOf("PRD-001")).toBe(8);

    const list = await api().get("/sales?limit=50").set("Authorization", packer.bearer);
    expect(list.status).toBe(200);
    const row = list.body.items.find((item: { id: string }) => item.id === id);
    expect(row).toMatchObject({
      status: "Packing",
      packJob: { stage: "Packing", packer: packer.name },
    });

    const finished = await api()
      .post(`/sales/${id}/pack/complete`)
      .set("Authorization", packer.bearer)
      .send({ bags: 1, scanned: { "PRD-001": 2 }, missing: {} });
    expect(finished.status).toBe(200);
    expect(finished.body).toMatchObject({
      status: "Packed",
      packJob: { stage: "Packed", bags: 1, scanned: { "PRD-001": 2 } },
    });

    expect(
      (
        await api()
          .post(`/sales/${id}/pack/check`)
          .set("Authorization", packer.bearer)
          .send({})
      ).status,
    ).toBe(400);

    const checker = await signedIn("packer", { name: "Akosua Pack" });
    const checked = await api()
      .post(`/sales/${id}/pack/check`)
      .set("Authorization", checker.bearer)
      .send({});
    expect(checked.status).toBe(200);
    expect(checked.body).toMatchObject({
      status: "Ready for rider",
      packJob: { stage: "Verified", checker: checker.name },
    });
  });

  it("keeps a second packer from taking an order already being packed", async () => {
    const { id } = await paidInvoice();
    const first = await signedIn("packer", { name: "Yaw Pack" });
    const second = await signedIn("packer", { name: "Efua Pack" });
    expect(
      (await api().post(`/sales/${id}/pack/start`).set("Authorization", first.bearer).send({}))
        .status,
    ).toBe(200);
    expect(
      (await api().post(`/sales/${id}/pack/start`).set("Authorization", second.bearer).send({}))
        .status,
    ).toBe(409);
  });

  it("lets the packer un-tick packed before the check, and not after", async () => {
    const { id } = await paidInvoice();
    const packer = await signedIn("packer", { name: "Yaw Pack" });
    const other = await signedIn("packer", { name: "Akosua Pack" });
    const post = (path: string, who: { bearer: string }, body: object = {}) =>
      api().post(`/sales/${id}/${path}`).set("Authorization", who.bearer).send(body);

    expect((await post("pack/undo", packer)).status).toBe(400);
    await post("pack/start", packer);
    await post("pack/complete", packer, { bags: 1, scanned: { "PRD-001": 2 }, missing: {} });

    expect((await post("pack/undo", other)).status).toBe(403);
    const undone = await post("pack/undo", packer);
    expect(undone.status).toBe(200);
    expect(undone.body).toMatchObject({
      status: "Packing",
      packJob: { stage: "Packing", packer: packer.name, bags: 1, scanned: { "PRD-001": 2 } },
    });
    expect(await stockOf("PRD-001")).toBe(8);

    await post("pack/complete", packer, { bags: 1, scanned: { "PRD-001": 2 }, missing: {} });
    expect((await post("pack/check", other)).status).toBe(200);
    const late = await post("pack/undo", packer);
    expect(late.status).toBe(400);
  });
});
