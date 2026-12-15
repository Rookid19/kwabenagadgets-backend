import { fileURLToPath } from "node:url";
import path from "node:path";
import { config } from "../config.js";
import { hashSecret } from "../lib/passwords.js";
import { raiseCounter } from "../lib/codes.js";
import { initialsOf } from "../modules/staff/service.js";
import { logAudit } from "../modules/audit/service.js";
import { addBatch, addSerials, moveStock } from "../modules/stock/service.js";
import { migrate } from "./migrate.js";
import {
  pool,
  query,
  queryOne,
  run,
  withTransaction,
  type Db,
} from "./pool.js";

/**
 * Demo data for development, ported from the admin app's mock seed so both start from the same shop.
 * The demo sign-ins are public knowledge. Never run this against a real shop's database.
 */

const staff = [
  {
    code: "STF-001",
    name: "Ama Serwaa",
    username: "ama",
    pin: "1001",
    password: "cidora-admin",
    role: "super_admin",
  },
  {
    code: "STF-002",
    name: "Kwabena Boateng",
    username: "kwabena",
    pin: "2002",
    password: "gadget-owner",
    role: "owner",
  },
  {
    code: "STF-003",
    name: "Akosua Mensah",
    username: "akosua",
    pin: "3003",
    password: "shop-manager",
    role: "manager",
  },
  {
    code: "STF-004",
    name: "Bernice Mensah",
    username: "bernice",
    pin: "4004",
    password: "sales-floor",
    role: "sales",
  },
  {
    code: "STF-005",
    name: "Abena Darko",
    username: "abena",
    pin: "5005",
    password: "payments-desk",
    role: "payments",
  },
  {
    code: "STF-006",
    name: "Yaw Mensah",
    username: "yaw",
    pin: "6006",
    password: "packing-bay",
    role: "packer",
  },
  {
    code: "STF-007",
    name: "Efua Sarpong",
    username: "efua",
    pin: "7007",
    password: "till-cashier",
    role: "cashier",
  },
  {
    code: "STF-008",
    name: "Kojo Ampofo",
    username: "kojo",
    pin: "8008",
    password: "stock-room",
    role: "stock_keeper",
  },
  {
    code: "STF-009",
    name: "Nana Yeboah",
    username: "nana",
    pin: "9009",
    password: "rider-route",
    role: "rider",
  },
  {
    code: "STF-010",
    name: "Esi Owusu",
    username: "esi",
    pin: "1010",
    password: "online-cashier",
    role: "online_cashier",
  },
  {
    code: "STF-012",
    name: "Afia Mensah",
    username: "afia",
    pin: "1111",
    password: "outside-route",
    role: "online_delivery",
  },
] as const;

const products = [
  {
    id: "PRD-001",
    name: "Lattafa Khamrah · 100ml",
    category: "Perfumes",
    price: 12500,
    cost: 10900,
    stock: 18,
    sold: 24,
    family: "Lattafa Khamrah",
    variant: "100ml",
    tracked: true,
  },
  {
    id: "PRD-002",
    name: "California Scents · Cherry",
    category: "Air fresheners",
    price: 2850,
    cost: 2100,
    stock: 32,
    sold: 42,
    family: null,
    variant: null,
    tracked: false,
  },
  {
    id: "PRD-003",
    name: "Ambi Pur Car · Gold Orchid",
    category: "Air fresheners",
    price: 4200,
    cost: 3250,
    stock: 5,
    sold: 18,
    family: "Ambi Pur Car",
    variant: "Gold Orchid",
    tracked: true,
  },
  {
    id: "PRD-004",
    name: "Bleu de Chanel · 100ml",
    category: "Perfumes",
    price: 1850,
    cost: 1280,
    stock: 8,
    sold: 31,
    family: null,
    variant: null,
    tracked: false,
  },
  {
    id: "PRD-005",
    name: "Lattafa Khamrah · 50ml",
    category: "Perfumes",
    price: 13800,
    cost: 12100,
    stock: 6,
    sold: 3,
    family: "Lattafa Khamrah",
    variant: "50ml",
    tracked: true,
  },
  {
    id: "PRD-006",
    name: "Ambi Pur Car · Aqua",
    category: "Air fresheners",
    price: 4200,
    cost: 3250,
    stock: 4,
    sold: 6,
    family: "Ambi Pur Car",
    variant: "Aqua",
    tracked: true,
  },
] as const;

const suppliers = [
  {
    id: "SUP-01",
    name: "Arabian Oud Ghana",
    contact: "Mr. Francis Tetteh",
    phone: "030 255 0114",
    supplies: "Perfumes",
    leadDays: 3,
    owed: 48500,
    lastOrder: "2026-11-30",
  },
  {
    id: "SUP-02",
    name: "FreshAir Wholesale",
    contact: "Linda Quaye",
    phone: "030 255 0172",
    supplies: "Air fresheners",
    leadDays: 4,
    owed: 0,
    lastOrder: "2026-11-24",
  },
  {
    id: "SUP-03",
    name: "Ambi Pur Distributors",
    contact: "Ebo Mensah",
    phone: "024 555 0121",
    supplies: "Air fresheners",
    leadDays: 5,
    owed: 12800,
    lastOrder: "2026-11-28",
  },
  {
    id: "SUP-04",
    name: "Maison Parfum Imports",
    contact: "Nadia Haddad",
    phone: "020 555 0156",
    supplies: "Perfumes",
    leadDays: 9,
    owed: 21600,
    lastOrder: "2026-11-19",
  },
  {
    id: "SUP-05",
    name: "Scent Pack Accra",
    contact: "Selorm Agbeko",
    phone: "055 555 0178",
    supplies: "Gift boxes and atomisers",
    leadDays: 1,
    owed: 0,
    lastOrder: "2026-12-01",
  },
] as const;

type SeedLine = {
  itemId: string | null;
  name: string;
  quantity: number;
  unitCost: number;
};
const purchaseOrders: {
  id: string;
  supplierId: string;
  status: "Draft" | "Ordered" | "In transit" | "Received";
  ordered: string | null;
  expected: string | null;
  lines: SeedLine[];
}[] = [
  {
    id: "PO-0085",
    supplierId: "SUP-02",
    status: "Received",
    ordered: "2026-11-24",
    expected: "2026-11-28",
    lines: [
      { itemId: null, name: "Cherry tin · bulk", quantity: 15, unitCost: 3600 },
    ],
  },
  {
    id: "PO-0086",
    supplierId: "SUP-03",
    status: "In transit",
    ordered: "2026-11-28",
    expected: "2026-12-03",
    lines: [
      {
        itemId: "PRD-003",
        name: "Ambi Pur Car · Gold Orchid",
        quantity: 20,
        unitCost: 3100,
      },
    ],
  },
  {
    id: "PO-0087",
    supplierId: "SUP-01",
    status: "In transit",
    ordered: "2026-11-30",
    expected: "2026-12-03",
    lines: [
      {
        itemId: "PRD-001",
        name: "Lattafa Khamrah · 100ml",
        quantity: 12,
        unitCost: 10500,
      },
    ],
  },
  {
    id: "PO-0088",
    supplierId: "SUP-04",
    status: "Ordered",
    ordered: "2026-12-01",
    expected: "2026-12-10",
    lines: [
      {
        itemId: "PRD-004",
        name: "Bleu de Chanel · 100ml",
        quantity: 36,
        unitCost: 1200,
      },
    ],
  },
  {
    id: "PO-0089",
    supplierId: "SUP-05",
    status: "Draft",
    ordered: null,
    expected: null,
    lines: [
      { itemId: null, name: "Spray nozzles", quantity: 20, unitCost: 180 },
      { itemId: null, name: "Refill bottles", quantity: 15, unitCost: 100 },
      { itemId: null, name: "Wicks", quantity: 10, unitCost: 30 },
    ],
  },
];

const customers = [
  {
    name: "Ama Mensah",
    email: "ama.mensah@gmail.com",
    type: "Retail",
    orders: 12,
    spent: 28450,
    balance: 0,
    limit: 0,
  },
  {
    name: "Kofi Asante",
    email: "kofi.asante@gmail.com",
    type: "Retail",
    orders: 8,
    spent: 16200,
    balance: 0,
    limit: 0,
  },
  {
    name: "Abena Owusu",
    email: "abena.owusu@gmail.com",
    type: "Retail",
    orders: 5,
    spent: 9450,
    balance: 1850,
    limit: 0,
  },
  {
    name: "Daniel Osei",
    email: "daniel.osei@gmail.com",
    type: "Retail",
    orders: 17,
    spent: 42700,
    balance: 0,
    limit: 0,
  },
  {
    name: "Nana Perfumes",
    email: "orders@nanaperfumes.com",
    type: "Wholesale",
    orders: 34,
    spent: 186400,
    balance: 5200,
    limit: 20000,
  },
  {
    name: "Accra Scents Ltd",
    email: "orders@accrascents.com",
    type: "Wholesale",
    orders: 6,
    spent: 42000,
    balance: 0,
    limit: 8000,
  },
  {
    name: "Keta Scents",
    email: "hello@ketascents.com",
    type: "Wholesale",
    orders: 4,
    spent: 18600,
    balance: 1400,
    limit: 3000,
  },
] as const;

/** Clears every table except the migration record. The audit triggers do not fire on TRUNCATE. */
export async function clearAll(db: Db) {
  await run(db, "SET FOREIGN_KEY_CHECKS = 0");
  const tables = await query<{ name: string }>(
    db,
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name <> 'schema_migrations'",
  );
  for (const table of tables) await run(db, `TRUNCATE TABLE \`${table.name}\``);
  await run(db, "SET FOREIGN_KEY_CHECKS = 1");
}

export async function seedDemo() {
  const hashes = new Map<string, string>();
  for (const member of staff) {
    hashes.set(`${member.username}:pin`, await hashSecret(member.pin));
    hashes.set(
      `${member.username}:password`,
      await hashSecret(member.password),
    );
  }
  const system = { id: null, name: "System" };

  await withTransaction(async (conn) => {
    for (const member of staff)
      await run(
        conn,
        "INSERT INTO staff (code, name, initials, username, role, pin_hash, password_hash) VALUES (?, ?, ?, ?, ?, ?, ?)",
        [
          member.code,
          member.name,
          initialsOf(member.name),
          member.username,
          member.role,
          hashes.get(`${member.username}:pin`),
          hashes.get(`${member.username}:password`),
        ],
      );
    await raiseCounter(conn, "STF-", staff.length);

    for (const [name, value] of Object.entries({
      "shop.name": "KwabenaGadgets",
      "shop.phone": "024 555 0100",
      "shop.address": "Oxford Street, Osu, Accra",
      "shop.footer": "Thank you for shopping with us!",
    }))
      await run(conn, "INSERT INTO settings (name, value) VALUES (?, ?)", [
        name,
        value,
      ]);

    for (const p of products)
      await run(
        conn,
        "INSERT INTO products (id, name, category, price, cost, sold, family, variant, serial_tracked) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
          p.id,
          p.name,
          p.category,
          p.price,
          p.cost,
          p.sold,
          p.family,
          p.variant,
          p.tracked ? 1 : 0,
        ],
      );
    await raiseCounter(conn, "PRD-", products.length);

    let seq = 0;
    for (const p of products) {
      const batchId = await addBatch(conn, {
        productId: p.id,
        productName: p.name,
        source: "Opening balance",
        receivedOn: "2026-11-01",
        quantity: p.stock,
        unitCost: p.cost,
      });
      const serials = p.tracked
        ? Array.from({ length: p.stock }, () => {
            seq += 1;
            return `BT-${4_400_000 + seq}`;
          })
        : [];
      await addSerials(conn, p.id, batchId, serials);
      await moveStock(conn, p.id, p.stock, {
        kind: "Opening balance",
        reference: "Opening balance",
        by: "System",
      });
    }

    for (const s of suppliers)
      await run(
        conn,
        "INSERT INTO suppliers (id, name, contact, phone, supplies, lead_days, owed, last_order) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [
          s.id,
          s.name,
          s.contact,
          s.phone,
          s.supplies,
          s.leadDays,
          s.owed,
          s.lastOrder,
        ],
      );
    await raiseCounter(conn, "SUP-", suppliers.length);

    for (const o of purchaseOrders) {
      await run(
        conn,
        "INSERT INTO purchase_orders (id, supplier_id, status, ordered_on, expected_on, received_on, created_by, received_by) VALUES (?, ?, ?, ?, ?, ?, 'System', ?)",
        [
          o.id,
          o.supplierId,
          o.status,
          o.ordered,
          o.expected,
          o.status === "Received" ? o.expected : null,
          o.status === "Received" ? "System" : null,
        ],
      );
      let lineNo = 1;
      for (const line of o.lines)
        await run(
          conn,
          "INSERT INTO purchase_order_lines (order_id, line_no, product_id, name, quantity, unit_cost) VALUES (?, ?, ?, ?, ?, ?)",
          [
            o.id,
            lineNo++,
            line.itemId,
            line.name,
            line.quantity,
            line.unitCost,
          ],
        );
    }
    await raiseCounter(conn, "PO-", 89);

    let n = 0;
    for (const c of customers) {
      n += 1;
      await run(
        conn,
        "INSERT INTO customers (id, name, initials, email, type, credit_limit, balance, orders_count, total_spent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [
          `CUS-${String(n).padStart(4, "0")}`,
          c.name,
          initialsOf(c.name),
          c.email,
          c.type,
          c.limit,
          c.balance,
          c.orders,
          c.spent,
        ],
      );
    }
    await raiseCounter(conn, "CUS-", customers.length);
    await raiseCounter(conn, "CD-", 2048);

    await logAudit(conn, system, {
      area: "Settings",
      action: "Demo data loaded",
      detail: "Staff, products, suppliers, purchase orders and customers",
    });
  });
}

async function main() {
  if (config.isProduction)
    throw new Error("Refusing to load demo data in production.");
  await migrate();
  const existing = await queryOne<{ n: number }>(
    pool,
    "SELECT COUNT(*) AS n FROM staff",
  );
  const reset = process.argv.includes("--reset");
  if (Number(existing?.n ?? 0) > 0 && !reset) {
    console.log(
      "The database already has data. Run `npm run seed -- --reset` to wipe it and load the demo data again.",
    );
    return;
  }
  if (reset) await clearAll(pool);
  await seedDemo();
  console.log(
    `Demo data loaded into ${config.mysql.database}. Sign in as ama / PIN 1001, or kwabena / PIN 2002.`,
  );
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  main()
    .then(() => pool.end())
    .catch(async (error) => {
      console.error(error);
      await pool.end();
      process.exit(1);
    });
}
