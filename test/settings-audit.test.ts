import { beforeEach, describe, expect, it } from "vitest";
import { pool, run } from "../src/db/pool.js";
import { logAudit } from "../src/modules/audit/service.js";
import { api, auditActions, resetDb, signedIn } from "./helpers.js";

beforeEach(resetDb);

describe("shop profile", () => {
  it("shows the default name before anything is saved", async () => {
    const res = await api().get("/shop");
    expect(res.body.name).toBe("Kwabena Gadget");
  });

  it("is saved by the owner, shown to everyone, and logged", async () => {
    const owner = await signedIn("owner");
    const put = await api()
      .put("/settings/shop")
      .set("Authorization", owner.bearer)
      .send({ name: "Kwabena Gadget", phone: "024 555 0100", address: "Oxford Street, Osu, Accra", footer: "Thanks!" });
    expect(put.status).toBe(200);
    expect((await api().get("/shop")).body).toEqual({
      name: "Kwabena Gadget",
      phone: "024 555 0100",
      address: "Oxford Street, Osu, Accra",
      footer: "Thanks!",
    });
    expect(await auditActions()).toContain("Shop profile updated");
  });

  it("needs a name, phone and address, like the admin", async () => {
    const owner = await signedIn("owner");
    const res = await api().put("/settings/shop").set("Authorization", owner.bearer).send({ name: "Shop", phone: "", address: "x" });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/phone/i);
  });

  it("is closed to managers and below", async () => {
    for (const role of ["manager", "sales", "cashier"] as const) {
      const me = await signedIn(role);
      const res = await api().put("/settings/shop").set("Authorization", me.bearer).send({ name: "A", phone: "1", address: "B" });
      expect(res.status, role).toBe(403);
    }
  });
});

describe("alert settings", () => {
  it("start on, can be switched by the owner, and every role can read them", async () => {
    const owner = await signedIn("owner");
    const sales = await signedIn("sales");
    expect((await api().get("/settings/alerts").set("Authorization", sales.bearer)).body).toEqual({
      lowStock: true,
      bigDiscount: true,
      tillDiff: true,
    });
    const put = await api().put("/settings/alerts").set("Authorization", owner.bearer).send({ lowStock: false, bigDiscount: true, tillDiff: true });
    expect(put.body.lowStock).toBe(false);
    expect((await api().get("/settings/alerts").set("Authorization", sales.bearer)).body.lowStock).toBe(false);
    expect(await auditActions()).toContain("Alert settings changed");
  });

  it("does not log a change when nothing changed", async () => {
    const owner = await signedIn("owner");
    await api().put("/settings/alerts").set("Authorization", owner.bearer).send({ lowStock: true, bigDiscount: true, tillDiff: true });
    expect(await auditActions()).not.toContain("Alert settings changed");
  });

  it("cannot be changed by a manager", async () => {
    const manager = await signedIn("manager");
    expect((await api().put("/settings/alerts").set("Authorization", manager.bearer).send({ lowStock: false, bigDiscount: false, tillDiff: false })).status).toBe(403);
  });

  it("rejects values that are not true or false", async () => {
    const owner = await signedIn("owner");
    expect((await api().put("/settings/alerts").set("Authorization", owner.bearer).send({ lowStock: "no", bigDiscount: true, tillDiff: true })).status).toBe(400);
  });
});

describe("audit log", () => {
  it("is readable by managers and above, and no one else", async () => {
    for (const role of ["manager", "owner", "super_admin"] as const) {
      const me = await signedIn(role);
      expect((await api().get("/audit").set("Authorization", me.bearer)).status, role).toBe(200);
    }
    for (const role of ["sales", "cashier", "payments", "packer", "stock_keeper", "rider"] as const) {
      const me = await signedIn(role);
      expect((await api().get("/audit").set("Authorization", me.bearer)).status, role).toBe(403);
    }
  });

  it("lists newest first with a readable code, and filters by area, level and text", async () => {
    const owner = await signedIn("owner");
    const actor = { id: owner.id, name: owner.name };
    await logAudit(pool, actor, { area: "Sales", action: "Refund", detail: "CD-2048 · GH₵ 200.00", level: "Sensitive" });
    await logAudit(pool, actor, { area: "Stock", action: "Stock adjusted", detail: "AirPods -2" });
    await logAudit(pool, actor, { area: "Sales", action: "Sale", detail: "CD-2049" });

    const all = await api().get("/audit").set("Authorization", owner.bearer);
    expect(all.body.total).toBe(3);
    expect(all.body.items[0]).toMatchObject({ action: "Sale", area: "Sales", by: owner.name });
    expect(all.body.items[0].id).toMatch(/^AUD-\d{4}$/);

    const sales = await api().get("/audit?area=Sales").set("Authorization", owner.bearer);
    expect(sales.body.items.map((row: { action: string }) => row.action)).toEqual(["Sale", "Refund"]);
    const sensitive = await api().get("/audit?level=Sensitive").set("Authorization", owner.bearer);
    expect(sensitive.body.total).toBe(1);
    const search = await api().get("/audit?q=airpods").set("Authorization", owner.bearer);
    expect(search.body.items).toHaveLength(1);
    const paged = await api().get("/audit?limit=1&offset=1").set("Authorization", owner.bearer);
    expect(paged.body.items[0].action).toBe("Stock adjusted");
    expect(paged.body.total).toBe(3);
  });

  it("treats % and _ in a search as plain characters", async () => {
    const owner = await signedIn("owner");
    await logAudit(pool, { id: owner.id, name: owner.name }, { area: "Sales", action: "Discount", detail: "50% off" });
    await logAudit(pool, { id: owner.id, name: owner.name }, { area: "Sales", action: "Sale", detail: "plain" });
    const res = await api().get("/audit?q=50%25").set("Authorization", owner.bearer);
    expect(res.body.total).toBe(1);
  });

  it("rejects a bad limit or date", async () => {
    const owner = await signedIn("owner");
    expect((await api().get("/audit?limit=0").set("Authorization", owner.bearer)).status).toBe(400);
    expect((await api().get("/audit?limit=5000").set("Authorization", owner.bearer)).status).toBe(400);
    expect((await api().get("/audit?from=not-a-date").set("Authorization", owner.bearer)).status).toBe(400);
  });

  it("can never be edited or deleted, even straight in the database", async () => {
    const owner = await signedIn("owner");
    await logAudit(pool, { id: owner.id, name: owner.name }, { area: "Sales", action: "Sale", detail: "CD-1" });
    await expect(run(pool, "UPDATE audit_log SET detail = 'tampered'")).rejects.toThrow(/cannot be changed/);
    await expect(run(pool, "DELETE FROM audit_log")).rejects.toThrow(/cannot be changed/);
    const res = await api().get("/audit").set("Authorization", owner.bearer);
    expect(res.body.items[0].detail).toBe("CD-1");
  });
});
