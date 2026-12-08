import { Router } from "express";
import { parse } from "../../lib/validate.js";
import {
  actorOf,
  requireAccess,
  requireAuth,
  staffOf,
} from "../../middleware/auth.js";
import {
  createSale,
  getSale,
  listSales,
  returnSale,
  saleInput,
  saleQuery,
} from "./service.js";

export const salesRouter = Router();
salesRouter.use(requireAuth, requireAccess("retail-sales", "wholesale-sales"));

salesRouter.get("/", async (req, res) => {
  res.json(await listSales(parse(saleQuery, req.query)));
});

salesRouter.get("/:id", async (req, res) => {
  res.json(await getSale(String(req.params.id)));
});

salesRouter.post("/:id/return", async (req, res) => {
  const staff = staffOf(req);
  res.json(
    await returnSale(
      { ...actorOf(req), role: staff.role },
      String(req.params.id),
    ),
  );
});

salesRouter.post("/", async (req, res) => {
  const staff = staffOf(req);
  res
    .status(201)
    .json(
      await createSale(
        { ...actorOf(req), role: staff.role },
        parse(saleInput, req.body),
      ),
    );
});
