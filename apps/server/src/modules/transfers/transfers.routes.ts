import { Router, type Request } from "express";
import type { Prisma } from "@prisma/client";
import { transferCancelInput, transferInput, transferListQuery } from "@organo/shared";
import { ApiError, created, handler, ok, pageMeta, param, parse } from "../../lib/http";
import { canAccessOutlet, requestScope } from "../../lib/outlets";
import { prisma } from "../../lib/prisma";
import { serialize } from "../../lib/serialize";
import { can, requirePermission } from "../../middleware/auth";
import { approveTransfer, cancelTransfer, createTransfer, dispatchTransfer, receiveTransfer, transferInclude } from "./transfers.service";

export const transfersRouter = Router();

const read = requirePermission("inventory:read");
const write = requirePermission("transfers:write");

/**
 * Who may do what: the source outlet creates, dispatches and cancels; the
 * destination receives; approval needs transfers:approve (and access to the
 * source). People who see every outlet may do any step.
 */
async function loadFor(req: Request, id: string, side: "from" | "to" | "either") {
  const t = await prisma.stockTransfer.findUnique({ where: { id }, select: { fromOutletId: true, toOutletId: true } });
  if (!t) throw ApiError.notFound("Transfer");
  const from = canAccessOutlet(req.user, t.fromOutletId);
  const to = canAccessOutlet(req.user, t.toOutletId);
  if (!from && !to) throw ApiError.notFound("Transfer");
  if (side === "from" && !from) throw ApiError.forbidden("Only the sending outlet can do this");
  if (side === "to" && !to) throw ApiError.forbidden("Only the receiving outlet can do this");
  return t;
}

transfersRouter.get(
  "/",
  read,
  handler(async (req, res) => {
    const q = parse(transferListQuery, req.query);
    const scope = requestScope(req);
    const where: Prisma.StockTransferWhereInput = {
      ...(q.status ? { status: q.status } : {}),
      ...(scope ? { OR: [{ fromOutletId: { in: scope } }, { toOutletId: { in: scope } }] } : {}),
    };
    const [total, rows, open] = await Promise.all([
      prisma.stockTransfer.count({ where }),
      prisma.stockTransfer.findMany({ where, orderBy: { createdAt: "desc" }, skip: (q.page - 1) * q.pageSize, take: q.pageSize, include: transferInclude }),
      prisma.stockTransfer.groupBy({ by: ["status"], where: { ...(scope ? { OR: [{ fromOutletId: { in: scope } }, { toOutletId: { in: scope } }] } : {}), status: { in: ["PENDING", "APPROVED", "DISPATCHED"] } }, _count: true }),
    ]);
    ok(res, serialize(rows), { ...pageMeta(q.page, q.pageSize, total), open: Object.fromEntries(open.map((o) => [o.status, o._count])) });
  }),
);

transfersRouter.get(
  "/:id",
  read,
  handler(async (req, res) => {
    await loadFor(req, param(req, "id"), "either");
    const t = await prisma.stockTransfer.findUniqueOrThrow({ where: { id: param(req, "id") }, include: { ...transferInclude, movements: { orderBy: { createdAt: "asc" }, include: { outlet: { select: { name: true } }, product: { select: { name: true } } } } } });
    ok(res, serialize(t));
  }),
);

transfersRouter.post(
  "/",
  write,
  handler(async (req, res) => {
    const input = parse(transferInput, req.body);
    if (!canAccessOutlet(req.user, input.fromOutletId)) throw ApiError.forbidden("You can only send stock from your own outlet");
    created(res, serialize(await createTransfer(input, req.user?.id)));
  }),
);

transfersRouter.post(
  "/:id/approve",
  requirePermission("transfers:approve"),
  handler(async (req, res) => {
    await loadFor(req, param(req, "id"), "from");
    ok(res, serialize(await approveTransfer(param(req, "id"), req.user?.id)));
  }),
);

transfersRouter.post(
  "/:id/dispatch",
  write,
  handler(async (req, res) => {
    await loadFor(req, param(req, "id"), "from");
    ok(res, serialize(await dispatchTransfer(param(req, "id"), req.user?.id)));
  }),
);

transfersRouter.post(
  "/:id/receive",
  write,
  handler(async (req, res) => {
    await loadFor(req, param(req, "id"), "to");
    ok(res, serialize(await receiveTransfer(param(req, "id"), req.user?.id)));
  }),
);

transfersRouter.post(
  "/:id/cancel",
  write,
  handler(async (req, res) => {
    const t = await loadFor(req, param(req, "id"), "either");
    // The sender can always cancel; the receiver only when they also may approve (e.g. refusing a request).
    if (!canAccessOutlet(req.user, t.fromOutletId) && !can(req.user, "transfers:approve")) throw ApiError.forbidden("Only the sending outlet can cancel this");
    const { reason } = parse(transferCancelInput, req.body);
    ok(res, serialize(await cancelTransfer(param(req, "id"), reason, req.user?.id)));
  }),
);
