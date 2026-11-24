"use client";

import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, Plus, Trash2 } from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { dec, type TransferStatus } from "@organo/shared";
import { ProductPicker, type ProductOption } from "@/components/accounting/pickers";
import { ErrorState } from "@/components/common/error-state";
import { PageBody, PageHeader } from "@/components/common/page-header";
import { PaginationBar } from "@/components/common/pagination-bar";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsList, TabsTab } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { useCan } from "@/hooks/use-me";
import { useOutlet } from "@/hooks/use-outlet";
import { api, type PageMeta } from "@/lib/api";
import { fmtDate } from "@/lib/format";
import type { TransferRow } from "@/lib/outlets";
import { toast } from "@/lib/toast";
import { TransferStatusBadge } from "./transfer-status";

type Tab = "OPEN" | TransferStatus | "ALL";
const OPEN: TransferStatus[] = ["PENDING", "APPROVED", "DISPATCHED"];

export function TransfersView() {
  const canWrite = useCan("transfers:write");
  const [tab, setTab] = useState<Tab>("OPEN");
  const [page, setPage] = useState(1);
  const [creating, setCreating] = useState(false);
  const { multi, current } = useOutlet();
  const status = tab === "OPEN" || tab === "ALL" ? undefined : tab;
  const q = useQuery({
    queryKey: ["transfers", tab, page],
    queryFn: () => api.page<TransferRow, PageMeta & { open: Partial<Record<TransferStatus, number>> }>("/stock-transfers", { status, page, pageSize: 25 }),
    placeholderData: keepPreviousData,
  });
  const rows = tab === "OPEN" ? (q.data?.data ?? []).filter((t) => OPEN.includes(t.status)) : (q.data?.data ?? []);
  const open = q.data?.meta.open ?? {};
  const openCount = OPEN.reduce((s, k) => s + (open[k] ?? 0), 0);

  return (
    <PageBody>
      <PageHeader
        title="Stock transfers"
        description={
          current
            ? `Stock moving in and out of ${current.name}. It leaves the sender on dispatch and reaches the receiver when they confirm.`
            : "Stock moving between outlets. It leaves the sender on dispatch and reaches the receiver when they confirm. No sale or purchase is recorded."
        }
        actions={
          canWrite && multi ? (
            <Button size="sm" onClick={() => setCreating(true)}>
              <Plus /> New transfer
            </Button>
          ) : null
        }
      />
      <Tabs value={tab} onValueChange={(v) => (setTab(v as Tab), setPage(1))} className="mt-5 max-w-full overflow-x-auto">
        <TabsList>
          <TabsTab value="OPEN">Open{openCount ? ` · ${openCount}` : ""}</TabsTab>
          <TabsTab value="PENDING">To approve{open.PENDING ? ` · ${open.PENDING}` : ""}</TabsTab>
          <TabsTab value="DISPATCHED">In transit{open.DISPATCHED ? ` · ${open.DISPATCHED}` : ""}</TabsTab>
          <TabsTab value="RECEIVED">Received</TabsTab>
          <TabsTab value="ALL">All</TabsTab>
        </TabsList>
      </Tabs>
      {q.error ? (
        <ErrorState error={q.error} onRetry={() => q.refetch()} />
      ) : q.isLoading ? (
        <Skeleton className="mt-4 h-48" />
      ) : rows.length === 0 ? (
        <Empty className="mt-4 rounded-xl border py-14">
          <EmptyHeader>
            <EmptyTitle>{tab === "OPEN" ? "Nothing on the move" : "No transfers here"}</EmptyTitle>
            <EmptyDescription>{multi ? "Send stock from one outlet to another with New transfer." : "Transfers need at least two outlets. Add one in Settings › Outlets."}</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <>
          <div className="mt-4 overflow-x-auto rounded-xl border bg-card">
            <Table className="min-w-[640px]">
              <TableHeader>
                <TableRow>
                  <TableHead>Transfer</TableHead>
                  <TableHead>From → to</TableHead>
                  <TableHead>Items</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="hidden md:table-cell">Created</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {rows.map((t) => (
                  <TableRow key={t.id} className="cursor-pointer">
                    <TableCell className="font-medium tabular">
                      <Link href={`/inventory/transfers/${t.id}`} className="hover:underline">
                        {t.number}
                      </Link>
                    </TableCell>
                    <TableCell>
                      <span className="inline-flex items-center gap-1.5 text-sm">
                        {t.fromOutlet.name} <ArrowRight className="size-3.5 text-muted-foreground" /> {t.toOutlet.name}
                      </span>
                    </TableCell>
                    <TableCell className="max-w-64 truncate text-sm text-muted-foreground">
                      {t.items.map((i) => `${i.product.name} × ${dec(i.quantity).toString()}`).join(", ")}
                    </TableCell>
                    <TableCell>
                      <TransferStatusBadge status={t.status} />
                    </TableCell>
                    <TableCell className="hidden text-sm text-muted-foreground md:table-cell">
                      {fmtDate(t.createdAt)}
                      {t.createdBy ? ` · ${t.createdBy.name}` : ""}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <div className="mt-3">
            <PaginationBar meta={q.data?.meta} onPage={setPage} />
          </div>
        </>
      )}
      <Dialog open={creating} onOpenChange={setCreating}>
        <DialogPopup className="max-w-xl">{creating && <NewTransferForm onClose={() => setCreating(false)} />}</DialogPopup>
      </Dialog>
    </PageBody>
  );
}

interface Line {
  key: string;
  product: ProductOption | null;
  quantity: string;
}
const newLine = (): Line => ({ key: Math.random().toString(36).slice(2), product: null, quantity: "" });

function NewTransferForm({ onClose }: { onClose: () => void }) {
  const qc = useQueryClient();
  const router = useRouter();
  const { outlets, current } = useOutlet();
  const directory = useQuery({ queryKey: ["outlets", "directory"], queryFn: () => api.get<Array<{ id: string; name: string; code: string }>>("/outlets/directory") });
  const [from, setFrom] = useState(current?.id ?? outlets[0]?.id ?? "");
  const [to, setTo] = useState("");
  const [notes, setNotes] = useState("");
  const [lines, setLines] = useState<Line[]>([newLine()]);
  const destinations = (directory.data ?? []).filter((o) => o.id !== from);
  const filled = lines.filter((l) => l.product && l.quantity && dec(l.quantity).gt(0));
  const dupes = new Set(filled.map((l) => l.product!.id)).size !== filled.length;
  const valid = from && to && from !== to && filled.length > 0 && !dupes;
  const m = useMutation({
    mutationFn: () => api.post<TransferRow>("/stock-transfers", { fromOutletId: from, toOutletId: to, notes: notes.trim() || null, items: filled.map((l) => ({ productId: l.product!.id, quantity: l.quantity })) }),
    onSuccess: (t) => {
      qc.invalidateQueries({ queryKey: ["transfers"] });
      toast.success(`Transfer ${t.number} created`, "Approve and dispatch it when the goods leave.");
      onClose();
      router.push(`/inventory/transfers/${t.id}`);
    },
    onError: (e) => toast.error(e),
  });
  const update = (key: string, p: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...p } : l)));
  return (
    <>
      <DialogHeader>
        <DialogTitle>New stock transfer</DialogTitle>
        <DialogDescription>Goods leave the sending outlet when dispatched and are added at the other outlet when it confirms receipt.</DialogDescription>
      </DialogHeader>
      <DialogPanel className="grid gap-4">
        <div className="grid grid-cols-[1fr_auto_1fr] items-end gap-2">
          <label className="grid gap-1.5 text-sm font-medium">
            From
            <Select value={from} onValueChange={(v) => (setFrom(v as string), v === to && setTo(""))}>
              <SelectTrigger aria-label="From outlet">
                <SelectValue>{(v: string) => outlets.find((o) => o.id === v)?.name ?? "Choose"}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {outlets.map((o) => (
                  <SelectItem key={o.id} value={o.id}>
                    {o.name}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </label>
          <ArrowRight className="mb-2.5 size-4 text-muted-foreground" />
          <label className="grid gap-1.5 text-sm font-medium">
            To
            <Select value={to} onValueChange={(v) => setTo(v as string)}>
              <SelectTrigger aria-label="To outlet">
                <SelectValue>{(v: string) => destinations.find((o) => o.id === v)?.name ?? "Choose"}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {destinations.map((o) => (
                  <SelectItem key={o.id} value={o.id}>
                    {o.name}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </label>
        </div>
        <div className="grid gap-2">
          <span className="text-sm font-medium">Products</span>
          {lines.map((l, i) => (
            <div key={l.key} className="grid grid-cols-[1fr_6rem_auto] items-center gap-2">
              <ProductPicker value={l.product} onChange={(p) => update(l.key, { product: p })} placeholder="Search a product" />
              <Input nativeInput inputMode="decimal" value={l.quantity} placeholder="Qty" aria-label={`Quantity, line ${i + 1}`} onChange={(e) => /^\d*\.?\d{0,3}$/.test(e.target.value) && update(l.key, { quantity: e.target.value })} className="text-right tabular" />
              <Button size="icon-sm" variant="ghost" aria-label={`Remove line ${i + 1}`} disabled={lines.length === 1} onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>
                <Trash2 />
              </Button>
            </div>
          ))}
          <Button size="sm" variant="ghost" className="justify-self-start" onClick={() => setLines((ls) => [...ls, newLine()])}>
            <Plus /> Add product
          </Button>
          {dupes && <p className="text-xs text-destructive-foreground">Each product once per transfer.</p>}
        </div>
        <label className="grid gap-1.5 text-sm font-medium">
          Note (optional)
          <Textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Vehicle, who is carrying it, why" />
        </label>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
        <Button disabled={!valid} loading={m.isPending} onClick={() => m.mutate()}>
          Create transfer
        </Button>
      </DialogFooter>
    </>
  );
}
