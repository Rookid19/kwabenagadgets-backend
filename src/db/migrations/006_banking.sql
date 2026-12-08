-- Banking at close: the count difference is posted to the drawer, cash above the float goes to the bank,
-- and the float left stays in the drawer for the next till.

ALTER TABLE till_movements
  MODIFY kind ENUM('Cash sale','Cash refund','Pay-out','Cash-up','Banked') NOT NULL;

ALTER TABLE tills
  ADD COLUMN float_left DECIMAL(12,2) NULL AFTER variance;

CREATE TABLE bank_deposits (
  id VARCHAR(20) NOT NULL PRIMARY KEY,
  till_id VARCHAR(20) NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  by_name VARCHAR(120) NOT NULL,
  made_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY bank_deposits_till (till_id),
  CONSTRAINT bank_deposits_till_fk FOREIGN KEY (till_id) REFERENCES tills (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
