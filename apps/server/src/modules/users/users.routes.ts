import { Router } from "express";
import bcrypt from "bcryptjs";
import { userInput } from "@organo/shared";
import { z } from "zod";
import { logActivity } from "../../lib/activity";
import { ApiError, created, handler, ok, param, parse } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { serialize } from "../../lib/serialize";
import { invalidateUserCache, requirePermission } from "../../middleware/auth";

export const usersRouter = Router();

const select = {
  id: true,
  name: true,
  email: true,
  phone: true,
  active: true,
  lastLoginAt: true,
  createdAt: true,
  role: { select: { id: true, key: true, name: true } },
  outletAccess: true,
  outletMemberships: { where: { isActive: true }, select: { id: true, role: true, outlet: { select: { id: true, name: true, code: true, isActive: true } } } },
} as const;

/** Only someone who sees every outlet can give that to someone else. */
function assertCanGrant(req: { user?: { allOutlets: boolean } }, access: "ALL" | "ASSIGNED" | undefined) {
  if (access === "ALL" && !req.user?.allOutlets) throw ApiError.forbidden("Only someone with access to every outlet can grant it");
}

/** Everyone can list users (for assigning follow-ups); only managers change them. */
usersRouter.get(
  "/",
  handler(async (_req, res) => ok(res, serialize(await prisma.user.findMany({ select, orderBy: { name: "asc" } })))),
);

usersRouter.get(
  "/roles",
  handler(async (_req, res) => ok(res, await prisma.role.findMany({ orderBy: { name: "asc" }, include: { _count: { select: { users: true } } } }))),
);

usersRouter.post(
  "/",
  requirePermission("users:manage"),
  handler(async (req, res) => {
    const data = parse(userInput.extend({ password: z.string().min(10, "At least 10 characters").max(200) }), req.body);
    const { password, outletAccess, ...rest } = data;
    assertCanGrant(req, outletAccess);
    // Owners, admins and accountants see every outlet by default; everyone else only the outlets they're added to.
    const role = await prisma.role.findUnique({ where: { id: rest.roleId }, select: { key: true } });
    const access = outletAccess ?? (role && ["owner", "admin", "accountant"].includes(role.key) ? "ALL" : "ASSIGNED");
    assertCanGrant(req, access);
    const u = await prisma.user.create({ data: { ...rest, outletAccess: access, passwordHash: await bcrypt.hash(password, 12) }, select });
    await logActivity(prisma, { type: "SETTINGS_UPDATED", description: `User ${u.name} (${u.role.name}) added`, entityType: "user", entityId: u.id, userId: req.user?.id });
    created(res, serialize(u));
  }),
);

usersRouter.patch(
  "/:id",
  requirePermission("users:manage"),
  handler(async (req, res) => {
    const id = param(req, "id");
    const data = parse(userInput.partial(), req.body);
    if (id === req.user?.id && (data.active === false || data.roleId)) {
      throw ApiError.badRequest("You can't deactivate yourself or change your own role");
    }
    const { password, ...rest } = data;
    assertCanGrant(req, data.outletAccess);
    if (id === req.user?.id && data.outletAccess === "ASSIGNED") throw ApiError.badRequest("You can't narrow your own outlet access");
    const u = await prisma.user.update({
      where: { id },
      data: { ...rest, ...(password ? { passwordHash: await bcrypt.hash(password, 12) } : {}) },
      select,
    });
    invalidateUserCache(id);
    await logActivity(prisma, {
      type: "SETTINGS_UPDATED",
      description: `User ${u.name} updated: ${Object.keys(data).map((k) => (k === "password" ? "password reset" : k)).join(", ")}`,
      entityType: "user",
      entityId: u.id,
      userId: req.user?.id,
    });
    ok(res, serialize(u));
  }),
);
