import { Router } from "express";
import { z } from "zod";
import { canSeeAudit } from "../../access.js";
import { pool } from "../../db/pool.js";
import { pageQuery, parse } from "../../lib/validate.js";
import { requireAuth, requireCapability } from "../../middleware/auth.js";
import { listAudit } from "./service.js";

export const auditRouter = Router();
auditRouter.use(requireAuth, requireCapability(canSeeAudit, "Your role cannot read the audit log."));

const filterQuery = pageQuery.extend({
  area: z.string().trim().min(1).max(30).optional(),
  level: z.enum(["Info", "Sensitive"]).optional(),
  q: z.string().trim().min(1).max(100).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
});

auditRouter.get("/", async (req, res) => {
  res.json(await listAudit(pool, parse(filterQuery, req.query)));
});
