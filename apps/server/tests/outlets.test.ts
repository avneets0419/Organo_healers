import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request, { type Agent } from "supertest";
import { prisma } from "../src/lib/prisma";
import { closeBrowser, generateDocumentPdf, renderDocumentHtml } from "../src/integrations/pdf/pdf.service";
import { getDocument, toRenderable } from "../src/modules/documents/documents.service";
import { app, login } from "./helpers";

/**
 * Multi-outlet: one business, independent stock and transactions per outlet,
 * shared customers, outlet-level access enforced on the server, transfers that
 * can't be processed twice, and consolidated figures that equal the outlet sum.
 * Books start 2026-12-02, so posted examples are dated after it.
 */

let owner: Agent;
let manager: Agent;
let main: { id: string; name: string };
let branch: { id: string; name: string };
let closing: { id: string };
let productId: string;
let customerId: string;
const started = new Date();
const PASSWORD = "manager-password-123";

const at = (agent: Agent, outletId: string) => ({
  get: (url: string) => agent.get(url).set("x-outlet-id", outletId),
  post: (url: string) => agent.post(url).set("x-outlet-id", outletId),
});

async function invoiceAt(agent: Agent, outletId: string, issueDate: string, qty = "1", rate = "1000", status: "SENT" | "DRAFT" = "SENT") {
  return agent
    .post("/api/documents")
    .set("x-outlet-id", outletId)
    .send({ type: "INVOICE", customerId, issueDate, status, groups: [{ name: "Plants", items: [{ productId, name: "Outlet test plant", quantity: qty, rate, taxRate: "5" }] }] });
}

const stockAt = async (outletId: string) =>
  (await prisma.outletStock.findUnique({ where: { outletId_productId: { outletId, productId } } }))?.quantity.toString() ?? "0";

beforeAll(async () => {
  owner = (await login()) as unknown as Agent;
  main = (await prisma.outlet.findFirstOrThrow({ where: { isActive: true }, orderBy: { createdAt: "asc" } })) as { id: string; name: string };

  const b = await owner.post("/api/outlets").send({ name: "Sector 56 Branch", code: "S56", city: "Gurugram", stateCode: "06", address: "Shop 4, Sector 56 Market", pincode: "122011", invoiceSeries: "B2" });
  expect(b.status, JSON.stringify(b.body)).toBe(201);
  branch = b.body.data;
  const c = await owner.post("/api/outlets").send({ name: "Pop-up Store", code: "POP" });
  expect(c.status).toBe(201);
  closing = c.body.data;

  const p = await prisma.product.create({ data: { sku: "OUTLET-TEST-1", name: "Outlet test plant", kind: "PLANT", sellingPrice: "1000", costPrice: "400", trackStock: true } });
  productId = p.id;
  const cust = await owner.post("/api/customers").send({ name: "Two Outlet Customer", phone: "9876501234" });
  expect(cust.status).toBe(201);
  customerId = cust.body.data.id;

  // A manager of the branch only.
  const role = await prisma.role.findUniqueOrThrow({ where: { key: "manager" } });
  const u = await owner.post("/api/users").send({ name: "Branch Manager", email: "branch.manager@test.local", roleId: role.id, password: PASSWORD });
  expect(u.status, JSON.stringify(u.body)).toBe(201);
  expect(u.body.data.outletAccess).toBe("ASSIGNED");
  const m = await owner.post(`/api/outlets/${branch.id}/members`).send({ userId: u.body.data.id, role: "MANAGER" });
  expect(m.status).toBe(201);
  manager = request.agent(app) as unknown as Agent;
  expect((await manager.post("/api/auth/login").send({ email: "branch.manager@test.local", password: PASSWORD })).status).toBe(200);
});

afterAll(async () => {
  // Leave the business with one active outlet so other suites keep their defaults.
  for (const id of [branch?.id, closing?.id]) if (id) await prisma.outlet.update({ where: { id }, data: { isActive: false } });
  await closeBrowser();
});

describe("access", () => {
  it("1. the owner sees and can switch to every outlet", async () => {
    const me = await owner.get("/api/auth/me");
    expect(me.body.data.allOutlets).toBe(true);
    const ids = me.body.data.outlets.map((o: { id: string }) => o.id);
    expect(ids).toEqual(expect.arrayContaining([main.id, branch.id, closing.id]));
    expect((await owner.get("/api/outlets")).body.data.length).toBeGreaterThanOrEqual(3);
  });

  it("2. a manager only sees the outlet they are assigned to", async () => {
    const me = await manager.get("/api/auth/me");
    expect(me.body.data.allOutlets).toBe(false);
    expect(me.body.data.outlets).toEqual([expect.objectContaining({ id: branch.id, role: "MANAGER" })]);
    const list = await manager.get("/api/outlets");
    expect(list.body.data.map((o: { id: string }) => o.id)).toEqual([branch.id]);
    expect((await manager.get(`/api/outlets/${main.id}`)).status).toBe(404);
  });

  it("3. a manager can't reach another outlet by changing the URL, header or body", async () => {
    const mainInvoice = await invoiceAt(owner, main.id, "2026-11-20", "1", "500");
    expect(mainInvoice.status, JSON.stringify(mainInvoice.body)).toBe(201);
    const id = mainInvoice.body.data.id;
    expect((await manager.get(`/api/documents/${id}`)).status).toBe(404);
    expect((await manager.get(`/api/documents/${id}/pdf`)).status).toBe(404);
    expect((await manager.post(`/api/documents/${id}/status`).send({ status: "CANCELLED" })).status).toBe(404);
    expect((await manager.post(`/api/payments/documents/${id}`).send({ amount: "100", method: "CASH", paidAt: "2026-11-21" })).status).toBe(404);
    expect((await manager.get("/api/documents").set("x-outlet-id", main.id)).status).toBe(403);
    expect((await manager.get("/api/documents").query({ outletId: main.id })).status).toBe(403);
    const forged = await manager.post("/api/documents").send({ type: "INVOICE", customerId, outletId: main.id, groups: [{ name: "X", items: [{ name: "X", quantity: "1", rate: "1" }] }] });
    expect(forged.status).toBe(403);
    const list = await manager.get("/api/documents");
    expect(list.body.data.map((d: { id: string }) => d.id)).not.toContain(id);
    expect((await manager.get("/api/accounting/reports/profit-and-loss").set("x-outlet-id", main.id)).status).toBe(403);
    expect((await manager.post("/api/outlets").send({ name: "Mine", code: "MINE" })).status).toBe(403);
  });
});

describe("inventory per outlet", () => {
  it("4. stock is kept separately per outlet; the product total is their sum", async () => {
    expect((await at(owner, main.id).post("/api/inventory/movements").send({ productId, type: "PURCHASE", quantity: "10" })).status).toBe(201);
    expect((await at(owner, branch.id).post("/api/inventory/movements").send({ productId, type: "PURCHASE", quantity: "3" })).status).toBe(201);
    // The earlier invoice at the main outlet already took 1 out.
    expect(await stockAt(main.id)).toBe("9");
    expect(await stockAt(branch.id)).toBe("3");
    const total = (await prisma.product.findUniqueOrThrow({ where: { id: productId } })).stockQuantity.toString();
    expect(total).toBe("12");

    const branchView = await at(owner, branch.id).get("/api/products").query({ q: "OUTLET-TEST-1" });
    expect(branchView.body.data[0].stockQuantity).toBe("3");
    const allView = await owner.get("/api/products").query({ q: "OUTLET-TEST-1" });
    expect(allView.body.data[0].stockQuantity).toBe("12");
    expect(allView.body.data[0].outletStocks).toHaveLength(2);
    // A manager can't move stock at an outlet that isn't theirs.
    expect((await manager.post("/api/inventory/movements").send({ productId, type: "DAMAGE", quantity: "1", outletId: main.id })).status).toBe(403);
  });
});

describe("stock transfers", () => {
  let transferId: string;

  it("5. a transfer takes stock out on dispatch and in on receipt, never as a sale or purchase", async () => {
    const t = await owner.post("/api/stock-transfers").send({ fromOutletId: main.id, toOutletId: branch.id, items: [{ productId, quantity: "4" }] });
    expect(t.status, JSON.stringify(t.body)).toBe(201);
    transferId = t.body.data.id;
    expect(t.body.data.number).toMatch(/^TRF\//);
    // Not dispatchable before approval.
    expect((await owner.post(`/api/stock-transfers/${transferId}/dispatch`)).status).toBe(409);
    expect((await owner.post(`/api/stock-transfers/${transferId}/approve`)).status).toBe(200);
    // The branch manager can't dispatch from the main outlet.
    expect((await manager.post(`/api/stock-transfers/${transferId}/dispatch`)).status).toBe(403);
    expect((await owner.post(`/api/stock-transfers/${transferId}/dispatch`)).status).toBe(200);
    expect(await stockAt(main.id)).toBe("5");
    expect(await stockAt(branch.id)).toBe("3");
    // The receiving outlet confirms.
    const r = await manager.post(`/api/stock-transfers/${transferId}/receive`);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data.status).toBe("RECEIVED");
    expect(await stockAt(branch.id)).toBe("7");
    expect((await prisma.product.findUniqueOrThrow({ where: { id: productId } })).stockQuantity.toString()).toBe("12");
    const entries = await prisma.journalEntry.count({ where: { sourceId: transferId } });
    expect(entries).toBe(0);
    const docs = await prisma.document.count({ where: { customerId, createdAt: { gt: new Date(Date.now() - 60_000) }, title: { contains: "Transfer" } } });
    expect(docs).toBe(0);
  });

  it("6. the same transfer can't be dispatched or received twice, even at the same moment", async () => {
    expect((await owner.post(`/api/stock-transfers/${transferId}/receive`)).status).toBe(409);
    expect((await owner.post(`/api/stock-transfers/${transferId}/dispatch`)).status).toBe(409);
    expect((await owner.post(`/api/stock-transfers/${transferId}/cancel`).send({ reason: "Too late" })).status).toBe(409);

    const t2 = await owner.post("/api/stock-transfers").send({ fromOutletId: main.id, toOutletId: branch.id, items: [{ productId, quantity: "2" }] });
    const id2 = t2.body.data.id;
    await owner.post(`/api/stock-transfers/${id2}/approve`);
    const dispatches = await Promise.all([owner.post(`/api/stock-transfers/${id2}/dispatch`), owner.post(`/api/stock-transfers/${id2}/dispatch`)]);
    expect(dispatches.map((d) => d.status).sort()).toEqual([200, 409]);
    const receipts = await Promise.all([owner.post(`/api/stock-transfers/${id2}/receive`), owner.post(`/api/stock-transfers/${id2}/receive`)]);
    expect(receipts.map((d) => d.status).sort()).toEqual([200, 409]);
    expect(await prisma.inventoryMovement.count({ where: { transferId: id2, type: "TRANSFER_OUT" } })).toBe(1);
    expect(await prisma.inventoryMovement.count({ where: { transferId: id2, type: "TRANSFER_IN" } })).toBe(1);
    expect(await stockAt(main.id)).toBe("3");
    expect(await stockAt(branch.id)).toBe("9");

    // More than the outlet holds can't be sent.
    const t3 = await owner.post("/api/stock-transfers").send({ fromOutletId: main.id, toOutletId: branch.id, items: [{ productId, quantity: "50" }] });
    await owner.post(`/api/stock-transfers/${t3.body.data.id}/approve`);
    const short = await owner.post(`/api/stock-transfers/${t3.body.data.id}/dispatch`);
    expect(short.status).toBe(409);
    expect(short.body.message).toMatch(/Not enough stock/);
    expect(await stockAt(main.id)).toBe("3");
    expect((await owner.post(`/api/stock-transfers/${t3.body.data.id}/cancel`).send({ reason: "Not enough stock" })).status).toBe(200);
    // Cancelling in transit returns the goods to the sender.
    const t4 = await owner.post("/api/stock-transfers").send({ fromOutletId: main.id, toOutletId: branch.id, items: [{ productId, quantity: "1" }] });
    await owner.post(`/api/stock-transfers/${t4.body.data.id}/approve`);
    await owner.post(`/api/stock-transfers/${t4.body.data.id}/dispatch`);
    expect(await stockAt(main.id)).toBe("2");
    expect((await owner.post(`/api/stock-transfers/${t4.body.data.id}/cancel`).send({ reason: "Van broke down" })).status).toBe(200);
    expect(await stockAt(main.id)).toBe("3");
  });
});

describe("shared customers, outlet history", () => {
  let mainDoc: string;
  let branchDoc: string;

  it("7 & 8. one customer buys at two outlets; each invoice keeps its outlet", async () => {
    const before = await prisma.customer.count();
    const a = await invoiceAt(owner, main.id, "2026-12-05", "1", "1000");
    const b = await invoiceAt(manager, branch.id, "2026-12-06", "2", "1000");
    expect(a.status).toBe(201);
    expect(b.status, JSON.stringify(b.body)).toBe(201);
    mainDoc = a.body.data.id;
    branchDoc = b.body.data.id;
    expect(a.body.data.outlet.id).toBe(main.id);
    expect(b.body.data.outlet.id).toBe(branch.id);
    expect(await prisma.customer.count()).toBe(before);

    const ownerView = await owner.get(`/api/customers/${customerId}`);
    const outletsSeen = new Set(ownerView.body.data.documents.map((d: { outlet: { id: string } }) => d.outlet.id));
    expect(outletsSeen).toEqual(new Set([main.id, branch.id]));
    const managerView = await manager.get(`/api/customers/${customerId}`);
    expect(managerView.status).toBe(200);
    expect(managerView.body.data.documents.map((d: { id: string }) => d.id)).toEqual([branchDoc]);
  });

  it("11. an outlet with its own series numbers its invoices from its own counter", async () => {
    const d = await prisma.document.findUniqueOrThrow({ where: { id: branchDoc } });
    expect(d.number).toBe("INVB2-2026-0001");
    const m = await prisma.document.findUniqueOrThrow({ where: { id: mainDoc } });
    expect(m.number).toMatch(/^INV-2026-\d{4}$/);
    // A sale can't be moved to another outlet afterwards.
    const full = await owner.get(`/api/documents/${branchDoc}`);
    const moved = await owner.put(`/api/documents/${branchDoc}`).send({ type: "INVOICE", customerId, outletId: main.id, groups: [{ name: "Plants", items: [{ productId, name: "Outlet test plant", quantity: "2", rate: "1000", taxRate: "5" }] }] });
    expect(full.status).toBe(200);
    expect(moved.status).toBe(400);
  });

  it("12. the invoice PDF keeps the business identity and shows the outlet as place of business", async () => {
    const r = toRenderable(await getDocument(branchDoc));
    expect(r.business.outlet?.name).toBe("Sector 56 Branch");
    const html = await renderDocumentHtml(r);
    expect(html).toContain("Place of business: Sector 56 Branch");
    const pdf = await generateDocumentPdf(r);
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
  }, 60_000);

  it("13. postings carry the outlet; each outlet's books balance and add up to the business", async () => {
    const e = await prisma.journalEntry.findFirstOrThrow({ where: { sourceType: "document", sourceId: branchDoc, status: "POSTED" } });
    expect(e.outletId).toBe(branch.id);
    const tbBranch = await at(owner, branch.id).get("/api/accounting/trial-balance").query({ asOf: "2026-12-31" });
    expect(tbBranch.body.data.balanced).toBe(true);
    const tbAll = await owner.get("/api/accounting/trial-balance").query({ asOf: "2026-12-31" });
    expect(tbAll.body.data.balanced).toBe(true);

    const pl = async (outletId?: string) => {
      const r = outletId ? await at(owner, outletId).get("/api/accounting/reports/profit-and-loss").query({ from: "2026-12-02", to: "2026-12-31" }) : await owner.get("/api/accounting/reports/profit-and-loss").query({ from: "2026-12-02", to: "2026-12-31" });
      return Number(r.body.data.current.sales.total);
    };
    expect(await pl(branch.id)).toBe(2000);
    const outlets = await prisma.outlet.findMany({ select: { id: true } });
    let sum = 0;
    for (const o of outlets) sum += await pl(o.id);
    expect(sum).toBe(await pl());
  });
});

describe("reports", () => {
  it("9. consolidated sales equal the sum of the outlets' sales", async () => {
    const r = await owner.get("/api/reports/outlets").query({ from: "2026-04-01", to: "2026-12-31" });
    expect(r.status).toBe(200);
    expect(r.body.data.consolidated).toBe(true);
    const sum = r.body.data.rows.reduce((s: number, row: { sales: string }) => s + Number(row.sales), 0);
    expect(Number(r.body.data.totals.sales)).toBe(sum);

    const dash = async (outletId?: string) => Number((outletId ? await at(owner, outletId).get("/api/dashboard") : await owner.get("/api/dashboard")).body.data.sales.total);
    const outlets = await prisma.outlet.findMany({ select: { id: true } });
    let total = 0;
    for (const o of outlets) total += await dash(o.id);
    expect(total).toBe(await dash());

    const cons = await owner.get("/api/reports/consolidated").query({ from: "2026-12-02", to: "2026-12-31" });
    expect(cons.status).toBe(200);
    expect((await manager.get("/api/reports/consolidated")).status).toBe(403);
  });

  it("10. an outlet's reports only include that outlet", async () => {
    const r = await at(owner, branch.id).get("/api/reports/sales");
    const ids = r.body.data.rows.map((x: { id: string }) => x.id);
    const outletsOf = await prisma.document.findMany({ where: { id: { in: ids } }, select: { outletId: true } });
    expect(outletsOf.length).toBeGreaterThan(0);
    expect(outletsOf.every((d) => d.outletId === branch.id)).toBe(true);
    const mgr = await manager.get("/api/reports/outlets");
    expect(mgr.body.data.consolidated).toBe(false);
    expect(mgr.body.data.rows.map((x: { outlet: { id: string } }) => x.outlet.id)).toEqual([branch.id]);
  });

  it("14. opening stock is entered per outlet; customer openings stay at business level", async () => {
    const put = await owner.put("/api/accounting/opening-balances").send({
      items: [
        { kind: "stock", id: main.id, amount: "1200" },
        { kind: "stock", id: branch.id, amount: "800" },
        { kind: "customer", id: customerId, amount: "350" },
      ],
    });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    const get = await owner.get("/api/accounting/opening-balances");
    const stock = get.body.data.stock as Array<{ id: string; amount: string }>;
    expect(stock.find((s) => s.id === main.id)?.amount).toBe("1200.00");
    expect(stock.find((s) => s.id === branch.id)?.amount).toBe("800.00");
    const stockEntries = await prisma.journalEntry.findMany({ where: { sourceType: "opening", sourceId: { startsWith: "stock:" }, status: "POSTED", reversalOfId: null } });
    expect(new Set(stockEntries.map((e) => e.outletId))).toEqual(new Set([main.id, branch.id]));
    const cust = await prisma.journalEntry.findFirstOrThrow({ where: { sourceType: "opening", sourceId: `customer:${customerId}`, status: "POSTED" } });
    expect(cust.outletId).toBeNull();
    // Each outlet's opening books balance on their own.
    const tb = await at(owner, branch.id).get("/api/accounting/trial-balance").query({ asOf: "2026-12-01" });
    expect(tb.body.data.balanced).toBe(true);
    // Managers don't set the business's opening balances.
    expect((await manager.get("/api/accounting/opening-balances")).status).toBe(403);
  });
});

describe("outlet lifecycle", () => {
  it("15. a deactivated outlet takes no new transactions", async () => {
    const off = await owner.patch(`/api/outlets/${closing.id}/status`).send({ isActive: false, reason: "Season over" });
    expect(off.status).toBe(200);
    const inv = await invoiceAt(owner, closing.id, "2026-12-10");
    expect(inv.status).toBe(409);
    expect((await owner.post("/api/inventory/movements").send({ productId, type: "PURCHASE", quantity: "1", outletId: closing.id })).status).toBe(409);
    expect((await owner.post("/api/stock-transfers").send({ fromOutletId: main.id, toOutletId: closing.id, items: [{ productId, quantity: "1" }] })).status).toBe(409);
    const me = await owner.get("/api/auth/me");
    expect(me.body.data.outlets.map((o: { id: string }) => o.id)).not.toContain(closing.id);
    // The last active outlet can't be switched off.
    await owner.patch(`/api/outlets/${branch.id}/status`).send({ isActive: false });
    expect((await owner.patch(`/api/outlets/${main.id}/status`).send({ isActive: false })).status).toBe(409);
    await owner.patch(`/api/outlets/${branch.id}/status`).send({ isActive: true });
  });

  it("records outlet changes and assignments in the audit log", async () => {
    const actions = (await prisma.auditLog.findMany({ where: { createdAt: { gte: started }, outletId: { not: null } }, select: { action: true } })).map((a) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["outlet.created", "outlet.manager_assigned", "outlet.deactivated", "transfer.created", "transfer.dispatched", "transfer.received", "stock.adjusted"]));
  });
});
