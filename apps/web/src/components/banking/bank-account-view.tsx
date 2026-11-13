"use client";

import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, CheckCircle2, EyeOff, FileUp, Link2, Plus, Undo2 } from "lucide-react";
import Link from "next/link";
import { useMemo, useRef, useState } from "react";
import { dec, formatINR, fyRange, fyStartYear } from "@organo/shared";
import { AccountPicker, CustomerPicker, VendorPicker, type CustomerOption, type VendorOption } from "@/components/accounting/pickers";
import { ErrorState } from "@/components/common/error-state";
import { PageBody } from "@/components/common/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { usePageTitle } from "@/hooks/use-page-title";
import { useCan } from "@/hooks/use-me";
import { fmtAmount, fmtBalance, useChart } from "@/lib/accounting";
import { api, errorMessage } from "@/lib/api";
import { useMoneyAccounts } from "@/lib/books";
import { parseCsvRows } from "@/lib/csv";
import { fmtDate, isoDay } from "@/lib/format";
import { sha256 } from "@/lib/scan";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";

interface Reconcile {
  account: { id: string; name: string; kind: string };
  from: string;
  to: string;
  statement: Array<{ id: string; date: string; description: string; reference: string | null; debit: string; credit: string; balance: string | null; status: string; note: string | null; matchedLineIds: string[]; suggestions: string[] }>;
  ledger: Array<{ lineId: string; entryId: string; number: string; date: string; narration: string | null; reference: string | null; counterpart: string | null; debit: string; credit: string; matched: boolean }>;
  summary: {
    bookBalance: string;
    statementBalance: string | null;
    statementBalanceDate: string | null;
    unmatchedStatement: { count: number; moneyIn: string; moneyOut: string };
    unmatchedLedger: { count: number; moneyIn: string; moneyOut: string };
  };
}

export function BankAccountView({ id }: { id: string }) {
  const qc = useQueryClient();
  const canReconcile = useCan("banking:reconcile");
  const canImport = useCan("banking:write");
  const { data: accounts } = useMoneyAccounts();
  const account = accounts?.find((a) => a.id === id);
  usePageTitle(account?.name ?? "Bank account");
  const today = isoDay();
  const [from, setFrom] = useState(fyRange(fyStartYear(today)).from);
  const [to, setTo] = useState(today);
  const [selected, setSelected] = useState<string | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [importing, setImporting] = useState(false);
  const [creating, setCreating] = useState<Reconcile["statement"][number] | null>(null);
  const [showDone, setShowDone] = useState(false);
  const r = useQuery({ queryKey: ["banking", "reconcile", id, from, to], queryFn: () => api.get<Reconcile>(`/banking/accounts/${id}/reconcile`, { from, to }), placeholderData: keepPreviousData });
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["banking"] });
    qc.invalidateQueries({ queryKey: ["accounting"] });
  };
  const match = useMutation({
    mutationFn: (v: { statementLineId: string; journalLineIds: string[] }) => api.post<{ status: string }>("/banking/match", v),
    onSuccess: (res) => {
      refresh();
      setSelected(null);
      setPicked([]);
      toast.success(res.status === "MATCHED" ? "Matched" : "Partly matched: add the rest");
    },
    onError: (e) => toast.error(e),
  });
  const unmatch = useMutation({ mutationFn: (lineId: string) => api.post(`/banking/statement-lines/${lineId}/unmatch`), onSuccess: refresh, onError: (e) => toast.error(e) });
  const ignore = useMutation({ mutationFn: (v: { id: string; restore: boolean }) => api.post(`/banking/statement-lines/${v.id}/ignore`, { restore: v.restore }), onSuccess: refresh, onError: (e) => toast.error(e) });

  const d = r.data;
  const ledgerById = useMemo(() => new Map((d?.ledger ?? []).map((l) => [l.lineId, l])), [d]);
  const sel = d?.statement.find((s) => s.id === selected) ?? null;
  const selAmount = sel ? dec(sel.credit).gt(0) ? dec(sel.credit) : dec(sel.debit) : null;
  const pickedSum = picked.reduce((s, lid) => {
    const l = ledgerById.get(lid);
    return l ? s.plus(dec(sel && dec(sel.credit).gt(0) ? l.debit : l.credit)) : s;
  }, dec(0));
  const statementRows = (d?.statement ?? []).filter((s) => showDone || (s.status !== "MATCHED" && s.status !== "IGNORED"));
  const ledgerRows = (d?.ledger ?? []).filter((l) => !l.matched && (!sel || (dec(sel.credit).gt(0) ? dec(l.debit).gt(0) : dec(l.credit).gt(0))));

  if (r.error) return <PageBody><ErrorState error={r.error} onRetry={() => r.refetch()} /></PageBody>;

  return (
    <PageBody className="max-w-[1500px]">
      <Link href="/banking" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> Bank & cash
      </Link>
      <div className="mt-3 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold tracking-tight">{account?.name ?? d?.account.name ?? "Account"}</h2>
          <p className="mt-1 text-sm text-muted-foreground">Tick off statement lines against the books. Matching never changes an entry; missing transactions are posted as new entries.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" render={<Link href={`/accounting/ledger?accountId=${id}`} />}>
            Open ledger
          </Button>
          {canImport && (
            <Button size="sm" onClick={() => setImporting(true)}>
              <FileUp /> Import statement
            </Button>
          )}
        </div>
      </div>

      {d && (
        <dl className="mt-5 grid grid-cols-2 gap-x-6 gap-y-3 rounded-xl border bg-card p-4 sm:grid-cols-4">
          <Fig label={`Books, ${fmtDate(d.to)}`} value={fmtBalance(d.summary.bookBalance)} strong />
          <Fig label={d.summary.statementBalanceDate ? `Statement, ${fmtDate(d.summary.statementBalanceDate)}` : "Statement balance"} value={d.summary.statementBalance ? formatINR(d.summary.statementBalance, { alwaysPaise: true }) : "Not in the file"} />
          <Fig label="On statement, not in books" value={`${d.summary.unmatchedStatement.count} lines`} hint={`${formatINR(d.summary.unmatchedStatement.moneyIn)} in · ${formatINR(d.summary.unmatchedStatement.moneyOut)} out`} warn={d.summary.unmatchedStatement.count > 0} />
          <Fig label="In books, not on statement" value={`${d.summary.unmatchedLedger.count} lines`} hint={`${formatINR(d.summary.unmatchedLedger.moneyIn)} in · ${formatINR(d.summary.unmatchedLedger.moneyOut)} out`} />
        </dl>
      )}

      <div className="mt-4 flex flex-wrap items-end gap-3">
        <label className="grid gap-1 text-xs font-medium text-muted-foreground">
          From
          <Input type="date" size="sm" value={from} onChange={(e) => e.target.value && setFrom(e.target.value)} className="tabular" />
        </label>
        <label className="grid gap-1 text-xs font-medium text-muted-foreground">
          To
          <Input type="date" size="sm" value={to} onChange={(e) => e.target.value && setTo(e.target.value)} className="tabular" />
        </label>
        <label className="flex items-center gap-2 pb-1.5 text-sm">
          <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.target.checked)} className="size-4 accent-primary" /> Show matched and ignored
        </label>
      </div>

      {!d ? (
        <Skeleton className="mt-4 h-80" />
      ) : (
        <div className="mt-4 grid gap-5 lg:grid-cols-2">
          <section>
            <h3 className="text-sm font-semibold">Bank statement</h3>
            <ul className="mt-2 grid gap-1.5">
              {statementRows.map((s) => {
                const isIn = dec(s.credit).gt(0);
                const active = selected === s.id;
                return (
                  <li key={s.id} className={cn("rounded-lg border bg-card px-3 py-2", active && "ring-2 ring-primary", s.status === "MATCHED" && "opacity-60")}>
                    <button className="grid w-full grid-cols-[5.5rem_1fr_auto] items-baseline gap-3 text-left" onClick={() => canReconcile && s.status !== "MATCHED" && s.status !== "IGNORED" && (setSelected(active ? null : s.id), setPicked([]))}>
                      <span className="text-sm tabular text-muted-foreground">{fmtDate(s.date)}</span>
                      <span className="min-w-0">
                        <span className="block truncate text-sm">{s.description}</span>
                        {s.reference && <span className="block truncate text-xs text-muted-foreground">{s.reference}</span>}
                      </span>
                      <span className={cn("text-sm font-medium tabular", isIn && "text-success-foreground")}>
                        {isIn ? "+" : "−"}
                        {fmtAmount(isIn ? s.credit : s.debit)}
                      </span>
                    </button>
                    <div className="mt-1 flex flex-wrap items-center gap-2 pl-[6.25rem] text-xs">
                      {s.status === "MATCHED" && <Badge variant="success" size="sm">Matched</Badge>}
                      {s.status === "PARTIAL" && <Badge variant="warning" size="sm">Partly matched</Badge>}
                      {s.status === "IGNORED" && <Badge variant="secondary" size="sm">Ignored</Badge>}
                      {s.status === "UNMATCHED" && s.suggestions.length > 0 && canReconcile && (
                        <button className="inline-flex items-center gap-1 font-medium text-primary hover:underline" onClick={() => match.mutate({ statementLineId: s.id, journalLineIds: [s.suggestions[0]!] })}>
                          <Link2 className="size-3.5" /> Match {ledgerById.get(s.suggestions[0]!)?.number}
                        </button>
                      )}
                      {canReconcile && (s.status === "MATCHED" || s.status === "PARTIAL") && (
                        <button className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground" onClick={() => unmatch.mutate(s.id)}>
                          <Undo2 className="size-3.5" /> Unmatch
                        </button>
                      )}
                      {canReconcile && s.status === "UNMATCHED" && (
                        <>
                          <button className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground" onClick={() => setCreating(s)}>
                            <Plus className="size-3.5" /> Create entry
                          </button>
                          <button className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground" onClick={() => ignore.mutate({ id: s.id, restore: false })}>
                            <EyeOff className="size-3.5" /> Ignore
                          </button>
                        </>
                      )}
                      {canReconcile && s.status === "IGNORED" && (
                        <button className="text-muted-foreground hover:text-foreground" onClick={() => ignore.mutate({ id: s.id, restore: true })}>
                          Restore
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
              {statementRows.length === 0 && <li className="rounded-lg border border-dashed px-3 py-8 text-center text-sm text-muted-foreground">{d.statement.length ? "Everything in this period is matched." : "No statement lines in this period. Import your bank statement as CSV."}</li>}
            </ul>
          </section>
          <section>
            <div className="flex items-baseline justify-between gap-3">
              <h3 className="text-sm font-semibold">In the books, not yet matched</h3>
              {sel && (
                <span className="text-xs text-muted-foreground">
                  Pick entries adding up to {formatINR(selAmount!.toFixed(2), { alwaysPaise: true })}
                </span>
              )}
            </div>
            <ul className="mt-2 grid gap-1.5">
              {ledgerRows.map((l) => {
                const isIn = dec(l.debit).gt(0);
                const on = picked.includes(l.lineId);
                const suggested = sel?.suggestions.includes(l.lineId);
                return (
                  <li key={l.lineId}>
                    <button
                      disabled={!sel}
                      onClick={() => setPicked(on ? picked.filter((x) => x !== l.lineId) : [...picked, l.lineId])}
                      className={cn("grid w-full grid-cols-[5.5rem_1fr_auto] items-baseline gap-3 rounded-lg border bg-card px-3 py-2 text-left disabled:cursor-default", on && "ring-2 ring-primary", suggested && !on && "border-primary/50")}
                    >
                      <span className="text-sm tabular text-muted-foreground">{fmtDate(l.date)}</span>
                      <span className="min-w-0">
                        <span className="block truncate text-sm">{l.narration ?? l.counterpart ?? l.number}</span>
                        <span className="block truncate text-xs text-muted-foreground tabular">
                          {l.number}
                          {l.counterpart && ` · ${l.counterpart}`}
                          {suggested && " · suggested"}
                        </span>
                      </span>
                      <span className={cn("text-sm font-medium tabular", isIn && "text-success-foreground")}>
                        {isIn ? "+" : "−"}
                        {fmtAmount(isIn ? l.debit : l.credit)}
                      </span>
                    </button>
                  </li>
                );
              })}
              {ledgerRows.length === 0 && <li className="rounded-lg border border-dashed px-3 py-8 text-center text-sm text-muted-foreground">Nothing unmatched{sel ? " on this side" : ""}.</li>}
            </ul>
            {sel && (
              <div className="sticky bottom-3 mt-3 flex items-center justify-end gap-3 rounded-lg border bg-popover px-3 py-2 shadow-lg/5">
                <span className={cn("text-sm tabular", pickedSum.gt(selAmount!) ? "text-destructive-foreground" : "text-muted-foreground")}>
                  {formatINR(pickedSum.toFixed(2), { alwaysPaise: true })} of {formatINR(selAmount!.toFixed(2), { alwaysPaise: true })}
                </span>
                <Button size="sm" variant="ghost" onClick={() => (setSelected(null), setPicked([]))}>
                  Cancel
                </Button>
                <Button size="sm" disabled={!picked.length || pickedSum.gt(selAmount!)} loading={match.isPending} onClick={() => match.mutate({ statementLineId: sel.id, journalLineIds: picked })}>
                  <CheckCircle2 /> Match
                </Button>
              </div>
            )}
          </section>
        </div>
      )}

      <Dialog open={importing} onOpenChange={setImporting}>
        <DialogPopup className="max-w-3xl">{importing && <ImportForm accountId={id} onClose={() => setImporting(false)} />}</DialogPopup>
      </Dialog>
      <Dialog open={!!creating} onOpenChange={(o) => !o && setCreating(null)}>
        <DialogPopup className="max-w-md">{creating && <CreateEntryForm line={creating} onClose={() => setCreating(null)} />}</DialogPopup>
      </Dialog>
    </PageBody>
  );
}

function Fig({ label, value, hint, strong, warn }: { label: string; value: string; hint?: string; strong?: boolean; warn?: boolean }) {
  return (
    <div>
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className={cn("mt-0.5 tabular", strong ? "text-lg font-semibold" : "text-base font-medium", warn && "text-warning-foreground")}>{value}</dd>
      {hint && <dd className="text-xs text-muted-foreground tabular">{hint}</dd>}
    </div>
  );
}

// ─── CSV import with column mapping ──────────────────────────────────────────

type Role = "date" | "description" | "reference" | "debit" | "credit" | "amount" | "balance" | "";
const ROLE_LABEL: Record<Exclude<Role, "">, string> = { date: "Date", description: "Description", reference: "Reference", debit: "Money out (withdrawal)", credit: "Money in (deposit)", amount: "Amount (− out / + in)", balance: "Balance" };

function guessRole(h: string): Role {
  const x = h.toLowerCase();
  if (/value\s*date|txn\s*date|transaction\s*date|^date/.test(x)) return "date";
  if (/narration|description|particulars|remarks|details/.test(x)) return "description";
  if (/ref|chq|cheque|utr/.test(x)) return "reference";
  if (/withdraw|debit|dr\b|paid out/.test(x)) return "debit";
  if (/deposit|credit|cr\b|paid in/.test(x)) return "credit";
  if (/balance/.test(x)) return "balance";
  if (/amount/.test(x)) return "amount";
  return "";
}

/** dd/mm/yyyy (Indian banks), dd-mm-yy, yyyy-mm-dd, "12 Oct 2026", "12-Oct-26" → yyyy-mm-dd. */
function parseBankDate(v: string): string | null {
  const s = v.trim();
  const months: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
  let y: number, m: number, d: number;
  let r = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (r) [y, m, d] = [+r[1]!, +r[2]!, +r[3]!];
  else if ((r = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/.exec(s))) [d, m, y] = [+r[1]!, +r[2]!, +r[3]!];
  else if ((r = /^(\d{1,2})[\s-]([A-Za-z]{3})[a-z]*[\s-](\d{2,4})/.exec(s))) [d, m, y] = [+r[1]!, months[r[2]!.toLowerCase()] ?? 0, +r[3]!];
  else return null;
  if (y < 100) y += 2000;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return m && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? dt.toISOString().slice(0, 10) : null;
}

const num = (v: string | undefined) => {
  const t = (v ?? "").replace(/[₹,\s]/g, "").replace(/^\((.*)\)$/, "-$1").replace(/(cr|dr)$/i, "");
  return /^-?\d+(\.\d+)?$/.test(t) ? t : "";
};

function ImportForm({ accountId, onClose }: { accountId: string; onClose: () => void }) {
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<{ name: string; hash: string; rows: string[][]; headerIndex: number } | null>(null);
  const [roles, setRoles] = useState<Role[]>([]);
  const [error, setError] = useState<string | null>(null);

  async function choose(f: File) {
    setError(null);
    const rows = parseCsvRows(await f.text());
    const headerIndex = Math.max(0, rows.findIndex((r) => r.some((c) => /date/i.test(c)) && r.length >= 3));
    if (!rows.length) return setError("That file has no rows.");
    setFile({ name: f.name, hash: await sha256(f), rows, headerIndex });
    setRoles(rows[headerIndex]!.map(guessRole));
  }

  const header = file ? file.rows[file.headerIndex]! : [];
  const body = file ? file.rows.slice(file.headerIndex + 1) : [];
  const col = (role: Role) => roles.indexOf(role);
  const parsed = useMemo(() => {
    if (!file) return { ok: [] as Array<{ date: string; description: string; reference: string | null; debit: string; credit: string; balance: string | null }>, skipped: 0 };
    const ok = [];
    let skipped = 0;
    for (const r of body) {
      const date = parseBankDate(r[col("date")] ?? "");
      let debit = "0";
      let credit = "0";
      if (col("amount") >= 0) {
        const a = num(r[col("amount")]);
        if (a?.startsWith("-")) debit = a.slice(1);
        else if (a) credit = a;
      } else {
        debit = num(r[col("debit")]) || "0";
        credit = num(r[col("credit")]) || "0";
      }
      if (!date || (dec(debit).isZero() && dec(credit).isZero())) {
        skipped++;
        continue;
      }
      ok.push({ date, description: (r[col("description")] ?? "").slice(0, 500) || "(no description)", reference: col("reference") >= 0 ? r[col("reference")] || null : null, debit, credit, balance: col("balance") >= 0 ? num(r[col("balance")]) || null : null });
    }
    return { ok, skipped };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file, roles]);

  const m = useMutation({
    mutationFn: () => api.post<{ imported: number; skipped: number }>(`/banking/accounts/${accountId}/statements`, { fileName: file!.name, fileHash: file!.hash, rows: parsed.ok }),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ["banking"] });
      toast.success(`${r.imported} lines imported`, r.skipped ? `${r.skipped} already imported earlier were skipped` : undefined);
      onClose();
    },
    onError: (e) => toast.error("Not imported", errorMessage(e)),
  });

  const ready = col("date") >= 0 && col("description") >= 0 && (col("amount") >= 0 || col("debit") >= 0 || col("credit") >= 0) && parsed.ok.length > 0;

  return (
    <>
      <DialogHeader>
        <DialogTitle>Import a bank statement</DialogTitle>
        <DialogDescription>Download the statement from net banking as CSV (or Excel saved as CSV). Lines already imported are skipped, so overlapping periods are safe. The file isn&apos;t kept.</DialogDescription>
      </DialogHeader>
      <DialogPanel className="grid gap-4">
        <input ref={input} type="file" accept=".csv,text/csv" className="hidden" onChange={(e) => e.target.files?.[0] && void choose(e.target.files[0])} />
        <div className="flex items-center gap-3">
          <Button variant="outline" onClick={() => input.current?.click()}>
            <FileUp /> {file ? "Choose another file" : "Choose CSV file"}
          </Button>
          {file && <span className="truncate text-sm text-muted-foreground">{file.name}</span>}
        </div>
        {error && <p className="text-sm text-destructive-foreground">{error}</p>}
        {file && (
          <>
            <div className="grid gap-2">
              <h4 className="text-sm font-semibold">Which column is which?</h4>
              <div className="grid gap-2 sm:grid-cols-2">
                {header.map((h, i) => (
                  <div key={i} className="grid grid-cols-[1fr_12rem] items-center gap-2 text-sm">
                    <span className="truncate" title={h}>
                      {h || `Column ${i + 1}`}
                    </span>
                    <Select value={roles[i] || "none"} onValueChange={(v) => setRoles(roles.map((r, j) => (j === i ? ((v === "none" ? "" : v) as Role) : r === v ? "" : r)))}>
                      <SelectTrigger size="sm" aria-label={`Use of ${h}`}>
                        <SelectValue>{(v: string) => (v === "none" ? "Ignore" : ROLE_LABEL[v as Exclude<Role, "">])}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        <SelectItem value="none">Ignore</SelectItem>
                        {(Object.keys(ROLE_LABEL) as Array<Exclude<Role, "">>).map((r) => (
                          <SelectItem key={r} value={r}>
                            {ROLE_LABEL[r]}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                ))}
              </div>
            </div>
            <div className="overflow-x-auto rounded-lg border">
              <table className="w-full text-sm">
                <thead className="bg-muted/50 text-xs text-muted-foreground">
                  <tr>
                    <th className="px-3 py-1.5 text-left font-medium">Date</th>
                    <th className="px-3 py-1.5 text-left font-medium">Description</th>
                    <th className="px-3 py-1.5 text-right font-medium">Out</th>
                    <th className="px-3 py-1.5 text-right font-medium">In</th>
                  </tr>
                </thead>
                <tbody>
                  {parsed.ok.slice(0, 6).map((r, i) => (
                    <tr key={i} className="border-t">
                      <td className="px-3 py-1.5 tabular">{fmtDate(r.date)}</td>
                      <td className="max-w-64 truncate px-3 py-1.5">{r.description}</td>
                      <td className="px-3 py-1.5 text-right tabular">{fmtAmount(r.debit)}</td>
                      <td className="px-3 py-1.5 text-right tabular">{fmtAmount(r.credit)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="text-sm text-muted-foreground">
              {parsed.ok.length} transaction{parsed.ok.length === 1 ? "" : "s"} found{parsed.skipped ? `, ${parsed.skipped} rows without a date or amount skipped (totals, blank lines)` : ""}.
            </p>
          </>
        )}
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
        <Button disabled={!ready} loading={m.isPending} onClick={() => m.mutate()}>
          Import {parsed.ok.length || ""} lines
        </Button>
      </DialogFooter>
    </>
  );
}

function CreateEntryForm({ line, onClose }: { line: Reconcile["statement"][number]; onClose: () => void }) {
  const qc = useQueryClient();
  const { data: chart } = useChart();
  const [accountId, setAccountId] = useState<string | null>(null);
  const [customer, setCustomer] = useState<CustomerOption | null>(null);
  const [vendor, setVendor] = useState<VendorOption | null>(null);
  const [narration, setNarration] = useState(line.description);
  const account = chart?.accounts.find((a) => a.id === accountId);
  const isIn = dec(line.credit).gt(0);
  const m = useMutation({
    mutationFn: () => api.post("/banking/statement-lines/" + line.id + "/create-entry", { accountId, customerId: customer?.id ?? null, vendorId: vendor?.id ?? null, narration: narration.trim() || null }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["banking"] });
      qc.invalidateQueries({ queryKey: ["accounting"] });
      toast.success("Entry posted and matched");
      onClose();
    },
    onError: (e) => toast.error("Not posted", errorMessage(e)),
  });
  return (
    <>
      <DialogHeader>
        <DialogTitle>Post the missing entry</DialogTitle>
        <DialogDescription>
          {isIn ? "Money in" : "Money out"} of {formatINR(isIn ? line.credit : line.debit, { alwaysPaise: true })} on {fmtDate(line.date)}. Choose the other side: bank charges, interest, a customer who paid, a vendor you paid.
        </DialogDescription>
      </DialogHeader>
      <DialogPanel className="grid gap-3">
        <div className="grid gap-1.5 text-sm font-medium">
          {isIn ? "Money came from" : "Money went to"}
          <AccountPicker accounts={chart?.accounts ?? []} value={accountId} onChange={(id) => (setAccountId(id), setCustomer(null), setVendor(null))} />
        </div>
        {account?.kind === "RECEIVABLE" && (
          <div className="grid gap-1.5 text-sm font-medium">
            Customer
            <CustomerPicker value={customer} onChange={setCustomer} />
          </div>
        )}
        {account?.kind === "PAYABLE" && (
          <div className="grid gap-1.5 text-sm font-medium">
            Vendor
            <VendorPicker value={vendor} onChange={setVendor} />
          </div>
        )}
        <label className="grid gap-1.5 text-sm font-medium">
          Narration
          <Input value={narration} onChange={(e) => setNarration(e.target.value)} />
        </label>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
        <Button disabled={!accountId || (account?.kind === "RECEIVABLE" && !customer) || (account?.kind === "PAYABLE" && !vendor)} loading={m.isPending} onClick={() => m.mutate()}>
          Post and match
        </Button>
      </DialogFooter>
    </>
  );
}
