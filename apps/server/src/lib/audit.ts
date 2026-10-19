import type { Prisma } from "@prisma/client";
import type { Db } from "./prisma";

export interface AuditInput {
  action: string; // "journal.posted", "account.updated"...
  entityType: string;
  entityId: string;
  /** Outlet the action concerns, when it concerns one. */
  outletId?: string | null;
  before?: Prisma.InputJsonValue | null;
  after?: Prisma.InputJsonValue | null;
  userId?: string | null;
}

/**
 * Append-only before/after record for accounting changes. Always call it with the
 * transaction client of the change itself, so the change and its audit row commit
 * or roll back together. The table rejects updates and deletes at the database.
 */
export async function audit(db: Db, input: AuditInput) {
  await db.auditLog.create({
    data: {
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId,
      outletId: input.outletId ?? null,
      before: input.before ?? undefined,
      after: input.after ?? undefined,
      userId: input.userId ?? null,
    },
  });
}
