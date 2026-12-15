-- Scents catalogue and which products may use each scent.
-- On a sale line, the mix (e.g. 4 Cherry + 8 Vanilla for a 12-pack) is stored separately.

CREATE TABLE scents (
  id VARCHAR(20) NOT NULL PRIMARY KEY,
  name VARCHAR(120) NOT NULL,
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY scents_name (name)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE product_scents (
  product_id VARCHAR(20) NOT NULL,
  scent_id VARCHAR(20) NOT NULL,
  PRIMARY KEY (product_id, scent_id),
  KEY product_scents_scent (scent_id),
  CONSTRAINT product_scents_product_fk FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE,
  CONSTRAINT product_scents_scent_fk FOREIGN KEY (scent_id) REFERENCES scents (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE sale_line_scents (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  sale_line_id INT UNSIGNED NOT NULL,
  scent_id VARCHAR(20) NULL,
  scent_name VARCHAR(120) NOT NULL,
  quantity INT UNSIGNED NOT NULL,
  KEY sale_line_scents_line (sale_line_id),
  CONSTRAINT sale_line_scents_line_fk FOREIGN KEY (sale_line_id) REFERENCES sale_lines (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
