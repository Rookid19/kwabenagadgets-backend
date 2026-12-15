import { Router } from "express";
import { canManageStock, canSetPrices } from "../../access.js";
import { parse } from "../../lib/validate.js";
import {
  actorOf,
  requireAccess,
  requireAuth,
  requireCapability,
  staffOf,
} from "../../middleware/auth.js";
import {
  bulkPricingInput,
  createProduct,
  createProductInput,
  getProduct,
  listCategories,
  listProducts,
  pricingInput,
  productQuery,
  setBulkProductPricing,
  setProductPricing,
  updateProduct,
  updateProductInput,
} from "./service.js";

export const productsRouter = Router();
productsRouter.use(
  requireAuth,
  // Packers and riders work from the order, not the catalogue, so they do not get prices.
  requireAccess("products", "stock", "suppliers", "retail-sales", "wholesale-sales", "phone-orders", "pricing", "combos"),
);

productsRouter.get("/", async (req, res) => {
  res.json(await listProducts(parse(productQuery, req.query), staffOf(req).role));
});

productsRouter.get("/categories", async (_req, res) => {
  res.json({ categories: await listCategories() });
});

productsRouter.put(
  "/pricing/bulk",
  requireCapability(canSetPrices, "Only the owner or a manager can set prices."),
  async (req, res) => {
    const staff = staffOf(req);
    res.json(
      await setBulkProductPricing(
        { ...actorOf(req), role: staff.role },
        parse(bulkPricingInput, req.body),
      ),
    );
  },
);

productsRouter.get("/:id", async (req, res) => {
  res.json(await getProduct(String(req.params.id), staffOf(req).role));
});

productsRouter.post(
  "/",
  requireCapability(canManageStock, "Your role cannot add products."),
  async (req, res) => {
    const staff = staffOf(req);
    res
      .status(201)
      .json(await createProduct({ ...actorOf(req), role: staff.role }, parse(createProductInput, req.body)));
  },
);

productsRouter.put(
  "/:id/pricing",
  requireCapability(canSetPrices, "Only the owner or a manager can set prices."),
  async (req, res) => {
    const staff = staffOf(req);
    res.json(
      await setProductPricing(
        { ...actorOf(req), role: staff.role },
        String(req.params.id),
        parse(pricingInput, req.body),
      ),
    );
  },
);

productsRouter.patch(
  "/:id",
  requireCapability(canManageStock, "Your role cannot change products."),
  async (req, res) => {
    const staff = staffOf(req);
    res.json(
      await updateProduct(
        { ...actorOf(req), role: staff.role },
        String(req.params.id),
        parse(updateProductInput, req.body),
      ),
    );
  },
);
