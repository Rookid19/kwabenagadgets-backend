import { beforeEach, describe, expect, it } from "vitest";
import { pool, run } from "../src/db/pool.js";
import { api, auditActions, makeStaff, resetDb, signedIn, TEST_PASSWORD } from "./helpers.js";

beforeEach(resetDb);

const newStaff = { name: "Kojo Ampofo", username: "kojo", role: "stock_keeper", password: "stock-room-pass", pin: "8008" };

describe("staff list", () => {
  it("is open to managers and above, closed to everyone else", async () => {
    for (const role of ["manager", "owner", "super_admin"] as const) {
      const me = await signedIn(role);
      expect((await api().get("/staff").set("Authorization", me.bearer)).status, role).toBe(200);
    }
    for (const role of ["sales", "cashier", "payments", "packer", "stock_keeper", "rider"] as const) {
      const me = await signedIn(role);
      expect((await api().get("/staff").set("Authorization", me.bearer)).status, role).toBe(403);
    }
  });

  it("never exposes hashes", async () => {
    const me = await signedIn("owner");
    const res = await api().get("/staff").set("Authorization", me.bearer);
    expect(JSON.stringify(res.body)).not.toMatch(/hash|scrypt/i);
    expect(res.body.staff[0]).toMatchObject({ hasPin: true, active: true });
  });
});

describe("adding staff", () => {
  it("lets the owner add someone, who can then sign in", async () => {
    const owner = await signedIn("owner");
    const res = await api().post("/staff").set("Authorization", owner.bearer).send(newStaff);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ username: "kojo", initials: "KA", role: "stock_keeper", roleLabel: "Stock keeper" });
    expect(res.body.code).toMatch(/^STF-\d{3}$/);
    const login = await api().post("/auth/login").send({ username: "kojo", method: "pin", secret: "8008" });
    expect(login.status).toBe(200);
    expect(await auditActions()).toContain("Staff account created");
  });

  it("is closed to managers and everyone below", async () => {
    for (const role of ["manager", "sales", "stock_keeper"] as const) {
      const me = await signedIn(role);
      expect((await api().post("/staff").set("Authorization", me.bearer).send(newStaff)).status, role).toBe(403);
    }
  });

  it("only lets a super admin create a super admin", async () => {
    const owner = await signedIn("owner");
    expect((await api().post("/staff").set("Authorization", owner.bearer).send({ ...newStaff, role: "super_admin" })).status).toBe(403);
    const boss = await signedIn("super_admin");
    expect((await api().post("/staff").set("Authorization", boss.bearer).send({ ...newStaff, role: "super_admin" })).status).toBe(201);
  });

  it("refuses a repeated username, a weak password, a bad PIN, and an unknown role", async () => {
    const owner = await signedIn("owner");
    await api().post("/staff").set("Authorization", owner.bearer).send(newStaff);
    const send = (body: object) => api().post("/staff").set("Authorization", owner.bearer).send({ ...newStaff, ...body });
    expect((await send({})).status).toBe(409);
    expect((await send({ username: "other", password: "short" })).status).toBe(400);
    expect((await send({ username: "other", pin: "12" })).status).toBe(400);
    expect((await send({ username: "other", role: "wizard" })).status).toBe(400);
    expect((await send({ username: "No Spaces!" })).status).toBe(400);
  });

  it("does not create the account when it is refused", async () => {
    const owner = await signedIn("owner");
    await api().post("/staff").set("Authorization", owner.bearer).send({ ...newStaff, password: "short" });
    const [rows] = await pool.query("SELECT COUNT(*) AS n FROM staff WHERE username = 'kojo'");
    expect((rows as { n: number }[])[0]!.n).toBe(0);
  });
});

describe("changing staff", () => {
  it("changes a role and ends the person's sessions so the new role applies cleanly", async () => {
    const owner = await signedIn("owner");
    const sales = await signedIn("sales");
    const res = await api().patch(`/staff/${sales.id}`).set("Authorization", owner.bearer).send({ role: "cashier" });
    expect(res.status).toBe(200);
    expect(res.body.role).toBe("cashier");
    expect((await api().get("/auth/me").set("Authorization", sales.bearer)).status).toBe(401);
    expect(await auditActions()).toContain("Staff account changed");
  });

  it("turns an account off and signs the person out immediately", async () => {
    const owner = await signedIn("owner");
    const rider = await signedIn("rider");
    await api().patch(`/staff/${rider.id}`).set("Authorization", owner.bearer).send({ active: false });
    expect((await api().get("/auth/me").set("Authorization", rider.bearer)).status).toBe(401);
    const login = await api().post("/auth/login").send({ username: rider.username, method: "password", secret: TEST_PASSWORD });
    expect(login.status).toBe(401);
  });

  it("will not let you change your own role or turn yourself off", async () => {
    const owner = await signedIn("owner");
    expect((await api().patch(`/staff/${owner.id}`).set("Authorization", owner.bearer).send({ role: "sales" })).status).toBe(400);
    expect((await api().patch(`/staff/${owner.id}`).set("Authorization", owner.bearer).send({ active: false })).status).toBe(400);
    expect((await api().patch(`/staff/${owner.id}`).set("Authorization", owner.bearer).send({ name: "Kwabena B" })).status).toBe(200);
  });

  it("keeps a super admin out of an owner's reach", async () => {
    const owner = await signedIn("owner");
    const boss = await makeStaff("super_admin");
    expect((await api().patch(`/staff/${boss.id}`).set("Authorization", owner.bearer).send({ active: false })).status).toBe(403);
    const sales = await signedIn("sales");
    expect((await api().patch(`/staff/${sales.id}`).set("Authorization", owner.bearer).send({ role: "super_admin" })).status).toBe(403);
  });

  it("returns 404 for a missing person and 400 for a bad id", async () => {
    const owner = await signedIn("owner");
    expect((await api().patch("/staff/99999").set("Authorization", owner.bearer).send({ name: "X Y" })).status).toBe(404);
    expect((await api().patch("/staff/abc").set("Authorization", owner.bearer).send({ name: "X Y" })).status).toBe(400);
  });
});

describe("resetting a password or PIN", () => {
  it("sets a new password, unlocks the account, and signs the person out everywhere", async () => {
    const owner = await signedIn("owner");
    const sales = await signedIn("sales", { username: "kweku" });
    await run(pool, "UPDATE staff SET locked_until = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 10 MINUTE), failed_attempts = 3 WHERE id = ?", [sales.id]);
    const res = await api().post(`/staff/${sales.id}/password`).set("Authorization", owner.bearer).send({ password: "reset-by-owner-1" });
    expect(res.status).toBe(204);
    expect((await api().get("/auth/me").set("Authorization", sales.bearer)).status).toBe(401);
    const login = await api().post("/auth/login").send({ username: "kweku", method: "password", secret: "reset-by-owner-1" });
    expect(login.status).toBe(200);
    expect(await auditActions()).toContain("Password reset");
  });

  it("sets a new PIN", async () => {
    const owner = await signedIn("owner");
    const cashier = await signedIn("cashier", { username: "efua" });
    expect((await api().post(`/staff/${cashier.id}/pin`).set("Authorization", owner.bearer).send({ pin: "99" })).status).toBe(400);
    expect((await api().post(`/staff/${cashier.id}/pin`).set("Authorization", owner.bearer).send({ pin: "7777" })).status).toBe(204);
    expect((await api().post("/auth/login").send({ username: "efua", method: "pin", secret: "7777" })).status).toBe(200);
  });

  it("is closed to managers", async () => {
    const manager = await signedIn("manager");
    const sales = await signedIn("sales");
    expect((await api().post(`/staff/${sales.id}/password`).set("Authorization", manager.bearer).send({ password: "another-password" })).status).toBe(403);
  });
});
