"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { checkGstin, GST_STATES } from "@organo/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetDescription, SheetFooter, SheetHeader, SheetPanel, SheetPopup, SheetTitle } from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { api, ApiClientError } from "@/lib/api";
import { useVendorCategories, type Vendor } from "@/lib/books";
import { toast } from "@/lib/toast";

type Form = Record<
  | "name"
  | "legalName"
  | "gstin"
  | "pan"
  | "stateCode"
  | "billingAddress"
  | "shippingAddress"
  | "contactPerson"
  | "phone"
  | "email"
  | "bankName"
  | "accountName"
  | "accountNumber"
  | "ifsc"
  | "upiId"
  | "creditDays"
  | "creditLimit"
  | "paymentTerms"
  | "notes"
  | "categoryId",
  string
>;

const fromVendor = (v?: Partial<Vendor> | null): Form => ({
  name: v?.name ?? "",
  legalName: v?.legalName ?? "",
  gstin: v?.gstin ?? "",
  pan: v?.pan ?? "",
  stateCode: v?.stateCode ?? "",
  billingAddress: v?.billingAddress ?? "",
  shippingAddress: v?.shippingAddress ?? "",
  contactPerson: v?.contactPerson ?? "",
  phone: v?.phone ?? "",
  email: v?.email ?? "",
  bankName: v?.bankName ?? "",
  accountName: v?.accountName ?? "",
  accountNumber: v?.accountNumber ?? "",
  ifsc: v?.ifsc ?? "",
  upiId: v?.upiId ?? "",
  creditDays: v?.creditDays != null ? String(v.creditDays) : "",
  creditLimit: v?.creditLimit ?? "",
  paymentTerms: v?.paymentTerms ?? "",
  notes: v?.notes ?? "",
  categoryId: v?.categoryId ?? "",
});

export function VendorFormSheet({
  open,
  onOpenChange,
  vendor,
  prefill,
  onSaved,
}: {
  open: boolean;
  onOpenChange: (o: boolean) => void;
  vendor?: Vendor | null;
  prefill?: Partial<Vendor> | null;
  onSaved?: (v: Vendor) => void;
}) {
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetPopup side="right" className="w-full max-w-xl">
        {open && <VendorForm key={vendor?.id ?? "new"} vendor={vendor} prefill={prefill} onDone={(v) => (onSaved?.(v), onOpenChange(false))} onCancel={() => onOpenChange(false)} />}
      </SheetPopup>
    </Sheet>
  );
}

function VendorForm({ vendor, prefill, onDone, onCancel }: { vendor?: Vendor | null; prefill?: Partial<Vendor> | null; onDone: (v: Vendor) => void; onCancel: () => void }) {
  const qc = useQueryClient();
  const { data: categories } = useVendorCategories();
  const [f, setF] = useState<Form>(() => fromVendor(vendor ?? prefill));
  const [errors, setErrors] = useState<Record<string, string[]>>({});
  const set = (k: keyof Form, v: string) => setF((p) => ({ ...p, [k]: v }));
  const gst = f.gstin.trim() ? checkGstin(f.gstin) : null;

  function onGstin(v: string) {
    const g = v.replace(/\s+/g, "").toUpperCase();
    const c = checkGstin(g);
    setF((p) => ({ ...p, gstin: g, ...(c.ok ? { stateCode: c.stateCode, pan: p.pan || c.pan } : {}) }));
  }

  const save = useMutation({
    mutationFn: () => {
      const body: Record<string, unknown> = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.trim() === "" ? null : v.trim()]));
      body.name = f.name.trim();
      body.creditDays = f.creditDays ? Number(f.creditDays) : null;
      return vendor ? api.patch<Vendor>(`/vendors/${vendor.id}`, body) : api.post<Vendor>("/vendors", body);
    },
    onSuccess: (v) => {
      qc.invalidateQueries({ queryKey: ["vendors"] });
      qc.invalidateQueries({ queryKey: ["vendor", v.id] });
      toast.success(vendor ? "Vendor saved" : `${v.name} added`);
      onDone(v);
    },
    onError: (e) => {
      if (e instanceof ApiClientError && e.errors) setErrors(e.errors);
      toast.error(e);
    },
  });

  const field = (k: keyof Form, label: string, props: React.ComponentProps<typeof Input> = {}) => (
    <label className="grid gap-1.5 text-sm font-medium">
      {label}
      <Input value={f[k]} onChange={(e) => set(k, e.target.value)} aria-invalid={!!errors[k] || undefined} {...props} />
      {errors[k] && <span className="text-xs font-normal text-destructive-foreground">{errors[k][0]}</span>}
    </label>
  );

  return (
    <>
      <SheetHeader>
        <SheetTitle>{vendor ? `Edit ${vendor.name}` : "New vendor"}</SheetTitle>
        <SheetDescription>Suppliers, contractors and transporters you buy from. Their balance comes from bills and payments, never typed in.</SheetDescription>
      </SheetHeader>
      <SheetPanel className="grid gap-5">
        <section className="grid gap-3">
          {field("name", "Name", { autoFocus: true, placeholder: "Green Nursery" })}
          <div className="grid gap-3 sm:grid-cols-2">
            {field("legalName", "Legal name")}
            <div className="grid gap-1.5 text-sm font-medium">
              Category
              <Select value={f.categoryId} onValueChange={(v) => set("categoryId", v as string)}>
                <SelectTrigger aria-label="Category">
                  <SelectValue>{(v: string) => categories?.find((c) => c.id === v)?.name ?? "Choose"}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {categories?.filter((c) => c.active).map((c) => (
                    <SelectItem key={c.id} value={c.id}>
                      {c.name}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          </div>
        </section>

        <section className="grid gap-3">
          <h4 className="text-sm font-semibold">Tax</h4>
          <div className="grid gap-3 sm:grid-cols-[1fr_9rem]">
            <label className="grid gap-1.5 text-sm font-medium">
              GSTIN
              <Input value={f.gstin} onChange={(e) => onGstin(e.target.value)} className="tabular uppercase" placeholder="06AABCG1234K1Z5" aria-invalid={(gst && !gst.ok) || !!errors.gstin || undefined} />
              {gst && <span className={`text-xs font-normal ${gst.ok ? "text-muted-foreground" : "text-destructive-foreground"}`}>{gst.ok ? `Valid · ${GST_STATES[gst.stateCode]}` : gst.reason}</span>}
            </label>
            {field("pan", "PAN", { className: "tabular uppercase" })}
          </div>
          <div className="grid gap-1.5 text-sm font-medium">
            State
            <Select value={f.stateCode} onValueChange={(v) => set("stateCode", v as string)}>
              <SelectTrigger aria-label="State">
                <SelectValue>{(v: string) => (v ? `${v} · ${GST_STATES[v]}` : "Not set (treated as your own state)")}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                {Object.entries(GST_STATES).map(([code, name]) => (
                  <SelectItem key={code} value={code}>
                    {code} · {name}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <span className="text-xs font-normal text-muted-foreground">Decides CGST + SGST (same state) or IGST (another state) on their bills.</span>
          </div>
        </section>

        <section className="grid gap-3">
          <h4 className="text-sm font-semibold">Contact</h4>
          <div className="grid gap-3 sm:grid-cols-2">
            {field("contactPerson", "Contact person")}
            {field("phone", "Phone", { inputMode: "tel" })}
          </div>
          {field("email", "Email", { type: "email" })}
          <label className="grid gap-1.5 text-sm font-medium">
            Billing address
            <Textarea value={f.billingAddress} onChange={(e) => set("billingAddress", e.target.value)} rows={2} className="font-normal" />
          </label>
        </section>

        <section className="grid gap-3">
          <h4 className="text-sm font-semibold">Terms</h4>
          <div className="grid gap-3 sm:grid-cols-2">
            {field("creditDays", "Credit period (days)", { inputMode: "numeric", placeholder: "15" })}
            {field("creditLimit", "Credit limit", { inputMode: "decimal", className: "tabular" })}
          </div>
          {field("paymentTerms", "Payment terms", { placeholder: "50% advance, rest on delivery" })}
        </section>

        <section className="grid gap-3">
          <h4 className="text-sm font-semibold">Paying them</h4>
          <div className="grid gap-3 sm:grid-cols-2">
            {field("bankName", "Bank")}
            {field("accountName", "Account name")}
            {field("accountNumber", "Account number", { className: "tabular" })}
            {field("ifsc", "IFSC", { className: "tabular uppercase" })}
          </div>
          {field("upiId", "UPI ID")}
        </section>

        <label className="grid gap-1.5 text-sm font-medium">
          Notes
          <Textarea value={f.notes} onChange={(e) => set("notes", e.target.value)} rows={3} className="font-normal" />
        </label>
      </SheetPanel>
      <SheetFooter>
        <Button variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button disabled={!f.name.trim() || (gst !== null && !gst.ok)} loading={save.isPending} onClick={() => save.mutate()}>
          {vendor ? "Save vendor" : "Add vendor"}
        </Button>
      </SheetFooter>
    </>
  );
}
