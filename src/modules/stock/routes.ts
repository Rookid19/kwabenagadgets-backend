import { Router } from "express";
import { canManageStock } from "../../access.js";
import { parse } from "../../lib/validate.js";
import { z } from "zod";
import { actorOf, requireAccess, requireAuth, requireCapability } from "../../middleware/auth.js";
import { adjustInput, adjustStock, listBatches, listMovements, listSerials, movementQuery, serialQuery } from "./service.js";

export const stockRouter = Router();
stockRouter.use(requireAuth, requireAccess("stock"));

stockRouter.get("/movements", async (req, res) => {
  res.json(await listMovements(parse(movementQuery, req.query)));
});

stockRouter.post("/adjustments", requireCapability(canManageStock, "Your role cannot adjust stock."), async (req, res) => {
  res.status(201).json(await adjustStock(actorOf(req), parse(adjustInput, req.body)));
});

stockRouter.get("/batches", async (req, res) => {
  const { productId } = parse(z.object({ productId: z.string().trim().min(1).max(20).optional() }), req.query);
  res.json({ batches: await listBatches(productId) });
});

stockRouter.get("/serials", async (req, res) => {
  res.json(await listSerials(parse(serialQuery, req.query)));
});
