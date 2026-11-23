"use client";

import { useQuery } from "@tanstack/react-query";
import type { OutletRole, TransferStatus } from "@organo/shared";
import { api } from "./api";

export interface OutletMemberRow {
  id: string;
  role: OutletRole;
  isActive: boolean;
  user: { id: string; name: string; email: string; active: boolean; role: { key: string; name: string } };
}

export interface Outlet {
  id: string;
  code: string;
  name: string;
  address: string | null;
  city: string | null;
  state: string | null;
  stateCode: string | null;
  pincode: string | null;
  phone: string | null;
  email: string | null;
  invoiceSeries: string | null;
  isActive: boolean;
  createdAt: string;
  members: OutletMemberRow[];
  accounts: Array<{ id: string; code: string; name: string; kind: "CASH" | "BANK"; active: boolean }>;
  _count: { documents: number; bills: number; stocks: number };
}

export function useOutlets() {
  return useQuery({ queryKey: ["outlets"], queryFn: () => api.get<Outlet[]>("/outlets"), staleTime: 60_000 });
}

export interface TransferRow {
  id: string;
  number: string;
  status: TransferStatus;
  notes: string | null;
  fromOutlet: { id: string; name: string; code: string; isActive: boolean };
  toOutlet: { id: string; name: string; code: string; isActive: boolean };
  items: Array<{ id: string; quantity: string; product: { id: string; name: string; sku: string; unit: string } }>;
  createdBy: { name: string } | null;
  approvedBy: { name: string } | null;
  dispatchedBy: { name: string } | null;
  receivedBy: { name: string } | null;
  cancelledBy: { name: string } | null;
  createdAt: string;
  approvedAt: string | null;
  dispatchedAt: string | null;
  receivedAt: string | null;
  cancelledAt: string | null;
  cancelReason: string | null;
}

export const outletAddress = (o: Pick<Outlet, "address" | "city" | "pincode">) => [o.address, [o.city, o.pincode].filter(Boolean).join(" ")].filter(Boolean).join(", ");
