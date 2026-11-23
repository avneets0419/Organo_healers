"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MoreHorizontal, PencilLine, Plus, Power, Store, UserCog, Users } from "lucide-react";
import Link from "next/link";
import { useState } from "react";
import { GST_STATES, OUTLET_ROLE_LABEL, type OutletRole } from "@organo/shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogPopup, DialogTitle } from "@/components/ui/dialog";
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useCan } from "@/hooks/use-me";
import { api } from "@/lib/api";
import { fmtDate } from "@/lib/format";
import { outletAddress, useOutlets, type Outlet } from "@/lib/outlets";
import { toast } from "@/lib/toast";
import { SettingsSection } from "./settings-ui";

interface UserLite {
  id: string;
  name: string;
  email: string;
  active: boolean;
  role: { key: string; name: string };
  outletAccess: "ALL" | "ASSIGNED";
}

const STATES = Object.entries(GST_STATES).sort((a, b) => a[1].localeCompare(b[1]));

/** Settings › Outlets: the business's outlets, who manages each, and their status. */
export function OutletsSection() {
  const { data, isLoading } = useOutlets();
  const canManage = useCan("outlets:manage");
  const [editing, setEditing] = useState<Outlet | "new" | null>(null);
  const [members, setMembers] = useState<Outlet | null>(null);
  const [toggling, setToggling] = useState<Outlet | null>(null);

  return (
    <div className="grid gap-4">
      <SettingsSection
        title="Outlets"
        description="Each outlet keeps its own stock, sales, purchases, expenses and cash. Customers, vendors, products and the books are shared by the business."
        footer={
          canManage ? (
            <Button size="sm" onClick={() => setEditing("new")}>
              <Plus /> Add outlet
            </Button>
          ) : undefined
        }
      >
        <p className="text-sm text-muted-foreground">
          Every outlet invoices under the business&apos;s legal name and GSTIN from{" "}
          <Link href="/settings?section=business" className="text-foreground underline underline-offset-2">
            Business
          </Link>
          . An outlet&apos;s address prints on its invoices as the place of business.
        </p>
        {isLoading ? (
          <Skeleton className="h-40" />
        ) : !data?.length ? (
          <Empty className="rounded-lg border py-10">
            <EmptyHeader>
              <EmptyTitle>No outlets yet</EmptyTitle>
              <EmptyDescription>Add the first one to start recording sales and stock there.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="-mx-5 overflow-x-auto">
            <Table className="min-w-[640px]">
              <TableHeader>
                <TableRow>
                  <TableHead className="pl-5">Outlet</TableHead>
                  <TableHead>Manager</TableHead>
                  <TableHead className="hidden md:table-cell">Team</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="hidden md:table-cell">Added</TableHead>
                  <TableHead className="w-10 pr-5">
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.map((o) => {
                  const managers = o.members.filter((m) => m.role === "MANAGER");
                  return (
                    <TableRow key={o.id} className={o.isActive ? undefined : "opacity-60"}>
                      <TableCell className="pl-5">
                        <div className="flex items-center gap-2 font-medium">
                          <Store className="size-4 text-muted-foreground" />
                          {o.name}
                          <span className="rounded border px-1.5 text-[11px] font-normal text-muted-foreground tabular">{o.code}</span>
                        </div>
                        <div className="mt-0.5 max-w-[22rem] truncate text-xs text-muted-foreground">{outletAddress(o) || "No address yet"}</div>
                        {o.invoiceSeries && <div className="text-xs text-muted-foreground">Own invoice series: INV{o.invoiceSeries}-…</div>}
                      </TableCell>
                      <TableCell className="text-sm">{managers.length ? managers.map((m) => m.user.name).join(", ") : <span className="text-muted-foreground">Not assigned</span>}</TableCell>
                      <TableCell className="hidden text-sm text-muted-foreground tabular md:table-cell">{o.members.length}</TableCell>
                      <TableCell>{o.isActive ? <Badge variant="success">Active</Badge> : <Badge variant="secondary">Deactivated</Badge>}</TableCell>
                      <TableCell className="hidden text-sm text-muted-foreground md:table-cell">{fmtDate(o.createdAt)}</TableCell>
                      <TableCell className="pr-5">
                        <Menu>
                          <MenuTrigger render={<Button size="icon-xs" variant="ghost" aria-label={`Actions for ${o.name}`} />}>
                            <MoreHorizontal />
                          </MenuTrigger>
                          <MenuPopup align="end" className="w-52">
                            <MenuItem onClick={() => setMembers(o)}>
                              <Users /> {canManage ? "Manager & team" : "Team"}
                            </MenuItem>
                            {canManage && (
                              <>
                                <MenuItem onClick={() => setEditing(o)}>
                                  <PencilLine /> Edit details
                                </MenuItem>
                                <MenuSeparator />
                                <MenuItem variant={o.isActive ? "destructive" : "default"} onClick={() => setToggling(o)}>
                                  <Power /> {o.isActive ? "Deactivate" : "Reactivate"}
                                </MenuItem>
                              </>
                            )}
                          </MenuPopup>
                        </Menu>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </SettingsSection>

      <Dialog open={!!editing} onOpenChange={(o) => !o && setEditing(null)}>
        <DialogPopup className="max-w-lg">{editing && <OutletForm outlet={editing === "new" ? null : editing} onClose={() => setEditing(null)} />}</DialogPopup>
      </Dialog>
      <Dialog open={!!members} onOpenChange={(o) => !o && setMembers(null)}>
        <DialogPopup className="max-w-lg">{members && <MembersPanel outlet={members} canManage={canManage} />}</DialogPopup>
      </Dialog>
      <Dialog open={!!toggling} onOpenChange={(o) => !o && setToggling(null)}>
        <DialogPopup className="max-w-md">{toggling && <StatusForm outlet={toggling} onClose={() => setToggling(null)} />}</DialogPopup>
      </Dialog>
    </div>
  );
}

function useUsers() {
  return useQuery({ queryKey: ["users"], queryFn: () => api.get<UserLite[]>("/users") });
}

function OutletForm({ outlet, onClose }: { outlet: Outlet | null; onClose: () => void }) {
  const qc = useQueryClient();
  const users = useUsers();
  const [f, setF] = useState({
    name: outlet?.name ?? "",
    code: outlet?.code ?? "",
    address: outlet?.address ?? "",
    city: outlet?.city ?? "",
    stateCode: outlet?.stateCode ?? "",
    pincode: outlet?.pincode ?? "",
    phone: outlet?.phone ?? "",
    email: outlet?.email ?? "",
    invoiceSeries: outlet?.invoiceSeries ?? "",
    managerUserId: "",
  });
  const set = (k: keyof typeof f, v: string) => setF((p) => ({ ...p, [k]: v }));
  const m = useMutation({
    mutationFn: () => {
      const { managerUserId, ...fields } = f;
      const details = { ...fields, code: f.code.trim().toUpperCase(), invoiceSeries: f.invoiceSeries.trim().toUpperCase() || null };
      if (outlet) return api.patch<Outlet>(`/outlets/${outlet.id}`, details);
      return api.post<Outlet>("/outlets", { ...details, managerUserId: managerUserId || null });
    },
    onSuccess: (o) => {
      qc.invalidateQueries({ queryKey: ["outlets"] });
      qc.invalidateQueries({ queryKey: ["me"] });
      qc.invalidateQueries({ queryKey: ["banking"] });
      toast.success(outlet ? `${o.name} updated` : `${o.name} added`, outlet ? undefined : "It has its own cash account and starts with no stock.");
      onClose();
    },
    onError: (e) => toast.error(e),
  });
  const valid = f.name.trim() && /^[A-Za-z0-9][A-Za-z0-9-]{0,9}$/.test(f.code.trim()) && (!f.pincode || /^\d{6}$/.test(f.pincode)) && (!f.invoiceSeries || /^[A-Za-z0-9]{1,4}$/.test(f.invoiceSeries));
  const eligible = (users.data ?? []).filter((u) => u.active);
  return (
    <>
      <DialogHeader>
        <DialogTitle>{outlet ? `Edit ${outlet.name}` : "Add outlet"}</DialogTitle>
        <DialogDescription>Same business, same GSTIN. The outlet has its own stock, cash and team.</DialogDescription>
      </DialogHeader>
      <DialogPanel className="grid gap-3">
        <div className="grid grid-cols-[1fr_7rem] gap-3">
          <label className="grid gap-1.5 text-sm font-medium">
            Outlet name
            <Input value={f.name} onChange={(e) => set("name", e.target.value)} placeholder="Sector 56 Branch" autoFocus />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            Code
            <Input value={f.code} onChange={(e) => set("code", e.target.value.toUpperCase())} placeholder="S56" className="tabular" maxLength={10} />
          </label>
        </div>
        <label className="grid gap-1.5 text-sm font-medium">
          Address
          <Input value={f.address} onChange={(e) => set("address", e.target.value)} placeholder="Shop and street" />
        </label>
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="grid gap-1.5 text-sm font-medium">
            City
            <Input value={f.city} onChange={(e) => set("city", e.target.value)} />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            State
            <Select value={f.stateCode} onValueChange={(v) => set("stateCode", (v as string) ?? "")}>
              <SelectTrigger aria-label="State">
                <SelectValue>{(v: string) => (v ? GST_STATES[v] : "Choose")}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {STATES.map(([code, name]) => (
                  <SelectItem key={code} value={code}>
                    {name}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            PIN code
            <Input value={f.pincode} onChange={(e) => set("pincode", e.target.value.replace(/\D/g, "").slice(0, 6))} inputMode="numeric" className="tabular" />
          </label>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1.5 text-sm font-medium">
            Phone
            <Input value={f.phone} onChange={(e) => set("phone", e.target.value)} inputMode="tel" />
          </label>
          <label className="grid gap-1.5 text-sm font-medium">
            Email
            <Input type="email" value={f.email} onChange={(e) => set("email", e.target.value)} />
          </label>
        </div>
        {!outlet && (
          <label className="grid gap-1.5 text-sm font-medium">
            Manager
            <Select value={f.managerUserId} onValueChange={(v) => set("managerUserId", (v as string) ?? "")}>
              <SelectTrigger aria-label="Manager">
                <SelectValue>{(v: string) => eligible.find((u) => u.id === v)?.name ?? "Assign later"}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {eligible.map((u) => (
                  <SelectItem key={u.id} value={u.id}>
                    {u.name} <span className="text-muted-foreground">· {u.role.name}</span>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </label>
        )}
        <label className="grid gap-1.5 text-sm font-medium">
          Own invoice series (optional)
          <Input value={f.invoiceSeries} onChange={(e) => set("invoiceSeries", e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4))} placeholder="Leave empty to share the main series" className="tabular" disabled={!!outlet?._count.documents} />
          <span className="text-xs font-normal text-muted-foreground">
            {f.invoiceSeries ? `Invoices here will be numbered INV${f.invoiceSeries}-2026-0001 and so on.` : "Empty: this outlet's invoices continue the business's one series (INV-2026-…)."}
            {outlet?._count.documents ? " Fixed once the outlet has issued documents." : ""}
          </span>
        </label>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
        <Button disabled={!valid} loading={m.isPending} onClick={() => m.mutate()}>
          {outlet ? "Save" : "Add outlet"}
        </Button>
      </DialogFooter>
    </>
  );
}

function MembersPanel({ outlet, canManage }: { outlet: Outlet; canManage: boolean }) {
  const qc = useQueryClient();
  const users = useUsers();
  const rows = useQuery({ queryKey: ["outlets", outlet.id, "members"], queryFn: () => api.get<Array<Outlet["members"][number] & { user: UserLite }>>(`/outlets/${outlet.id}/members`) });
  const [userId, setUserId] = useState("");
  const [role, setRole] = useState<OutletRole>("STAFF");
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ["outlets"] });
    qc.invalidateQueries({ queryKey: ["users"] });
  };
  const add = useMutation({
    mutationFn: () => api.post(`/outlets/${outlet.id}/members`, { userId, role }),
    onSuccess: () => {
      refresh();
      toast.success(role === "MANAGER" ? "Manager assigned" : "Added to the team");
      setUserId("");
    },
    onError: (e) => toast.error(e),
  });
  const change = useMutation({
    mutationFn: ({ id, ...body }: { id: string; role?: OutletRole; isActive?: boolean }) => api.patch(`/outlets/${outlet.id}/members/${id}`, body),
    onSuccess: () => refresh(),
    onError: (e) => toast.error(e),
  });
  const remove = useMutation({
    mutationFn: (id: string) => api.del(`/outlets/${outlet.id}/members/${id}`),
    onSuccess: () => {
      refresh();
      toast.success("Removed from the outlet");
    },
    onError: (e) => toast.error(e),
  });
  const memberIds = new Set((rows.data ?? []).map((r) => r.user.id));
  const candidates = (users.data ?? []).filter((u) => u.active && !memberIds.has(u.id));
  return (
    <>
      <DialogHeader>
        <DialogTitle>{outlet.name}: manager & team</DialogTitle>
        <DialogDescription>People added here can work at this outlet only (unless their access is set to all outlets).</DialogDescription>
      </DialogHeader>
      <DialogPanel className="grid gap-4">
        {rows.isLoading ? (
          <Skeleton className="h-24" />
        ) : !rows.data?.length ? (
          <p className="text-sm text-muted-foreground">Nobody is assigned yet. Owners and admins with access to all outlets can still work here.</p>
        ) : (
          <ul className="grid gap-2">
            {rows.data.map((m) => (
              <li key={m.id} className="flex items-center gap-3 rounded-lg border px-3 py-2 text-sm">
                <UserCog className="size-4 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">{m.user.name}</div>
                  <div className="truncate text-xs text-muted-foreground">
                    {m.user.role.name}
                    {m.user.outletAccess === "ALL" ? " · sees all outlets" : ""}
                  </div>
                </div>
                {canManage ? (
                  <>
                    <Select value={m.role} onValueChange={(v) => change.mutate({ id: m.id, role: v as OutletRole })}>
                      <SelectTrigger size="sm" className="w-28" aria-label={`Role of ${m.user.name} at ${outlet.name}`}>
                        <SelectValue>{(v: string) => OUTLET_ROLE_LABEL[v as OutletRole]}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup>
                        <SelectItem value="MANAGER">Manager</SelectItem>
                        <SelectItem value="STAFF">Staff</SelectItem>
                      </SelectPopup>
                    </Select>
                    <Button size="xs" variant="ghost" onClick={() => remove.mutate(m.id)} aria-label={`Remove ${m.user.name}`}>
                      Remove
                    </Button>
                  </>
                ) : (
                  <Badge variant="outline">{OUTLET_ROLE_LABEL[m.role]}</Badge>
                )}
              </li>
            ))}
          </ul>
        )}
        {canManage && (
          <div className="grid gap-2 border-t pt-4">
            <span className="text-sm font-medium">Add someone</span>
            <div className="grid grid-cols-[1fr_7rem_auto] gap-2">
              <Select value={userId} onValueChange={(v) => setUserId((v as string) ?? "")}>
                <SelectTrigger aria-label="Person">
                  <SelectValue>{(v: string) => candidates.find((u) => u.id === v)?.name ?? "Choose a person"}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {candidates.length === 0 ? (
                    <SelectItem value="" disabled>
                      Everyone is already here
                    </SelectItem>
                  ) : (
                    candidates.map((u) => (
                      <SelectItem key={u.id} value={u.id}>
                        {u.name} <span className="text-muted-foreground">· {u.role.name}</span>
                      </SelectItem>
                    ))
                  )}
                </SelectPopup>
              </Select>
              <Select value={role} onValueChange={(v) => setRole(v as OutletRole)}>
                <SelectTrigger aria-label="Outlet role">
                  <SelectValue>{(v: string) => OUTLET_ROLE_LABEL[v as OutletRole]}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="MANAGER">Manager</SelectItem>
                  <SelectItem value="STAFF">Staff</SelectItem>
                </SelectPopup>
              </Select>
              <Button disabled={!userId} loading={add.isPending} onClick={() => add.mutate()}>
                Add
              </Button>
            </div>
            <p className="text-xs text-muted-foreground">
              New people are created in{" "}
              <Link href="/settings?section=users" className="underline underline-offset-2">
                Users & roles
              </Link>
              .
            </p>
          </div>
        )}
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button variant="ghost" />}>Done</DialogClose>
      </DialogFooter>
    </>
  );
}

function StatusForm({ outlet, onClose }: { outlet: Outlet; onClose: () => void }) {
  const qc = useQueryClient();
  const [reason, setReason] = useState("");
  const m = useMutation({
    mutationFn: () => api.patch(`/outlets/${outlet.id}/status`, { isActive: !outlet.isActive, reason: reason || null }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["outlets"] });
      qc.invalidateQueries({ queryKey: ["me"] });
      toast.success(outlet.isActive ? `${outlet.name} deactivated` : `${outlet.name} is active again`);
      onClose();
    },
    onError: (e) => toast.error(e),
  });
  return (
    <>
      <DialogHeader>
        <DialogTitle>{outlet.isActive ? `Deactivate ${outlet.name}?` : `Reactivate ${outlet.name}?`}</DialogTitle>
        <DialogDescription>
          {outlet.isActive
            ? "It stops taking new invoices, bills, stock movements and transfers. Its history, stock record and reports stay as they are, and dues on its invoices can still be collected."
            : "It can take new transactions again."}
        </DialogDescription>
      </DialogHeader>
      {outlet.isActive && (
        <DialogPanel>
          <label className="grid gap-1.5 text-sm font-medium">
            Reason (optional)
            <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Closed for renovation" />
          </label>
        </DialogPanel>
      )}
      <DialogFooter>
        <DialogClose render={<Button variant="ghost" />}>Cancel</DialogClose>
        <Button variant={outlet.isActive ? "destructive" : "default"} loading={m.isPending} onClick={() => m.mutate()}>
          {outlet.isActive ? "Deactivate" : "Reactivate"}
        </Button>
      </DialogFooter>
    </>
  );
}
