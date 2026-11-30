import type { Router } from "express";
import { accountingRouter } from "./modules/accounting/accounting.routes";
import { openingRouter } from "./modules/accounting/opening.routes";
import { vendorsRouter } from "./modules/vendors/vendors.routes";
import { purchasesRouter } from "./modules/purchases/purchases.routes";
import { ocrRouter } from "./modules/ocr/ocr.routes";
import { bankingRouter } from "./modules/banking/banking.routes";
import { activitiesRouter } from "./modules/activities/activities.routes";
import { authRouter } from "./modules/auth/auth.routes";
import { customersRouter } from "./modules/customers/customers.routes";
import { dashboardRouter } from "./modules/dashboard/dashboard.routes";
import { documentsRouter } from "./modules/documents/documents.routes";
import { followupsRouter } from "./modules/followups/followups.routes";
import { messagingRouter } from "./modules/messaging/messaging.routes";
import { inventoryRouter } from "./modules/inventory/inventory.routes";
import { paymentsRouter } from "./modules/payments/payments.routes";
import { categoriesRouter, productsRouter } from "./modules/products/products.routes";
import { publicRouter } from "./modules/public/public.routes";
import { reportsRouter } from "./modules/reports/reports.routes";
import { searchRouter } from "./modules/search/search.routes";
import { settingsRouter } from "./modules/settings/settings.routes";
import { templatesRouter } from "./modules/templates/templates.routes";
import { usersRouter } from "./modules/users/users.routes";
import { organizationsRouter, outletsRouter } from "./modules/outlets/outlets.routes";
import { transfersRouter } from "./modules/transfers/transfers.routes";
import { labourRouter } from "./modules/labour/labour.routes";

export const routes = {
  auth: authRouter,
  publicDocs: publicRouter,
  protected: [
    ["/settings", settingsRouter],
    ["/customers", customersRouter],
    ["/products", productsRouter],
    ["/categories", categoriesRouter],
    ["/inventory", inventoryRouter],
    ["/documents", documentsRouter],
    ["/documents", messagingRouter],
    ["/templates", templatesRouter],
    ["/payments", paymentsRouter],
    ["/followups", followupsRouter],
    ["/activities", activitiesRouter],
    ["/search", searchRouter],
    ["/dashboard", dashboardRouter],
    ["/users", usersRouter],
    ["/reports", reportsRouter],
    ["/accounting/opening-balances", openingRouter],
    ["/accounting", accountingRouter],
    ["/vendors", vendorsRouter],
    ["/purchases", purchasesRouter],
    ["/ocr", ocrRouter],
    ["/banking", bankingRouter],
    ["/outlets", outletsRouter],
    ["/organizations", organizationsRouter],
    ["/stock-transfers", transfersRouter],
    ["/labour", labourRouter],
  ] as Array<[string, Router]>,
};
