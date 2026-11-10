"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ArrowLeft, Ban, CheckCircle2, CircleAlert, Copy, FileUp, Plus, RotateCw, Trash2, Undo2, Wallet, ZoomIn, ZoomOut } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  BILL_KIND_LABEL,
  calculateBill,
  dec,
  formatINR,
  GST_RATES,
  GST_STATES,
  isInterState,
  PAYMENT_METHOD_LABEL,
  stateCodeFromGstin,
  type BillKind,
  type ExtractedPage,
} from "@organo/shared";
import { AccountPicker, ProductPicker, VendorPicker, type ProductOption, type VendorOption } from "@/components/accounting/pickers";
import { MoneyAccountSelect } from "@/components/accounting/money-account-select";
import { ErrorState } from "@/components/common/error-state";
import { PageBody } from "@/components/common/page-header";
import { MoneyDialog } from "@/components/payments/money-dialog";
import { OutletField, useNeedsOutletChoice, writeOutlet } from "@/components/common/outlet-field";
import { VendorFormSheet } from "@/components/vendors/vendor-form-sheet";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { usePageTitle } from "@/hooks/use-page-title";
import { useCan } from "@/hooks/use-me";
import { useSettings } from "@/hooks/use-settings";
import { fmtAmount, useChart, type Account } from "@/lib/accounting";
import { api, ApiClientError, errorMessage } from "@/lib/api";
import { billStatusLabel, RECUR_LABEL, useBooksStart, type Bill } from "@/lib/books";
import { fmtDate, isoDay } from "@/lib/format";
import { originalFor, sha256, keepOriginal, prepareFile, type PreparedFile } from "@/lib/scan";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";

type LineMode = "product" | "account";
interface DraftLine {
  key: string;
  mode: LineMode;
  product: ProductOption | null;
  accountId: string | null;
  name: string;
  hsnSac: string;
  unit: string;
  quantity: string;
  rate: string;
  discountAmount: string;
  gstRate: string;
  mrp: string | null;
}

let seq = 0;
const newLine = (p: Partial<DraftLine> = {}): DraftLine => ({
  key: `b${++seq}`,
  mode: "product",
  product: null,
  accountId: null,
  name: "",
  hsnSac: "",
  unit: "",
  quantity: "1",
  rate: "",
  discountAmount: "",
  gstRate: "0",
  mrp: null,
  ...p,
});
const NUM = /^\d*\.?\d{0,2}$/;
const QTY = /^\d*\.?\d{0,3}$/;

function addDays(date: string, days: number) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** /purchases/new, /expenses/new and /purchases/:id */
export function BillPage({ id, kind = "PURCHASE", vendorId }: { id?: string; kind?: BillKind; vendorId?: string }) {
  const bill = useQuery({ queryKey: ["purchases", "bill", id], queryFn: () => api.get<Bill>(`/purchases/${id}`), enabled: !!id });
  const preVendor = useQuery({
    queryKey: ["vendor", vendorId, "brief"],
    queryFn: () => api.get<VendorOption & { stateCode: string | null; creditDays: number | null }>(`/vendors/${vendorId}`),
    enabled: !id && !!vendorId,
  });
  usePageTitle(id ? (bill.data ? (bill.data.vendorInvoiceNumber ?? bill.data.number) : "Bill") : kind === "EXPENSE" ? "New expense" : "New bill");
  if (id && bill.error) return <PageBody><ErrorState error={bill.error} onRetry={() => bill.refetch()} /></PageBody>;
  if ((id && !bill.data) || (vendorId && !id && preVendor.isLoading)) return <PageBody className="grid gap-3"><Skeleton className="h-8 w-60" /><Skeleton className="h-72" /></PageBody>;
  const b = bill.data;
  if (b && b.status !== "DRAFT") return <BillView bill={b} />;
  return <BillForm key={b?.id ?? "new"} existing={b} kind={b?.kind ?? kind} preVendor={preVendor.data ?? null} />;
}

function Back({ kind }: { kind: BillKind }) {
  return (
    <Link href={kind === "EXPENSE" ? "/expenses" : "/purchases"} className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
      <ArrowLeft className="size-4" /> {kind === "EXPENSE" ? "Expenses" : "Purchase bills"}
    </Link>
  );
}

// ─── Draft editor (with scan review) ─────────────────────────────────────────

interface ScanDetail {
  id: string;
  status: string;
  fileName: string;
  fileHash: string;
  pageCount: number;
  checks: Array<{ key: string; label: string; ok: boolean; severity: "error" | "warning"; detail?: string }> | null;
  merged: {
    extraction: ExtractedPage;
    matching: { vendorId: string | null; vendorMatch: string | null; vendorSuggestion: { name: string; gstin: string | null; phone: string | null; address: string | null; email: string | null }; lineMatches: Array<{ productId: string | null; how: string | null; productName?: string }> };
  } | null;
}

function BillForm({ existing, kind, preVendor }: { existing?: Bill; kind: BillKind; preVendor: (VendorOption & { stateCode: string | null; creditDays: number | null }) | null }) {
  const router = useRouter();
  const qc = useQueryClient();
  const canApprove = useCan("purchases:approve");
  const { data: settings } = useSettings();
  const { data: chart } = useChart();
  const { data: books } = useBooksStart();
  const ourState = stateCodeFromGstin(settings?.gstNumber ?? null);
  const scan = useQuery({
    queryKey: ["ocr", "scan", existing?.ocrDocument?.id],
    queryFn: () => api.get<ScanDetail>(`/ocr/scans/${existing!.ocrDocument!.id}`),
    enabled: !!existing?.ocrDocument,
  });

  const [vendor, setVendor] = useState<(VendorOption & { stateCode?: string | null; creditDays?: number | null }) | null>(
    existing?.vendor ? { id: existing.vendor.id, name: existing.vendor.name, gstin: existing.vendor.gstin, stateCode: existing.vendor.stateCode } : preVendor,
  );
  const [vendorInvoiceNumber, setVendorInvoiceNumber] = useState(existing?.vendorInvoiceNumber ?? "");
  const [billDate, setBillDate] = useState(existing?.billDate ?? isoDay());
  const [dueDate, setDueDate] = useState(existing?.dueDate ?? (preVendor?.creditDays ? addDays(isoDay(), preVendor.creditDays) : ""));
  const [placeOfSupply, setPlaceOfSupply] = useState<string>(existing?.placeOfSupply ?? "");
  const [reverseCharge, setReverseCharge] = useState(existing?.reverseCharge ?? false);
  // Receiving outlet for a new bill when "All outlets" is in view.
  const [outletPick, setOutletPick] = useState<string | null>(null);
  const needsOutlet = useNeedsOutletChoice();
  const [roundOff, setRoundOff] = useState(existing && !dec(existing.roundOff).isZero() ? existing.roundOff : "");
  const [paidNow, setPaidNow] = useState(!!existing?.paidFromAccountId || kind === "EXPENSE");
  const [paidFrom, setPaidFrom] = useState<string | null>(existing?.paidFromAccountId ?? null);
  const [recurEvery, setRecurEvery] = useState<string>(existing?.recurEvery ?? "");
  const [notes, setNotes] = useState(existing?.notes ?? "");
  const [lines, setLines] = useState<DraftLine[]>(() =>
    existing?.items.length
      ? existing.items.map((i) =>
          newLine({
            mode: i.accountId ? "account" : "product",
            product: i.product ? { id: i.product.id, name: i.product.name, sku: i.product.sku, unit: i.product.unit, hsnCode: i.hsnSac, taxRate: i.gstRate, costPrice: null, trackStock: i.product.trackStock } : null,
            accountId: i.accountId,
            name: i.name,
            hsnSac: i.hsnSac ?? "",
            unit: i.unit ?? "",
            quantity: dec(i.quantity).toString(),
            rate: dec(i.rate).toFixed(2),
            discountAmount: dec(i.discountAmount).isZero() ? "" : dec(i.discountAmount).toFixed(2),
            gstRate: dec(i.gstRate).toString(),
            mrp: i.mrp,
          }),
        )
      : [newLine({ mode: kind === "EXPENSE" ? "account" : "product" })],
  );
  const [creatingVendor, setCreatingVendor] = useState(false);
  const [dupConfirm, setDupConfirm] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);

  const update = (key: string, p: Partial<DraftLine>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...p } : l)));
  const vendorState = vendor?.stateCode ?? stateCodeFromGstin(vendor?.gstin ?? null);
  const inter = isInterState(vendorState, placeOfSupply || ourState);
  const filled = lines.filter((l) => l.name.trim() || l.product || l.accountId);
  const calc = calculateBill(
    filled.map((l) => ({ quantity: l.quantity || "0", rate: l.rate || "0", discountAmount: l.discountAmount || "0", gstRate: l.gstRate || "0" })),
    { interState: inter, roundOff: roundOff || "0" },
  );
  const grand = reverseCharge ? dec(calc.totals.taxableTotal).plus(dec(calc.totals.roundOff)) : dec(calc.totals.grandTotal);
  const expenseFilter = useMemo(() => (a: Account) => a.nature === "EXPENSE" || (a.nature === "ASSET" && a.kind === "GENERAL" && !a.systemKey), []);
  const beforeBooks = !!books?.booksFrom && billDate < books.booksFrom;

  // Duplicate check as you type the vendor and invoice number.
  const dupQuery = useQuery({
    queryKey: ["purchases", "duplicates", vendor?.id, vendorInvoiceNumber, existing?.id],
    queryFn: () => api.get<Array<{ id: string; number: string; vendorInvoiceNumber: string | null; billDate: string; grandTotal: string; reason: string }>>("/purchases/duplicates", { vendorId: vendor!.id, vendorInvoiceNumber, excludeId: existing?.id }),
    enabled: kind !== "DEBIT_NOTE" && !!vendor && vendorInvoiceNumber.trim().length >= 2,
  });

  const problems: string[] = [];
  if (kind !== "EXPENSE" && !vendor) problems.push("Choose the vendor.");
  if (kind === "EXPENSE" && !vendor && !(paidNow && paidFrom)) problems.push("Choose the vendor, or say which account it was paid from.");
  if (!filled.length) problems.push("Add at least one line.");
  filled.forEach((l, i) => {
    if (!l.name.trim()) problems.push(`Line ${i + 1}: name the item.`);
    if (!dec(l.quantity || "0").gt(0)) problems.push(`Line ${i + 1}: quantity must be more than zero.`);
    if (l.mode === "account" && !l.accountId) problems.push(`Line ${i + 1}: choose the expense account.`);
  });
  if (paidNow && !paidFrom) problems.push("Choose the account it was paid from.");
  if (!existing && needsOutlet && !writeOutlet(outletPick)) problems.push("Choose the outlet receiving this.");

  const body = () => ({
    kind,
    ...(existing ? {} : { outletId: writeOutlet(outletPick) }),
    vendorId: vendor?.id ?? null,
    vendorInvoiceNumber: vendorInvoiceNumber.trim() || null,
    billDate,
    dueDate: dueDate || null,
    placeOfSupply: placeOfSupply || null,
    reverseCharge,
    roundOff: roundOff || "0",
    paidFromAccountId: paidNow ? paidFrom : null,
    recurEvery: kind === "EXPENSE" && recurEvery ? recurEvery : null,
    notes: notes.trim() || null,
    items: filled.map((l) => ({
      productId: l.mode === "product" ? (l.product?.id ?? null) : null,
      accountId: l.mode === "account" ? l.accountId : null,
      name: l.name.trim(),
      hsnSac: l.hsnSac.trim() || null,
      unit: l.unit.trim() || null,
      quantity: l.quantity,
      mrp: l.mrp,
      rate: l.rate || "0",
      discountAmount: l.discountAmount || "0",
      gstRate: l.gstRate || "0",
    })),
  });

  const save = useMutation({
    mutationFn: async ({ approve, allowDuplicate }: { approve: boolean; allowDuplicate?: boolean }) => {
      const saved = existing ? await api.put<Bill>(`/purchases/${existing.id}`, body()) : await api.post<Bill>("/purchases", body());
      if (!approve) return saved;
      try {
        return await api.post<Bill>(`/purchases/${saved.id}/approve`, { allowDuplicate: !!allowDuplicate });
      } catch (e) {
        if (e instanceof ApiClientError && e.code === "DUPLICATE_BILL") {
          if (!existing) router.replace(`/purchases/${saved.id}`);
          setDupConfirm(e.message);
          return null;
        }
        throw e;
      }
    },
    onSuccess: (b, vars) => {
      if (!b) return;
      for (const k of [["purchases"], ["accounting"], ["vendors"], ["vendor"], ["ocr"], ["banking"], ["products"]]) qc.invalidateQueries({ queryKey: k });
      toast.success(vars.approve ? `${BILL_KIND_LABEL[b.kind]} ${b.number} approved and posted` : "Draft saved");
      router.replace(`/purchases/${b.id}`);
    },
    onError: (e) => toast.error(e),
  });
  const remove = useMutation({
    mutationFn: () => api.del(`/purchases/${existing!.id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["purchases"] });
      toast.success("Draft deleted");
      router.replace(kind === "EXPENSE" ? "/expenses" : "/purchases");
    },
    onError: (e) => toast.error(e),
  });

  const submit = (approve: boolean, allowDuplicate = false) => {
    setTouched(true);
    if (!problems.length) save.mutate({ approve, allowDuplicate });
  };

  const review = scan.data;
  const reviewMode = !!existing?.ocrDocument;
  const conf = review?.merged?.extraction;
  const low = (c: number | undefined) => c !== undefined && c < 0.8;

  const form = (
    <div className="grid gap-5">
      {review && <ReviewChecks scan={review} />}
      <div className="grid gap-3 sm:grid-cols-2">
        <div className={cn("grid gap-1.5 text-sm font-medium", reviewMode && !vendor && "rounded-lg ring-2 ring-warning/60 ring-offset-2 ring-offset-background")}>
          Vendor
          <div className="flex gap-2">
            <div className="flex-1">
              <VendorPicker
                value={vendor}
                onChange={(v) => {
                  setVendor(v);
                  if (v?.creditDays && !dueDate) setDueDate(addDays(billDate, v.creditDays));
                }}
                invalid={touched && kind !== "EXPENSE" && !vendor}
              />
            </div>
            <Button size="sm" variant="outline" onClick={() => setCreatingVendor(true)}>
              <Plus /> New
            </Button>
          </div>
          {reviewMode && !vendor && review?.merged?.matching.vendorSuggestion.name && (
            <span className="text-xs font-normal text-muted-foreground">
              Read as “{review.merged.matching.vendorSuggestion.name}”{review.merged.matching.vendorSuggestion.gstin ? ` · ${review.merged.matching.vendorSuggestion.gstin}` : ""}. Not in your vendors yet: add it with New.
            </span>
          )}
          {reviewMode && vendor && review?.merged?.matching.vendorMatch && <span className="text-xs font-normal text-muted-foreground">Matched by {review.merged.matching.vendorMatch === "gstin" ? "GSTIN" : "name (check it)"}</span>}
        </div>
        <label className={cn("grid gap-1.5 text-sm font-medium", low(conf?.invoice.number.confidence) && "rounded-lg ring-2 ring-warning/60 ring-offset-2 ring-offset-background")}>
          Vendor&apos;s invoice number
          <Input value={vendorInvoiceNumber} onChange={(e) => setVendorInvoiceNumber(e.target.value)} placeholder="As printed on their bill" className="tabular" />
        </label>
      </div>
      {(dupQuery.data?.length ?? 0) > 0 && (
        <div className="flex gap-2 rounded-lg bg-warning/8 px-3 py-2 text-sm">
          <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
          <div>
            Possible duplicate:{" "}
            {dupQuery.data!.map((d) => (
              <Link key={d.id} href={`/purchases/${d.id}`} className="font-medium underline-offset-2 hover:underline">
                {d.number} ({d.vendorInvoiceNumber}, {fmtDate(d.billDate)}, {formatINR(d.grandTotal)})
              </Link>
            ))}
            . {dupQuery.data![0]!.reason}.
          </div>
        </div>
      )}
      <div className="grid gap-3 sm:grid-cols-4">
        <label className={cn("grid gap-1.5 text-sm font-medium", low(conf?.invoice.date.confidence) && "rounded-lg ring-2 ring-warning/60 ring-offset-2 ring-offset-background")}>
          Bill date
          <Input type="date" value={billDate} onChange={(e) => setBillDate(e.target.value)} className="tabular" />
        </label>
        <label className="grid gap-1.5 text-sm font-medium">
          Due date
          <Input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} className="tabular" />
        </label>
        <div className="grid gap-1.5 text-sm font-medium sm:col-span-2">
          Place of supply
          <Select value={placeOfSupply || ourState || ""} onValueChange={(v) => setPlaceOfSupply(v as string)}>
            <SelectTrigger aria-label="Place of supply">
              <SelectValue>{(v: string) => (v ? `${v} · ${GST_STATES[v]}` : "Your state")}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {Object.entries(GST_STATES).map(([c, n]) => (
                <SelectItem key={c} value={c}>
                  {c} · {n}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <span className="text-xs font-normal text-muted-foreground">{inter ? "Inter-state: IGST" : "Same state: CGST + SGST"}{vendorState ? ` (vendor in ${GST_STATES[vendorState]})` : ""}</span>
        </div>
      </div>
      {beforeBooks && (
        <p className="rounded-lg bg-muted px-3 py-2 text-sm">
          Dated before the books start ({fmtDate(books!.booksFrom!)}): it&apos;s recorded and moves stock, but its amount belongs in the vendor&apos;s opening balance rather than the ledger.
        </p>
      )}

      <div className="rounded-xl border bg-card">
        {lines.map((l, i) => (
          <div key={l.key} className={cn("grid gap-2 border-b px-3 py-3", conf && low(conf.lines[i]?.confidence) && "bg-warning/5")}>
            <div className="flex flex-wrap items-center gap-2">
              <ToggleGroup value={[l.mode]} onValueChange={(v: string[]) => v[0] && update(l.key, { mode: v[0] as LineMode, product: null, accountId: null })} variant="outline" size="sm">
                <ToggleGroupItem value="product">Stock item</ToggleGroupItem>
                <ToggleGroupItem value="account">Expense</ToggleGroupItem>
              </ToggleGroup>
              <div className="min-w-48 flex-1">
                {l.mode === "product" ? (
                  <ProductPicker
                    value={l.product}
                    onChange={(p) =>
                      update(l.key, {
                        product: p,
                        ...(p ? { name: l.name || p.name, unit: l.unit || p.unit, hsnSac: l.hsnSac || p.hsnCode || "", gstRate: l.gstRate !== "0" ? l.gstRate : dec(p.taxRate).toString(), rate: l.rate || (p.costPrice ? dec(p.costPrice).toFixed(2) : "") } : {}),
                      })
                    }
                    placeholder={l.name ? `Link “${l.name.slice(0, 30)}” to a product (optional)` : "Product (optional)"}
                  />
                ) : (
                  <AccountPicker accounts={chart?.accounts ?? []} value={l.accountId} onChange={(id) => update(l.key, { accountId: id, name: l.name || (chart?.accounts.find((a) => a.id === id)?.name ?? "") })} filter={expenseFilter} placeholder="Expense account" invalid={touched && !l.accountId} />
                )}
              </div>
              {conf?.lines[i] && review?.merged?.matching.lineMatches[i]?.how && (
                <span className="text-xs text-muted-foreground">{review.merged.matching.lineMatches[i]!.how === "remembered" ? "Matched from this vendor's earlier bills" : "Matched by name: check it"}</span>
              )}
              <Button size="icon-sm" variant="ghost" aria-label={`Remove line ${i + 1}`} disabled={lines.length <= 1} onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>
                <Trash2 />
              </Button>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-7 xl:grid-cols-[minmax(10rem,1fr)_5.5rem_5rem_4.5rem_7rem_6rem_5.5rem_7rem]">
              <Input size="sm" value={l.name} onChange={(e) => update(l.key, { name: e.target.value })} placeholder="Item as on the bill" aria-label="Item name" className="col-span-2 sm:col-span-7 xl:col-span-1" />
              <Input size="sm" value={l.hsnSac} onChange={(e) => update(l.key, { hsnSac: e.target.value.replace(/\D/g, "").slice(0, 8) })} placeholder="HSN" aria-label="HSN/SAC" className="tabular" />
              <Input size="sm" nativeInput inputMode="decimal" value={l.quantity} onChange={(e) => QTY.test(e.target.value) && update(l.key, { quantity: e.target.value })} aria-label="Quantity" className="text-right tabular" />
              <Input size="sm" value={l.unit} onChange={(e) => update(l.key, { unit: e.target.value })} placeholder="Unit" aria-label="Unit" />
              <Input size="sm" nativeInput inputMode="decimal" value={l.rate} onChange={(e) => NUM.test(e.target.value) && update(l.key, { rate: e.target.value })} placeholder="Rate" aria-label="Rate" className="text-right tabular" />
              <Input size="sm" nativeInput inputMode="decimal" value={l.discountAmount} onChange={(e) => NUM.test(e.target.value) && update(l.key, { discountAmount: e.target.value })} placeholder="Discount" aria-label="Discount" className="text-right tabular" />
              <Select value={l.gstRate} onValueChange={(v) => update(l.key, { gstRate: v as string })}>
                <SelectTrigger size="sm" aria-label="GST rate">
                  <SelectValue>{(v: string) => `${v}%`}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {[...new Set([...GST_RATES, l.gstRate])].map((r) => (
                    <SelectItem key={r} value={r}>
                      {r}%
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <div className="flex items-center justify-end text-sm font-medium tabular">{formatINR(calc.lines[filled.indexOf(l)]?.total ?? "0", { alwaysPaise: true })}</div>
            </div>
          </div>
        ))}
        <div className="flex flex-wrap items-start justify-between gap-4 px-3 py-3">
          <Button size="sm" variant="ghost" onClick={() => setLines((ls) => [...ls, newLine({ mode: kind === "EXPENSE" ? "account" : "product" })])}>
            <Plus /> Add line
          </Button>
          <dl className="grid min-w-64 grid-cols-[1fr_auto] gap-x-6 gap-y-1 text-sm">
            <dt className="text-muted-foreground">Taxable</dt>
            <dd className="text-right tabular">{formatINR(calc.totals.taxableTotal, { alwaysPaise: true })}</dd>
            {inter ? (
              <>
                <dt className="text-muted-foreground">IGST</dt>
                <dd className="text-right tabular">{formatINR(calc.totals.igstTotal, { alwaysPaise: true })}</dd>
              </>
            ) : (
              <>
                <dt className="text-muted-foreground">CGST</dt>
                <dd className="text-right tabular">{formatINR(calc.totals.cgstTotal, { alwaysPaise: true })}</dd>
                <dt className="text-muted-foreground">SGST</dt>
                <dd className="text-right tabular">{formatINR(calc.totals.sgstTotal, { alwaysPaise: true })}</dd>
              </>
            )}
            <dt className="self-center text-muted-foreground">Round off</dt>
            <dd>
              <Input size="sm" nativeInput inputMode="decimal" value={roundOff} onChange={(e) => /^-?\d*\.?\d{0,2}$/.test(e.target.value) && setRoundOff(e.target.value)} placeholder="0.00" aria-label="Round off" className="ml-auto w-24 text-right tabular" />
            </dd>
            <dt className="font-semibold">{reverseCharge ? "Payable to vendor" : "Total"}</dt>
            <dd className="text-right text-base font-semibold tabular">{formatINR(grand.toFixed(2), { alwaysPaise: true })}</dd>
            {conf?.totals.grandTotal.value && (
              <>
                <dt className="text-xs text-muted-foreground">Printed total</dt>
                <dd className={cn("text-right text-xs tabular", dec(conf.totals.grandTotal.value.replace(/[^\d.-]/g, "") || "0").minus(grand).abs().gt(1) ? "font-medium text-destructive-foreground" : "text-muted-foreground")}>
                  {formatINR(conf.totals.grandTotal.value.replace(/[^\d.-]/g, "") || "0", { alwaysPaise: true })}
                </dd>
              </>
            )}
          </dl>
        </div>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div className="grid content-start gap-2 rounded-lg border p-3">
          <label className="flex items-center gap-2 text-sm font-medium">
            <Switch checked={paidNow} onCheckedChange={setPaidNow} /> Paid on the spot
          </label>
          {paidNow && <MoneyAccountSelect value={paidFrom} onChange={setPaidFrom} placeholder="Paid from" />}
          {kind === "EXPENSE" && (
            <div className="grid gap-1.5 text-sm font-medium">
              Repeats
              <Select value={recurEvery} onValueChange={(v) => setRecurEvery(v as string)}>
                <SelectTrigger aria-label="Repeats">
                  <SelectValue>{(v: string) => (v ? RECUR_LABEL[v] : "Doesn't repeat")}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="">Doesn&apos;t repeat</SelectItem>
                  {Object.entries(RECUR_LABEL).map(([k, v]) => (
                    <SelectItem key={k} value={k}>
                      {v}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <span className="text-xs font-normal text-muted-foreground">A draft copy appears each period for you to check and approve.</span>
            </div>
          )}
          <label className="flex items-center gap-2 text-sm">
            <Switch checked={reverseCharge} onCheckedChange={setReverseCharge} /> Reverse charge (you pay the GST, not the vendor)
          </label>
        </div>
        <label className="grid content-start gap-1.5 text-sm font-medium">
          Notes
          <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={4} className="font-normal" />
        </label>
      </div>

      {touched && problems.length > 0 && (
        <ul className="grid gap-1 rounded-lg bg-destructive/6 px-4 py-3 text-sm text-destructive-foreground">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {existing && (
          <Button variant="ghost" className="text-destructive-foreground" loading={remove.isPending} onClick={() => remove.mutate()}>
            <Trash2 /> Delete draft
          </Button>
        )}
        <div className="ml-auto flex gap-2">
          <Button variant="outline" loading={save.isPending && !save.variables?.approve} onClick={() => submit(false)}>
            Save draft
          </Button>
          {canApprove && (
            <Button loading={save.isPending && !!save.variables?.approve} onClick={() => submit(true)}>
              <CheckCircle2 /> Approve and post
            </Button>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <PageBody className={reviewMode ? "max-w-[1500px]" : "max-w-[1100px]"}>
      <Back kind={kind} />
      <div className="mt-3 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold tracking-tight">{reviewMode ? "Check the scanned bill" : existing ? `Draft ${BILL_KIND_LABEL[kind].toLowerCase()} ${existing.number}` : kind === "EXPENSE" ? "New expense" : "New purchase bill"}</h2>
          <p className="mt-1 text-sm text-muted-foreground">
            {reviewMode
              ? "Compare with the original, fix anything highlighted, then approve. Nothing reaches the books until you do."
              : "Drafts don't touch the books or stock. Approving posts the payable, GST input and stock."}
          </p>
        </div>
        {existing ? (
          existing.outlet && <span className="text-sm text-muted-foreground">At {existing.outlet.name}</span>
        ) : (
          <OutletField value={outletPick} onChange={setOutletPick} label="Receiving outlet" size="default" invalid={touched && needsOutlet && !outletPick} />
        )}
      </div>
      {reviewMode ? (
        <div className="mt-5 grid gap-6 xl:grid-cols-[minmax(0,5fr)_minmax(0,6fr)]">
          <OriginalViewer hash={existing!.fileHash ?? existing!.ocrDocument!.fileHash} fileName={existing!.ocrDocument!.fileName} />
          {form}
        </div>
      ) : (
        <div className="mt-5">{form}</div>
      )}

      <VendorFormSheet
        open={creatingVendor}
        onOpenChange={setCreatingVendor}
        prefill={
          review?.merged?.matching.vendorSuggestion
            ? { name: review.merged.matching.vendorSuggestion.name, gstin: review.merged.matching.vendorSuggestion.gstin, phone: review.merged.matching.vendorSuggestion.phone, billingAddress: review.merged.matching.vendorSuggestion.address, email: review.merged.matching.vendorSuggestion.email }
            : null
        }
        onSaved={(v) => setVendor({ id: v.id, name: v.name, gstin: v.gstin, stateCode: v.stateCode, creditDays: v.creditDays })}
      />
      <Dialog open={!!dupConfirm} onOpenChange={(o) => !o && setDupConfirm(null)}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>This may already be entered</DialogTitle>
            <DialogDescription>{dupConfirm}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <DialogClose render={<Button variant="ghost" />}>Go back and check</DialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setDupConfirm(null);
                submit(true, true);
              }}
            >
              It&apos;s a different bill: approve
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </PageBody>
  );
}

function ReviewChecks({ scan }: { scan: ScanDetail }) {
  const checks = scan.checks ?? [];
  const failed = checks.filter((c) => !c.ok);
  return (
    <div className={cn("rounded-lg px-4 py-3 text-sm", failed.some((c) => c.severity === "error") ? "bg-destructive/6" : failed.length ? "bg-warning/8" : "bg-success/8")}>
      <div className="font-medium">{failed.length ? `${failed.length} thing${failed.length === 1 ? "" : "s"} to check` : "Every check passed"}</div>
      <ul className="mt-1.5 grid gap-1">
        {checks.map((c) => (
          <li key={c.key} className="flex gap-2">
            {c.ok ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success-foreground" /> : <CircleAlert className={cn("mt-0.5 size-4 shrink-0", c.severity === "error" ? "text-destructive-foreground" : "text-warning-foreground")} />}
            <span>
              {c.label}
              {c.detail && <span className="text-muted-foreground"> · {c.detail}</span>}
            </span>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-xs text-muted-foreground">Checked with our own arithmetic, not the reader&apos;s. Highlighted fields were read with low confidence.</p>
    </div>
  );
}

/** Shows the original from this tab's memory; it's never stored, so after a reload the reviewer re-selects the file. */
function OriginalViewer({ hash, fileName }: { hash: string; fileName: string }) {
  const [original, setOriginal] = useState<PreparedFile | null>(() => originalFor(hash));
  const [page, setPage] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [rotate, setRotate] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);

  async function choose(file: File) {
    setLoading(true);
    setError(null);
    try {
      if ((await sha256(file)) !== hash) {
        setError(`That's a different file from the one scanned (${fileName}).`);
        return;
      }
      const p = await prepareFile(file);
      keepOriginal(p);
      setOriginal(p);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => () => undefined, []);

  if (!original) {
    return (
      <div className="flex min-h-80 flex-col items-center justify-center gap-3 rounded-xl border border-dashed bg-muted/40 p-6 text-center">
        <FileUp className="size-6 text-muted-foreground" />
        <div className="text-sm font-medium">Original not in this window</div>
        <p className="max-w-sm text-sm text-muted-foreground">Scanned files aren&apos;t stored. Select {fileName} again to see it side by side; its fingerprint is checked so it&apos;s the same file.</p>
        <input ref={input} type="file" accept="application/pdf,image/*" className="hidden" onChange={(e) => e.target.files?.[0] && void choose(e.target.files[0])} />
        <Button size="sm" variant="outline" loading={loading} onClick={() => input.current?.click()}>
          Select the file
        </Button>
        {error && <p className="text-sm text-destructive-foreground">{error}</p>}
      </div>
    );
  }
  const p = original.pages[page]!;
  return (
    <div className="grid content-start gap-2 xl:sticky xl:top-4">
      <div className="flex items-center gap-1">
        <span className="mr-auto truncate text-sm text-muted-foreground">{original.file.name}</span>
        {original.pages.length > 1 && (
          <span className="flex items-center gap-1 text-sm tabular">
            <Button size="xs" variant="ghost" disabled={page === 0} onClick={() => setPage(page - 1)}>
              Prev
            </Button>
            {page + 1} / {original.pages.length}
            <Button size="xs" variant="ghost" disabled={page >= original.pages.length - 1} onClick={() => setPage(page + 1)}>
              Next
            </Button>
          </span>
        )}
        <Button size="icon-sm" variant="ghost" aria-label="Zoom out" onClick={() => setZoom((z) => Math.max(0.5, z - 0.25))}>
          <ZoomOut />
        </Button>
        <Button size="icon-sm" variant="ghost" aria-label="Zoom in" onClick={() => setZoom((z) => Math.min(3, z + 0.25))}>
          <ZoomIn />
        </Button>
        <Button size="icon-sm" variant="ghost" aria-label="Rotate" onClick={() => setRotate((r) => (r + 90) % 360)}>
          <RotateCw />
        </Button>
        <Button size="icon-sm" variant="ghost" aria-label="Download original" render={<a href={original.objectUrl} download={original.file.name} />}>
          <Copy />
        </Button>
      </div>
      <div className="max-h-[80vh] overflow-auto rounded-xl border bg-muted/40">
        {/* eslint-disable-next-line @next/next/no-img-element -- a local data URL from the user's own file */}
        <img src={p.image} alt={`Page ${page + 1} of the scanned invoice`} style={{ width: `${zoom * 100}%`, transform: `rotate(${rotate}deg)`, transformOrigin: "center" }} className="max-w-none transition-transform" />
      </div>
    </div>
  );
}

// ─── Posted bill (read-only, with actions) ───────────────────────────────────

function BillView({ bill: b }: { bill: Bill }) {
  const canApprove = useCan("purchases:approve");
  const canPay = useCan("payments:write");
  const [paying, setPaying] = useState(false);
  const [returning, setReturning] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const st = billStatusLabel(b, isoDay());
  const isNote = b.kind === "DEBIT_NOTE";
  return (
    <PageBody className="max-w-[1100px]">
      <Back kind={b.kind} />
      <div className="mt-3 flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-xl font-semibold tracking-tight tabular">{b.vendorInvoiceNumber && !isNote ? b.vendorInvoiceNumber : b.number}</h2>
            <Badge variant={st.tone}>{st.label}</Badge>
            {b.recurEvery && <Badge variant="outline">{RECUR_LABEL[b.recurEvery]}</Badge>}
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {BILL_KIND_LABEL[b.kind]} {b.number}
            {b.vendor && (
              <>
                {" from "}
                <Link href={`/vendors/${b.vendor.id}`} className="font-medium text-foreground hover:underline">
                  {b.vendor.name}
                </Link>
              </>
            )}{" "}
            · {fmtDate(b.billDate)}
            {b.dueDate && <> · due {fmtDate(b.dueDate)}</>}
          </p>
          {b.originalBill && (
            <p className="mt-1 text-sm">
              Returns goods against{" "}
              <Link href={`/purchases/${b.originalBill.id}`} className="font-medium hover:underline">
                {b.originalBill.vendorInvoiceNumber ?? b.originalBill.number}
              </Link>
            </p>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          {canPay && !isNote && b.vendor && dec(b.balanceDue).gt(0) && b.status !== "CANCELLED" && (
            <Button size="sm" onClick={() => setPaying(true)}>
              <Wallet /> Pay {formatINR(b.balanceDue)}
            </Button>
          )}
          {canApprove && !isNote && b.kind === "PURCHASE" && b.status !== "CANCELLED" && b.items.some((i) => i.productId || !i.accountId) && (
            <Button size="sm" variant="outline" onClick={() => setReturning(true)}>
              <Undo2 /> Return goods
            </Button>
          )}
          {canApprove && b.status !== "CANCELLED" && (
            <Button size="sm" variant="ghost" onClick={() => setCancelling(true)}>
              <Ban /> Cancel
            </Button>
          )}
        </div>
      </div>

      <div className="mt-4 flex flex-wrap gap-x-6 gap-y-1 text-sm">
        {b.posting ? (
          <span>
            In the books as{" "}
            <Link href={`/accounting/journals/${b.posting.id}`} className="font-medium tabular hover:underline">
              {b.posting.number}
            </Link>
          </span>
        ) : b.beforeBooks ? (
          <span className="text-muted-foreground">Before the books start: covered by the opening balance</span>
        ) : b.status === "CANCELLED" ? (
          <span className="text-muted-foreground">Cancelled: its entry was reversed</span>
        ) : null}
        {b.ocrDocument && <span className="text-muted-foreground">Scanned from {b.ocrDocument.fileName}</span>}
        {b.reverseCharge && <span>Reverse charge</span>}
        {b.placeOfSupply && <span className="text-muted-foreground">Place of supply {GST_STATES[b.placeOfSupply] ?? b.placeOfSupply}</span>}
      </div>

      <div className="mt-4 overflow-x-auto rounded-xl border bg-card">
        <Table className="min-w-[760px]">
          <TableHeader>
            <TableRow>
              <TableHead>Item</TableHead>
              <TableHead className="text-right">Qty</TableHead>
              <TableHead className="text-right">Rate</TableHead>
              <TableHead className="text-right">Discount</TableHead>
              <TableHead className="text-right">Taxable</TableHead>
              <TableHead className="text-right">GST</TableHead>
              <TableHead className="text-right">Total</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {b.items.map((i) => (
              <TableRow key={i.id}>
                <TableCell>
                  <div className="font-medium">{i.name}</div>
                  <div className="text-xs text-muted-foreground">
                    {i.product ? (
                      <Link href={`/inventory/${i.product.id}`} className="hover:underline">
                        {i.product.sku}
                      </Link>
                    ) : i.account ? (
                      i.account.name
                    ) : (
                      "Purchases"
                    )}
                    {i.hsnSac && ` · HSN ${i.hsnSac}`}
                  </div>
                </TableCell>
                <TableCell className="text-right tabular">
                  {dec(i.quantity).toString()} {i.unit}
                </TableCell>
                <TableCell className="text-right tabular">{fmtAmount(i.rate)}</TableCell>
                <TableCell className="text-right tabular">{fmtAmount(i.discountAmount) || "-"}</TableCell>
                <TableCell className="text-right tabular">{fmtAmount(i.taxableAmount)}</TableCell>
                <TableCell className="text-right tabular">
                  {dec(i.gstRate).toString()}%
                  <div className="text-xs text-muted-foreground">{fmtAmount(dec(i.cgst).plus(dec(i.sgst)).plus(dec(i.igst)).toFixed(2))}</div>
                </TableCell>
                <TableCell className="text-right font-medium tabular">{fmtAmount(i.total)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
          <TableFooter>
            <TableRow className="hover:bg-transparent">
              <TableCell colSpan={4} className="text-right text-muted-foreground">
                Taxable {formatINR(b.taxableTotal, { alwaysPaise: true })} ·{" "}
                {b.interState ? `IGST ${formatINR(b.igstTotal, { alwaysPaise: true })}` : `CGST ${formatINR(b.cgstTotal, { alwaysPaise: true })} · SGST ${formatINR(b.sgstTotal, { alwaysPaise: true })}`}
                {!dec(b.roundOff).isZero() && ` · round off ${formatINR(b.roundOff, { alwaysPaise: true })}`}
              </TableCell>
              <TableCell colSpan={3} className="text-right text-base font-semibold tabular">
                {formatINR(b.grandTotal, { alwaysPaise: true })}
              </TableCell>
            </TableRow>
          </TableFooter>
        </Table>
      </div>

      {!isNote && (
        <div className="mt-6 grid gap-6 md:grid-cols-2">
          <section>
            <h3 className="text-sm font-semibold">Payments</h3>
            <ul className="mt-2 grid gap-1.5 text-sm">
              {b.payments.map((p) => (
                <li key={p.id} className="flex justify-between gap-3">
                  <span>
                    <Link href={`/payments/${p.id}`} className="tabular hover:underline">
                      {p.number ?? "Payment"}
                    </Link>{" "}
                    <span className="text-muted-foreground">
                      {fmtDate(p.paidAt)} · {PAYMENT_METHOD_LABEL[p.method]}
                      {p.account && ` · ${p.account}`}
                    </span>
                  </span>
                  <span className="tabular">{fmtAmount(p.amount)}</span>
                </li>
              ))}
              {b.payments.length === 0 && <li className="text-muted-foreground">{b.vendor ? "Nothing paid yet." : "Paid from the account chosen on the expense."}</li>}
            </ul>
            <p className="mt-3 flex justify-between border-t pt-2 text-sm font-medium">
              <span>Balance due</span>
              <span className="tabular">{formatINR(b.balanceDue, { alwaysPaise: true })}</span>
            </p>
          </section>
          <section>
            <h3 className="text-sm font-semibold">Returns (debit notes)</h3>
            <ul className="mt-2 grid gap-1.5 text-sm">
              {b.debitNotes.map((d) => (
                <li key={d.id} className="flex justify-between gap-3">
                  <Link href={`/purchases/${d.id}`} className="tabular hover:underline">
                    {d.number} <span className="text-muted-foreground">{fmtDate(d.billDate)}</span>
                  </Link>
                  <span className="tabular">{fmtAmount(d.grandTotal)}</span>
                </li>
              ))}
              {b.debitNotes.length === 0 && <li className="text-muted-foreground">No goods returned.</li>}
            </ul>
          </section>
        </div>
      )}
      {b.notes && <p className="mt-6 whitespace-pre-line text-sm text-muted-foreground">{b.notes}</p>}

      {b.vendor && <MoneyDialog open={paying} onOpenChange={setPaying} direction="PAID" vendor={{ id: b.vendor.id, name: b.vendor.name, gstin: b.vendor.gstin }} preselect={[b.id]} amount={b.balanceDue} />}
      <Dialog open={returning} onOpenChange={setReturning}>
        <DialogPopup className="max-w-lg">{returning && <ReturnForm bill={b} onClose={() => setReturning(false)} />}</DialogPopup>
      </Dialog>
      <Dialog open={cancelling} onOpenChange={setCancelling}>
        <DialogPopup className="max-w-md">{cancelling && <CancelForm bill={b} onClose={() => setCancelling(false)} />}</DialogPopup>
      </Dialog>
    </PageBody>
  );
}

function ReturnForm({ bill, onClose }: { bill: Bill; onClose: () => void }) {
  const qc = useQueryClient();
  const router = useRouter();
  const [date, setDate] = useState(isoDay());
  const [reason, setReason] = useState("");
  const [qty, setQty] = useState<Record<string, string>>({});
  const m = useMutation({
    mutationFn: () => api.post<Bill>(`/purchases/${bill.id}/debit-note`, { date, reason: reason.trim(), lines: Object.entries(qty).filter(([, v]) => dec(v || "0").gt(0)).map(([itemId, quantity]) => ({ itemId, quantity })) }),
    onSuccess: (dn) => {
      for (const k of [["purchases"], ["accounting"], ["vendors"], ["vendor"], ["products"]]) qc.invalidateQueries({ queryKey: k });
      toast.success(`Debit note ${dn.number} posted`);
      onClose();
      router.push(`/purchases/${dn.id}`);
    },
    onError: (e) => toast.error("Not saved", errorMessage(e)),
  });
  return (
    <>
      <DialogHeader>
        <DialogTitle>Return goods to {bill.vendor?.name}</DialogTitle>
        <DialogDescription>Issues a debit note: stock goes out, and what you owe the vendor and your GST input go down by the same lines.</DialogDescription>
      </DialogHeader>
      <DialogPanel className="grid gap-3">
        <ul className="grid divide-y rounded-lg border">
          {bill.items.map((i) => (
            <li key={i.id} className="grid grid-cols-[1fr_6rem] items-center gap-3 px-3 py-2">
              <div className="min-w-0 text-sm">
                <div className="truncate font-medium">{i.name}</div>
                <div className="text-xs text-muted-foreground tabular">
                  Bought {dec(i.quantity).toString()} {i.unit} at {formatINR(i.rate)}
                </div>
              </div>
              <Input size="sm" nativeInput inputMode="decimal" value={qty[i.id] ?? ""} onChange={(e) => QTY.test(e.target.value) && setQty({ ...qty, [i.id]: e.target.value })} placeholder="0" aria-label={`Return quantity for ${i.name}`} className="text-right tabular" />
            </li>
          ))}
        </ul>
        <div className="grid grid-cols-[10rem_1fr] gap-3">
          <label className="grid gap-1.5 text-sm font-medium">
            Date
            <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="tabular" />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            Reason
            <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Dead on arrival, wrong size…" />
          </label>
        </div>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
        <Button disabled={reason.trim().length < 3 || !Object.values(qty).some((v) => dec(v || "0").gt(0))} loading={m.isPending} onClick={() => m.mutate()}>
          Issue debit note
        </Button>
      </DialogFooter>
    </>
  );
}

function CancelForm({ bill, onClose }: { bill: Bill; onClose: () => void }) {
  const qc = useQueryClient();
  const [reason, setReason] = useState("");
  const m = useMutation({
    mutationFn: () => api.post<Bill>(`/purchases/${bill.id}/cancel`, { reason: reason.trim() }),
    onSuccess: () => {
      for (const k of [["purchases"], ["accounting"], ["vendors"], ["vendor"], ["products"]]) qc.invalidateQueries({ queryKey: k });
      toast.success(`${bill.number} cancelled`);
      onClose();
    },
    onError: (e) => toast.error("Not cancelled", errorMessage(e)),
  });
  return (
    <>
      <DialogHeader>
        <DialogTitle>Cancel {bill.number}</DialogTitle>
        <DialogDescription>Reverses its entry in the books and takes its stock back out. The bill stays on record, marked cancelled. Void any payments against it first.</DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <label className="grid gap-1.5 text-sm font-medium">
          Reason
          <Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} className="font-normal" autoFocus />
        </label>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="ghost" />}>Keep it</DialogClose>
        <Button variant="destructive" disabled={reason.trim().length < 3} loading={m.isPending} onClick={() => m.mutate()}>
          Cancel bill
        </Button>
      </DialogFooter>
    </>
  );
}
