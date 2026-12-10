-- After MoMo is confirmed, paid WhatsApp invoices go to packing.
-- Packers start from the paid list, pack, then a second person checks.

ALTER TABLE sales
  MODIFY status ENUM(
    'Pending',
    'Awaiting payment',
    'Accepted',
    'Payment checked',
    'Ready for packing',
    'Packing',
    'Packed',
    'Ready for rider',
    'Out for delivery',
    'Delivery failed',
    'Processing',
    'Delivered',
    'Returned',
    'Cancelled'
  ) NOT NULL;

CREATE TABLE sale_pack_jobs (
  sale_id VARCHAR(20) NOT NULL PRIMARY KEY,
  stage ENUM('Packing', 'Packed', 'Verified') NOT NULL,
  packer VARCHAR(120) NOT NULL,
  checker VARCHAR(120) NULL,
  bags INT UNSIGNED NOT NULL DEFAULT 0,
  scanned_json JSON NOT NULL,
  missing_json JSON NOT NULL,
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  CONSTRAINT sale_pack_jobs_sale_fk FOREIGN KEY (sale_id) REFERENCES sales (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
