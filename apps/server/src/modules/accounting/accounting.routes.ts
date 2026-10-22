import { Router } from "express";
import type { Prisma } from "@prisma/client";
import {
  accountGroupInput,
  accountGroupUpdateInput,
  accountInput,
  accountUpdateInput,
  accountingSettingsInput,
  journalInput,
  journalListQuery,
  ledgerQuery,
  reverseJournalInput,
  trialBalanceQuery,
} from "@organo/shared";
import { audit } from "../../lib/audit";
import { ApiError, created, handler, ok, pageMeta, param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { assertVisible, canAccessOutlet, requestScope, scopeWhere } from "../../lib/outlets";
import { requirePermission } from "../../middleware/auth";
import { chartOfAccounts, createAccount, createGroup, deleteAccount, deleteGroup, updateAccount, updateGroup } from "./accounts.service";
import { createDraft, deleteDraft, fromDbDate, getJournal, postDraft, reverseEntry, toDbDate, updateDraft } from "./engine";
import { accountingDashboard } from "./dashboard";
import { ledger, trialBalance } from "./queries";
import { ageing, balanceSheet, billRegister, cashFlow, dayBook, gstSummary, profitAndLoss, salesRegister } from "./reports";
import { stockValuation } from "../purchases/bills.service";
import { fyRange, fyStartYear, todayIST, accountingDate } from "@organo/shared";
import { z } from "zod";

export const accountingRouter = Router();

const read = requirePermission("accounting:read");
const write = requirePermission("accounting:write");

/** A journal of another outlet (or of the whole business, for outlet staff) is "not found". */
async function guardJournal(req: Parameters<typeof assertVisible>[0], id: string) {
  const e = await prisma.journalEntry.findUnique({ where: { id }, select: { outletId: true } });
  if (e) assertVisible(req, e.outletId, "Journal entry");
}

/** Manual vouchers: an outlet you work in, or the whole business if you see every outlet. */
function assertJournalOutlet(req: Parameters<typeof assertVisible>[0], outletId: string | null | undefined) {
  if (outletId ? !canAccessOutlet(req.user, outletId) : !req.user?.allOutlets) throw ApiError.forbidden("Choose an outlet you work in");
}

// ─── Chart of accounts ───────────────────────────────────────────────────────

accountingRouter.get("/accounts", read, handler(async (_req, res) => ok(res, await chartOfAccounts())));

accountingRouter.post(
  "/accounts",
  write,
  handler(async (req, res) => created(res, await createAccount(parse(accountInput, req.body), req.user?.id))),
);

accountingRouter.patch(
  "/accounts/:id",
  write,
  handler(async (req, res) => ok(res, await updateAccount(param(req, "id"), parse(accountUpdateInput, req.body), req.user?.id))),
);

accountingRouter.delete(
  "/accounts/:id",
  write,
  handler(async (req, res) => {
    await deleteAccount(param(req, "id"), req.user?.id);
    ok(res, { deleted: true });
  }),
);

accountingRouter.post(
  "/groups",
  write,
  handler(async (req, res) => created(res, await createGroup(parse(accountGroupInput, req.body), req.user?.id))),
);

accountingRouter.patch(
  "/groups/:id",
  write,
  handler(async (req, res) => ok(res, await updateGroup(param(req, "id"), parse(accountGroupUpdateInput, req.body), req.user?.id))),
);

accountingRouter.delete(
  "/groups/:id",
  write,
  handler(async (req, res) => {
    await deleteGroup(param(req, "id"), req.user?.id);
    ok(res, { deleted: true });
  }),
);

// ─── Journals ────────────────────────────────────────────────────────────────

const journalForApi = (e: NonNullable<Awaited<ReturnType<typeof getJournal>>>) => ({
  ...e,
  date: fromDbDate(e.date),
  reversedBy: e.reversedBy ? { ...e.reversedBy, date: fromDbDate(e.reversedBy.date) } : null,
});

accountingRouter.get(
  "/journals",
  read,
  handler(async (req, res) => {
    const q = parse(journalListQuery, req.query);
    const where: Prisma.JournalEntryWhereInput = {
      ...scopeWhere(requestScope(req)),
      ...(q.status ? { status: q.status } : {}),
      ...(q.voucherType ? { voucherType: q.voucherType } : {}),
      ...(q.from || q.to ? { date: { ...(q.from ? { gte: toDbDate(q.from) } : {}), ...(q.to ? { lte: toDbDate(q.to) } : {}) } } : {}),
      ...(q.q
        ? {
            OR: [
              { number: { contains: q.q, mode: "insensitive" } },
              { narration: { contains: q.q, mode: "insensitive" } },
              { reference: { contains: q.q, mode: "insensitive" } },
            ],
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      prisma.journalEntry.findMany({
        where,
        orderBy: [{ date: "desc" }, { createdAt: "desc" }],
        skip: (q.page - 1) * q.pageSize,
        take: q.pageSize,
        include: {
          lines: { orderBy: { position: "asc" }, select: { debit: true, credit: true, account: { select: { name: true } }, customer: { select: { name: true } } } },
          createdBy: { select: { name: true } },
          outlet: { select: { id: true, name: true, code: true } },
        },
      }),
      prisma.journalEntry.count({ where }),
    ]);
    ok(
      res,
      rows.map((e) => ({
        id: e.id,
        number: e.number,
        voucherType: e.voucherType,
        date: fromDbDate(e.date),
        status: e.status,
        narration: e.narration,
        reference: e.reference,
        sourceType: e.sourceType,
        sourceId: e.sourceId,
        reversal: !!e.reversalOfId,
        outlet: e.outlet,
        total: e.totalDebit,
        createdBy: e.createdBy?.name ?? null,
        // "Dr Bank, Cr Sales · Ashoka University" summary for the list
        debitAccounts: [...new Set(e.lines.filter((l) => !l.debit.isZero()).map((l) => (l.customer ? `${l.account.name} · ${l.customer.name}` : l.account.name)))],
        creditAccounts: [...new Set(e.lines.filter((l) => !l.credit.isZero()).map((l) => (l.customer ? `${l.account.name} · ${l.customer.name}` : l.account.name)))],
      })),
      pageMeta(q.page, q.pageSize, total),
    );
  }),
);

accountingRouter.get(
  "/journals/:id",
  read,
  handler(async (req, res) => {
    await guardJournal(req, param(req, "id"));
    const e = await getJournal(param(req, "id"));
    if (!e) throw ApiError.notFound("Journal entry");
    ok(res, journalForApi(e));
  }),
);

accountingRouter.post(
  "/journals",
  write,
  handler(async (req, res) => {
    const input = parse(journalInput, req.body);
    assertJournalOutlet(req, input.outletId);
    const e = await createDraft(input, req.user?.id);
    created(res, journalForApi(e));
  }),
);

accountingRouter.put(
  "/journals/:id",
  write,
  handler(async (req, res) => {
    await guardJournal(req, param(req, "id"));
    const input = parse(journalInput, req.body);
    assertJournalOutlet(req, input.outletId);
    ok(res, journalForApi(await updateDraft(param(req, "id"), input, req.user?.id)));
  }),
);

accountingRouter.delete(
  "/journals/:id",
  write,
  handler(async (req, res) => {
    await guardJournal(req, param(req, "id"));
    await deleteDraft(param(req, "id"), req.user?.id);
    ok(res, { deleted: true });
  }),
);

accountingRouter.post(
  "/journals/:id/post",
  requirePermission("accounting:post"),
  handler(async (req, res) => {
    await guardJournal(req, param(req, "id"));
    ok(res, journalForApi(await postDraft(param(req, "id"), req.user?.id)));
  }),
);

accountingRouter.post(
  "/journals/:id/reverse",
  requirePermission("accounting:reverse"),
  handler(async (req, res) => {
    await guardJournal(req, param(req, "id"));
    const input = parse(reverseJournalInput, req.body);
    created(res, journalForApi(await reverseEntry(param(req, "id"), input, req.user?.id)));
  }),
);

// ─── Ledger & trial balance ──────────────────────────────────────────────────

accountingRouter.get(
  "/ledger",
  read,
  handler(async (req, res) => {
    const q = parse(ledgerQuery, req.query);
    const [data, subject] = await Promise.all([
      ledger({ ...q, scope: requestScope(req) }),
      q.accountId
        ? prisma.account.findUnique({ where: { id: q.accountId }, select: { id: true, code: true, name: true, nature: true, kind: true } })
        : q.customerId
          ? prisma.customer.findUnique({ where: { id: q.customerId }, select: { id: true, name: true } })
          : q.vendorId
            ? prisma.vendor.findUnique({ where: { id: q.vendorId }, select: { id: true, name: true } })
            : Promise.resolve(null),
    ]);
    if (!subject) throw ApiError.notFound(q.accountId ? "Account" : q.customerId ? "Customer" : "Vendor");
    ok(res, { subject, ...data }, pageMeta(q.page, q.pageSize, data.total));
  }),
);

accountingRouter.get(
  "/trial-balance",
  read,
  handler(async (req, res) => {
    const q = parse(trialBalanceQuery, req.query);
    ok(res, await trialBalance(q.asOf, requestScope(req)));
  }),
);

// ─── Settings & audit ────────────────────────────────────────────────────────

const settingsForApi = (s: { fyStartMonth: number; lockedThrough: Date | null; booksFrom: Date | null }) => ({
  fyStartMonth: s.fyStartMonth,
  lockedThrough: s.lockedThrough ? fromDbDate(s.lockedThrough) : null,
  booksFrom: s.booksFrom ? fromDbDate(s.booksFrom) : null,
});

accountingRouter.get(
  "/settings",
  read,
  handler(async (_req, res) => {
    const s = await prisma.accountingSettings.upsert({ where: { id: "default" }, update: {}, create: { id: "default" } });
    ok(res, settingsForApi(s));
  }),
);

accountingRouter.patch(
  "/settings",
  requirePermission("accounting:settings"),
  handler(async (req, res) => {
    const input = parse(accountingSettingsInput, req.body);
    const s = await prisma.$transaction(async (tx) => {
      const before = await tx.accountingSettings.upsert({ where: { id: "default" }, update: {}, create: { id: "default" } });
      const after = await tx.accountingSettings.update({
        where: { id: "default" },
        data: {
          ...(input.lockedThrough !== undefined ? { lockedThrough: input.lockedThrough ? toDbDate(input.lockedThrough) : null } : {}),
          ...(input.booksFrom !== undefined ? { booksFrom: input.booksFrom ? toDbDate(input.booksFrom) : null } : {}),
        },
      });
      await audit(tx, { action: "accounting.settings_updated", entityType: "accountingSettings", entityId: "default", before: settingsForApi(before), after: settingsForApi(after), userId: req.user?.id });
      return after;
    });
    ok(res, settingsForApi(s));
  }),
);

accountingRouter.get(
  "/audit",
  read,
  handler(async (req, res) => {
    const entityType = typeof req.query.entityType === "string" ? req.query.entityType : undefined;
    const entityId = typeof req.query.entityId === "string" ? req.query.entityId : undefined;
    const scope = requestScope(req);
    const rows = await prisma.auditLog.findMany({
      where: { ...(entityType ? { entityType } : {}), ...(entityId ? { entityId } : {}), ...(scope ? { outletId: { in: scope } } : {}) },
      orderBy: { createdAt: "desc" },
      take: 200,
      include: { user: { select: { name: true } } },
    });
    ok(res, rows);
  }),
);

// ─── Reports & dashboard ─────────────────────────────────────────────────────

const periodQuery = z.object({
  from: accountingDate.optional(),
  to: accountingDate.optional(),
  asOf: accountingDate.optional(),
  compareFrom: accountingDate.optional(),
  compareTo: accountingDate.optional(),
});

function period(q: z.output<typeof periodQuery>) {
  const today = todayIST();
  const fy = fyRange(fyStartYear(today));
  return { from: q.from ?? fy.from, to: q.to ?? q.asOf ?? today, asOf: q.asOf ?? q.to ?? today };
}

accountingRouter.get(
  "/dashboard",
  read,
  handler(async (req, res) => {
    const p = period(parse(periodQuery, req.query));
    ok(res, await accountingDashboard(p.from, p.to, requestScope(req)));
  }),
);

accountingRouter.get(
  "/reports/:report",
  requirePermission("reports:read"),
  handler(async (req, res) => {
    const q = parse(periodQuery, req.query);
    // Outlet staff see their outlets' figures; "All outlets" (null) is the consolidated business.
    const scope = requestScope(req);
    const p = period(q);
    const report = param(req, "report");
    switch (report) {
      case "profit-and-loss": {
        const current = await profitAndLoss(p.from, p.to, scope);
        const compare = q.compareFrom && q.compareTo ? await profitAndLoss(q.compareFrom, q.compareTo, scope) : null;
        return ok(res, { current, compare });
      }
      case "balance-sheet": {
        const current = await balanceSheet(p.asOf, scope);
        const compare = q.compareTo ? await balanceSheet(q.compareTo, scope) : null;
        return ok(res, { current, compare });
      }
      case "cash-flow":
        return ok(res, await cashFlow(p.from, p.to, scope));
      case "day-book":
        return ok(res, await dayBook(p.from, p.to, scope));
      case "sales-register":
        return ok(res, await salesRegister(p.from, p.to, scope));
      case "purchase-register":
        return ok(res, await billRegister(p.from, p.to, ["PURCHASE", "DEBIT_NOTE"], scope));
      case "expense-register":
        return ok(res, await billRegister(p.from, p.to, ["EXPENSE"], scope));
      case "receivables-ageing":
        return ok(res, await ageing("receivables", p.asOf, scope));
      case "payables-ageing":
        return ok(res, await ageing("payables", p.asOf, scope));
      case "gst-summary":
        return ok(res, await gstSummary(p.from, p.to, scope));
      case "stock-valuation":
        return ok(res, { asOf: p.asOf, ...(await stockValuation(p.asOf, scope)) });
      case "trial-balance":
        return ok(res, await trialBalance(p.asOf, scope));
      default:
        throw ApiError.notFound("Report");
    }
  }),
);
