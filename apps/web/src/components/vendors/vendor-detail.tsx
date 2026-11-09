"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, FilePlus2, Mail, MoreHorizontal, PencilLine, Phone, Power, ScanLine, Wallet } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { BILL_KIND_LABEL, dec, formatINR, formatPhone, GST_STATES, PAYMENT_METHOD_LABEL } from "@organo/shared";
import { PartyLedger } from "@/components/accounting/party-ledger";
import { ErrorState } from "@/components/common/error-state";
import { PageBody } from "@/components/common/page-header";
import { MoneyDialog } from "@/components/payments/money-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "@/components/ui/menu";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import { usePageTitle } from "@/hooks/use-page-title";
import { useCan } from "@/hooks/use-me";
import { fmtAmount } from "@/lib/accounting";
import { api } from "@/lib/api";
import { billStatusLabel, type BillListRow, type MoneyRow, type VendorDetail as VendorDetailT } from "@/lib/books";
import { fmtDate, isoDay } from "@/lib/format";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { VendorFormSheet } from "./vendor-form-sheet";

export function VendorDetail({ id }: { id: string }) {
  const qc = useQueryClient();
  const canWrite = useCan("vendors:write");
  const canPay = useCan("payments:write");
  const canBill = useCan("purchases:write");
  const [editing, setEditing] = useState(false);
  const [paying, setPaying] = useState(false);
  const vendor = useQuery({ queryKey: ["vendor", id], queryFn: () => api.get<VendorDetailT>(`/vendors/${id}`) });
  const activity = useQuery({ queryKey: ["vendor", id, "activity"], queryFn: () => api.get<{ bills: BillListRow[]; payments: MoneyRow[] }>(`/vendors/${id}/activity`) });
  usePageTitle(vendor.data?.name ?? "Vendor");
  const toggle = useMutation({
    mutationFn: () => api.patch(`/vendors/${id}`, { active: !vendor.data!.active }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["vendor", id] });
      qc.invalidateQueries({ queryKey: ["vendors"] });
      toast.success(vendor.data!.active ? "Vendor deactivated" : "Vendor reactivated");
    },
    onError: (e) => toast.error(e),
  });

  if (vendor.error) return <PageBody><ErrorState error={vendor.error} onRetry={() => vendor.refetch()} /></PageBody>;
  const v = vendor.data;
  if (!v) return <PageBody className="grid gap-3"><Skeleton className="h-8 w-56" /><Skeleton className="h-24" /><Skeleton className="h-64" /></PageBody>;
  const s = v.summary;
  const today = isoDay();
  const bills = (activity.data?.bills ?? []).filter((b) => b.kind !== "DEBIT_NOTE");
  const debitNotes = (activity.data?.bills ?? []).filter((b) => b.kind === "DEBIT_NOTE");

  return (
    <PageBody>
      <Link href="/vendors" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> Vendors
      </Link>
      <div className="mt-3 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-xl font-semibold tracking-tight">{v.name}</h2>
            {v.category && <Badge variant="outline">{v.category.name}</Badge>}
            {!v.active && <Badge variant="secondary">Inactive</Badge>}
          </div>
          <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-sm text-muted-foreground">
            {v.gstin && <span className="tabular">GSTIN {v.gstin}</span>}
            {v.stateCode && <span>{GST_STATES[v.stateCode]}</span>}
            {v.phone && (
              <a href={`tel:${v.phone}`} className="inline-flex items-center gap-1 hover:text-foreground">
                <Phone className="size-3.5" /> {formatPhone(v.phone)}
              </a>
            )}
            {v.email && (
              <a href={`mailto:${v.email}`} className="inline-flex items-center gap-1 hover:text-foreground">
                <Mail className="size-3.5" /> {v.email}
              </a>
            )}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {canBill && (
            <>
              <Button size="sm" variant="outline" render={<Link href={`/purchases/scan?vendorId=${v.id}`} />}>
                <ScanLine /> Scan invoice
              </Button>
              <Button size="sm" variant="outline" render={<Link href={`/purchases/new?vendorId=${v.id}`} />}>
                <FilePlus2 /> Add bill
              </Button>
            </>
          )}
          {canPay && (
            <Button size="sm" onClick={() => setPaying(true)}>
              <Wallet /> Pay vendor
            </Button>
          )}
          {canWrite && (
            <Menu>
              <MenuTrigger render={<Button size="icon-sm" variant="ghost" aria-label="More" />}>
                <MoreHorizontal />
              </MenuTrigger>
              <MenuPopup align="end">
                <MenuItem onClick={() => setEditing(true)}>
                  <PencilLine /> Edit vendor
                </MenuItem>
                <MenuItem onClick={() => toggle.mutate()}>
                  <Power /> {v.active ? "Deactivate" : "Reactivate"}
                </MenuItem>
              </MenuPopup>
            </Menu>
          )}
        </div>
      </div>

      <dl className="mt-5 grid grid-cols-2 gap-x-6 gap-y-4 rounded-xl border bg-card p-4 sm:grid-cols-3 lg:grid-cols-6">
        <Figure label="You owe" value={dec(s.payable).isNegative() ? `${formatINR(dec(s.payable).abs().toFixed(2))} advance` : formatINR(s.payable)} strong />
        <Figure label="Overdue" value={formatINR(s.overdue)} tone={dec(s.overdue).gt(0) ? "bad" : undefined} />
        <Figure label="Total purchases" value={formatINR(s.totalPurchases)} hint={`${s.billCount} bill${s.billCount === 1 ? "" : "s"}`} />
        <Figure label="Total paid" value={formatINR(s.totalPaid)} />
        <Figure label="Returned (debit notes)" value={formatINR(s.debitNotes)} />
        <Figure label="Last transaction" value={s.lastTransaction ? fmtDate(s.lastTransaction) : "None yet"} hint={`Opening ${formatINR(s.opening)}`} />
      </dl>

      <Tabs defaultValue="ledger" className="mt-6">
        <TabsList variant="underline" className="w-full justify-start border-b *:data-[slot=tabs-tab]:grow-0 *:data-[slot=tabs-tab]:px-3">
          <TabsTab value="ledger">Ledger</TabsTab>
          <TabsTab value="bills">Bills ({bills.length})</TabsTab>
          <TabsTab value="payments">Payments ({activity.data?.payments.length ?? 0})</TabsTab>
          <TabsTab value="debit">Debit notes ({debitNotes.length})</TabsTab>
          <TabsTab value="details">Details</TabsTab>
        </TabsList>
        <TabsPanel value="ledger" className="pt-4">
          <PartyLedger kind="vendor" id={v.id} name={v.name} />
        </TabsPanel>
        <TabsPanel value="bills" className="pt-4">
          <BillsTable rows={bills} today={today} empty="No bills from this vendor yet." />
        </TabsPanel>
        <TabsPanel value="payments" className="pt-4">
          <div className="overflow-x-auto rounded-xl border bg-card">
            <Table className="min-w-[640px]">
              <TableHeader>
                <TableRow>
                  <TableHead>Date</TableHead>
                  <TableHead>Payment</TableHead>
                  <TableHead>Against</TableHead>
                  <TableHead className="text-right">Amount</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(activity.data?.payments ?? []).map((p) => (
                  <TableRow key={p.id} className={cn(p.voidedAt && "text-muted-foreground line-through")}>
                    <TableCell className="tabular">{fmtDate(p.paidAt)}</TableCell>
                    <TableCell>
                      <Link href={`/payments/${p.id}`} className="tabular hover:underline">
                        {p.number ?? "Payment"}
                      </Link>
                      <div className="text-xs text-muted-foreground">
                        {PAYMENT_METHOD_LABEL[p.method]}
                        {p.account && ` · ${p.account.name}`}
                        {p.reference && ` · ${p.reference}`}
                      </div>
                    </TableCell>
                    <TableCell className="text-sm">{p.allocations.map((a) => a.purchaseBill?.number).filter(Boolean).join(", ") || <span className="text-muted-foreground">Advance</span>}</TableCell>
                    <TableCell className="text-right tabular">{fmtAmount(p.amount)}</TableCell>
                  </TableRow>
                ))}
                {activity.data?.payments.length === 0 && (
                  <TableRow className="hover:bg-transparent">
                    <TableCell colSpan={4} className="py-8 text-center text-sm text-muted-foreground">
                      No payments yet.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>
        </TabsPanel>
        <TabsPanel value="debit" className="pt-4">
          <BillsTable rows={debitNotes} today={today} empty="No goods returned to this vendor. Create a debit note from a bill's page." />
        </TabsPanel>
        <TabsPanel value="details" className="pt-4">
          <div className="grid gap-6 rounded-xl border bg-card p-5 text-sm md:grid-cols-2">
            <Detail label="Legal name" value={v.legalName} />
            <Detail label="PAN" value={v.pan} />
            <Detail label="Contact person" value={v.contactPerson} />
            <Detail label="Billing address" value={v.billingAddress} />
            <Detail label="Credit period" value={v.creditDays != null ? `${v.creditDays} days` : null} />
            <Detail label="Credit limit" value={v.creditLimit ? formatINR(v.creditLimit) : null} />
            <Detail label="Payment terms" value={v.paymentTerms} />
            <Detail label="Bank" value={[v.bankName, v.accountName, v.accountNumber, v.ifsc].filter(Boolean).join(" · ") || null} />
            <Detail label="UPI" value={v.upiId} />
            <Detail label="Notes" value={v.notes} />
            {v.contacts.length > 0 && (
              <div className="md:col-span-2">
                <div className="text-xs text-muted-foreground">Other contacts</div>
                <ul className="mt-1 grid gap-1">
                  {v.contacts.map((c) => (
                    <li key={c.id}>
                      {c.name}
                      {c.role && <span className="text-muted-foreground"> · {c.role}</span>}
                      {c.phone && <span className="text-muted-foreground tabular"> · {formatPhone(c.phone)}</span>}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </TabsPanel>
      </Tabs>

      <VendorFormSheet open={editing} onOpenChange={setEditing} vendor={v} />
      <MoneyDialog open={paying} onOpenChange={setPaying} direction="PAID" vendor={{ id: v.id, name: v.name, gstin: v.gstin }} />
    </PageBody>
  );
}

function Figure({ label, value, hint, strong, tone }: { label: string; value: string; hint?: string; strong?: boolean; tone?: "bad" }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={cn("mt-0.5 tabular", strong ? "text-lg font-semibold" : "text-base font-medium", tone === "bad" && "text-destructive-foreground")}>{value}</dd>
      {hint && <dd className="text-xs text-muted-foreground">{hint}</dd>}
    </div>
  );
}

function Detail({ label, value }: { label: string; value: string | null }) {
  return (
    <div>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className="mt-0.5 whitespace-pre-line">{value || <span className="text-muted-foreground">-</span>}</div>
    </div>
  );
}

export function BillsTable({ rows, today, empty }: { rows: BillListRow[]; today: string; empty: string }) {
  return (
    <div className="overflow-x-auto rounded-xl border bg-card">
      <Table className="min-w-[720px]">
        <TableHeader>
          <TableRow>
            <TableHead>Date</TableHead>
            <TableHead>Bill</TableHead>
            <TableHead>Due</TableHead>
            <TableHead className="text-right">Total</TableHead>
            <TableHead className="text-right">Balance</TableHead>
            <TableHead className="text-right">Status</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((b) => {
            const st = billStatusLabel(b, today);
            return (
              <TableRow key={b.id}>
                <TableCell className="tabular">{fmtDate(b.billDate)}</TableCell>
                <TableCell>
                  <Link href={`/purchases/${b.id}`} className="font-medium tabular hover:underline">
                    {b.vendorInvoiceNumber ?? b.number}
                  </Link>
                  <div className="text-xs text-muted-foreground tabular">
                    {b.vendorInvoiceNumber ? `${b.number} · ` : ""}
                    {BILL_KIND_LABEL[b.kind]}
                  </div>
                </TableCell>
                <TableCell className="tabular text-muted-foreground">{b.dueDate ? fmtDate(b.dueDate) : "-"}</TableCell>
                <TableCell className="text-right tabular">{fmtAmount(b.grandTotal)}</TableCell>
                <TableCell className="text-right tabular">{fmtAmount(b.balanceDue) || "-"}</TableCell>
                <TableCell className="text-right">
                  <Badge variant={st.tone} size="sm">
                    {st.label}
                  </Badge>
                </TableCell>
              </TableRow>
            );
          })}
          {rows.length === 0 && (
            <TableRow className="hover:bg-transparent">
              <TableCell colSpan={6} className="py-8 text-center text-sm text-muted-foreground">
                {empty}
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
    </div>
  );
}
