import type { Prisma } from "@prisma/client";
import {
  attendanceWage,
  computePayroll,
  D,
  dec,
  formatDisplayDate,
  formatINR,
  jobWorkerAmount,
  money,
  workerBalance,
  type AttendanceStatus,
  type LabourRules,
  type PayrollAdjustment,
} from "@organo/shared";
import type { z } from "zod";
import type {
  advanceRecoveryInput,
  attendanceSaveInput,
  labourJobInput,
  labourPaymentInput,
  labourRulesInput,
  labourWorkerInput,
  payrollApproveInput,
} from "@organo/shared";
import { audit } from "../../lib/audit";
import { ApiError } from "../../lib/http";
import { assertActive, type OutletScope } from "../../lib/outlets";
import { prisma, type Tx } from "../../lib/prisma";
import { fromDbDate, reserveVoucherNumber, toDbDate } from "../accounting/engine";
import { istDate, syncAdvanceRecoveryPosting, syncLabourJobPosting, syncLabourPaymentPosting, syncPayrollPosting } from "../accounting/posting";

type Db = Tx | typeof prisma;
const todayIst = () => istDate(new Date());
const inScope = (scope: OutletScope) => (scope ? { outletId: { in: scope } } : {});
const can = (scope: OutletScope, outletId: string) => !scope || scope.includes(outletId);

// ─── Rules ───────────────────────────────────────────────────────────────────

export async function getRules(db: Db = prisma): Promise<LabourRules> {
  const s = await db.labourSettings.upsert({ where: { id: "default" }, update: {}, create: { id: "default" } });
  return {
    standardHours: s.standardHours.toString(),
    halfDayMultiplier: s.halfDayMultiplier.toString(),
    overtimeMultiplier: s.overtimeMultiplier.toString(),
    weeklyOffPaid: s.weeklyOffPaid,
    holidayPaid: s.holidayPaid,
  };
}

export async function updateRules(input: z.output<typeof labourRulesInput>, userId?: string | null) {
  return prisma.$transaction(async (tx) => {
    const before = await getRules(tx);
    await tx.labourSettings.update({ where: { id: "default" }, data: input });
    // Only days marked from now on use the new rules; saved days keep theirs.
    await audit(tx, { action: "labour.rules.updated", entityType: "labourSettings", entityId: "default", before: before as unknown as Prisma.InputJsonValue, after: input, userId });
    return getRules(tx);
  });
}

// ─── Workers ─────────────────────────────────────────────────────────────────

async function nextWorkerCode(tx: Tx): Promise<string> {
  const rows = await tx.$queryRaw<Array<{ lastValue: number }>>`
    INSERT INTO "VoucherSequence" ("series", "fyStart", "lastValue", "updatedAt")
    VALUES ('LABOUR_WORKER', 0, 1, NOW())
    ON CONFLICT ("series", "fyStart") DO UPDATE SET "lastValue" = "VoucherSequence"."lastValue" + 1, "updatedAt" = NOW()
    RETURNING "lastValue"`;
  return `W-${String(rows[0]!.lastValue).padStart(4, "0")}`;
}

const workerData = (i: z.output<typeof labourWorkerInput>) => ({
  name: i.name,
  phone: i.phone,
  address: i.address,
  type: i.type,
  designation: i.designation,
  joiningDate: i.joiningDate ? toDbDate(i.joiningDate) : null,
  photoUrl: i.photoUrl,
  wageType: i.wageType,
  wageRate: i.wageRate,
  payFrequency: i.type === "OCCASIONAL" && i.payFrequency === "MONTHLY" ? "PER_JOB" : i.payFrequency,
  notes: i.notes,
});

export async function createWorker(input: z.output<typeof labourWorkerInput>, outletId: string, userId?: string | null) {
  return prisma.$transaction(async (tx) => {
    const code = await nextWorkerCode(tx);
    const w = await tx.labourWorker.create({ data: { ...workerData(input), code, outletId } });
    await audit(tx, { action: "labour.worker.created", entityType: "labourWorker", entityId: w.id, outletId, after: { code, name: w.name, type: w.type, wageType: w.wageType, wageRate: input.wageRate }, userId });
    return w;
  });
}

/**
 * Edits a worker. A new wage applies from now on (saved days and payrolls keep
 * theirs). A new home outlet moves only the future register; past days keep
 * their outlet. Occasional → regular keeps every job and payment.
 */
export async function updateWorker(id: string, input: z.output<typeof labourWorkerInput>, outletId: string | null, userId?: string | null) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.labourWorker.findUnique({ where: { id } });
    if (!before) throw ApiError.notFound("Worker");
    const w = await tx.labourWorker.update({ where: { id }, data: { ...workerData(input), ...(outletId ? { outletId } : {}) } });
    await audit(tx, {
      action: "labour.worker.updated",
      entityType: "labourWorker",
      entityId: id,
      outletId: w.outletId,
      before: { type: before.type, wageType: before.wageType, wageRate: before.wageRate.toString(), outletId: before.outletId, name: before.name },
      after: { type: w.type, wageType: w.wageType, wageRate: w.wageRate.toString(), outletId: w.outletId, name: w.name },
      userId,
    });
    return w;
  });
}

export async function setWorkerActive(id: string, active: boolean, userId?: string | null) {
  return prisma.$transaction(async (tx) => {
    const w = await tx.labourWorker.update({ where: { id }, data: { active } });
    await audit(tx, { action: active ? "labour.worker.reactivated" : "labour.worker.deactivated", entityType: "labourWorker", entityId: id, outletId: w.outletId, after: { active }, userId });
    return w;
  });
}

/** Only a worker with no history at all can be deleted; anyone else is deactivated. */
export async function deleteWorker(id: string, userId?: string | null) {
  return prisma.$transaction(async (tx) => {
    const w = await tx.labourWorker.findUnique({ where: { id }, include: { _count: { select: { attendance: true, jobs: true, payrolls: true, payments: true } } } });
    if (!w) throw ApiError.notFound("Worker");
    const c = w._count;
    if (c.attendance + c.jobs + c.payrolls + c.payments > 0) throw ApiError.conflict(`${w.name} has attendance, jobs or payments. Deactivate instead, so the history stays.`);
    await tx.labourWorker.delete({ where: { id } });
    await audit(tx, { action: "labour.worker.deleted", entityType: "labourWorker", entityId: id, outletId: w.outletId, before: { code: w.code, name: w.name }, userId });
  });
}

/** Earned, paid, advanced and recovered per worker (all outlets: it's their whole account). */
export async function balancesFor(workerIds: string[], db: Db = prisma) {
  const out = new Map<string, { earned: string; paidWages: string; advancesGiven: string; advancesRecovered: string; outstandingWages: string; advanceOutstanding: string; net: string }>();
  if (!workerIds.length) return out;
  const [payrolls, jobs, payments, allocs] = await Promise.all([
    db.labourPayroll.groupBy({ by: ["workerId"], where: { workerId: { in: workerIds }, status: "APPROVED" }, _sum: { total: true } }),
    db.labourJobWorker.groupBy({ by: ["workerId"], where: { workerId: { in: workerIds }, job: { status: "COMPLETED" } }, _sum: { amount: true } }),
    db.labourPayment.groupBy({ by: ["workerId", "kind"], where: { workerId: { in: workerIds }, voidedAt: null }, _sum: { amount: true } }),
    db.$queryRaw<Array<{ workerId: string; kind: string; amount: Prisma.Decimal }>>`
      SELECT p."workerId", p."kind"::text AS kind, SUM(a."amount") AS amount
      FROM "LabourPaymentAllocation" a JOIN "LabourPayment" p ON p."id" = a."paymentId"
      WHERE p."voidedAt" IS NULL AND p."workerId" = ANY(${workerIds})
      GROUP BY p."workerId", p."kind"`,
  ]);
  for (const id of workerIds) {
    const earned = dec(payrolls.find((p) => p.workerId === id)?._sum.total?.toString()).plus(dec(jobs.find((j) => j.workerId === id)?._sum.amount?.toString()));
    const paidWages = dec(allocs.find((a) => a.workerId === id && a.kind === "WAGE")?.amount?.toString());
    const advancesGiven = dec(payments.find((p) => p.workerId === id && p.kind === "ADVANCE")?._sum.amount?.toString());
    const advancesRecovered = dec(allocs.find((a) => a.workerId === id && a.kind === "ADVANCE")?.amount?.toString());
    out.set(id, {
      earned: earned.toFixed(2),
      paidWages: paidWages.toFixed(2),
      advancesGiven: advancesGiven.toFixed(2),
      advancesRecovered: advancesRecovered.toFixed(2),
      ...workerBalance({ earned, paidWages, advancesGiven, advancesRecovered }),
    });
  }
  return out;
}

export async function listWorkers(q: { q?: string; type?: "REGULAR" | "OCCASIONAL"; active: "true" | "false" | "all"; page: number; pageSize: number }, scope: OutletScope) {
  const where: Prisma.LabourWorkerWhereInput = {
    ...inScope(scope),
    ...(q.type ? { type: q.type } : {}),
    ...(q.active === "all" ? {} : { active: q.active === "true" }),
    ...(q.q ? { OR: [{ name: { contains: q.q, mode: "insensitive" } }, { code: { contains: q.q, mode: "insensitive" } }, { phone: { contains: q.q.replace(/\D/g, "") || q.q } }, { designation: { contains: q.q, mode: "insensitive" } }] } : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.labourWorker.count({ where }),
    prisma.labourWorker.findMany({ where, orderBy: [{ active: "desc" }, { name: "asc" }], skip: (q.page - 1) * q.pageSize, take: q.pageSize, include: { outlet: { select: { id: true, name: true } } } }),
  ]);
  const bal = await balancesFor(rows.map((r) => r.id));
  return { total, rows: rows.map((r) => ({ ...r, balance: bal.get(r.id)! })) };
}

export async function getWorker(id: string) {
  const w = await prisma.labourWorker.findUnique({ where: { id }, include: { outlet: { select: { id: true, name: true } } } });
  if (!w) throw ApiError.notFound("Worker");
  const [bal, dues, advances, notInPayroll] = await Promise.all([balancesFor([id]), openDues(id), openAdvances(id), unpaidAttendance(id)]);
  return { ...w, balance: bal.get(id)!, dues, advances, notInPayroll };
}

/** Attendance days already worked but not yet in an approved payroll (an estimate, not yet owed). */
async function unpaidAttendance(workerId: string) {
  const r = await prisma.labourAttendance.aggregate({ where: { workerId, payrollId: null }, _sum: { wageAmount: true }, _count: true, _min: { date: true }, _max: { date: true } });
  return { days: r._count, amount: (r._sum.wageAmount ?? 0).toString(), from: r._min.date ? fromDbDate(r._min.date) : null, to: r._max.date ? fromDbDate(r._max.date) : null };
}

// ─── What is owed: payrolls and job lines ────────────────────────────────────

interface Due {
  kind: "payroll" | "job";
  id: string;
  number: string;
  label: string;
  date: string;
  outletId: string;
  amount: string;
  paid: string;
  outstanding: string;
}

/** Approved payrolls and completed job lines of a worker with money still owed (oldest first). */
export async function openDues(workerId: string, db: Db = prisma, includeSettled = false): Promise<Due[]> {
  const [payrolls, lines] = await Promise.all([
    db.labourPayroll.findMany({ where: { workerId, status: "APPROVED" }, include: { allocations: { where: { payment: { voidedAt: null } }, select: { amount: true } } }, orderBy: { periodTo: "asc" } }),
    db.labourJobWorker.findMany({ where: { workerId, job: { status: "COMPLETED" } }, include: { job: { select: { number: true, title: true, date: true, outletId: true } }, allocations: { where: { payment: { voidedAt: null } }, select: { amount: true } } }, orderBy: { job: { date: "asc" } } }),
  ]);
  const sum = (a: Array<{ amount: Prisma.Decimal }>) => a.reduce((s, x) => s.plus(dec(x.amount.toString())), new D(0));
  const dues: Due[] = [
    ...payrolls.map((p) => {
      const paid = sum(p.allocations);
      return { kind: "payroll" as const, id: p.id, number: p.number, label: `Wages ${formatDisplayDate(fromDbDate(p.periodFrom))} to ${formatDisplayDate(fromDbDate(p.periodTo))}`, date: fromDbDate(p.periodTo), outletId: p.outletId, amount: p.total.toFixed(2), paid: paid.toFixed(2), outstanding: dec(p.total.toString()).minus(paid).toFixed(2) };
    }),
    ...lines.map((l) => {
      const paid = sum(l.allocations);
      return { kind: "job" as const, id: l.id, number: l.job.number, label: l.job.title, date: fromDbDate(l.job.date), outletId: l.job.outletId, amount: l.amount.toFixed(2), paid: paid.toFixed(2), outstanding: dec(l.amount.toString()).minus(paid).toFixed(2) };
    }),
  ];
  return dues.filter((d) => includeSettled || dec(d.outstanding).gt(0)).sort((a, b) => a.date.localeCompare(b.date));
}

/** Advances not yet fully recovered (oldest first). */
export async function openAdvances(workerId: string, db: Db = prisma) {
  const adv = await db.labourPayment.findMany({ where: { workerId, kind: "ADVANCE", voidedAt: null }, include: { allocations: { select: { amount: true } } }, orderBy: [{ paidAt: "asc" }, { createdAt: "asc" }] });
  return adv
    .map((a) => {
      const recovered = a.allocations.reduce((s, x) => s.plus(dec(x.amount.toString())), new D(0));
      return { id: a.id, number: a.number, date: fromDbDate(a.paidAt), amount: a.amount.toFixed(2), recovered: recovered.toFixed(2), outstanding: dec(a.amount.toString()).minus(recovered).toFixed(2) };
    })
    .filter((a) => dec(a.outstanding).gt(0));
}

// ─── Attendance ──────────────────────────────────────────────────────────────

/** The register for one outlet and day: active regular workers of the outlet, plus anyone already marked there. */
export async function attendanceRegister(date: string, outletId: string) {
  const day = toDbDate(date);
  const [workers, marked, rules] = await Promise.all([
    prisma.labourWorker.findMany({
      where: { type: "REGULAR", active: true, outletId, OR: [{ joiningDate: null }, { joiningDate: { lte: day } }] },
      orderBy: { name: "asc" },
    }),
    prisma.labourAttendance.findMany({ where: { date: day, OR: [{ outletId }, { worker: { outletId, type: "REGULAR", active: true } }] }, include: { worker: true, outlet: { select: { id: true, name: true } }, payroll: { select: { number: true } } } }),
    getRules(),
  ]);
  const byWorker = new Map(marked.map((m) => [m.workerId, m]));
  const list = [...workers];
  for (const m of marked) if (!list.some((w) => w.id === m.workerId)) list.push(m.worker);
  const rows = list.map((w) => {
    const a = byWorker.get(w.id) ?? null;
    return {
      worker: { id: w.id, code: w.code, name: w.name, designation: w.designation, wageType: w.wageType, wageRate: w.wageRate.toString(), active: w.active },
      // What a full day earns at today's wage (shown before the day is saved).
      dayRate: attendanceWage({ status: "PRESENT", date, wageType: w.wageType, wageRate: w.wageRate.toString() }, rules).dayRate,
      attendance: a && {
        id: a.id,
        status: a.status,
        inTime: a.inTime,
        outTime: a.outTime,
        overtimeHours: a.overtimeHours.toString(),
        overtimeAmount: a.overtimeAmount.toString(),
        wageAmount: a.wageAmount.toString(),
        dayRate: a.dayRate.toString(),
        remarks: a.remarks,
        outlet: a.outlet,
        locked: !!a.payrollId,
        payrollNumber: a.payroll?.number ?? null,
      },
    };
  });
  const counts = { total: rows.length, PRESENT: 0, ABSENT: 0, HALF_DAY: 0, PAID_LEAVE: 0, UNPAID_LEAVE: 0, WEEKLY_OFF: 0, HOLIDAY: 0, unmarked: 0 };
  for (const r of rows) {
    if (r.attendance) counts[r.attendance.status]++;
    else counts.unmarked++;
  }
  return { date, outletId, rules, counts, rows };
}

/**
 * Saves a day's marks. One record per worker per day. A changed day keeps the
 * wage rate it was first saved with and goes in the audit history; a day inside
 * an approved payroll can't be changed (cancel that payroll first).
 */
export async function saveAttendance(input: z.output<typeof attendanceSaveInput>, scope: OutletScope, userId?: string | null) {
  if (input.date > todayIst()) throw ApiError.badRequest("Attendance can't be marked for a future date");
  return prisma.$transaction(
    async (tx) => {
      const outlet = await tx.outlet.findUnique({ where: { id: input.outletId } });
      if (!outlet) throw ApiError.badRequest("That outlet doesn't exist");
      assertActive(outlet);
      const rules = await getRules(tx);
      const day = toDbDate(input.date);
      const ids = input.entries.map((e) => e.workerId);
      if (new Set(ids).size !== ids.length) throw ApiError.badRequest("A worker appears twice in this register");
      // Lock the workers' rows: two people saving the same register at once queue here.
      await tx.$queryRaw`SELECT "id" FROM "LabourWorker" WHERE "id" = ANY(${ids}) ORDER BY "id" FOR UPDATE`;
      const [workers, existing] = await Promise.all([
        tx.labourWorker.findMany({ where: { id: { in: ids } } }),
        tx.labourAttendance.findMany({ where: { workerId: { in: ids }, date: day }, include: { payroll: { select: { number: true } } } }),
      ]);
      let created = 0;
      let changed = 0;
      for (const e of input.entries) {
        const w = workers.find((x) => x.id === e.workerId);
        if (!w || !can(scope, w.outletId)) throw ApiError.notFound("Worker");
        if (w.type !== "REGULAR") throw ApiError.badRequest(`${w.name} is occasional labour: record their work as a job`);
        if (w.joiningDate && fromDbDate(w.joiningDate) > input.date) throw ApiError.badRequest(`${w.name} joined on ${fromDbDate(w.joiningDate)}`);
        const prior = existing.find((x) => x.workerId === w.id);
        if (!prior && !w.active) throw ApiError.badRequest(`${w.name} is inactive`);
        if (prior?.payrollId) throw ApiError.conflict(`${w.name}'s ${input.date} is in approved payroll ${prior.payroll?.number}. Cancel that payroll to correct it, or add an adjustment to the next one.`);
        if (prior && prior.outletId !== input.outletId && !can(scope, prior.outletId)) throw ApiError.notFound("Attendance");
        // A correction keeps the day's original rate; a new day takes today's wage.
        const wage = prior
          ? attendanceWage({ status: e.status, date: input.date, wageType: "DAILY", wageRate: prior.dayRate.toString(), overtimeHours: e.overtimeHours }, rules)
          : attendanceWage({ status: e.status, date: input.date, wageType: w.wageType, wageRate: w.wageRate.toString(), overtimeHours: e.overtimeHours }, rules);
        const data = {
          outletId: input.outletId,
          status: e.status,
          inTime: e.inTime,
          outTime: e.outTime,
          overtimeHours: e.status === "PRESENT" || e.status === "HALF_DAY" ? (e.overtimeHours ?? "0") : "0",
          dayRate: wage.dayRate,
          dayFactor: wage.dayFactor,
          overtimeAmount: wage.overtimeAmount,
          wageAmount: wage.wageAmount,
          remarks: e.remarks,
          markedById: userId ?? null,
        };
        if (!prior) {
          await tx.labourAttendance.create({ data: { ...data, workerId: w.id, date: day } });
          created++;
          continue;
        }
        const same =
          prior.status === data.status &&
          prior.outletId === data.outletId &&
          (prior.inTime ?? null) === data.inTime &&
          (prior.outTime ?? null) === data.outTime &&
          dec(prior.overtimeHours.toString()).eq(dec(data.overtimeHours)) &&
          (prior.remarks ?? null) === data.remarks;
        if (same) continue;
        await tx.labourAttendance.update({ where: { id: prior.id }, data });
        await audit(tx, {
          action: "labour.attendance.corrected",
          entityType: "labourAttendance",
          entityId: prior.id,
          outletId: input.outletId,
          before: { workerId: w.id, date: input.date, status: prior.status, outletId: prior.outletId, overtimeHours: prior.overtimeHours.toString(), wageAmount: prior.wageAmount.toString(), remarks: prior.remarks },
          after: { workerId: w.id, date: input.date, status: data.status, outletId: data.outletId, overtimeHours: data.overtimeHours, wageAmount: data.wageAmount, remarks: data.remarks, reason: input.reason },
          userId,
        });
        changed++;
      }
      return { created, changed };
    },
    { timeout: 30_000 },
  );
}

/** Removes a day's mark (back to "not marked"), unless an approved payroll includes it. */
export async function clearAttendance(id: string, scope: OutletScope, reason: string | null, userId?: string | null) {
  return prisma.$transaction(async (tx) => {
    const a = await tx.labourAttendance.findUnique({ where: { id }, include: { payroll: { select: { number: true } } } });
    if (!a || !can(scope, a.outletId)) throw ApiError.notFound("Attendance");
    if (a.payrollId) throw ApiError.conflict(`This day is in approved payroll ${a.payroll?.number}`);
    await tx.labourAttendance.delete({ where: { id } });
    await audit(tx, { action: "labour.attendance.cleared", entityType: "labourAttendance", entityId: id, outletId: a.outletId, before: { workerId: a.workerId, date: fromDbDate(a.date), status: a.status, wageAmount: a.wageAmount.toString() }, after: { reason }, userId });
  });
}

export async function workerAttendance(workerId: string, from: string, to: string) {
  const rows = await prisma.labourAttendance.findMany({ where: { workerId, date: { gte: toDbDate(from), lte: toDbDate(to) } }, include: { outlet: { select: { name: true } }, payroll: { select: { number: true } } }, orderBy: { date: "desc" } });
  return rows.map((a) => ({ ...a, date: fromDbDate(a.date) }));
}

// ─── Occasional jobs ─────────────────────────────────────────────────────────

const jobInclude = {
  outlet: { select: { id: true, name: true } },
  customer: { select: { id: true, name: true } },
  document: { select: { id: true, number: true, type: true } },
  workers: {
    include: {
      worker: { select: { id: true, code: true, name: true, phone: true } },
      allocations: { where: { payment: { voidedAt: null } }, include: { payment: { select: { id: true, number: true, kind: true, paidAt: true, method: true } } } },
    },
  },
} satisfies Prisma.LabourJobInclude;

type JobWithWorkers = Prisma.LabourJobGetPayload<{ include: typeof jobInclude }>;

export function presentJob(j: JobWithWorkers) {
  let total = new D(0);
  let paid = new D(0);
  const workers = j.workers.map((w) => {
    const p = w.allocations.reduce((s, a) => s.plus(dec(a.amount.toString())), new D(0));
    total = total.plus(dec(w.amount.toString()));
    paid = paid.plus(p);
    const pending = dec(w.amount.toString()).minus(p);
    return { ...w, paid: p.toFixed(2), pending: pending.toFixed(2), paymentStatus: p.isZero() ? "UNPAID" : pending.lte(0) ? "PAID" : "PARTLY_PAID" };
  });
  return { ...j, date: fromDbDate(j.date), workers, workerCount: workers.length, total: total.toFixed(2), paid: paid.toFixed(2), pending: total.minus(paid).toFixed(2), cost: total.plus(dec(j.extraExpenses.toString())).toFixed(2) };
}

async function checkJobLinks(tx: Tx, input: z.output<typeof labourJobInput>, scope: OutletScope) {
  if (input.customerId && !(await tx.customer.findUnique({ where: { id: input.customerId }, select: { id: true } }))) throw ApiError.badRequest("Customer not found");
  if (input.documentId) {
    const d = await tx.document.findUnique({ where: { id: input.documentId }, select: { customerId: true, outletId: true } });
    if (!d || !can(scope, d.outletId)) throw ApiError.badRequest("Invoice not found");
    if (input.customerId && d.customerId !== input.customerId) throw ApiError.badRequest("That invoice belongs to another customer");
  }
  const workers = await tx.labourWorker.findMany({ where: { id: { in: input.workers.map((w) => w.workerId) } } });
  for (const w of input.workers) {
    const found = workers.find((x) => x.id === w.workerId);
    if (!found) throw ApiError.badRequest("Worker not found");
    if (!found.active) throw ApiError.badRequest(`${found.name} is inactive`);
  }
}

const jobWorkerRows = (input: z.output<typeof labourJobInput>) =>
  input.workers.map((w) => ({ workerId: w.workerId, rate: w.rate, units: input.wageType === "PER_JOB" ? "1" : w.units, amount: jobWorkerAmount(w.rate, input.wageType === "PER_JOB" ? "1" : w.units), remarks: w.remarks }));

export async function createJob(input: z.output<typeof labourJobInput>, outletId: string, scope: OutletScope, userId?: string | null) {
  return prisma.$transaction(async (tx) => {
    await checkJobLinks(tx, input, scope);
    const number = await reserveVoucherNumber(tx, "LJ", input.date);
    const j = await tx.labourJob.create({
      data: {
        number,
        date: toDbDate(input.date),
        title: input.title,
        description: input.description,
        outletId,
        customerId: input.customerId ?? (null as string | null),
        documentId: input.documentId ?? null,
        location: input.location,
        wageType: input.wageType,
        extraExpenses: input.extraExpenses,
        status: input.status,
        remarks: input.remarks,
        createdById: userId ?? null,
        workers: { create: jobWorkerRows(input) },
      },
    });
    await audit(tx, { action: "labour.job.created", entityType: "labourJob", entityId: j.id, outletId, after: { number, title: j.title, workers: input.workers.length }, userId });
    return presentJob(await tx.labourJob.findUniqueOrThrow({ where: { id: j.id }, include: jobInclude }));
  });
}

/** Edits a job until it is completed. A worker who has been paid on it can't be removed. */
export async function updateJob(id: string, input: z.output<typeof labourJobInput>, scope: OutletScope, userId?: string | null) {
  return prisma.$transaction(async (tx) => {
    const j = await tx.labourJob.findUnique({ where: { id }, include: { workers: { include: { allocations: true } } } });
    if (!j) throw ApiError.notFound("Job");
    if (j.status === "COMPLETED" || j.status === "CANCELLED") throw ApiError.conflict(`This job is ${j.status.toLowerCase()}. Reopen it to make changes.`);
    await checkJobLinks(tx, input, scope);
    const rows = jobWorkerRows(input);
    for (const old of j.workers) {
      if (old.allocations.length && !rows.some((r) => r.workerId === old.workerId)) throw ApiError.conflict("A worker who has been paid for this job can't be removed");
    }
    await tx.labourJobWorker.deleteMany({ where: { jobId: id, workerId: { notIn: rows.map((r) => r.workerId) } } });
    for (const r of rows) {
      await tx.labourJobWorker.upsert({ where: { jobId_workerId: { jobId: id, workerId: r.workerId } }, update: r, create: { ...r, jobId: id } });
    }
    await tx.labourJob.update({
      where: { id },
      data: { date: toDbDate(input.date), title: input.title, description: input.description, customerId: input.customerId ?? null, documentId: input.documentId ?? null, location: input.location, wageType: input.wageType, extraExpenses: input.extraExpenses, status: input.status, remarks: input.remarks },
    });
    await audit(tx, { action: "labour.job.updated", entityType: "labourJob", entityId: id, outletId: j.outletId, after: { title: input.title, workers: rows.map((r) => ({ workerId: r.workerId, amount: r.amount })) }, userId });
    return presentJob(await tx.labourJob.findUniqueOrThrow({ where: { id }, include: jobInclude }));
  });
}

/** Completed: each worker's amount is now owed (and expensed in the books). */
export async function setJobStatus(id: string, status: "COMPLETED" | "CANCELLED" | "IN_PROGRESS", reason: string | null, userId?: string | null) {
  return prisma.$transaction(async (tx) => {
    const j = await tx.labourJob.findUnique({ where: { id }, include: { workers: { include: { allocations: { where: { payment: { voidedAt: null } } } } } } });
    if (!j) throw ApiError.notFound("Job");
    const paid = j.workers.some((w) => w.allocations.length > 0);
    if (status === "COMPLETED") {
      if (j.status === "CANCELLED") throw ApiError.conflict("A cancelled job can't be completed");
      if (!j.workers.length) throw ApiError.badRequest("Add at least one worker before completing the job");
      if (j.workers.every((w) => dec(w.amount.toString()).isZero())) throw ApiError.badRequest("Enter what the workers are paid before completing the job");
    } else if (paid) {
      throw ApiError.conflict(status === "CANCELLED" ? "Workers have been paid for this job. Void those payments before cancelling it." : "Workers have been paid for this job, so it can't be reopened. Void those payments first.");
    }
    if (status === "CANCELLED" && j.status === "CANCELLED") return j;
    await tx.labourJob.update({ where: { id }, data: { status, completedAt: status === "COMPLETED" ? new Date() : null, cancelledAt: status === "CANCELLED" ? new Date() : null } });
    await syncLabourJobPosting(tx, id, userId);
    await audit(tx, { action: `labour.job.${status === "IN_PROGRESS" ? "reopened" : status.toLowerCase()}`, entityType: "labourJob", entityId: id, outletId: j.outletId, before: { status: j.status }, after: { status, reason }, userId });
    return presentJob(await tx.labourJob.findUniqueOrThrow({ where: { id }, include: jobInclude }));
  });
}

export async function listJobs(q: { from?: string; to?: string; status?: string; workerId?: string; customerId?: string; page: number; pageSize: number }, scope: OutletScope) {
  const where: Prisma.LabourJobWhereInput = {
    ...inScope(scope),
    ...(q.status ? { status: q.status as Prisma.EnumLabourJobStatusFilter["equals"] } : {}),
    ...(q.workerId ? { workers: { some: { workerId: q.workerId } } } : {}),
    ...(q.customerId ? { customerId: q.customerId } : {}),
    ...(q.from || q.to ? { date: { ...(q.from ? { gte: toDbDate(q.from) } : {}), ...(q.to ? { lte: toDbDate(q.to) } : {}) } } : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.labourJob.count({ where }),
    prisma.labourJob.findMany({ where, include: jobInclude, orderBy: [{ date: "desc" }, { number: "desc" }], skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
  ]);
  return { total, rows: rows.map(presentJob) };
}

export async function getJob(id: string) {
  const j = await prisma.labourJob.findUnique({ where: { id }, include: jobInclude });
  if (!j) throw ApiError.notFound("Job");
  return presentJob(j);
}

// ─── Payroll ─────────────────────────────────────────────────────────────────

function eachDay(from: string, to: string): string[] {
  const out: string[] = [];
  for (let d = toDbDate(from); fromDbDate(d) <= to; d = new Date(d.getTime() + 86_400_000)) out.push(fromDbDate(d));
  return out;
}

/**
 * What each regular worker of an outlet earned in a period, from their saved
 * days at that outlet (their own day rates). Days already in an approved
 * payroll are left out; an overlapping approved payroll is reported.
 */
export async function previewPayroll(outletId: string, from: string, to: string, workerIds?: string[]) {
  const span = toDbDate(from);
  const end = toDbDate(to);
  const days = await prisma.labourAttendance.findMany({
    where: { outletId, date: { gte: span, lte: end }, ...(workerIds?.length ? { workerId: { in: workerIds } } : {}) },
    orderBy: { date: "asc" },
  });
  const ids = [...new Set([...days.map((d) => d.workerId), ...(workerIds ?? [])])];
  const extra = workerIds?.length ? [] : (await prisma.labourWorker.findMany({ where: { outletId, type: "REGULAR", active: true }, select: { id: true } })).map((w) => w.id);
  const allIds = [...new Set([...ids, ...extra])];
  const [workers, overlaps] = await Promise.all([
    prisma.labourWorker.findMany({ where: { id: { in: allIds } }, orderBy: { name: "asc" } }),
    prisma.labourPayroll.findMany({ where: { workerId: { in: allIds }, outletId, status: "APPROVED", periodFrom: { lte: end }, periodTo: { gte: span } }, select: { workerId: true, number: true, periodFrom: true, periodTo: true } }),
  ]);
  const period = eachDay(from, to);
  return workers.map((w) => {
    const mine = days.filter((d) => d.workerId === w.id);
    const open = mine.filter((d) => !d.payrollId);
    const calc = computePayroll(open.map((d) => ({ date: fromDbDate(d.date), status: d.status as AttendanceStatus, dayRate: d.dayRate.toString(), dayFactor: d.dayFactor.toString(), overtimeAmount: d.overtimeAmount.toString(), overtimeHours: d.overtimeHours.toString() })));
    const joined = w.joiningDate ? fromDbDate(w.joiningDate) : null;
    const expected = period.filter((d) => (!joined || d >= joined) && d <= todayIst());
    const markedAnywhere = new Set(mine.map((d) => fromDbDate(d.date)));
    return {
      worker: { id: w.id, code: w.code, name: w.name, wageType: w.wageType, wageRate: w.wageRate.toString(), joiningDate: joined, active: w.active },
      calc,
      alreadyPaidDays: mine.length - open.length,
      unmarkedDays: expected.filter((d) => !markedAnywhere.has(d)).length,
      overlaps: overlaps.filter((o) => o.workerId === w.id).map((o) => ({ number: o.number, from: fromDbDate(o.periodFrom), to: fromDbDate(o.periodTo) })),
    };
  });
}

/**
 * Approves payroll for the listed workers: freezes each worker's days and
 * amounts, posts the wages, and locks those days. A worker can't have two
 * approved payrolls at one outlet covering the same dates.
 */
export async function approvePayroll(input: z.output<typeof payrollApproveInput>, userId?: string | null) {
  if (input.to > todayIst()) throw ApiError.badRequest("A payroll period can't end in the future");
  return prisma.$transaction(
    async (tx) => {
      const ids = input.workers.map((w) => w.workerId);
      if (new Set(ids).size !== ids.length) throw ApiError.badRequest("A worker appears twice");
      // Serialise per worker: two approvals of the same period can't both pass the overlap check.
      await tx.$queryRaw`SELECT "id" FROM "LabourWorker" WHERE "id" = ANY(${ids}) ORDER BY "id" FOR UPDATE`;
      const out = [];
      for (const entry of input.workers) {
        const w = await tx.labourWorker.findUnique({ where: { id: entry.workerId } });
        if (!w) throw ApiError.notFound("Worker");
        const overlap = await tx.labourPayroll.findFirst({ where: { workerId: w.id, outletId: input.outletId, status: "APPROVED", periodFrom: { lte: toDbDate(input.to) }, periodTo: { gte: toDbDate(input.from) } } });
        if (overlap) throw ApiError.conflict(`${w.name} already has payroll ${overlap.number} for ${fromDbDate(overlap.periodFrom)} to ${fromDbDate(overlap.periodTo)}`);
        const days = await tx.labourAttendance.findMany({ where: { workerId: w.id, outletId: input.outletId, payrollId: null, date: { gte: toDbDate(input.from), lte: toDbDate(input.to) } }, orderBy: { date: "asc" } });
        const adjustments: PayrollAdjustment[] = entry.adjustments;
        if (!days.length && !adjustments.length) throw ApiError.badRequest(`${w.name} has no attendance at this outlet in this period`);
        const calc = computePayroll(
          days.map((d) => ({ date: fromDbDate(d.date), status: d.status as AttendanceStatus, dayRate: d.dayRate.toString(), dayFactor: d.dayFactor.toString(), overtimeAmount: d.overtimeAmount.toString(), overtimeHours: d.overtimeHours.toString() })),
          adjustments,
        );
        const number = await reserveVoucherNumber(tx, "PR", input.to);
        const p = await tx.labourPayroll.create({
          data: {
            number,
            workerId: w.id,
            outletId: input.outletId,
            periodFrom: toDbDate(input.from),
            periodTo: toDbDate(input.to),
            basic: calc.basic,
            overtime: calc.overtime,
            allowances: calc.allowances,
            deductions: calc.deductions,
            total: calc.total,
            summary: { counts: calc.counts, daysMarked: calc.daysMarked, paidDays: calc.paidDays, overtimeHours: calc.overtimeHours, adjustments, wageType: w.wageType, wageRate: w.wageRate.toString() } as unknown as Prisma.InputJsonValue,
            approvedById: userId ?? null,
          },
        });
        if (days.length) await tx.labourAttendance.updateMany({ where: { id: { in: days.map((d) => d.id) }, payrollId: null }, data: { payrollId: p.id } });
        await syncPayrollPosting(tx, p.id, userId);
        await audit(tx, { action: "labour.payroll.approved", entityType: "labourPayroll", entityId: p.id, outletId: input.outletId, after: { number, workerId: w.id, from: input.from, to: input.to, total: calc.total, adjustments } as unknown as Prisma.InputJsonValue, userId });
        out.push(p);
      }
      return out;
    },
    { timeout: 60_000 },
  );
}

/**
 * The revision path: an approved payroll nobody has been paid against is
 * cancelled (with a reason), its days unlocked and its wages reversed in the
 * books. Correct the attendance, then approve again.
 */
export async function cancelPayroll(id: string, reason: string, userId?: string | null) {
  return prisma.$transaction(async (tx) => {
    const p = await tx.labourPayroll.findUnique({ where: { id }, include: { allocations: { where: { payment: { voidedAt: null } } } } });
    if (!p) throw ApiError.notFound("Payroll");
    if (p.status === "CANCELLED") throw ApiError.conflict("Already cancelled");
    if (p.allocations.length) throw ApiError.conflict("Wages have been paid against this payroll. Void those payments first, or correct it with an adjustment on the next payroll.");
    await tx.labourPayroll.update({ where: { id }, data: { status: "CANCELLED", cancelledAt: new Date(), cancelReason: reason } });
    await tx.labourAttendance.updateMany({ where: { payrollId: id }, data: { payrollId: null } });
    await syncPayrollPosting(tx, id, userId);
    await audit(tx, { action: "labour.payroll.cancelled", entityType: "labourPayroll", entityId: id, outletId: p.outletId, before: { status: "APPROVED", total: p.total.toString() }, after: { status: "CANCELLED", reason }, userId });
  });
}

const payrollInclude = {
  worker: { select: { id: true, code: true, name: true } },
  outlet: { select: { id: true, name: true } },
  allocations: { where: { payment: { voidedAt: null } }, include: { payment: { select: { id: true, number: true, kind: true, paidAt: true, method: true } } } },
} satisfies Prisma.LabourPayrollInclude;

function presentPayroll(p: Prisma.LabourPayrollGetPayload<{ include: typeof payrollInclude }>) {
  const paid = p.allocations.reduce((s, a) => s.plus(dec(a.amount.toString())), new D(0));
  return { ...p, periodFrom: fromDbDate(p.periodFrom), periodTo: fromDbDate(p.periodTo), paid: paid.toFixed(2), outstanding: p.status === "APPROVED" ? dec(p.total.toString()).minus(paid).toFixed(2) : "0.00" };
}

export async function listPayrolls(q: { from?: string; to?: string; workerId?: string; status?: string; page: number; pageSize: number }, scope: OutletScope) {
  const where: Prisma.LabourPayrollWhereInput = {
    ...inScope(scope),
    ...(q.workerId ? { workerId: q.workerId } : {}),
    ...(q.status ? { status: q.status as "APPROVED" | "CANCELLED" } : {}),
    ...(q.from ? { periodTo: { gte: toDbDate(q.from) } } : {}),
    ...(q.to ? { periodFrom: { lte: toDbDate(q.to) } } : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.labourPayroll.count({ where }),
    prisma.labourPayroll.findMany({ where, include: payrollInclude, orderBy: [{ periodTo: "desc" }, { number: "desc" }], skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
  ]);
  return { total, rows: rows.map(presentPayroll) };
}

export async function getPayroll(id: string) {
  const p = await prisma.labourPayroll.findUnique({ where: { id }, include: { ...payrollInclude, days: { orderBy: { date: "asc" } } } });
  if (!p) throw ApiError.notFound("Payroll");
  return { ...presentPayroll(p), days: p.days.map((d) => ({ ...d, date: fromDbDate(d.date) })) };
}

// ─── Payments and advances ───────────────────────────────────────────────────

async function assertMoneyAccount(tx: Tx, accountId: string, outletId: string) {
  const a = await tx.account.findUnique({ where: { id: accountId } });
  if (!a || (a.kind !== "BANK" && a.kind !== "CASH")) throw ApiError.badRequest("Choose a bank or cash account");
  if (!a.active) throw ApiError.badRequest(`${a.name} is inactive`);
  if (a.outletId && a.outletId !== outletId) throw ApiError.badRequest(`${a.name} belongs to another outlet`);
}

/** Checks each line is this worker's open wages, visible to the user, and not over-paid. */
async function checkAllocations(tx: Tx, workerId: string, allocations: Array<{ payrollId?: string | null; jobWorkerId?: string | null; amount: string }>, scope: OutletScope) {
  const dues = await openDues(workerId, tx);
  for (const a of allocations) {
    const due = dues.find((d) => (a.payrollId ? d.kind === "payroll" && d.id === a.payrollId : d.kind === "job" && d.id === a.jobWorkerId));
    if (!due) throw ApiError.badRequest("Those wages aren't owed to this worker (already paid, cancelled, or not approved/completed yet)");
    if (!can(scope, due.outletId)) throw ApiError.notFound(a.payrollId ? "Payroll" : "Job");
    if (dec(a.amount).gt(dec(due.outstanding))) throw ApiError.badRequest(`${formatINR(a.amount)} is more than the ${formatINR(due.outstanding)} still owed on ${due.number}`);
  }
}

export const paymentInclude = {
  worker: { select: { id: true, code: true, name: true } },
  outlet: { select: { id: true, name: true } },
  account: { select: { id: true, name: true, kind: true } },
  allocations: { include: { payroll: { select: { id: true, number: true, periodFrom: true, periodTo: true } }, jobWorker: { select: { id: true, job: { select: { id: true, number: true, title: true } } } } } },
} satisfies Prisma.LabourPaymentInclude;

export function paymentForKey(key: string | null) {
  return key ? prisma.labourPayment.findUnique({ where: { idempotencyKey: key }, include: paymentInclude }) : Promise.resolve(null);
}

/**
 * Wages (fully allocated to payrolls/jobs) or an advance. The worker's row is
 * locked so two payments at once can't both pay the same wages.
 */
export async function recordLabourPayment(input: z.output<typeof labourPaymentInput>, outletId: string, scope: OutletScope, opts: { userId?: string | null; idempotencyKey?: string | null } = {}) {
  if (input.paidAt > todayIst()) throw ApiError.badRequest("The payment date can't be in the future");
  return prisma.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "LabourWorker" WHERE "id" = ${input.workerId} FOR UPDATE`;
      const w = await tx.labourWorker.findUnique({ where: { id: input.workerId } });
      if (!w || !can(scope, w.outletId)) throw ApiError.notFound("Worker");
      await assertMoneyAccount(tx, input.accountId, outletId);
      if (input.kind === "WAGE") await checkAllocations(tx, w.id, input.allocations, scope);
      const number = await reserveVoucherNumber(tx, "LW", input.paidAt);
      const p = await tx.labourPayment.create({
        data: {
          number,
          idempotencyKey: opts.idempotencyKey ?? null,
          kind: input.kind,
          workerId: w.id,
          outletId,
          accountId: input.accountId,
          amount: input.amount,
          method: input.method,
          reference: input.reference,
          notes: input.notes,
          paidAt: toDbDate(input.paidAt),
          recordedById: opts.userId ?? null,
          allocations: { create: input.allocations.map((a) => ({ payrollId: a.payrollId ?? null, jobWorkerId: a.jobWorkerId ?? null, amount: a.amount })) },
        },
      });
      await syncLabourPaymentPosting(tx, p.id, opts.userId);
      await audit(tx, { action: input.kind === "ADVANCE" ? "labour.advance.paid" : "labour.wages.paid", entityType: "labourPayment", entityId: p.id, outletId, after: { number, workerId: w.id, amount: input.amount, method: input.method, allocations: input.allocations }, userId: opts.userId });
      return tx.labourPayment.findUniqueOrThrow({ where: { id: p.id }, include: paymentInclude });
    },
    { timeout: 30_000 },
  );
}

/** Recovers open advances (oldest first) against the worker's wages. No money moves. */
export async function recoverAdvance(workerId: string, input: z.output<typeof advanceRecoveryInput>, scope: OutletScope, userId?: string | null) {
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "LabourWorker" WHERE "id" = ${workerId} FOR UPDATE`;
    const w = await tx.labourWorker.findUnique({ where: { id: workerId } });
    if (!w || !can(scope, w.outletId)) throw ApiError.notFound("Worker");
    const keys = input.allocations.map((a) => a.payrollId ?? `job:${a.jobWorkerId}`);
    if (new Set(keys).size !== keys.length) throw ApiError.badRequest("The same wages appear twice");
    await checkAllocations(tx, workerId, input.allocations, scope);
    const advances = await openAdvances(workerId, tx);
    const available = advances.reduce((s, a) => s.plus(dec(a.outstanding)), new D(0));
    const wanted = input.allocations.reduce((s, a) => s.plus(dec(a.amount)), new D(0));
    if (wanted.gt(available)) throw ApiError.badRequest(`Only ${formatINR(available.toFixed(2))} of advances is still to be recovered`);
    const created: string[] = [];
    const queue = advances.map((a) => ({ id: a.id, left: dec(a.outstanding) }));
    for (const a of input.allocations) {
      let need = dec(a.amount);
      for (const adv of queue) {
        if (need.lte(0)) break;
        if (adv.left.lte(0)) continue;
        const take = D.min(need, adv.left);
        // Dated now (the app's clock): the recovery is booked on the day it happens.
        const row = await tx.labourPaymentAllocation.create({ data: { paymentId: adv.id, payrollId: a.payrollId ?? null, jobWorkerId: a.jobWorkerId ?? null, amount: money(take).toFixed(2), createdAt: new Date() } });
        created.push(row.id);
        adv.left = adv.left.minus(take);
        need = need.minus(take);
      }
    }
    for (const id of created) await syncAdvanceRecoveryPosting(tx, id, userId);
    await audit(tx, { action: "labour.advance.recovered", entityType: "labourWorker", entityId: workerId, outletId: w.outletId, after: { allocations: input.allocations, total: wanted.toFixed(2) } as unknown as Prisma.InputJsonValue, userId });
    return { recovered: wanted.toFixed(2), allocations: created.length };
  });
}

/** Voids a payment (never deletes it): its allocations stop counting and the books are reversed. */
export async function voidLabourPayment(id: string, reason: string, scope: OutletScope, userId?: string | null) {
  return prisma.$transaction(async (tx) => {
    const p = await tx.labourPayment.findUnique({ where: { id }, include: { allocations: true } });
    if (!p || !can(scope, p.outletId)) throw ApiError.notFound("Payment");
    if (p.voidedAt) throw ApiError.conflict("Already voided");
    await tx.labourPayment.update({ where: { id }, data: { voidedAt: new Date(), voidReason: reason } });
    await syncLabourPaymentPosting(tx, id, userId);
    if (p.kind === "ADVANCE") for (const a of p.allocations) await syncAdvanceRecoveryPosting(tx, a.id, userId);
    await audit(tx, { action: "labour.payment.voided", entityType: "labourPayment", entityId: id, outletId: p.outletId, before: { voided: false, amount: p.amount.toString() }, after: { voided: true, reason }, userId });
  });
}

export async function listLabourPayments(q: { from?: string; to?: string; workerId?: string; kind?: string; page: number; pageSize: number }, scope: OutletScope) {
  const where: Prisma.LabourPaymentWhereInput = {
    ...inScope(scope),
    ...(q.workerId ? { workerId: q.workerId } : {}),
    ...(q.kind ? { kind: q.kind as "WAGE" | "ADVANCE" } : {}),
    ...(q.from || q.to ? { paidAt: { ...(q.from ? { gte: toDbDate(q.from) } : {}), ...(q.to ? { lte: toDbDate(q.to) } : {}) } } : {}),
  };
  const [total, rows, sum] = await Promise.all([
    prisma.labourPayment.count({ where }),
    prisma.labourPayment.findMany({ where, include: paymentInclude, orderBy: [{ paidAt: "desc" }, { createdAt: "desc" }], skip: (q.page - 1) * q.pageSize, take: q.pageSize }),
    prisma.labourPayment.aggregate({ where: { ...where, voidedAt: null }, _sum: { amount: true } }),
  ]);
  return { total, sum: (sum._sum.amount ?? 0).toString(), rows: rows.map((p) => ({ ...p, paidAt: fromDbDate(p.paidAt) })) };
}

// ─── Overview ────────────────────────────────────────────────────────────────

export async function overview(scope: OutletScope) {
  const today = todayIst();
  const monthStart = `${today.slice(0, 8)}01`;
  const where = inScope(scope);
  const [regular, occasional, todayMarks, eligible, monthWages, monthJobs, payments, jobs, workerIds] = await Promise.all([
    prisma.labourWorker.count({ where: { ...where, type: "REGULAR", active: true } }),
    prisma.labourWorker.count({ where: { ...where, type: "OCCASIONAL", active: true } }),
    prisma.labourAttendance.groupBy({ by: ["status"], where: { ...where, date: toDbDate(today) }, _count: true }),
    prisma.labourWorker.findMany({ where: { ...where, type: "REGULAR", active: true, OR: [{ joiningDate: null }, { joiningDate: { lte: toDbDate(today) } }] }, select: { id: true } }),
    prisma.labourAttendance.aggregate({ where: { ...where, date: { gte: toDbDate(monthStart), lte: toDbDate(today) } }, _sum: { wageAmount: true } }),
    prisma.labourJobWorker.aggregate({ where: { job: { ...where, status: "COMPLETED", date: { gte: toDbDate(monthStart), lte: toDbDate(today) } } }, _sum: { amount: true } }),
    prisma.labourPayment.findMany({ where: { ...where, voidedAt: null }, include: paymentInclude, orderBy: [{ paidAt: "desc" }, { createdAt: "desc" }], take: 6 }),
    prisma.labourJob.findMany({ where, include: jobInclude, orderBy: [{ date: "desc" }, { number: "desc" }], take: 6 }),
    prisma.labourWorker.findMany({ where, select: { id: true } }),
  ]);
  const marked = await prisma.labourAttendance.count({ where: { date: toDbDate(today), workerId: { in: eligible.map((e) => e.id) } } });
  const bal = await balancesFor(workerIds.map((w) => w.id));
  let outstandingWages = new D(0);
  let advances = new D(0);
  for (const b of bal.values()) {
    outstandingWages = outstandingWages.plus(D.max(dec(b.outstandingWages), 0));
    advances = advances.plus(D.max(dec(b.advanceOutstanding), 0));
  }
  const count = (s: string) => todayMarks.find((m) => m.status === s)?._count ?? 0;
  return {
    today,
    workers: { regular, occasional },
    attendance: { present: count("PRESENT") + count("HALF_DAY"), absent: count("ABSENT") + count("UNPAID_LEAVE"), onLeaveOrOff: count("PAID_LEAVE") + count("WEEKLY_OFF") + count("HOLIDAY"), pending: Math.max(eligible.length - marked, 0) },
    month: { from: monthStart, attendanceWages: (monthWages._sum.wageAmount ?? 0).toString(), jobWages: (monthJobs._sum.amount ?? 0).toString() },
    outstandingWages: outstandingWages.toFixed(2),
    advancesOutstanding: advances.toFixed(2),
    recentPayments: payments.map((p) => ({ ...p, paidAt: fromDbDate(p.paidAt) })),
    recentJobs: jobs.map(presentJob),
  };
}

/** Change history of a worker and their attendance days (from the audit log). */
export async function workerActivity(workerId: string) {
  const dayIds = (await prisma.labourAttendance.findMany({ where: { workerId }, select: { id: true } })).map((d) => d.id);
  const rows = await prisma.auditLog.findMany({
    where: { OR: [{ entityType: "labourWorker", entityId: workerId }, { entityType: "labourAttendance", entityId: { in: dayIds } }, { entityType: "labourAttendance", before: { path: ["workerId"], equals: workerId } }] },
    orderBy: { createdAt: "desc" },
    take: 200,
    include: { user: { select: { name: true } } },
  });
  return rows;
}
