import { beforeEach, describe, expect, it } from "vitest";
import { pool, queryOne } from "../src/db/pool.js";
import { api, makeProduct, openTillRow, resetDb, signedIn } from "./helpers.js";

beforeEach(async () => {
  await resetDb();
  await openTillRow();
  await makeProduct({
    id: "PRD-CAN",
    name: "Ikeda 120ml",
    price: 50,
    cost: 20,
    stock: 40,
  });
  await makeProduct({
    id: "PRD-REED",
    name: "Ikeda Reed diffuser",
    price: 80,
    cost: 30,
    stock: 20,
  });
});

describe("scents linked to products", () => {
  it("creates a scent and links it to chosen products only", async () => {
    const owner = await signedIn("owner");
    const created = await api()
      .post("/scents")
      .set("Authorization", owner.bearer)
      .send({ name: "Cherry", productIds: ["PRD-CAN"] });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      name: "Cherry",
      productIds: ["PRD-CAN"],
      productNames: ["Ikeda 120ml"],
    });

    const forCan = await api()
      .get("/scents/for-product/PRD-CAN")
      .set("Authorization", owner.bearer);
    expect(forCan.body.items.map((item: { name: string }) => item.name)).toEqual(["Cherry"]);

    const forReed = await api()
      .get("/scents/for-product/PRD-REED")
      .set("Authorization", owner.bearer);
    expect(forReed.body.items).toEqual([]);
  });

  it("attaches many scent names to products in a single submit", async () => {
    const owner = await signedIn("owner");
    await api()
      .post("/scents")
      .set("Authorization", owner.bearer)
      .send({ name: "Cherry", productIds: ["PRD-REED"] });

    const bulk = await api()
      .post("/scents/bulk")
      .set("Authorization", owner.bearer)
      .send({
        productIds: ["PRD-CAN"],
        names: ["Cherry", "Vanilla", "Ocean", "Cherry", "  "],
      });
    expect(bulk.status).toBe(201);
    expect(bulk.body.created).toBe(2);
    expect(bulk.body.linked).toBe(3);
    expect(bulk.body.items.map((item: { name: string }) => item.name).sort()).toEqual([
      "Cherry",
      "Ocean",
      "Vanilla",
    ]);

    const forCan = await api()
      .get("/scents/for-product/PRD-CAN")
      .set("Authorization", owner.bearer);
    expect(forCan.body.items.map((item: { name: string }) => item.name).sort()).toEqual([
      "Cherry",
      "Ocean",
      "Vanilla",
    ]);

    const cherry = await api()
      .get(`/scents/${bulk.body.items.find((item: { name: string }) => item.name === "Cherry").id}`)
      .set("Authorization", owner.bearer);
    expect(cherry.body.productIds.sort()).toEqual(["PRD-CAN", "PRD-REED"]);
  });

  it("deletes a scent and unlinks it from products", async () => {
    const owner = await signedIn("owner");
    const created = await api()
      .post("/scents")
      .set("Authorization", owner.bearer)
      .send({ name: "Ikeda can", productIds: ["PRD-CAN"] });
    expect(created.status).toBe(201);

    const deleted = await api()
      .delete(`/scents/${created.body.id}`)
      .set("Authorization", owner.bearer);
    expect(deleted.status).toBe(200);
    expect(deleted.body).toMatchObject({ id: created.body.id, name: "Ikeda can" });

    const missing = await api()
      .get(`/scents/${created.body.id}`)
      .set("Authorization", owner.bearer);
    expect(missing.status).toBe(404);

    const forCan = await api()
      .get("/scents/for-product/PRD-CAN")
      .set("Authorization", owner.bearer);
    expect(forCan.body.items).toEqual([]);
  });

  it("allows any scent when none are chosen, and stores a mix when they are", async () => {
    const owner = await signedIn("owner");
    const cherry = await api()
      .post("/scents")
      .set("Authorization", owner.bearer)
      .send({ name: "Cherry", productIds: ["PRD-CAN"] });
    const vanilla = await api()
      .post("/scents")
      .set("Authorization", owner.bearer)
      .send({ name: "Vanilla", productIds: ["PRD-CAN"] });
    expect(cherry.status).toBe(201);
    expect(vanilla.status).toBe(201);

    const sales = await signedIn("sales");
    const anyScent = await api()
      .post("/sales/invoices")
      .set("Authorization", sales.bearer)
      .send({
        phone: "0245550141",
        lines: [{ productId: "PRD-CAN", quantity: 12, price: 50, free: false }],
        location: "Within Accra · Osu",
      });
    expect(anyScent.status).toBe(201);
    expect(anyScent.body.lines[0].scents ?? []).toEqual([]);

    const partial = await api()
      .post("/sales/invoices")
      .set("Authorization", sales.bearer)
      .send({
        phone: "0245550142",
        lines: [
          {
            productId: "PRD-CAN",
            quantity: 12,
            price: 50,
            free: false,
            scents: [{ scentId: cherry.body.id, quantity: 4 }],
          },
        ],
        location: "Within Accra · Osu",
      });
    expect(partial.status).toBe(400);

    const ok = await api()
      .post("/sales/invoices")
      .set("Authorization", sales.bearer)
      .send({
        phone: "0245550143",
        lines: [
          {
            productId: "PRD-CAN",
            quantity: 12,
            price: 50,
            free: false,
            scents: [
              { scentId: cherry.body.id, quantity: 4 },
              { scentId: vanilla.body.id, quantity: 8 },
            ],
          },
        ],
        location: "Within Accra · Osu",
      });
    expect(ok.status).toBe(201);
    expect(ok.body.lines[0].name).toContain("Cherry × 4");
    expect(ok.body.lines[0].scents).toEqual([
      { scentId: cherry.body.id, name: "Cherry", quantity: 4 },
      { scentId: vanilla.body.id, name: "Vanilla", quantity: 8 },
    ]);

    const stored = await queryOne<{ n: number }>(
      pool,
      "SELECT COUNT(*) AS n FROM sale_line_scents",
    );
    expect(Number(stored?.n)).toBe(2);
  });
});
