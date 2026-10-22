import type { z } from "zod";
import type { accountGroupInput, accountGroupUpdateInput, accountInput, accountUpdateInput } from "@organo/shared";
import { audit } from "../../lib/audit";
import { ApiError } from "../../lib/http";
import { prisma } from "../../lib/prisma";
import { accountBalances } from "./queries";

/** Groups (tree order) and accounts, each account with its signed balance today. */
export async function chartOfAccounts() {
  const [groups, accounts, balances, used] = await Promise.all([
    prisma.accountGroup.findMany({ orderBy: [{ sortOrder: "asc" }, { name: "asc" }] }),
    prisma.account.findMany({ orderBy: { code: "asc" } }),
    accountBalances(),
    prisma.journalLine.groupBy({ by: ["accountId"], _count: true }),
  ]);
  const usedSet = new Set(used.map((u) => u.accountId));
  return {
    groups,
    accounts: accounts.map((a) => {
      const b = balances.get(a.id);
      return {
        ...a,
        balance: b ? b.debit.minus(b.credit).toFixed(2) : "0.00",
        hasEntries: usedSet.has(a.id),
      };
    }),
  };
}

export async function createAccount(input: z.output<typeof accountInput>, userId?: string) {
  return prisma.$transaction(async (tx) => {
    const group = await tx.accountGroup.findUnique({ where: { id: input.groupId } });
    if (!group) throw ApiError.badRequest("Group not found");
    if (input.kind === "BANK" || input.kind === "CASH") {
      if (group.nature !== "ASSET") throw ApiError.badRequest("Bank and cash accounts belong under an asset group");
    }
    const account = await tx.account.create({
      data: { code: input.code, name: input.name, groupId: group.id, nature: group.nature, kind: input.kind, description: input.description },
    });
    await audit(tx, { action: "account.created", entityType: "account", entityId: account.id, after: { code: account.code, name: account.name, groupId: group.id, kind: account.kind }, userId });
    return account;
  });
}

export async function updateAccount(id: string, input: z.output<typeof accountUpdateInput>, userId?: string) {
  return prisma.$transaction(async (tx) => {
    const current = await tx.account.findUnique({ where: { id } });
    if (!current) throw ApiError.notFound("Account");
    const data: Record<string, unknown> = {};
    if (input.code !== undefined) data.code = input.code;
    if (input.name !== undefined) data.name = input.name;
    if (input.description !== undefined) data.description = input.description;
    if (input.groupId !== undefined && input.groupId !== current.groupId) {
      const group = await tx.accountGroup.findUnique({ where: { id: input.groupId } });
      if (!group) throw ApiError.badRequest("Group not found");
      // Moving across natures would silently move history between P&L and balance sheet.
      if (group.nature !== current.nature) throw ApiError.badRequest(`This is a ${current.nature.toLowerCase()} account; it can only move to another ${current.nature.toLowerCase()} group`);
      data.groupId = group.id;
    }
    if (input.kind !== undefined && input.kind !== current.kind) {
      if (current.systemKey) throw ApiError.conflict("The type of a system account can't be changed");
      const used = await tx.journalLine.count({ where: { accountId: id } });
      if (used) throw ApiError.conflict("The type can't change once the account has entries");
      data.kind = input.kind;
    }
    if (input.active !== undefined && input.active !== current.active) {
      if (current.systemKey && !input.active) throw ApiError.conflict("System accounts are used by automatic postings and can't be deactivated");
      data.active = input.active;
    }
    const account = await tx.account.update({ where: { id }, data });
    await audit(tx, {
      action: "account.updated",
      entityType: "account",
      entityId: id,
      before: { code: current.code, name: current.name, groupId: current.groupId, kind: current.kind, active: current.active, description: current.description },
      after: { code: account.code, name: account.name, groupId: account.groupId, kind: account.kind, active: account.active, description: account.description },
      userId,
    });
    return account;
  });
}

export async function deleteAccount(id: string, userId?: string) {
  await prisma.$transaction(async (tx) => {
    const current = await tx.account.findUnique({ where: { id } });
    if (!current) throw ApiError.notFound("Account");
    if (current.systemKey) throw ApiError.conflict("System accounts can't be deleted");
    const used = await tx.journalLine.count({ where: { accountId: id } });
    if (used) throw ApiError.conflict("This account has entries (including drafts), so it can't be deleted. Deactivate it instead.");
    await tx.account.delete({ where: { id } });
    await audit(tx, { action: "account.deleted", entityType: "account", entityId: id, before: { code: current.code, name: current.name }, userId });
  });
}

export async function createGroup(input: z.output<typeof accountGroupInput>, userId?: string) {
  return prisma.$transaction(async (tx) => {
    const parent = await tx.accountGroup.findUnique({ where: { id: input.parentId } });
    if (!parent) throw ApiError.badRequest("Parent group not found");
    const group = await tx.accountGroup.create({ data: { name: input.name, nature: parent.nature, parentId: parent.id, sortOrder: input.sortOrder ?? 99 } });
    await audit(tx, { action: "accountGroup.created", entityType: "accountGroup", entityId: group.id, after: { name: group.name, parentId: parent.id }, userId });
    return group;
  });
}

export async function updateGroup(id: string, input: z.output<typeof accountGroupUpdateInput>, userId?: string) {
  return prisma.$transaction(async (tx) => {
    const current = await tx.accountGroup.findUnique({ where: { id } });
    if (!current) throw ApiError.notFound("Group");
    const group = await tx.accountGroup.update({ where: { id }, data: { name: input.name, sortOrder: input.sortOrder } });
    await audit(tx, { action: "accountGroup.updated", entityType: "accountGroup", entityId: id, before: { name: current.name, sortOrder: current.sortOrder }, after: { name: group.name, sortOrder: group.sortOrder }, userId });
    return group;
  });
}

export async function deleteGroup(id: string, userId?: string) {
  await prisma.$transaction(async (tx) => {
    const current = await tx.accountGroup.findUnique({ where: { id }, include: { _count: { select: { accounts: true, children: true } } } });
    if (!current) throw ApiError.notFound("Group");
    if (current.isSystem) throw ApiError.conflict("Built-in groups can't be deleted");
    if (current._count.accounts || current._count.children) throw ApiError.conflict("Move or delete the accounts and sub-groups in this group first");
    await tx.accountGroup.delete({ where: { id } });
    await audit(tx, { action: "accountGroup.deleted", entityType: "accountGroup", entityId: id, before: { name: current.name }, userId });
  });
}
