-- A packed Within Accra order is open to every rider. The first rider to take it has it.
ALTER TABLE sales
  ADD COLUMN rider VARCHAR(80) NULL AFTER cash_on_delivery,
  ADD COLUMN rider_claimed_at TIMESTAMP NULL AFTER rider;
