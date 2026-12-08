import { beforeEach, describe, expect, it } from "vitest";
import { pool, query } from "../src/db/pool.js";
import { api, auditActions, makeProduct, resetDb, signedIn, stockOf } from "./helpers.js";

beforeEach(resetDb);

const phone = { name: "Galaxy S24", category: "Smartphones" };

describe("reading products", () => {
  it("lists products to anyone who sells or handles stock, and hides cost from the rest", async () => {
    await makeProduct({ id: "PRD-001", name: "iPhone 15 Pro", price: 12500, cost: 10900, stock: 3 });
    const cashier = await signedIn("cashier");
    const keeper = await signedIn("stock_keeper");
    const owner = await signedIn("owner");
    const asCashier = await api().get("/products").set("Authorization", cashier.bearer);
    expect(asCashier.status).toBe(200);
    expect(asCashier.body.items[0]).toMatchObject({
      id: "PRD-001",
      price: 12500,
      wholesalePrice: 12500,
      stock: 3,
      sellableRetail: true,
      sellableWholesale: true,
    });
    expect(asCashier.body.items[0]).not.toHaveProperty("cost");
    for (const me of [keeper, owner]) {
      const res = await api().get("/products/PRD-001").set("Authorization", me.bearer);
      expect(res.body.cost).toBe(10900);
    }
  });

  it("is closed to roles that have no business with products", async () => {
    for (const role of ["packer", "rider"] as const) {
      const me = await signedIn(role);
      expect((await api().get("/products").set("Authorization", me.bearer)).status, role).toBe(403);
    }
  });

  it("searches, filters by category and by low stock (8 or fewer), and pages", async () => {
    await makeProduct({ id: "PRD-001", name: "iPhone 15 Pro", category: "Smartphones", stock: 18 });
    await makeProduct({ id: "PRD-002", name: "AirPods Pro", category: "Audio", stock: 8 });
    await makeProduct({ id: "PRD-003", name: "Sony XM5", category: "Audio", stock: 2 });
    const me = await signedIn("manager");
    const get = (qs: string) => api().get(`/products${qs}`).set("Authorization", me.bearer);
    expect((await get("?q=pods")).body.items.map((p: { id: string }) => p.id)).toEqual(["PRD-002"]);
    expect((await get("?category=Audio")).body.total).toBe(2);
    expect((await get("?low=true")).body.items.map((p: { id: string }) => p.id)).toEqual(["PRD-002", "PRD-003"]);
    expect((await get("?low=true")).body.items[0].low).toBe(true);
    const page = await get("?limit=1&offset=1");
    expect(page.body.items).toHaveLength(1);
    expect(page.body.total).toBe(3);
    expect((await api().get("/products/categories").set("Authorization", me.bearer)).body.categories).toEqual(["Audio", "Smartphones"]);
  });

  it("returns 404 for a missing product and hides inactive ones unless asked", async () => {
    const me = await signedIn("manager");
    expect((await api().get("/products/PRD-404").set("Authorization", me.bearer)).status).toBe(404);
    await makeProduct({ id: "PRD-010", name: "Old stock" });
    await api().patch("/products/PRD-010").set("Authorization", me.bearer).send({ active: false });
    expect((await api().get("/products").set("Authorization", me.bearer)).body.total).toBe(0);
    expect((await api().get("/products?includeInactive=true").set("Authorization", me.bearer)).body.total).toBe(1);
  });
});

describe("adding a product", () => {
  it("creates a product with the next code and no prices or stock", async () => {
    const keeper = await signedIn("stock_keeper");
    const res = await api().post("/products").set("Authorization", keeper.bearer).send(phone);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      id: "PRD-001",
      name: "Galaxy S24",
      stock: 0,
      price: null,
      wholesalePrice: null,
      cost: null,
      sellableRetail: false,
      sellableWholesale: false,
      serialTracked: false,
      active: true,
    });
    const next = await api().post("/products").set("Authorization", keeper.bearer).send({ ...phone, name: "Galaxy S24 Ultra" });
    expect(next.body.id).toBe("PRD-002");
    expect(await auditActions()).toContain("Product added");
  });

  it("writes an opening batch and movement when it starts with stock", async () => {
    const keeper = await signedIn("stock_keeper");
    const res = await api().post("/products").set("Authorization", keeper.bearer).send({ ...phone, openingStock: 12 });
    expect(res.body.stock).toBe(12);
    const batches = await query<{ source: string; quantity: number; unit_cost: number }>(pool, "SELECT * FROM batches");
    expect(batches).toMatchObject([{ source: "Opening balance", quantity: 12, unit_cost: 0 }]);
    const moves = await api().get("/stock/movements").set("Authorization", keeper.bearer);
    expect(moves.body.items[0]).toMatchObject({ change: 12, balance: 12, kind: "Opening balance", by: keeper.name });
  });

  it("needs one serial number per unit for a tracked product, and records them", async () => {
    const keeper = await signedIn("stock_keeper");
    const body = { ...phone, serialTracked: true, openingStock: 2 };
    const missing = await api().post("/products").set("Authorization", keeper.bearer).send(body);
    expect(missing.status).toBe(400);
    expect(missing.body.message).toMatch(/Enter 2 serial numbers/);
    expect(await query(pool, "SELECT id FROM products")).toHaveLength(0);

    const ok = await api().post("/products").set("Authorization", keeper.bearer).send({ ...body, serials: ["abc1", " abc2 "] });
    expect(ok.status).toBe(201);
    const serials = await api().get("/stock/serials?productId=PRD-001").set("Authorization", keeper.bearer);
    expect(serials.body.items.map((s: { serial: string }) => s.serial)).toEqual(["ABC1", "ABC2"]);
  });

  it("refuses repeated serials and serials already on record, without leaving a half-made product", async () => {
    const keeper = await signedIn("stock_keeper");
    const body = { ...phone, serialTracked: true, openingStock: 2 };
    const repeated = await api().post("/products").set("Authorization", keeper.bearer).send({ ...body, serials: ["A1", "a1"] });
    expect(repeated.status).toBe(409);
    await api().post("/products").set("Authorization", keeper.bearer).send({ ...body, serials: ["A1", "A2"] });
    const clash = await api().post("/products").set("Authorization", keeper.bearer).send({ ...body, name: "Other phone", serials: ["A2", "A3"] });
    expect(clash.status).toBe(409);
    const products = await query(pool, "SELECT id FROM products");
    expect(products).toHaveLength(1);
  });

  it("refuses serial numbers on an untracked product", async () => {
    const keeper = await signedIn("stock_keeper");
    const res = await api().post("/products").set("Authorization", keeper.bearer).send({ ...phone, openingStock: 1, serials: ["X1"] });
    expect(res.status).toBe(400);
  });

  it("refuses a duplicate name, bad numbers, and roles that cannot add products", async () => {
    const keeper = await signedIn("stock_keeper");
    await api().post("/products").set("Authorization", keeper.bearer).send(phone);
    expect((await api().post("/products").set("Authorization", keeper.bearer).send({ ...phone, name: "galaxy s24" })).status).toBe(409);
    expect((await api().post("/products").set("Authorization", keeper.bearer).send({ ...phone, name: "New", openingStock: -1 })).status).toBe(400);
    expect((await api().post("/products").set("Authorization", keeper.bearer).send({ ...phone, name: "New", openingStock: 1.5 })).status).toBe(400);
    expect((await api().post("/products").set("Authorization", keeper.bearer).send({ category: "x" })).status).toBe(400);
    for (const role of ["sales", "cashier"] as const) {
      const me = await signedIn(role);
      expect((await api().post("/products").set("Authorization", me.bearer).send({ ...phone, name: `By ${role}` })).status, role).toBe(403);
    }
  });
});

describe("setting prices", () => {
  it("sets cost, retail and wholesale together, and logs as sensitive", async () => {
    const keeper = await signedIn("stock_keeper");
    await api().post("/products").set("Authorization", keeper.bearer).send({ name: "iPhone 15 Pro", category: "Smartphones" });
    const manager = await signedIn("manager");
    const res = await api()
      .put("/products/PRD-001/pricing")
      .set("Authorization", manager.bearer)
      .send({ cost: 10900, price: 12999.999, wholesalePrice: 11800.4 });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      cost: 10900,
      price: 13000,
      wholesalePrice: 11800.4,
      sellableRetail: true,
      sellableWholesale: true,
    });
    const audit = await api().get("/audit?level=Sensitive").set("Authorization", manager.bearer);
    expect(audit.body.items[0]).toMatchObject({ action: "Price set" });
    expect(audit.body.items[0].detail).toMatch(/retail/);
  });

  it("keeps pricing to the owner and managers", async () => {
    await makeProduct({ id: "PRD-001", name: "iPhone 15 Pro" });
    const keeper = await signedIn("stock_keeper");
    expect(
      (
        await api()
          .put("/products/PRD-001/pricing")
          .set("Authorization", keeper.bearer)
          .send({ cost: 1, price: 2, wholesalePrice: 1.5 })
      ).status,
    ).toBe(403);
    expect((await api().patch("/products/PRD-001").set("Authorization", keeper.bearer).send({ category: "Phones" })).status).toBe(200);
  });

  it("refuses price changes through the product patch", async () => {
    await makeProduct({ id: "PRD-001", name: "iPhone 15 Pro" });
    const manager = await signedIn("manager");
    expect((await api().patch("/products/PRD-001").set("Authorization", manager.bearer).send({ price: 1 })).status).toBe(400);
  });
});

describe("changing a product", () => {
  it("renames without clashing, clears a variant with null, and refuses an empty change", async () => {
    await makeProduct({ id: "PRD-001", name: "iPhone 15 Pro" });
    await makeProduct({ id: "PRD-002", name: "AirPods" });
    const manager = await signedIn("manager");
    expect((await api().patch("/products/PRD-002").set("Authorization", manager.bearer).send({ name: "iphone 15 pro" })).status).toBe(409);
    expect((await api().patch("/products/PRD-002").set("Authorization", manager.bearer).send({ variant: "White" })).body.variant).toBe("White");
    expect((await api().patch("/products/PRD-002").set("Authorization", manager.bearer).send({ variant: null })).body.variant).toBeNull();
    expect((await api().patch("/products/PRD-002").set("Authorization", manager.bearer).send({})).status).toBe(400);
    expect((await api().patch("/products/PRD-404").set("Authorization", manager.bearer).send({ name: "X" })).status).toBe(404);
  });

  it("cannot be used to change stock", async () => {
    await makeProduct({ id: "PRD-001", name: "iPhone 15 Pro", stock: 5 });
    const manager = await signedIn("manager");
    expect((await api().patch("/products/PRD-001").set("Authorization", manager.bearer).send({ stock: 99 } as { name?: string })).status).toBe(400);
    expect(await stockOf("PRD-001")).toBe(5);
  });
});
