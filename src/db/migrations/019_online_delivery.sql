-- Outside Accra delivery desk: staff who only see those WhatsApp orders.
ALTER TABLE staff
  MODIFY COLUMN role ENUM(
    'super_admin',
    'owner',
    'manager',
    'sales',
    'payments',
    'packer',
    'cashier',
    'online_cashier',
    'stock_keeper',
    'rider',
    'online_delivery'
  ) NOT NULL;
