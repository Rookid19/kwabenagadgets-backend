-- Catalogue and stock: products, the stock movement log, purchase batches, and serial numbers.

CREATE TABLE products (
  id VARCHAR(20) NOT NULL PRIMARY KEY,
  name VARCHAR(160) NOT NULL,
  category VARCHAR(60) NOT NULL,
  price DECIMAL(12,2) NOT NULL,
  cost DECIMAL(12,2) NOT NULL,
  stock INT NOT NULL DEFAULT 0,
  sold INT UNSIGNED NOT NULL DEFAULT 0,
  family VARCHAR(120) NULL,
  variant VARCHAR(60) NULL,
  serial_tracked TINYINT(1) NOT NULL DEFAULT 0,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY products_category (category),
  CONSTRAINT products_stock_not_negative CHECK (stock >= 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- One row per reason stock changed. The balance is the shelf count right after the change.
CREATE TABLE stock_movements (
  id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  occurred_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  product_id VARCHAR(20) NOT NULL,
  product_name VARCHAR(160) NOT NULL,
  quantity_change INT NOT NULL,
  balance INT NOT NULL,
  kind VARCHAR(30) NOT NULL,
  reference VARCHAR(40) NOT NULL DEFAULT '',
  by_name VARCHAR(120) NOT NULL,
  note VARCHAR(300) NOT NULL DEFAULT '',
  KEY movements_product (product_id, occurred_at),
  KEY movements_time (occurred_at),
  CONSTRAINT movements_product_fk FOREIGN KEY (product_id) REFERENCES products (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Stock that arrived together at one unit cost, from a purchase order or as opening stock.
CREATE TABLE batches (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  product_id VARCHAR(20) NOT NULL,
  product_name VARCHAR(160) NOT NULL,
  source VARCHAR(40) NOT NULL,
  received_on DATE NOT NULL,
  quantity INT UNSIGNED NOT NULL,
  unit_cost DECIMAL(12,2) NOT NULL,
  KEY batches_product (product_id),
  CONSTRAINT batches_product_fk FOREIGN KEY (product_id) REFERENCES products (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Every unit of a serial-tracked product (phones, headphones) has one row here.
CREATE TABLE serial_units (
  serial VARCHAR(60) NOT NULL PRIMARY KEY,
  product_id VARCHAR(20) NOT NULL,
  batch_id INT UNSIGNED NULL,
  status ENUM('In stock','Reserved','Sold','Written off') NOT NULL DEFAULT 'In stock',
  reference VARCHAR(40) NOT NULL DEFAULT '',
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY serials_product_status (product_id, status),
  KEY serials_reference (reference),
  CONSTRAINT serials_product_fk FOREIGN KEY (product_id) REFERENCES products (id),
  CONSTRAINT serials_batch_fk FOREIGN KEY (batch_id) REFERENCES batches (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
