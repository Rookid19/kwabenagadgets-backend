-- Suppliers, purchase orders, and customers.

CREATE TABLE suppliers (
  id VARCHAR(20) NOT NULL PRIMARY KEY,
  name VARCHAR(160) NOT NULL,
  contact VARCHAR(120) NOT NULL DEFAULT '',
  phone VARCHAR(40) NOT NULL DEFAULT '',
  supplies VARCHAR(200) NOT NULL DEFAULT '',
  lead_days INT UNSIGNED NOT NULL DEFAULT 0,
  owed DECIMAL(12,2) NOT NULL DEFAULT 0,
  last_order DATE NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY suppliers_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE purchase_orders (
  id VARCHAR(20) NOT NULL PRIMARY KEY,
  supplier_id VARCHAR(20) NOT NULL,
  status ENUM('Draft','Ordered','In transit','Received') NOT NULL DEFAULT 'Draft',
  ordered_on DATE NULL,
  expected_on DATE NULL,
  received_on DATE NULL,
  created_by VARCHAR(120) NOT NULL,
  received_by VARCHAR(120) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY purchase_orders_status (status),
  KEY purchase_orders_supplier (supplier_id),
  CONSTRAINT purchase_orders_supplier_fk FOREIGN KEY (supplier_id) REFERENCES suppliers (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- A line points at a catalogue product, or is a free-text item that must be added to the catalogue before receiving.
CREATE TABLE purchase_order_lines (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  order_id VARCHAR(20) NOT NULL,
  line_no INT UNSIGNED NOT NULL,
  product_id VARCHAR(20) NULL,
  name VARCHAR(160) NOT NULL,
  quantity INT UNSIGNED NOT NULL,
  unit_cost DECIMAL(12,2) NOT NULL,
  KEY order_lines_order (order_id),
  CONSTRAINT order_lines_order_fk FOREIGN KEY (order_id) REFERENCES purchase_orders (id) ON DELETE CASCADE,
  CONSTRAINT order_lines_product_fk FOREIGN KEY (product_id) REFERENCES products (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Orders, total spent and the balance owed are kept up to date by the sales and money modules.
CREATE TABLE customers (
  id VARCHAR(20) NOT NULL PRIMARY KEY,
  name VARCHAR(160) NOT NULL,
  initials VARCHAR(4) NOT NULL,
  email VARCHAR(160) NOT NULL DEFAULT '',
  phone VARCHAR(40) NOT NULL DEFAULT '',
  type ENUM('Retail','Wholesale') NOT NULL DEFAULT 'Retail',
  credit_limit DECIMAL(12,2) NOT NULL DEFAULT 0,
  balance DECIMAL(12,2) NOT NULL DEFAULT 0,
  orders_count INT UNSIGNED NOT NULL DEFAULT 0,
  total_spent DECIMAL(12,2) NOT NULL DEFAULT 0,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY customers_name (name),
  KEY customers_type (type)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
