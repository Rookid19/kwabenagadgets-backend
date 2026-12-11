import { Router } from "express";
import { actorOf, requireAccess, requireAuth, staffOf } from "../../middleware/auth.js";
import { claimDelivery, listDeliveries, releaseDelivery } from "./service.js";

export const deliveriesRouter = Router();
deliveriesRouter.use(requireAuth, requireAccess("deliveries"));

/** Packed Within Accra orders waiting for a rider, and the ones a rider has already taken. */
deliveriesRouter.get("/", async (_req, res) => {
  res.json({ items: await listDeliveries() });
});

/** A rider takes an order for themselves. */
deliveriesRouter.post("/:id/claim", async (req, res) => {
  const staff = staffOf(req);
  res.json(await claimDelivery({ ...actorOf(req), role: staff.role }, String(req.params.id)));
});

/** The rider gives it back. */
deliveriesRouter.post("/:id/release", async (req, res) => {
  const staff = staffOf(req);
  res.json(await releaseDelivery({ ...actorOf(req), role: staff.role }, String(req.params.id)));
});
