"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Search, Wand2 } from "lucide-react";
import { useMemo, useState } from "react";
import { ACCOUNT_NATURE_LABEL, D, dec, formatINR, isDebitNature, type AccountNature } from "@organo/shared";
import { ErrorState } from "@/components/common/error-state";
import { PageBody, PageHeader } from "@/components/common/page-header";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsPanel, TabsTab } from "@/components/ui/tabs";
import { useCan } from "@/hooks/use-me";
import { api, errorMessage } from "@/lib/api";
import { fmtDate } from "@/lib/format";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";

interface OpeningData {
  booksFrom: string;
  openingDate: string;
  totals: { debit: string; credit: string; difference: string };
  accounts: Array<{ id: string; code: string; name: string; group: string; nature: AccountNature; kind: string; active: boolean; amount: string; suggested: string | null; outlet: { id: string; name: string; code: string } | null }>;
  /** Opening stock, one figure per outlet. */
  stock: Array<{ id: string; name: string; code: string; isActive: boolean; amount: string; suggested: string }>;
  customers: Array<{ id: string; name: string; companyName: string | null; amount: string; suggested: string | null }>;
  vendors: Array<{ id: string; name: string; gstin: string | null; amount: string; suggested: string | null }>;
}

type Kind = "account" | "customer" | "vendor" | "stock";
const key = (k: Kind, id: string) => `${k}:${id}`;
const AMOUNT = /^-?\d*\.?\d{0,2}$/;

/**
 * Values are entered the way people think of them: positive amounts. The side
 * (debit/credit) comes from the row: assets and what customers owe are debits;
 * liabilities, capital and what we owe vendors are credits.
 */
function naturalSign(kind: Kind, nature?: AccountNature) {
  if (kind === "customer") return 1;
  if (kind === "vendor") return -1;
  if (kind === "stock") return 1;
  return isDebitNature(nature!) ? 1 : -1;
}

export function OpeningBalances() {
  const qc = useQueryClient();
  const canPost = useCan("accounting:post");
  const q = useQuery({ queryKey: ["accounting", "opening"], queryFn: () => api.get<OpeningData>("/accounting/opening-balances") });
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [filter, setFilter] = useState("");
  const d = q.data;

  const shown = (k: Kind, id: string, stored: string, nature?: AccountNature) => {
    const e = edits[key(k, id)];
    if (e !== undefined) return e;
    const v = dec(stored).times(naturalSign(k, nature));
    return v.isZero() ? "" : v.toFixed(2);
  };
  const signedOf = (k: Kind, id: string, stored: string, nature?: AccountNature) => {
    const v = edits[key(k, id)];
    if (v === undefined) return dec(stored);
    return dec(v || "0").times(naturalSign(k, nature));
  };

  const totals = useMemo(() => {
    if (!d) return null;
    let debit = new D(0);
    let credit = new D(0);
    const add = (v: InstanceType<typeof D>) => (v.isPositive() ? (debit = debit.plus(v)) : (credit = credit.plus(v.abs())));
    d.accounts.forEach((a) => add(signedOf("account", a.id, a.amount, a.nature)));
    d.stock.forEach((o) => add(signedOf("stock", o.id, o.amount)));
    d.customers.forEach((c) => add(signedOf("customer", c.id, c.amount)));
    d.vendors.forEach((v) => add(signedOf("vendor", v.id, v.amount)));
    return { debit, credit, difference: debit.minus(credit) };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [d, edits]);

  const changed = useMemo(() => {
    if (!d) return [];
    const out: Array<{ kind: Kind; id: string; amount: string }> = [];
    for (const [k, v] of Object.entries(edits)) {
      const [kind, id] = k.split(":") as [Kind, string];
      const nature = kind === "account" ? d.accounts.find((a) => a.id === id)?.nature : undefined;
      out.push({ kind, id, amount: dec(v || "0").times(naturalSign(kind, nature)).toFixed(2) });
    }
    return out;
  }, [d, edits]);

  const save = useMutation({
    mutationFn: () => api.put<{ changed: number }>("/accounting/opening-balances", { items: changed }),
    onSuccess: (r) => {
      qc.invalidateQueries({ queryKey: ["accounting"] });
      qc.invalidateQueries({ queryKey: ["banking"] });
      setEdits({});
      toast.success(r.changed ? `${r.changed} opening balance${r.changed === 1 ? "" : "s"} posted` : "Nothing changed");
    },
    onError: (e) => toast.error("Not saved", errorMessage(e)),
  });

  if (q.error) return <PageBody><ErrorState error={q.error} onRetry={() => q.refetch()} /></PageBody>;
  if (!d || !totals) return <PageBody className="grid gap-3"><Skeleton className="h-8 w-64" /><Skeleton className="h-96" /></PageBody>;

  const f = filter.trim().toLowerCase();
  const input = (kind: Kind, id: string, stored: string, nature?: AccountNature) => (
    <Input
      size="sm"
      nativeInput
      inputMode="decimal"
      value={shown(kind, id, stored, nature)}
      onChange={(e) => AMOUNT.test(e.target.value) && setEdits({ ...edits, [key(kind, id)]: e.target.value })}
      placeholder="0.00"
      disabled={!canPost}
      className={cn("w-36 text-right tabular", edits[key(kind, id)] !== undefined && "border-primary")}
      aria-label="Opening amount"
    />
  );
  const suggestions = d.customers.filter((c) => c.suggested && !dec(c.suggested).isZero() && dec(c.amount).isZero() && edits[key("customer", c.id)] === undefined);

  return (
    <PageBody className="max-w-[1000px]">
      <PageHeader
        title="Opening balances"
        description={`What the business owned and owed when the books start on ${fmtDate(d.booksFrom)}. Entered as of ${fmtDate(d.openingDate)}. Each one can be corrected later.`}
      />
      <dl className="mt-5 grid grid-cols-3 gap-x-6 rounded-xl border bg-card p-4">
        <div>
          <dt className="text-xs text-muted-foreground">Owned and owed to you (debits)</dt>
          <dd className="mt-0.5 text-base font-medium tabular">{formatINR(totals.debit.toFixed(2), { alwaysPaise: true })}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Owed by you (credits)</dt>
          <dd className="mt-0.5 text-base font-medium tabular">{formatINR(totals.credit.toFixed(2), { alwaysPaise: true })}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Difference: owner&apos;s capital</dt>
          <dd className="mt-0.5 text-lg font-semibold tabular">{formatINR(totals.difference.toFixed(2), { alwaysPaise: true })}</dd>
        </div>
      </dl>
      <p className="mt-2 text-xs text-muted-foreground">The difference is posted to Opening Balance Adjustment. Once everything is in, it equals what the owner has put into the business.</p>

      <div className="mt-5 flex flex-wrap items-center gap-2">
        <InputGroup className="w-full sm:w-72">
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
          <InputGroupInput value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Find an account, customer or vendor" aria-label="Filter" />
        </InputGroup>
        <div className="ml-auto flex items-center gap-2">
          {changed.length > 0 && <span className="text-sm text-muted-foreground">{changed.length} unsaved</span>}
          {changed.length > 0 && (
            <Button variant="ghost" size="sm" onClick={() => setEdits({})}>
              Discard
            </Button>
          )}
          {canPost && (
            <Button size="sm" disabled={!changed.length} loading={save.isPending} onClick={() => save.mutate()}>
              Post opening balances
            </Button>
          )}
        </div>
      </div>

      <Tabs defaultValue="accounts" className="mt-4">
        <TabsList variant="underline" className="w-full justify-start overflow-x-auto border-b *:data-[slot=tabs-tab]:grow-0 *:data-[slot=tabs-tab]:px-3">
          <TabsTab value="accounts">Bank, cash & others</TabsTab>
          <TabsTab value="stock">Stock by outlet</TabsTab>
          <TabsTab value="customers">Customers ({d.customers.length})</TabsTab>
          <TabsTab value="vendors">Vendors ({d.vendors.length})</TabsTab>
        </TabsList>
        <TabsPanel value="accounts" className="pt-4">
          {(["ASSET", "LIABILITY", "EQUITY"] as AccountNature[]).map((nature) => {
            const rows = d.accounts.filter((a) => a.nature === nature && (a.active || !dec(a.amount).isZero()) && (!f || a.name.toLowerCase().includes(f) || a.code.includes(f)));
            if (!rows.length) return null;
            return (
              <section key={nature} className="mb-5">
                <h3 className="text-sm font-semibold">
                  {ACCOUNT_NATURE_LABEL[nature]} <span className="font-normal text-muted-foreground">({isDebitNature(nature) ? "what you have" : "what you owe or put in"})</span>
                </h3>
                <ul className="mt-2 grid divide-y rounded-lg border bg-card">
                  {rows.map((a) => (
                    <li key={a.id} className="flex items-center justify-between gap-3 px-3 py-2">
                      <div className="min-w-0 text-sm">
                        <span className="text-muted-foreground tabular">{a.code}</span> {a.name}
                        <div className="text-xs text-muted-foreground">
                          {a.group}
                          {a.outlet ? ` · ${a.outlet.name}` : ""}
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        {a.suggested && !dec(a.suggested).isZero() && shown("account", a.id, a.amount, a.nature) === "" && (
                          <Button size="xs" variant="ghost" onClick={() => setEdits({ ...edits, [key("account", a.id)]: a.suggested! })}>
                            Use {formatINR(a.suggested)} (stock × cost)
                          </Button>
                        )}
                        {input("account", a.id, a.amount, a.nature)}
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
          <p className="text-xs text-muted-foreground">Income and expense accounts start at zero; this year&apos;s figures before the start date aren&apos;t brought in.</p>
        </TabsPanel>
        <TabsPanel value="stock" className="pt-4">
          <p className="mb-3 text-sm text-muted-foreground">
            Each outlet&apos;s stock is valued on its own (quantity on hand × cost). Customers, vendors and shared accounts stay at business level, so nothing is counted twice when outlets are added up.
          </p>
          <ul className="grid divide-y rounded-lg border bg-card">
            {d.stock
              .filter((o) => o.isActive || !dec(o.amount).isZero())
              .map((o) => (
                <li key={o.id} className="flex items-center justify-between gap-3 px-3 py-2">
                  <div className="min-w-0 text-sm">
                    {o.name} <span className="text-xs text-muted-foreground tabular">{o.code}</span>
                    <div className="text-xs text-muted-foreground">Closing stock on {fmtDate(d.openingDate)}</div>
                  </div>
                  <div className="flex items-center gap-2">
                    {!dec(o.suggested).isZero() && shown("stock", o.id, o.amount) === "" && canPost && (
                      <Button size="xs" variant="ghost" onClick={() => setEdits({ ...edits, [key("stock", o.id)]: o.suggested })}>
                        Use {formatINR(o.suggested)} (stock × cost)
                      </Button>
                    )}
                    {input("stock", o.id, o.amount)}
                  </div>
                </li>
              ))}
          </ul>
        </TabsPanel>
        <TabsPanel value="customers" className="pt-4">
          {suggestions.length > 0 && canPost && (
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-lg bg-muted px-3 py-2 text-sm">
              <span>
                {suggestions.length} customer{suggestions.length === 1 ? "" : "s"} still owed money on {fmtDate(d.openingDate)} from invoices before the books start.
              </span>
              <Button size="sm" variant="outline" onClick={() => setEdits({ ...edits, ...Object.fromEntries(suggestions.map((c) => [key("customer", c.id), dec(c.suggested!).toFixed(2)])) })}>
                <Wand2 /> Fill them in
              </Button>
            </div>
          )}
          <ul className="grid divide-y rounded-lg border bg-card">
            {d.customers
              .filter((c) => !f || c.name.toLowerCase().includes(f))
              .map((c) => (
                <li key={c.id} className="flex items-center justify-between gap-3 px-3 py-2">
                  <div className="min-w-0 text-sm">
                    {c.name}
                    {c.suggested && !dec(c.suggested).isZero() && <div className="text-xs text-muted-foreground">Unpaid invoices before the start: {formatINR(c.suggested)}</div>}
                  </div>
                  {input("customer", c.id, c.amount)}
                </li>
              ))}
          </ul>
          <p className="mt-2 text-xs text-muted-foreground">Amounts they owe you. Enter a negative amount for an advance they had paid.</p>
        </TabsPanel>
        <TabsPanel value="vendors" className="pt-4">
          <ul className="grid divide-y rounded-lg border bg-card">
            {d.vendors
              .filter((v) => !f || v.name.toLowerCase().includes(f))
              .map((v) => (
                <li key={v.id} className="flex items-center justify-between gap-3 px-3 py-2">
                  <div className="min-w-0 text-sm">
                    {v.name}
                    {v.gstin && <span className="ml-2 text-xs text-muted-foreground tabular">{v.gstin}</span>}
                  </div>
                  {input("vendor", v.id, v.amount)}
                </li>
              ))}
            {d.vendors.length === 0 && <li className="px-3 py-6 text-center text-sm text-muted-foreground">Add vendors first; their opening balances appear here.</li>}
          </ul>
          <p className="mt-2 text-xs text-muted-foreground">Amounts you owe them. Enter a negative amount for an advance you had paid.</p>
        </TabsPanel>
      </Tabs>
    </PageBody>
  );
}
