import { Router } from "express";
import { pingDatabase } from "../db/pool.js";

export const healthRouter = Router();

healthRouter.get("/", (_req, res) => {
  res.json({ ok: true, service: "kwabenagadgets-api" });
});

healthRouter.get("/db", async (_req, res) => {
  try {
    await pingDatabase();
    res.json({ ok: true, database: "mysql" });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Database unavailable";
    res.status(503).json({ ok: false, database: "mysql", message });
  }
});
