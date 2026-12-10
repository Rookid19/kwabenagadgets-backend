-- The MoMo screenshot itself, so the online cashier checks the picture, not just a file name.
ALTER TABLE sale_payment_proofs
  ADD COLUMN image MEDIUMBLOB NULL AFTER note,
  ADD COLUMN image_type VARCHAR(40) NULL AFTER image;
