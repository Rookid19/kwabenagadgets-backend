import { Router } from "express";
import { canManageStock } from "../../access.js";
import { parse } from "../../lib/validate.js";
import { actorOf, requireAccess, requireAuth, requireCapability, staffOf } from "../../middleware/auth.js";
import {
  createSupplier,
  createSupplierInput,
  draftOrder,
  draftOrderInput,
  getOrder,
  getSupplier,
  listOrders,
  listSuppliers,
  markInTransit,
  orderQuery,
  placeOrder,
  receiveInput,
  receiveOrder,
  updateSupplier,
  updateSupplierInput,
} from "./service.js";

const manage = requireCapability(canManageStock, "Your role cannot change suppliers or purchasing.");

export const suppliersRouter = Router();
suppliersRouter.use(requireAuth, requireAccess("suppliers"));

suppliersRouter.get("/", async (_req, res) => {
  res.json({ suppliers: await listSuppliers() });
});

suppliersRouter.get("/:id", async (req, res) => {
  res.json(await getSupplier(String(req.params.id)));
});

suppliersRouter.post("/", manage, async (req, res) => {
  const staff = staffOf(req);
  res.status(201).json(await createSupplier({ ...actorOf(req), role: staff.role }, parse(createSupplierInput, req.body)));
});

suppliersRouter.patch("/:id", manage, async (req, res) => {
  const staff = staffOf(req);
  res.json(await updateSupplier({ ...actorOf(req), role: staff.role }, String(req.params.id), parse(updateSupplierInput, req.body)));
});

export const purchaseOrdersRouter = Router();
purchaseOrdersRouter.use(requireAuth, requireAccess("suppliers"));

purchaseOrdersRouter.get("/", async (req, res) => {
  res.json(await listOrders(parse(orderQuery, req.query)));
});

purchaseOrdersRouter.get("/:id", async (req, res) => {
  res.json(await getOrder(String(req.params.id)));
});

purchaseOrdersRouter.post("/", manage, async (req, res) => {
  res.status(201).json(await draftOrder(actorOf(req), parse(draftOrderInput, req.body)));
});

purchaseOrdersRouter.post("/:id/place", manage, async (req, res) => {
  res.json(await placeOrder(actorOf(req), String(req.params.id)));
});

purchaseOrdersRouter.post("/:id/in-transit", manage, async (req, res) => {
  res.json(await markInTransit(actorOf(req), String(req.params.id)));
});

purchaseOrdersRouter.post("/:id/receive", manage, async (req, res) => {
  res.json(await receiveOrder(actorOf(req), String(req.params.id), parse(receiveInput, req.body ?? {})));
});
