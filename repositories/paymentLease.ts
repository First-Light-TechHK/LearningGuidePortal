import type { query } from "@/services/persistence/db";
import { AsyncLocalStorage } from "node:async_hooks";

// Normal requests have no lease. Recovery writes check their token again under the product lock.
export const paymentLease = new AsyncLocalStorage<(read?: typeof query) => Promise<void>>();
