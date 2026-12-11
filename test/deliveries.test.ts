import { beforeEach, describe, expect, it } from "vitest";
import { api, makeProduct, openTillRow, resetDb, signedIn } from "./helpers.js";

beforeEach(async () => {
  await resetDb();
  await openTillRow();
  await makeProduct({ id: "PRD-001", name: "Lattafa Khamrah", price: 100, cost: 60, stock: 20 });
});

type Who = Awaited<ReturnType<typeof signedIn>>;

/** A phone invoice that is sent to the cashier, approved, and ticked packed. */
async function packedOrder(location: string, cashOnDelivery = true) {
  const sales = await signedIn("sales");
  const created = await api()
    .post("/sales/invoices")
    .set("Authorization", sales.bearer)
    .send({
      phone: "0245550141",
      lines: [{ productId: "PRD-001", quantity: 2, price: 100, free: false }],
      deliveryFee: 0,
      location,
      cashOnDelivery,
    });
  expect(created.status).toBe(201);
  const id = created.body.id as string;
  const cashier = await signedIn("online_cashier");
  await api().post(`/sales/${id}/approve-cod`).set("Authorization", cashier.bearer).expect(200);
  const packer = await signedIn("packer", { name: "Yaw Pack" });
  await api().post(`/sales/${id}/pack/start`).set("Authorization", packer.bearer).send({}).expect(200);
  await api()
    .post(`/sales/${id}/pack/complete`)
    .set("Authorization", packer.bearer)
    .send({ bags: 1, scanned: { "PRD-001": 2 }, missing: {} })
    .expect(200);
  return { id, packer };
}

const claim = (id: string, who: Who) =>
  api().post(`/deliveries/${id}/claim`).set("Authorization", who.bearer);

describe("riders take packed Within Accra orders", () => {
  it("lists a packed Within Accra order for every rider, with the items to carry", async () => {
    const { id } = await packedOrder("Within Accra · Madina");
    const rider = await signedIn("rider", { name: "Nana Rider" });
    const list = await api().get("/deliveries").set("Authorization", rider.bearer);
    expect(list.status).toBe(200);
    expect(list.body.items).toHaveLength(1);
    expect(list.body.items[0]).toMatchObject({
      id,
      status: "Packed",
      location: "Within Accra · Madina",
      cashOnDelivery: true,
      payment: "Pending",
      amount: 200,
      rider: null,
      packedBy: "Yaw Pack",
      checked: false,
      items: [{ name: "Lattafa Khamrah", quantity: 2 }],
    });
  });

  it("keeps Outside Accra and unpacked orders off the list", async () => {
    await packedOrder("Outside Accra · Kumasi", false).catch(() => undefined);
    const sales = await signedIn("sales");
    await api()
      .post("/sales/invoices")
      .set("Authorization", sales.bearer)
      .send({
        phone: "0245550142",
        lines: [{ productId: "PRD-001", quantity: 1, price: 100, free: false }],
        deliveryFee: 0,
        location: "Within Accra · Osu",
        cashOnDelivery: true,
      });
    const rider = await signedIn("rider");
    const list = await api().get("/deliveries").set("Authorization", rider.bearer);
    expect(list.body.items).toEqual([]);
  });

  it("gives the order to the first rider and tells the second it is taken", async () => {
    const { id } = await packedOrder("Within Accra · Madina");
    const first = await signedIn("rider", { name: "Nana Rider" });
    const second = await signedIn("rider", { name: "Kojo Rider" });
    const taken = await claim(id, first);
    expect(taken.status).toBe(200);
    expect(taken.body).toMatchObject({ id, rider: "Nana Rider" });
    expect(await claim(id, first).then((res) => res.status)).toBe(200);
    const late = await claim(id, second);
    expect(late.status).toBe(409);
    expect(late.body.error ?? late.body.message).toMatch(/Nana Rider/);
    const list = await api().get("/deliveries").set("Authorization", second.bearer);
    expect(list.body.items[0].rider).toBe("Nana Rider");
  });

  it("only lets a rider take an order, and only a packed Within Accra one", async () => {
    const { id } = await packedOrder("Within Accra · Madina");
    const sales = await signedIn("sales");
    const manager = await signedIn("manager");
    expect((await claim(id, sales)).status).toBe(403);
    expect((await claim(id, manager)).status).toBe(403);
    const rider = await signedIn("rider");
    expect((await claim("CD-9999", rider)).status).toBe(404);

    const raised = await api()
      .post("/sales/invoices")
      .set("Authorization", sales.bearer)
      .send({
        phone: "0245550143",
        lines: [{ productId: "PRD-001", quantity: 1, price: 100, free: false }],
        deliveryFee: 0,
        location: "Within Accra · Osu",
        cashOnDelivery: true,
      });
    expect((await claim(raised.body.id, rider)).status).toBe(400);
  });

  it("lets the rider give it back, and a manager too, but not another rider", async () => {
    const { id } = await packedOrder("Within Accra · Madina");
    const mine = await signedIn("rider", { name: "Nana Rider" });
    const other = await signedIn("rider", { name: "Kojo Rider" });
    await claim(id, mine);
    const release = (who: Who) =>
      api().post(`/deliveries/${id}/release`).set("Authorization", who.bearer);
    expect((await release(other)).status).toBe(403);
    expect((await release(mine)).body).toMatchObject({ rider: null });
    expect((await claim(id, other)).body.rider).toBe("Kojo Rider");
    const manager = await signedIn("manager");
    expect((await release(manager)).body.rider).toBeNull();
  });

  it("stops the packer un-ticking an order a rider has already taken", async () => {
    const { id, packer } = await packedOrder("Within Accra · Madina");
    const rider = await signedIn("rider");
    await claim(id, rider);
    const undo = await api().post(`/sales/${id}/pack/undo`).set("Authorization", packer.bearer);
    expect(undo.status).toBe(409);
  });

  it("is closed to roles that have nothing to do with deliveries", async () => {
    const sales = await signedIn("sales");
    expect((await api().get("/deliveries").set("Authorization", sales.bearer)).status).toBe(403);
  });
});
