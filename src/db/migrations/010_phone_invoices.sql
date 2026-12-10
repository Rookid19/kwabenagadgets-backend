-- WhatsApp / phone invoices: agreed with the customer, sent for payment.
-- Stock stays on the shelf until the order is accepted later.

ALTER TABLE sales
  MODIFY channel ENUM('Retail', 'Wholesale', 'WhatsApp') NOT NULL,
  MODIFY status ENUM('Pending', 'Delivered', 'Processing', 'Returned') NOT NULL,
  MODIFY payment ENUM('Pending', 'Paid', 'Credit') NOT NULL;
