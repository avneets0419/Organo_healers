import type { AccountKind, AccountNature } from "@prisma/client";
import { DEFAULT_VENDOR_CATEGORIES } from "@organo/shared";
import { logger } from "../../lib/logger";
import { prisma } from "../../lib/prisma";

/**
 * Default chart of accounts for a plant studio. System groups and system accounts
 * (those with a systemKey) are what posting rules rely on, so they are ensured on
 * every start: missing ones are created, existing ones are never overwritten
 * (people may rename them). The other defaults are created once, on a fresh book.
 */

interface GroupDef {
  key: string;
  name: string;
  nature: AccountNature;
  parent?: string;
  sortOrder: number;
}

export const DEFAULT_GROUPS: GroupDef[] = [
  { key: "assets", name: "Assets", nature: "ASSET", sortOrder: 1 },
  { key: "current_assets", name: "Current Assets", nature: "ASSET", parent: "assets", sortOrder: 1 },
  { key: "cash_in_hand", name: "Cash-in-Hand", nature: "ASSET", parent: "current_assets", sortOrder: 1 },
  { key: "bank_accounts", name: "Bank Accounts", nature: "ASSET", parent: "current_assets", sortOrder: 2 },
  { key: "sundry_debtors", name: "Sundry Debtors", nature: "ASSET", parent: "current_assets", sortOrder: 3 },
  { key: "stock_in_hand", name: "Stock-in-Hand", nature: "ASSET", parent: "current_assets", sortOrder: 4 },
  { key: "input_taxes", name: "Duties & Taxes (Input)", nature: "ASSET", parent: "current_assets", sortOrder: 5 },
  { key: "advances_given", name: "Loans & Advances (Asset)", nature: "ASSET", parent: "current_assets", sortOrder: 6 },
  { key: "fixed_assets", name: "Fixed Assets", nature: "ASSET", parent: "assets", sortOrder: 2 },

  { key: "liabilities", name: "Liabilities", nature: "LIABILITY", sortOrder: 2 },
  { key: "current_liabilities", name: "Current Liabilities", nature: "LIABILITY", parent: "liabilities", sortOrder: 1 },
  { key: "sundry_creditors", name: "Sundry Creditors", nature: "LIABILITY", parent: "current_liabilities", sortOrder: 1 },
  { key: "output_taxes", name: "Duties & Taxes (Output)", nature: "LIABILITY", parent: "current_liabilities", sortOrder: 2 },
  { key: "provisions", name: "Provisions & Outstanding Expenses", nature: "LIABILITY", parent: "current_liabilities", sortOrder: 3 },
  { key: "loans", name: "Loans (Liability)", nature: "LIABILITY", parent: "liabilities", sortOrder: 2 },

  { key: "equity", name: "Capital & Equity", nature: "EQUITY", sortOrder: 3 },

  { key: "income", name: "Income", nature: "INCOME", sortOrder: 4 },
  { key: "sales_accounts", name: "Sales Accounts", nature: "INCOME", parent: "income", sortOrder: 1 },
  { key: "indirect_income", name: "Indirect Income", nature: "INCOME", parent: "income", sortOrder: 2 },

  { key: "expenses", name: "Expenses", nature: "EXPENSE", sortOrder: 5 },
  { key: "purchase_accounts", name: "Purchase Accounts", nature: "EXPENSE", parent: "expenses", sortOrder: 1 },
  { key: "direct_expenses", name: "Direct Expenses", nature: "EXPENSE", parent: "expenses", sortOrder: 2 },
  { key: "indirect_expenses", name: "Indirect Expenses", nature: "EXPENSE", parent: "expenses", sortOrder: 3 },
];

interface AccountDef {
  code: string;
  name: string;
  group: string;
  kind?: AccountKind;
  systemKey?: string;
  description?: string;
}

/** Accounts posting rules depend on. Ensured on every start. */
export const SYSTEM_ACCOUNTS: AccountDef[] = [
  { code: "1000", name: "Cash in Hand", group: "cash_in_hand", kind: "CASH", systemKey: "CASH" },
  { code: "1010", name: "Bank Account", group: "bank_accounts", kind: "BANK", systemKey: "BANK_DEFAULT" },
  { code: "1100", name: "Accounts Receivable", group: "sundry_debtors", kind: "RECEIVABLE", systemKey: "AR", description: "What customers owe. Each line names the customer." },
  { code: "1200", name: "Stock in Hand", group: "stock_in_hand", kind: "STOCK", systemKey: "STOCK" },
  { code: "1300", name: "Input CGST", group: "input_taxes", kind: "TAX_INPUT_CGST", systemKey: "INPUT_CGST" },
  { code: "1301", name: "Input SGST", group: "input_taxes", kind: "TAX_INPUT_SGST", systemKey: "INPUT_SGST" },
  { code: "1302", name: "Input IGST", group: "input_taxes", kind: "TAX_INPUT_IGST", systemKey: "INPUT_IGST" },
  { code: "2000", name: "Accounts Payable", group: "sundry_creditors", kind: "PAYABLE", systemKey: "AP", description: "What we owe vendors. Each line names the vendor." },
  { code: "2100", name: "Output CGST", group: "output_taxes", kind: "TAX_OUTPUT_CGST", systemKey: "OUTPUT_CGST" },
  { code: "2101", name: "Output SGST", group: "output_taxes", kind: "TAX_OUTPUT_SGST", systemKey: "OUTPUT_SGST" },
  { code: "2102", name: "Output IGST", group: "output_taxes", kind: "TAX_OUTPUT_IGST", systemKey: "OUTPUT_IGST" },
  { code: "3000", name: "Capital", group: "equity", systemKey: "CAPITAL" },
  { code: "3200", name: "Retained Earnings", group: "equity", systemKey: "RETAINED" },
  { code: "3900", name: "Opening Balance Adjustment", group: "equity", kind: "OPENING_BALANCE", systemKey: "OPENING_BALANCE", description: "Balancing side of opening balances. Should net to the owner's capital once all openings are entered." },
  { code: "4000", name: "Sales: Plants & Goods", group: "sales_accounts", kind: "SALES", systemKey: "SALES" },
  { code: "4010", name: "Service Revenue", group: "sales_accounts", kind: "SALES", systemKey: "SALES_SERVICE", description: "Labour, installation and maintenance billed to customers." },
  { code: "4900", name: "Sales Returns", group: "sales_accounts", kind: "SALES", systemKey: "SALES_RETURNS" },
  { code: "5000", name: "Purchases", group: "purchase_accounts", kind: "PURCHASES", systemKey: "PURCHASES" },
  { code: "5050", name: "Purchase Returns", group: "purchase_accounts", kind: "PURCHASES", systemKey: "PURCHASE_RETURNS" },
  { code: "6900", name: "Round Off", group: "indirect_expenses", kind: "ROUND_OFF", systemKey: "ROUND_OFF" },
  // Labour: wages earned are expensed when payroll is approved or a job is completed,
  // owed through Wages Payable until paid; advances are an asset until recovered.
  { code: "5130", name: "Wages: Regular Labour", group: "direct_expenses", systemKey: "LABOUR_WAGES", description: "Approved payroll of regular workers, by outlet." },
  { code: "5140", name: "Contract Labour", group: "direct_expenses", systemKey: "LABOUR_CONTRACT", description: "Occasional labour on completed jobs, by outlet." },
  { code: "2210", name: "Wages Payable", group: "provisions", systemKey: "WAGES_PAYABLE", description: "Wages earned by workers and not yet paid." },
  { code: "1160", name: "Advances to Labour", group: "advances_given", systemKey: "LABOUR_ADVANCE", description: "Advances paid to workers, until recovered from their wages." },
];

/** Useful starting accounts, created only when the book is empty. */
export const STARTER_ACCOUNTS: AccountDef[] = [
  { code: "1150", name: "Advances to Suppliers", group: "advances_given" },
  { code: "1500", name: "Fixed Assets", group: "fixed_assets" },
  { code: "2200", name: "Outstanding Expenses", group: "provisions" },
  { code: "2300", name: "Loans", group: "loans" },
  { code: "3100", name: "Drawings", group: "equity" },
  { code: "4100", name: "Other Income", group: "indirect_income" },
  { code: "5100", name: "Transportation & Freight", group: "direct_expenses" },
  { code: "5110", name: "Labour", group: "direct_expenses" },
  { code: "5120", name: "Fertiliser, Soil & Media", group: "direct_expenses" },
  { code: "6000", name: "Rent", group: "indirect_expenses" },
  { code: "6010", name: "Electricity", group: "indirect_expenses" },
  { code: "6020", name: "Internet & Phone", group: "indirect_expenses" },
  { code: "6030", name: "Marketing", group: "indirect_expenses" },
  { code: "6040", name: "Office Expenses", group: "indirect_expenses" },
  { code: "6050", name: "Repairs & Maintenance", group: "indirect_expenses" },
  { code: "6060", name: "Bank Charges", group: "indirect_expenses" },
  { code: "6090", name: "Other Expenses", group: "indirect_expenses" },
];

const ACCOUNTANT_PERMISSIONS = [
  "accounting:read",
  "accounting:write",
  "accounting:post",
  "accounting:reverse",
  "vendors:read",
  "vendors:write",
  "purchases:read",
  "purchases:write",
  "purchases:approve",
  "banking:read",
  "banking:write",
  "banking:reconcile",
  "ocr:upload",
  "documents:read",
  "customers:read",
  "inventory:read",
  "payments:write",
  "reports:read",
  "labour:read",
  "labour:pay",
];
const VIEWER_PERMISSIONS = ["accounting:read", "vendors:read", "purchases:read", "banking:read", "documents:read", "customers:read", "inventory:read", "reports:read", "labour:read"];

/** The books start on 2 Dec 2026; opening balances are dated 1 Dec 2026 (owner's decision). */
export const DEFAULT_BOOKS_FROM = "2026-12-02";

/** Idempotent: safe to run on every start and from the seed. */
export async function ensureAccountingSetup(): Promise<void> {
  await prisma.$transaction(async (tx) => {
    await tx.accountingSettings.upsert({
      where: { id: "default" },
      update: {},
      create: { id: "default", booksFrom: new Date(`${DEFAULT_BOOKS_FROM}T00:00:00Z`) },
    });
    if ((await tx.vendorCategory.count()) === 0) {
      await tx.vendorCategory.createMany({ data: DEFAULT_VENDOR_CATEGORIES.map((name, i) => ({ name, sortOrder: i })) });
    }

    const groups = new Map((await tx.accountGroup.findMany({ where: { key: { not: null } } })).map((g) => [g.key!, g]));
    for (const def of DEFAULT_GROUPS) {
      if (groups.has(def.key)) continue;
      const parentId = def.parent ? groups.get(def.parent)?.id : undefined;
      const g = await tx.accountGroup.create({
        data: { key: def.key, name: def.name, nature: def.nature, parentId, sortOrder: def.sortOrder, isSystem: true },
      });
      groups.set(def.key, g);
    }

    const fresh = (await tx.account.count()) === 0;
    const existingKeys = new Set((await tx.account.findMany({ where: { systemKey: { not: null } }, select: { systemKey: true } })).map((a) => a.systemKey!));
    const takenCodes = new Set((await tx.account.findMany({ select: { code: true } })).map((a) => a.code));
    const settings = fresh ? await tx.businessSettings.findUnique({ where: { id: "default" }, select: { bankName: true } }) : null;

    const wanted = [...SYSTEM_ACCOUNTS.filter((a) => !existingKeys.has(a.systemKey!)), ...(fresh ? STARTER_ACCOUNTS : [])];
    for (const def of wanted) {
      const group = groups.get(def.group)!;
      let code = def.code;
      while (takenCodes.has(code)) code = `${code}S`; // a person already used this code for something else
      takenCodes.add(code);
      const name = def.systemKey === "BANK_DEFAULT" && settings?.bankName ? settings.bankName : def.name;
      await tx.account.create({
        data: {
          code,
          name,
          groupId: group.id,
          nature: group.nature,
          kind: def.kind ?? "GENERAL",
          systemKey: def.systemKey ?? null,
          description: def.description ?? null,
        },
      });
    }

    for (const role of [
      { key: "accountant", name: "Accountant", permissions: ACCOUNTANT_PERMISSIONS },
      { key: "viewer", name: "Viewer", permissions: VIEWER_PERMISSIONS },
      // Existing roles gain what the new modules need for their jobs.
      { key: "manager", name: "Manager", permissions: ["accounting:read", "vendors:read", "vendors:write", "purchases:read", "purchases:write", "purchases:approve", "banking:read", "ocr:upload", "transfers:write", "labour:read", "labour:write"] },
      { key: "inventory", name: "Inventory", permissions: ["vendors:read", "purchases:read", "purchases:write", "ocr:upload", "transfers:write"] },
      // Runs the business day to day across outlets: everything but the books' settings.
      {
        key: "admin",
        name: "Admin",
        permissions: [
          "documents:read", "documents:write", "documents:send", "customers:read", "customers:write", "inventory:read", "inventory:write",
          "payments:write", "reports:read", "settings:write", "users:manage", "accounting:read", "vendors:read", "vendors:write",
          "purchases:read", "purchases:write", "purchases:approve", "banking:read", "banking:write", "ocr:upload",
          "outlets:manage", "transfers:write", "transfers:approve", "labour:read", "labour:write", "labour:pay",
        ],
      },
    ]) {
      // Built-in roles get new permissions as modules arrive; nothing is ever removed.
      const existing = await tx.role.findUnique({ where: { key: role.key } });
      if (!existing) await tx.role.create({ data: role });
      else if (role.permissions.some((p) => !existing.permissions.includes(p))) {
        await tx.role.update({ where: { key: role.key }, data: { permissions: [...new Set([...existing.permissions, ...role.permissions])] } });
      }
    }
  });
}

/** Startup wrapper: a failure here must not stop the API from serving everything else. */
export async function ensureAccountingSetupOnStart(): Promise<void> {
  try {
    await ensureAccountingSetup();
  } catch (err) {
    logger.error({ err }, "Accounting setup failed; accounting screens may be incomplete until the next start");
  }
}

/** Account id by systemKey, cached for the process (system accounts are never deleted). */
const systemAccountCache = new Map<string, string>();
export async function systemAccountId(key: string): Promise<string> {
  const hit = systemAccountCache.get(key);
  if (hit) return hit;
  const a = await prisma.account.findUnique({ where: { systemKey: key }, select: { id: true } });
  if (!a) throw new Error(`System account ${key} is missing; restart the API to recreate it`);
  systemAccountCache.set(key, a.id);
  return a.id;
}
