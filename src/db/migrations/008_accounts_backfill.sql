-- Brings the wallets up to date with what was recorded before 007 existed.
-- Refunds of returned sales are written as negative movements, the same as new returns.
-- Refunds carry the cashier who issued the sale, since the return did not record who made it.

INSERT INTO account_movements (account, amount, kind, reference, note, by_name, occurred_at)
SELECT 'bank', d.amount, 'Banked', d.id, CONCAT('From ', d.till_id), d.by_name, d.made_at
  FROM bank_deposits d;

INSERT INTO account_movements (account, amount, kind, reference, note, by_name, occurred_at)
SELECT CASE p.method WHEN 'MoMo' THEN 'momo' ELSE 'card' END, p.amount, 'Sale', s.id, '', s.issued_by, s.created_at
  FROM sale_payments p
  JOIN sales s ON s.id = p.sale_id
 WHERE p.method IN ('MoMo', 'Card');

INSERT INTO account_movements (account, amount, kind, reference, note, by_name, occurred_at)
SELECT CASE p.method WHEN 'MoMo' THEN 'momo' ELSE 'card' END, -p.amount, 'Refund', s.id, '', s.issued_by, s.created_at
  FROM sale_payments p
  JOIN sales s ON s.id = p.sale_id
 WHERE p.method IN ('MoMo', 'Card')
   AND s.status = 'Returned';
