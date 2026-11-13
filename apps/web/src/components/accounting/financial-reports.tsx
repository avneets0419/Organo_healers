"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { CircleAlert, Download, Printer } from "lucide-react";
import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Fragment, useState } from "react";
import { dec, formatINR, fyLabel, fyRange, fyStartYear, VOUCHER_TYPE_LABEL, type VoucherType } from "@organo/shared";
import { ErrorState } from "@/components/common/error-state";
import { PageBody, PageHeader } from "@/components/common/page-header";
import { ScopeNote } from "@/components/common/scope-note";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { fmtAmount } from "@/lib/accounting";
import { api } from "@/lib/api";
import { downloadCsv, toCsv } from "@/lib/csv";
import { fmtDate, isoDay } from "@/lib/format";
import { cn } from "@/lib/utils";

const REPORTS = [
  { key: "profit-and-loss", label: "Profit & loss", kind: "range", group: "Statements" },
  { key: "balance-sheet", label: "Balance sheet", kind: "asOf", group: "Statements" },
  { key: "cash-flow", label: "Cash flow", kind: "range", group: "Statements" },
  { key: "trial-balance", label: "Trial balance", kind: "asOf", group: "Statements" },
  { key: "day-book", label: "Day book", kind: "range", group: "Books" },
  { key: "sales-register", label: "Sales register", kind: "range", group: "Books" },
  { key: "purchase-register", label: "Purchase register", kind: "range", group: "Books" },
  { key: "expense-register", label: "Expense register", kind: "range", group: "Books" },
  { key: "receivables-ageing", label: "Receivables ageing", kind: "asOf", group: "Outstanding" },
  { key: "payables-ageing", label: "Payables ageing", kind: "asOf", group: "Outstanding" },
  { key: "gst-summary", label: "GST summary", kind: "range", group: "Tax & stock" },
  { key: "stock-valuation", label: "Stock valuation", kind: "asOf", group: "Tax & stock" },
] as const;
type ReportKey = (typeof REPORTS)[number]["key"];

function presets(today: string) {
  const fy = fyStartYear(today);
  const m0 = `${today.slice(0, 7)}-01`;
  const prevMonthEnd = new Date(`${m0}T00:00:00Z`);
  prevMonthEnd.setUTCDate(0);
  const pm = prevMonthEnd.toISOString().slice(0, 10);
  return {
    thisFy: { label: `This year (FY ${fyLabel(fy)})`, ...fyRange(fy), to: today },
    lastFy: { label: `Last year (FY ${fyLabel(fy - 1)})`, ...fyRange(fy - 1) },
    thisMonth: { label: "This month", from: m0, to: today },
    lastMonth: { label: "Last month", from: `${pm.slice(0, 7)}-01`, to: pm },
  };
}

export function FinancialReports() {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const today = isoDay();
  const p = presets(today);
  const report = (REPORTS.find((r) => r.key === params.get("r"))?.key ?? "profit-and-loss") as ReportKey;
  const meta = REPORTS.find((r) => r.key === report)!;
  const [from, setFrom] = useState(params.get("from") ?? p.thisFy.from);
  const [to, setTo] = useState(params.get("to") ?? today);
  const [compare, setCompare] = useState(false);

  const setReport = (r: string) => {
    const q = new URLSearchParams(params.toString());
    q.set("r", r);
    router.replace(`${pathname}?${q.toString()}`, { scroll: false });
  };
  const applyPreset = (k: keyof typeof p) => {
    setFrom(p[k].from);
    setTo(p[k].to);
  };
  // Comparison: the same length of time, one year earlier.
  const yearBack = (d: string) => `${Number(d.slice(0, 4)) - 1}${d.slice(4)}`;
  const query = useQuery({
    queryKey: ["accounting", "report", report, from, to, compare],
    queryFn: () =>
      api.get<unknown>(`/accounting/reports/${report}`, {
        from,
        to,
        asOf: to,
        ...(compare && report === "profit-and-loss" ? { compareFrom: yearBack(from), compareTo: yearBack(to) } : {}),
        ...(compare && report === "balance-sheet" ? { compareTo: yearBack(to) } : {}),
      }),
    placeholderData: keepPreviousData,
  });

  return (
    <PageBody className="max-w-[1400px] print:max-w-none print:p-0">
      <PageHeader
        title="Financial reports"
        description={
          <>
            Worked out from posted entries. Drafts, proformas and anything before the books start aren&apos;t included. <ScopeNote className="ml-1 align-middle" />
          </>
        }
        className="print:hidden"
      />
      <div className="mt-5 grid gap-6 xl:grid-cols-[13rem_minmax(0,1fr)]">
        <nav aria-label="Reports" className="grid content-start gap-4 grid-cols-2 md:grid-cols-4 xl:grid-cols-1 print:hidden">
          {[...new Set(REPORTS.map((r) => r.group))].map((g) => (
            <div key={g}>
              <div className="px-2 text-xs font-medium text-muted-foreground">{g}</div>
              <div className="mt-1 grid gap-0.5">
                {REPORTS.filter((r) => r.group === g).map((r) => (
                  <button key={r.key} onClick={() => setReport(r.key)} aria-current={report === r.key ? "page" : undefined} className={cn("rounded-md px-2 py-1.5 text-left text-sm transition-colors", report === r.key ? "bg-accent font-medium" : "text-muted-foreground hover:bg-accent/50 hover:text-foreground")}>
                    {r.label}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </nav>
        <div className="min-w-0">
          <div className="flex flex-wrap items-end gap-3 print:hidden">
            {meta.kind === "range" && (
              <>
                <Select value="" onValueChange={(v) => applyPreset(v as keyof typeof p)}>
                  <SelectTrigger className="w-48" aria-label="Period">
                    <SelectValue>{() => "Choose a period"}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {(Object.keys(p) as Array<keyof typeof p>).map((k) => (
                      <SelectItem key={k} value={k}>
                        {p[k].label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <label className="grid gap-1 text-xs font-medium text-muted-foreground">
                  From
                  <Input type="date" size="sm" value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} className="tabular" />
                </label>
              </>
            )}
            <label className="grid gap-1 text-xs font-medium text-muted-foreground">
              {meta.kind === "range" ? "To" : "As of"}
              <Input type="date" size="sm" value={to} onChange={(e) => e.target.value && setTo(e.target.value)} className="tabular" />
            </label>
            {(report === "profit-and-loss" || report === "balance-sheet") && (
              <label className="flex items-center gap-2 pb-1.5 text-sm">
                <Switch checked={compare} onCheckedChange={setCompare} /> Compare with a year earlier
              </label>
            )}
            <div className="ml-auto flex gap-2">
              <Button size="sm" variant="outline" onClick={() => window.print()}>
                <Printer /> Print
              </Button>
              <Button size="sm" variant="outline" disabled={!query.data} onClick={() => exportReport(report, query.data, meta.kind === "range" ? `${from}-to-${to}` : to)}>
                <Download /> CSV
              </Button>
            </div>
          </div>
          <div className="mt-1 hidden print:block">
            <h2 className="text-lg font-semibold">{meta.label}</h2>
            <p className="text-sm">{meta.kind === "range" ? `${fmtDate(from)} to ${fmtDate(to)}` : `As of ${fmtDate(to)}`}</p>
          </div>
          <div className="mt-4">
            {query.error ? (
              <ErrorState error={query.error} onRetry={() => query.refetch()} />
            ) : !query.data ? (
              <Skeleton className="h-96" />
            ) : (
              <ReportBody report={report} data={query.data} />
            )}
          </div>
        </div>
      </div>
    </PageBody>
  );
}

// ─── Report bodies ───────────────────────────────────────────────────────────

interface Section {
  key: string;
  label: string;
  rows: Array<{ id: string; code: string; name: string; amount: string }>;
  total: string;
}

function ReportBody({ report, data }: { report: ReportKey; data: unknown }) {
  switch (report) {
    case "profit-and-loss":
      return <ProfitLoss data={data as { current: PL; compare: PL | null }} />;
    case "balance-sheet":
      return <BalanceSheet data={data as { current: BS; compare: BS | null }} />;
    case "cash-flow":
      return <CashFlow data={data as CF} />;
    case "trial-balance":
      return <TrialBalanceBody data={data as TB} />;
    case "day-book":
      return <DayBook data={data as DB} />;
    case "sales-register":
    case "purchase-register":
    case "expense-register":
      return <Register data={data as Reg} kind={report} />;
    case "receivables-ageing":
    case "payables-ageing":
      return <Ageing data={data as Age} />;
    case "gst-summary":
      return <Gst data={data as GstData} />;
    case "stock-valuation":
      return <Stock data={data as StockData} />;
  }
}

const Amt = ({ v, strong, muted }: { v: string | null | undefined; strong?: boolean; muted?: boolean }) => (
  <span className={cn("tabular", strong && "font-semibold", muted && "text-muted-foreground", v && dec(v).isNegative() && "text-destructive-foreground")}>{v == null ? "" : formatINR(v, { alwaysPaise: true })}</span>
);

interface PL {
  from: string;
  to: string;
  sales: Section;
  costOfSales: { openingStock: string; purchases: Section; direct: Section; closingStock: string; stockMissingCost: number; total: string };
  grossProfit: string;
  otherIncome: Section;
  indirect: Section;
  netProfit: string;
}

function PLRow({ label, a, b, strong, indent, href, compare }: { label: string; a: string | null; b?: string | null; strong?: boolean; indent?: boolean; href?: string; compare: boolean }) {
  return (
    <TableRow className={cn(strong && "hover:bg-transparent")}>
      <TableCell className={cn(indent && "pl-8", strong && "font-semibold")}>{href ? <Link href={href} className="hover:underline">{label}</Link> : label}</TableCell>
      <TableCell className="text-right"><Amt v={a} strong={strong} /></TableCell>
      {compare && <TableCell className="text-right"><Amt v={b ?? null} muted /></TableCell>}
    </TableRow>
  );
}

function ProfitLoss({ data }: { data: { current: PL; compare: PL | null } }) {
  const c = data.current;
  const x = data.compare;
  const find = (s: Section | undefined, id: string) => s?.rows.find((r) => r.id === id)?.amount;
  const sectionRows = (s: Section, sx?: Section) => s.rows.map((r) => <PLRow compare={!!x} key={r.id} label={r.name} a={r.amount} b={find(sx, r.id) ?? "0.00"} indent href={`/accounting/ledger?accountId=${r.id}&from=${c.from}&to=${c.to}`} />);
  return (
    <div className="overflow-x-auto rounded-xl border bg-card">
      <Table className="min-w-[560px]">
        <TableHeader>
          <TableRow>
            <TableHead>{fmtDate(c.from)} to {fmtDate(c.to)}</TableHead>
            <TableHead className="w-44 text-right">Amount</TableHead>
            {x && <TableHead className="w-44 text-right">{fmtDate(x.from)} to {fmtDate(x.to)}</TableHead>}
          </TableRow>
        </TableHeader>
        <TableBody>
          <PLRow compare={!!x} label="Sales" a={c.sales.total} b={x?.sales.total} strong />
          {sectionRows(c.sales, x?.sales)}
          <PLRow compare={!!x} label="Cost of goods sold" a={c.costOfSales.total} b={x?.costOfSales.total} strong />
          <PLRow compare={!!x} label="Opening stock" a={c.costOfSales.openingStock} b={x?.costOfSales.openingStock} indent />
          {sectionRows(c.costOfSales.purchases, x?.costOfSales.purchases)}
          {sectionRows(c.costOfSales.direct, x?.costOfSales.direct)}
          <PLRow compare={!!x} label="Less closing stock" a={dec(c.costOfSales.closingStock).neg().toFixed(2)} b={x ? dec(x.costOfSales.closingStock).neg().toFixed(2) : null} indent />
          <PLRow compare={!!x} label="Gross profit" a={c.grossProfit} b={x?.grossProfit} strong />
          {c.otherIncome.rows.length > 0 && <PLRow compare={!!x} label="Other income" a={c.otherIncome.total} b={x?.otherIncome.total} strong />}
          {sectionRows(c.otherIncome, x?.otherIncome)}
          <PLRow compare={!!x} label="Indirect expenses" a={c.indirect.total} b={x?.indirect.total} strong />
          {sectionRows(c.indirect, x?.indirect)}
        </TableBody>
        <TableFooter>
          <TableRow className="hover:bg-transparent">
            <TableCell className="text-base font-semibold">{dec(c.netProfit).isNegative() ? "Net loss" : "Net profit"}</TableCell>
            <TableCell className="text-right text-base"><Amt v={c.netProfit} strong /></TableCell>
            {x && <TableCell className="text-right"><Amt v={x.netProfit} muted /></TableCell>}
          </TableRow>
        </TableFooter>
      </Table>
      {c.costOfSales.stockMissingCost > 0 && (
        <p className="flex gap-2 border-t px-4 py-3 text-sm text-muted-foreground">
          <CircleAlert className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
          {c.costOfSales.stockMissingCost} stocked product{c.costOfSales.stockMissingCost === 1 ? " has" : "s have"} no purchase cost, so closing stock leaves {c.costOfSales.stockMissingCost === 1 ? "it" : "them"} at zero. Add a cost price or record a purchase bill.
        </p>
      )}
    </div>
  );
}

interface BS {
  asOf: string;
  assets: Section[];
  liabilities: Section[];
  equity: Section[];
  totalAssets: string;
  totalLiabilitiesAndEquity: string;
  balanced: boolean;
}

function BalanceSheet({ data }: { data: { current: BS; compare: BS | null } }) {
  const c = data.current;
  const side = (title: string, sections: Section[], total: string, cmp?: Section[]) => (
    <div className="overflow-x-auto rounded-xl border bg-card">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>{title}</TableHead>
            <TableHead className="w-40 text-right">{fmtDate(c.asOf)}</TableHead>
            {data.compare && <TableHead className="w-36 text-right">{fmtDate(data.compare.asOf)}</TableHead>}
          </TableRow>
        </TableHeader>
        <TableBody>
          {sections.map((s) => (
            <Fragment key={s.key}>
              <TableRow className="hover:bg-transparent">
                <TableCell className="font-semibold">{s.label}</TableCell>
                <TableCell className="text-right"><Amt v={s.total} strong /></TableCell>
                {data.compare && <TableCell className="text-right"><Amt v={cmp?.find((x) => x.key === s.key)?.total ?? null} muted /></TableCell>}
              </TableRow>
              {s.rows.map((r) => (
                <TableRow key={r.id}>
                  <TableCell className="pl-8">{r.code ? <Link href={`/accounting/ledger?accountId=${r.id}&to=${c.asOf}`} className="hover:underline">{r.name}</Link> : r.name}</TableCell>
                  <TableCell className="text-right"><Amt v={r.amount} /></TableCell>
                  {data.compare && <TableCell className="text-right"><Amt v={cmp?.flatMap((x) => x.rows).find((x) => x.id === r.id)?.amount ?? null} muted /></TableCell>}
                </TableRow>
              ))}
            </Fragment>
          ))}
        </TableBody>
        <TableFooter>
          <TableRow className="hover:bg-transparent">
            <TableCell className="font-semibold">Total</TableCell>
            <TableCell className="text-right"><Amt v={total} strong /></TableCell>
            {data.compare && <TableCell />}
          </TableRow>
        </TableFooter>
      </Table>
    </div>
  );
  return (
    <div className="grid gap-4">
      <p className={cn("text-sm font-medium", c.balanced ? "text-success-foreground" : "text-destructive-foreground")}>
        {c.balanced ? `Balances: assets equal liabilities and equity at ${formatINR(c.totalAssets)}` : `Out of balance: assets ${formatINR(c.totalAssets)}, liabilities and equity ${formatINR(c.totalLiabilitiesAndEquity)}`}
      </p>
      <div className="grid gap-4 xl:grid-cols-2">
        {side("What the business owns", c.assets, c.totalAssets, data.compare?.assets)}
        {side("What it owes, and the owner's stake", [...c.liabilities, ...c.equity], c.totalLiabilitiesAndEquity, data.compare ? [...data.compare.liabilities, ...data.compare.equity] : undefined)}
      </div>
    </div>
  );
}

interface CF {
  from: string;
  to: string;
  openingCash: string;
  sections: Array<{ key: string; label: string; rows: Array<{ name: string; amount: string }>; total: string }>;
  netChange: string;
  closingCash: string;
  reconciles: boolean;
}

function CashFlow({ data }: { data: CF }) {
  return (
    <div className="overflow-x-auto rounded-xl border bg-card">
      <Table className="min-w-[520px]">
        <TableBody>
          <TableRow className="hover:bg-transparent">
            <TableCell className="font-semibold">Cash and bank on {fmtDate(data.from)}</TableCell>
            <TableCell className="w-44 text-right"><Amt v={data.openingCash} strong /></TableCell>
          </TableRow>
          {data.sections.map((s) => (
            <Fragment key={s.key}>
              <TableRow className="hover:bg-transparent">
                <TableCell className="pt-5 font-semibold">{s.label}</TableCell>
                <TableCell className="pt-5 text-right"><Amt v={s.total} strong /></TableCell>
              </TableRow>
              {s.rows.map((r) => (
                <TableRow key={r.name}>
                  <TableCell className="pl-8">{dec(r.amount).isNegative() ? "Paid for " : "Received for "}{r.name}</TableCell>
                  <TableCell className="text-right"><Amt v={r.amount} /></TableCell>
                </TableRow>
              ))}
              {s.rows.length === 0 && (
                <TableRow className="hover:bg-transparent">
                  <TableCell className="pl-8 text-muted-foreground">Nothing</TableCell>
                  <TableCell />
                </TableRow>
              )}
            </Fragment>
          ))}
        </TableBody>
        <TableFooter>
          <TableRow className="hover:bg-transparent">
            <TableCell>Net change</TableCell>
            <TableCell className="text-right"><Amt v={data.netChange} /></TableCell>
          </TableRow>
          <TableRow className="hover:bg-transparent">
            <TableCell className="font-semibold">Cash and bank on {fmtDate(data.to)}</TableCell>
            <TableCell className="text-right"><Amt v={data.closingCash} strong /></TableCell>
          </TableRow>
        </TableFooter>
      </Table>
      {!data.reconciles && <p className="border-t px-4 py-3 text-sm text-destructive-foreground">Opening plus movements doesn&apos;t equal closing: report this as a bug.</p>}
    </div>
  );
}

interface TB {
  rows: Array<{ account: { id: string; code: string; name: string }; group: { name: string }; debit: string; credit: string }>;
  totalDebit: string;
  totalCredit: string;
  balanced: boolean;
}

function TrialBalanceBody({ data }: { data: TB }) {
  return (
    <div className="overflow-x-auto rounded-xl border bg-card">
      <Table className="min-w-[560px]">
        <TableHeader>
          <TableRow>
            <TableHead>Account</TableHead>
            <TableHead className="w-40 text-right">Debit</TableHead>
            <TableHead className="w-40 text-right">Credit</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.rows.map((r) => (
            <TableRow key={r.account.id}>
              <TableCell>
                <span className="text-muted-foreground tabular">{r.account.code}</span> {r.account.name}
                <div className="text-xs text-muted-foreground">{r.group.name}</div>
              </TableCell>
              <TableCell className="text-right tabular">{fmtAmount(r.debit)}</TableCell>
              <TableCell className="text-right tabular">{fmtAmount(r.credit)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
        <TableFooter>
          <TableRow className="hover:bg-transparent">
            <TableCell className={cn("font-semibold", data.balanced ? "text-success-foreground" : "text-destructive-foreground")}>{data.balanced ? "Balanced" : "Out of balance"}</TableCell>
            <TableCell className="text-right"><Amt v={data.totalDebit} strong /></TableCell>
            <TableCell className="text-right"><Amt v={data.totalCredit} strong /></TableCell>
          </TableRow>
        </TableFooter>
      </Table>
    </div>
  );
}

interface DB {
  entries: Array<{ id: string; number: string; date: string; voucherType: VoucherType; status: string; narration: string | null; total: string; lines: Array<{ account: string; party: string | null; debit: string; credit: string }> }>;
}

function DayBook({ data }: { data: DB }) {
  return (
    <div className="overflow-x-auto rounded-xl border bg-card">
      <Table className="min-w-[720px]">
        <TableHeader>
          <TableRow>
            <TableHead className="w-28">Date</TableHead>
            <TableHead className="w-40">Voucher</TableHead>
            <TableHead>Particulars</TableHead>
            <TableHead className="w-32 text-right">Debit</TableHead>
            <TableHead className="w-32 text-right">Credit</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.entries.map((e) => (
            <Fragment key={e.id}>
              {e.lines.map((l, i) => (
                <TableRow key={i} className={cn(i === 0 && "border-t-2", e.status === "REVERSED" && "text-muted-foreground")}>
                  <TableCell className="tabular">{i === 0 ? fmtDate(e.date) : ""}</TableCell>
                  <TableCell>
                    {i === 0 && (
                      <>
                        <Link href={`/accounting/journals/${e.id}`} className="tabular hover:underline">{e.number}</Link>
                        <div className="text-xs text-muted-foreground">{VOUCHER_TYPE_LABEL[e.voucherType]}</div>
                      </>
                    )}
                  </TableCell>
                  <TableCell className={cn(!dec(l.credit).isZero() && "pl-8")}>
                    {l.account}
                    {l.party && <span className="text-muted-foreground"> · {l.party}</span>}
                    {i === e.lines.length - 1 && e.narration && <div className="text-xs text-muted-foreground">{e.narration}</div>}
                  </TableCell>
                  <TableCell className="text-right tabular">{fmtAmount(l.debit)}</TableCell>
                  <TableCell className="text-right tabular">{fmtAmount(l.credit)}</TableCell>
                </TableRow>
              ))}
            </Fragment>
          ))}
          {data.entries.length === 0 && (
            <TableRow className="hover:bg-transparent">
              <TableCell colSpan={5} className="py-8 text-center text-sm text-muted-foreground">Nothing posted in this period.</TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
    </div>
  );
}

interface Reg {
  rows: Array<{ id: string; date: string; number: string; vendorInvoiceNumber?: string | null; type: string; party: string; gstin: string | null; taxable: string; cgst: string; sgst: string; igst: string; total: string; balance: string; category?: string | null }>;
  totals: Record<string, string>;
}

function Register({ data, kind }: { data: Reg; kind: string }) {
  const sales = kind === "sales-register";
  return (
    <div className="overflow-x-auto rounded-xl border bg-card">
      <Table className="min-w-[960px]">
        <TableHeader>
          <TableRow>
            <TableHead className="w-24">Date</TableHead>
            <TableHead>{sales ? "Invoice" : "Bill"}</TableHead>
            <TableHead>{sales ? "Customer" : "Vendor"}</TableHead>
            <TableHead className="text-right">Taxable</TableHead>
            <TableHead className="text-right">CGST</TableHead>
            <TableHead className="text-right">SGST</TableHead>
            <TableHead className="text-right">IGST</TableHead>
            <TableHead className="text-right">Total</TableHead>
            <TableHead className="text-right">Unpaid</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.rows.map((r) => (
            <TableRow key={r.id}>
              <TableCell className="tabular">{fmtDate(r.date)}</TableCell>
              <TableCell>
                <Link href={sales ? `/invoices/${r.id}` : `/purchases/${r.id}`} className="tabular hover:underline">{r.vendorInvoiceNumber ?? r.number}</Link>
                {(r.type === "CREDIT_NOTE" || r.type === "DEBIT_NOTE") && <div className="text-xs text-muted-foreground">{r.type === "CREDIT_NOTE" ? "Credit note" : "Debit note"}</div>}
                {r.category && <div className="text-xs text-muted-foreground">{r.category}</div>}
              </TableCell>
              <TableCell>
                {r.party}
                {r.gstin && <div className="text-xs text-muted-foreground tabular">{r.gstin}</div>}
              </TableCell>
              <TableCell className="text-right"><Amt v={r.taxable} /></TableCell>
              <TableCell className="text-right"><Amt v={dec(r.cgst).isZero() ? null : r.cgst} /></TableCell>
              <TableCell className="text-right"><Amt v={dec(r.sgst).isZero() ? null : r.sgst} /></TableCell>
              <TableCell className="text-right"><Amt v={dec(r.igst).isZero() ? null : r.igst} /></TableCell>
              <TableCell className="text-right"><Amt v={r.total} /></TableCell>
              <TableCell className="text-right"><Amt v={dec(r.balance).isZero() ? null : r.balance} muted /></TableCell>
            </TableRow>
          ))}
          {data.rows.length === 0 && (
            <TableRow className="hover:bg-transparent">
              <TableCell colSpan={9} className="py-8 text-center text-sm text-muted-foreground">Nothing in this period.</TableCell>
            </TableRow>
          )}
        </TableBody>
        <TableFooter>
          <TableRow className="hover:bg-transparent">
            <TableCell colSpan={3} className="font-semibold">Total ({data.rows.length})</TableCell>
            {["taxable", "cgst", "sgst", "igst", "total"].map((k) => (
              <TableCell key={k} className="text-right"><Amt v={data.totals[k]} strong /></TableCell>
            ))}
            <TableCell />
          </TableRow>
        </TableFooter>
      </Table>
    </div>
  );
}

interface Age {
  kind: "receivables" | "payables";
  asOf: string;
  parties: Array<{ id: string; name: string; phone: string | null; total: string; buckets: Record<string, string>; documents: Array<{ id: string; number: string; date: string; dueDate: string | null; balance: string; bucket: string }> }>;
  totals: Record<string, string>;
}

const BUCKET_LABEL: Record<string, string> = { notDue: "Not due", d0_30: "1–30 days", d31_60: "31–60", d61_90: "61–90", d90plus: "90+" };

function Ageing({ data }: { data: Age }) {
  const [open, setOpen] = useState<string | null>(null);
  const buckets = Object.keys(BUCKET_LABEL);
  return (
    <div className="grid gap-4">
      <dl className="grid grid-cols-2 gap-x-6 gap-y-3 rounded-xl border bg-card p-4 sm:grid-cols-4">
        <div><dt className="text-xs text-muted-foreground">{data.kind === "receivables" ? "Customers owe you" : "You owe vendors"}</dt><dd className="mt-0.5 text-lg font-semibold tabular">{formatINR(data.totals.total!)}</dd></div>
        <div><dt className="text-xs text-muted-foreground">Overdue</dt><dd className={cn("mt-0.5 text-base font-medium tabular", dec(data.totals.overdue!).gt(0) && "text-destructive-foreground")}>{formatINR(data.totals.overdue!)}</dd></div>
        <div><dt className="text-xs text-muted-foreground">Due today</dt><dd className="mt-0.5 text-base font-medium tabular">{formatINR(data.totals.dueToday!)}</dd></div>
        <div><dt className="text-xs text-muted-foreground">Due in the next 7 days</dt><dd className="mt-0.5 text-base font-medium tabular">{formatINR(data.totals.dueThisWeek!)}</dd></div>
      </dl>
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table className="min-w-[860px]">
          <TableHeader>
            <TableRow>
              <TableHead>{data.kind === "receivables" ? "Customer" : "Vendor"}</TableHead>
              {buckets.map((b) => <TableHead key={b} className="text-right">{BUCKET_LABEL[b]}</TableHead>)}
              <TableHead className="text-right">Total</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.parties.map((p) => (
              <Fragment key={p.id}>
                <TableRow className="cursor-pointer" onClick={() => setOpen(open === p.id ? null : p.id)}>
                  <TableCell>
                    <Link href={data.kind === "receivables" ? `/customers/${p.id}` : `/vendors/${p.id}`} className="font-medium hover:underline" onClick={(e) => e.stopPropagation()}>{p.name}</Link>
                    <div className="text-xs text-muted-foreground">{p.documents.length} open · click for detail</div>
                  </TableCell>
                  {buckets.map((b) => <TableCell key={b} className={cn("text-right tabular", b !== "notDue" && dec(p.buckets[b]!).gt(0) && "text-destructive-foreground")}>{dec(p.buckets[b]!).isZero() ? "" : formatINR(p.buckets[b]!)}</TableCell>)}
                  <TableCell className="text-right font-medium tabular">{formatINR(p.total)}</TableCell>
                </TableRow>
                {open === p.id && p.documents.map((d) => (
                  <TableRow key={d.id} className="bg-muted/30 hover:bg-muted/30">
                    <TableCell className="pl-8 text-sm">
                      <Link href={data.kind === "receivables" ? `/invoices/${d.id}` : `/purchases/${d.id}`} className="tabular hover:underline">{d.number}</Link>
                      <span className="text-muted-foreground"> · {fmtDate(d.date)}{d.dueDate ? ` · due ${fmtDate(d.dueDate)}` : ""}</span>
                    </TableCell>
                    {buckets.map((b) => <TableCell key={b} className="text-right text-sm tabular">{d.bucket === b ? formatINR(d.balance) : ""}</TableCell>)}
                    <TableCell />
                  </TableRow>
                ))}
              </Fragment>
            ))}
            {data.parties.length === 0 && (
              <TableRow className="hover:bg-transparent">
                <TableCell colSpan={7} className="py-8 text-center text-sm text-muted-foreground">Nothing outstanding.</TableCell>
              </TableRow>
            )}
          </TableBody>
          <TableFooter>
            <TableRow className="hover:bg-transparent">
              <TableCell className="font-semibold">Total</TableCell>
              {buckets.map((b) => <TableCell key={b} className="text-right"><Amt v={data.totals[b]} strong /></TableCell>)}
              <TableCell className="text-right"><Amt v={data.totals.total} strong /></TableCell>
            </TableRow>
          </TableFooter>
        </Table>
      </div>
      {data.kind === "receivables" && <p className="text-xs text-muted-foreground">Send reminders from the customer or invoice page (WhatsApp or email). A reminder never marks anything paid.</p>}
    </div>
  );
}

interface GstRow { rate: string; taxable: string; cgst: string; sgst: string; igst: string; tax: string }
interface GstData {
  note: string;
  output: { rows: GstRow[]; taxable: string; cgst: string; sgst: string; igst: string; tax: string; b2bTaxable: string; b2cTaxable: string };
  input: { rows: GstRow[]; taxable: string; cgst: string; sgst: string; igst: string; tax: string; reverseCharge: string };
  netPayable: string;
  hsn: Array<{ hsn: string; quantity: string; taxable: string; tax: string }>;
  ledgerCheck: { partial: boolean; outputInLedger: string; inputInLedger: string; outputMatches: boolean; inputMatches: boolean };
}

function GstTable({ title, s }: { title: string; s: GstData["output"] | GstData["input"] }) {
  return (
    <div className="overflow-x-auto rounded-xl border bg-card">
      <Table className="min-w-[620px]">
        <TableHeader>
          <TableRow>
            <TableHead>{title}</TableHead>
            <TableHead className="text-right">Taxable</TableHead>
            <TableHead className="text-right">CGST</TableHead>
            <TableHead className="text-right">SGST</TableHead>
            <TableHead className="text-right">IGST</TableHead>
            <TableHead className="text-right">Total tax</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {s.rows.map((r) => (
            <TableRow key={r.rate}>
              <TableCell>{r.rate}%</TableCell>
              <TableCell className="text-right"><Amt v={r.taxable} /></TableCell>
              <TableCell className="text-right"><Amt v={r.cgst} /></TableCell>
              <TableCell className="text-right"><Amt v={r.sgst} /></TableCell>
              <TableCell className="text-right"><Amt v={r.igst} /></TableCell>
              <TableCell className="text-right"><Amt v={r.tax} /></TableCell>
            </TableRow>
          ))}
        </TableBody>
        <TableFooter>
          <TableRow className="hover:bg-transparent">
            <TableCell className="font-semibold">Total</TableCell>
            <TableCell className="text-right"><Amt v={s.taxable} strong /></TableCell>
            <TableCell className="text-right"><Amt v={s.cgst} strong /></TableCell>
            <TableCell className="text-right"><Amt v={s.sgst} strong /></TableCell>
            <TableCell className="text-right"><Amt v={s.igst} strong /></TableCell>
            <TableCell className="text-right"><Amt v={s.tax} strong /></TableCell>
          </TableRow>
        </TableFooter>
      </Table>
    </div>
  );
}

function Gst({ data }: { data: GstData }) {
  return (
    <div className="grid gap-4">
      <dl className="grid grid-cols-2 gap-x-6 gap-y-3 rounded-xl border bg-card p-4 sm:grid-cols-4">
        <div><dt className="text-xs text-muted-foreground">GST on sales (output)</dt><dd className="mt-0.5 text-base font-medium tabular">{formatINR(data.output.tax, { alwaysPaise: true })}</dd></div>
        <div><dt className="text-xs text-muted-foreground">GST on purchases (input)</dt><dd className="mt-0.5 text-base font-medium tabular">{formatINR(data.input.tax, { alwaysPaise: true })}</dd></div>
        <div><dt className="text-xs text-muted-foreground">Reverse charge</dt><dd className="mt-0.5 text-base font-medium tabular">{formatINR(data.input.reverseCharge, { alwaysPaise: true })}</dd></div>
        <div><dt className="text-xs text-muted-foreground">Net payable</dt><dd className="mt-0.5 text-lg font-semibold tabular">{formatINR(data.netPayable, { alwaysPaise: true })}</dd></div>
      </dl>
      <GstTable title="Sales by rate" s={data.output} />
      <p className="text-xs text-muted-foreground">Registered buyers (B2B) {formatINR(data.output.b2bTaxable)} · unregistered (B2C) {formatINR(data.output.b2cTaxable)} taxable value.</p>
      <GstTable title="Purchases by rate" s={data.input} />
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table className="min-w-[520px]">
          <TableHeader>
            <TableRow>
              <TableHead>HSN (sales)</TableHead>
              <TableHead className="text-right">Quantity</TableHead>
              <TableHead className="text-right">Taxable</TableHead>
              <TableHead className="text-right">Tax</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.hsn.map((h) => (
              <TableRow key={h.hsn}>
                <TableCell className={cn("tabular", h.hsn === "Not set" && "text-warning-foreground")}>{h.hsn}</TableCell>
                <TableCell className="text-right tabular">{dec(h.quantity).toString()}</TableCell>
                <TableCell className="text-right"><Amt v={h.taxable} /></TableCell>
                <TableCell className="text-right"><Amt v={h.tax} /></TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      <div className="rounded-lg bg-muted px-4 py-3 text-sm">
        <div className="font-medium">Checked against the books</div>
        <p className="mt-1 text-muted-foreground">
          {data.ledgerCheck.partial
            ? "This period starts before the books do, so documents before that aren't in the ledger to compare."
            : `Output GST accounts: ${formatINR(data.ledgerCheck.outputInLedger, { alwaysPaise: true })} ${data.ledgerCheck.outputMatches ? "(matches)" : "(differs: check for documents edited after posting)"} · Input GST accounts: ${formatINR(data.ledgerCheck.inputInLedger, { alwaysPaise: true })} ${data.ledgerCheck.inputMatches ? "(matches)" : "(differs)"}`}
        </p>
        <p className="mt-2 text-xs text-muted-foreground">{data.note}</p>
      </div>
    </div>
  );
}

interface StockData {
  asOf: string;
  rows: Array<{ id: string; sku: string; name: string; unit: string; quantity: string; unitCost: string | null; value: string; costSource: string }>;
  total: string;
  missingCost: number;
}

function Stock({ data }: { data: StockData }) {
  return (
    <div className="overflow-x-auto rounded-xl border bg-card">
      <Table className="min-w-[640px]">
        <TableHeader>
          <TableRow>
            <TableHead>Product</TableHead>
            <TableHead className="text-right">On hand</TableHead>
            <TableHead className="text-right">Unit cost</TableHead>
            <TableHead className="text-right">Value</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {data.rows.map((r) => (
            <TableRow key={r.id}>
              <TableCell>
                <Link href={`/inventory/${r.id}`} className="hover:underline">{r.name}</Link>
                <div className="text-xs text-muted-foreground tabular">{r.sku}</div>
              </TableCell>
              <TableCell className="text-right tabular">{dec(r.quantity).toString()} {r.unit}</TableCell>
              <TableCell className="text-right tabular">
                {r.unitCost ? formatINR(r.unitCost, { alwaysPaise: true }) : <span className="text-warning-foreground">No cost</span>}
                <div className="text-xs text-muted-foreground">{r.costSource === "purchases" ? "average of purchases" : r.costSource === "product" ? "product cost price" : ""}</div>
              </TableCell>
              <TableCell className="text-right"><Amt v={r.value} /></TableCell>
            </TableRow>
          ))}
        </TableBody>
        <TableFooter>
          <TableRow className="hover:bg-transparent">
            <TableCell colSpan={3} className="font-semibold">Closing stock</TableCell>
            <TableCell className="text-right"><Amt v={data.total} strong /></TableCell>
          </TableRow>
        </TableFooter>
      </Table>
      {data.missingCost > 0 && <p className="border-t px-4 py-3 text-sm text-muted-foreground">{data.missingCost} product(s) in stock have no cost yet and are valued at zero.</p>}
    </div>
  );
}

// ─── CSV export ──────────────────────────────────────────────────────────────

function exportReport(report: ReportKey, data: unknown, suffix: string) {
  const file = `${report}-${suffix}.csv`;
  const flatSections = (prefix: string, sections: Section[]) => sections.flatMap((s) => [{ section: prefix, line: s.label, amount: s.total }, ...s.rows.map((r) => ({ section: prefix, line: `  ${r.name}`, amount: r.amount }))]);
  switch (report) {
    case "profit-and-loss": {
      const c = (data as { current: PL }).current;
      const rows = [
        ...flatSections("Income", [c.sales]),
        { section: "Cost of sales", line: "Opening stock", amount: c.costOfSales.openingStock },
        ...flatSections("Cost of sales", [c.costOfSales.purchases, c.costOfSales.direct]),
        { section: "Cost of sales", line: "Less closing stock", amount: dec(c.costOfSales.closingStock).neg().toFixed(2) },
        { section: "", line: "Gross profit", amount: c.grossProfit },
        ...flatSections("Other", [c.otherIncome, c.indirect]),
        { section: "", line: "Net profit", amount: c.netProfit },
      ];
      return downloadCsv(file, toCsv(rows, ["section", "line", "amount"]));
    }
    case "balance-sheet": {
      const c = (data as { current: BS }).current;
      return downloadCsv(file, toCsv([...flatSections("Assets", c.assets), ...flatSections("Liabilities", c.liabilities), ...flatSections("Equity", c.equity)], ["section", "line", "amount"]));
    }
    case "cash-flow": {
      const c = data as CF;
      return downloadCsv(file, toCsv([{ section: "", line: "Opening cash", amount: c.openingCash }, ...c.sections.flatMap((s) => [{ section: s.label, line: "Total", amount: s.total }, ...s.rows.map((r) => ({ section: s.label, line: r.name, amount: r.amount }))]), { section: "", line: "Closing cash", amount: c.closingCash }], ["section", "line", "amount"]));
    }
    case "trial-balance":
      return downloadCsv(file, toCsv((data as TB).rows.map((r) => ({ code: r.account.code, account: r.account.name, group: r.group.name, debit: r.debit, credit: r.credit })), ["code", "account", "group", "debit", "credit"]));
    case "day-book":
      return downloadCsv(file, toCsv((data as DB).entries.flatMap((e) => e.lines.map((l) => ({ date: e.date, voucher: e.number, type: e.voucherType, account: l.account, party: l.party ?? "", debit: l.debit, credit: l.credit, narration: e.narration ?? "" }))), ["date", "voucher", "type", "account", "party", "debit", "credit", "narration"]));
    case "sales-register":
    case "purchase-register":
    case "expense-register":
      return downloadCsv(file, toCsv((data as Reg).rows.map((r) => ({ ...r, number: r.vendorInvoiceNumber ?? r.number })), ["date", "number", "type", "party", "gstin", "taxable", "cgst", "sgst", "igst", "total", "balance"]));
    case "receivables-ageing":
    case "payables-ageing":
      return downloadCsv(file, toCsv((data as Age).parties.map((p) => ({ party: p.name, ...p.buckets, total: p.total })), ["party", "notDue", "d0_30", "d31_60", "d61_90", "d90plus", "total"]));
    case "gst-summary": {
      const g = data as GstData;
      return downloadCsv(file, toCsv([...g.output.rows.map((r) => ({ side: "Output", ...r })), ...g.input.rows.map((r) => ({ side: "Input", ...r }))], ["side", "rate", "taxable", "cgst", "sgst", "igst", "tax"]));
    }
    case "stock-valuation":
      return downloadCsv(file, toCsv((data as StockData).rows, ["sku", "name", "quantity", "unit", "unitCost", "value"]));
  }
}
