-- Within Accra, many customers pay the rider. Sales sends the invoice straight to the online cashier
-- unpaid, and the cashier approves it for packing without a MoMo screenshot.
ALTER TABLE sales
  ADD COLUMN cash_on_delivery TINYINT(1) NOT NULL DEFAULT 0 AFTER delivery_location;
