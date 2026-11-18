import { Router } from "express";
import { organizationInput, outletInput, outletMemberInput, outletMemberUpdateInput, outletStatusInput, outletUpdateInput } from "@organo/shared";
import { audit } from "../../lib/audit";
import { ApiError, created, handler, ok, param, parse } from "../../lib/http";
import { accessibleOutlets, canAccessOutlet } from "../../lib/outlets";
import { prisma } from "../../lib/prisma";
import { serialize } from "../../lib/serialize";
import { requirePermission } from "../../middleware/auth";
import { addMember, createOutlet, outletInclude, removeMember, setOutletStatus, updateMember, updateOutlet } from "./outlets.service";

export const outletsRouter = Router();
export const organizationsRouter = Router();

const manage = requirePermission("outlets:manage");

// Outlets you aren't part of don't exist for you.
outletsRouter.param("id", async (req, _res, next, id: string) => {
  try {
    if (!canAccessOutlet(req.user, id)) throw ApiError.notFound("Outlet");
    next();
  } catch (err) {
    next(err);
  }
});

/** Outlets the signed-in person can work in (all of them for owners and admins). */
outletsRouter.get(
  "/",
  handler(async (req, res) => {
    const scope = accessibleOutlets(req.user);
    const rows = await prisma.outlet.findMany({
      where: scope ? { id: { in: scope } } : {},
      orderBy: [{ isActive: "desc" }, { createdAt: "asc" }],
      include: outletInclude,
    });
    ok(res, serialize(rows));
  }),
);

/** Names of all active outlets, e.g. to pick where a stock transfer goes. No details, no figures. */
outletsRouter.get(
  "/directory",
  handler(async (_req, res) => ok(res, await prisma.outlet.findMany({ where: { isActive: true }, orderBy: { createdAt: "asc" }, select: { id: true, name: true, code: true, city: true } }))),
);

outletsRouter.post(
  "/",
  manage,
  handler(async (req, res) => created(res, serialize(await createOutlet(parse(outletInput, req.body), req.user?.id)))),
);

outletsRouter.get(
  "/:id",
  handler(async (req, res) => {
    const o = await prisma.outlet.findUnique({ where: { id: param(req, "id") }, include: outletInclude });
    if (!o) throw ApiError.notFound("Outlet");
    ok(res, serialize(o));
  }),
);

outletsRouter.patch(
  "/:id",
  manage,
  handler(async (req, res) => ok(res, serialize(await updateOutlet(param(req, "id"), parse(outletUpdateInput, req.body), req.user?.id)))),
);

outletsRouter.patch(
  "/:id/status",
  manage,
  handler(async (req, res) => {
    const { isActive, reason } = parse(outletStatusInput, req.body);
    ok(res, serialize(await setOutletStatus(param(req, "id"), isActive, reason, req.user?.id)));
  }),
);

outletsRouter.get(
  "/:id/members",
  handler(async (req, res) => {
    const rows = await prisma.outletMember.findMany({
      where: { outletId: param(req, "id") },
      orderBy: [{ isActive: "desc" }, { role: "asc" }, { createdAt: "asc" }],
      include: { user: { select: { id: true, name: true, email: true, active: true, outletAccess: true, role: { select: { key: true, name: true } } } } },
    });
    ok(res, serialize(rows));
  }),
);

outletsRouter.post(
  "/:id/members",
  manage,
  handler(async (req, res) => created(res, serialize(await addMember(param(req, "id"), parse(outletMemberInput, req.body), req.user?.id)))),
);

outletsRouter.patch(
  "/:id/members/:memberId",
  manage,
  handler(async (req, res) => ok(res, serialize(await updateMember(param(req, "id"), param(req, "memberId"), parse(outletMemberUpdateInput, req.body), req.user?.id)))),
);

outletsRouter.delete(
  "/:id/members/:memberId",
  manage,
  handler(async (req, res) => {
    await removeMember(param(req, "id"), param(req, "memberId"), req.user?.id);
    ok(res, { removed: true });
  }),
);

// ─── Organisation: the one legal entity behind every outlet ─────────────────

const ORG_SELECT = { businessName: true, legalName: true, gstNumber: true, pan: true, email: true, phone: true, addressLine1: true, addressLine2: true, city: true, state: true, postalCode: true, logoUrl: true } as const;

organizationsRouter.get(
  "/current",
  handler(async (req, res) => {
    const [s, outlets] = await Promise.all([
      prisma.businessSettings.findUnique({ where: { id: "default" }, select: ORG_SELECT }),
      prisma.outlet.groupBy({ by: ["isActive"], _count: true }),
    ]);
    ok(res, {
      ...s,
      outlets: { active: outlets.find((o) => o.isActive)?._count ?? 0, inactive: outlets.find((o) => !o.isActive)?._count ?? 0 },
      access: { allOutlets: !!req.user?.allOutlets },
    });
  }),
);

organizationsRouter.patch(
  "/current",
  requirePermission("settings:write"),
  handler(async (req, res) => {
    const data = parse(organizationInput, req.body);
    const updated = await prisma.$transaction(async (tx) => {
      const before = await tx.businessSettings.findUniqueOrThrow({ where: { id: "default" }, select: ORG_SELECT });
      const after = await tx.businessSettings.update({ where: { id: "default" }, data, select: ORG_SELECT });
      await audit(tx, { action: "organization.updated", entityType: "organization", entityId: "default", before, after: data, userId: req.user?.id });
      return after;
    });
    ok(res, updated);
  }),
);
