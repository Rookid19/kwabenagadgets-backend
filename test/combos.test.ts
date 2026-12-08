import { beforeEach, describe, expect, it } from "vitest";
import { api, makeProduct, openTillRow, resetDb, signedIn, stockOf } from "./helpers.js";

beforeEach(async () => {
  await resetDb();
  await openTillRow();
});

async function seedPricedProducts() {
  await makeProduct({ id: "PRD-001", name: "Spray A", price: 50, cost: 20, stock: 10 });
  await makeProduct({ id: "PRD-002", name: "Spray B", price: 40, cost: 15, stock: 8 });
}

describe("combos", () => {
  it("creates a combo from products and reports how many can be made", async () => {
    await seedPricedProducts();
    const manager = await signedIn("manager");
    const res = await api()
      .post("/combos")
      .set("Authorization", manager.bearer)
      .send({
        name: "Duo pack",
        price: 80,
        lines: [
          { productId: "PRD-001", quantity: 1 },
          { productId: "PRD-002", quantity: 2 },
        ],
      });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: "CMB-001",
      name: "Duo pack",
      price: 80,
      available: 4,
      active: true,
    });
    expect(res.body.lines).toHaveLength(2);
  });

  it("lists combos and hides inactive unless asked", async () => {
    await seedPricedProducts();
    const manager = await signedIn("manager");
    await api()
      .post("/combos")
      .set("Authorization", manager.bearer)
      .send({
        name: "Duo pack",
        price: 80,
        lines: [{ productId: "PRD-001", quantity: 1 }],
      });
    await api().patch("/combos/CMB-001").set("Authorization", manager.bearer).send({ active: false });
    expect((await api().get("/combos").set("Authorization", manager.bearer)).body.items).toHaveLength(0);
    expect(
      (await api().get("/combos?includeInactive=true").set("Authorization", manager.bearer)).body.items,
    ).toHaveLength(1);
  });

  it("keeps combo edits to the owner and managers", async () => {
    await seedPricedProducts();
    const keeper = await signedIn("stock_keeper");
    expect(
      (
        await api()
          .post("/combos")
          .set("Authorization", keeper.bearer)
          .send({
            name: "Duo",
            price: 70,
            lines: [{ productId: "PRD-001", quantity: 1 }],
          })
      ).status,
    ).toBe(403);
  });

  it("sells a combo at its own price and takes stock from the products inside", async () => {
    await seedPricedProducts();
    const manager = await signedIn("manager");
    await api()
      .post("/combos")
      .set("Authorization", manager.bearer)
      .send({
        name: "Duo pack",
        price: 80,
        lines: [
          { productId: "PRD-001", quantity: 1 },
          { productId: "PRD-002", quantity: 1 },
        ],
      });
    const sale = await api()
      .post("/sales")
      .set("Authorization", manager.bearer)
      .send({
        channel: "Retail",
        lines: [{ comboId: "CMB-001", quantity: 2, unitsEach: 1, price: 80, free: false }],
        payments: [{ method: "Cash", amount: 160 }],
      });
    expect(sale.status).toBe(201);
    expect(sale.body.charged).toBe(160);
    expect(await stockOf("PRD-001")).toBe(8);
    expect(await stockOf("PRD-002")).toBe(6);
  });
});
