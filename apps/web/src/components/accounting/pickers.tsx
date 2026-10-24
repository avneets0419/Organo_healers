"use client";

import { useQuery } from "@tanstack/react-query";
import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ACCOUNT_KIND_LABEL } from "@organo/shared";
import { Combobox, ComboboxEmpty, ComboboxInput, ComboboxItem, ComboboxList, ComboboxPopup } from "@/components/ui/combobox";
import { useDebounce } from "@/hooks/use-debounce";
import type { Account } from "@/lib/accounting";
import { api } from "@/lib/api";

/**
 * Search results arrive after typing, so the combobox's own auto-highlight has
 * already run on an empty list. Enter then picks the first result, as people expect.
 */
function useEnterPicksFirst<T>(items: T[], ready: boolean, pick: (item: T) => void) {
  const highlighted = useRef<T | undefined>(undefined);
  return {
    onItemHighlighted: (v: T | undefined) => {
      highlighted.current = v;
    },
    onKeyDown: (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.key !== "Enter" || highlighted.current !== undefined || !ready || !items[0]) return;
      e.preventDefault();
      pick(items[0]);
    },
  };
}

const accountLabel = (a: Account) => `${a.code} · ${a.name}`;

/** Searchable account picker (by code or name). Inactive accounts are hidden unless already chosen. */
export function AccountPicker({
  accounts,
  value,
  onChange,
  filter,
  placeholder = "Account",
  ariaLabel = "Account",
  invalid,
}: {
  accounts: Account[];
  value: string | null;
  onChange: (id: string | null) => void;
  filter?: (a: Account) => boolean;
  placeholder?: string;
  ariaLabel?: string;
  invalid?: boolean;
}) {
  const items = useMemo(() => accounts.filter((a) => (a.active || a.id === value) && (!filter || filter(a))), [accounts, value, filter]);
  const selected = items.find((a) => a.id === value) ?? null;
  return (
    <Combobox<Account>
      items={items}
      autoHighlight
      value={selected}
      onValueChange={(a) => onChange(a?.id ?? null)}
      itemToStringLabel={accountLabel}
      isItemEqualToValue={(a, b) => a.id === b.id}
    >
      <ComboboxInput size="sm" placeholder={placeholder} aria-label={ariaLabel} aria-invalid={invalid || undefined} />
      <ComboboxPopup className="min-w-80">
        <ComboboxEmpty>No account matches</ComboboxEmpty>
        <ComboboxList>
          {(a: Account) => (
            <ComboboxItem key={a.id} value={a}>
              <span className="flex items-baseline justify-between gap-3">
                <span className="truncate">
                  <span className="text-muted-foreground tabular-nums">{a.code}</span> {a.name}
                </span>
                {a.kind !== "GENERAL" && <span className="shrink-0 text-xs text-muted-foreground">{ACCOUNT_KIND_LABEL[a.kind]}</span>}
              </span>
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}

interface CustomerOption {
  id: string;
  name: string;
  companyName?: string | null;
  phone?: string | null;
}

/** Customer search for receivable lines, using the CRM's lookup. */
export function CustomerPicker({
  value,
  onChange,
  invalid,
}: {
  value: CustomerOption | null;
  onChange: (c: CustomerOption | null) => void;
  invalid?: boolean;
}) {
  const [input, setInput] = useState("");
  const q = useDebounce(input.trim(), 200);
  const { data, isFetching } = useQuery({
    queryKey: ["customer-lookup", q],
    queryFn: () => api.get<CustomerOption[]>("/customers/lookup", { q }),
    enabled: q.length > 0,
  });
  const items = useMemo(() => {
    const list = data ?? [];
    return value && !list.some((c) => c.id === value.id) ? [value, ...list] : list;
  }, [data, value]);

  const enter = useEnterPicksFirst(items, q === input.trim() && !isFetching, (v) => onChange(v));
  return (
    <Combobox<CustomerOption>
      items={items}
      autoHighlight
      filter={null}
      value={value}
      onValueChange={(c) => onChange(c ?? null)}
      onInputValueChange={(v) => setInput(v)}
      itemToStringLabel={(c) => c.name}
      isItemEqualToValue={(a, b) => a.id === b.id}
      onItemHighlighted={enter.onItemHighlighted}
    >
      <ComboboxInput size="sm" placeholder="Customer" aria-label="Customer" aria-invalid={invalid || undefined} showTrigger={false} onKeyDown={enter.onKeyDown} />
      <ComboboxPopup className="min-w-64">
        <ComboboxEmpty>{q ? "No customer matches" : "Type a name or phone"}</ComboboxEmpty>
        <ComboboxList>
          {(c: CustomerOption) => (
            <ComboboxItem key={c.id} value={c}>
              <span className="block truncate">{c.name}</span>
              {c.companyName && <span className="block truncate text-xs text-muted-foreground">{c.companyName}</span>}
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}

export type { CustomerOption };

interface VendorOption {
  id: string;
  name: string;
  gstin?: string | null;
  stateCode?: string | null;
  creditDays?: number | null;
}

/** Vendor search by name or GSTIN. */
export function VendorPicker({ value, onChange, invalid, placeholder = "Vendor" }: { value: VendorOption | null; onChange: (v: VendorOption | null) => void; invalid?: boolean; placeholder?: string }) {
  const [input, setInput] = useState("");
  const q = useDebounce(input.trim(), 200);
  const { data, isFetching } = useQuery({ queryKey: ["vendor-lookup", q], queryFn: () => api.get<VendorOption[]>("/vendors/lookup", { q }), enabled: q.length > 0 });
  const items = useMemo(() => {
    const list = data ?? [];
    return value && !list.some((c) => c.id === value.id) ? [value, ...list] : list;
  }, [data, value]);
  const enter = useEnterPicksFirst(items, q === input.trim() && !isFetching, (v) => onChange(v));
  return (
    <Combobox<VendorOption>
      items={items}
      autoHighlight
      filter={null}
      value={value}
      onValueChange={(v) => onChange(v ?? null)}
      onInputValueChange={(v) => setInput(v)}
      itemToStringLabel={(v) => v.name}
      isItemEqualToValue={(a, b) => a.id === b.id}
      onItemHighlighted={enter.onItemHighlighted}
    >
      <ComboboxInput size="sm" placeholder={placeholder} aria-label="Vendor" aria-invalid={invalid || undefined} showTrigger={false} onKeyDown={enter.onKeyDown} />
      <ComboboxPopup className="min-w-64">
        <ComboboxEmpty>{q ? "No vendor matches" : "Type a name or GSTIN"}</ComboboxEmpty>
        <ComboboxList>
          {(v: VendorOption) => (
            <ComboboxItem key={v.id} value={v}>
              <span className="block truncate">{v.name}</span>
              {v.gstin && <span className="block truncate text-xs text-muted-foreground tabular">{v.gstin}</span>}
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}

export type { VendorOption };

interface ProductOption {
  id: string;
  name: string;
  sku: string;
  unit: string;
  hsnCode: string | null;
  taxRate: string;
  costPrice: string | null;
  trackStock: boolean;
}

/** Catalog product search for purchase lines. */
export function ProductPicker({ value, onChange, placeholder = "Product" }: { value: ProductOption | null; onChange: (p: ProductOption | null) => void; placeholder?: string }) {
  const [input, setInput] = useState("");
  const q = useDebounce(input.trim(), 200);
  const { data, isFetching } = useQuery({
    queryKey: ["product-lookup", q],
    queryFn: () => api.page<ProductOption>("/products", { q, pageSize: 12, active: "true" }),
    enabled: q.length > 0,
  });
  const items = useMemo(() => {
    const list = data?.data ?? [];
    return value && !list.some((p) => p.id === value.id) ? [value, ...list] : list;
  }, [data, value]);
  const enter = useEnterPicksFirst(items, q === input.trim() && !isFetching, (v) => onChange(v));
  return (
    <Combobox<ProductOption>
      items={items}
      autoHighlight
      filter={null}
      value={value}
      onValueChange={(p) => onChange(p ?? null)}
      onInputValueChange={(v) => setInput(v)}
      itemToStringLabel={(p) => p.name}
      isItemEqualToValue={(a, b) => a.id === b.id}
      onItemHighlighted={enter.onItemHighlighted}
    >
      <ComboboxInput size="sm" placeholder={placeholder} aria-label="Product" showTrigger={false} onKeyDown={enter.onKeyDown} />
      <ComboboxPopup className="min-w-72">
        <ComboboxEmpty>{q ? "No product matches" : "Type a name or SKU"}</ComboboxEmpty>
        <ComboboxList>
          {(p: ProductOption) => (
            <ComboboxItem key={p.id} value={p}>
              <span className="block truncate">{p.name}</span>
              <span className="block truncate text-xs text-muted-foreground tabular">{p.sku}</span>
            </ComboboxItem>
          )}
        </ComboboxList>
      </ComboboxPopup>
    </Combobox>
  );
}

export type { ProductOption };
