/**
 * Ensures Bernice (sales), Efua (POS cashier), Esi (online cashier) and Yaw (packer) exist with known PINs.
 * Run: npx tsx --env-file=.env scripts/ensure-floor-staff.ts
 */
import { pool, query, run, queryOne } from "../src/db/pool.js";
import { hashSecret } from "../src/lib/passwords.js";
import { initialsOf } from "../src/modules/staff/service.js";

const people = [
  {
    code: "STF-003",
    name: "Bernice",
    username: "bernice",
    role: "sales",
    pin: "4004",
    password: "sales-floor",
  },
  {
    code: "STF-004",
    name: "Efua Sarpong",
    username: "efua",
    role: "cashier",
    pin: "7007",
    password: "till-cashier",
  },
  {
    code: "STF-005",
    name: "Yaw Mensah",
    username: "yaw",
    role: "packer",
    pin: "6006",
    password: "packing-bay",
  },
  {
    code: "STF-010",
    name: "Esi Owusu",
    username: "esi",
    role: "online_cashier",
    pin: "1010",
    password: "online-cashier",
  },
] as const;

async function main() {
  for (const person of people) {
    const [pinHash, passwordHash] = await Promise.all([
      hashSecret(person.pin),
      hashSecret(person.password),
    ]);
    const existing = await queryOne<{ id: number }>(
      pool,
      "SELECT id FROM staff WHERE username = ?",
      [person.username],
    );
    if (existing) {
      await run(
        pool,
        "UPDATE staff SET pin_hash = ?, password_hash = ?, name = ?, role = ?, active = 1 WHERE username = ?",
        [pinHash, passwordHash, person.name, person.role, person.username],
      );
      console.log(`updated ${person.username} · PIN ${person.pin}`);
    } else {
      await run(
        pool,
        "INSERT INTO staff (code, name, initials, username, role, pin_hash, password_hash, active) VALUES (?, ?, ?, ?, ?, ?, ?, 1)",
        [
          person.code,
          person.name,
          initialsOf(person.name),
          person.username,
          person.role,
          pinHash,
          passwordHash,
        ],
      );
      console.log(`created ${person.username} · PIN ${person.pin}`);
    }
  }

  const max = await queryOne<{ n: number }>(
    pool,
    "SELECT GREATEST(COALESCE(MAX(CAST(SUBSTRING(code, 5) AS UNSIGNED)), 0), 10) AS n FROM staff",
  );
  await run(
    pool,
    "INSERT INTO counters (prefix, value) VALUES ('STF-', ?) ON DUPLICATE KEY UPDATE value = GREATEST(value, VALUES(value))",
    [Number(max?.n ?? 10)],
  );
}

main()
  .then(() => pool.end())
  .catch(async (error) => {
    console.error(error);
    await pool.end();
    process.exit(1);
  });
