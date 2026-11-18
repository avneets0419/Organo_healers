import type { Prisma } from "@prisma/client";
import { GST_STATES, type outletInput, type outletUpdateInput } from "@organo/shared";
import type { z } from "zod";
import { audit } from "../../lib/audit";
import { ApiError } from "../../lib/http";
import { prisma, type Tx } from "../../lib/prisma";
import { invalidateUserCache } from "../../middleware/auth";

type OutletData = z.output<typeof outletInput>;
type OutletUpdate = z.output<typeof outletUpdateInput>;

export const outletInclude = {
  members: {
    where: { isActive: true },
    orderBy: [{ role: "asc" }, { createdAt: "asc" }],
    include: { user: { select: { id: true, name: true, email: true, active: true, role: { select: { key: true, name: true } } } } },
  },
  accounts: { where: { kind: { in: ["CASH", "BANK"] } }, select: { id: true, code: true, name: true, kind: true, active: true } },
  _count: { select: { documents: true, bills: true, stocks: true } },
} satisfies Prisma.OutletInclude;

/** Each outlet keeps its own till: a cash account in the shared chart, tagged with the outlet. */
async function ensureCashAccount(tx: Tx, outlet: { id: string; code: string; name: string }) {
  const existing = await tx.account.findFirst({ where: { outletId: outlet.id, kind: "CASH" } });
  if (existing) return existing;
  const main = await tx.account.findUnique({ where: { systemKey: "CASH" } });
  if (!main) return null; // chart not set up yet (first start); created on the next save
  let code = `${main.code}-${outlet.code}`;
  for (let i = 2; await tx.account.findUnique({ where: { code } }); i++) code = `${main.code}-${outlet.code}${i}`;
  return tx.account.create({ data: { code, name: `Cash in Hand · ${outlet.name}`, groupId: main.groupId, nature: main.nature, kind: "CASH", outletId: outlet.id } });
}

async function assertUser(tx: Tx, userId: string) {
  const u = await tx.user.findUnique({ where: { id: userId }, select: { id: true, active: true, name: true } });
  if (!u || !u.active) throw ApiError.badRequest("That person isn't an active user");
  return u;
}

export async function createOutlet(data: OutletData, userId?: string | null) {
  return prisma.$transaction(async (tx) => {
    if (await tx.outlet.findUnique({ where: { code: data.code } })) throw ApiError.conflict(`Outlet code ${data.code} is already used`);
    if (data.invoiceSeries && (await tx.outlet.findFirst({ where: { invoiceSeries: data.invoiceSeries } }))) throw ApiError.conflict(`Invoice series ${data.invoiceSeries} is already used by another outlet`);
    const { managerUserId, stateCode, ...rest } = data;
    const outlet = await tx.outlet.create({
      data: { ...rest, stateCode: stateCode ?? null, state: stateCode ? (GST_STATES[stateCode] ?? null) : null },
    });
    await ensureCashAccount(tx, outlet);
    if (managerUserId) {
      await assertUser(tx, managerUserId);
      await tx.outletMember.create({ data: { outletId: outlet.id, userId: managerUserId, role: "MANAGER" } });
      invalidateUserCache(managerUserId);
    }
    await audit(tx, { action: "outlet.created", entityType: "outlet", entityId: outlet.id, outletId: outlet.id, after: { ...data }, userId });
    return tx.outlet.findUniqueOrThrow({ where: { id: outlet.id }, include: outletInclude });
  });
}

export async function updateOutlet(id: string, data: OutletUpdate, userId?: string | null) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.outlet.findUnique({ where: { id } });
    if (!before) throw ApiError.notFound("Outlet");
    if (data.code && data.code !== before.code && (await tx.outlet.findUnique({ where: { code: data.code } }))) throw ApiError.conflict(`Outlet code ${data.code} is already used`);
    if (data.invoiceSeries !== undefined && data.invoiceSeries !== before.invoiceSeries) {
      // Changing a series mid-year would restart numbering; allowed only before the outlet has issued a GST document.
      const issued = await tx.document.count({ where: { outletId: id, type: { in: ["INVOICE", "CREDIT_NOTE", "DEBIT_NOTE"] } } });
      if (issued) throw ApiError.conflict("This outlet has already issued invoices; its invoice series can't change");
      if (data.invoiceSeries && (await tx.outlet.findFirst({ where: { invoiceSeries: data.invoiceSeries, id: { not: id } } }))) throw ApiError.conflict(`Invoice series ${data.invoiceSeries} is already used`);
    }
    const { stateCode, ...rest } = data;
    const outlet = await tx.outlet.update({
      where: { id },
      data: { ...rest, ...(stateCode !== undefined ? { stateCode, state: stateCode ? (GST_STATES[stateCode] ?? null) : null } : {}) },
    });
    await ensureCashAccount(tx, outlet);
    await audit(tx, {
      action: "outlet.updated",
      entityType: "outlet",
      entityId: id,
      outletId: id,
      before: { name: before.name, code: before.code, address: before.address, city: before.city, stateCode: before.stateCode, pincode: before.pincode, phone: before.phone, email: before.email, invoiceSeries: before.invoiceSeries },
      after: { ...data },
      userId,
    });
    return tx.outlet.findUniqueOrThrow({ where: { id }, include: outletInclude });
  });
}

export async function setOutletStatus(id: string, isActive: boolean, reason: string | null | undefined, userId?: string | null) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.outlet.findUnique({ where: { id } });
    if (!before) throw ApiError.notFound("Outlet");
    if (!isActive && before.isActive) {
      if ((await tx.outlet.count({ where: { isActive: true } })) <= 1) throw ApiError.conflict("The business needs at least one active outlet");
      const inTransit = await tx.stockTransfer.count({ where: { status: { in: ["APPROVED", "DISPATCHED"] }, OR: [{ fromOutletId: id }, { toOutletId: id }] } });
      if (inTransit) throw ApiError.conflict("Finish or cancel this outlet's open stock transfers first");
    }
    const outlet = await tx.outlet.update({ where: { id }, data: { isActive } });
    // Access depends on active outlets: refresh everyone's cached access.
    invalidateUserCache();
    await audit(tx, { action: isActive ? "outlet.reactivated" : "outlet.deactivated", entityType: "outlet", entityId: id, outletId: id, before: { isActive: before.isActive }, after: { isActive, reason: reason ?? null }, userId });
    return outlet;
  });
}

export async function addMember(outletId: string, input: { userId: string; role: "MANAGER" | "STAFF" }, actorId?: string | null) {
  return prisma.$transaction(async (tx) => {
    if (!(await tx.outlet.findUnique({ where: { id: outletId } }))) throw ApiError.notFound("Outlet");
    await assertUser(tx, input.userId);
    const m = await tx.outletMember.upsert({
      where: { outletId_userId: { outletId, userId: input.userId } },
      create: { outletId, userId: input.userId, role: input.role },
      update: { role: input.role, isActive: true },
    });
    invalidateUserCache(input.userId);
    await audit(tx, { action: input.role === "MANAGER" ? "outlet.manager_assigned" : "outlet.member_added", entityType: "outletMember", entityId: m.id, outletId, after: { userId: input.userId, role: input.role }, userId: actorId });
    return m;
  });
}

export async function updateMember(outletId: string, memberId: string, input: { role?: "MANAGER" | "STAFF"; isActive?: boolean }, actorId?: string | null) {
  return prisma.$transaction(async (tx) => {
    const before = await tx.outletMember.findFirst({ where: { id: memberId, outletId } });
    if (!before) throw ApiError.notFound("Member");
    const m = await tx.outletMember.update({ where: { id: memberId }, data: input });
    invalidateUserCache(m.userId);
    await audit(tx, { action: "outlet.member_changed", entityType: "outletMember", entityId: m.id, outletId, before: { role: before.role, isActive: before.isActive }, after: input, userId: actorId });
    return m;
  });
}

export async function removeMember(outletId: string, memberId: string, actorId?: string | null) {
  return prisma.$transaction(async (tx) => {
    const m = await tx.outletMember.findFirst({ where: { id: memberId, outletId } });
    if (!m) throw ApiError.notFound("Member");
    await tx.outletMember.delete({ where: { id: memberId } });
    invalidateUserCache(m.userId);
    await audit(tx, { action: "outlet.member_removed", entityType: "outletMember", entityId: memberId, outletId, before: { userId: m.userId, role: m.role }, userId: actorId });
  });
}

/** Startup: every outlet has its till account (outlets created before the chart existed). */
export async function ensureOutletSetup() {
  const outlets = await prisma.outlet.findMany();
  for (const o of outlets) {
    await prisma.$transaction((tx) => ensureCashAccount(tx, o).then(() => undefined));
  }
}
