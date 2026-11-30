import { Router, type Request } from "express";
import { Prisma } from "@prisma/client";
import {
  accountingDate,
  advanceRecoveryInput,
  attendanceSaveInput,
  labourJobInput,
  labourListQuery,
  labourPaymentInput,
  labourReportQuery,
  labourRulesInput,
  labourWorkerInput,
  payrollApproveInput,
  payrollPreviewInput,
} from "@organo/shared";
import { z } from "zod";
import { ApiError, created, handler, ok, pageMeta, param, parse } from "../../lib/http";
import { assertVisible, canAccessOutlet, outletParamGuard, requestScope, resolveWriteOutlet } from "../../lib/outlets";
import { prisma } from "../../lib/prisma";
import { serialize } from "../../lib/serialize";
import { requirePermission } from "../../middleware/auth";
import { LABOUR_REPORTS, labourReport } from "./labour.reports";
import * as svc from "./labour.service";

/**
 * Labour: workers, attendance, occasional jobs, payroll, payments, reports.
 * labour:read sees, labour:write runs the register and jobs, labour:pay approves
 * payroll and pays. Every record is checked against the user's outlets here,
 * on the server: an outlet id from the browser is only a request.
 */
export const labourRouter = Router();

const read = requirePermission("labour:read");
const write = requirePermission("labour:write");
const pay = requirePermission("labour:pay");

labourRouter.param("workerId", outletParamGuard(async (id) => (await prisma.labourWorker.findUnique({ where: { id }, select: { outletId: true } }))?.outletId, "Worker"));
labourRouter.param("jobId", outletParamGuard(async (id) => (await prisma.labourJob.findUnique({ where: { id }, select: { outletId: true } }))?.outletId, "Job"));
labourRouter.param("payrollId", outletParamGuard(async (id) => (await prisma.labourPayroll.findUnique({ where: { id }, select: { outletId: true } }))?.outletId, "Payroll"));
labourRouter.param("paymentId", outletParamGuard(async (id) => (await prisma.labourPayment.findUnique({ where: { id }, select: { outletId: true } }))?.outletId, "Payment"));

/** An outlet the user may act at (named outlet must be accessible; 403 otherwise). */
function requireOutlet(req: Request, outletId: string) {
  if (!canAccessOutlet(req.user, outletId)) throw ApiError.forbidden("You don't have access to that outlet");
}

const dateRange = z.object({ from: accountingDate.optional(), to: accountingDate.optional() });
const page = z.object({ page: z.coerce.number().int().min(1).default(1), pageSize: z.coerce.number().int().min(1).max(200).default(50) });

// ─── Overview and rules ──────────────────────────────────────────────────────

labourRouter.get(
  "/overview",
  read,
  handler(async (req, res) => ok(res, serialize(await svc.overview(requestScope(req))))),
);

labourRouter.get(
  "/settings",
  read,
  handler(async (_req, res) => ok(res, await svc.getRules())),
);

labourRouter.put(
  "/settings",
  pay,
  handler(async (req, res) => {
    if (!req.user?.allOutlets) throw ApiError.forbidden("Only someone who sees every outlet can change the wage rules");
    ok(res, await svc.updateRules(parse(labourRulesInput, req.body), req.user?.id));
  }),
);

// ─── Workers ─────────────────────────────────────────────────────────────────

labourRouter.get(
  "/workers",
  read,
  handler(async (req, res) => {
    const q = parse(labourListQuery, req.query);
    const { total, rows } = await svc.listWorkers(q, requestScope(req));
    ok(res, serialize(rows), pageMeta(q.page, q.pageSize, total));
  }),
);

labourRouter.post(
  "/workers",
  write,
  handler(async (req, res) => {
    const input = parse(labourWorkerInput, req.body);
    const outlet = await resolveWriteOutlet(req, input.outletId);
    created(res, serialize(await svc.createWorker(input, outlet.id, req.user?.id)));
  }),
);

labourRouter.get(
  "/workers/:workerId",
  read,
  handler(async (req, res) => ok(res, serialize(await svc.getWorker(param(req, "workerId"))))),
);

labourRouter.put(
  "/workers/:workerId",
  write,
  handler(async (req, res) => {
    const input = parse(labourWorkerInput, req.body);
    // Moving a worker to another outlet needs access to the new one too.
    if (input.outletId) requireOutlet(req, input.outletId);
    ok(res, serialize(await svc.updateWorker(param(req, "workerId"), input, input.outletId ?? null, req.user?.id)));
  }),
);

labourRouter.post(
  "/workers/:workerId/active",
  write,
  handler(async (req, res) => {
    const { active } = parse(z.object({ active: z.boolean() }), req.body);
    ok(res, serialize(await svc.setWorkerActive(param(req, "workerId"), active, req.user?.id)));
  }),
);

labourRouter.delete(
  "/workers/:workerId",
  write,
  handler(async (req, res) => {
    await svc.deleteWorker(param(req, "workerId"), req.user?.id);
    ok(res, { deleted: true });
  }),
);

labourRouter.get(
  "/workers/:workerId/attendance",
  read,
  handler(async (req, res) => {
    const q = parse(z.object({ from: accountingDate, to: accountingDate }), req.query);
    const scope = requestScope(req);
    const rows = await svc.workerAttendance(param(req, "workerId"), q.from, q.to);
    ok(res, serialize(scope ? rows.filter((r) => scope.includes(r.outletId)) : rows));
  }),
);

labourRouter.get(
  "/workers/:workerId/dues",
  read,
  handler(async (req, res) => {
    const id = param(req, "workerId");
    const scope = requestScope(req);
    const [dues, advances] = await Promise.all([svc.openDues(id, prisma, req.query.all === "1"), svc.openAdvances(id)]);
    ok(res, { dues: scope ? dues.filter((d) => scope.includes(d.outletId)) : dues, advances });
  }),
);

labourRouter.get(
  "/workers/:workerId/activity",
  read,
  handler(async (req, res) => ok(res, serialize(await svc.workerActivity(param(req, "workerId"))))),
);

labourRouter.post(
  "/workers/:workerId/recover-advance",
  pay,
  handler(async (req, res) => ok(res, await svc.recoverAdvance(param(req, "workerId"), parse(advanceRecoveryInput, req.body), requestScope(req), req.user?.id))),
);

// ─── Attendance ──────────────────────────────────────────────────────────────

labourRouter.get(
  "/attendance",
  read,
  handler(async (req, res) => {
    const q = parse(z.object({ date: accountingDate, outletId: z.string().min(1) }), req.query);
    requireOutlet(req, q.outletId);
    ok(res, serialize(await svc.attendanceRegister(q.date, q.outletId)));
  }),
);

labourRouter.post(
  "/attendance",
  write,
  handler(async (req, res) => {
    const input = parse(attendanceSaveInput, req.body);
    requireOutlet(req, input.outletId);
    ok(res, await svc.saveAttendance(input, requestScope(req), req.user?.id));
  }),
);

labourRouter.delete(
  "/attendance/:id",
  write,
  handler(async (req, res) => {
    const { reason } = parse(z.object({ reason: z.string().trim().max(300).optional() }), req.body ?? {});
    await svc.clearAttendance(param(req, "id"), requestScope(req), reason ?? null, req.user?.id);
    ok(res, { cleared: true });
  }),
);

// ─── Occasional jobs ─────────────────────────────────────────────────────────

labourRouter.get(
  "/jobs",
  read,
  handler(async (req, res) => {
    const q = parse(page.merge(dateRange).extend({ status: z.string().optional(), workerId: z.string().optional(), customerId: z.string().optional() }), req.query);
    const { total, rows } = await svc.listJobs(q, requestScope(req));
    ok(res, serialize(rows), pageMeta(q.page, q.pageSize, total));
  }),
);

labourRouter.post(
  "/jobs",
  write,
  handler(async (req, res) => {
    const input = parse(labourJobInput, req.body);
    const outlet = await resolveWriteOutlet(req, input.outletId);
    created(res, serialize(await svc.createJob(input, outlet.id, requestScope(req), req.user?.id)));
  }),
);

labourRouter.get(
  "/jobs/:jobId",
  read,
  handler(async (req, res) => ok(res, serialize(await svc.getJob(param(req, "jobId"))))),
);

labourRouter.put(
  "/jobs/:jobId",
  write,
  handler(async (req, res) => ok(res, serialize(await svc.updateJob(param(req, "jobId"), parse(labourJobInput, req.body), requestScope(req), req.user?.id)))),
);

labourRouter.post(
  "/jobs/:jobId/status",
  write,
  handler(async (req, res) => {
    const { status, reason } = parse(z.object({ status: z.enum(["COMPLETED", "CANCELLED", "IN_PROGRESS"]), reason: z.string().trim().max(300).optional() }), req.body);
    ok(res, serialize(await svc.setJobStatus(param(req, "jobId"), status, reason ?? null, req.user?.id)));
  }),
);

// ─── Payroll ─────────────────────────────────────────────────────────────────

labourRouter.post(
  "/payroll/preview",
  read,
  handler(async (req, res) => {
    const q = parse(payrollPreviewInput, req.body);
    requireOutlet(req, q.outletId);
    ok(res, serialize(await svc.previewPayroll(q.outletId, q.from, q.to, q.workerIds)));
  }),
);

labourRouter.post(
  "/payroll",
  pay,
  handler(async (req, res) => {
    const input = parse(payrollApproveInput, req.body);
    requireOutlet(req, input.outletId);
    created(res, serialize(await svc.approvePayroll(input, req.user?.id)));
  }),
);

labourRouter.get(
  "/payroll",
  read,
  handler(async (req, res) => {
    const q = parse(page.merge(dateRange).extend({ workerId: z.string().optional(), status: z.enum(["APPROVED", "CANCELLED"]).optional() }), req.query);
    const { total, rows } = await svc.listPayrolls(q, requestScope(req));
    ok(res, serialize(rows), pageMeta(q.page, q.pageSize, total));
  }),
);

labourRouter.get(
  "/payroll/:payrollId",
  read,
  handler(async (req, res) => ok(res, serialize(await svc.getPayroll(param(req, "payrollId"))))),
);

labourRouter.post(
  "/payroll/:payrollId/cancel",
  pay,
  handler(async (req, res) => {
    const { reason } = parse(z.object({ reason: z.string().trim().min(1, "Give a reason").max(300) }), req.body);
    await svc.cancelPayroll(param(req, "payrollId"), reason, req.user?.id);
    ok(res, { cancelled: true });
  }),
);

// ─── Payments ────────────────────────────────────────────────────────────────

function idempotencyKey(req: Request): string | null {
  const raw = req.headers["idempotency-key"];
  const v = (Array.isArray(raw) ? raw[0] : raw)?.trim();
  if (!v) return null;
  if (!/^[A-Za-z0-9_-]{8,100}$/.test(v)) throw ApiError.badRequest("Invalid Idempotency-Key");
  return v;
}

labourRouter.get(
  "/payments",
  read,
  handler(async (req, res) => {
    const q = parse(page.merge(dateRange).extend({ workerId: z.string().optional(), kind: z.enum(["WAGE", "ADVANCE"]).optional() }), req.query);
    const { total, sum, rows } = await svc.listLabourPayments(q, requestScope(req));
    ok(res, serialize(rows), { ...pageMeta(q.page, q.pageSize, total), sum });
  }),
);

labourRouter.post(
  "/payments",
  pay,
  handler(async (req, res) => {
    const input = parse(labourPaymentInput, req.body);
    const key = idempotencyKey(req);
    const prior = await svc.paymentForKey(key);
    if (prior) {
      assertVisible(req, prior.outletId, "Payment");
      return ok(res, serialize(prior), { replayed: true });
    }
    const outlet = await resolveWriteOutlet(req, input.outletId);
    try {
      created(res, serialize(await svc.recordLabourPayment(input, outlet.id, requestScope(req), { userId: req.user?.id, idempotencyKey: key })));
    } catch (err) {
      // The same submission twice at once: the second waited on the worker's lock, then
      // either hit the unique key or found the wages already paid. Return the first.
      if (key) {
        const winner = await svc.paymentForKey(key);
        if (winner) return ok(res, serialize(winner), { replayed: true });
      }
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw ApiError.conflict("This payment was already recorded");
      throw err;
    }
  }),
);

labourRouter.post(
  "/payments/:paymentId/void",
  pay,
  handler(async (req, res) => {
    const { reason } = parse(z.object({ reason: z.string().trim().min(1, "Give a reason").max(300) }), req.body);
    await svc.voidLabourPayment(param(req, "paymentId"), reason, requestScope(req), req.user?.id);
    ok(res, { voided: true });
  }),
);

// ─── Reports ─────────────────────────────────────────────────────────────────

labourRouter.get(
  "/reports/:key",
  read,
  handler(async (req, res) => {
    const key = param(req, "key");
    if (!(LABOUR_REPORTS as readonly string[]).includes(key)) throw ApiError.notFound("Report");
    const q = parse(labourReportQuery, req.query);
    ok(res, await labourReport(key as (typeof LABOUR_REPORTS)[number], q, requestScope(req)));
  }),
);
