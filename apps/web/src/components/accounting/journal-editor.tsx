"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Plus, Trash2, Undo2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState } from "react";
import { dec, formatINR, sumLines, VOUCHER_TYPE_LABEL } from "@organo/shared";
import { ErrorState } from "@/components/common/error-state";
import { PageBody } from "@/components/common/page-header";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { usePageTitle } from "@/hooks/use-page-title";
import { useCan } from "@/hooks/use-me";
import { useOutlet } from "@/hooks/use-outlet";
import { fmtAmount, useAccountingSettings, useChart, type Account, type JournalEntry } from "@/lib/accounting";
import { api, errorMessage } from "@/lib/api";
import { fmtDate, fmtDateTime, isoDay } from "@/lib/format";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { AccountPicker, CustomerPicker, type CustomerOption } from "./pickers";
import { EntryStatusBadge } from "./status";

type ManualType = "JOURNAL" | "CONTRA";

interface DraftLine {
  key: string;
  accountId: string | null;
  customer: CustomerOption | null;
  debit: string;
  credit: string;
  narration: string;
}

let lineSeq = 0;
const newLine = (partial: Partial<DraftLine> = {}): DraftLine => ({ key: `l${++lineSeq}`, accountId: null, customer: null, debit: "", credit: "", narration: "", ...partial });
const AMOUNT_RE = /^\d*\.?\d{0,2}$/;

/** /accounting/journals/new and /accounting/journals/:id */
export function JournalPage({ id }: { id?: string }) {
  const entry = useQuery({
    queryKey: ["accounting", "journal", id],
    queryFn: () => api.get<JournalEntry>(`/accounting/journals/${id}`),
    enabled: !!id,
  });
  usePageTitle(id ? (entry.data?.number ?? (entry.data ? "Draft journal" : "Journal")) : "New journal");

  if (id && entry.error) return <PageBody><ErrorState error={entry.error} onRetry={() => entry.refetch()} /></PageBody>;
  if (id && !entry.data) {
    return (
      <PageBody className="grid gap-3">
        <Skeleton className="h-8 w-56" />
        <Skeleton className="h-64" />
      </PageBody>
    );
  }
  if (entry.data && entry.data.status !== "DRAFT") return <PostedJournal entry={entry.data} />;
  return <JournalForm key={entry.data?.id ?? "new"} existing={entry.data} />;
}

function BackLink() {
  return (
    <Link href="/accounting/journals" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
      <ArrowLeft className="size-4" /> Journals
    </Link>
  );
}

// ─── Editing a draft ─────────────────────────────────────────────────────────

function JournalForm({ existing }: { existing?: JournalEntry }) {
  const router = useRouter();
  const qc = useQueryClient();
  const { data: chart } = useChart();
  const { data: settings } = useAccountingSettings();
  const canPost = useCan("accounting:post");
  const accounts = useMemo(() => chart?.accounts ?? [], [chart]);
  const byId = useMemo(() => new Map(accounts.map((a) => [a.id, a])), [accounts]);

  const [voucherType, setVoucherType] = useState<ManualType>((existing?.voucherType as ManualType) ?? "JOURNAL");
  const [date, setDate] = useState(existing?.date ?? isoDay());
  const [reference, setReference] = useState(existing?.reference ?? "");
  // Outlet dimension: which outlet's books this voucher belongs to (or the whole business).
  const { outlets, current, canSeeAll, multi } = useOutlet();
  const [outletId, setOutletId] = useState<string>(existing ? (existing.outletId ?? "") : (current?.id ?? (canSeeAll ? "" : (outlets[0]?.id ?? ""))));
  const [narration, setNarration] = useState(existing?.narration ?? "");
  const [lines, setLines] = useState<DraftLine[]>(() =>
    existing
      ? existing.lines.map((l) =>
          newLine({
            accountId: l.accountId,
            customer: l.customer,
            debit: dec(l.debit).isZero() ? "" : dec(l.debit).toFixed(2),
            credit: dec(l.credit).isZero() ? "" : dec(l.credit).toFixed(2),
            narration: l.narration ?? "",
          }),
        )
      : [newLine(), newLine()],
  );
  const [touched, setTouched] = useState(false);

  const update = (key: string, patch: Partial<DraftLine>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const totals = sumLines(lines);
  const filled = lines.filter((l) => l.accountId || l.debit || l.credit);

  const problems = useMemo(() => {
    const out: string[] = [];
    if (filled.length < 2) out.push("Add at least two lines.");
    filled.forEach((l, i) => {
      const a = l.accountId ? byId.get(l.accountId) : null;
      const n = `Line ${i + 1}`;
      if (!a) out.push(`${n}: choose an account.`);
      if (dec(l.debit).isZero() && dec(l.credit).isZero()) out.push(`${n}: enter a debit or a credit.`);
      if (a?.kind === "RECEIVABLE" && !l.customer) out.push(`${n}: choose the customer.`);
      if (a?.kind === "PAYABLE") out.push(`${n}: vendor lines arrive with the vendors module.`);
      if (voucherType === "CONTRA" && a && a.kind !== "BANK" && a.kind !== "CASH") out.push(`${n}: contra vouchers only use bank and cash accounts.`);
    });
    if (!totals.difference.isZero()) out.push(`Debits and credits differ by ${formatINR(totals.difference.abs(), { alwaysPaise: true })}.`);
    if (settings?.lockedThrough && date <= settings.lockedThrough) out.push(`The books are locked through ${fmtDate(settings.lockedThrough)}.`);
    return out;
  }, [filled, byId, totals.difference, voucherType, settings, date]);

  const body = () => ({
    voucherType,
    date,
    reference: reference.trim() || null,
    outletId: outletId || null,
    narration: narration.trim() || null,
    lines: filled.map((l) => ({
      accountId: l.accountId,
      debit: l.debit || undefined,
      credit: l.credit || undefined,
      customerId: l.customer?.id ?? null,
      narration: l.narration.trim() || null,
    })),
  });

  const save = useMutation({
    mutationFn: async (post: boolean) => {
      const saved = existing ? await api.put<JournalEntry>(`/accounting/journals/${existing.id}`, body()) : await api.post<JournalEntry>("/accounting/journals", body());
      return post ? api.post<JournalEntry>(`/accounting/journals/${saved.id}/post`) : saved;
    },
    onSuccess: (e, post) => {
      qc.invalidateQueries({ queryKey: ["accounting"] });
      toast.success(post ? `Posted ${e.number}` : "Draft saved");
      router.replace(`/accounting/journals/${e.id}`);
    },
    onError: (e) => toast.error(e),
  });
  const remove = useMutation({
    mutationFn: () => api.del(`/accounting/journals/${existing!.id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["accounting"] });
      toast.success("Draft deleted");
      router.replace("/accounting/journals");
    },
    onError: (e) => toast.error(e),
  });

  const contraFilter = voucherType === "CONTRA" ? (a: Account) => a.kind === "BANK" || a.kind === "CASH" : undefined;
  const showProblems = touched && problems.length > 0;

  return (
    <PageBody className="max-w-[1100px]">
      <BackLink />
      <div className="mt-3 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold tracking-tight">{existing ? "Draft journal" : "New journal"}</h2>
          <p className="mt-1 text-sm text-muted-foreground">Drafts stay out of the books until posted. Posted entries can&apos;t be edited, only reversed.</p>
        </div>
        <ToggleGroup value={[voucherType]} onValueChange={(v: string[]) => v[0] && setVoucherType(v[0] as ManualType)} variant="outline" size="sm">
          <ToggleGroupItem value="JOURNAL">Journal</ToggleGroupItem>
          <ToggleGroupItem value="CONTRA">Contra (bank ↔ cash)</ToggleGroupItem>
        </ToggleGroup>
      </div>

      <div className="mt-5 grid gap-3 sm:grid-cols-[10rem_14rem_1fr]">
        <label className="grid gap-1.5 text-sm font-medium">
          Date
          <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="tabular" />
        </label>
        <label className="grid gap-1.5 text-sm font-medium">
          Reference
          <Input value={reference} onChange={(e) => setReference(e.target.value)} placeholder="Cheque no., UTR, bill no." />
        </label>
        <label className="grid gap-1.5 text-sm font-medium">
          Narration
          <Input value={narration} onChange={(e) => setNarration(e.target.value)} placeholder="What this entry records" />
        </label>
      </div>
      {multi && (
        <label className="mt-3 grid max-w-sm gap-1.5 text-sm font-medium">
          Outlet
          <Select value={outletId} onValueChange={(v) => setOutletId((v as string) ?? "")}>
            <SelectTrigger>
              <SelectValue>{(v: string) => outlets.find((o) => o.id === v)?.name ?? "Whole business (no outlet)"}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {canSeeAll && <SelectItem value="">Whole business (no outlet)</SelectItem>}
              {outlets.map((o) => (
                <SelectItem key={o.id} value={o.id}>
                  {o.name}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <span className="text-xs font-normal text-muted-foreground">Shows in that outlet&apos;s reports. Whole-business entries appear only in the consolidated view.</span>
        </label>
      )}

      {/* Lines: a grid rather than a table so a phone can stack each line (account, then debit and credit). */}
      <div className="mt-5 rounded-xl border bg-card" role="group" aria-label="Journal lines">
        <div className="hidden grid-cols-[minmax(0,1fr)_9rem_9rem_2.25rem] gap-3 border-b px-3 py-2 text-xs font-medium text-muted-foreground sm:grid">
          <span>Account</span>
          <span className="text-right">Debit</span>
          <span className="text-right">Credit</span>
          <span />
        </div>
        {lines.map((l, i) => {
          const a = l.accountId ? byId.get(l.accountId) : undefined;
          return (
            <div key={l.key} className="grid grid-cols-[1fr_1fr_2.25rem] items-start gap-x-3 gap-y-1.5 border-b px-3 py-3 sm:grid-cols-[minmax(0,1fr)_9rem_9rem_2.25rem]">
              <div className="col-span-3 grid gap-1.5 sm:col-span-1">
                <AccountPicker
                  accounts={accounts}
                  value={l.accountId}
                  onChange={(id) => update(l.key, { accountId: id, customer: id && byId.get(id)?.kind === "RECEIVABLE" ? l.customer : null })}
                  filter={contraFilter}
                  ariaLabel={`Line ${i + 1} account`}
                  invalid={touched && !l.accountId && (!!l.debit || !!l.credit)}
                />
                {a?.kind === "RECEIVABLE" && <CustomerPicker value={l.customer} onChange={(c) => update(l.key, { customer: c })} invalid={touched && !l.customer} />}
                <Input size="sm" value={l.narration} onChange={(e) => update(l.key, { narration: e.target.value })} placeholder="Line note (optional)" className="text-muted-foreground" aria-label={`Line ${i + 1} note`} />
              </div>
              <label className="grid gap-1 text-xs text-muted-foreground sm:block">
                <span className="sm:sr-only">Debit</span>
                <Input
                  size="sm"
                  nativeInput
                  inputMode="decimal"
                  value={l.debit}
                  onChange={(e) => AMOUNT_RE.test(e.target.value) && update(l.key, { debit: e.target.value, credit: e.target.value ? "" : l.credit })}
                  className="text-right tabular text-foreground"
                  aria-label={`Line ${i + 1} debit`}
                />
              </label>
              <label className="grid gap-1 text-xs text-muted-foreground sm:block">
                <span className="sm:sr-only">Credit</span>
                <Input
                  size="sm"
                  nativeInput
                  inputMode="decimal"
                  value={l.credit}
                  onChange={(e) => AMOUNT_RE.test(e.target.value) && update(l.key, { credit: e.target.value, debit: e.target.value ? "" : l.debit })}
                  className="text-right tabular text-foreground"
                  aria-label={`Line ${i + 1} credit`}
                />
              </label>
              <Button size="icon-sm" variant="ghost" className="self-end sm:self-start" aria-label={`Remove line ${i + 1}`} disabled={lines.length <= 2} onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>
                <Trash2 />
              </Button>
            </div>
          );
        })}
        <div className="grid grid-cols-[1fr_1fr_2.25rem] items-center gap-3 px-3 py-2 sm:grid-cols-[minmax(0,1fr)_9rem_9rem_2.25rem]">
          <div className="col-span-3 sm:col-span-1">
            <Button size="sm" variant="ghost" onClick={() => setLines((ls) => [...ls, newLine(balancingAmount(totals.difference))])}>
              <Plus /> Add line
            </Button>
          </div>
          <span className="text-right text-sm font-semibold tabular">{formatINR(totals.debit, { alwaysPaise: true })}</span>
          <span className="text-right text-sm font-semibold tabular">{formatINR(totals.credit, { alwaysPaise: true })}</span>
          <span />
        </div>
      </div>
      <p className={cn("mt-2 text-right text-sm tabular", totals.difference.isZero() ? "text-success-foreground" : "text-destructive-foreground")}>
        {totals.difference.isZero()
          ? totals.debit.isZero()
            ? ""
            : "Balanced"
          : `Out by ${formatINR(totals.difference.abs(), { alwaysPaise: true })}: ${totals.difference.isPositive() ? "credits" : "debits"} are short`}
      </p>

      {showProblems && (
        <ul className="mt-3 grid gap-1 rounded-lg bg-destructive/6 px-4 py-3 text-sm text-destructive-foreground">
          {problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}

      <div className="mt-5 flex flex-wrap items-center gap-2">
        {existing && (
          <Button variant="ghost" className="text-destructive-foreground" loading={remove.isPending} onClick={() => remove.mutate()}>
            <Trash2 /> Delete draft
          </Button>
        )}
        <div className="ml-auto flex gap-2">
          <Button
            variant="outline"
            loading={save.isPending && save.variables === false}
            onClick={() => {
              setTouched(true);
              if (!problems.length) save.mutate(false);
            }}
          >
            Save draft
          </Button>
          {canPost && (
            <Button
              loading={save.isPending && save.variables === true}
              onClick={() => {
                setTouched(true);
                if (!problems.length) save.mutate(true);
              }}
            >
              Post to books
            </Button>
          )}
        </div>
      </div>
    </PageBody>
  );
}

/** A new line pre-filled with whatever balances the entry so far. */
function balancingAmount(difference: ReturnType<typeof sumLines>["difference"]): Partial<DraftLine> {
  if (difference.isZero()) return {};
  return difference.isPositive() ? { credit: difference.toFixed(2) } : { debit: difference.abs().toFixed(2) };
}

// ─── A posted (or reversed) entry: read-only ─────────────────────────────────

interface AuditRow {
  id: string;
  action: string;
  createdAt: string;
  user: { name: string } | null;
  after: { reason?: string } | null;
}

const AUDIT_LABEL: Record<string, string> = {
  "journal.draft_created": "Draft created",
  "journal.draft_updated": "Draft edited",
  "journal.posted": "Posted",
  "journal.reversed": "Reversed",
};

function PostedJournal({ entry }: { entry: JournalEntry }) {
  const canReverse = useCan("accounting:reverse");
  const [reversing, setReversing] = useState(false);
  const history = useQuery({
    queryKey: ["accounting", "audit", entry.id],
    queryFn: () => api.get<AuditRow[]>("/accounting/audit", { entityType: "journalEntry", entityId: entry.id }),
  });

  return (
    <PageBody className="max-w-[1100px]">
      <BackLink />
      <div className="mt-3 flex flex-wrap items-end justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h2 className="text-xl font-semibold tracking-tight tabular">{entry.number}</h2>
            <EntryStatusBadge status={entry.status} />
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            {entry.reversalOfId ? "Reversal" : VOUCHER_TYPE_LABEL[entry.voucherType]} voucher dated {fmtDate(entry.date)}
            {entry.reference && <> · Ref. {entry.reference}</>}
          </p>
        </div>
        {canReverse && entry.status === "POSTED" && !entry.reversalOfId && (
          <Button variant="outline" onClick={() => setReversing(true)}>
            <Undo2 /> Reverse
          </Button>
        )}
      </div>

      {entry.reversedBy && (
        <p className="mt-4 rounded-lg bg-muted px-4 py-3 text-sm">
          Reversed on {fmtDate(entry.reversedBy.date)} by{" "}
          <Link href={`/accounting/journals/${entry.reversedBy.id}`} className="font-medium underline-offset-2 hover:underline">
            {entry.reversedBy.number}
          </Link>
          . Both stay in the books and cancel each other out.
        </p>
      )}
      {entry.reversalOf && (
        <p className="mt-4 rounded-lg bg-muted px-4 py-3 text-sm">
          This entry undoes{" "}
          <Link href={`/accounting/journals/${entry.reversalOf.id}`} className="font-medium underline-offset-2 hover:underline">
            {entry.reversalOf.number}
          </Link>
          .
        </p>
      )}
      {entry.narration && <p className="mt-4 text-sm">{entry.narration}</p>}

      <div className="mt-4 overflow-x-auto rounded-xl border bg-card">
        <Table className="min-w-[600px]">
          <TableHeader>
            <TableRow>
              <TableHead>Account</TableHead>
              <TableHead className="w-40 text-right">Debit</TableHead>
              <TableHead className="w-40 text-right">Credit</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {entry.lines.map((l) => (
              <TableRow key={l.id}>
                <TableCell className={cn(!dec(l.credit).isZero() && "pl-8")}>
                  <Link href={`/accounting/ledger?accountId=${l.accountId}`} className="hover:underline">
                    {l.account.name}
                  </Link>
                  {l.customer && (
                    <>
                      {" · "}
                      <Link href={`/accounting/ledger?customerId=${l.customer.id}`} className="hover:underline">
                        {l.customer.name}
                      </Link>
                    </>
                  )}
                  {l.narration && <div className="text-xs text-muted-foreground">{l.narration}</div>}
                </TableCell>
                <TableCell className="text-right tabular">{fmtAmount(l.debit)}</TableCell>
                <TableCell className="text-right tabular">{fmtAmount(l.credit)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
          <TableFooter>
            <TableRow className="hover:bg-transparent">
              <TableCell className="font-medium">Total</TableCell>
              <TableCell className="text-right font-semibold tabular">{fmtAmount(entry.totalDebit)}</TableCell>
              <TableCell className="text-right font-semibold tabular">{fmtAmount(entry.totalCredit)}</TableCell>
            </TableRow>
          </TableFooter>
        </Table>
      </div>

      <div className="mt-6">
        <h3 className="text-sm font-semibold">History</h3>
        <ul className="mt-2 grid gap-1.5 text-sm">
          {(history.data ?? []).map((h) => (
            <li key={h.id} className="flex flex-wrap gap-x-2">
              <span className="font-medium">{AUDIT_LABEL[h.action] ?? h.action}</span>
              <span className="text-muted-foreground">
                {h.user?.name ?? "System"}, {fmtDateTime(h.createdAt)}
              </span>
              {h.after?.reason && <span className="text-muted-foreground">· {h.after.reason}</span>}
            </li>
          ))}
          {history.data?.length === 0 && <li className="text-muted-foreground">No history recorded.</li>}
        </ul>
      </div>

      <Dialog open={reversing} onOpenChange={setReversing}>
        <DialogPopup className="max-w-md">{reversing && <ReverseForm entry={entry} onClose={() => setReversing(false)} />}</DialogPopup>
      </Dialog>
    </PageBody>
  );
}

function ReverseForm({ entry, onClose }: { entry: JournalEntry; onClose: () => void }) {
  const qc = useQueryClient();
  const router = useRouter();
  const today = isoDay();
  const [date, setDate] = useState(today < entry.date ? entry.date : today);
  const [reason, setReason] = useState("");
  const m = useMutation({
    mutationFn: () => api.post<JournalEntry>(`/accounting/journals/${entry.id}/reverse`, { date, reason: reason.trim() }),
    onSuccess: (rev) => {
      qc.invalidateQueries({ queryKey: ["accounting"] });
      toast.success(`Reversed with ${rev.number}`);
      onClose();
      router.push(`/accounting/journals/${rev.id}`);
    },
    onError: (e) => toast.error("Not reversed", errorMessage(e)),
  });
  return (
    <>
      <DialogHeader>
        <DialogTitle>Reverse {entry.number}</DialogTitle>
        <DialogDescription>
          Posts an opposite entry for {formatINR(entry.totalDebit, { alwaysPaise: true })} so the two cancel out. The original stays in the books, marked reversed. Post a corrected entry afterwards if needed.
        </DialogDescription>
      </DialogHeader>
      <DialogPanel className="grid gap-3">
        <label className="grid gap-1.5 text-sm font-medium">
          Reversal date
          <Input type="date" value={date} min={entry.date} onChange={(e) => setDate(e.target.value)} className="tabular" />
        </label>
        <label className="grid gap-1.5 text-sm font-medium">
          Reason
          <Textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} className="font-normal" placeholder="e.g. Posted to the wrong account" autoFocus />
        </label>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
        <Button disabled={reason.trim().length < 3 || !date} loading={m.isPending} onClick={() => m.mutate()}>
          Reverse entry
        </Button>
      </DialogFooter>
    </>
  );
}
