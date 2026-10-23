import { env } from "./config/env";
import { createApp } from "./app";
import { logger } from "./lib/logger";
import { prisma } from "./lib/prisma";
import { checkBrevoKey } from "./integrations/email/brevo.service";
import { ensureAccountingSetupOnStart } from "./modules/accounting/chart";
import { ensureOutletSetup } from "./modules/outlets/outlets.service";
import { generateRecurringBills } from "./modules/purchases/bills.service";
import { closeBrowser } from "./integrations/pdf/pdf.service";

const app = createApp();
const server = app.listen(env.PORT, () => {
  logger.info(`Organo Healers API listening on http://localhost:${env.PORT}`);
  void checkBrevoKey(logger);
  void ensureAccountingSetupOnStart()
    .then(() => ensureOutletSetup().catch((err) => logger.error({ err }, "Outlet setup failed")))
    .then(runRecurring);
});

/** Recurring expenses: due draft copies are created on start and every six hours (never posted automatically). */
async function runRecurring() {
  try {
    const n = await generateRecurringBills();
    if (n) logger.info({ created: n }, "Recurring bill drafts created");
  } catch (err) {
    logger.warn({ err }, "Recurring bills check failed");
  }
}
if (env.NODE_ENV !== "test") setInterval(() => void runRecurring(), 6 * 60 * 60 * 1000).unref();

async function shutdown(signal: string) {
  logger.info(`${signal} received, shutting down`);
  server.close();
  await Promise.allSettled([prisma.$disconnect(), closeBrowser()]);
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
