"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { BookOpenCheck, FileBarChart, ScanLine } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { Bar, BarChart, CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { dec, formatINR, formatINRCompact, fyLabel, fyRange, fyStartYear, OCR_STATUS_LABEL, VOUCHER_TYPE_LABEL, type VoucherType } from "@organo/shared";
import { ErrorState } from "@/components/common/error-state";
import { PageBody, PageHeader } from "@/components/common/page-header";
import { ScopeNote } from "@/components/common/scope-note";
import { SectionCard } from "@/components/common/section-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { useCan } from "@/hooks/use-me";
import { fmtBalance } from "@/lib/accounting";
import { api } from "@/lib/api";
import { useBooksStart } from "@/lib/books";
import { fmtDate, isoDay } from "@/lib/format";
import { cn } from "@/lib/utils";

interface Dash {
  from: string;
  to: string;
  metrics: Record<"revenue" | "expenses" | "grossProfit" | "netProfit" | "receivable" | "receivableOverdue" | "payable" | "payableOverdue" | "cash" | "bank" | "sales" | "purchases", string> & { stockMissingCost: number };
  series: Array<{ month: string; revenue: string; expenses: string; moneyIn: string; moneyOut: string; sales: string; purchases: string; receivable: string; payable: string }>;
  expenseBreakdown: Array<{ name: string; amount: string }>;
  recent: Array<{ id: string; number: string; voucherType: VoucherType; date: string; narration: string | null; total: string; reversal: boolean }>;
  topCustomers: Array<{ id: string; name: string; total: string }>;
  topVendors: Array<{ id: string; name: string; total: string }>;
  overdueReceivables: Array<{ id: string; name: string; total: string; buckets: Record<string, string> }>;
  overduePayables: Array<{ id: string; name: string; total: string; buckets: Record<string, string> }>;
  scans: Array<{ id: string; fileName: string; status: string; createdAt: string; bill: { id: string; number: string; total: string; vendor: string | null } | null }>;
  pendingScans: number;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const monthLabel = (m: string) => MONTHS[Number(m.slice(5, 7)) - 1] ?? m;

export function AccountingDashboard() {
  const today = isoDay();
  const fy = fyStartYear(today);
  const [from, setFrom] = useState(fyRange(fy).from);
  const [to, setTo] = useState(today);
  const { data: books } = useBooksStart();
  const canScan = useCan("ocr:upload");
  const q = useQuery({ queryKey: ["accounting", "dashboard", from, to], queryFn: () => api.get<Dash>("/accounting/dashboard", { from, to }), placeholderData: keepPreviousData });
  const d = q.data;
  const m = d?.metrics;
  const overdueOut = m ? dec(m.receivableOverdue) : dec(0);

  return (
    <PageBody>
      <PageHeader
        title="Accounting"
        description={
          <>
            {books?.booksFrom ? `Books from ${fmtDate(books.booksFrom)}. Every figure comes from posted entries.` : "Every figure comes from posted entries."} <ScopeNote className="ml-1 align-middle" />
          </>
        }
        actions={
          <>
            <Button size="sm" variant="outline" render={<Link href="/accounting/opening-balances" />}>
              <BookOpenCheck /> Opening balances
            </Button>
            <Button size="sm" variant="outline" render={<Link href="/accounting/reports" />}>
              <FileBarChart /> Reports
            </Button>
          </>
        }
      />
      <div className="mt-5 flex flex-wrap items-end gap-3">
        <span className="pb-1.5 text-sm font-medium">FY {fyLabel(fy)}</span>
        <label className="grid gap-1 text-xs font-medium text-muted-foreground">
          From
          <Input type="date" size="sm" value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} className="tabular" />
        </label>
        <label className="grid gap-1 text-xs font-medium text-muted-foreground">
          To
          <Input type="date" size="sm" value={to} onChange={(e) => e.target.value && setTo(e.target.value)} className="tabular" />
        </label>
      </div>

      {q.error ? (
        <ErrorState error={q.error} onRetry={() => q.refetch()} />
      ) : !d || !m ? (
        <div className="mt-5 grid gap-3">
          <Skeleton className="h-28" />
          <Skeleton className="h-72" />
        </div>
      ) : (
        <>
          {/* The question first: did the business make money, and what's owed either way. */}
          <div className="mt-5 grid gap-3 lg:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)_minmax(0,1fr)]">
            <div className="rounded-xl border bg-card p-4">
              <div className="text-xs font-medium text-muted-foreground">
                {dec(m.netProfit).isNegative() ? "Net loss" : "Net profit"}, {fmtDate(d.from)} to {fmtDate(d.to)}
              </div>
              <div className={cn("mt-1 text-3xl font-semibold tracking-tight tabular", dec(m.netProfit).isNegative() && "text-destructive-foreground")}>{formatINR(m.netProfit)}</div>
              <dl className="mt-3 grid grid-cols-3 gap-3 text-sm">
                <div>
                  <dt className="text-xs text-muted-foreground">Revenue</dt>
                  <dd className="font-medium tabular">{formatINR(m.revenue)}</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">Expenses</dt>
                  <dd className="font-medium tabular">{formatINR(m.expenses)}</dd>
                </div>
                <div>
                  <dt className="text-xs text-muted-foreground">Gross profit</dt>
                  <dd className="font-medium tabular">{formatINR(m.grossProfit)}</dd>
                </div>
              </dl>
              {m.stockMissingCost > 0 && <p className="mt-2 text-xs text-warning-foreground">{m.stockMissingCost} stocked products have no cost, so profit counts their closing stock as zero.</p>}
            </div>
            <Link href="/accounting/reports?r=receivables-ageing" className="rounded-xl border bg-card p-4 transition-colors hover:bg-accent/30">
              <div className="text-xs font-medium text-muted-foreground">Customers owe you</div>
              <div className="mt-1 text-2xl font-semibold tracking-tight tabular">{formatINR(m.receivable)}</div>
              <div className={cn("mt-1 text-xs", overdueOut.gt(0) ? "text-destructive-foreground" : "text-muted-foreground")}>{overdueOut.gt(0) ? `${formatINR(m.receivableOverdue)} overdue` : "Nothing overdue"}</div>
              <div className="mt-3 text-xs text-muted-foreground">Sales in period {formatINR(m.sales)}</div>
            </Link>
            <Link href="/accounting/reports?r=payables-ageing" className="rounded-xl border bg-card p-4 transition-colors hover:bg-accent/30">
              <div className="text-xs font-medium text-muted-foreground">You owe vendors</div>
              <div className="mt-1 text-2xl font-semibold tracking-tight tabular">{formatINR(m.payable)}</div>
              <div className={cn("mt-1 text-xs", dec(m.payableOverdue).gt(0) ? "text-destructive-foreground" : "text-muted-foreground")}>{dec(m.payableOverdue).gt(0) ? `${formatINR(m.payableOverdue)} overdue` : "Nothing overdue"}</div>
              <div className="mt-3 text-xs text-muted-foreground">Purchases in period {formatINR(m.purchases)}</div>
            </Link>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Mini label="Bank" value={fmtBalance(m.bank)} href="/banking" />
            <Mini label="Cash in hand" value={fmtBalance(m.cash)} href="/banking" />
            <Mini label="Scans to review" value={String(d.pendingScans)} href="/purchases?status=DRAFT" tone={d.pendingScans > 0 ? "warn" : undefined} />
            <Mini label="Sales less purchases" value={formatINR(dec(m.sales).minus(dec(m.purchases)).toFixed(2))} />
          </div>

          <div className="mt-6 grid gap-4 xl:grid-cols-2">
            <SectionCard title="Revenue and expenses" description="Per month, from the books (last 12 months to the end date)">
              <TwoSeries data={d.series} a={{ key: "revenue", label: "Revenue", color: "var(--chart-1)" }} b={{ key: "expenses", label: "Expenses", color: "var(--chart-4)" }} kind="line" />
            </SectionCard>
            <SectionCard title="Money in and out" description="Bank and cash movements, excluding transfers between them">
              <TwoSeries data={d.series} a={{ key: "moneyIn", label: "In", color: "var(--chart-1)" }} b={{ key: "moneyOut", label: "Out", color: "var(--chart-4)" }} kind="bar" />
            </SectionCard>
            <SectionCard title="Receivables and payables" description="Owed to you and by you at each month end">
              <TwoSeries data={d.series} a={{ key: "receivable", label: "Receivable", color: "var(--chart-1)" }} b={{ key: "payable", label: "Payable", color: "var(--chart-4)" }} kind="line" />
            </SectionCard>
            <SectionCard title="Sales and purchases" description="Before GST, net of credit and debit notes">
              <TwoSeries data={d.series} a={{ key: "sales", label: "Sales", color: "var(--chart-1)" }} b={{ key: "purchases", label: "Purchases", color: "var(--chart-4)" }} kind="bar" />
            </SectionCard>
          </div>

          <div className="mt-4 grid gap-4 xl:grid-cols-3">
            <SectionCard title="Where the money went" description={`Expenses, ${fmtDate(d.from)} to ${fmtDate(d.to)}`}>
              <Breakdown rows={d.expenseBreakdown} />
            </SectionCard>
            <SectionCard title="Overdue from customers">
              <PartyList rows={d.overdueReceivables.map((p) => ({ id: p.id, name: p.name, value: formatINR(dec(p.total).minus(dec(p.buckets.notDue ?? "0")).toFixed(2)), href: `/customers/${p.id}` }))} empty="Nobody is overdue." />
            </SectionCard>
            <SectionCard title="Overdue to vendors">
              <PartyList rows={d.overduePayables.map((p) => ({ id: p.id, name: p.name, value: formatINR(dec(p.total).minus(dec(p.buckets.notDue ?? "0")).toFixed(2)), href: `/vendors/${p.id}` }))} empty="No overdue bills." />
            </SectionCard>
            <SectionCard title="Top customers" description="Sales in the period">
              <PartyList rows={d.topCustomers.map((c) => ({ id: c.id, name: c.name, value: formatINR(c.total), href: `/customers/${c.id}` }))} empty="No sales in this period." />
            </SectionCard>
            <SectionCard title="Top vendors" description="Bills in the period">
              <PartyList rows={d.topVendors.map((v) => ({ id: v.id, name: v.name, value: formatINR(v.total), href: `/vendors/${v.id}` }))} empty="No bills in this period." />
            </SectionCard>
            <SectionCard
              title="Recent scans"
              action={
                canScan && (
                  <Button size="xs" variant="ghost" render={<Link href="/purchases/scan" />}>
                    <ScanLine /> Scan
                  </Button>
                )
              }
            >
              <ul className="grid gap-2 text-sm">
                {d.scans.map((s) => (
                  <li key={s.id} className="flex items-baseline justify-between gap-3">
                    <span className="min-w-0 truncate">
                      {s.bill ? (
                        <Link href={`/purchases/${s.bill.id}`} className="hover:underline">
                          {s.bill.vendor ?? s.fileName}
                        </Link>
                      ) : (
                        s.fileName
                      )}
                      <span className="text-xs text-muted-foreground"> · {OCR_STATUS_LABEL[s.status] ?? s.status}</span>
                    </span>
                    <span className="shrink-0 tabular">{s.bill ? formatINR(s.bill.total) : ""}</span>
                  </li>
                ))}
                {d.scans.length === 0 && <li className="text-muted-foreground">No invoices scanned yet.</li>}
              </ul>
            </SectionCard>
          </div>

          <SectionCard title="Recent entries" className="mt-4" action={<Button size="xs" variant="ghost" render={<Link href="/accounting/journals" />}>All journals</Button>}>
            <ul className="grid divide-y text-sm">
              {d.recent.map((e) => (
                <li key={e.id} className="grid grid-cols-[6rem_9rem_1fr_auto] items-baseline gap-3 py-2">
                  <span className="tabular text-muted-foreground">{fmtDate(e.date)}</span>
                  <Link href={`/accounting/journals/${e.id}`} className="tabular hover:underline">
                    {e.number}
                  </Link>
                  <span className="min-w-0 truncate">
                    <span className="text-muted-foreground">{e.reversal ? "Reversal" : VOUCHER_TYPE_LABEL[e.voucherType]}</span>
                    {e.narration && ` · ${e.narration}`}
                  </span>
                  <span className="tabular">{formatINR(e.total)}</span>
                </li>
              ))}
              {d.recent.length === 0 && <li className="py-4 text-muted-foreground">Nothing posted yet. Invoices, bills and payments dated from the books start post here on their own.</li>}
            </ul>
          </SectionCard>
        </>
      )}
    </PageBody>
  );
}

function Mini({ label, value, href, tone }: { label: string; value: string; href?: string; tone?: "warn" }) {
  const body = (
    <div className={cn("h-full rounded-xl border bg-card px-4 py-3", href && "transition-colors hover:bg-accent/30")}>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div className={cn("mt-0.5 text-lg font-semibold tabular", tone === "warn" && "text-warning-foreground")}>{value}</div>
    </div>
  );
  return href ? <Link href={href}>{body}</Link> : body;
}

function TwoSeries({ data, a, b, kind }: { data: Dash["series"]; a: { key: keyof Dash["series"][number]; label: string; color: string }; b: { key: keyof Dash["series"][number]; label: string; color: string }; kind: "line" | "bar" }) {
  const rows = data.map((r) => ({ month: r.month, a: Number(r[a.key]), b: Number(r[b.key]) }));
  const empty = rows.every((r) => !r.a && !r.b);
  const Chart = kind === "line" ? LineChart : BarChart;
  return (
    <div>
      <div className="mb-2 flex gap-4 text-xs text-muted-foreground">
        {[a, b].map((s) => (
          <span key={s.label} className="inline-flex items-center gap-1.5">
            <span className={cn("rounded-full", kind === "line" ? "h-0.5 w-3.5" : "size-2.5 rounded-[2px]")} style={{ background: s.color }} />
            {s.label}
          </span>
        ))}
      </div>
      <div className="relative h-56">
        {empty && <p className="absolute inset-0 grid place-items-center text-sm text-muted-foreground">Nothing posted in these months yet.</p>}
        <ResponsiveContainer width="100%" height="100%">
          <Chart data={rows} margin={{ top: 6, right: 8, bottom: 0, left: 0 }} barGap={2}>
            <CartesianGrid vertical={false} stroke="var(--chart-grid)" />
            <XAxis dataKey="month" tickFormatter={monthLabel} tickLine={false} axisLine={false} tick={{ fontSize: 11, fill: "var(--muted-foreground)" }} interval="preserveStartEnd" />
            <YAxis tickFormatter={(v: number) => formatINRCompact(v)} tickLine={false} axisLine={false} width={52} tick={{ fontSize: 11, fill: "var(--muted-foreground)" }} />
            <Tooltip
              cursor={{ fill: "var(--accent)", opacity: 0.4 }}
              content={({ active, payload, label }) =>
                active && payload?.length ? (
                  <div className="min-w-36 rounded-lg border bg-popover px-3 py-2 text-xs shadow-lg/5">
                    <p className="mb-1 font-medium">
                      {monthLabel(String(label))} {String(label).slice(0, 4)}
                    </p>
                    {[a, b].map((s, i) => (
                      <div key={s.label} className="flex justify-between gap-4 py-0.5">
                        <span className="text-muted-foreground">{s.label}</span>
                        <span className="font-semibold tabular">{formatINR(String(payload[i]?.value ?? 0))}</span>
                      </div>
                    ))}
                  </div>
                ) : null
              }
            />
            {kind === "line" ? (
              <>
                <Line dataKey="a" stroke={a.color} strokeWidth={2} dot={false} isAnimationActive={false} />
                <Line dataKey="b" stroke={b.color} strokeWidth={2} dot={false} isAnimationActive={false} />
              </>
            ) : (
              <>
                <Bar dataKey="a" fill={a.color} radius={[3, 3, 0, 0]} maxBarSize={14} isAnimationActive={false} />
                <Bar dataKey="b" fill={b.color} radius={[3, 3, 0, 0]} maxBarSize={14} isAnimationActive={false} />
              </>
            )}
          </Chart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}

function Breakdown({ rows }: { rows: Dash["expenseBreakdown"] }) {
  const max = Math.max(1, ...rows.map((r) => Number(r.amount)));
  if (!rows.length) return <p className="text-sm text-muted-foreground">No expenses posted in this period.</p>;
  return (
    <ul className="grid gap-2.5">
      {rows.map((r) => (
        <li key={r.name} className="grid gap-1">
          <div className="flex justify-between gap-3 text-sm">
            <span className="truncate">{r.name}</span>
            <span className="tabular">{formatINR(r.amount)}</span>
          </div>
          <div className="h-1.5 rounded-full bg-muted">
            <div className="h-full rounded-full bg-chart-1" style={{ width: `${(Number(r.amount) / max) * 100}%` }} />
          </div>
        </li>
      ))}
    </ul>
  );
}

function PartyList({ rows, empty }: { rows: Array<{ id: string; name: string; value: string; href: string }>; empty: string }) {
  if (!rows.length) return <p className="text-sm text-muted-foreground">{empty}</p>;
  return (
    <ul className="grid gap-2 text-sm">
      {rows.map((r) => (
        <li key={r.id} className="flex items-baseline justify-between gap-3">
          <Link href={r.href} className="min-w-0 truncate hover:underline">
            {r.name}
          </Link>
          <span className="shrink-0 tabular">{r.value}</span>
        </li>
      ))}
    </ul>
  );
}
