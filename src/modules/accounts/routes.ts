import { Router } from "express";
import { pool } from "../../db/pool.js";
import { parse } from "../../lib/validate.js";
import {
  actorOf,
  requireAccess,
  requireAuth,
  staffOf,
} from "../../middleware/auth.js";
import {
  accountsView,
  decideInput,
  decideTransfer,
  recordTransfer,
  transferInput,
} from "./service.js";

export const accountsRouter = Router();
accountsRouter.use(requireAuth, requireAccess("accounts"));

accountsRouter.get("/", async (_req, res) => {
  res.json(await accountsView(pool));
});

accountsRouter.post("/transfers", async (req, res) => {
  const transfer = await recordTransfer(
    { ...actorOf(req), role: staffOf(req).role },
    parse(transferInput, req.body),
  );
  res.status(201).json(transfer);
});

accountsRouter.post("/transfers/:id/decide", async (req, res) => {
  const decided = await decideTransfer(
    { ...actorOf(req), role: staffOf(req).role },
    String(req.params.id),
    parse(decideInput, req.body),
  );
  res.json(decided);
});
