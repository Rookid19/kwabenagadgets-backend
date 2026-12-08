-- Accounts on the server. The cash drawer is not stored here: its balance is the drawer of the latest till.
-- MoMo, bank and card balances are the sum of their movements. Money only moves in pairs, under one reference.

CREATE TABLE account_movements (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  account ENUM('momo','bank','card') NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  kind ENUM('Sale','Refund','Transfer','Banked') NOT NULL,
  reference VARCHAR(40) NOT NULL DEFAULT '',
  note VARCHAR(300) NOT NULL DEFAULT '',
  by_name VARCHAR(120) NOT NULL,
  occurred_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY account_movements_account (account, id),
  KEY account_movements_reference (reference)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE transfers (
  id VARCHAR(20) NOT NULL PRIMARY KEY,
  from_account ENUM('momo','bank','card') NOT NULL,
  to_account ENUM('momo','bank','card') NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  note VARCHAR(300) NOT NULL DEFAULT '',
  status ENUM('Posted','Waiting approval','Rejected') NOT NULL,
  requested_by VARCHAR(120) NOT NULL,
  decided_by VARCHAR(120) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY transfers_status (status),
  KEY transfers_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
