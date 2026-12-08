# Cidora API

Backend for Kwabena Gadget. The admin screens stay in `kwabenagadgets-admin`. This folder is the Node, Express, and MySQL API only.

## Run it

Works with XAMPP's MySQL (MariaDB). Start MySQL from the XAMPP manager first, then create the databases and a limited user once:

```sh
/Applications/XAMPP/xamppfiles/bin/mysql -u root
```

```sql
CREATE DATABASE cidora CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE DATABASE cidora_test CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE USER 'cidora'@'localhost' IDENTIFIED BY 'choose-a-password';
CREATE USER 'cidora'@'127.0.0.1' IDENTIFIED BY 'choose-a-password';
GRANT ALL ON cidora.* TO 'cidora'@'localhost', 'cidora'@'127.0.0.1';
GRANT ALL ON cidora_test.* TO 'cidora'@'localhost', 'cidora'@'127.0.0.1';
```

```sh
cp .env.example .env        # put the password in MYSQL_PASSWORD
npm install
npm run migrate             # creates the tables
npm run seed                # dev only: demo staff, products, suppliers, customers
npm run dev                 # http://localhost:4000
npm test                    # runs against cidora_test, never cidora
```

Demo sign-ins after `npm run seed` (same people as the admin app's demo): `ama` PIN 1001 (super admin), `kwabena` 2002 (owner), `akosua` 3003 (manager), `kweku` 4004 (sales), `abena` 5005 (payments), `yaw` 6006 (packer), `efua` 7007 (cashier), `kojo` 8008 (stock keeper), `nana` 9009 (rider). These are public knowledge. The seed refuses to run when `NODE_ENV=production`.

`npm run seed -- --reset` wipes the database and loads the demo data again.

## How it works

- **Sign-in.** `POST /auth/login` with a username and either a 4-digit PIN or a password. It returns a random bearer token. Send it as `Authorization: Bearer <token>`. Only a SHA-256 hash of the token is stored, sessions last 12 hours, and logging out, a password change, a role change, or turning the account off ends them. PINs and passwords are hashed with scrypt.
- **Lockout.** Five wrong attempts lock the account for 15 minutes and write an audit line. Wrong username and wrong secret give the same answer.
- **Roles.** Enforced here, not just in the screens. `src/access.ts` mirrors the admin's `mock-access.ts`. If they disagree, the API wins.
- **Audit log.** Written in the same transaction as the change it records. MySQL triggers refuse any update or delete on `audit_log`.
- **Stock.** Every change goes through `moveStock`, which locks the product row, refuses to go below zero, moves serial numbers for tracked products, and writes the movement. Two people can never sell the same last unit.
- **Money** is `DECIMAL(12,2)` in the database and rounded to pesewas in code.
- **Errors** are `{ "ok": false, "message": "..." }` with a suitable status. Lists return `{ total, items }` and take `limit` and `offset`.

## Endpoints

Everything except `/health`, `/shop` and `/auth/login` needs a token.

| Area | Endpoints |
| --- | --- |
| Health | `GET /health`, `GET /health/db` |
| Shop | `GET /shop` (public), `PUT /settings/shop` (owner) |
| Alerts | `GET /settings/alerts`, `PUT /settings/alerts` (owner) |
| Sign-in | `POST /auth/login`, `POST /auth/logout`, `GET /auth/me`, `POST /auth/password`, `PUT /auth/pin` |
| Staff | `GET /staff` (manager+), `POST /staff`, `PATCH /staff/:id`, `POST /staff/:id/password`, `POST /staff/:id/pin` (owner) |
| Audit | `GET /audit?area=&level=&q=&from=&to=` (manager+) |
| Products | `GET /products?q=&category=&low=true`, `GET /products/categories`, `GET /products/:id`, `POST /products`, `PATCH /products/:id` |
| Stock | `GET /stock/movements`, `POST /stock/adjustments`, `GET /stock/batches`, `GET /stock/serials` |
| Suppliers | `GET/POST /suppliers`, `GET/PATCH /suppliers/:id` |
| Purchase orders | `GET/POST /purchase-orders`, `GET /purchase-orders/:id`, `POST /purchase-orders/:id/place`, `/in-transit`, `/receive` |
| Customers | `GET/POST /customers`, `GET/PATCH /customers/:id`, `PUT /customers/:id/credit-limit` |

## Not built yet

Sales and invoices, remote orders and payments, money (accounts, ledger, transfers, tills, day close), packing and deliveries, reports, and warranty. Customers' orders, spent and balance are stored columns that those modules will keep up to date. The admin app still runs on its own mock data until it is switched over module by module.

## Known limits

- A 4-digit PIN can be guessed offline if someone steals a copy of the database. The lockout protects the live API only. Prefer passwords for the owner and super admin.
- `owed` on a supplier is entered by hand. Receiving stock does not change it yet, because supplier payments are part of the money module.
- Receiving does not update a product's `cost`. Batches keep the real unit cost, and costing from batches is a later decision.
- XAMPP ships MariaDB 10.4. The SQL is kept portable, but test against real MySQL before going live.
