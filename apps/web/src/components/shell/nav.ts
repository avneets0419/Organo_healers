import {
  ArrowLeftRight,
  CalendarCheck,
  ClipboardList,
  HardHat,
  HandCoins,
  NotebookTabs,
  UserRoundCog,
  BarChart3,
  BookOpen,
  BookText,
  FileBarChart,
  Gauge,
  Landmark,
  ListTree,
  ReceiptText,
  Repeat,
  Scale,
  ScanLine,
  Truck,
  Wallet,
  FileCheck2,
  FileClock,
  LayoutDashboard,
  type LucideIcon,
  Package,
  PhoneCall,
  Settings,
  ShoppingBag,
  Users,
} from "lucide-react";

export interface NavItem {
  href: string;
  label: string;
  icon: LucideIcon;
  shortcut?: string;
  /** Hidden unless the signed-in user has this permission. */
  permission?: string;
}

export interface NavSection {
  label?: string;
  items: NavItem[];
}

export const NAV: NavSection[] = [
  {
    items: [
      { href: "/dashboard", label: "Overview", icon: LayoutDashboard },
      { href: "/pos", label: "POS", icon: ShoppingBag },
    ],
  },
  {
    label: "Sell",
    items: [
      { href: "/invoices", label: "Invoices", icon: FileCheck2 },
      { href: "/proformas", label: "Proformas", icon: FileClock },
      { href: "/customers", label: "Customers", icon: Users },
      { href: "/followups", label: "Follow-ups", icon: PhoneCall },
    ],
  },
  {
    label: "Buy",
    items: [
      { href: "/vendors", label: "Vendors", icon: Truck, permission: "vendors:read" },
      { href: "/purchases", label: "Purchase bills", icon: ReceiptText, permission: "purchases:read" },
      { href: "/purchases/scan", label: "Scan invoice", icon: ScanLine, permission: "ocr:upload" },
      { href: "/expenses", label: "Expenses", icon: Wallet, permission: "purchases:read" },
    ],
  },
  {
    label: "Money",
    items: [
      { href: "/payments", label: "Payments & receipts", icon: ArrowLeftRight, permission: "payments:write" },
      { href: "/banking", label: "Bank & cash", icon: Landmark, permission: "banking:read" },
    ],
  },
  {
    label: "Labour Management",
    items: [
      { href: "/labour", label: "Labour overview", icon: HardHat, permission: "labour:read" },
      { href: "/labour/workers", label: "Workers", icon: UserRoundCog, permission: "labour:read" },
      { href: "/labour/attendance", label: "Daily attendance", icon: CalendarCheck, permission: "labour:read" },
      { href: "/labour/jobs", label: "Occasional jobs", icon: ClipboardList, permission: "labour:read" },
      { href: "/labour/payroll", label: "Wage register", icon: NotebookTabs, permission: "labour:read" },
      { href: "/labour/payments", label: "Labour payments", icon: HandCoins, permission: "labour:read" },
      { href: "/labour/reports", label: "Labour reports", icon: FileBarChart, permission: "labour:read" },
    ],
  },
  {
    label: "Accounts",
    items: [
      { href: "/accounting", label: "Accounting", icon: Gauge, permission: "accounting:read" },
      { href: "/accounting/reports", label: "Financial reports", icon: FileBarChart, permission: "reports:read" },
      { href: "/accounting/ledger", label: "Ledgers", icon: BookOpen, permission: "accounting:read" },
      { href: "/accounting/journals", label: "Journals", icon: BookText, permission: "accounting:read" },
      { href: "/accounting/accounts", label: "Chart of accounts", icon: ListTree, permission: "accounting:read" },
      { href: "/accounting/trial-balance", label: "Trial balance", icon: Scale, permission: "accounting:read" },
    ],
  },
  {
    label: "Operations",
    items: [
      { href: "/inventory", label: "Inventory", icon: Package },
      { href: "/inventory/transfers", label: "Stock transfers", icon: Repeat, permission: "inventory:read" },
      { href: "/reports", label: "Sales reports", icon: BarChart3 },
      { href: "/settings", label: "Settings", icon: Settings },
    ],
  },
];

/** Most specific match wins: /purchases/scan highlights "Scan invoice", not "Purchase bills". */
export function activeNavHref(pathname: string): string | null {
  let best: string | null = null;
  for (const s of NAV) for (const i of s.items) if ((pathname === i.href || pathname.startsWith(i.href + "/")) && (!best || i.href.length > best.length)) best = i.href;
  return best;
}

export function titleForPath(pathname: string): string {
  const href = activeNavHref(pathname);
  for (const s of NAV) for (const i of s.items) if (i.href === href) return i.label;
  return "Organo Healers";
}
