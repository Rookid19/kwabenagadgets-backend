/**
 * Builds a fresh schema in the test database before any test file runs.
 * Refuses to touch any database whose name does not end in `_test`.
 */
export default async function setup() {
  process.env.NODE_ENV = "test";
  const { config } = await import("../src/config.js");
  if (!config.mysql.database.endsWith("_test"))
    throw new Error(`Refusing to reset "${config.mysql.database}". The test database name must end in _test.`);
  const { dropEverything, migrate } = await import("../src/db/migrate.js");
  const { pool } = await import("../src/db/pool.js");
  await dropEverything();
  await migrate();
  await pool.end();
}
