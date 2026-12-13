import type { Elysia } from "elysia";
import { requireTenantScope } from "../shared/errors";
import type { ConsoleAccessResolver } from "../auth/access";
import {
  FREEPI_MODELS_URL,
  FREEPI_SERVED_MODEL_ID,
} from "../../providers/integrations/freepi/freepi-onboarding-config";
import { FREEPI_CATALOG, FREEPI_GROUP_LABELS } from "../../providers/integrations/freepi/freepi-models";

export interface FreepiQuotaRouteDeps {
  readonly accessResolver: ConsoleAccessResolver;
}

/** Static vendor catalog. Only the bundled model is marked as served. */
export function registerFreepiQuotaRoutes(app: Elysia, deps: FreepiQuotaRouteDeps): void {
  const groups = (["unlimited", "allowance", "credits", "defense"] as const).map((group) => ({
    id: group,
    ...FREEPI_GROUP_LABELS[group],
    models: FREEPI_CATALOG.filter((entry) => entry.group === group).map((entry) => ({
      ...entry,
      served: entry.id === FREEPI_SERVED_MODEL_ID,
    })),
  }));
  app.get("/quota/freepi-catalog", ({ request }) => {
    requireTenantScope(deps.accessResolver(request), "dashboard:read");
    return { groups, source: FREEPI_MODELS_URL };
  });
}
