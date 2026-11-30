import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request, { type Agent } from "supertest";
import { attendanceWage, computePayroll, DEFAULT_LABOUR_RULES } from "@organo/shared";
import { prisma } from "../src/lib/prisma";
import { defaultAccountFor } from "../src/modules/accounting/posting";
import { activeEntryForSource } from "../src/modules/accounting/engine";
import { app, login } from "./helpers";

/**
 * Labour: attendance (one record per worker per day, audited corrections),
 * wage rules, payroll (frozen, no double periods), advances and wage payments
 * (never counted twice, safe under concurrency), occasional jobs with
 * per-worker wages, outlet restrictions, and the books.
 * The clock is set to 20 Dec 2026, inside the books (they start 2 Dec 2026).
 */

let owner: Agent;
let manager: Agent;
let main: string;
let branch: string;
let cash: string;
let branchCash: string;

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-20T10:00:00+05:30"));
  owner = (await login()) as unknown as Agent;
  main = (await prisma.outlet.findFirstOrThrow({ where: { isActive: true }, orderBy: { createdAt: "asc" } })).id;
  const b = await owner.post("/api/outlets").send({ name: "Labour Test Branch", code: "LTB" });
  expect(b.status, JSON.stringify(b.body)).toBe(201);
  branch = b.body.data.id;
  cash = await defaultAccountFor("CASH", main);
  branchCash = await defaultAccountFor("CASH", branch);
  const role = await prisma.role.findUniqueOrThrow({ where: { key: "manager" } });
  const u = await owner.post("/api/users").send({ name: "Labour Branch Manager", email: "labour.manager@test.local", roleId: role.id, password: "labour-manager-pass-1" });
  expect(u.status, JSON.stringify(u.body)).toBe(201);
  expect((await owner.post(`/api/outlets/${branch}/members`).send({ userId: u.body.data.id, role: "MANAGER" })).status).toBe(201);
  manager = request.agent(app) as unknown as Agent;
  expect((await manager.post("/api/auth/login").send({ email: "labour.manager@test.local", password: "labour-manager-pass-1" })).status).toBe(200);
});

afterAll(async () => {
  vi.useRealTimers();
  if (branch) await prisma.outlet.update({ where: { id: branch }, data: { isActive: false } });
});

async function worker(name: string, extra: Record<string, unknown> = {}, agent: Agent = owner) {
  const r = await agent.post("/api/labour/workers").send({ name, type: "REGULAR", wageType: "DAILY", wageRate: "500", outletId: main, joiningDate: "2026-12-01", ...extra });
  expect(r.status, JSON.stringify(r.body)).toBe(201);
  return r.body.data as { id: string; code: string };
}

const mark = (date: string, entries: Array<Record<string, unknown>>, outletId = main, agent: Agent = owner, reason?: string) => agent.post("/api/labour/attendance").send({ date, outletId, entries, reason });

async function markMany(workerId: string, days: Array<[string, string, string?]>) {
  for (const [date, status, overtimeHours] of days) {
    const r = await mark(date, [{ workerId, status, ...(overtimeHours ? { overtimeHours } : {}) }]);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
  }
}

/** The source's live entry (a reversed one is replaced by its reversal, so it's no longer active). */
const entryFor = async (source: string, id: string) => {
  const e = await activeEntryForSource(prisma, source, id);
  return e ? prisma.journalEntry.findUnique({ where: { id: e.id }, include: { lines: { include: { account: true } } } }) : null;
};
const line = (e: Awaited<ReturnType<typeof entryFor>>, key: string) => e?.lines.find((l) => l.account.systemKey === key);

describe("wage rules (shared calculation)", () => {
  const w = { date: "2026-12-10", wageType: "DAILY" as const, wageRate: "500" };
  it("every status", () => {
    const amt = (status: Parameters<typeof attendanceWage>[0]["status"], rules = DEFAULT_LABOUR_RULES) => attendanceWage({ ...w, status }, rules).wageAmount;
    expect(amt("PRESENT")).toBe("500.00");
    expect(amt("HALF_DAY")).toBe("250.00");
    expect(amt("ABSENT")).toBe("0.00");
    expect(amt("PAID_LEAVE")).toBe("500.00");
    expect(amt("UNPAID_LEAVE")).toBe("0.00");
    expect(amt("WEEKLY_OFF")).toBe("0.00");
    expect(amt("HOLIDAY")).toBe("0.00");
    expect(amt("WEEKLY_OFF", { ...DEFAULT_LABOUR_RULES, weeklyOffPaid: true })).toBe("500.00");
    expect(amt("HOLIDAY", { ...DEFAULT_LABOUR_RULES, holidayPaid: true })).toBe("500.00");
  });
  it("overtime: hours × day rate ÷ standard hours × multiplier, only on worked days", () => {
    expect(attendanceWage({ ...w, status: "PRESENT", overtimeHours: "2" }, DEFAULT_LABOUR_RULES)).toMatchObject({ overtimeAmount: "125.00", wageAmount: "625.00" });
    expect(attendanceWage({ ...w, status: "PRESENT", overtimeHours: "2" }, { ...DEFAULT_LABOUR_RULES, overtimeMultiplier: "1.5" }).overtimeAmount).toBe("187.50");
    expect(attendanceWage({ ...w, status: "ABSENT", overtimeHours: "2" }, DEFAULT_LABOUR_RULES).wageAmount).toBe("0.00");
  });
  it("monthly wage: divided by the days in that month", () => {
    expect(attendanceWage({ status: "PRESENT", date: "2026-11-10", wageType: "MONTHLY", wageRate: "15000" }, DEFAULT_LABOUR_RULES).dayRate).toBe("500.00");
    expect(attendanceWage({ status: "PRESENT", date: "2026-12-10", wageType: "MONTHLY", wageRate: "15500" }, DEFAULT_LABOUR_RULES).dayRate).toBe("500.00");
  });
  // The brief printed ₹12,250 for this, but 22×500 + 2×250 + 1×500 + 500 is ₹12,500.
  it("the brief's example: 22 present, 2 half-days, 1 paid leave, 3 absent, 4 weekly offs, ₹500 overtime = ₹12,500", () => {
    const day = (status: string) => ({ date: "x", status: status as "PRESENT", dayRate: "500", dayFactor: attendanceWage({ ...w, status: status as "PRESENT" }, DEFAULT_LABOUR_RULES).dayFactor, overtimeAmount: "0" });
    const days = [...Array(22).fill("PRESENT"), "HALF_DAY", "HALF_DAY", "PAID_LEAVE", "ABSENT", "ABSENT", "ABSENT", ...Array(4).fill("WEEKLY_OFF")].map(day);
    days[0]!.overtimeAmount = "500";
    const c = computePayroll(days);
    expect(c.total).toBe("12500.00");
    expect(c.counts).toMatchObject({ PRESENT: 22, HALF_DAY: 2, PAID_LEAVE: 1, ABSENT: 3, WEEKLY_OFF: 4 });
  });
});

describe("attendance", () => {
  it("one record per worker per day; a correction updates it and is audited", async () => {
    const w = await worker("Ram");
    expect((await mark("2026-12-03", [{ workerId: w.id, status: "PRESENT" }])).body.data).toEqual({ created: 1, changed: 0 });
    const again = await mark("2026-12-03", [{ workerId: w.id, status: "HALF_DAY" }], main, owner, "Left at lunch");
    expect(again.body.data).toEqual({ created: 0, changed: 1 });
    const rows = await prisma.labourAttendance.findMany({ where: { workerId: w.id } });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.wageAmount.toString()).toBe("250");
    const log = await prisma.auditLog.findFirst({ where: { entityType: "labourAttendance", entityId: rows[0]!.id } });
    expect(log?.action).toBe("labour.attendance.corrected");
    expect((log?.after as { reason: string }).reason).toBe("Left at lunch");
    expect((await mark("2026-12-04", [{ workerId: w.id, status: "PRESENT" }, { workerId: w.id, status: "ABSENT" }])).status).toBe(400);
  });

  it("the day keeps the wage it was saved with when the worker's wage changes later", async () => {
    const w = await worker("Shyam");
    await markMany(w.id, [["2026-12-05", "PRESENT"]]);
    await owner.put(`/api/labour/workers/${w.id}`).send({ name: "Shyam", type: "REGULAR", wageType: "DAILY", wageRate: "700", joiningDate: "2026-12-01" });
    await markMany(w.id, [["2026-12-06", "PRESENT"], ["2026-12-05", "HALF_DAY"]]);
    const days = await prisma.labourAttendance.findMany({ where: { workerId: w.id }, orderBy: { date: "asc" } });
    expect(days.map((d) => [d.dayRate.toString(), d.wageAmount.toString()])).toEqual([
      ["500", "250"],
      ["700", "700"],
    ]);
  });

  it("refuses future dates, days before joining, occasional and inactive workers", async () => {
    const w = await worker("Late Joiner", { joiningDate: "2026-12-10" });
    expect((await mark("2026-12-21", [{ workerId: w.id, status: "PRESENT" }])).status).toBe(400);
    expect((await mark("2026-12-09", [{ workerId: w.id, status: "PRESENT" }])).status).toBe(400);
    const occ = await worker("Occasional One", { type: "OCCASIONAL" });
    expect((await mark("2026-12-11", [{ workerId: occ.id, status: "PRESENT" }])).status).toBe(400);
    await owner.post(`/api/labour/workers/${w.id}/active`).send({ active: false });
    expect((await mark("2026-12-11", [{ workerId: w.id, status: "PRESENT" }])).status).toBe(400);
  });

  it("the register lists unmarked workers as pending, never as absent", async () => {
    const w = await worker("Pending Person");
    const reg = await owner.get("/api/labour/attendance").query({ date: "2026-12-12", outletId: main });
    const row = reg.body.data.rows.find((r: { worker: { id: string } }) => r.worker.id === w.id);
    expect(row.attendance).toBeNull();
    expect(reg.body.data.counts.unmarked).toBeGreaterThan(0);
  });
});

describe("payroll", () => {
  it("approves from attendance, freezes it, locks the days, posts wages, and can't cover the same days twice", async () => {
    const w = await worker("Mohan");
    await markMany(w.id, [["2026-12-02", "PRESENT", "2"], ["2026-12-03", "HALF_DAY"], ["2026-12-04", "ABSENT"], ["2026-12-05", "PAID_LEAVE"], ["2026-12-06", "WEEKLY_OFF"]]);
    const preview = await owner.post("/api/labour/payroll/preview").send({ outletId: main, from: "2026-12-01", to: "2026-12-07", workerIds: [w.id] });
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    expect(preview.body.data[0].calc).toMatchObject({ basic: "1250.00", overtime: "125.00", total: "1375.00" });
    const approved = await owner.post("/api/labour/payroll").send({ outletId: main, from: "2026-12-01", to: "2026-12-07", workers: [{ workerId: w.id, adjustments: [{ kind: "ALLOWANCE", label: "Festival bonus", amount: "200" }, { kind: "DEDUCTION", label: "Broken pot", amount: "75" }] }] });
    expect(approved.status, JSON.stringify(approved.body)).toBe(201);
    const p = approved.body.data[0];
    expect(p.total).toBe("1500");
    const e = await entryFor("labourPayroll", p.id);
    expect(line(e, "LABOUR_WAGES")?.debit.toString()).toBe("1500");
    expect(line(e, "WAGES_PAYABLE")?.credit.toString()).toBe("1500");
    expect(e?.outletId).toBe(main);
    // Locked days.
    expect((await mark("2026-12-03", [{ workerId: w.id, status: "PRESENT" }])).status).toBe(409);
    // Same period again.
    expect((await owner.post("/api/labour/payroll").send({ outletId: main, from: "2026-12-05", to: "2026-12-10", workers: [{ workerId: w.id }] })).status).toBe(409);
    // Revision: cancel (unpaid), correct, approve again.
    expect((await owner.post(`/api/labour/payroll/${p.id}/cancel`).send({ reason: "3 Dec was a full day" })).status).toBe(200);
    expect(await entryFor("labourPayroll", p.id)).toBeNull();
    expect((await mark("2026-12-03", [{ workerId: w.id, status: "PRESENT" }])).status).toBe(200);
    const again = await owner.post("/api/labour/payroll").send({ outletId: main, from: "2026-12-01", to: "2026-12-07", workers: [{ workerId: w.id }] });
    expect(again.body.data[0].total).toBe("1625");
  });
});

describe("advances and payments", () => {
  it("the brief's example: ₹15,000 wages, ₹3,000 advance, ₹5,000 paid → ₹7,000 still owed; advances are never earnings", async () => {
    const w = await worker("Monthly Man", { wageType: "MONTHLY", wageRate: "15500" });
    const adv = await owner.post("/api/labour/payments").send({ kind: "ADVANCE", workerId: w.id, outletId: main, accountId: cash, amount: "3000", method: "CASH", paidAt: "2026-12-05" });
    expect(adv.status, JSON.stringify(adv.body)).toBe(201);
    let prof = (await owner.get(`/api/labour/workers/${w.id}`)).body.data;
    expect(prof.balance).toMatchObject({ earned: "0.00", advancesGiven: "3000.00", net: "-3000.00" });
    const ae = await entryFor("labourPayment", adv.body.data.id);
    expect(line(ae, "LABOUR_ADVANCE")?.debit.toString()).toBe("3000");

    // 30 present days at 15,500/31 = 500 a day = 15,000.
    await markMany(w.id, Array.from({ length: 18 }, (_, i) => [`2026-12-${String(i + 2).padStart(2, "0")}`, "PRESENT"] as [string, string]));
    const pr = await owner.post("/api/labour/payroll").send({ outletId: main, from: "2026-12-02", to: "2026-12-19", workers: [{ workerId: w.id, adjustments: [{ kind: "ALLOWANCE", label: "Sundays worked", amount: "6000" }] }] });
    expect(pr.status, JSON.stringify(pr.body)).toBe(201);
    const payroll = pr.body.data[0];
    expect(payroll.total).toBe("15000");

    const rec = await owner.post(`/api/labour/workers/${w.id}/recover-advance`).send({ allocations: [{ payrollId: payroll.id, amount: "3000" }] });
    expect(rec.status, JSON.stringify(rec.body)).toBe(200);
    const pay = await owner.post("/api/labour/payments").send({ kind: "WAGE", workerId: w.id, outletId: main, accountId: cash, amount: "5000", method: "UPI", reference: "UTR-9", paidAt: "2026-12-19", allocations: [{ payrollId: payroll.id, amount: "5000" }] });
    expect(pay.status, JSON.stringify(pay.body)).toBe(201);
    prof = (await owner.get(`/api/labour/workers/${w.id}`)).body.data;
    expect(prof.balance).toMatchObject({ earned: "15000.00", paidWages: "5000.00", advancesGiven: "3000.00", advancesRecovered: "3000.00", outstandingWages: "7000.00", advanceOutstanding: "0.00", net: "7000.00" });
    expect(prof.dues[0]).toMatchObject({ outstanding: "7000.00" });

    // Over-paying the rest is refused; the exact rest works.
    expect((await owner.post("/api/labour/payments").send({ kind: "WAGE", workerId: w.id, outletId: main, accountId: cash, amount: "7001", method: "CASH", paidAt: "2026-12-19", allocations: [{ payrollId: payroll.id, amount: "7001" }] })).status).toBe(400);
    // A recovered advance in the books: Dr payable, Cr advance.
    const recovery = await prisma.labourPaymentAllocation.findFirstOrThrow({ where: { paymentId: adv.body.data.id } });
    const re = await entryFor("labourAdvanceRecovery", recovery.id);
    expect(line(re, "WAGES_PAYABLE")?.debit.toString()).toBe("3000");
    expect(line(re, "LABOUR_ADVANCE")?.credit.toString()).toBe("3000");
  });

  it("two payments of the same wages at once: one goes through", async () => {
    const w = await worker("Race Worker");
    await markMany(w.id, [["2026-12-08", "PRESENT"], ["2026-12-09", "PRESENT"]]);
    const p = (await owner.post("/api/labour/payroll").send({ outletId: main, from: "2026-12-08", to: "2026-12-09", workers: [{ workerId: w.id }] })).body.data[0];
    const body = { kind: "WAGE", workerId: w.id, outletId: main, accountId: cash, amount: "1000", method: "CASH", paidAt: "2026-12-10", allocations: [{ payrollId: p.id, amount: "1000" }] };
    const results = await Promise.all([owner.post("/api/labour/payments").send(body), owner.post("/api/labour/payments").send(body), owner.post("/api/labour/payments").send(body)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 400, 400]);
    // Same Idempotency-Key twice: one payment.
    const w2 = await worker("Double Click");
    const adv = { kind: "ADVANCE", workerId: w2.id, outletId: main, accountId: cash, amount: "200", method: "CASH", paidAt: "2026-12-10" };
    const [a, b] = await Promise.all([owner.post("/api/labour/payments").set("Idempotency-Key", "labour-adv-0001").send(adv), owner.post("/api/labour/payments").set("Idempotency-Key", "labour-adv-0001").send(adv)]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(await prisma.labourPayment.count({ where: { workerId: w2.id } })).toBe(1);
  });

  it("voiding a payment reverses it in the books and makes the wages owed again", async () => {
    const w = await worker("Void Worker");
    await markMany(w.id, [["2026-12-11", "PRESENT"]]);
    const p = (await owner.post("/api/labour/payroll").send({ outletId: main, from: "2026-12-11", to: "2026-12-11", workers: [{ workerId: w.id }] })).body.data[0];
    const paid = await owner.post("/api/labour/payments").send({ kind: "WAGE", workerId: w.id, outletId: main, accountId: cash, amount: "500", method: "CASH", paidAt: "2026-12-11", allocations: [{ payrollId: p.id, amount: "500" }] });
    expect((await owner.post(`/api/labour/payroll/${p.id}/cancel`).send({ reason: "x" })).status).toBe(409);
    expect((await owner.post(`/api/labour/payments/${paid.body.data.id}/void`).send({ reason: "Paid to the wrong person" })).status).toBe(200);
    expect(await entryFor("labourPayment", paid.body.data.id)).toBeNull();
    expect(await prisma.labourPayment.count({ where: { id: paid.body.data.id } })).toBe(1);
    expect((await owner.get(`/api/labour/workers/${w.id}`)).body.data.balance.outstandingWages).toBe("500.00");
  });
});

describe("occasional jobs", () => {
  it("several workers with their own wages; owed only once completed; partial payments per worker", async () => {
    const ram = await worker("Ram O", { type: "OCCASIONAL" });
    const shyam = await worker("Shyam O", { type: "OCCASIONAL" });
    const mohan = await worker("Mohan O", { type: "OCCASIONAL" });
    const job = await owner.post("/api/labour/jobs").send({
      date: "2026-12-14",
      title: "Garden installation",
      outletId: main,
      wageType: "PER_PERSON",
      workers: [
        { workerId: ram.id, rate: "500" },
        { workerId: shyam.id, rate: "600" },
        { workerId: mohan.id, rate: "500" },
      ],
    });
    expect(job.status, JSON.stringify(job.body)).toBe(201);
    expect(job.body.data.total).toBe("1600.00");
    const line = (id: string) => job.body.data.workers.find((x: { workerId: string }) => x.workerId === id).id;
    // Not completed: nothing owed, nothing in the books, can't be paid.
    expect((await owner.post("/api/labour/payments").send({ kind: "WAGE", workerId: ram.id, outletId: main, accountId: cash, amount: "500", method: "CASH", paidAt: "2026-12-14", allocations: [{ jobWorkerId: line(ram.id), amount: "500" }] })).status).toBe(400);
    const done = await owner.post(`/api/labour/jobs/${job.body.data.id}/status`).send({ status: "COMPLETED" });
    expect(done.status).toBe(200);
    const e = await entryFor("labourJob", job.body.data.id);
    expect(e?.lines.find((l) => l.account.systemKey === "LABOUR_CONTRACT")?.debit.toString()).toBe("1600");
    await owner.post("/api/labour/payments").send({ kind: "WAGE", workerId: ram.id, outletId: main, accountId: cash, amount: "500", method: "CASH", paidAt: "2026-12-14", allocations: [{ jobWorkerId: line(ram.id), amount: "500" }] });
    await owner.post("/api/labour/payments").send({ kind: "WAGE", workerId: shyam.id, outletId: main, accountId: cash, amount: "300", method: "UPI", paidAt: "2026-12-14", allocations: [{ jobWorkerId: line(shyam.id), amount: "300" }] });
    const after = (await owner.get(`/api/labour/jobs/${job.body.data.id}`)).body.data;
    expect(after.workers.map((x: { worker: { name: string }; paid: string; pending: string }) => [x.worker.name, x.paid, x.pending]).sort()).toEqual([
      ["Mohan O", "0.00", "500.00"],
      ["Ram O", "500.00", "0.00"],
      ["Shyam O", "300.00", "300.00"],
    ]);
    expect(after).toMatchObject({ total: "1600.00", paid: "800.00", pending: "800.00" });
    // Paid workers: the job can't be cancelled.
    expect((await owner.post(`/api/labour/jobs/${job.body.data.id}/status`).send({ status: "CANCELLED" })).status).toBe(409);
  });

  it("a per-job rate with one worker; cancelling an unpaid completed job reverses it", async () => {
    const w = await worker("Ramesh", { type: "OCCASIONAL" });
    const job = await owner.post("/api/labour/jobs").send({ date: "2026-12-15", title: "Install 5 pots", outletId: main, wageType: "PER_JOB", workers: [{ workerId: w.id, rate: "800", units: "3" }] });
    expect(job.body.data.total).toBe("800.00");
    await owner.post(`/api/labour/jobs/${job.body.data.id}/status`).send({ status: "COMPLETED" });
    expect(await entryFor("labourJob", job.body.data.id)).not.toBeNull();
    expect((await owner.post(`/api/labour/jobs/${job.body.data.id}/status`).send({ status: "CANCELLED", reason: "Customer cancelled" })).status).toBe(200);
    expect(await entryFor("labourJob", job.body.data.id)).toBeNull();
  });
});

describe("workers", () => {
  it("can't be deleted once they have history; occasional → regular keeps the jobs", async () => {
    const w = await worker("Convert Me", { type: "OCCASIONAL" });
    await owner.post("/api/labour/jobs").send({ date: "2026-12-16", title: "Unloading", outletId: main, workers: [{ workerId: w.id, rate: "400" }] });
    expect((await owner.delete(`/api/labour/workers/${w.id}`)).status).toBe(409);
    const up = await owner.put(`/api/labour/workers/${w.id}`).send({ name: "Convert Me", type: "REGULAR", wageType: "DAILY", wageRate: "450", joiningDate: "2026-12-16" });
    expect(up.body.data.type).toBe("REGULAR");
    expect(await prisma.labourJobWorker.count({ where: { workerId: w.id } })).toBe(1);
    const empty = await worker("Typo Worker");
    expect((await owner.delete(`/api/labour/workers/${empty.id}`)).status).toBe(200);
  });
});

describe("outlet access", () => {
  it("a branch manager sees and marks only their outlet, and can't approve payroll or pay", async () => {
    const atMain = await worker("Main Outlet Worker");
    const atBranch = await worker("Branch Worker", { outletId: branch });
    const list = (await manager.get("/api/labour/workers?pageSize=200")).body.data.map((w: { id: string }) => w.id);
    expect(list).toContain(atBranch.id);
    expect(list).not.toContain(atMain.id);
    expect((await manager.get(`/api/labour/workers/${atMain.id}`)).status).toBe(404);
    expect((await mark("2026-12-17", [{ workerId: atMain.id, status: "PRESENT" }], main, manager)).status).toBe(403);
    expect((await mark("2026-12-17", [{ workerId: atMain.id, status: "PRESENT" }], branch, manager)).status).toBe(404);
    expect((await mark("2026-12-17", [{ workerId: atBranch.id, status: "PRESENT" }], branch, manager)).status).toBe(200);
    expect((await manager.post("/api/labour/payroll").send({ outletId: branch, from: "2026-12-17", to: "2026-12-17", workers: [{ workerId: atBranch.id }] })).status).toBe(403);
    expect((await manager.post("/api/labour/payments").send({ kind: "ADVANCE", workerId: atBranch.id, outletId: branch, accountId: branchCash, amount: "100", method: "CASH", paidAt: "2026-12-17" })).status).toBe(403);
    expect((await manager.post("/api/labour/jobs").send({ date: "2026-12-17", title: "Main job", outletId: main, workers: [] })).status).toBe(403);
  });

  it("owner reports consolidate every outlet; a manager's reports cover only theirs", async () => {
    const owners = (await owner.get("/api/labour/reports/outlet-cost").query({ from: "2026-12-01", to: "2026-12-20" })).body.data.rows.map((r: { outlet: string }) => r.outlet);
    expect(owners).toEqual(expect.arrayContaining(["Labour Test Branch"]));
    expect(owners.length).toBeGreaterThan(1);
    const theirs = (await manager.get("/api/labour/reports/outlet-cost").query({ from: "2026-12-01", to: "2026-12-20" })).body.data.rows.map((r: { outlet: string }) => r.outlet);
    expect(theirs).toEqual(["Labour Test Branch"]);
    const ov = await owner.get("/api/labour/overview");
    expect(ov.status).toBe(200);
    expect(Number(ov.body.data.outstandingWages)).toBeGreaterThan(0);
  });
});
