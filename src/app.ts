import cors from "cors";
import express from "express";
import { config } from "./config.js";
import { errorHandler, notFoundHandler } from "./middleware/errors.js";
import { accountsRouter } from "./modules/accounts/routes.js";
import { auditRouter } from "./modules/audit/routes.js";
import { authRouter } from "./modules/auth/routes.js";
import { productsRouter } from "./modules/catalogue/routes.js";
import { combosRouter } from "./modules/combos/routes.js";
import { customersRouter } from "./modules/customers/routes.js";
import { deliveriesRouter } from "./modules/deliveries/routes.js";
import {
  purchaseOrdersRouter,
  suppliersRouter,
} from "./modules/purchasing/routes.js";
import { salesRouter } from "./modules/sales/routes.js";
import { scentsRouter } from "./modules/scents/routes.js";
import { settingsRouter, shopRouter } from "./modules/settings/routes.js";
import { staffRouter } from "./modules/staff/routes.js";
import { stockRouter } from "./modules/stock/routes.js";
import { tillsRouter } from "./modules/tills/routes.js";
import { healthRouter } from "./routes/health.js";

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.use(cors({ origin: config.corsOrigins }));
  app.use(express.json({ limit: "5mb" }));

  app.use("/health", healthRouter);
  app.use("/shop", shopRouter);
  app.use("/auth", authRouter);
  app.use("/staff", staffRouter);
  app.use("/settings", settingsRouter);
  app.use("/audit", auditRouter);
  app.use("/products", productsRouter);
  app.use("/scents", scentsRouter);
  app.use("/combos", combosRouter);
  app.use("/stock", stockRouter);
  app.use("/suppliers", suppliersRouter);
  app.use("/purchase-orders", purchaseOrdersRouter);
  app.use("/customers", customersRouter);
  app.use("/sales", salesRouter);
  app.use("/deliveries", deliveriesRouter);
  app.use("/tills", tillsRouter);
  app.use("/accounts", accountsRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
