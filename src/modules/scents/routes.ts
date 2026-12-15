import { Router } from "express";
import { parse } from "../../lib/validate.js";
import {
  actorOf,
  requireAccess,
  requireAuth,
  requireCapability,
  staffOf,
} from "../../middleware/auth.js";
import {
  attachScentsToProduct,
  bulkScentsInput,
  canManageScents,
  createScent,
  deleteScent,
  getScent,
  listScents,
  scentInput,
  scentsByProduct,
  scentsForProduct,
  updateScent,
  updateScentInput,
} from "./service.js";

export const scentsRouter = Router();
scentsRouter.use(
  requireAuth,
  requireAccess("scents", "products", "phone-orders", "retail-sales", "wholesale-sales"),
);

scentsRouter.get("/", async (req, res) => {
  const includeInactive = String(req.query.includeInactive ?? "") === "true";
  res.json(await listScents(includeInactive));
});

scentsRouter.get("/by-product", async (_req, res) => {
  res.json(await scentsByProduct());
});

scentsRouter.get("/for-product/:productId", async (req, res) => {
  res.json(await scentsForProduct(String(req.params.productId)));
});

scentsRouter.get("/:id", async (req, res) => {
  res.json(await getScent(String(req.params.id)));
});

scentsRouter.post(
  "/",
  requireCapability(canManageScents, "Only the owner, a manager, or stock can manage scents."),
  async (req, res) => {
    const staff = staffOf(req);
    res
      .status(201)
      .json(await createScent({ ...actorOf(req), role: staff.role }, parse(scentInput, req.body)));
  },
);

scentsRouter.post(
  "/bulk",
  requireCapability(canManageScents, "Only the owner, a manager, or stock can manage scents."),
  async (req, res) => {
    const staff = staffOf(req);
    res.status(201).json(
      await attachScentsToProduct(
        { ...actorOf(req), role: staff.role },
        parse(bulkScentsInput, req.body),
      ),
    );
  },
);

scentsRouter.patch(
  "/:id",
  requireCapability(canManageScents, "Only the owner, a manager, or stock can manage scents."),
  async (req, res) => {
    const staff = staffOf(req);
    res.json(
      await updateScent(
        { ...actorOf(req), role: staff.role },
        String(req.params.id),
        parse(updateScentInput, req.body),
      ),
    );
  },
);

scentsRouter.delete(
  "/:id",
  requireCapability(canManageScents, "Only the owner, a manager, or stock can manage scents."),
  async (req, res) => {
    const staff = staffOf(req);
    res.json(await deleteScent({ ...actorOf(req), role: staff.role }, String(req.params.id)));
  },
);
