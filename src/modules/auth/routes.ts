import { Router } from "express";
import { z } from "zod";
import { requireAuth, staffOf } from "../../middleware/auth.js";
import { parse, text } from "../../lib/validate.js";
import { changePassword, changePin, currentStaff, signIn, signOut } from "./service.js";
import { passwordField, pinField } from "../staff/service.js";

export const authRouter = Router();

const loginInput = z.object({
  username: text("Username", 40),
  method: z.enum(["pin", "password"], { error: "Choose PIN or password." }),
  secret: z.string({ error: "Enter your PIN or password." }).min(1, "Enter your PIN or password.").max(200),
});

authRouter.post("/login", async (req, res) => {
  const input = parse(loginInput, req.body);
  res.json(await signIn(input));
});

authRouter.post("/logout", requireAuth, async (req, res) => {
  await signOut(staffOf(req));
  res.status(204).end();
});

authRouter.get("/me", requireAuth, (req, res) => {
  res.json(currentStaff(staffOf(req)));
});

authRouter.post("/password", requireAuth, async (req, res) => {
  const input = parse(z.object({ current: z.string().min(1, "Enter your current password."), next: passwordField }), req.body);
  await changePassword(staffOf(req), input.current, input.next);
  res.status(204).end();
});

authRouter.put("/pin", requireAuth, async (req, res) => {
  const input = parse(z.object({ password: z.string().min(1, "Enter your current password."), pin: pinField }), req.body);
  await changePin(staffOf(req), input.password, input.pin);
  res.status(204).end();
});
