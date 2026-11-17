import type { Outlet } from "@prisma/client";
import { Prisma } from "@prisma/client";
import type { Request } from "express";
import type { AuthUser } from "../middleware/auth";
import { ApiError } from "./http";
import { prisma, type Tx } from "./prisma";

/**
 * Outlet boundaries. Every outlet-specific read narrows to an OutletScope and
 * every write resolves (and checks) one outlet here, on the server. The outlet
 * the browser selected is only a request: it's honoured when the user may use
 * that outlet and refused otherwise.
 *
 * Scope: `null` means the whole organisation (consolidated); an array means
 * exactly those outlets.
 */
export type OutletScope = string[] | null;

/** Header the web app sends with the outlet picked in the header selector ("all" or an outlet id). */
export const OUTLET_HEADER = "x-outlet-id";

/** Outlets this user may see: null = all of them. */
export function accessibleOutlets(user: AuthUser | undefined): OutletScope {
  if (!user) return [];
  return user.allOutlets ? null : user.outletIds;
}

export function canAccessOutlet(user: AuthUser | undefined, outletId: string): boolean {
  if (!user) return false;
  return user.allOutlets || user.outletIds.includes(outletId);
}

/** The outlet the request asked for: header or ?outletId=, "all"/empty meaning none in particular. */
export function requestedOutlet(req: Request): string | null {
  const q = typeof req.query.outletId === "string" ? req.query.outletId : undefined;
  const h = req.headers[OUTLET_HEADER];
  const v = (q ?? (Array.isArray(h) ? h[0] : h) ?? "").trim();
  return v && v !== "all" ? v : null;
}

/**
 * What a list or report should cover: the selected outlet (if the user may see
 * it), otherwise everything the user may see. Asking for an outlet you can't see
 * is a 403, never a silent widening.
 */
export function requestScope(req: Request): OutletScope {
  const wanted = requestedOutlet(req);
  if (wanted) {
    if (!canAccessOutlet(req.user, wanted)) throw ApiError.forbidden("You don't have access to that outlet");
    return [wanted];
  }
  return accessibleOutlets(req.user);
}

/** True when the request covers the whole organisation (owner/admin with "All outlets"). */
export const isConsolidated = (scope: OutletScope) => scope === null;

/** Prisma filter for models with an `outletId` column. */
export function scopeWhere(scope: OutletScope): { outletId?: { in: string[] } } {
  return scope ? { outletId: { in: scope } } : {};
}

/** SQL filter on a table alias's "outletId" (journal entries, documents...). */
export function scopeSql(scope: OutletScope, alias: string): Prisma.Sql {
  return scope ? Prisma.sql`${Prisma.raw(`${alias}."outletId"`)} = ANY(${scope})` : Prisma.sql`TRUE`;
}

/** A record from another outlet is reported as "not found", so ids can't be probed. */
export function assertVisible(req: Request, outletId: string | null | undefined, what = "Record") {
  if (!outletId) {
    // Organisation-level records (no outlet) are for people who see the whole business.
    if (!req.user?.allOutlets) throw ApiError.notFound(what);
    return;
  }
  if (!canAccessOutlet(req.user, outletId)) throw ApiError.notFound(what);
}

/** Refuse writes to an outlet that has been deactivated. */
export function assertActive(outlet: Pick<Outlet, "isActive" | "name">) {
  if (!outlet.isActive) throw ApiError.conflict(`${outlet.name} is deactivated; it can't take new transactions`);
}

/**
 * The outlet a new record belongs to. Order: the outlet named in the body, the
 * outlet selected in the header, the user's only outlet, or the only active
 * outlet. Then: the user must have access, and the outlet must be active.
 */
export async function resolveWriteOutlet(req: Request, explicit?: string | null, db: Tx | typeof prisma = prisma): Promise<Outlet> {
  let id = explicit || requestedOutlet(req);
  if (!id && req.user && !req.user.allOutlets && req.user.outletIds.length === 1) id = req.user.outletIds[0]!;
  if (!id) {
    const active = await db.outlet.findMany({ where: { isActive: true }, take: 2, orderBy: { createdAt: "asc" } });
    if (active.length === 1) id = active[0]!.id;
    else throw ApiError.badRequest("Choose the outlet for this record");
  }
  if (!canAccessOutlet(req.user, id)) throw ApiError.forbidden("You don't have access to that outlet");
  const outlet = await db.outlet.findUnique({ where: { id } });
  if (!outlet) throw ApiError.badRequest("That outlet doesn't exist");
  assertActive(outlet);
  return outlet;
}

/** The first active outlet, for background jobs and imports with no user (recurring bills, seed). */
export async function defaultOutlet(db: Tx | typeof prisma = prisma): Promise<Outlet> {
  const o = await db.outlet.findFirst({ where: { isActive: true }, orderBy: { createdAt: "asc" } });
  if (!o) throw new Error("No active outlet. Create one in Settings › Outlets.");
  return o;
}

/**
 * Router.param guard: loads a record's outlet and 404s if the user can't see it.
 * `load` returns the outlet id, null for organisation-level records, or
 * undefined when the record doesn't exist (the route then reports that itself).
 */
export function outletParamGuard(load: (id: string) => Promise<string | null | undefined>, what: string) {
  return async (req: Request, _res: unknown, next: (err?: unknown) => void, id: string) => {
    try {
      const outletId = await load(id);
      if (outletId !== undefined) assertVisible(req, outletId, what);
      next();
    } catch (err) {
      next(err);
    }
  };
}
