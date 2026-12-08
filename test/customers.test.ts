import { beforeEach, describe, expect, it } from "vitest";
import { pool, run } from "../src/db/pool.js";
import { api, auditActions, resetDb, signedIn } from "./helpers.js";

beforeEach(resetDb);

async function seedCustomers() {
  const rows: [string, string, string, string, number, number][] = [
    ["CUS-0001", "Ama Mensah", "ama@example.com", "Retail", 0, 0],
    ["CUS-0002", "Abena Owusu", "abena@example.com", "Retail", 0, 1850],
    ["CUS-0003", "Nana Electronics", "orders@nana.com", "Wholesale", 20000, 5200],
    ["CUS-0004", "Keta Gadgets", "hello@keta.com", "Wholesale", 3000, 0],
  ];
  for (const [id, name, email, type, limit, balance] of rows)
    await run(pool, "INSERT INTO customers (id, name, initials, email, type, credit_limit, balance) VALUES (?, ?, ?, ?, ?, ?, ?)", [id, name, "XX", email, type, limit, balance]);
}

describe("reading customers", () => {
  it("lists, searches and filters, and pages", async () => {
    await seedCustomers();
    const me = await signedIn("manager");
    const get = (qs = "") => api().get(`/customers${qs}`).set("Authorization", me.bearer);
    expect((await get()).body.items.map((c: { name: string }) => c.name)).toEqual(["Abena Owusu", "Ama Mensah", "Keta Gadgets", "Nana Electronics"]);
    expect((await get("?q=nana")).body.total).toBe(1);
    expect((await get("?q=keta.com")).body.total).toBe(1);
    expect((await get("?type=Wholesale")).body.total).toBe(2);
    expect((await get("?owing=true")).body.items.map((c: { name: string }) => c.name)).toEqual(["Abena Owusu", "Nana Electronics"]);
    expect((await get("?limit=2&offset=2")).body.items).toHaveLength(2);
    expect((await get("?type=VIP")).status).toBe(400);
  });

  it("shows credit limits only to managers, the owner, and the super admin", async () => {
    await seedCustomers();
    for (const role of ["manager", "owner", "super_admin"] as const) {
      const me = await signedIn(role);
      expect((await api().get("/customers/CUS-0003").set("Authorization", me.bearer)).body.creditLimit, role).toBe(20000);
    }
    for (const role of ["sales", "cashier", "payments"] as const) {
      const me = await signedIn(role);
      const res = await api().get("/customers/CUS-0003").set("Authorization", me.bearer);
      expect(res.status, role).toBe(200);
      expect(res.body, role).not.toHaveProperty("creditLimit");
      expect(res.body.balance).toBe(5200);
      expect(JSON.stringify((await api().get("/customers").set("Authorization", me.bearer)).body)).not.toContain("creditLimit");
    }
  });

  it("is closed to roles that do not open Customers, and 404s a missing customer", async () => {
    for (const role of ["packer", "rider", "stock_keeper"] as const) {
      const me = await signedIn(role);
      expect((await api().get("/customers").set("Authorization", me.bearer)).status, role).toBe(403);
    }
    const me = await signedIn("sales");
    expect((await api().get("/customers/CUS-9999").set("Authorization", me.bearer)).status).toBe(404);
  });
});

describe("adding and changing customers", () => {
  it("lets sales and cashiers add a customer with the next code and initials", async () => {
    const sales = await signedIn("sales");
    const res = await api().post("/customers").set("Authorization", sales.bearer).send({ name: "Kofi Asante", email: "kofi@example.com", phone: "024 555 0199" });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ id: "CUS-0001", initials: "KA", type: "Retail", balance: 0, orders: 0, spent: 0 });
    const cashier = await signedIn("cashier");
    expect((await api().post("/customers").set("Authorization", cashier.bearer).send({ name: "Esi Mensah" })).body.id).toBe("CUS-0002");
    expect(await auditActions()).toContain("Customer added");
  });

  it("keeps payments staff to reading", async () => {
    const payments = await signedIn("payments");
    expect((await api().post("/customers").set("Authorization", payments.bearer).send({ name: "Esi Mensah" })).status).toBe(403);
  });

  it("validates the details", async () => {
    const sales = await signedIn("sales");
    const post = (body: object) => api().post("/customers").set("Authorization", sales.bearer).send(body);
    expect((await post({})).status).toBe(400);
    expect((await post({ name: "A B", email: "not-an-email" })).status).toBe(400);
    expect((await post({ name: "A B", type: "VIP" })).status).toBe(400);
  });

  it("sets a credit limit at creation only for wholesale buyers and only for managers and above", async () => {
    const sales = await signedIn("sales");
    const manager = await signedIn("manager");
    const body = { name: "Accra Phones Ltd", type: "Wholesale", creditLimit: 8000 };
    expect((await api().post("/customers").set("Authorization", sales.bearer).send(body)).status).toBe(403);
    expect((await api().post("/customers").set("Authorization", manager.bearer).send({ ...body, type: "Retail" })).status).toBe(400);
    const ok = await api().post("/customers").set("Authorization", manager.bearer).send(body);
    expect(ok.status).toBe(201);
    expect(ok.body.creditLimit).toBe(8000);
  });

  it("changes details, but not into retail while a credit limit is set, and not closing while money is owed", async () => {
    await seedCustomers();
    const manager = await signedIn("manager");
    const patch = (id: string, body: object) => api().patch(`/customers/${id}`).set("Authorization", manager.bearer).send(body);
    const renamed = await patch("CUS-0001", { name: "Ama Mensah-Boateng", phone: "020 555 0100" });
    expect(renamed.body).toMatchObject({ name: "Ama Mensah-Boateng", initials: "AM", phone: "020 555 0100" });
    expect((await patch("CUS-0004", { type: "Retail" })).status).toBe(409);
    expect((await patch("CUS-0002", { active: false })).status).toBe(409);
    expect((await patch("CUS-0001", { active: false })).status).toBe(200);
    expect((await api().get("/customers").set("Authorization", manager.bearer)).body.total).toBe(3);
    expect((await patch("CUS-0001", {})).status).toBe(400);
    expect((await patch("CUS-9999", { name: "X Y" })).status).toBe(404);
  });
});

describe("credit limits", () => {
  const setLimit = (bearer: string, id: string, limit: unknown) => api().put(`/customers/${id}/credit-limit`).set("Authorization", bearer).send({ limit });

  it("are changed by a manager, logged as sensitive with old and new values", async () => {
    await seedCustomers();
    const manager = await signedIn("manager");
    const res = await setLimit(manager.bearer, "CUS-0003", 25000.456);
    expect(res.status).toBe(200);
    expect(res.body.creditLimit).toBe(25000.46);
    const audit = await api().get("/audit?level=Sensitive").set("Authorization", manager.bearer);
    expect(audit.body.items[0]).toMatchObject({ action: "Credit limit changed", area: "Customers" });
    expect(audit.body.items[0].detail).toMatch(/Nana Electronics · GH₵ 20,000\.00 → GH₵ 25,000\.46/);
  });

  it("are refused for everyone below manager", async () => {
    await seedCustomers();
    for (const role of ["sales", "cashier", "payments"] as const) {
      const me = await signedIn(role);
      expect((await setLimit(me.bearer, "CUS-0003", 100000)).status, role).toBe(403);
    }
    const manager = await signedIn("manager");
    expect((await api().get("/customers/CUS-0003").set("Authorization", manager.bearer)).body.creditLimit).toBe(20000);
  });

  it("only apply to wholesale buyers, never go below what is owed, and must be a sane number", async () => {
    await seedCustomers();
    const manager = await signedIn("manager");
    expect((await setLimit(manager.bearer, "CUS-0001", 500)).body.message).toBe("Only wholesale buyers have a credit limit.");
    const low = await setLimit(manager.bearer, "CUS-0003", 5000);
    expect(low.status).toBe(400);
    expect(low.body.message).toMatch(/still owes GH₵ 5,200\.00/);
    expect((await setLimit(manager.bearer, "CUS-0003", 5200)).status).toBe(200);
    expect((await setLimit(manager.bearer, "CUS-0003", -1)).status).toBe(400);
    expect((await setLimit(manager.bearer, "CUS-0003", "lots")).status).toBe(400);
    expect((await setLimit(manager.bearer, "CUS-9999", 100)).status).toBe(404);
  });
});
