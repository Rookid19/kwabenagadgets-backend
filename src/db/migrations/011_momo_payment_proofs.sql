-- WhatsApp invoices: sales attaches the MoMo screenshot; the cashier confirms and marks paid.

ALTER TABLE sales
  MODIFY status ENUM(
    'Pending',
    'Awaiting payment',
    'Accepted',
    'Payment checked',
    'Ready for packing',
    'Processing',
    'Delivered',
    'Returned',
    'Cancelled'
  ) NOT NULL;

CREATE TABLE sale_payment_proofs (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  sale_id VARCHAR(20) NOT NULL,
  file_name VARCHAR(200) NOT NULL,
  note VARCHAR(300) NOT NULL DEFAULT '',
  verdict ENUM('Submitted', 'Verified', 'Rejected') NOT NULL DEFAULT 'Submitted',
  submitted_by VARCHAR(120) NOT NULL,
  reviewed_by VARCHAR(120) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  reviewed_at DATETIME(3) NULL,
  UNIQUE KEY sale_payment_proofs_sale (sale_id),
  CONSTRAINT sale_payment_proofs_sale_fk FOREIGN KEY (sale_id) REFERENCES sales (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
