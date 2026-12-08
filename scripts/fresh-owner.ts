/**
 * Wipe every table (except migrations), then create one owner account and the shop profile.
 * Run: npx tsx scripts/fresh-owner.ts
 */
import { clearAll } from "../src/db/seed.js";
import { pool, run } from "../src/db/pool.js";
import { hashSecret } from "../src/lib/passwords.js";
import { initialsOf } from "../src/modules/staff/service.js";

const username = "admin";
const password = "admin@123";
const pin = "1234";
const name = "Admin";
const role = "owner";

async function main() {
  console.log("Clearing all tables…");
  await clearAll(pool);

  const [pinHash, passwordHash] = await Promise.all([hashSecret(pin), hashSecret(password)]);

  await run(
    pool,
    "INSERT INTO staff (code, name, initials, username, role, pin_hash, password_hash, active) VALUES (?, ?, ?, ?, ?, ?, ?, 1)",
    ["STF-001", name, initialsOf(name), username, role, pinHash, passwordHash],
  );
  await run(pool, "INSERT INTO counters (prefix, value) VALUES ('STF-', 1)");

  for (const [setting, value] of Object.entries({
    "shop.name": "KwabenaGadgets",
    "shop.phone": "",
    "shop.address": "",
    "shop.footer": "Thank you for shopping with us!",
  })) {
    await run(pool, "INSERT INTO settings (name, value) VALUES (?, ?)", [setting, value]);
  }

  console.log("Done. Tables are empty except:");
  console.log(`  owner  ${username} / password ${password} / PIN ${pin}`);
  console.log("  shop   KwabenaGadgets");
}

main()
  .then(() => pool.end())
  .catch(async (error) => {
    console.error(error);
    await pool.end();
    process.exit(1);
  });
