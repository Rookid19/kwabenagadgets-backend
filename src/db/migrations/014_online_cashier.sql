-- Two cashiers: the POS cashier (counter sales) and the online cashier (confirms WhatsApp/website MoMo).
ALTER TABLE staff
  MODIFY COLUMN role ENUM('super_admin','owner','manager','sales','payments','packer','cashier','online_cashier','stock_keeper','rider') NOT NULL;
