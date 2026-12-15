import { describe, expect, it } from "vitest";
import { accessByRole, canAccess, canApproveCredit, canManageSettings, canManageStock, modules, roles } from "../src/access.js";
import { statementsOf } from "../src/db/migrate.js";
import { round2 } from "../src/lib/money.js";
import { hashSecret, hashToken, newToken, verifySecret } from "../src/lib/passwords.js";
import { parseSerials } from "../src/modules/stock/serials.js";
import { initialsOf, validateNewPassword } from "../src/modules/staff/service.js";

describe("passwords", () => {
  it("accepts the right secret and rejects a wrong one", async () => {
    const stored = await hashSecret("cidora-admin");
    expect(stored.startsWith("scrypt$")).toBe(true);
    expect(await verifySecret("cidora-admin", stored)).toBe(true);
    expect(await verifySecret("cidora-admiN", stored)).toBe(false);
  });

  it("salts every hash, so the same secret never hashes the same way twice", async () => {
    expect(await hashSecret("1234")).not.toBe(await hashSecret("1234"));
  });

  it("rejects missing or malformed stored hashes", async () => {
    expect(await verifySecret("x", null)).toBe(false);
    expect(await verifySecret("x", "plaintext")).toBe(false);
    expect(await verifySecret("x", "scrypt$1$2$3$a")).toBe(false);
  });

  it("creates long random tokens and stores only their hash", () => {
    const a = newToken();
    const b = newToken();
    expect(a.token).not.toBe(b.token);
    expect(a.token.length).toBeGreaterThanOrEqual(43);
    expect(a.hash).toBe(hashToken(a.token));
    expect(a.hash).toHaveLength(64);
    expect(a.hash).not.toContain(a.token);
  });
});

describe("roles and access", () => {
  it("every role can open Home", () => {
    for (const role of roles) expect(canAccess(role, "home")).toBe(true);
  });

  it("only the super admin and owner can open Settings", () => {
    expect(roles.filter((role) => canAccess(role, "settings"))).toEqual(["super_admin", "owner"]);
    expect(canManageSettings("manager")).toBe(false);
  });

  it("riders only see deliveries, packers only packing and orders", () => {
    expect(accessByRole.rider).toEqual(["home", "orders", "deliveries"]);
    expect(accessByRole.online_delivery).toEqual(["home", "orders"]);
    expect(accessByRole.packer).toEqual(["home", "packing", "orders"]);
  });

  it("only known screens are granted, and managers get everything but Settings", () => {
    for (const role of roles) for (const slug of accessByRole[role]) expect(modules).toContain(slug);
    expect(accessByRole.manager).toHaveLength(modules.length - 1);
  });

  it("stock and credit powers follow the admin app", () => {
    expect(canManageStock("stock_keeper")).toBe(true);
    expect(canManageStock("sales")).toBe(false);
    expect(canApproveCredit("manager")).toBe(true);
    expect(canApproveCredit("stock_keeper")).toBe(false);
  });
});

describe("helpers", () => {
  it("rounds money to pesewas", () => {
    expect(round2(1.005)).toBe(1.01);
    expect(round2(10.1 + 0.2)).toBe(10.3);
    expect(round2(2850)).toBe(2850);
  });

  it("makes initials from the first two words", () => {
    expect(initialsOf("Ama Serwaa")).toBe("AS");
    expect(initialsOf("  kofi   asante boateng ")).toBe("KA");
    expect(initialsOf("Nana")).toBe("N");
  });

  it("checks new passwords like the admin sign-in", () => {
    expect(validateNewPassword("short")).toBe("Use at least 8 characters.");
    expect(validateNewPassword("long-enough")).toBeNull();
  });

  it("splits typed or scanned serials", () => {
    expect(parseSerials("abc1, abc2\n abc3  ")).toEqual(["ABC1", "ABC2", "ABC3"]);
  });

  it("splits a migration file into statements and drops comments", () => {
    const sql = "-- header\nCREATE TABLE a (id INT);\n\n-- another\nCREATE TABLE b (id INT);\n";
    expect(statementsOf(sql)).toEqual(["CREATE TABLE a (id INT)", "CREATE TABLE b (id INT)"]);
  });
});
