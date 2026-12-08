import { Router } from "express";
import { canManageCustomers } from "../../access.js";
import { parse } from "../../lib/validate.js";
import { actorOf, requireAccess, requireAuth, requireCapability, staffOf } from "../../middleware/auth.js";
import {
  createCustomer,
  createCustomerInput,
  creditLimitInput,
  customerQuery,
  getCustomer,
  listCustomers,
  setCreditLimit,
  updateCustomer,
  updateCustomerInput,
} from "./service.js";

export const customersRouter = Router();
customersRouter.use(requireAuth, requireAccess("customers"));

customersRouter.get("/", async (req, res) => {
  res.json(await listCustomers(parse(customerQuery, req.query), staffOf(req).role));
});

customersRouter.get("/:id", async (req, res) => {
  res.json(await getCustomer(String(req.params.id), staffOf(req).role));
});

const manage = requireCapability(canManageCustomers, "Your role cannot add or change customers.");

customersRouter.post("/", manage, async (req, res) => {
  const staff = staffOf(req);
  res.status(201).json(await createCustomer({ ...actorOf(req), role: staff.role }, parse(createCustomerInput, req.body)));
});

customersRouter.patch("/:id", manage, async (req, res) => {
  const staff = staffOf(req);
  res.json(await updateCustomer({ ...actorOf(req), role: staff.role }, String(req.params.id), parse(updateCustomerInput, req.body)));
});

customersRouter.put("/:id/credit-limit", async (req, res) => {
  const staff = staffOf(req);
  const { limit } = parse(creditLimitInput, req.body);
  res.json(await setCreditLimit({ ...actorOf(req), role: staff.role }, String(req.params.id), limit));
});
