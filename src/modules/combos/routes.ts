import { Router } from "express";
import { canSetPrices } from "../../access.js";
import { parse } from "../../lib/validate.js";
import {
  actorOf,
  requireAccess,
  requireAuth,
  requireCapability,
  staffOf,
} from "../../middleware/auth.js";
import {
  comboInput,
  createCombo,
  listCombos,
  updateCombo,
  updateComboInput,
  comboView,
} from "./service.js";
import { pool } from "../../db/pool.js";

export const combosRouter = Router();
combosRouter.use(
  requireAuth,
  requireAccess("combos", "pricing", "retail-sales", "wholesale-sales", "products"),
);

combosRouter.get("/", async (req, res) => {
  const includeInactive = String(req.query.includeInactive ?? "") === "true";
  res.json(await listCombos(includeInactive));
});

combosRouter.get("/:id", async (req, res) => {
  res.json(await comboView(pool, String(req.params.id)));
});

combosRouter.post(
  "/",
  requireCapability(canSetPrices, "Only the owner or a manager can create combos."),
  async (req, res) => {
    const staff = staffOf(req);
    res
      .status(201)
      .json(await createCombo({ ...actorOf(req), role: staff.role }, parse(comboInput, req.body)));
  },
);

combosRouter.patch(
  "/:id",
  requireCapability(canSetPrices, "Only the owner or a manager can change combos."),
  async (req, res) => {
    const staff = staffOf(req);
    res.json(
      await updateCombo(
        { ...actorOf(req), role: staff.role },
        String(req.params.id),
        parse(updateComboInput, req.body),
      ),
    );
  },
);
