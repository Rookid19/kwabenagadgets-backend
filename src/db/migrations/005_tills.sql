-- The till: one cash drawer open at a time. Cash from counter sales and cash refunds, and any pay-outs,
-- are recorded as movements against it. Expected cash is the opening float plus the movements.

CREATE TABLE tills (
  id VARCHAR(20) NOT NULL PRIMARY KEY,
  cashier VARCHAR(120) NOT NULL,
  opening DECIMAL(12,2) NOT NULL,
  counted DECIMAL(12,2) NULL,
  variance DECIMAL(12,2) NULL,
  opened_by VARCHAR(120) NOT NULL,
  opened_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  closed_by VARCHAR(120) NULL,
  closed_at DATETIME(3) NULL,
  -- Set to 1 while the till is open and NULL once it closes, so the unique key allows only one open till.
  open_slot TINYINT AS (IF(closed_at IS NULL, 1, NULL)) STORED,
  UNIQUE KEY tills_one_open (open_slot),
  KEY tills_opened (opened_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- amount is signed: money into the drawer is positive, money out is negative.
CREATE TABLE till_movements (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  till_id VARCHAR(20) NOT NULL,
  kind ENUM('Cash sale','Cash refund','Pay-out') NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  reference VARCHAR(40) NOT NULL DEFAULT '',
  note VARCHAR(300) NOT NULL DEFAULT '',
  by_name VARCHAR(120) NOT NULL,
  occurred_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY till_movements_till (till_id),
  CONSTRAINT till_movements_till_fk FOREIGN KEY (till_id) REFERENCES tills (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
