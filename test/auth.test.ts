import { beforeEach, describe, expect, it } from "vitest";
import { pool, run } from "../src/db/pool.js";
import { api, auditActions, makeStaff, resetDb, signedIn, TEST_PASSWORD, TEST_PIN } from "./helpers.js";

beforeEach(resetDb);

const login = (username: string, method: "pin" | "password", secret: string) =>
  api().post("/auth/login").send({ username, method, secret });

describe("signing in", () => {
  it("signs in with a PIN and returns the staff member and what they may open", async () => {
    const staff = await makeStaff("cashier", { username: "efua" });
    const res = await login("efua", "pin", TEST_PIN);
    expect(res.status).toBe(200);
    expect(res.body.token).toHaveLength(43);
    expect(res.body.staff).toMatchObject({ username: "efua", role: "cashier", id: staff.id });
    expect(res.body.access).toContain("retail-sales");
    expect(res.body.access).not.toContain("settings");
    expect(new Date(res.body.expiresAt).getTime()).toBeGreaterThan(Date.now());
  });

  it("signs in with a password, ignoring case in the username", async () => {
    await makeStaff("owner", { username: "kwabena" });
    const res = await login("  Kwabena ", "password", TEST_PASSWORD);
    expect(res.status).toBe(200);
  });

  it("never sends hashes back", async () => {
    await makeStaff("owner", { username: "kwabena" });
    const res = await login("kwabena", "pin", TEST_PIN);
    expect(JSON.stringify(res.body)).not.toMatch(/hash|scrypt/i);
  });

  it("stores only a hash of the token", async () => {
    await makeStaff("owner", { username: "kwabena" });
    const res = await login("kwabena", "pin", TEST_PIN);
    const [rows] = await pool.query("SELECT token_hash FROM sessions");
    const stored = (rows as { token_hash: string }[]).map((row) => row.token_hash);
    expect(stored).toHaveLength(1);
    expect(stored[0]).not.toBe(res.body.token);
  });

  it("gives the same answer for a wrong PIN and an unknown username", async () => {
    await makeStaff("owner", { username: "kwabena" });
    const wrong = await login("kwabena", "pin", "0000");
    const unknown = await login("nobody", "pin", "0000");
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.message).toBe(unknown.body.message);
  });

  it("refuses a PIN that is not four digits, and an account with no PIN", async () => {
    await makeStaff("owner", { username: "kwabena" });
    expect((await login("kwabena", "pin", "12345")).status).toBe(401);
    await run(pool, "UPDATE staff SET pin_hash = NULL WHERE username = 'kwabena'");
    expect((await login("kwabena", "pin", TEST_PIN)).status).toBe(401);
  });

  it("refuses an account that has been turned off", async () => {
    await makeStaff("sales", { username: "kweku", active: false });
    expect((await login("kweku", "password", TEST_PASSWORD)).status).toBe(401);
  });

  it("validates the request", async () => {
    expect((await api().post("/auth/login").send({ username: "ama" })).status).toBe(400);
    expect((await api().post("/auth/login").send({ username: "ama", method: "face", secret: "x" })).status).toBe(400);
    expect((await api().post("/auth/login").set("content-type", "application/json").send("{oops")).status).toBe(400);
  });

  it("locks the account after five wrong attempts, even for the right PIN, and logs it", async () => {
    await makeStaff("owner", { username: "kwabena" });
    for (let i = 0; i < 5; i++) expect((await login("kwabena", "pin", "0000")).status).toBe(401);
    const locked = await login("kwabena", "pin", TEST_PIN);
    expect(locked.status).toBe(429);
    expect(locked.body.message).toMatch(/Try again in/);
    expect(await auditActions()).toContain("Sign-in locked");
  });

  it("lets the person back in once the lock has passed, and resets the count on success", async () => {
    await makeStaff("owner", { username: "kwabena" });
    for (let i = 0; i < 5; i++) await login("kwabena", "pin", "0000");
    await run(pool, "UPDATE staff SET locked_until = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 1 MINUTE)");
    expect((await login("kwabena", "pin", TEST_PIN)).status).toBe(200);
    for (let i = 0; i < 4; i++) await login("kwabena", "pin", "0000");
    expect((await login("kwabena", "pin", TEST_PIN)).status).toBe(200);
    expect((await login("kwabena", "pin", TEST_PIN)).status).toBe(200);
  });
});

describe("sessions", () => {
  it("rejects requests with no token, a bad token, or the wrong scheme", async () => {
    expect((await api().get("/auth/me")).status).toBe(401);
    expect((await api().get("/auth/me").set("Authorization", "Bearer nonsense")).status).toBe(401);
    const { token } = await signedIn("owner");
    expect((await api().get("/auth/me").set("Authorization", `Token ${token}`)).status).toBe(401);
  });

  it("returns the signed-in staff member", async () => {
    const owner = await signedIn("owner");
    const res = await api().get("/auth/me").set("Authorization", owner.bearer);
    expect(res.status).toBe(200);
    expect(res.body.staff.username).toBe(owner.username);
    expect(res.body.access).toContain("settings");
  });

  it("ends the session on logout", async () => {
    const owner = await signedIn("owner");
    expect((await api().post("/auth/logout").set("Authorization", owner.bearer)).status).toBe(204);
    expect((await api().get("/auth/me").set("Authorization", owner.bearer)).status).toBe(401);
  });

  it("rejects an expired session", async () => {
    const owner = await signedIn("owner");
    await run(pool, "UPDATE sessions SET expires_at = DATE_SUB(UTC_TIMESTAMP(3), INTERVAL 1 SECOND)");
    expect((await api().get("/auth/me").set("Authorization", owner.bearer)).status).toBe(401);
  });

  it("stops working the moment the account is turned off", async () => {
    const sales = await signedIn("sales");
    await run(pool, "UPDATE staff SET active = 0 WHERE id = ?", [sales.id]);
    expect((await api().get("/auth/me").set("Authorization", sales.bearer)).status).toBe(401);
  });
});

describe("changing your own password and PIN", () => {
  it("needs the current password, and enforces the length rule", async () => {
    const me = await signedIn("sales");
    const wrong = await api().post("/auth/password").set("Authorization", me.bearer).send({ current: "nope-nope", next: "a-new-password" });
    expect(wrong.status).toBe(400);
    const short = await api().post("/auth/password").set("Authorization", me.bearer).send({ current: TEST_PASSWORD, next: "short" });
    expect(short.status).toBe(400);
    expect(short.body.message).toMatch(/at least 8/);
    const same = await api().post("/auth/password").set("Authorization", me.bearer).send({ current: TEST_PASSWORD, next: TEST_PASSWORD });
    expect(same.status).toBe(400);
  });

  it("changes the password, keeps this session, and signs out every other one", async () => {
    const me = await signedIn("sales", { username: "kweku" });
    const other = await login("kweku", "password", TEST_PASSWORD);
    const res = await api().post("/auth/password").set("Authorization", me.bearer).send({ current: TEST_PASSWORD, next: "a-brand-new-password" });
    expect(res.status).toBe(204);
    expect((await api().get("/auth/me").set("Authorization", me.bearer)).status).toBe(200);
    expect((await api().get("/auth/me").set("Authorization", `Bearer ${other.body.token}`)).status).toBe(401);
    expect((await login("kweku", "password", TEST_PASSWORD)).status).toBe(401);
    expect((await login("kweku", "password", "a-brand-new-password")).status).toBe(200);
    expect(await auditActions()).toContain("Password changed");
  });

  it("changes the PIN after checking the password", async () => {
    const me = await signedIn("cashier", { username: "efua" });
    expect((await api().put("/auth/pin").set("Authorization", me.bearer).send({ password: "wrong-wrong", pin: "4321" })).status).toBe(400);
    expect((await api().put("/auth/pin").set("Authorization", me.bearer).send({ password: TEST_PASSWORD, pin: "12" })).status).toBe(400);
    expect((await api().put("/auth/pin").set("Authorization", me.bearer).send({ password: TEST_PASSWORD, pin: "4321" })).status).toBe(204);
    expect((await login("efua", "pin", TEST_PIN)).status).toBe(401);
    expect((await login("efua", "pin", "4321")).status).toBe(200);
  });
});

describe("the api surface", () => {
  it("answers unknown routes with a JSON 404", async () => {
    const res = await api().get("/nothing-here");
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ ok: false, message: "Not found" });
  });

  it("serves the shop profile without signing in, and everything else needs a token", async () => {
    expect((await api().get("/shop")).status).toBe(200);
    for (const path of ["/products", "/stock/movements", "/suppliers", "/purchase-orders", "/customers", "/staff", "/audit", "/settings/alerts"])
      expect((await api().get(path)).status, path).toBe(401);
  });
});
