import { beforeEach, describe, expect, it } from "vitest";
import { pool, queryOne } from "../src/db/pool.js";
import {
  api,
  auditActions,
  makeProduct,
  openTillRow,
  resetDb,
  signedIn,
} from "./helpers.js";

beforeEach(resetDb);

const sale = (
  bearer: string,
  productId: string,
  price: number,
  payments: { method: string; amount: number }[],
) =>
  api()
    .post("/sales")
    .set("Authorization", bearer)
    .send({
      channel: "Retail",
      lines: [{ productId, quantity: 1, unitsEach: 1, price, free: false }],
      payments,
      note: "",
    });

const balances = async (bearer: string) =>
  (await api().get("/accounts").set("Authorization", bearer)).body.balances;

const transfer = (bearer: string, body: object) =>
  api().post("/accounts/transfers").set("Authorization", bearer).send(body);

describe("wallet balances", () => {
  it("puts MoMo and card sales in their wallets, and cash in the drawer", async () => {
    await makeProduct({ id: "PRD-001", price: 100, stock: 10 });
    const cashier = await signedIn("cashier");
    const payments = await signedIn("payments");
    await api()
      .post("/tills")
      .set("Authorization", cashier.bearer)
      .send({ cashier: "Akosua Boateng", opening: 200 });

    await sale(cashier.bearer, "PRD-001", 100, [
      { method: "MoMo", amount: 100 },
    ]);
    await sale(cashier.bearer, "PRD-001", 100, [
      { method: "Card", amount: 100 },
    ]);
    await sale(cashier.bearer, "PRD-001", 100, [
      { method: "Cash", amount: 100 },
    ]);

    expect(await balances(payments.bearer)).toEqual({
      cash: 300,
      momo: 100,
      bank: 0,
      card: 100,
    });
  });

  it("refuses accounts to roles without the accounts module", async () => {
    const sales = await signedIn("sales");
    const res = await api().get("/accounts").set("Authorization", sales.bearer);
    expect(res.status).toBe(403);
  });

  it("takes a MoMo refund back out of the wallet", async () => {
    await makeProduct({ id: "PRD-001", price: 100, stock: 10 });
    const cashier = await signedIn("cashier");
    const payments = await signedIn("payments");
    const created = await sale(cashier.bearer, "PRD-001", 100, [
      { method: "MoMo", amount: 100 },
    ]);
    expect(created.status).toBe(201);

    const res = await api()
      .post(`/sales/${created.body.id}/return`)
      .set("Authorization", cashier.bearer);
    expect(res.status).toBe(200);
    expect((await balances(payments.bearer)).momo).toBe(0);
  });
});

describe("moving money between wallets", () => {
  it("moves money and refuses more than the wallet holds", async () => {
    await makeProduct({ id: "PRD-001", price: 100, stock: 10 });
    const cashier = await signedIn("cashier");
    const payments = await signedIn("payments");
    await sale(cashier.bearer, "PRD-001", 100, [
      { method: "MoMo", amount: 100 },
    ]);

    const moved = await transfer(payments.bearer, {
      from: "momo",
      to: "bank",
      amount: 60,
    });
    expect(moved.status).toBe(201);
    expect(moved.body).toMatchObject({
      status: "Posted",
      from: "momo",
      to: "bank",
      amount: 60,
    });
    expect(await balances(payments.bearer)).toMatchObject({
      momo: 40,
      bank: 60,
    });

    const refused = await transfer(payments.bearer, {
      from: "momo",
      to: "bank",
      amount: 50,
    });
    expect(refused.status).toBe(400);
    expect(refused.body.error ?? refused.body.message).toMatch(/not enough/);
    expect(await balances(payments.bearer)).toMatchObject({
      momo: 40,
      bank: 60,
    });
  });

  it("refuses cash as a wallet, the same to and from, and a zero amount", async () => {
    const payments = await signedIn("payments");
    expect(
      (
        await transfer(payments.bearer, {
          from: "cash",
          to: "bank",
          amount: 10,
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await transfer(payments.bearer, {
          from: "bank",
          to: "bank",
          amount: 10,
        })
      ).status,
    ).toBe(400);
    expect(
      (await transfer(payments.bearer, { from: "momo", to: "bank", amount: 0 }))
        .status,
    ).toBe(400);
  });

  it("holds a transfer above GH₵ 500 until a manager approves it", async () => {
    await makeProduct({ id: "PRD-BIG", price: 1000, stock: 2 });
    const cashier = await signedIn("cashier");
    const payments = await signedIn("payments");
    const manager = await signedIn("manager");
    await sale(cashier.bearer, "PRD-BIG", 1000, [
      { method: "MoMo", amount: 1000 },
    ]);

    const waiting = await transfer(payments.bearer, {
      from: "momo",
      to: "bank",
      amount: 800,
    });
    expect(waiting.status).toBe(201);
    expect(waiting.body.status).toBe("Waiting approval");
    expect(await balances(payments.bearer)).toMatchObject({
      momo: 1000,
      bank: 0,
    });

    const approvedByPayments = await api()
      .post(`/accounts/transfers/${waiting.body.id}/decide`)
      .set("Authorization", payments.bearer)
      .send({ decision: "Approve" });
    expect(approvedByPayments.status).toBe(403);

    const approved = await api()
      .post(`/accounts/transfers/${waiting.body.id}/decide`)
      .set("Authorization", manager.bearer)
      .send({ decision: "Approve" });
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({
      status: "Posted",
      decidedBy: manager.name,
    });
    expect(await balances(payments.bearer)).toMatchObject({
      momo: 200,
      bank: 800,
    });
  });

  it("a rejected transfer moves nothing and cannot be decided again", async () => {
    await makeProduct({ id: "PRD-BIG", price: 1000, stock: 2 });
    const cashier = await signedIn("cashier");
    const payments = await signedIn("payments");
    const manager = await signedIn("manager");
    await sale(cashier.bearer, "PRD-BIG", 1000, [
      { method: "Card", amount: 1000 },
    ]);

    const waiting = await transfer(payments.bearer, {
      from: "card",
      to: "bank",
      amount: 900,
    });
    const rejected = await api()
      .post(`/accounts/transfers/${waiting.body.id}/decide`)
      .set("Authorization", manager.bearer)
      .send({ decision: "Reject" });
    expect(rejected.body.status).toBe("Rejected");
    expect(await balances(payments.bearer)).toMatchObject({
      card: 1000,
      bank: 0,
    });

    const again = await api()
      .post(`/accounts/transfers/${waiting.body.id}/decide`)
      .set("Authorization", manager.bearer)
      .send({ decision: "Approve" });
    expect(again.status).toBe(409);
  });

  it("records the transfer in the audit log", async () => {
    await makeProduct({ id: "PRD-001", price: 100, stock: 10 });
    const cashier = await signedIn("cashier");
    const payments = await signedIn("payments");
    await sale(cashier.bearer, "PRD-001", 100, [
      { method: "MoMo", amount: 100 },
    ]);
    await transfer(payments.bearer, { from: "momo", to: "bank", amount: 10 });
    expect(await auditActions()).toContain("Money moved");
  });
});

describe("banking", () => {
  it("adds the banked cash to the bank account and leaves the float in the drawer", async () => {
    await openTillRow(500);
    const cashier = await signedIn("cashier");
    const payments = await signedIn("payments");
    await makeProduct({ id: "PRD-001", price: 100, stock: 10 });
    await sale(cashier.bearer, "PRD-001", 100, [
      { method: "Cash", amount: 100 },
    ]);

    const closed = await api()
      .post("/tills/TIL-0001/close")
      .set("Authorization", cashier.bearer)
      .send({ counted: 600, floatLeft: 300 });
    expect(closed.status).toBe(200);

    expect(await balances(payments.bearer)).toMatchObject({
      cash: 300,
      bank: 300,
    });
    const deposit = await queryOne<{ amount: string }>(
      pool,
      "SELECT amount FROM account_movements WHERE account = 'bank' AND kind = 'Banked'",
    );
    expect(Number(deposit?.amount)).toBe(300);
  });
});
