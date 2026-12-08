import { createApp } from "./app.js";
import { config } from "./config.js";
import { pool } from "./db/pool.js";

const app = createApp();
const server = app.listen(config.port, () => {
  console.log(`KwabenaGadgets API listening on http://localhost:${config.port}`);
});

async function shutdown() {
  server.close();
  await pool.end();
}

process.on("SIGINT", () => {
  void shutdown().finally(() => process.exit(0));
});
process.on("SIGTERM", () => {
  void shutdown().finally(() => process.exit(0));
});
