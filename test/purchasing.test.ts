import { beforeEach, describe, expect, it } from "vitest";
import { pool, query } from "../src/db/pool.js";
import { api, auditActions, makeProduct, makeSupplier, resetDb, signedIn, stockOf } from "./helpers.js";

beforeEach(resetDb);

const today = () => new Date().toISOString().slice(0, 10);

async function draft(bearer: string, supplierId: string, lines: object[], extra: object = {}) {
  return api().post("/purchase-orders").set("Authorization", bearer).send({ supplierId, lines, ...extra });
}

async function ready(options: { tracked?: boolean; lines?: number } = {}) {
  const keeper = await signedIn("stock_keeper");
  const supplier = await makeSupplier("Franko Trading");
  const product = await makeProduct({ id: "PRD-001", name: "iPhone 15 Pro", stock: 0, tracked: options.tracked ?? false });
  return { keeper, supplier, product };
}

describe("suppliers", () => {
  it("are added, listed and changed by people who manage stock", async () => {
    const keeper = await signedIn("stock_keeper");
    const created = await api().post("/suppliers").set("Authorization", keeper.bearer).send({ name: "SoundHub", contact: "Ebo", leadDays: 5 });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ id: "SUP-01", name: "SoundHub", leadDays: 5, owed: 0, lastOrder: null });
    const patched = await api().patch(`/suppliers/${created.body.id}`).set("Authorization", keeper.bearer).send({ phone: "024 555 0121" });
    expect(patched.body.phone).toBe("024 555 0121");
    expect((await api().get("/suppliers").set("Authorization", keeper.bearer)).body.suppliers).toHaveLength(1);
    expect((await api().get("/suppliers/SUP-99").set("Authorization", keeper.bearer)).status).toBe(404);
  });

  it("keep the amount owed to managers and above, and log changes as sensitive", async () => {
    const supplier = await makeSupplier("SoundHub");
    const keeper = await signedIn("stock_keeper");
    const manager = await signedIn("manager");
    expect((await api().patch(`/suppliers/${supplier.id}`).set("Authorization", keeper.bearer).send({ owed: 500 })).status).toBe(403);
    expect((await api().post("/suppliers").set("Authorization", keeper.bearer).send({ name: "New", owed: 10 })).status).toBe(403);
    const res = await api().patch(`/suppliers/${supplier.id}`).set("Authorization", manager.bearer).send({ owed: 500 });
    expect(res.body.owed).toBe(500);
    const audit = await query<{ action: string; level: string }>(pool, "SELECT action, level FROM audit_log");
    expect(audit).toEqual([{ action: "Amount owed changed", level: "Sensitive" }]);
  });

  it("are closed to roles that do not open Suppliers, and cannot be changed by those who only look", async () => {
    for (const role of ["sales", "cashier", "payments", "packer", "rider"] as const) {
      const me = await signedIn(role);
      expect((await api().get("/suppliers").set("Authorization", me.bearer)).status, role).toBe(403);
    }
    const manager = await signedIn("manager");
    expect((await api().post("/suppliers").set("Authorization", manager.bearer).send({ name: "A" })).status).toBe(201);
    expect((await api().post("/suppliers").set("Authorization", manager.bearer).send({ name: "A" })).status).toBe(409);
    expect((await api().post("/suppliers").set("Authorization", manager.bearer).send({ name: "" })).status).toBe(400);
  });
});

describe("drafting a purchase order", () => {
  it("saves a draft with a running code, totals, and catalogue names filled in", async () => {
    const { keeper, supplier } = await ready();
    const res = await draft(keeper.bearer, supplier.id, [{ itemId: "PRD-001", name: "ignored", quantity: 12, unitCost: 10500 }, { name: "Screens", quantity: 20, unitCost: 180.5 }], { expected: "2026-12-10" });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ id: "PO-0001", status: "Draft", supplier: "Franko Trading", ordered: null, expected: "2026-12-10", units: 32, total: 129610, createdBy: keeper.name });
    expect(res.body.lines).toEqual([
      { itemId: "PRD-001", name: "iPhone 15 Pro", quantity: 12, unitCost: 10500 },
      { itemId: null, name: "Screens", quantity: 20, unitCost: 180.5 },
    ]);
    expect(await auditActions()).toContain("Purchase order drafted");
    expect((await draft(keeper.bearer, supplier.id, [{ itemId: "PRD-001", quantity: 1, unitCost: 1 }])).body.id).toBe("PO-0002");
  });

  it("refuses bad drafts and saves nothing", async () => {
    const { keeper, supplier } = await ready();
    const ok = { itemId: "PRD-001", quantity: 1, unitCost: 1 };
    expect((await draft(keeper.bearer, "SUP-404", [ok])).status).toBe(400);
    expect((await draft(keeper.bearer, supplier.id, [])).status).toBe(400);
    expect((await draft(keeper.bearer, supplier.id, [{ ...ok, quantity: 0 }])).status).toBe(400);
    expect((await draft(keeper.bearer, supplier.id, [{ ...ok, quantity: 1.5 }])).status).toBe(400);
    expect((await draft(keeper.bearer, supplier.id, [{ ...ok, unitCost: -1 }])).status).toBe(400);
    expect((await draft(keeper.bearer, supplier.id, [{ itemId: "PRD-404", quantity: 1, unitCost: 1 }])).status).toBe(400);
    expect((await draft(keeper.bearer, supplier.id, [{ quantity: 1, unitCost: 1 }])).status).toBe(400);
    expect((await draft(keeper.bearer, supplier.id, [ok], { expected: "10/12/2026" })).status).toBe(400);
    expect((await draft(keeper.bearer, supplier.id, [ok], { expected: "2026-02-31x" })).status).toBe(400);
    expect(await query(pool, "SELECT id FROM purchase_orders")).toHaveLength(0);
    expect(await query(pool, "SELECT id FROM purchase_order_lines")).toHaveLength(0);
  });

  it("is closed to roles that only look, and open to read for roles that open Suppliers", async () => {
    const { keeper, supplier } = await ready();
    const created = await draft(keeper.bearer, supplier.id, [{ itemId: "PRD-001", quantity: 1, unitCost: 1 }]);
    const sales = await signedIn("sales");
    expect((await draft(sales.bearer, supplier.id, [{ itemId: "PRD-001", quantity: 1, unitCost: 1 }])).status).toBe(403);
    expect((await api().get(`/purchase-orders/${created.body.id}`).set("Authorization", sales.bearer)).status).toBe(403);
    const manager = await signedIn("manager");
    expect((await api().get(`/purchase-orders/${created.body.id}`).set("Authorization", manager.bearer)).body.id).toBe("PO-0001");
    expect((await api().get("/purchase-orders/PO-9999").set("Authorization", manager.bearer)).status).toBe(404);
  });

  it("lists orders with filters, newest first", async () => {
    const { keeper, supplier } = await ready();
    const other = await makeSupplier("Other");
    const line = [{ itemId: "PRD-001", quantity: 1, unitCost: 1 }];
    await draft(keeper.bearer, supplier.id, line);
    const second = await draft(keeper.bearer, other.id, line);
    await api().post(`/purchase-orders/${second.body.id}/place`).set("Authorization", keeper.bearer);
    const get = (qs: string) => api().get(`/purchase-orders${qs}`).set("Authorization", keeper.bearer);
    expect((await get("")).body.items.map((o: { id: string }) => o.id)).toEqual(["PO-0002", "PO-0001"]);
    expect((await get("?status=Ordered")).body.items.map((o: { id: string }) => o.id)).toEqual(["PO-0002"]);
    expect((await get(`?supplierId=${supplier.id}`)).body.total).toBe(1);
    expect((await get("?status=Lost")).status).toBe(400);
  });
});

describe("placing and tracking an order", () => {
  it("goes Draft, Ordered, In transit, in order, and stamps the ordered date and the supplier's last order", async () => {
    const { keeper, supplier } = await ready();
    const po = (await draft(keeper.bearer, supplier.id, [{ itemId: "PRD-001", quantity: 1, unitCost: 1 }])).body.id;
    const call = (action: string) => api().post(`/purchase-orders/${po}/${action}`).set("Authorization", keeper.bearer);

    expect((await call("in-transit")).status).toBe(409);
    const placed = await call("place");
    expect(placed.body).toMatchObject({ status: "Ordered", ordered: today() });
    expect((await call("place")).status).toBe(409);
    expect((await api().get(`/suppliers/${supplier.id}`).set("Authorization", keeper.bearer)).body.lastOrder).toBe(today());
    expect((await call("in-transit")).body.status).toBe("In transit");
    expect((await call("in-transit")).status).toBe(409);
    expect((await api().post("/purchase-orders/PO-9999/place").set("Authorization", keeper.bearer)).status).toBe(404);
  });
});

describe("receiving an order", () => {
  async function placed(lines: object[], supplierId: string, bearer: string) {
    const po = (await draft(bearer, supplierId, lines)).body.id as string;
    await api().post(`/purchase-orders/${po}/place`).set("Authorization", bearer);
    return po;
  }
  const receive = (po: string, bearer: string, body: object = {}) => api().post(`/purchase-orders/${po}/receive`).set("Authorization", bearer).send(body);

  it("puts the stock on the shelf, writes a batch at the unit cost and one movement, and closes the order", async () => {
    const { keeper, supplier } = await ready();
    const po = await placed([{ itemId: "PRD-001", quantity: 12, unitCost: 10500 }], supplier.id, keeper.bearer);
    const res = await receive(po, keeper.bearer);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "Received", received: today(), receivedBy: keeper.name });
    expect(await stockOf("PRD-001")).toBe(12);
    const batches = await api().get("/stock/batches?productId=PRD-001").set("Authorization", keeper.bearer);
    expect(batches.body.batches).toMatchObject([{ source: po, quantity: 12, unitCost: 10500, received: today() }]);
    const moves = await api().get("/stock/movements?productId=PRD-001").set("Authorization", keeper.bearer);
    expect(moves.body.items).toMatchObject([{ kind: "Received", change: 12, balance: 12, reference: po, note: "From Franko Trading" }]);
    expect(await auditActions()).toContain("Purchase received");
  });

  it("cannot be received twice, and a draft cannot be received at all", async () => {
    const { keeper, supplier } = await ready();
    const draftId = (await draft(keeper.bearer, supplier.id, [{ itemId: "PRD-001", quantity: 5, unitCost: 1 }])).body.id;
    expect((await receive(draftId, keeper.bearer)).status).toBe(409);
    await api().post(`/purchase-orders/${draftId}/place`).set("Authorization", keeper.bearer);
    expect((await receive(draftId, keeper.bearer)).status).toBe(200);
    expect((await receive(draftId, keeper.bearer)).status).toBe(409);
    expect(await stockOf("PRD-001")).toBe(5);
  });

  it("adds the stock only once when two people press receive together", async () => {
    const { keeper, supplier } = await ready();
    const po = await placed([{ itemId: "PRD-001", quantity: 5, unitCost: 1 }], supplier.id, keeper.bearer);
    const [a, b] = await Promise.all([receive(po, keeper.bearer), receive(po, keeper.bearer)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(await stockOf("PRD-001")).toBe(5);
    expect(await query(pool, "SELECT id FROM batches")).toHaveLength(1);
  });

  it("refuses an order with an item that is not in the catalogue, and changes nothing", async () => {
    const { keeper, supplier } = await ready();
    const po = await placed(
      [{ itemId: "PRD-001", quantity: 5, unitCost: 1 }, { name: "Screens", quantity: 20, unitCost: 180 }, { name: "Adhesive", quantity: 2, unitCost: 3 }],
      supplier.id,
      keeper.bearer,
    );
    const res = await receive(po, keeper.bearer);
    expect(res.status).toBe(400);
    expect(res.body.message).toBe("Add Screens, Adhesive to the catalogue before receiving this order.");
    expect(await stockOf("PRD-001")).toBe(0);
    expect(await query(pool, "SELECT id FROM batches")).toHaveLength(0);
    expect((await api().get(`/purchase-orders/${po}`).set("Authorization", keeper.bearer)).body.status).toBe("Ordered");
  });

  it("adds the lines of one product together: two batches, one movement", async () => {
    const { keeper, supplier } = await ready();
    const po = await placed(
      [{ itemId: "PRD-001", quantity: 5, unitCost: 100 }, { itemId: "PRD-001", quantity: 3, unitCost: 110 }],
      supplier.id,
      keeper.bearer,
    );
    await receive(po, keeper.bearer);
    expect(await stockOf("PRD-001")).toBe(8);
    const batches = await query<{ quantity: number; unit_cost: number }>(pool, "SELECT quantity, unit_cost FROM batches ORDER BY id");
    expect(batches).toEqual([{ quantity: 5, unit_cost: 100 }, { quantity: 3, unit_cost: 110 }]);
    expect(await query(pool, "SELECT id FROM stock_movements WHERE kind = 'Received'")).toHaveLength(1);
  });

  describe("serial-tracked products", () => {
    it("needs exactly one serial number per unit, and records them against the first batch", async () => {
      const { keeper, supplier } = await ready({ tracked: true });
      const po = await placed([{ itemId: "PRD-001", quantity: 3, unitCost: 10500 }], supplier.id, keeper.bearer);

      const none = await receive(po, keeper.bearer);
      expect(none.status).toBe(400);
      expect(none.body.message).toBe("Enter 3 serial numbers for iPhone 15 Pro. 0 entered.");
      const short = await receive(po, keeper.bearer, { serials: { "PRD-001": ["a1", "a2"] } });
      expect(short.body.message).toBe("Enter 3 serial numbers for iPhone 15 Pro. 2 entered.");
      expect(await stockOf("PRD-001")).toBe(0);

      const ok = await receive(po, keeper.bearer, { serials: { "PRD-001": ["a1", " a2 ", "a3", ""] } });
      expect(ok.status).toBe(200);
      expect(await stockOf("PRD-001")).toBe(3);
      const rows = await query<{ serial: string; status: string; batch_id: number }>(pool, "SELECT serial, status, batch_id FROM serial_units ORDER BY serial");
      expect(rows.map((r) => [r.serial, r.status])).toEqual([["A1", "In stock"], ["A2", "In stock"], ["A3", "In stock"]]);
      expect(new Set(rows.map((r) => r.batch_id)).size).toBe(1);
    });

    it("refuses a repeated serial or one already on record, and leaves the order open", async () => {
      const { keeper, supplier } = await ready({ tracked: true });
      const po = await placed([{ itemId: "PRD-001", quantity: 2, unitCost: 1 }], supplier.id, keeper.bearer);
      const repeated = await receive(po, keeper.bearer, { serials: { "PRD-001": ["A1", "a1"] } });
      expect(repeated.status).toBe(409);
      expect(repeated.body.message).toMatch(/appears twice/);

      await makeProduct({ id: "PRD-002", name: "Other", stock: 1, tracked: true });
      const known = await receive(po, keeper.bearer, { serials: { "PRD-001": ["PRD-002-S1", "B2"] } });
      expect(known.status).toBe(409);
      expect(known.body.message).toMatch(/PRD-002-S1 is already on record/);
      expect(await stockOf("PRD-001")).toBe(0);
      expect((await api().get(`/purchase-orders/${po}`).set("Authorization", keeper.bearer)).body.status).toBe("Ordered");
      expect(await query(pool, "SELECT id FROM batches WHERE product_id = 'PRD-001'")).toHaveLength(0);
    });

    it("refuses serial numbers for a product that is not tracked or not on the order", async () => {
      const { keeper, supplier } = await ready({ tracked: false });
      const po = await placed([{ itemId: "PRD-001", quantity: 1, unitCost: 1 }], supplier.id, keeper.bearer);
      const res = await receive(po, keeper.bearer, { serials: { "PRD-001": ["A1"] } });
      expect(res.status).toBe(400);
      expect(await stockOf("PRD-001")).toBe(0);
    });
  });

  it("is closed to roles that cannot manage stock", async () => {
    const { keeper, supplier } = await ready();
    const po = await placed([{ itemId: "PRD-001", quantity: 1, unitCost: 1 }], supplier.id, keeper.bearer);
    const sales = await signedIn("sales");
    expect((await receive(po, sales.bearer)).status).toBe(403);
    expect(await stockOf("PRD-001")).toBe(0);
  });
});
