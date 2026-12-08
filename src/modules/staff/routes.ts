import { Router } from "express";
import { z } from "zod";
import { canManageStaff, canSeeStaff } from "../../access.js";
import { badRequest } from "../../lib/errors.js";
import { parse } from "../../lib/validate.js";
import { requireAuth, requireCapability, staffOf } from "../../middleware/auth.js";
import {
  createStaff,
  createStaffInput,
  listStaff,
  passwordField,
  pinField,
  resetSecret,
  updateStaff,
  updateStaffInput,
} from "./service.js";

export const staffRouter = Router();
staffRouter.use(requireAuth);

const idOf = (value: unknown) => {
  const id = Number(value);
  if (!Number.isInteger(id) || id < 1) throw badRequest("That staff id is not valid.");
  return id;
};

staffRouter.get("/", requireCapability(canSeeStaff, "Your role cannot see the staff list."), async (_req, res) => {
  res.json({ staff: await listStaff() });
});

staffRouter.post("/", requireCapability(canManageStaff, "Only the owner can add staff."), async (req, res) => {
  const input = parse(createStaffInput, req.body);
  res.status(201).json(await createStaff(staffOf(req), input));
});

staffRouter.patch("/:id", requireCapability(canManageStaff, "Only the owner can change staff."), async (req, res) => {
  const input = parse(updateStaffInput, req.body);
  res.json(await updateStaff(staffOf(req), idOf(req.params.id), input));
});

staffRouter.post("/:id/password", requireCapability(canManageStaff, "Only the owner can reset passwords."), async (req, res) => {
  const input = parse(z.object({ password: passwordField }), req.body);
  await resetSecret(staffOf(req), idOf(req.params.id), { password: input.password });
  res.status(204).end();
});

staffRouter.post("/:id/pin", requireCapability(canManageStaff, "Only the owner can reset PINs."), async (req, res) => {
  const input = parse(z.object({ pin: pinField }), req.body);
  await resetSecret(staffOf(req), idOf(req.params.id), { pin: input.pin });
  res.status(204).end();
});
