import bcrypt from "bcryptjs";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { prisma } from "../src/lib/prisma";
import { amendSourceEntry, postForSource } from "../src/modules/accounting/engine";
import { app, login } from "./helpers";

type Agent = Awaited<ReturnType<typeof login>>;

let agent: Agent;
const ACC_KEYS = ["CASH", "BANK_DEFAULT", "SALES", "AR", "AP", "OUTPUT_CGST", "OUTPUT_SGST", "OPENING_BALANCE"] as const;
const acc = {} as Record<(typeof ACC_KEYS)[number], string>;
let customerId: string;

async function accountId(systemKey: string) {
  return (await prisma.account.findUniqueOrThrow({ where: { systemKey } })).id;
}

async function draft(body: Record<string, unknown>) {
  const res = await agent.post("/api/accounting/journals").send(body);
  return res;
}

/** Cash sale-like journal: Dr Cash / Cr Sales. */
function simpleJournal(date: string, amount: string, narration = "Test") {
  return {
    voucherType: "JOURNAL",
    date,
    narration,
    lines: [
      { accountId: acc.CASH, debit: amount },
      { accountId: acc.SALES, credit: amount },
    ],
  };
}

async function postJournal(date: string, amount: string, narration?: string) {
  const d = await draft(simpleJournal(date, amount, narration));
  expect(d.status).toBe(201);
  const p = await agent.post(`/api/accounting/journals/${d.body.data.id}/post`);
  expect(p.status).toBe(200);
  return p.body.data;
}

beforeAll(async () => {
  // These tests exercise the engine on 2026 dates; the books-start rule has its own tests.
  await prisma.accountingSettings.update({ where: { id: "default" }, data: { booksFrom: null } });
  agent = await login();
  for (const k of ACC_KEYS) acc[k] = await accountId(k);
  customerId = (await prisma.customer.create({ data: { name: "Ledger Test Customer", phone: "+919800000001" } })).id;
});

afterAll(async () => {
  await prisma.accountingSettings.update({ where: { id: "default" }, data: { booksFrom: new Date("2026-12-02T00:00:00Z") } });
});

afterEach(async () => {
  await prisma.accountingSettings.update({ where: { id: "default" }, data: { lockedThrough: null } });
});

describe("chart of accounts", () => {
  it("seeds groups, system accounts and starter accounts, every account matching its group's nature", async () => {
    const res = await agent.get("/api/accounting/accounts");
    expect(res.status).toBe(200);
    const { groups, accounts } = res.body.data;
    expect(groups.length).toBeGreaterThanOrEqual(20);
    const keys = accounts.map((a: { systemKey: string | null }) => a.systemKey).filter(Boolean);
    for (const k of ["CASH", "BANK_DEFAULT", "AR", "AP", "INPUT_CGST", "OUTPUT_IGST", "SALES", "PURCHASES", "ROUND_OFF", "OPENING_BALANCE", "RETAINED"]) {
      expect(keys).toContain(k);
    }
    const groupNature = new Map(groups.map((g: { id: string; nature: string }) => [g.id, g.nature]));
    for (const a of accounts) expect(a.nature).toBe(groupNature.get(a.groupId));
    expect(accounts.find((a: { code: string }) => a.code === "5100")?.name).toBe("Transportation & Freight");
  });

  it("creates, renames and deactivates an account; refuses to delete one with entries or a system account", async () => {
    const groups = (await agent.get("/api/accounting/accounts")).body.data.groups;
    const indirect = groups.find((g: { key: string }) => g.key === "indirect_expenses");
    const created = await agent.post("/api/accounting/accounts").send({ code: "6100", name: "Nursery Visits", groupId: indirect.id });
    expect(created.status).toBe(201);
    expect(created.body.data.nature).toBe("EXPENSE");

    const dup = await agent.post("/api/accounting/accounts").send({ code: "6100", name: "Dup", groupId: indirect.id });
    expect(dup.status).toBe(409);

    const renamed = await agent.patch(`/api/accounting/accounts/${created.body.data.id}`).send({ name: "Nursery Visits & Travel" });
    expect(renamed.body.data.name).toBe("Nursery Visits & Travel");

    const assets = groups.find((g: { key: string }) => g.key === "fixed_assets");
    const crossNature = await agent.patch(`/api/accounting/accounts/${created.body.data.id}`).send({ groupId: assets.id });
    expect(crossNature.status).toBe(400);

    // Give it an entry, then try to delete
    const d = await draft({
      date: "2026-06-01",
      lines: [
        { accountId: created.body.data.id, debit: "500" },
        { accountId: acc.CASH, credit: "500" },
      ],
    });
    expect(d.status).toBe(201);
    expect((await agent.delete(`/api/accounting/accounts/${created.body.data.id}`)).status).toBe(409);
    expect((await agent.patch(`/api/accounting/accounts/${created.body.data.id}`).send({ active: false })).status).toBe(200);

    // An inactive account can't be posted to
    const post = await agent.post(`/api/accounting/journals/${d.body.data.id}/post`);
    expect(post.status).toBe(400);
    expect(post.body.message).toMatch(/inactive/);
    await agent.delete(`/api/accounting/journals/${d.body.data.id}`);

    expect((await agent.delete(`/api/accounting/accounts/${acc.CASH}`)).status).toBe(409);
    expect((await agent.patch(`/api/accounting/accounts/${acc.AR}`).send({ active: false })).status).toBe(409);
  });
});

describe("journal validation", () => {
  it("rejects unbalanced journals with the difference", async () => {
    const res = await draft({
      date: "2026-06-01",
      lines: [
        { accountId: acc.CASH, debit: "1000" },
        { accountId: acc.SALES, credit: "999.50" },
      ],
    });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/differ by 0\.50/);
  });

  it("rejects a line with both sides, a single line, and negative amounts", async () => {
    const both = await draft({ date: "2026-06-01", lines: [{ accountId: acc.CASH, debit: "10", credit: "10" }, { accountId: acc.SALES, credit: "0" }] });
    expect(both.status).toBe(400);
    const one = await draft({ date: "2026-06-01", lines: [{ accountId: acc.CASH, debit: "10" }] });
    expect(one.status).toBe(400);
    const neg = await draft({ date: "2026-06-01", lines: [{ accountId: acc.CASH, debit: "-10" }, { accountId: acc.SALES, credit: "-10" }] });
    expect(neg.status).toBe(400);
  });

  it("requires a customer on receivable lines and only there", async () => {
    const noCustomer = await draft({ date: "2026-06-01", lines: [{ accountId: acc.AR, debit: "100" }, { accountId: acc.SALES, credit: "100" }] });
    expect(noCustomer.status).toBe(400);
    expect(noCustomer.body.message).toMatch(/choose the customer/i);
    const wrongPlace = await draft({ date: "2026-06-01", lines: [{ accountId: acc.CASH, debit: "100", customerId }, { accountId: acc.SALES, credit: "100" }] });
    expect(wrongPlace.status).toBe(400);
    const payable = await draft({ date: "2026-06-01", lines: [{ accountId: acc.CASH, debit: "100" }, { accountId: acc.AP, credit: "100" }] });
    expect(payable.status).toBe(400);
    expect(payable.body.message).toMatch(/choose the vendor/i);
  });

  it("only allows bank and cash accounts in a contra voucher", async () => {
    const bad = await draft({ voucherType: "CONTRA", date: "2026-06-01", lines: [{ accountId: acc.CASH, debit: "100" }, { accountId: acc.SALES, credit: "100" }] });
    expect(bad.status).toBe(400);
    const good = await draft({ voucherType: "CONTRA", date: "2026-06-01", lines: [{ accountId: acc.CASH, debit: "100" }, { accountId: acc.BANK_DEFAULT, credit: "100" }] });
    expect(good.status).toBe(201);
    await agent.delete(`/api/accounting/journals/${good.body.data.id}`);
  });

  it("rounds to paise and rejects more than 2 decimal places", async () => {
    const res = await draft({ date: "2026-06-01", lines: [{ accountId: acc.CASH, debit: "10.005" }, { accountId: acc.SALES, credit: "10.005" }] });
    expect(res.status).toBe(400);
  });
});

describe("posting and numbering", () => {
  it("drafts don't touch the books; posting numbers the voucher by financial year", async () => {
    const before = (await agent.get("/api/accounting/trial-balance")).body.data;
    const d = await draft(simpleJournal("2026-07-15", "1500"));
    const mid = (await agent.get("/api/accounting/trial-balance")).body.data;
    expect(mid.totalDebit).toBe(before.totalDebit);

    const p = await agent.post(`/api/accounting/journals/${d.body.data.id}/post`);
    expect(p.status).toBe(200);
    expect(p.body.data.status).toBe("POSTED");
    expect(p.body.data.number).toMatch(/^JV\/2026-27\/\d{4}$/);

    const again = await agent.post(`/api/accounting/journals/${d.body.data.id}/post`);
    expect(again.status).toBe(409);

    // A date in February 2027 still belongs to FY 2026-27; March 2026 to FY 2025-26.
    expect((await postJournal("2027-02-10", "10")).number).toMatch(/^JV\/2026-27\//);
    expect((await postJournal("2026-03-31", "10")).number).toMatch(/^JV\/2025-26\/0001$/);
  });

  it("never gives two concurrent postings the same number", async () => {
    const drafts = await Promise.all(Array.from({ length: 8 }, (_, i) => draft(simpleJournal("2026-08-01", `${i + 1}`))));
    const posted = await Promise.all(drafts.map((d) => agent.post(`/api/accounting/journals/${d.body.data.id}/post`)));
    for (const p of posted) expect(p.status).toBe(200);
    const numbers = posted.map((p) => p.body.data.number);
    expect(new Set(numbers).size).toBe(8);
  });

  it("keeps the trial balance balanced", async () => {
    const tb = (await agent.get("/api/accounting/trial-balance")).body.data;
    expect(tb.balanced).toBe(true);
    expect(tb.totalDebit).toBe(tb.totalCredit);
    expect(Number(tb.totalDebit)).toBeGreaterThan(0);
  });

  it("refuses to post or reverse inside the locked period", async () => {
    const d = await draft(simpleJournal("2026-04-10", "250"));
    await agent.patch("/api/accounting/settings").send({ lockedThrough: "2026-04-30" });
    const p = await agent.post(`/api/accounting/journals/${d.body.data.id}/post`);
    expect(p.status).toBe(409);
    expect(p.body.message).toMatch(/locked through 2026-04-30/);
    await agent.patch("/api/accounting/settings").send({ lockedThrough: null });
    expect((await agent.post(`/api/accounting/journals/${d.body.data.id}/post`)).status).toBe(200);
  });
});

describe("reversal", () => {
  it("reverses with an opposite entry, keeps both in the books, and refuses to do it twice", async () => {
    const tb0 = (await agent.get("/api/accounting/trial-balance")).body.data;
    const posted = await postJournal("2026-09-01", "4200", "Wrong amount");
    const rev = await agent.post(`/api/accounting/journals/${posted.id}/reverse`).send({ date: "2026-09-02", reason: "Entered the wrong amount" });
    expect(rev.status).toBe(201);
    expect(rev.body.data.number).toMatch(/^REV\/2026-27\//);
    expect(rev.body.data.reversalOf.id).toBe(posted.id);
    expect(rev.body.data.lines[0].credit).toBe("4200");

    const original = (await agent.get(`/api/accounting/journals/${posted.id}`)).body.data;
    expect(original.status).toBe("REVERSED");
    expect(original.reversedBy.number).toBe(rev.body.data.number);

    const tb1 = (await agent.get("/api/accounting/trial-balance")).body.data;
    const cash0 = tb0.rows.find((r: { account: { id: string } }) => r.account.id === acc.CASH);
    const cash1 = tb1.rows.find((r: { account: { id: string } }) => r.account.id === acc.CASH);
    expect(cash1?.debit).toBe(cash0?.debit);

    expect((await agent.post(`/api/accounting/journals/${posted.id}/reverse`).send({ date: "2026-09-03", reason: "again" })).status).toBe(409);
    expect((await agent.post(`/api/accounting/journals/${rev.body.data.id}/reverse`).send({ date: "2026-09-03", reason: "undo" })).status).toBe(409);
    const early = await postJournal("2026-09-10", "10");
    expect((await agent.post(`/api/accounting/journals/${early.id}/reverse`).send({ date: "2026-09-01", reason: "too early" })).status).toBe(400);
  });

  it("posted entries can't be edited or deleted through the API", async () => {
    const posted = await postJournal("2026-09-05", "75");
    expect((await agent.put(`/api/accounting/journals/${posted.id}`).send(simpleJournal("2026-09-05", "80"))).status).toBe(409);
    expect((await agent.delete(`/api/accounting/journals/${posted.id}`)).status).toBe(409);
  });
});

describe("database guards (bypassing the service)", () => {
  it("rejects changing a posted line, deleting a posted entry, or adding a line to it", async () => {
    const posted = await postJournal("2026-10-01", "300");
    const line = await prisma.journalLine.findFirstOrThrow({ where: { entryId: posted.id } });
    await expect(prisma.journalLine.update({ where: { id: line.id }, data: { debit: "999" } })).rejects.toThrow(/can't be changed/);
    await expect(prisma.journalEntry.delete({ where: { id: posted.id } })).rejects.toThrow(/can't be deleted/);
    await expect(prisma.journalEntry.update({ where: { id: posted.id }, data: { narration: "edited" } })).rejects.toThrow(/can't be changed/);
    await expect(prisma.journalLine.create({ data: { entryId: posted.id, position: 9, accountId: acc.CASH, debit: "1" } })).rejects.toThrow(/can't be added/);
  });

  it("rejects an unbalanced posted entry at commit and a line with both sides", async () => {
    await expect(
      prisma.$transaction(async (tx) => {
        const e = await tx.journalEntry.create({ data: { voucherType: "JOURNAL", date: new Date("2026-10-02"), totalDebit: "100", totalCredit: "100" } });
        await tx.journalLine.createMany({
          data: [
            { entryId: e.id, position: 0, accountId: acc.CASH, debit: "100" },
            { entryId: e.id, position: 1, accountId: acc.SALES, credit: "90" },
          ],
        });
        await tx.journalEntry.update({ where: { id: e.id }, data: { status: "POSTED", number: "TEST/UNBALANCED" } });
      }),
    ).rejects.toThrow(/unbalanced/);
    expect(await prisma.journalEntry.count({ where: { number: "TEST/UNBALANCED" } })).toBe(0);

    const e = await prisma.journalEntry.create({ data: { voucherType: "JOURNAL", date: new Date("2026-10-02") } });
    await expect(prisma.journalLine.create({ data: { entryId: e.id, position: 0, accountId: acc.CASH, debit: "5", credit: "5" } })).rejects.toThrow(/one_side/);
    await prisma.journalEntry.delete({ where: { id: e.id } });
  });

  it("keeps the audit log append-only", async () => {
    const row = await prisma.auditLog.findFirstOrThrow();
    await expect(prisma.auditLog.update({ where: { id: row.id }, data: { action: "tampered" } })).rejects.toThrow(/Audit log/);
    await expect(prisma.auditLog.delete({ where: { id: row.id } })).rejects.toThrow(/Audit log/);
  });
});

describe("source postings (used by invoices, bills and payments)", () => {
  const sale = (sourceId: string, amount: string, date = "2026-10-10") => ({
    voucherType: "SALES" as const,
    date,
    sourceType: "test",
    sourceId,
    narration: "Test sale",
    lines: [
      { accountId: acc.AR, debit: amount, customerId },
      { accountId: acc.SALES, credit: amount },
    ],
  });

  it("posts a source once; a second posting of the same source is refused", async () => {
    await prisma.$transaction((tx) => postForSource(tx, sale("src-1", "1180")));
    await expect(prisma.$transaction((tx) => postForSource(tx, sale("src-1", "1180")))).rejects.toThrow(/already posted/);
    expect(await prisma.journalEntry.count({ where: { sourceType: "test", sourceId: "src-1", status: "POSTED", reversalOfId: null } })).toBe(1);
  });

  it("the database refuses a second active posting even if the service check is bypassed", async () => {
    await prisma.$transaction((tx) => postForSource(tx, sale("src-2", "100")));
    const first = await prisma.journalEntry.findFirstOrThrow({ where: { sourceId: "src-2" } });
    await expect(
      prisma.$transaction(async (tx) => {
        const e = await tx.journalEntry.create({
          data: { voucherType: "SALES", date: first.date, sourceType: "test", sourceId: "src-2", totalDebit: "100", totalCredit: "100" },
        });
        await tx.journalLine.createMany({
          data: [
            { entryId: e.id, position: 0, accountId: acc.CASH, debit: "100" },
            { entryId: e.id, position: 1, accountId: acc.SALES, credit: "100" },
          ],
        });
        await tx.journalEntry.update({ where: { id: e.id }, data: { status: "POSTED", number: "TEST/DUP" } });
      }),
    ).rejects.toThrow();
  });

  it("amending reverses the old entry and posts the new one, leaving exactly one active", async () => {
    await prisma.$transaction((tx) => postForSource(tx, sale("src-3", "1000")));
    await prisma.$transaction((tx) => amendSourceEntry(tx, sale("src-3", "1250"), "Invoice edited"));
    const entries = await prisma.journalEntry.findMany({ where: { sourceId: "src-3" }, orderBy: { createdAt: "asc" } });
    expect(entries.map((e) => e.status)).toEqual(["REVERSED", "POSTED", "POSTED"]);
    const active = entries.filter((e) => e.status === "POSTED" && !e.reversalOfId);
    expect(active).toHaveLength(1);
    expect(active[0]!.totalDebit.toString()).toBe("1250");
  });
});

describe("ledger", () => {
  it("customer ledger: opening, running balance across pages, closing", async () => {
    const c = (await prisma.customer.create({ data: { name: "Running Balance Co", phone: "+919800000002" } })).id;
    const post = (date: string, sourceId: string, dr: string | null, cr: string | null) =>
      prisma.$transaction((tx) =>
        postForSource(tx, {
          voucherType: dr ? "SALES" : "RECEIPT",
          date,
          sourceType: "test-ledger",
          sourceId,
          lines: dr
            ? [
                { accountId: acc.AR, debit: dr, customerId: c },
                { accountId: acc.SALES, credit: dr },
              ]
            : [
                { accountId: acc.BANK_DEFAULT, debit: cr! },
                { accountId: acc.AR, credit: cr!, customerId: c },
              ],
        }),
      );
    await post("2026-11-01", "l1", "5000", null); // opening period
    await post("2026-11-05", "l2", "25000", null);
    await post("2026-11-10", "l3", null, "15000");
    await post("2026-11-12", "l4", "1000", null);

    const res = await agent.get(`/api/accounting/ledger?customerId=${c}&from=2026-11-02&pageSize=2&page=1`);
    expect(res.status).toBe(200);
    const d = res.body.data;
    expect(d.subject.name).toBe("Running Balance Co");
    expect(d.opening).toBe("5000.00");
    expect(d.rows.map((r: { balance: string }) => r.balance)).toEqual(["30000.00", "15000.00"]);
    expect(d.rows[0].particulars).toContain("Sales: Plants & Goods");
    expect(d.closing).toBe("16000.00");

    const page2 = (await agent.get(`/api/accounting/ledger?customerId=${c}&from=2026-11-02&pageSize=2&page=2`)).body.data;
    expect(page2.rows.map((r: { balance: string }) => r.balance)).toEqual(["16000.00"]);
    expect(res.body.meta.total).toBe(3);
  });
});

describe("permissions", () => {
  it("a sales user can't read or post accounting; an accountant can", async () => {
    const hash = await bcrypt.hash("sales-user-password-1", 4);
    const salesRole = await prisma.role.findUniqueOrThrow({ where: { key: "sales" } });
    const accountantRole = await prisma.role.findUniqueOrThrow({ where: { key: "accountant" } });
    await prisma.user.create({ data: { name: "Sales", email: "sales@test.local", passwordHash: hash, roleId: salesRole.id } });
    // Accountants keep the whole business's books, so they see every outlet.
    await prisma.user.create({ data: { name: "Accountant", email: "acct@test.local", passwordHash: hash, roleId: accountantRole.id, outletAccess: "ALL" } });

    const sales = request.agent(app);
    await sales.post("/api/auth/login").send({ email: "sales@test.local", password: "sales-user-password-1" });
    expect((await sales.get("/api/accounting/journals")).status).toBe(403);
    expect((await sales.get("/api/accounting/ledger?accountId=" + acc.CASH)).status).toBe(403);

    const acct = request.agent(app);
    await acct.post("/api/auth/login").send({ email: "acct@test.local", password: "sales-user-password-1" });
    expect((await acct.get("/api/accounting/journals")).status).toBe(200);
    const d = await acct.post("/api/accounting/journals").send(simpleJournal("2026-11-20", "12"));
    expect((await acct.post(`/api/accounting/journals/${d.body.data.id}/post`)).status).toBe(200);
    expect((await acct.patch("/api/accounting/settings").send({ lockedThrough: "2026-01-01" })).status).toBe(403);
  });
});
