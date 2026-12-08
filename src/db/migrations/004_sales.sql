-- Sales from the counter: the sale, what was handed over, and how it was paid.
-- Stock, serial numbers and the customer's balance change in the same transaction as the sale.

CREATE TABLE sales (
  id VARCHAR(20) NOT NULL PRIMARY KEY,
  customer_id VARCHAR(20) NULL,
  customer_name VARCHAR(160) NOT NULL,
  channel ENUM('Retail','Wholesale') NOT NULL,
  status ENUM('Delivered','Processing','Returned') NOT NULL,
  payment ENUM('Paid','Credit') NOT NULL,
  charged DECIMAL(12,2) NOT NULL,
  final_amount DECIMAL(12,2) NULL,
  note VARCHAR(300) NOT NULL DEFAULT '',
  issued_by VARCHAR(120) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY sales_customer (customer_id),
  KEY sales_created (created_at),
  CONSTRAINT sales_customer_fk FOREIGN KEY (customer_id) REFERENCES customers (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- quantity is how many packs. units_each is how many loose units are in one pack.
-- price and list_price are for one pack. unit_cost is what one loose unit cost the shop.
CREATE TABLE sale_lines (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  sale_id VARCHAR(20) NOT NULL,
  line_no INT UNSIGNED NOT NULL,
  product_id VARCHAR(20) NOT NULL,
  name VARCHAR(200) NOT NULL,
  quantity INT UNSIGNED NOT NULL,
  units_each INT UNSIGNED NOT NULL,
  list_price DECIMAL(12,2) NOT NULL,
  price DECIMAL(12,2) NOT NULL,
  unit_cost DECIMAL(12,2) NOT NULL,
  free TINYINT(1) NOT NULL DEFAULT 0,
  UNIQUE KEY sale_lines_position (sale_id, line_no),
  CONSTRAINT sale_lines_sale_fk FOREIGN KEY (sale_id) REFERENCES sales (id),
  CONSTRAINT sale_lines_product_fk FOREIGN KEY (product_id) REFERENCES products (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE sale_payments (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  sale_id VARCHAR(20) NOT NULL,
  method ENUM('Cash','MoMo','Card','Credit') NOT NULL,
  amount DECIMAL(12,2) NOT NULL,
  KEY sale_payments_sale (sale_id),
  CONSTRAINT sale_payments_sale_fk FOREIGN KEY (sale_id) REFERENCES sales (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
