-- Products are added without selling prices. Cost, retail and wholesale are set later under Pricing.
-- Combos package products and have their own selling price. Combo stock comes from the products inside.

ALTER TABLE products
  MODIFY price DECIMAL(12,2) NULL,
  MODIFY cost DECIMAL(12,2) NULL,
  ADD COLUMN wholesale_price DECIMAL(12,2) NULL AFTER price;

CREATE TABLE combos (
  id VARCHAR(20) NOT NULL PRIMARY KEY,
  name VARCHAR(160) NOT NULL,
  price DECIMAL(12,2) NOT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE combo_lines (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  combo_id VARCHAR(20) NOT NULL,
  product_id VARCHAR(20) NOT NULL,
  quantity INT UNSIGNED NOT NULL,
  UNIQUE KEY combo_lines_unique (combo_id, product_id),
  CONSTRAINT combo_lines_combo_fk FOREIGN KEY (combo_id) REFERENCES combos (id) ON DELETE CASCADE,
  CONSTRAINT combo_lines_product_fk FOREIGN KEY (product_id) REFERENCES products (id),
  CONSTRAINT combo_lines_qty_positive CHECK (quantity > 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- A sale line is either a single product or a whole combo.
ALTER TABLE sale_lines
  MODIFY product_id VARCHAR(20) NULL,
  ADD COLUMN combo_id VARCHAR(20) NULL AFTER product_id,
  ADD CONSTRAINT sale_lines_combo_fk FOREIGN KEY (combo_id) REFERENCES combos (id);
