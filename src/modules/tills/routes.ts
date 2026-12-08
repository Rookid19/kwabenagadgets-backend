import { Router } from "express";
import { parse } from "../../lib/validate.js";
import {
  actorOf,
  requireAccess,
  requireAuth,
  staffOf,
} from "../../middleware/auth.js";
import {
  closeInput,
  closeTill,
  getTill,
  listDeposits,
  listTills,
  openInput,
  openTill,
  payOut,
  payoutInput,
} from "./service.js";

export const tillsRouter = Router();
tillsRouter.use(requireAuth);

// Anyone who sells or counts cash can see the till. Only the till roles can change it.
tillsRouter.get(
  "/",
  requireAccess("cash-reconciliation", "retail-sales", "wholesale-sales"),
  async (_req, res) => {
    res.json(await listTills());
  },
);

tillsRouter.get(
  "/deposits",
  requireAccess("cash-reconciliation"),
  async (_req, res) => {
    res.json(await listDeposits());
  },
);

tillsRouter.get(
  "/:id",
  requireAccess("cash-reconciliation", "retail-sales", "wholesale-sales"),
  async (req, res) => {
    res.json(await getTill(String(req.params.id)));
  },
);

tillsRouter.post(
  "/",
  requireAccess("cash-reconciliation"),
  async (req, res) => {
    const staff = staffOf(req);
    res
      .status(201)
      .json(
        await openTill(
          { ...actorOf(req), role: staff.role },
          parse(openInput, req.body),
        ),
      );
  },
);

tillsRouter.post(
  "/:id/payouts",
  requireAccess("cash-reconciliation"),
  async (req, res) => {
    const staff = staffOf(req);
    res
      .status(201)
      .json(
        await payOut(
          { ...actorOf(req), role: staff.role },
          String(req.params.id),
          parse(payoutInput, req.body),
        ),
      );
  },
);

tillsRouter.post(
  "/:id/close",
  requireAccess("cash-reconciliation"),
  async (req, res) => {
    const staff = staffOf(req);
    res.json(
      await closeTill(
        { ...actorOf(req), role: staff.role },
        String(req.params.id),
        parse(closeInput, req.body),
      ),
    );
  },
);
