/**
 * One-shot: add perfume SKUs from proforma 0912-2014.
 * Cost + wholesale set; retail left null; stock 0.
 * Run on the API host: npx tsx scripts/seed-perfumes.ts
 */
import { pool, queryOne, run, withTransaction } from "../src/db/pool.js";
import { nextCode } from "../src/lib/codes.js";

const category = "Perfumes";

/** name, cost, wholesale */
const items: Array<[string, number, number]> = [
  ["Shamokhi 100ml", 140, 150],
  ["Extremely Unique 100ml", 100, 105],
  ["Bad Lad Le Homme 100ml", 100, 105],
  ["Oud Noir 100ml", 145, 155],
  ["Cocktail Intense 100ml", 100, 105],
  ["Intense Man 100ml", 100, 105],
  ["Catch De Noire Homme 100ml", 100, 105],
  ["Explore The One 100ml", 100, 105],
  ["Intense Noir 100ml", 125, 135],
  ["Khamrah 100ml", 280, 290],
  ["Now Woman 100ml", 150, 160],
  ["Barakat Rouge White 540 100ml", 100, 105],
  ["Barakat Rouge Red Extrait 540 100ml", 100, 105],
  ["Black Leather 100ml", 100, 105],
  ["Berries Weekend Pink with Deo 100ml", 100, 105],
  ["Ophylia with Deo 80ml", 100, 105],
  ["Brown Orchid Oud with Deo 100ml", 100, 105],
  ["Aventos Blue for Him with Deo 100ml", 100, 105],
  ["Suave with Deo 100ml", 100, 105],
  ["Jewel Allure 100ml", 130, 140],
  ["Asad Elixir 100ml", 200, 210],
  ["Intensio Allure 100ml", 135, 145],
  ["Zara Man 100ml", 100, 105],
  ["Club De Nuit Intense (M) 105ml", 380, 400],
  ["Club De Nuit Oud 105ml", 700, 750],
  ["Club De Nuit Intense Man Limited Edition 105ml", 800, 850],
  ["Oud De Arabia Brown 100ml", 100, 105],
  ["After 12 100ml", 100, 105],
  ["After 12 Intense 100ml", 100, 105],
  ["After 12 Date & Night 100ml", 100, 105],
  ["Mousuf Brown 100ml", 110, 115],
  ["Mousuf Wardi 100ml", 110, 115],
  ["Mousuf Ramadi 100ml", 110, 115],
  ["Mousuf Azure 100ml", 110, 115],
  ["Mousuf Daisy 100ml", 110, 115],
  ["Hayaati Black 100ml", 105, 110],
  ["Hayaati Belle 100ml", 105, 110],
  ["Hayaati Rose 100ml", 105, 110],
  ["Hayaati Beau 100ml", 105, 110],
  ["Montera Rouge Tobacco 100ml", 100, 105],
  ["Exchange Unlimited Blanc Edition 100ml", 100, 105],
  ["Queen of Red 100ml", 100, 105],
  ["Elysia Marshmallow 100ml", 110, 110],
  ["Elysia Vanilla Sugar 100ml", 110, 115],
  ["Elysia Lychee Fizz 100ml", 110, 115],
  ["Badee Al Oud For Glory - Black 100ml", 220, 230],
  ["Badee Al Oud Honor & Glory 100ml", 220, 230],
  ["Suits 100ml", 100, 105],
  ["Cheek for Men 100ml", 100, 105],
  ["Invicto Victorious Elixir 100ml", 100, 105],
  ["Invicto Intense 100ml", 100, 105],
  ["Invicto Legend 100ml", 100, 105],
  ["Suave Intense 100ml", 100, 105],
  ["Allure Couture 100ml", 160, 170],
  ["Odyssey Mandarin Sky Limited Edition 100ml", 230, 240],
  ["Odyssey French Kiss 100ml", 230, 240],
  ["Dolores Pour Femme 100ml", 100, 105],
  ["Smart - Fire Jessie Twin 30ml", 28, 33],
  ["Smart - Ice Jessie Twin 30ml", 28, 33],
  ["Smart - Black Jessie Twin 30ml", 28, 33],
  ["Smart - Malibu Jessie Twin 30ml", 28, 33],
  ["Smart - Tropical Jessie Twin 30ml", 28, 33],
  ["Smart - Cobra Jessie Twin 30ml", 28, 33],
  ["Smart - Elixir Jessie Twin 30ml", 28, 33],
  ["Smart - No.09 Elixir Jessie Twin 30ml", 28, 33],
  ["Smart - No.09 Black Jessie Twin 30ml", 28, 33],
  ["Smart - Volcano Fire 30ml", 28, 33],
  ["Smart - Volcano Pink 30ml", 28, 33],
  ["Smart - Volcano Noir 30ml", 28, 33],
  ["Smart - LQ Brown 30ml", 28, 33],
  ["Smart - Brown Edition 25ml", 24, 30],
  ["Smart - Black Edition Jessie Twin 25ml", 24, 30],
  ["Smart - Pink Edition Jessie Twin 25ml", 24, 30],
  ["Smart - Yaran Candy 25ml", 24, 30],
  ["Smart - Angle of Gold Jessie Twin 30ml", 28, 33],
  ["Berries Weekend Pink 50ml", 22, 30],
  ["Aventos Blue for Him 50ml", 22, 30],
  ["Extremely Unique 50ml", 22, 30],
  ["Dolores Deo 200ml", 20, 25],
  ["Deo Mousuf Wardi Ard 200ml", 20, 25],
  ["Deo Mousuf Ramadi 200ml", 20, 25],
  ["Pegasus Deo 200ml", 20, 25],
  ["Midnight Oud 100ml", 100, 105],
];

async function main() {
  await withTransaction(async (conn) => {
    const inserted: string[] = [];
    const skipped: string[] = [];
    for (const [name, cost, wholesale] of items) {
      const existing = await queryOne<{ id: string }>(
        conn,
        "SELECT id FROM products WHERE LOWER(name) = LOWER(?) LIMIT 1",
        [name],
      );
      if (existing) {
        skipped.push(`${existing.id}  ${name}`);
        continue;
      }
      const id = await nextCode(conn, "PRD-", 3);
      await run(
        conn,
        `INSERT INTO products (id, name, category, price, wholesale_price, cost, stock, sold, family, variant, serial_tracked, active)
         VALUES (?, ?, ?, NULL, ?, ?, 0, 0, NULL, NULL, 0, 1)`,
        [id, name, category, wholesale, cost],
      );
      inserted.push(`${id}  ${name}  cost=${cost}  wholesale=${wholesale}`);
    }
    console.log(`Inserted ${inserted.length} perfumes:`);
    for (const line of inserted) console.log(`  ${line}`);
    if (skipped.length) {
      console.log(`Skipped ${skipped.length} already present:`);
      for (const line of skipped) console.log(`  ${line}`);
    }
  });
  await pool.end();
}

main().catch(async (error) => {
  console.error(error);
  await pool.end();
  process.exit(1);
});
