-- WhatsApp invoices: where the order is going, for the rider and the customer's PDF.

ALTER TABLE sales
  ADD COLUMN delivery_location VARCHAR(200) NOT NULL DEFAULT '' AFTER note;
