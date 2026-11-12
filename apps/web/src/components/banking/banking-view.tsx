"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Landmark, Plus, Wallet } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { dec } from "@organo/shared";
import { ErrorState } from "@/components/common/error-state";
import { PageBody, PageHeader } from "@/components/common/page-header";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { ScopeNote } from "@/components/common/scope-note";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { useOutlet } from "@/hooks/use-outlet";
import { useCan } from "@/hooks/use-me";
import { fmtBalance } from "@/lib/accounting";
import { api } from "@/lib/api";
import { useMoneyAccounts } from "@/lib/books";
import { fmtDate } from "@/lib/format";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";

export function BankingView() {
  const { data, error, refetch, isLoading } = useMoneyAccounts();
  const canWrite = useCan("banking:write");
  const [adding, setAdding] = useState(false);
  const { multi } = useOutlet();
  const total = (data ?? []).reduce((s, a) => s.plus(dec(a.balance)), dec(0));
  return (
    <PageBody>
      <PageHeader
        title="Bank & cash"
        description="Balances come from the books. Import a bank statement to tick off what's cleared and spot what's missing."
        actions={
          canWrite && (
            <Button size="sm" onClick={() => setAdding(true)}>
              <Plus /> Add account
            </Button>
          )
        }
      />
      {error ? (
        <ErrorState error={error} onRetry={() => refetch()} />
      ) : isLoading ? (
        <div className="mt-5 grid gap-3 sm:grid-cols-2">
          <Skeleton className="h-32" />
          <Skeleton className="h-32" />
        </div>
      ) : (
        <>
          <p className="mt-5 text-sm text-muted-foreground">
            <ScopeNote className="mr-2 align-middle" />
            Together: <span className="font-semibold text-foreground tabular">{fmtBalance(total.toFixed(2))}</span>
          </p>
          <div className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {data!.map((a) => (
              <Link key={a.id} href={`/banking/${a.id}`} className={cn("group rounded-xl border bg-card p-4 outline-none transition-colors hover:bg-accent/40 focus-visible:ring-2 focus-visible:ring-ring", !a.active && "opacity-60")}>
                <div className="flex items-center gap-2 text-sm">
                  {a.kind === "BANK" ? <Landmark className="size-4 text-muted-foreground" /> : <Wallet className="size-4 text-muted-foreground" />}
                  <span className="font-medium">{a.name}</span>
                  {multi && <span className="ml-auto truncate text-xs text-muted-foreground">{a.outlet ? a.outlet.name : "Shared"}</span>}
                </div>
                <div className={cn("mt-3 text-2xl font-semibold tracking-tight tabular", dec(a.balance).isNegative() && "text-destructive-foreground")}>{fmtBalance(a.balance)}</div>
                <div className="mt-1 text-xs text-muted-foreground tabular">
                  {a.accountNumber ? `A/c ${a.accountNumber.replace(/.(?=.{4})/g, "•")}` : a.kind === "CASH" ? "Cash" : "Account number not set"}
                  {a.ifsc && ` · ${a.ifsc}`}
                </div>
                <div className="mt-3 text-xs">
                  {a.unmatched > 0 ? (
                    <span className="font-medium text-warning-foreground">{a.unmatched} statement line{a.unmatched === 1 ? "" : "s"} to reconcile</span>
                  ) : a.lastStatement ? (
                    <span className="text-muted-foreground">Reconciled to {fmtDate(a.lastStatement.date)}</span>
                  ) : (
                    <span className="text-muted-foreground">{a.kind === "BANK" ? "No statement imported yet" : "Counted from cash vouchers"}</span>
                  )}
                </div>
              </Link>
            ))}
          </div>
        </>
      )}
      <Dialog open={adding} onOpenChange={setAdding}>
        <DialogPopup className="max-w-md">{adding && <AddAccountForm onClose={() => setAdding(false)} />}</DialogPopup>
      </Dialog>
    </PageBody>
  );
}

function AddAccountForm({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const [kind, setKind] = useState<"BANK" | "CASH">("BANK");
  const { outlets, current, canSeeAll, multi } = useOutlet();
  // An outlet's till or bank account, or (for people who see everything) one shared by the business.
  const [outletId, setOutletId] = useState<string>(current?.id ?? (canSeeAll ? "" : (outlets[0]?.id ?? "")));
  const [f, setF] = useState({ name: "", code: "", bankName: "", accountHolder: "", accountNumber: "", ifsc: "" });
  const set = (k: keyof typeof f, v: string) => setF((p) => ({ ...p, [k]: v }));
  const m = useMutation({
    mutationFn: () => api.post("/banking/accounts", { kind, outletId: outletId || null, ...Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.trim() || null])), name: f.name.trim(), code: f.code.trim() }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["banking"] });
      qc.invalidateQueries({ queryKey: ["accounting"] });
      toast.success(`${f.name} added`);
      onClose();
    },
    onError: (e) => toast.error(e),
  });
  return (
    <>
      <DialogHeader>
        <DialogTitle>Add a bank or cash account</DialogTitle>
        <DialogDescription>Its opening balance is entered in Accounting › Opening balances.</DialogDescription>
      </DialogHeader>
      <DialogPanel className="grid gap-3">
        <ToggleGroup value={[kind]} onValueChange={(v: string[]) => v[0] && setKind(v[0] as "BANK" | "CASH")} variant="outline" size="sm">
          <ToggleGroupItem value="BANK">Bank account</ToggleGroupItem>
          <ToggleGroupItem value="CASH">Cash / petty cash</ToggleGroupItem>
        </ToggleGroup>
        {multi && (
          <label className="grid gap-1.5 text-sm font-medium">
            Used by
            <Select value={outletId} onValueChange={(v) => setOutletId((v as string) ?? "")}>
              <SelectTrigger>
                <SelectValue>{(v: string) => outlets.find((o) => o.id === v)?.name ?? "Shared by the whole business"}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {canSeeAll && <SelectItem value="">Shared by the whole business</SelectItem>}
                {outlets.map((o) => (
                  <SelectItem key={o.id} value={o.id}>
                    {o.name}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </label>
        )}
        <div className="grid grid-cols-[6rem_1fr] gap-3">
          <label className="grid gap-1.5 text-sm font-medium">
            Code
            <Input value={f.code} onChange={(e) => set("code", e.target.value)} placeholder="1011" className="tabular" />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            Name
            <Input value={f.name} onChange={(e) => set("name", e.target.value)} placeholder={kind === "BANK" ? "HDFC current account" : "Petty cash"} autoFocus />
          </label>
        </div>
        {kind === "BANK" && (
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="grid gap-1.5 text-sm font-medium">
              Bank
              <Input value={f.bankName} onChange={(e) => set("bankName", e.target.value)} />
            </label>
            <label className="grid gap-1.5 text-sm font-medium">
              Account holder
              <Input value={f.accountHolder} onChange={(e) => set("accountHolder", e.target.value)} />
            </label>
            <label className="grid gap-1.5 text-sm font-medium">
              Account number
              <Input value={f.accountNumber} onChange={(e) => set("accountNumber", e.target.value)} className="tabular" />
            </label>
            <label className="grid gap-1.5 text-sm font-medium">
              IFSC
              <Input value={f.ifsc} onChange={(e) => set("ifsc", e.target.value.toUpperCase())} className="tabular" />
            </label>
          </div>
        )}
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
        <Button disabled={!f.name.trim() || !f.code.trim()} loading={m.isPending} onClick={() => m.mutate()}>
          Add account
        </Button>
      </DialogFooter>
    </>
  );
}
