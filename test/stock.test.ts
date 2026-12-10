import { beforeEach, describe, expect, it } from "vitest";
import { pool, query, withTransaction } from "../src/db/pool.js";
import { moveStock } from "../src/modules/stock/service.js";
import { api, auditActions, makeProduct, resetDb, signedIn, stockOf } from "./helpers.js";

beforeEach(resetDb);

const adjust = (bearer: string, body: object) => api().post("/stock/adjustments").set("Authorization", bearer).send(body);

describe("manual adjustments", () => {
  it("takes units off the shelf, logs the movement with its reason, and writes a sensitive audit line", async () => {
    await makeProduct({ id: "PRD-001", name: "AirPods", stock: 10, tracked: false });
    const keeper = await signedIn("stock_keeper");
    const res = await adjust(keeper.bearer, { productId: "PRD-001", change: -3, reason: "Damaged", note: "Dropped in the stock room" });
    expect(res.status).toBe(201);
    expect(res.body.balance).toBe(7);
    expect(res.body.movement).toMatchObject({
      productId: "PRD-001",
      change: -3,
      balance: 7,
      kind: "Adjustment",
      reference: "Manual",
      by: keeper.name,
      note: "Damaged: Dropped in the stock room",
    });
    expect(res.body.movement.id).toMatch(/^MOV-\d{4}$/);
    expect(await stockOf("PRD-001")).toBe(7);
    const audit = await query<{ action: string; level: string }>(pool, "SELECT action, level FROM audit_log WHERE area = 'Stock'");
    expect(audit).toEqual([{ action: "Stock adjusted", level: "Sensitive" }]);
  });

  it("adds units found on the shelf", async () => {
    await makeProduct({ id: "PRD-001", name: "AirPods", stock: 2 });
    const manager = await signedIn("manager");
    const res = await adjust(manager.bearer, { productId: "PRD-001", change: 4, reason: "Found", note: "Behind the counter" });
    expect(res.body.balance).toBe(6);
  });

  it("will not take the shelf below zero, and changes nothing when it refuses", async () => {
    await makeProduct({ id: "PRD-001", name: "AirPods", stock: 2 });
    const keeper = await signedIn("stock_keeper");
    const res = await adjust(keeper.bearer, { productId: "PRD-001", change: -3, reason: "Lost", note: "Missing" });
    expect(res.status).toBe(409);
    expect(res.body.message).toBe("AirPods only has 2 on the shelf.");
    expect(await stockOf("PRD-001")).toBe(2);
    expect(await auditActions()).toEqual([]);
  });

  it("needs a reason, a whole non-zero number, and a real product; the note is optional", async () => {
    await makeProduct({ id: "PRD-001", name: "AirPods", stock: 5 });
    const keeper = await signedIn("stock_keeper");
    const base = { productId: "PRD-001", change: -1, reason: "Lost", note: "Missing" };
    expect((await adjust(keeper.bearer, { ...base, note: "" })).status).toBe(201);
    expect(await stockOf("PRD-001")).toBe(4);
    expect((await adjust(keeper.bearer, { ...base, reason: "Boredom" })).status).toBe(400);
    expect((await adjust(keeper.bearer, { ...base, change: 0 })).status).toBe(400);
    expect((await adjust(keeper.bearer, { ...base, change: 1.5 })).status).toBe(400);
    expect((await adjust(keeper.bearer, { ...base, productId: "PRD-404" })).status).toBe(404);
    expect(await stockOf("PRD-001")).toBe(4);
  });

  it("is closed to roles that do not manage stock, and to roles that cannot even open it", async () => {
    await makeProduct({ id: "PRD-001", name: "AirPods", stock: 5 });
    for (const role of ["sales", "cashier", "payments", "packer", "rider"] as const) {
      const me = await signedIn(role);
      expect((await adjust(me.bearer, { productId: "PRD-001", change: -1, reason: "Lost", note: "x" })).status, role).toBe(403);
    }
    expect(await stockOf("PRD-001")).toBe(5);
  });

  it("will not add units of a serial-tracked product by hand", async () => {
    await makeProduct({ id: "PRD-001", name: "iPhone", stock: 2, tracked: true });
    const keeper = await signedIn("stock_keeper");
    const res = await adjust(keeper.bearer, { productId: "PRD-001", change: 1, reason: "Found", note: "Box" });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/tracked by serial number/);
    expect(await stockOf("PRD-001")).toBe(2);
  });

  it("writes off serial numbers when units of a tracked product are taken off", async () => {
    await makeProduct({ id: "PRD-001", name: "iPhone", stock: 3, tracked: true });
    const keeper = await signedIn("stock_keeper");
    await adjust(keeper.bearer, { productId: "PRD-001", change: -2, reason: "Damaged", note: "Water" });
    const rows = await query<{ status: string }>(pool, "SELECT status FROM serial_units ORDER BY serial");
    expect(rows.map((row) => row.status)).toEqual(["Written off", "Written off", "In stock"]);
    expect(await stockOf("PRD-001")).toBe(1);
  });

  it("refuses, and rolls everything back, when the serial register cannot cover the units", async () => {
    await makeProduct({ id: "PRD-001", name: "iPhone", stock: 3, tracked: true });
    await pool.query("DELETE FROM serial_units WHERE serial <> 'PRD-001-S1'");
    const keeper = await signedIn("stock_keeper");
    const res = await adjust(keeper.bearer, { productId: "PRD-001", change: -2, reason: "Lost", note: "Gone" });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/needs 2 serial numbers in stock, but only 1/);
    expect(await stockOf("PRD-001")).toBe(3);
    expect(await query(pool, "SELECT 1 FROM stock_movements WHERE kind = 'Adjustment'")).toHaveLength(0);
  });

  it("never oversells when two adjustments race for the last units", async () => {
    await makeProduct({ id: "PRD-001", name: "AirPods", stock: 5 });
    const keeper = await signedIn("stock_keeper");
    const body = { productId: "PRD-001", change: -3, reason: "Lost", note: "Race" };
    const [a, b] = await Promise.all([adjust(keeper.bearer, body), adjust(keeper.bearer, body)]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    expect(await stockOf("PRD-001")).toBe(2);
    const moves = await query<{ balance: number }>(pool, "SELECT balance FROM stock_movements WHERE kind = 'Adjustment'");
    expect(moves.map((m) => m.balance)).toEqual([2]);
  });
});

describe("moving stock for sales and orders", () => {
  const move = (productId: string, change: number, kind: Parameters<typeof moveStock>[3]["kind"], reference: string) =>
    withTransaction((conn) => moveStock(conn, productId, change, { kind, reference, by: "Test" }));
  const serialsOf = (reference: string) =>
    query<{ status: string }>(pool, "SELECT status FROM serial_units WHERE reference = ?", [reference]);

  it("marks serials sold, and puts them back when the unit is returned against the same order", async () => {
    await makeProduct({ id: "PRD-001", name: "iPhone", stock: 3, tracked: true });
    await move("PRD-001", -2, "Sale", "CD-1");
    expect(await serialsOf("CD-1")).toEqual([{ status: "Sold" }, { status: "Sold" }]);
    expect(await stockOf("PRD-001")).toBe(1);
    await move("PRD-001", 1, "Return", "CD-1");
    expect(await stockOf("PRD-001")).toBe(2);
    expect(await serialsOf("CD-1")).toHaveLength(1);
  });

  it("reserves for an order and releases the reservation", async () => {
    await makeProduct({ id: "PRD-001", name: "iPhone", stock: 2, tracked: true });
    await move("PRD-001", -1, "Reserved", "CD-7");
    expect(await serialsOf("CD-7")).toEqual([{ status: "Reserved" }]);
    await move("PRD-001", 1, "Released", "CD-7");
    expect(await serialsOf("CD-7")).toHaveLength(0);
    expect(await stockOf("PRD-001")).toBe(2);
  });

  it("refuses to return units that were never linked to that order", async () => {
    await makeProduct({ id: "PRD-001", name: "iPhone", stock: 2, tracked: true });
    await move("PRD-001", -1, "Sale", "CD-1");
    await expect(move("PRD-001", 1, "Return", "CD-999")).rejects.toThrow(/only 0 of 1 serial numbers are linked to CD-999/);
    expect(await stockOf("PRD-001")).toBe(1);
  });

  it("moves untracked stock without touching serials, and still blocks going below zero", async () => {
    await makeProduct({ id: "PRD-002", name: "AirPods", stock: 2 });
    await move("PRD-002", -2, "Sale", "CD-2");
    await expect(move("PRD-002", -1, "Sale", "CD-3")).rejects.toThrow("AirPods only has 0 on the shelf.");
    expect(await stockOf("PRD-002")).toBe(0);
    expect(await query(pool, "SELECT 1 FROM serial_units")).toHaveLength(0);
  });

  it("refuses a zero or fractional change and an unknown product", async () => {
    await makeProduct({ id: "PRD-002", name: "AirPods", stock: 2 });
    await expect(move("PRD-002", 0, "Sale", "x")).rejects.toThrow();
    await expect(move("PRD-002", 0.5, "Sale", "x")).rejects.toThrow();
    await expect(move("PRD-404", -1, "Sale", "x")).rejects.toThrow(/No product/);
  });
});

describe("reading stock", () => {
  it("lists movements newest first, with filters and paging, to roles that open Stock", async () => {
    await makeProduct({ id: "PRD-001", name: "AirPods", stock: 10 });
    await makeProduct({ id: "PRD-002", name: "Sony", stock: 4 });
    const keeper = await signedIn("stock_keeper");
    await adjust(keeper.bearer, { productId: "PRD-001", change: -1, reason: "Lost", note: "n" });
    const get = (qs = "") => api().get(`/stock/movements${qs}`).set("Authorization", keeper.bearer);
    const all = await get();
    expect(all.body.total).toBe(3);
    expect(all.body.items[0].kind).toBe("Adjustment");
    expect((await get("?productId=PRD-002")).body.items).toHaveLength(1);
    expect((await get("?kind=Adjustment")).body.total).toBe(1);
    expect((await get("?kind=Nonsense")).status).toBe(400);
    expect((await get("?limit=1&offset=1")).body.items[0].kind).toBe("Opening balance");
    expect((await get("?from=2999-01-01")).body.total).toBe(0);
    for (const role of ["sales", "cashier", "packer"] as const) {
      const me = await signedIn(role);
      expect((await api().get("/stock/movements").set("Authorization", me.bearer)).status, role).toBe(403);
    }
  });

  it("lists batches and serial numbers with filters", async () => {
    await makeProduct({ id: "PRD-001", name: "iPhone", stock: 3, tracked: true });
    await makeProduct({ id: "PRD-002", name: "AirPods", stock: 5 });
    const keeper = await signedIn("stock_keeper");
    const batches = await api().get("/stock/batches").set("Authorization", keeper.bearer);
    expect(batches.body.batches).toHaveLength(2);
    expect(batches.body.batches[0]).toMatchObject({ source: "Opening balance", received: "2026-11-01" });
    expect((await api().get("/stock/batches?productId=PRD-002").set("Authorization", keeper.bearer)).body.batches).toHaveLength(1);

    const serials = await api().get("/stock/serials").set("Authorization", keeper.bearer);
    expect(serials.body.total).toBe(3);
    expect(serials.body.items[0]).toMatchObject({ productName: "iPhone", status: "In stock", reference: "" });
    expect((await api().get("/stock/serials?q=S2").set("Authorization", keeper.bearer)).body.total).toBe(1);
    expect((await api().get("/stock/serials?status=Sold").set("Authorization", keeper.bearer)).body.total).toBe(0);
    expect((await api().get("/stock/serials?status=Lost").set("Authorization", keeper.bearer)).status).toBe(400);
  });
});
