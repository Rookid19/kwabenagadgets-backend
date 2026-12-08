import { beforeEach, describe, expect, it } from "vitest";
import { pool, query, queryOne } from "../src/db/pool.js";
import {
  api,
  auditActions,
  makeProduct,
  resetDb,
  signedIn,
} from "./helpers.js";

beforeEach(resetDb);

const open = (
  bearer: string,
  body: object = { cashier: "Akosua Boateng", opening: 500 },
) => api().post("/tills").set("Authorization", bearer).send(body);

const sale = (bearer: string, payments: { method: string; amount: number }[]) =>
  api()
    .post("/sales")
    .set("Authorization", bearer)
    .send({
      channel: "Retail",
      lines: [
        {
          productId: "PRD-001",
          quantity: 1,
          unitsEach: 1,
          price: 100,
          free: false,
        },
      ],
      payments,
      note: "",
    });

const tillOf = async (bearer: string, id = "TIL-0001") =>
  (await api().get(`/tills/${id}`).set("Authorization", bearer)).body;

describe("opening the till", () => {
  it("opens one till with a float, and refuses a second while it is open", async () => {
    const ama = await signedIn("super_admin");
    const res = await open(ama.bearer);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: "TIL-0001",
      cashier: "Akosua Boateng",
      status: "Open",
      opening: 500,
      expected: 500,
      counted: null,
    });
    const again = await open(ama.bearer);
    expect(again.status).toBe(409);
    expect(again.body.message).toMatch(/TIL-0001 is still open/);
    expect(await auditActions()).toContain("Till opened");
  });

  it("lets a cashier open the till but not a sales or rider account", async () => {
    const cashier = await signedIn("cashier");
    expect((await open(cashier.bearer)).status).toBe(201);
    await resetDb();
    const sales = await signedIn("sales");
    expect((await open(sales.bearer)).status).toBe(403);
    const rider = await signedIn("rider");
    expect((await open(rider.bearer)).status).toBe(403);
  });
});

describe("cash in the drawer", () => {
  it("counts a cash sale into the till and leaves card sales out of it", async () => {
    await makeProduct({
      id: "PRD-001",
      name: "Lattafa Khamrah · 100ml",
      price: 100,
      stock: 5,
    });
    const cashier = await signedIn("cashier");
    await open(cashier.bearer);

    const cash = await sale(cashier.bearer, [{ method: "Cash", amount: 100 }]);
    expect(cash.status).toBe(201);
    const card = await sale(cashier.bearer, [{ method: "Card", amount: 100 }]);
    expect(card.status).toBe(201);

    const till = await tillOf(cashier.bearer);
    expect(till).toMatchObject({ cashSales: 100, payouts: 0, expected: 600 });
    const row = await queryOne<{
      kind: string;
      amount: number;
      reference: string;
    }>(pool, "SELECT kind, amount, reference FROM till_movements");
    expect(row).toEqual({
      kind: "Cash sale",
      amount: 100,
      reference: cash.body.id,
    });
  });

  it("refuses a cash sale when no till is open, and saves nothing", async () => {
    await makeProduct({
      id: "PRD-001",
      name: "Lattafa Khamrah · 100ml",
      price: 100,
      stock: 5,
    });
    const cashier = await signedIn("cashier");
    const res = await sale(cashier.bearer, [{ method: "Cash", amount: 100 }]);
    expect(res.status).toBe(409);
    expect(res.body.message).toBe("Open a till before taking cash.");
    expect(await queryOne(pool, "SELECT id FROM sales")).toBeNull();
  });

  it("takes cash back out of the till when a cash sale is returned", async () => {
    await makeProduct({
      id: "PRD-001",
      name: "Lattafa Khamrah · 100ml",
      price: 100,
      stock: 5,
    });
    const cashier = await signedIn("cashier");
    await open(cashier.bearer);
    const cash = await sale(cashier.bearer, [{ method: "Cash", amount: 100 }]);
    const back = await api()
      .post(`/sales/${cash.body.id}/return`)
      .set("Authorization", cashier.bearer);
    expect(back.status).toBe(200);
    expect(await tillOf(cashier.bearer)).toMatchObject({
      cashSales: 0,
      expected: 500,
    });
  });

  it("will not refund cash while no till is open, and leaves the sale as it was", async () => {
    await makeProduct({
      id: "PRD-001",
      name: "Lattafa Khamrah · 100ml",
      price: 100,
      stock: 5,
    });
    const cashier = await signedIn("cashier");
    await open(cashier.bearer);
    const cash = await sale(cashier.bearer, [{ method: "Cash", amount: 100 }]);
    const till = await tillOf(cashier.bearer);
    await api()
      .post(`/tills/${till.id}/close`)
      .set("Authorization", cashier.bearer)
      .send({ counted: 600, floatLeft: 600 });

    const back = await api()
      .post(`/sales/${cash.body.id}/return`)
      .set("Authorization", cashier.bearer);
    expect(back.status).toBe(409);
    expect(back.body.message).toBe("Open a till to pay the cash back.");
    const sales = await api()
      .get(`/sales/${cash.body.id}`)
      .set("Authorization", cashier.bearer);
    expect(sales.body.status).toBe("Delivered");
  });
});

describe("pay-outs", () => {
  it("takes money out of the drawer and needs a note", async () => {
    const cashier = await signedIn("cashier");
    await open(cashier.bearer);
    const res = await api()
      .post("/tills/TIL-0001/payouts")
      .set("Authorization", cashier.bearer)
      .send({ amount: 120, note: "Bus fare for the delivery" });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ payouts: 120, expected: 380 });

    const blank = await api()
      .post("/tills/TIL-0001/payouts")
      .set("Authorization", cashier.bearer)
      .send({ amount: 10, note: "  " });
    expect(blank.status).toBe(400);
  });

  it("will not pay out more than the drawer should hold", async () => {
    const cashier = await signedIn("cashier");
    await open(cashier.bearer, { cashier: "Akosua Boateng", opening: 100 });
    const res = await api()
      .post("/tills/TIL-0001/payouts")
      .set("Authorization", cashier.bearer)
      .send({ amount: 150, note: "Too much" });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/Only GH₵ 100\.00 is expected/);
  });

  it("asks for approval above the limit, and lets a manager approve it", async () => {
    const cashier = await signedIn("cashier");
    await open(cashier.bearer, { cashier: "Akosua Boateng", opening: 2000 });
    const asked = await api()
      .post("/tills/TIL-0001/payouts")
      .set("Authorization", cashier.bearer)
      .send({ amount: 800, note: "Supplier cash" });
    expect(asked.status).toBe(409);
    expect(asked.body.code).toBe("approval");

    const cashierForced = await api()
      .post("/tills/TIL-0001/payouts")
      .set("Authorization", cashier.bearer)
      .send({ amount: 800, note: "Supplier cash", approved: true });
    expect(cashierForced.status).toBe(403);

    const manager = await signedIn("manager");
    const approved = await api()
      .post("/tills/TIL-0001/payouts")
      .set("Authorization", manager.bearer)
      .send({ amount: 800, note: "Supplier cash", approved: true });
    expect(approved.status).toBe(201);
    expect(approved.body.expected).toBe(1200);
  });
});

describe("counting the till", () => {
  it("records what was counted against what was expected", async () => {
    await makeProduct({
      id: "PRD-001",
      name: "Lattafa Khamrah · 100ml",
      price: 100,
      stock: 5,
    });
    const cashier = await signedIn("cashier");
    await open(cashier.bearer);
    await sale(cashier.bearer, [{ method: "Cash", amount: 100 }]);
    const short = await api()
      .post("/tills/TIL-0001/close")
      .set("Authorization", cashier.bearer)
      .send({ counted: 590, floatLeft: 500 });
    expect(short.status).toBe(200);
    expect(short.body.closed).toMatchObject({
      status: "Closed",
      expected: 600,
      counted: 590,
      variance: -10,
      floatLeft: 500,
      banked: 90,
      drawer: 500,
    });
    expect(short.body).toMatchObject({ banked: 90, variance: -10, next: null });
    expect(await auditActions()).toContain("Till closed");

    const again = await api()
      .post("/tills/TIL-0001/close")
      .set("Authorization", cashier.bearer)
      .send({ counted: 600, floatLeft: 600 });
    expect(again.status).toBe(409);
    expect(again.body.message).toBe("This till is already closed.");
  });

  it("lets a new till open once the old one is counted, and not before", async () => {
    const cashier = await signedIn("cashier");
    await open(cashier.bearer);
    expect(
      (await open(cashier.bearer, { cashier: "Efua", opening: 300 })).status,
    ).toBe(409);
    await api()
      .post("/tills/TIL-0001/close")
      .set("Authorization", cashier.bearer)
      .send({ counted: 500, floatLeft: 500 });
    const next = await open(cashier.bearer, { cashier: "Efua", opening: 500 });
    expect(next.status).toBe(201);
    expect(next.body.id).toBe("TIL-0002");
  });

  it("is refused to a sales account", async () => {
    const cashier = await signedIn("cashier");
    await open(cashier.bearer);
    const sales = await signedIn("sales");
    const res = await api()
      .post("/tills/TIL-0001/close")
      .set("Authorization", sales.bearer)
      .send({ counted: 500, floatLeft: 500 });
    expect(res.status).toBe(403);
  });
});

describe("banking at close", () => {
  it("banks the cash above the float, leaves the float in the drawer, and opens the next till with it", async () => {
    await makeProduct({
      id: "PRD-001",
      name: "Lattafa Khamrah · 100ml",
      price: 100,
      stock: 5,
    });
    const cashier = await signedIn("cashier");
    await open(cashier.bearer);
    await sale(cashier.bearer, [{ method: "Cash", amount: 100 }]);

    const res = await api()
      .post("/tills/TIL-0001/close")
      .set("Authorization", cashier.bearer)
      .send({ counted: 600, floatLeft: 300, nextCashier: "Efua" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ banked: 300, variance: 0 });
    expect(res.body.closed).toMatchObject({
      floatLeft: 300,
      banked: 300,
      drawer: 300,
    });
    expect(res.body.next).toMatchObject({
      id: "TIL-0002",
      cashier: "Efua",
      opening: 300,
      status: "Open",
      drawer: 300,
    });

    const deposits = await query<{
      id: string;
      amount: number;
      till_id: string;
    }>(pool, "SELECT id, amount, till_id FROM bank_deposits");
    expect(deposits).toEqual([
      { id: "BNK-0001", amount: 300, till_id: "TIL-0001" },
    ]);
    expect(await auditActions()).toContain("Cash banked");
  });

  it("posts a count difference to the drawer as a cash-up before banking", async () => {
    await makeProduct({
      id: "PRD-001",
      name: "Lattafa Khamrah · 100ml",
      price: 100,
      stock: 5,
    });
    const cashier = await signedIn("cashier");
    await open(cashier.bearer);
    await sale(cashier.bearer, [{ method: "Cash", amount: 100 }]);
    await api()
      .post("/tills/TIL-0001/close")
      .set("Authorization", cashier.bearer)
      .send({ counted: 590, floatLeft: 500 });
    const kinds = await query<{ kind: string; amount: number }>(
      pool,
      "SELECT kind, amount FROM till_movements ORDER BY id",
    );
    expect(kinds).toEqual([
      { kind: "Cash sale", amount: 100 },
      { kind: "Cash-up", amount: -10 },
      { kind: "Banked", amount: -90 },
    ]);
  });

  it("banks nothing and opens no next till when the whole count is the float", async () => {
    const cashier = await signedIn("cashier");
    await open(cashier.bearer, { cashier: "Akosua Boateng", opening: 500 });
    const res = await api()
      .post("/tills/TIL-0001/close")
      .set("Authorization", cashier.bearer)
      .send({ counted: 500, floatLeft: 500 });
    expect(res.body).toMatchObject({ banked: 0, next: null });
    expect(await queryOne(pool, "SELECT id FROM bank_deposits")).toBeNull();
  });

  it("refuses a float bigger than the cash counted", async () => {
    const cashier = await signedIn("cashier");
    await open(cashier.bearer, { cashier: "Akosua Boateng", opening: 500 });
    const res = await api()
      .post("/tills/TIL-0001/close")
      .set("Authorization", cashier.bearer)
      .send({ counted: 400, floatLeft: 500 });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(
      "The float you leave must be no more than the cash you counted.",
    );
    expect((await tillOf(cashier.bearer)).status).toBe("Open");
  });
});

describe("bank deposits", () => {
  it("lists the cash banked at each close, and keeps sales accounts out", async () => {
    await makeProduct({
      id: "PRD-001",
      name: "Lattafa Khamrah · 100ml",
      price: 100,
      stock: 5,
    });
    const cashier = await signedIn("cashier");
    await open(cashier.bearer);
    await sale(cashier.bearer, [{ method: "Cash", amount: 100 }]);
    await api()
      .post("/tills/TIL-0001/close")
      .set("Authorization", cashier.bearer)
      .send({ counted: 600, floatLeft: 300 });

    const list = await api()
      .get("/tills/deposits")
      .set("Authorization", cashier.bearer);
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(300);
    expect(list.body.items).toMatchObject([
      {
        id: "BNK-0001",
        tillId: "TIL-0001",
        amount: 300,
        by: expect.any(String),
      },
    ]);

    const sales = await signedIn("sales");
    const denied = await api()
      .get("/tills/deposits")
      .set("Authorization", sales.bearer);
    expect(denied.status).toBe(403);
  });
});
