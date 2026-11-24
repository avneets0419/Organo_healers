"use client";

import { useQuery } from "@tanstack/react-query";
import type { BillKind, BillStatus, PaymentMethod } from "@organo/shared";
import { api } from "@/lib/api";

export interface VendorCategory {
  id: string;
  name: string;
  sortOrder: number;
  active: boolean;
  _count?: { vendors: number };
}

export interface Vendor {
  id: string;
  name: string;
  legalName: string | null;
  gstin: string | null;
  pan: string | null;
  stateCode: string | null;
  billingAddress: string | null;
  shippingAddress: string | null;
  contactPerson: string | null;
  phone: string | null;
  email: string | null;
  bankName: string | null;
  accountName: string | null;
  accountNumber: string | null;
  ifsc: string | null;
  upiId: string | null;
  creditDays: number | null;
  creditLimit: string | null;
  paymentTerms: string | null;
  notes: string | null;
  categoryId: string | null;
  category: { id: string; name: string } | null;
  active: boolean;
  payable?: string;
  overdue?: string;
}

export interface VendorDetail extends Vendor {
  contacts: Array<{ id: string; name: string; role: string | null; phone: string | null; email: string | null; isPrimary: boolean }>;
  summary: {
    opening: string;
    totalPurchases: string;
    billCount: number;
    totalPaid: string;
    debitNotes: string;
    payable: string;
    overdue: string;
    lastTransaction: string | null;
  };
}

export interface BillItem {
  id: string;
  position: number;
  productId: string | null;
  accountId: string | null;
  name: string;
  description: string | null;
  hsnSac: string | null;
  unit: string | null;
  quantity: string;
  mrp: string | null;
  rate: string;
  discountAmount: string;
  taxableAmount: string;
  gstRate: string;
  cgst: string;
  sgst: string;
  igst: string;
  total: string;
  product: { id: string; name: string; sku: string; unit: string; trackStock: boolean } | null;
  account: { id: string; code: string; name: string } | null;
}

export interface Bill {
  outlet?: { id: string; name: string; code: string; isActive: boolean };
  id: string;
  kind: BillKind;
  number: string;
  vendorInvoiceNumber: string | null;
  vendorId: string | null;
  vendor: { id: string; name: string; gstin: string | null; stateCode: string | null; phone: string | null; email: string | null } | null;
  customer: { id: string; name: string } | null;
  billDate: string;
  dueDate: string | null;
  placeOfSupply: string | null;
  interState: boolean;
  reverseCharge: boolean;
  status: BillStatus;
  subtotal: string;
  discountTotal: string;
  taxableTotal: string;
  cgstTotal: string;
  sgstTotal: string;
  igstTotal: string;
  roundOff: string;
  grandTotal: string;
  amountPaid: string;
  debitedTotal: string;
  balanceDue: string;
  originalBill: { id: string; number: string; vendorInvoiceNumber: string | null } | null;
  debitNotes: Array<{ id: string; number: string; status: BillStatus; grandTotal: string; billDate: string }>;
  customerId: string | null;
  paidFromAccountId: string | null;
  fileHash: string | null;
  notes: string | null;
  recurEvery: string | null;
  recurNextDate: string | null;
  approvedAt: string | null;
  createdAt: string;
  items: BillItem[];
  ocrDocument: { id: string; status: string; fileName: string; pageCount: number; fileHash: string } | null;
  posting: { id: string; number: string | null } | null;
  beforeBooks: boolean;
  payments: Array<{ id: string; number: string | null; amount: string; method: PaymentMethod; reference: string | null; paidAt: string; account: string | null }>;
}

export interface BillListRow {
  id: string;
  kind: BillKind;
  number: string;
  vendorInvoiceNumber: string | null;
  vendor: { id: string; name: string } | null;
  billDate: string;
  dueDate: string | null;
  status: BillStatus;
  grandTotal: string;
  balanceDue: string;
  ocrDocument: { id: string; status: string } | null;
  items: Array<{ name: string; account: { name: string } | null }>;
  _count: { items: number };
}

export interface OpenItem {
  kind: "document" | "bill";
  id: string;
  number: string;
  date: string;
  dueDate: string | null;
  total: string;
  /** Customer invoices: paid so far and credit notes against it. */
  paid?: string;
  credited?: string;
  balance: string;
  status: string;
  outletId?: string;
  outletName?: string;
}

export interface OpenItems {
  items: OpenItem[];
  advances: Array<{ id: string; number: string | null; date: string; amount: string; unallocated: string }>;
}

export interface MoneyRow {
  id: string;
  number: string | null;
  direction: "RECEIVED" | "PAID";
  amount: string;
  method: PaymentMethod;
  reference: string | null;
  notes: string | null;
  paidAt: string;
  voidedAt: string | null;
  customer: { id: string; name: string } | null;
  vendor: { id: string; name: string } | null;
  account: { id: string; code: string; name: string; kind: string } | null;
  recordedBy: { name: string } | null;
  allocations: Array<{
    id: string;
    amount: string;
    document: { id: string; number: string; type: string; grandTotal?: string; balanceDue?: string; status?: string } | null;
    purchaseBill: { id: string; number: string; vendorInvoiceNumber: string | null } | null;
  }>;
}

export interface MoneyAccount {
  id: string;
  code: string;
  name: string;
  kind: "BANK" | "CASH";
  active: boolean;
  /** The outlet using it (its till, its bank), or null when shared by the business. */
  outlet: { id: string; name: string; code: string } | null;
  bankName: string | null;
  accountHolder: string | null;
  accountNumber: string | null;
  ifsc: string | null;
  balance: string;
  unmatched: number;
  lastStatement: { date: string; balance: string | null } | null;
}

export function useMoneyAccounts() {
  return useQuery({ queryKey: ["banking", "accounts"], queryFn: () => api.get<MoneyAccount[]>("/banking/accounts"), staleTime: 30_000 });
}

export function useVendorCategories() {
  return useQuery({ queryKey: ["vendors", "categories"], queryFn: () => api.get<VendorCategory[]>("/vendors/categories"), staleTime: 5 * 60_000 });
}

export function useBooksStart() {
  return useQuery({ queryKey: ["accounting", "settings"], queryFn: () => api.get<{ booksFrom: string | null; lockedThrough: string | null; fyStartMonth: number }>("/accounting/settings"), staleTime: 60_000 });
}

/** Bill status as a person reads it. */
export function billStatusLabel(b: { status: BillStatus; dueDate: string | null; kind: BillKind }, today: string): { label: string; tone: "outline" | "success" | "warning" | "destructive" | "secondary" | "info" } {
  if (b.kind === "DEBIT_NOTE") return b.status === "CANCELLED" ? { label: "Cancelled", tone: "secondary" } : b.status === "DRAFT" ? { label: "Draft", tone: "outline" } : { label: "Issued", tone: "info" };
  switch (b.status) {
    case "DRAFT":
      return { label: "Draft", tone: "outline" };
    case "PAID":
      return { label: "Paid", tone: "success" };
    case "CANCELLED":
      return { label: "Cancelled", tone: "secondary" };
    case "PARTIALLY_PAID":
      return b.dueDate && b.dueDate < today ? { label: "Overdue, part paid", tone: "destructive" } : { label: "Part paid", tone: "warning" };
    default:
      return b.dueDate && b.dueDate < today ? { label: "Overdue", tone: "destructive" } : { label: "Unpaid", tone: "warning" };
  }
}

export const RECUR_LABEL: Record<string, string> = { MONTHLY: "Every month", QUARTERLY: "Every quarter", YEARLY: "Every year" };

/** Accounts money can move through for an outlet: its own and the shared ones (all of them when no outlet). */
export function accountsForOutlet<T extends { outlet: { id: string } | null; active: boolean }>(list: T[], outletId: string | null | undefined) {
  return list.filter((a) => a.active && (!outletId || !a.outlet || a.outlet.id === outletId));
}

/** Default account for a payment method at an outlet: its own till/bank first, then a shared one. */
export function defaultMoneyAccount<T extends { kind: "BANK" | "CASH"; outlet: { id: string } | null; active: boolean }>(list: T[], method: string, outletId: string | null | undefined) {
  const kind = method === "CASH" ? "CASH" : "BANK";
  const usable = accountsForOutlet(list, outletId);
  return usable.find((a) => a.kind === kind && outletId && a.outlet?.id === outletId) ?? usable.find((a) => a.kind === kind) ?? usable[0] ?? null;
}
