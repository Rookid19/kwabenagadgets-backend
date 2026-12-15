/**
 * Roles and what each can open. This mirrors the admin app's `mock-access.ts`.
 * The admin uses it to shape the screens. The API uses it to refuse the request.
 * If the two ever disagree, the API wins.
 */

export const roles = [
  "super_admin",
  "owner",
  "manager",
  "sales",
  "payments",
  "packer",
  "cashier",
  "online_cashier",
  "stock_keeper",
  "rider",
  "online_delivery",
] as const;

export type Role = (typeof roles)[number];

export const roleLabels: Record<Role, string> = {
  super_admin: "Super admin",
  owner: "Owner",
  manager: "Manager",
  sales: "Sales",
  payments: "Payments",
  packer: "Packer",
  cashier: "POS cashier",
  online_cashier: "Online cashier",
  stock_keeper: "Stock keeper",
  rider: "Rider",
  online_delivery: "Online delivery",
};

/** Every screen in the admin sidebar, by slug. */
export const modules = [
  "home",
  "dashboard",
  "retail-sales",
  "wholesale-sales",
  "orders",
  "online-payments",
  "phone-orders",
  "packing",
  "deliveries",
  "customers",
  "transactions",
  "promotions",
  "products",
  "scents",
  "pricing",
  "combos",
  "stock",
  "suppliers",
  "warranty",
  "accounts",
  "cash-reconciliation",
  "expenses",
  "daily-activity",
  "profit-loss",
  "discounts",
  "analytics",
  "staff",
  "audit-log",
  "settings",
] as const;

export type ModuleSlug = (typeof modules)[number];

export const accessByRole: Record<Role, readonly ModuleSlug[]> = {
  super_admin: modules,
  owner: modules,
  manager: modules.filter((slug) => slug !== "settings"),
  sales: [
    "home",
    "dashboard",
    "retail-sales",
    "wholesale-sales",
    "orders",
    "phone-orders",
    "customers",
    "transactions",
    "products",
    "scents",
    "promotions",
    "warranty",
  ],
  payments: [
    "home",
    "dashboard",
    "orders",
    "online-payments",
    "phone-orders",
    "customers",
    "transactions",
    "accounts",
    "cash-reconciliation",
    "expenses",
  ],
  packer: ["home", "packing", "orders"],
  // POS cashier: sells and takes the money at the counter. Online payments are not theirs.
  cashier: [
    "home",
    "dashboard",
    "retail-sales",
    "customers",
    "transactions",
    "products",
    "scents",
    "cash-reconciliation",
  ],
  // Online cashier: only checks and confirms WhatsApp/website MoMo payments.
  online_cashier: ["home", "online-payments", "orders"],
  stock_keeper: [
    "home",
    "dashboard",
    "products",
    "scents",
    "stock",
    "suppliers",
    "warranty",
  ],
  rider: ["home", "orders", "deliveries"],
  // Outside Accra desk: sees those WhatsApp orders only.
  online_delivery: ["home", "orders"],
};

export const canAccess = (role: Role, slug: ModuleSlug) =>
  accessByRole[role].includes(slug);

export const isRole = (value: string): value is Role =>
  (roles as readonly string[]).includes(value);

/* ---------- What a role may change, beyond what it may open ---------- */

const among =
  (...allowed: Role[]) =>
  (role: Role) =>
    allowed.includes(role);

/** Adjust stock, receive purchases, and manage suppliers and products. Same list as the admin. */
export const canManageStock = among(
  "super_admin",
  "owner",
  "manager",
  "stock_keeper",
);
/** Change what a product costs or sells for. */
export const canSetPrices = among("super_admin", "owner", "manager");
/** Raise a wholesale customer's credit limit. */
export const canApproveCredit = among("super_admin", "owner", "manager");
/** Shop profile, alert settings. Managers are kept out of Settings. */
export const canManageSettings = among("super_admin", "owner");
/** Create staff, change roles, reset passwords. */
export const canManageStaff = among("super_admin", "owner");
/** Look at the staff list. */
export const canSeeStaff = among("super_admin", "owner", "manager");
/** Add and edit customers. */
export const canManageCustomers = among(
  "super_admin",
  "owner",
  "manager",
  "sales",
  "cashier",
);
/** Read the audit log and daily activity. */
export const canSeeAudit = among("super_admin", "owner", "manager");
/** Count the till, open a new shift, and pay money out of the drawer. Same list as the admin. */
export const canCountTill = among(
  "super_admin",
  "owner",
  "manager",
  "payments",
  "cashier",
);
/** Approve pay-outs and transfers above the limit. */
export const canApproveSpend = among("super_admin", "owner", "manager");
/** Move money between MoMo, bank and card, and record pay-outs. */
export const canSpend = among("super_admin", "owner", "manager", "payments");
/** Confirm a MoMo screenshot on a WhatsApp invoice and mark the order paid. */
export const canConfirmMomoPayment = among(
  "super_admin",
  "owner",
  "manager",
  "payments",
  "online_cashier",
);
