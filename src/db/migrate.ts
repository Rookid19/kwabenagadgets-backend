import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { pool, query, run, type Db } from "./pool.js";

const folder = path.join(path.dirname(fileURLToPath(import.meta.url)), "migrations");

/** Splits a migration file into single statements. Statements end with a semicolon at the end of a line. */
export function statementsOf(sql: string) {
  return sql
    .split(/;\s*(?:\r?\n|$)/)
    .map((part) =>
      part
        .split(/\r?\n/)
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .trim(),
    )
    .filter(Boolean);
}

/** Applies every migration that has not run yet, in file order. Returns the names it applied. */
export async function migrate(db: Db = pool) {
  await run(
    db,
    `CREATE TABLE IF NOT EXISTS schema_migrations (
       name VARCHAR(120) NOT NULL PRIMARY KEY,
       applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
     ) ENGINE=InnoDB`,
  );
  const done = new Set(
    (await query<{ name: string }>(db, "SELECT name FROM schema_migrations")).map((row) => row.name),
  );
  const files = (await readdir(folder)).filter((file) => file.endsWith(".sql")).sort();
  const applied: string[] = [];
  for (const file of files) {
    if (done.has(file)) continue;
    const sql = await readFile(path.join(folder, file), "utf8");
    // MySQL cannot roll back table changes, so a failed file stops here and is retried from the top.
    for (const statement of statementsOf(sql)) await run(db, statement);
    await run(db, "INSERT INTO schema_migrations (name) VALUES (?)", [file]);
    applied.push(file);
  }
  return applied;
}

/** Drops every table in the connected database. Only for the test database. */
export async function dropEverything(db: Db = pool) {
  await run(db, "SET FOREIGN_KEY_CHECKS = 0");
  const tables = await query<Record<string, string>>(
    db,
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE()",
  );
  for (const table of tables) await run(db, `DROP TABLE IF EXISTS \`${table.name ?? table["TABLE_NAME"]}\``);
  await run(db, "SET FOREIGN_KEY_CHECKS = 1");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  migrate()
    .then(async (applied) => {
      console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Database is up to date.");
      await pool.end();
    })
    .catch(async (error) => {
      console.error("Migration failed:", error);
      await pool.end();
      process.exit(1);
    });
}
