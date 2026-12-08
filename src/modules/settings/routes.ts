import { Router } from "express";
import { canManageSettings } from "../../access.js";
import { parse } from "../../lib/validate.js";
import { actorOf, requireAuth, requireCapability } from "../../middleware/auth.js";
import { alertsInput, getAlerts, getShop, saveAlerts, saveShop, shopInput } from "./service.js";

/** The shop profile is not secret. It is printed on every receipt, and the sign-in screen shows the name. */
export const shopRouter = Router();
shopRouter.get("/", async (_req, res) => {
  res.json(await getShop());
});

export const settingsRouter = Router();
settingsRouter.use(requireAuth);

settingsRouter.get("/shop", async (_req, res) => {
  res.json(await getShop());
});

settingsRouter.put("/shop", requireCapability(canManageSettings, "Only the owner can change the shop profile."), async (req, res) => {
  res.json(await saveShop(actorOf(req), parse(shopInput, req.body)));
});

settingsRouter.get("/alerts", async (_req, res) => {
  res.json(await getAlerts());
});

settingsRouter.put("/alerts", requireCapability(canManageSettings, "Only the owner can change alert settings."), async (req, res) => {
  res.json(await saveAlerts(actorOf(req), parse(alertsInput, req.body)));
});
