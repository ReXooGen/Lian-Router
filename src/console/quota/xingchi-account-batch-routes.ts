/**
 * `POST /quota/xingchi-accounts/batch` — paste N Xingchi triples, get N
 * accounts.
 *
 * Separate from the key-creation flows because it needs no browser and no
 * loopback socket: the credentials already exist, and the only work is
 * validation, storage, and the same routing refresh a single add performs.
 * Tenant-scoped `dashboard:write` is the whole authorization.
 */
import { Elysia } from "elysia";
import { t } from "elysia";
import { requireTenantScope } from "../shared/errors";
import { ConsoleDomainError } from "../shared/errors";
import {
  importXingchiAccountBatch,
  validateXingchiBatchRequest,
} from "./xingchi-account-batch";
import type { AccountQuotaRoutesDeps } from "./account-quota-shared";

export function registerXingchiAccountBatchRoute(
  app: Elysia,
  deps: AccountQuotaRoutesDeps,
): void {
  const creation = deps.xingchiKeyCreation;
  if (creation === undefined) return;
  app.post(
    "/quota/xingchi-accounts/batch",
    {
      // Entries stay opaque here on purpose: a declared object schema would let
      // Elysia strip an unknown field before validation, so `{ apiKey, api_key }`
      // would silently import. The service validates every field and rejects
      // anything it does not recognise.
      body: t.Object({ accounts: t.Array(t.Unknown()) }),
    },
    async ({ request, body, set }) => {
      const access = requireTenantScope(deps.accessResolver(request), "dashboard:write");
      try {
        const entries = validateXingchiBatchRequest(body);
        return await importXingchiAccountBatch(
          {
            tenantId: access.tenantId,
            access,
            providerAccounts: creation.providerAccounts,
            vendorSessions: creation.vendorSessions,
            ...(creation.syncProviderModels !== undefined
              ? { syncProviderModels: creation.syncProviderModels }
              : {}),
            // The same fetcher the key-creation flows use: production passes
            // none, so the vendor is reached with the platform fetch, while a
            // test can stub the profile read without a network.
            ...(creation.fetcher !== undefined ? { fetcher: creation.fetcher } : {}),
            ...(deps.snapshotInvalidator !== undefined
              ? { snapshotInvalidator: deps.snapshotInvalidator }
              : {}),
            ...(deps.auditRecorder !== undefined ? { auditRecorder: deps.auditRecorder } : {}),
          },
          entries,
        );
      } catch (error) {
        const domain = error instanceof ConsoleDomainError
          ? error
          : new ConsoleDomainError("xingchi_batch_import_failed", 500, "The batch import failed");
        set.status = domain.status;
        return { error: { code: domain.code, message: domain.message } };
      }
    },
  );
}
