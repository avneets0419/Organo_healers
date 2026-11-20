import { Router } from "express";
import type { Prisma as P } from "@prisma/client";
import { categoryInput, PRODUCT_KINDS, productInput, productListQuery, productUpdateInput } from "@organo/shared";
import { z } from "zod";

import { ApiError, created, handler, ok, pageMeta, param, parse } from "../../lib/http";
import { Prisma, prisma } from "../../lib/prisma";
import { serialize } from "../../lib/serialize";
import { audit } from "../../lib/audit";
import { canAccessOutlet, requestScope, resolveWriteOutlet, type OutletScope } from "../../lib/outlets";
import { requirePermission } from "../../middleware/auth";
import { createProduct, productSearchWhere, updateProduct } from "./products.service";

export const productsRouter = Router();
export const categoriesRouter = Router();

const productSelect = {
  id: true, sku: true, name: true, description: true, kind: true, unit: true, mrp: true, sellingPrice: true,
  costPrice: true, taxRate: true, hsnCode: true, trackStock: true, stockQuantity: true, lowStockThreshold: true,
  imageUrl: true, attributes: true, active: true, categoryId: true, updatedAt: true, createdAt: true,
  category: { select: { id: true, name: true, slug: true } },
} satisfies P.ProductSelect;

/** Outlet filter for raw SQL on "OutletStock" s. */
const stockScope = (scope: OutletScope) => (scope ? Prisma.sql`AND s."outletId" = ANY(${scope})` : Prisma.sql``);

/**
 * Stock as the caller sees it: the organisation total for "All outlets", the
 * outlet's own quantity for one outlet. `outletStocks` lists each visible outlet.
 */
async function withScopedStock<T extends { id: string; stockQuantity: Prisma.Decimal; lowStockThreshold: Prisma.Decimal | null }>(rows: T[], scope: OutletScope) {
  const stocks = rows.length
    ? await prisma.outletStock.findMany({
        where: { productId: { in: rows.map((r) => r.id) }, ...(scope ? { outletId: { in: scope } } : {}) },
        select: { productId: true, outletId: true, quantity: true, lowStockThreshold: true, outlet: { select: { name: true, code: true, isActive: true } } },
        orderBy: { outlet: { createdAt: "asc" } },
      })
    : [];
  return rows.map((r) => {
    const mine = stocks.filter((s) => s.productId === r.id);
    const quantity = scope ? mine.reduce((t, s) => t.plus(s.quantity), new Prisma.Decimal(0)) : r.stockQuantity;
    const threshold = scope && scope.length === 1 ? (mine[0]?.lowStockThreshold ?? r.lowStockThreshold) : r.lowStockThreshold;
    return {
      ...r,
      stockQuantity: quantity,
      lowStockThreshold: threshold,
      outletStocks: mine.map((s) => ({ outletId: s.outletId, name: s.outlet.name, code: s.outlet.code, quantity: s.quantity.toString(), lowStockThreshold: (s.lowStockThreshold ?? r.lowStockThreshold)?.toString() ?? null })),
    };
  });
}

productsRouter.get(
  "/",
  handler(async (req, res) => {
    const q = parse(productListQuery, req.query);
    const where: P.ProductWhereInput = {
      ...productSearchWhere(q.q),
      ...(q.categoryId ? { categoryId: q.categoryId } : {}),
      ...(q.kind ? { kind: q.kind } : {}),
      ...(q.active === "all" ? {} : { active: q.active === "true" }),
    };
    const scope = requestScope(req);
    if (q.stock === "out") {
      if (!scope) Object.assign(where, { trackStock: true, stockQuantity: { lte: 0 } });
      else {
        const rows = await prisma.$queryRaw<Array<{ id: string }>>`
          SELECT p.id FROM "Product" p LEFT JOIN "OutletStock" s ON s."productId" = p.id ${stockScope(scope)}
          WHERE p."trackStock" GROUP BY p.id HAVING COALESCE(SUM(s."quantity"), 0) <= 0`;
        Object.assign(where, { id: { in: rows.map((r) => r.id) } });
      }
    }
    if (q.stock === "low") {
      // Low at any outlet in view: that outlet's own threshold, else the product's.
      const rows = await prisma.$queryRaw<Array<{ id: string }>>`
        SELECT DISTINCT p.id FROM "Product" p JOIN "OutletStock" s ON s."productId" = p.id ${stockScope(scope)}
        WHERE p."trackStock" AND COALESCE(s."lowStockThreshold", p."lowStockThreshold") IS NOT NULL AND s."quantity" <= COALESCE(s."lowStockThreshold", p."lowStockThreshold")`;
      Object.assign(where, { id: { in: rows.map((r) => r.id) } });
    }
    const total = await prisma.product.count({ where });
    let rows;
    if (q.sort === "stock" && scope) {
      // Sorting by an outlet's quantity: order the ids in SQL, then load that page.
      const ids = (await prisma.product.findMany({ where, select: { id: true } })).map((r) => r.id);
      const ordered = ids.length
        ? await prisma.$queryRaw<Array<{ id: string }>>`
            SELECT p.id FROM "Product" p LEFT JOIN "OutletStock" s ON s."productId" = p.id ${stockScope(scope)}
            WHERE p.id = ANY(${ids}) GROUP BY p.id ORDER BY COALESCE(SUM(s."quantity"), 0) ASC, p."name" ASC
            LIMIT ${q.pageSize} OFFSET ${(q.page - 1) * q.pageSize}`
        : [];
      const page = await prisma.product.findMany({ where: { id: { in: ordered.map((o) => o.id) } }, select: productSelect });
      rows = ordered.map((o) => page.find((p) => p.id === o.id)!).filter(Boolean);
    } else {
      const orderBy: P.ProductOrderByWithRelationInput[] =
        q.sort === "price" ? [{ sellingPrice: "asc" }] : q.sort === "stock" ? [{ stockQuantity: "asc" }] : q.sort === "updated" ? [{ updatedAt: "desc" }] : [{ name: "asc" }];
      rows = await prisma.product.findMany({ where, orderBy, skip: (q.page - 1) * q.pageSize, take: q.pageSize, select: productSelect });
    }
    ok(res, serialize(await withScopedStock(rows, scope)), pageMeta(q.page, q.pageSize, total));
  }),
);

productsRouter.get(
  "/summary",
  handler(async (req, res) => {
    const scope = requestScope(req);
    // Per product: quantity in view, and the threshold (an outlet's own, else the product's) when one outlet is in view.
    const perProduct = Prisma.sql`
      SELECT p.id, p."sellingPrice", p."costPrice",
             COALESCE(SUM(s."quantity"), 0) AS qty,
             BOOL_OR(s."quantity" > 0 AND COALESCE(s."lowStockThreshold", p."lowStockThreshold") IS NOT NULL AND s."quantity" <= COALESCE(s."lowStockThreshold", p."lowStockThreshold")) AS low
      FROM "Product" p LEFT JOIN "OutletStock" s ON s."productId" = p.id ${stockScope(scope)}
      WHERE p.active AND p."trackStock" GROUP BY p.id`;
    const [total, active, agg] = await Promise.all([
      prisma.product.count(),
      prisma.product.count({ where: { active: true } }),
      prisma.$queryRaw<Array<{ out: bigint; low: bigint; retail: Prisma.Decimal | null; cost: Prisma.Decimal | null }>>`
        SELECT COUNT(*) FILTER (WHERE x.qty <= 0)::bigint AS out, COUNT(*) FILTER (WHERE x.low)::bigint AS low,
               SUM(GREATEST(x.qty, 0) * x."sellingPrice") AS retail, SUM(GREATEST(x.qty, 0) * COALESCE(x."costPrice", 0)) AS cost
        FROM (${perProduct}) x`,
    ]);
    const out = Number(agg[0]?.out ?? 0);
    const low = [{ n: agg[0]?.low ?? 0n }];
    const value = [{ retail: agg[0]?.retail ?? null, cost: agg[0]?.cost ?? null }];
    ok(res, {
      total,
      active,
      outOfStock: out,
      lowStock: Number(low[0]?.n ?? 0),
      stockValueRetail: value[0]?.retail?.toString() ?? "0",
      stockValueCost: value[0]?.cost?.toString() ?? "0",
    });
  }),
);

productsRouter.get(
  "/:id",
  handler(async (req, res) => {
    const id = param(req, "id");
    const p0 = await prisma.product.findUnique({ where: { id }, select: productSelect });
    if (!p0) throw ApiError.notFound("Product");
    const scope = requestScope(req);
    const [p] = await withScopedStock([p0], scope);
    const [prices, movements, sales] = await Promise.all([
      prisma.productPrice.findMany({ where: { productId: id }, orderBy: { effectiveAt: "desc" }, take: 50, include: { user: { select: { name: true } } } }),
      prisma.inventoryMovement.findMany({
        where: { productId: id, ...(scope ? { outletId: { in: scope } } : {}) },
        orderBy: { createdAt: "desc" },
        take: 100,
        include: {
          user: { select: { name: true } },
          document: { select: { id: true, number: true, type: true } },
          outlet: { select: { id: true, name: true, code: true } },
          transfer: { select: { id: true, number: true } },
        },
      }),
      prisma.documentItem.aggregate({
        where: { productId: id, document: { type: "INVOICE", status: { not: "CANCELLED" }, ...(scope ? { outletId: { in: scope } } : {}) } },
        _sum: { quantity: true, total: true },
      }),
    ]);
    ok(res, {
      ...(serialize(p) as object),
      prices: serialize(prices),
      movements: serialize(movements),
      sales: { quantity: sales._sum.quantity?.toString() ?? "0", revenue: sales._sum.total?.toString() ?? "0" },
    });
  }),
);

productsRouter.post(
  "/",
  requirePermission("inventory:write"),
  handler(async (req, res) => {
    const data = parse(productInput, req.body);
    // Opening stock lands at the outlet you're working in.
    const picked = typeof req.body?.outletId === "string" ? (req.body.outletId as string) : undefined;
    const outlet = data.openingStock && Number(data.openingStock) > 0 ? await resolveWriteOutlet(req, picked) : null;
    created(res, serialize(await createProduct(data, req.user?.id, outlet?.id)));
  }),
);

/** An outlet's own low-stock level for a product (empty = use the product's). */
productsRouter.patch(
  "/:id/outlets/:outletId",
  requirePermission("inventory:write"),
  handler(async (req, res) => {
    const productId = param(req, "id");
    const outletId = param(req, "outletId");
    if (!canAccessOutlet(req.user, outletId)) throw ApiError.notFound("Outlet");
    const { lowStockThreshold } = parse(z.object({ lowStockThreshold: z.string().regex(/^\d+(\.\d{1,3})?$/).nullable() }), req.body);
    const row = await prisma.$transaction(async (tx) => {
      const r = await tx.outletStock.upsert({
        where: { outletId_productId: { outletId, productId } },
        create: { outletId, productId, lowStockThreshold },
        update: { lowStockThreshold },
      });
      await audit(tx, { action: "stock.threshold_changed", entityType: "product", entityId: productId, outletId, after: { lowStockThreshold }, userId: req.user?.id });
      return r;
    });
    ok(res, serialize(row));
  }),
);

productsRouter.patch(
  "/:id",
  requirePermission("inventory:write"),
  handler(async (req, res) => ok(res, serialize(await updateProduct(param(req, "id"), parse(productUpdateInput, req.body), req.user?.id)))),
);

productsRouter.post(
  "/:id/duplicate",
  requirePermission("inventory:write"),
  handler(async (req, res) => {
    const src = await prisma.product.findUnique({ where: { id: param(req, "id") } });
    if (!src) throw ApiError.notFound("Product");
    let sku = `${src.sku}-COPY`;
    for (let i = 2; await prisma.product.findUnique({ where: { sku } }); i++) sku = `${src.sku}-COPY${i}`;
    const p = await createProduct(
      parse(productInput, {
        ...src,
        sku,
        name: `${src.name} (copy)`,
        mrp: src.mrp?.toString() ?? null,
        sellingPrice: src.sellingPrice.toString(),
        costPrice: src.costPrice?.toString() ?? null,
        taxRate: src.taxRate.toString(),
        lowStockThreshold: src.lowStockThreshold?.toString() ?? null,
        attributes: src.attributes ?? {},
        priceNote: `Duplicated from ${src.sku}`,
      }),
      req.user?.id,
    );
    created(res, serialize(p));
  }),
);

/**
 * CSV import (rows parsed client-side). Upserts by SKU; new SKUs are created with
 * optional opening stock, existing ones are updated through the normal service so
 * price changes land in price history. Invalid rows are reported, not fatal.
 */
productsRouter.post(
  "/import",
  requirePermission("inventory:write"),
  handler(async (req, res) => {
    const { rows } = parse(z.object({ rows: z.array(z.record(z.string(), z.string())).min(1).max(1000) }), req.body);
    const cats = await prisma.category.findMany();
    const catFor = (v?: string) => {
      const t = v?.trim().toLowerCase();
      if (!t) return null;
      return cats.find((c) => c.slug === t || c.name.toLowerCase() === t)?.id ?? null;
    };
    const ATTR_KEYS = ["localName", "scientificName", "bagSize", "height", "plantType", "series", "potSize", "dimensions", "material", "color", "packOf", "brand", "serviceType", "materialType"];
    let created = 0;
    let updated = 0;
    const errors: Array<{ row: number; sku?: string; message: string }> = [];
    for (const [i, r] of rows.entries()) {
      const kind = (r.kind ?? r.type ?? "").trim().toUpperCase();
      const candidate = {
        sku: r.sku,
        name: r.name,
        kind: (PRODUCT_KINDS as readonly string[]).includes(kind) ? kind : "OTHER",
        categoryId: catFor(r.category),
        unit: r.unit || "pc",
        mrp: r.mrp || null,
        sellingPrice: r.sellingPrice || r.price || "0",
        costPrice: r.costPrice || r.cost || null,
        taxRate: r.taxRate || r.gst || "0",
        hsnCode: r.hsnCode || null,
        description: r.description || null,
        attributes: Object.fromEntries(ATTR_KEYS.filter((k) => r[k]).map((k) => [k, r[k]])),
        openingStock: r.openingStock || r.stock || undefined,
        priceNote: "CSV import",
      };
      const parsed = productInput.safeParse(candidate);
      if (!parsed.success) {
        errors.push({ row: i + 2, sku: r.sku, message: parsed.error.issues.map((x) => `${x.path.join(".")}: ${x.message}`).join("; ") });
        continue;
      }
      try {
        const existing = await prisma.product.findUnique({ where: { sku: parsed.data.sku } });
        if (existing) {
          const { openingStock: _o, sku: _s, ...rest } = parsed.data;
          await updateProduct(existing.id, rest, req.user?.id);
          updated++;
        } else {
          await createProduct(parsed.data, req.user?.id);
          created++;
        }
      } catch (e) {
        errors.push({ row: i + 2, sku: r.sku, message: e instanceof Error ? e.message : "Failed" });
      }
    }
    ok(res, { created, updated, errors });
  }),
);

// ─── Categories ──────────────────────────────────────────────────────────────

function slugify(s: string) {
  return s.toLowerCase().replace(/&/g, "and").replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "");
}

categoriesRouter.get(
  "/",
  handler(async (_req, res) => {
    const cats = await prisma.category.findMany({ orderBy: [{ sortOrder: "asc" }, { name: "asc" }], include: { _count: { select: { products: true } } } });
    ok(res, serialize(cats.map(({ _count, ...c }) => ({ ...c, productCount: _count.products }))));
  }),
);

categoriesRouter.post(
  "/",
  requirePermission("inventory:write"),
  handler(async (req, res) => {
    const data = parse(categoryInput, req.body);
    created(res, serialize(await prisma.category.create({ data: { ...data, slug: slugify(data.name) } })));
  }),
);

categoriesRouter.patch(
  "/:id",
  requirePermission("inventory:write"),
  handler(async (req, res) => {
    const data = parse(categoryInput.partial(), req.body);
    ok(res, serialize(await prisma.category.update({ where: { id: param(req, "id") }, data })));
  }),
);

categoriesRouter.delete(
  "/:id",
  requirePermission("inventory:write"),
  handler(async (req, res) => {
    const id = param(req, "id");
    const count = await prisma.product.count({ where: { categoryId: id } });
    if (count) throw ApiError.conflict(`${count} products use this category. Move them first or deactivate the category.`);
    await prisma.category.delete({ where: { id } });
    ok(res, { deleted: true });
  }),
);

