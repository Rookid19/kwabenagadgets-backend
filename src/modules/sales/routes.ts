import { Router } from "express";
import { parse } from "../../lib/validate.js";
import {
  actorOf,
  requireAccess,
  requireAuth,
  staffOf,
} from "../../middleware/auth.js";
import {
  approveCashOnDelivery,
  sendToCashierCod,
  attachPaymentProof,
  checkPackJob,
  undoPackJob,
  completePackInput,
  completePackJob,
  confirmMomoPayment,
  confirmPaymentInput,
  createPhoneInvoice,
  createSale,
  rejectMomoPayment,
  rejectPaymentInput,
  getSale,
  listSales,
  paymentProofInput,
  proofImageOf,
  phoneInvoiceInput,
  returnSale,
  saleInput,
  saleQuery,
  startPackJob,
  updatePhoneInvoice,
} from "./service.js";

export const salesRouter = Router();
salesRouter.use(
  requireAuth,
  requireAccess(
    "retail-sales",
    "wholesale-sales",
    "phone-orders",
    "packing",
    "orders",
    "online-payments",
  ),
);

salesRouter.get("/", async (req, res) => {
  res.json(await listSales(parse(saleQuery, req.query)));
});

/** Sales raises a WhatsApp / phone invoice after agreeing terms. Stock is not taken yet. */
salesRouter.post("/invoices", async (req, res) => {
  const staff = staffOf(req);
  res
    .status(201)
    .json(
      await createPhoneInvoice(
        { ...actorOf(req), role: staff.role },
        parse(phoneInvoiceInput, req.body),
      ),
    );
});

salesRouter.get("/:id", async (req, res) => {
  res.json(await getSale(String(req.params.id)));
});

/** Sales edits a WhatsApp invoice before it is paid or packing starts. */
salesRouter.patch("/:id", async (req, res) => {
  const staff = staffOf(req);
  res.json(
    await updatePhoneInvoice(
      { ...actorOf(req), role: staff.role },
      String(req.params.id),
      parse(phoneInvoiceInput, req.body),
    ),
  );
});

/** Sales attaches the MoMo screenshot the customer sent. */
salesRouter.post("/:id/payment-proof", async (req, res) => {
  const staff = staffOf(req);
  res.json(
    await attachPaymentProof(
      { ...actorOf(req), role: staff.role },
      String(req.params.id),
      parse(paymentProofInput, req.body),
    ),
  );
});

/** Cashier confirms the MoMo screenshot and marks the invoice paid. */
salesRouter.post("/:id/confirm-payment", async (req, res) => {
  const staff = staffOf(req);
  res.json(
    await confirmMomoPayment(
      { ...actorOf(req), role: staff.role },
      String(req.params.id),
      parse(confirmPaymentInput, req.body ?? {}),
    ),
  );
});

/** The screenshot itself, shown to whoever checks the payment. */
salesRouter.get("/:id/payment-proof/image", async (req, res) => {
  const proof = await proofImageOf(String(req.params.id));
  res.setHeader("Cache-Control", "private, max-age=300");
  res.type(proof.type).send(proof.data);
});

/** Sales sends a Within Accra invoice to the cashier to pay on delivery. */
salesRouter.post("/:id/pay-on-delivery", async (req, res) => {
  const staff = staffOf(req);
  res.json(
    await sendToCashierCod(
      { ...actorOf(req), role: staff.role },
      String(req.params.id),
    ),
  );
});

/** Online cashier sends a cash-on-delivery order to packing, unpaid. */
salesRouter.post("/:id/approve-cod", async (req, res) => {
  const staff = staffOf(req);
  res.json(
    await approveCashOnDelivery(
      { ...actorOf(req), role: staff.role },
      String(req.params.id),
    ),
  );
});

/** Online cashier sends a proof back to sales with the reason. */
salesRouter.post("/:id/reject-payment", async (req, res) => {
  const staff = staffOf(req);
  res.json(
    await rejectMomoPayment(
      { ...actorOf(req), role: staff.role },
      String(req.params.id),
      parse(rejectPaymentInput, req.body ?? {}),
    ),
  );
});

/** Packer starts a paid invoice from the packing bay. */
salesRouter.post("/:id/pack/start", async (req, res) => {
  const staff = staffOf(req);
  res.json(
    await startPackJob(
      { ...actorOf(req), role: staff.role },
      String(req.params.id),
    ),
  );
});

/** Packer finishes the bags and waits for a second-person check. */
salesRouter.post("/:id/pack/complete", async (req, res) => {
  const staff = staffOf(req);
  res.json(
    await completePackJob(
      { ...actorOf(req), role: staff.role },
      String(req.params.id),
      parse(completePackInput, req.body ?? {}),
    ),
  );
});

/** The packer un-ticks packed, before anyone has checked it. */
salesRouter.post("/:id/pack/undo", async (req, res) => {
  const staff = staffOf(req);
  res.json(await undoPackJob({ ...actorOf(req), role: staff.role }, String(req.params.id)));
});

/** Another packer checks the bag; order becomes ready for a rider. */
salesRouter.post("/:id/pack/check", async (req, res) => {
  const staff = staffOf(req);
  res.json(
    await checkPackJob(
      { ...actorOf(req), role: staff.role },
      String(req.params.id),
    ),
  );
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
