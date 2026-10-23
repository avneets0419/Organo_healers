"use client";

import { useQuery } from "@tanstack/react-query";
import { balanceSide, formatINR, type AccountKind, type AccountNature, type EntryStatus, type VoucherType } from "@organo/shared";
import { api } from "@/lib/api";

export interface AccountGroup {
  id: string;
  key: string | null;
  name: string;
  nature: AccountNature;
  parentId: string | null;
  sortOrder: number;
  isSystem: boolean;
}

export interface Account {
  id: string;
  code: string;
  name: string;
  groupId: string;
  nature: AccountNature;
  kind: AccountKind;
  systemKey: string | null;
  description: string | null;
  active: boolean;
  balance: string; // signed debit − credit
  hasEntries: boolean;
}

export interface ChartData {
  groups: AccountGroup[];
  accounts: Account[];
}

export interface JournalLine {
  id: string;
  position: number;
  accountId: string;
  debit: string;
  credit: string;
  customerId: string | null;
  vendorId: string | null;
  documentId: string | null;
  narration: string | null;
  account: { id: string; code: string; name: string; kind: AccountKind; nature: AccountNature };
  customer: { id: string; name: string } | null;
}

export interface JournalEntry {
  id: string;
  /** Outlet (cost centre); null for the whole business. */
  outletId?: string | null;
  number: string | null;
  voucherType: VoucherType;
  date: string;
  status: EntryStatus;
  narration: string | null;
  reference: string | null;
  sourceType: string | null;
  sourceId: string | null;
  reversalOfId: string | null;
  totalDebit: string;
  totalCredit: string;
  createdAt: string;
  postedAt: string | null;
  reversedAt: string | null;
  createdBy: { id: string; name: string } | null;
  postedBy: { id: string; name: string } | null;
  reversalOf: { id: string; number: string | null } | null;
  reversedBy: { id: string; number: string | null; date: string } | null;
  lines: JournalLine[];
}

export interface JournalListRow {
  id: string;
  number: string | null;
  voucherType: VoucherType;
  date: string;
  status: EntryStatus;
  narration: string | null;
  reference: string | null;
  sourceType: string | null;
  reversal: boolean;
  total: string;
  createdBy: string | null;
  debitAccounts: string[];
  creditAccounts: string[];
}

export interface LedgerRow {
  lineId: string;
  entryId: string;
  number: string;
  date: string;
  voucherType: VoucherType;
  status: EntryStatus;
  reversal: boolean;
  narration: string | null;
  reference: string | null;
  particulars: string[];
  debit: string;
  credit: string;
  balance: string;
}

export interface LedgerData {
  subject: { id: string; name: string; code?: string; nature?: AccountNature; kind?: AccountKind } | null;
  opening: string;
  periodDebit: string;
  periodCredit: string;
  closing: string;
  total: number;
  rows: LedgerRow[];
}

export interface TrialBalanceRow {
  account: { id: string; code: string; name: string; nature: AccountNature; kind: AccountKind };
  group: { id: string; name: string };
  debit: string;
  credit: string;
  unusualSide: boolean;
}

export interface TrialBalance {
  asOf: string | null;
  rows: TrialBalanceRow[];
  totalDebit: string;
  totalCredit: string;
  balanced: boolean;
}

export interface AccountingSettings {
  fyStartMonth: number;
  lockedThrough: string | null;
  booksFrom: string | null;
}

export function useChart() {
  return useQuery({ queryKey: ["accounting", "chart"], queryFn: () => api.get<ChartData>("/accounting/accounts"), staleTime: 60_000 });
}

export function useAccountingSettings() {
  return useQuery({ queryKey: ["accounting", "settings"], queryFn: () => api.get<AccountingSettings>("/accounting/settings"), staleTime: 60_000 });
}

/** "₹5,000 Dr", "₹1,200 Cr", "₹0" */
export function fmtBalance(signed: string | null | undefined): string {
  const { amount, side } = balanceSide(signed ?? "0");
  return side ? `${formatINR(amount, { alwaysPaise: true })} ${side}` : formatINR(0, { alwaysPaise: true });
}

/** Amount column: blank for zero, so a ledger reads like one. */
export function fmtAmount(v: string | null | undefined): string {
  if (!v || Number(v) === 0) return "";
  return formatINR(v, { alwaysPaise: true });
}

/** Groups in tree order with their depth, for indented tables and pickers. */
export function flattenGroups(groups: AccountGroup[]): Array<AccountGroup & { depth: number }> {
  const byParent = new Map<string | null, AccountGroup[]>();
  for (const g of groups) {
    const list = byParent.get(g.parentId) ?? [];
    list.push(g);
    byParent.set(g.parentId, list);
  }
  for (const list of byParent.values()) list.sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name));
  const out: Array<AccountGroup & { depth: number }> = [];
  const walk = (parentId: string | null, depth: number) => {
    for (const g of byParent.get(parentId) ?? []) {
      out.push({ ...g, depth });
      walk(g.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}
