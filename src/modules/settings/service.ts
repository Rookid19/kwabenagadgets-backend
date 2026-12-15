import { z } from "zod";
import { pool, query, run, withTransaction, type Db } from "../../db/pool.js";
import { optionalText, text } from "../../lib/validate.js";
import { logAudit, type Actor } from "../audit/service.js";

/** Same defaults as the admin app, so an empty database still shows the shop name. */
export const defaultShop = {
  name: "KwabenaGadgets",
  phone: "",
  address: "Kasoa",
  footer: "Thank you for shopping with us!",
};

export const defaultAlerts = { lowStock: true, bigDiscount: true, tillDiff: true };

export const shopInput = z.object({
  name: text("The business name", 120),
  phone: text("The shop phone number", 40),
  address: text("The shop address", 200),
  footer: optionalText(200).default(""),
});

export const alertsInput = z.object({
  lowStock: z.boolean(),
  bigDiscount: z.boolean(),
  tillDiff: z.boolean(),
});

export type Shop = typeof defaultShop;
export type Alerts = typeof defaultAlerts;

async function read(db: Db, prefix: string) {
  const rows = await query<{ name: string; value: string }>(
    db,
    "SELECT name, value FROM settings WHERE name LIKE ?",
    [`${prefix}.%`],
  );
  return Object.fromEntries(rows.map((row) => [row.name.slice(prefix.length + 1), row.value]));
}

async function write(db: Db, prefix: string, values: Record<string, string>) {
  for (const [key, value] of Object.entries(values)) {
    await run(
      db,
      "INSERT INTO settings (name, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)",
      [`${prefix}.${key}`, value],
    );
  }
}

export async function getShop(db: Db = pool): Promise<Shop> {
  const saved = await read(db, "shop");
  return {
    name: saved.name ?? defaultShop.name,
    phone: saved.phone ?? defaultShop.phone,
    address: saved.address ?? defaultShop.address,
    footer: saved.footer ?? defaultShop.footer,
  };
}

export async function saveShop(actor: Actor, shop: z.output<typeof shopInput>) {
  await withTransaction(async (conn) => {
    await write(conn, "shop", shop);
    await logAudit(conn, actor, {
      area: "Settings",
      action: "Shop profile updated",
      detail: `${shop.name} · ${shop.phone}`,
    });
  });
  return getShop();
}

export async function getAlerts(db: Db = pool): Promise<Alerts> {
  const saved = await read(db, "alerts");
  const flag = (key: keyof Alerts) => (saved[key] === undefined ? defaultAlerts[key] : saved[key] === "1");
  return { lowStock: flag("lowStock"), bigDiscount: flag("bigDiscount"), tillDiff: flag("tillDiff") };
}

export async function saveAlerts(actor: Actor, alerts: Alerts) {
  const before = await getAlerts();
  await withTransaction(async (conn) => {
    await write(conn, "alerts", {
      lowStock: alerts.lowStock ? "1" : "0",
      bigDiscount: alerts.bigDiscount ? "1" : "0",
      tillDiff: alerts.tillDiff ? "1" : "0",
    });
    const changed = (Object.keys(alerts) as (keyof Alerts)[])
      .filter((key) => alerts[key] !== before[key])
      .map((key) => `${key} ${alerts[key] ? "on" : "off"}`);
    if (changed.length)
      await logAudit(conn, actor, {
        area: "Settings",
        action: "Alert settings changed",
        detail: changed.join(", "),
        level: "Sensitive",
      });
  });
  return getAlerts();
}
