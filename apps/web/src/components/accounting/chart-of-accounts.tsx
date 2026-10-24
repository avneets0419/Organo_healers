"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { BookOpen, FolderPlus, MoreHorizontal, PencilLine, Plus, Power, Search, Trash2 } from "lucide-react";
import Link from "next/link";
import { Fragment, useMemo, useState } from "react";
import { ACCOUNT_KIND_LABEL, ACCOUNT_NATURE_LABEL, ACCOUNT_NATURES, D, dec, USER_ACCOUNT_KINDS, type AccountNature } from "@organo/shared";
import { ErrorState } from "@/components/common/error-state";
import { PageBody, PageHeader } from "@/components/common/page-header";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { useCan } from "@/hooks/use-me";
import { flattenGroups, fmtBalance, useChart, type Account, type AccountGroup } from "@/lib/accounting";
import { api } from "@/lib/api";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";

type FormState = { mode: "new" } | { mode: "edit"; account: Account } | null;

export function ChartOfAccounts() {
  const { data, isLoading, error, refetch } = useChart();
  const canWrite = useCan("accounting:write");
  const [q, setQ] = useState("");
  const [showInactive, setShowInactive] = useState(false);
  const [form, setForm] = useState<FormState>(null);
  const [groupFormOpen, setGroupFormOpen] = useState(false);

  const groups = useMemo(() => (data ? flattenGroups(data.groups) : []), [data]);
  const needle = q.trim().toLowerCase();
  const visible = useMemo(
    () =>
      (data?.accounts ?? []).filter(
        (a) => (showInactive || a.active) && (!needle || a.name.toLowerCase().includes(needle) || a.code.toLowerCase().includes(needle)),
      ),
    [data, showInactive, needle],
  );

  // Subtotal per group including its sub-groups, from the visible accounts.
  const groupTotals = useMemo(() => {
    const parent = new Map(groups.map((g) => [g.id, g.parentId]));
    const totals = new Map<string, InstanceType<typeof D>>();
    for (const a of visible) {
      let gid: string | null | undefined = a.groupId;
      while (gid) {
        totals.set(gid, (totals.get(gid) ?? new D(0)).plus(dec(a.balance)));
        gid = parent.get(gid);
      }
    }
    return totals;
  }, [groups, visible]);
  const groupHasAccounts = useMemo(() => {
    const has = new Set<string>();
    const parent = new Map(groups.map((g) => [g.id, g.parentId]));
    for (const a of visible) {
      let gid: string | null | undefined = a.groupId;
      while (gid) {
        has.add(gid);
        gid = parent.get(gid);
      }
    }
    return has;
  }, [groups, visible]);

  return (
    <PageBody>
      <PageHeader
        title="Chart of accounts"
        description="Every account the books post to. Balances are worked out from posted entries, never typed in."
        actions={
          canWrite && (
            <>
              <Button variant="outline" size="sm" onClick={() => setGroupFormOpen(true)}>
                <FolderPlus /> New group
              </Button>
              <Button size="sm" onClick={() => setForm({ mode: "new" })}>
                <Plus /> New account
              </Button>
            </>
          )
        }
      />
      <div className="mt-5 flex flex-wrap items-center gap-3">
        <InputGroup className="w-full sm:w-72">
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
          <InputGroupInput value={q} onChange={(e) => setQ(e.target.value)} placeholder="Account name or code" aria-label="Search accounts" />
        </InputGroup>
        <label className="flex items-center gap-2 text-sm">
          <Switch checked={showInactive} onCheckedChange={setShowInactive} /> Show inactive
        </label>
      </div>

      <div className="mt-4 overflow-hidden rounded-xl border bg-card">
        {error ? (
          <ErrorState error={error} onRetry={() => refetch()} />
        ) : isLoading ? (
          <div className="grid gap-2 p-4">
            {Array.from({ length: 10 }, (_, i) => (
              <Skeleton key={i} className="h-7" />
            ))}
          </div>
        ) : (
          <Table className="min-w-[640px]">
            <TableHeader>
              <TableRow>
                <TableHead className="w-20">Code</TableHead>
                <TableHead>Account</TableHead>
                <TableHead className="hidden md:table-cell">Type</TableHead>
                <TableHead className="text-right">Balance</TableHead>
                <TableHead className="w-10" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {ACCOUNT_NATURES.map((nature) => {
                const natureGroups = groups.filter((g) => g.nature === nature && (groupHasAccounts.has(g.id) || (!needle && !g.parentId)));
                if (!natureGroups.length) return null;
                return (
                  <Fragment key={nature}>
                    {natureGroups.map((g) => (
                      <Fragment key={g.id}>
                        <TableRow className="hover:bg-transparent">
                          <TableCell />
                          <TableCell colSpan={2} className={cn(g.depth === 0 ? "pt-5 text-[15px] font-semibold" : "font-medium text-muted-foreground")} style={{ paddingLeft: `${0.5 + g.depth * 1.25}rem` }}>
                            {g.depth === 0 ? ACCOUNT_NATURE_LABEL[nature as AccountNature] : g.name}
                          </TableCell>
                          <TableCell className={cn("text-right tabular", g.depth === 0 ? "pt-5 font-semibold" : "text-muted-foreground")}>
                            {groupTotals.get(g.id)?.isZero() === false ? fmtBalance(groupTotals.get(g.id)!.toFixed(2)) : ""}
                          </TableCell>
                          <TableCell />
                        </TableRow>
                        {visible
                          .filter((a) => a.groupId === g.id)
                          .map((a) => (
                            <AccountRow key={a.id} account={a} depth={g.depth + 1} canWrite={canWrite} onEdit={() => setForm({ mode: "edit", account: a })} />
                          ))}
                      </Fragment>
                    ))}
                  </Fragment>
                );
              })}
              {visible.length === 0 && (
                <TableRow>
                  <TableCell colSpan={5} className="py-10 text-center text-sm text-muted-foreground">
                    No account matches “{q}”.
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        )}
      </div>
      <p className="mt-3 text-xs text-muted-foreground">
        Dr balances are what the business owns or has spent; Cr balances are what it owes, its income and its capital. Accounts marked System are used by invoices, bills and payments.
      </p>

      <Dialog open={!!form} onOpenChange={(o) => !o && setForm(null)}>
        <DialogPopup className="max-w-md">
          {form && data && <AccountForm key={form.mode === "edit" ? form.account.id : "new"} state={form} groups={groups} onClose={() => setForm(null)} />}
        </DialogPopup>
      </Dialog>
      <Dialog open={groupFormOpen} onOpenChange={setGroupFormOpen}>
        <DialogPopup className="max-w-md">{groupFormOpen && <GroupForm groups={groups} onClose={() => setGroupFormOpen(false)} />}</DialogPopup>
      </Dialog>
    </PageBody>
  );
}

function AccountRow({ account: a, depth, canWrite, onEdit }: { account: Account; depth: number; canWrite: boolean; onEdit: () => void }) {
  const qc = useQueryClient();
  const toggle = useMutation({
    mutationFn: () => api.patch(`/accounting/accounts/${a.id}`, { active: !a.active }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["accounting"] });
      toast.success(`${a.name} ${a.active ? "deactivated" : "reactivated"}`);
    },
    onError: (e) => toast.error(e),
  });
  const remove = useMutation({
    mutationFn: () => api.del(`/accounting/accounts/${a.id}`),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["accounting"] });
      toast.success(`${a.name} deleted`);
    },
    onError: (e) => toast.error(e),
  });
  const zero = dec(a.balance).isZero();
  return (
    <TableRow className={cn(!a.active && "text-muted-foreground")}>
      <TableCell className="tabular text-muted-foreground">{a.code}</TableCell>
      <TableCell style={{ paddingLeft: `${0.5 + depth * 1.25}rem` }}>
        <Link href={`/accounting/ledger?accountId=${a.id}`} className="hover:underline">
          {a.name}
        </Link>
        {a.systemKey && (
          <Badge variant="outline" size="sm" className="ml-2 align-middle">
            System
          </Badge>
        )}
        {!a.active && (
          <Badge variant="secondary" size="sm" className="ml-2 align-middle">
            Inactive
          </Badge>
        )}
      </TableCell>
      <TableCell className="hidden text-muted-foreground md:table-cell">{a.kind === "GENERAL" ? "" : ACCOUNT_KIND_LABEL[a.kind]}</TableCell>
      <TableCell className={cn("text-right tabular", zero && "text-muted-foreground")}>{zero ? "-" : fmtBalance(a.balance)}</TableCell>
      <TableCell className="py-0">
        <Menu>
          <MenuTrigger render={<Button size="icon-sm" variant="ghost" aria-label={`Actions for ${a.name}`} />}>
            <MoreHorizontal />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem render={<Link href={`/accounting/ledger?accountId=${a.id}`} />}>
              <BookOpen /> Open ledger
            </MenuItem>
            {canWrite && (
              <>
                <MenuItem onClick={onEdit}>
                  <PencilLine /> Edit
                </MenuItem>
                {!a.systemKey && (
                  <MenuItem onClick={() => toggle.mutate()}>
                    <Power /> {a.active ? "Deactivate" : "Reactivate"}
                  </MenuItem>
                )}
                {!a.systemKey && !a.hasEntries && (
                  <>
                    <MenuSeparator />
                    <MenuItem variant="destructive" onClick={() => remove.mutate()}>
                      <Trash2 /> Delete
                    </MenuItem>
                  </>
                )}
              </>
            )}
          </MenuPopup>
        </Menu>
      </TableCell>
    </TableRow>
  );
}

function GroupSelect({ groups, value, onChange, nature, label }: { groups: Array<AccountGroup & { depth: number }>; value: string; onChange: (v: string) => void; nature?: AccountNature; label: string }) {
  const options = nature ? groups.filter((g) => g.nature === nature) : groups;
  return (
    <Select value={value} onValueChange={(v) => onChange(v as string)}>
      <SelectTrigger aria-label={label}>
        <SelectValue>{(v: string) => groups.find((g) => g.id === v)?.name ?? "Choose a group"}</SelectValue>
      </SelectTrigger>
      <SelectPopup>
        {options.map((g) => (
          <SelectItem key={g.id} value={g.id}>
            <span style={{ paddingLeft: `${g.depth * 0.75}rem` }} className={cn(g.depth === 0 && "font-medium")}>
              {g.name}
            </span>
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function AccountForm({ state, groups, onClose }: { state: Exclude<FormState, null>; groups: Array<AccountGroup & { depth: number }>; onClose: () => void }) {
  const qc = useQueryClient();
  const editing = state.mode === "edit" ? state.account : null;
  const [code, setCode] = useState(editing?.code ?? "");
  const [name, setName] = useState(editing?.name ?? "");
  const [groupId, setGroupId] = useState(editing?.groupId ?? "");
  const [kind, setKind] = useState<string>(editing?.kind ?? "GENERAL");
  const [description, setDescription] = useState(editing?.description ?? "");
  const kindLocked = !!editing && (!!editing.systemKey || editing.hasEntries);

  const m = useMutation({
    mutationFn: () => {
      const body = { code: code.trim(), name: name.trim(), groupId, description: description.trim() || null, ...(kindLocked ? {} : { kind }) };
      return editing ? api.patch(`/accounting/accounts/${editing.id}`, body) : api.post("/accounting/accounts", body);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["accounting"] });
      toast.success(editing ? "Account saved" : `${name.trim()} added`);
      onClose();
    },
    onError: (e) => toast.error(e),
  });

  return (
    <>
      <DialogHeader>
        <DialogTitle>{editing ? "Edit account" : "New account"}</DialogTitle>
        <DialogDescription>{editing ? `${editing.code} · ${editing.name}` : "Accounts sit in a group, which decides whether they appear in the profit and loss or the balance sheet."}</DialogDescription>
      </DialogHeader>
      <DialogPanel className="grid gap-3">
        <div className="grid grid-cols-[7rem_1fr] gap-3">
          <label className="grid gap-1.5 text-sm font-medium">
            Code
            <Input value={code} onChange={(e) => setCode(e.target.value)} className="tabular" placeholder="6100" autoFocus={!editing} />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            Name
            <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Nursery visits" autoFocus={!!editing} />
          </label>
        </div>
        <div className="grid gap-1.5 text-sm font-medium">
          Group
          <GroupSelect groups={groups} value={groupId} onChange={setGroupId} nature={editing?.nature} label="Group" />
          {editing && <span className="text-xs font-normal text-muted-foreground">Only groups under {editing.nature.toLowerCase()}s, so history stays in the same statement.</span>}
        </div>
        <div className="grid gap-1.5 text-sm font-medium">
          Type
          <Select value={kind} onValueChange={(v) => setKind(v as string)} disabled={kindLocked}>
            <SelectTrigger aria-label="Type">
              <SelectValue>{(v: string) => ACCOUNT_KIND_LABEL[v as keyof typeof ACCOUNT_KIND_LABEL]}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {(kindLocked ? [kind] : USER_ACCOUNT_KINDS).map((k) => (
                <SelectItem key={k} value={k}>
                  {ACCOUNT_KIND_LABEL[k as keyof typeof ACCOUNT_KIND_LABEL]}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <span className="text-xs font-normal text-muted-foreground">
            {kindLocked ? "Fixed once an account is used or built in." : "Bank and cash accounts can be used in contra vouchers and receive payments."}
          </span>
        </div>
        <label className="grid gap-1.5 text-sm font-medium">
          Description
          <Textarea value={description} onChange={(e) => setDescription(e.target.value)} rows={2} className="font-normal" placeholder="Optional" />
        </label>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
        <Button disabled={!code.trim() || !name.trim() || !groupId} loading={m.isPending} onClick={() => m.mutate()}>
          {editing ? "Save" : "Add account"}
        </Button>
      </DialogFooter>
    </>
  );
}

function GroupForm({ groups, onClose }: { groups: Array<AccountGroup & { depth: number }>; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [parentId, setParentId] = useState("");
  const m = useMutation({
    mutationFn: () => api.post("/accounting/groups", { name: name.trim(), parentId }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["accounting"] });
      toast.success(`${name.trim()} added`);
      onClose();
    },
    onError: (e) => toast.error(e),
  });
  return (
    <>
      <DialogHeader>
        <DialogTitle>New group</DialogTitle>
        <DialogDescription>A group gathers related accounts, e.g. “Vehicle expenses” under Indirect Expenses.</DialogDescription>
      </DialogHeader>
      <DialogPanel className="grid gap-3">
        <label className="grid gap-1.5 text-sm font-medium">
          Name
          <Input value={name} onChange={(e) => setName(e.target.value)} autoFocus />
        </label>
        <div className="grid gap-1.5 text-sm font-medium">
          Inside
          <GroupSelect groups={groups} value={parentId} onChange={setParentId} label="Parent group" />
        </div>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
        <Button disabled={!name.trim() || !parentId} loading={m.isPending} onClick={() => m.mutate()}>
          Add group
        </Button>
      </DialogFooter>
    </>
  );
}
