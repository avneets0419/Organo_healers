"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { Download, Printer } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { formatINR, LABOUR_JOB_STATUS_LABEL, LABOUR_JOB_STATUSES, type LabourJobStatus } from "@organo/shared";
import { ErrorState } from "@/components/common/error-state";
import { PageBody, PageHeader } from "@/components/common/page-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useOutlet } from "@/hooks/use-outlet";
import { api } from "@/lib/api";
import { downloadCsv, toCsv } from "@/lib/csv";
import { fmtDate, isoDay } from "@/lib/format";
import type { LabourWorker } from "@/lib/labour";
import { LabourTabs } from "./labour-ui";

const REPORTS = [
  { key: "daily-attendance", label: "Daily attendance", hint: "Every mark in the period, day by day" },
  { key: "monthly-attendance", label: "Attendance summary", hint: "Days by status and wages, per worker" },
  { key: "worker-attendance", label: "Worker-wise attendance", hint: "One worker's days", needsWorker: true },
  { key: "wage-register", label: "Wage register", hint: "Earned, paid, advances and owed, per worker" },
  { key: "payments", label: "Labour payments", hint: "Wages and advances paid, by mode" },
  { key: "outstanding", label: "Outstanding wages", hint: "What is owed today, payroll by payroll" },
  { key: "advances", label: "Advances", hint: "Advances still to recover" },
  { key: "jobs", label: "Occasional job expenses", hint: "Cost, paid and pending per job" },
  { key: "outlet-cost", label: "Labour cost by outlet", hint: "Regular wages and jobs per outlet" },
  { key: "customer-cost", label: "Labour cost by customer", hint: "Jobs linked to customers" },
] as const;
type Key = (typeof REPORTS)[number]["key"];

interface Report {
  columns: Array<{ key: string; label: string; type?: "date" | "money" | "count" | "text" | "status" | "link" }>;
  rows: Array<Record<string, string | number | null> & { id: string; href?: string }>;
  summary: Array<{ label: string; value: string; type: "money" | "count" }>;
  truncated?: boolean;
}

const monthStart = () => `${isoDay().slice(0, 8)}01`;

export function LabourReports() {
  const { current } = useOutlet();
  const [key, setKey] = useState<Key>("wage-register");
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(isoDay());
  const [workerId, setWorkerId] = useState("");
  const [type, setType] = useState("");
  const [jobStatus, setJobStatus] = useState("");
  const def = REPORTS.find((r) => r.key === key)!;
  const workers = useQuery({ queryKey: ["labour", "workers", "report-picker"], queryFn: () => api.page<LabourWorker>("/labour/workers", { active: "all", pageSize: 200 }) });
  const ready = !("needsWorker" in def) || !!workerId;
  const q = useQuery({
    queryKey: ["labour", "report", key, from, to, workerId, type, jobStatus, current?.id ?? "all"],
    queryFn: () => api.get<Report>(`/labour/reports/${key}`, { from, to, workerId: workerId || undefined, type: type || undefined, jobStatus: jobStatus || undefined }),
    enabled: ready && from <= to,
    placeholderData: keepPreviousData,
  });
  const data = q.data;
  const fmt = (v: string | number | null, t?: string) => (v === null || v === "" ? "-" : t === "money" ? formatINR(String(v)) : t === "date" ? fmtDate(String(v)) : String(v));

  function exportCsv() {
    if (!data) return;
    const rows = data.rows.map((r) => Object.fromEntries(data.columns.map((c) => [c.label, r[c.key] ?? ""])));
    downloadCsv(`organo-labour-${key}-${from}-${to}.csv`, toCsv(rows, data.columns.map((c) => c.label)));
  }

  return (
    <PageBody>
      <PageHeader
        title="Labour reports"
        description={`${current ? current.name : "All outlets (consolidated)"}. Export to CSV opens in Excel; Print saves as PDF.`}
        actions={
          <>
            <Button size="sm" variant="outline" disabled={!data?.rows.length} onClick={exportCsv}>
              <Download /> Export CSV
            </Button>
            <Button size="sm" variant="outline" disabled={!data?.rows.length} onClick={() => window.print()}>
              <Printer /> Print / PDF
            </Button>
          </>
        }
      />
      <div className="print:hidden">
        <LabourTabs />
      </div>
      <div className="mt-4 flex flex-wrap items-center gap-2 print:hidden">
        <Select value={key} onValueChange={(v) => setKey(v as Key)}>
          <SelectTrigger className="w-64" aria-label="Report">
            <SelectValue>{(v: string) => REPORTS.find((r) => r.key === v)?.label}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            {REPORTS.map((r) => (
              <SelectItem key={r.key} value={r.key}>
                <span>
                  {r.label}
                  <span className="block text-xs text-muted-foreground">{r.hint}</span>
                </span>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        <Input type="date" nativeInput size="sm" className="w-40" value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} aria-label="From" />
        <span className="text-sm text-muted-foreground">to</span>
        <Input type="date" nativeInput size="sm" className="w-40" value={to} onChange={(e) => e.target.value && setTo(e.target.value)} aria-label="To" />
        <Select value={workerId} onValueChange={(v) => setWorkerId((v as string) ?? "")}>
          <SelectTrigger className="w-52" aria-label="Worker">
            <SelectValue>{(v: string) => workers.data?.data.find((w) => w.id === v)?.name ?? "All workers"}</SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="">All workers</SelectItem>
            {(workers.data?.data ?? []).map((w) => (
              <SelectItem key={w.id} value={w.id}>
                {w.name} ({w.code})
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
        {(key === "wage-register" || key === "outstanding") && (
          <Select value={type} onValueChange={(v) => setType((v as string) ?? "")}>
            <SelectTrigger className="w-40" aria-label="Labour type">
              <SelectValue>{(v: string) => (v === "REGULAR" ? "Regular" : v === "OCCASIONAL" ? "Occasional" : "All labour")}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="">All labour</SelectItem>
              <SelectItem value="REGULAR">Regular</SelectItem>
              <SelectItem value="OCCASIONAL">Occasional</SelectItem>
            </SelectPopup>
          </Select>
        )}
        {(key === "jobs" || key === "customer-cost") && (
          <Select value={jobStatus} onValueChange={(v) => setJobStatus((v as string) ?? "")}>
            <SelectTrigger className="w-40" aria-label="Job status">
              <SelectValue>{(v: string) => (v ? LABOUR_JOB_STATUS_LABEL[v as LabourJobStatus] : "All but cancelled")}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="">All but cancelled</SelectItem>
              {LABOUR_JOB_STATUSES.map((s) => (
                <SelectItem key={s} value={s}>
                  {LABOUR_JOB_STATUS_LABEL[s]}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        )}
      </div>
      <h3 className="mt-4 hidden text-lg font-semibold print:block">
        {def.label}: {fmtDate(from)} to {fmtDate(to)}
      </h3>

      {!ready ? (
        <p className="mt-6 text-sm text-muted-foreground">Choose a worker for this report.</p>
      ) : q.error ? (
        <ErrorState error={q.error} onRetry={() => q.refetch()} />
      ) : !data ? (
        <Skeleton className="mt-4 h-60" />
      ) : (
        <>
          <div className="mt-4 flex flex-wrap gap-2">
            {data.summary.map((s) => (
              <div key={s.label} className="rounded-xl border bg-card px-4 py-2">
                <div className="text-xs text-muted-foreground">{s.label}</div>
                <div className="font-semibold tabular">{s.type === "money" ? formatINR(s.value) : s.value}</div>
              </div>
            ))}
          </div>
          <div className="mt-3 overflow-x-auto rounded-xl border bg-card">
            <Table className="min-w-[720px]">
              <TableHeader>
                <TableRow>
                  {data.columns.map((c) => (
                    <TableHead key={c.key} className={c.type === "money" || c.type === "count" ? "text-right" : undefined}>
                      {c.label}
                    </TableHead>
                  ))}
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.rows.map((r) => (
                  <TableRow key={r.id}>
                    {data.columns.map((c) => (
                      <TableCell key={c.key} className={c.type === "money" || c.type === "count" ? "text-right tabular" : c.type === "date" ? "tabular" : undefined}>
                        {c.type === "link" && r.href ? (
                          <Link href={r.href} className="font-medium hover:underline">
                            {fmt(r[c.key] ?? null, c.type)}
                          </Link>
                        ) : (
                          fmt(r[c.key] ?? null, c.type)
                        )}
                      </TableCell>
                    ))}
                  </TableRow>
                ))}
                {!data.rows.length && (
                  <TableRow>
                    <TableCell colSpan={data.columns.length} className="py-8 text-center text-muted-foreground">
                      Nothing in this period.
                    </TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
          </div>
          {data.truncated && <p className="mt-2 text-xs text-muted-foreground">Showing the first 2,000 rows. Narrow the dates or export in parts.</p>}
        </>
      )}
    </PageBody>
  );
}
