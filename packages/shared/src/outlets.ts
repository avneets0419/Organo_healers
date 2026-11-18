import { z } from "zod";
import { decimalString, optionalText } from "./schemas";
import { GST_STATES } from "./gst";

// One legal business, several outlets. Identity (legal name, GSTIN, PAN) belongs
// to the organisation; an outlet has a display name, an address and contacts.

export const OUTLET_ROLES = ["MANAGER", "STAFF"] as const;
export type OutletRole = (typeof OUTLET_ROLES)[number];
export const OUTLET_ROLE_LABEL: Record<OutletRole, string> = { MANAGER: "Manager", STAFF: "Staff" };

export const OUTLET_ACCESS = ["ALL", "ASSIGNED"] as const;
export type OutletAccess = (typeof OUTLET_ACCESS)[number];
export const OUTLET_ACCESS_LABEL: Record<OutletAccess, string> = { ALL: "All outlets", ASSIGNED: "Assigned outlets only" };

export const TRANSFER_STATUSES = ["PENDING", "APPROVED", "DISPATCHED", "RECEIVED", "CANCELLED"] as const;
export type TransferStatus = (typeof TRANSFER_STATUSES)[number];
export const TRANSFER_STATUS_LABEL: Record<TransferStatus, string> = {
  PENDING: "Waiting for approval",
  APPROVED: "Approved",
  DISPATCHED: "In transit",
  RECEIVED: "Received",
  CANCELLED: "Cancelled",
};

/** Allowed status changes. Everything else is refused, so nothing is dispatched or received twice. */
export const TRANSFER_TRANSITIONS: Record<TransferStatus, TransferStatus[]> = {
  PENDING: ["APPROVED", "CANCELLED"],
  APPROVED: ["DISPATCHED", "CANCELLED"],
  DISPATCHED: ["RECEIVED", "CANCELLED"],
  RECEIVED: [],
  CANCELLED: [],
};
export const canTransition = (from: TransferStatus, to: TransferStatus) => TRANSFER_TRANSITIONS[from].includes(to);

const code = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9-]{0,9}$/, "Letters, digits and dashes, up to 10 characters");

/** Own invoice series: short, because a GST invoice number may be at most 16 characters. */
const series = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9]{1,4}$/, "Up to 4 letters or digits")
  .nullish()
  .or(z.literal("").transform(() => null));

const stateCode = z
  .string()
  .trim()
  .refine((v) => v in GST_STATES, "Choose a state")
  .nullish()
  .or(z.literal("").transform(() => null));

export const outletInput = z.object({
  name: z.string().trim().min(1, "Give the outlet a name").max(120),
  code,
  address: optionalText(300),
  city: optionalText(80),
  stateCode,
  pincode: z
    .string()
    .trim()
    .regex(/^\d{6}$/, "6-digit PIN code")
    .nullish()
    .or(z.literal("").transform(() => null)),
  phone: optionalText(20),
  email: z.email().nullish().or(z.literal("").transform(() => null)),
  invoiceSeries: series,
  /** Optional: make this user the outlet's manager in the same step. */
  managerUserId: z.string().min(1).nullish(),
});
export type OutletInput = z.input<typeof outletInput>;
export const outletUpdateInput = outletInput.omit({ managerUserId: true }).partial();
export const outletStatusInput = z.object({ isActive: z.boolean(), reason: optionalText(300) });

export const outletMemberInput = z.object({
  userId: z.string().min(1, "Choose a person"),
  role: z.enum(OUTLET_ROLES).default("STAFF"),
});
export const outletMemberUpdateInput = z.object({ role: z.enum(OUTLET_ROLES).optional(), isActive: z.boolean().optional() });

export const organizationInput = z.object({
  businessName: z.string().trim().min(1).max(160).optional(),
  legalName: optionalText(200),
  gstNumber: optionalText(15),
  pan: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z]{5}[0-9]{4}[A-Z]$/, "PAN looks like ABCDE1234F")
    .nullish()
    .or(z.literal("").transform(() => null)),
  email: z.email().nullish().or(z.literal("").transform(() => null)),
  phone: optionalText(20),
});

export const transferInput = z
  .object({
    fromOutletId: z.string().min(1, "Choose where the stock comes from"),
    toOutletId: z.string().min(1, "Choose where the stock goes"),
    notes: optionalText(500),
    items: z
      .array(
        z.object({
          productId: z.string().min(1),
          quantity: decimalString({ maxDp: 3 }).refine((v) => Number(v) > 0, "More than zero"),
        }),
      )
      .min(1, "Add at least one product")
      .max(200),
  })
  .refine((t) => t.fromOutletId !== t.toOutletId, { message: "Choose two different outlets", path: ["toOutletId"] })
  .refine((t) => new Set(t.items.map((i) => i.productId)).size === t.items.length, { message: "Each product once per transfer", path: ["items"] });

export const transferListQuery = z.object({
  status: z.enum(TRANSFER_STATUSES).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(25),
});

export const transferCancelInput = z.object({ reason: z.string().trim().min(3, "Say why").max(300) });
