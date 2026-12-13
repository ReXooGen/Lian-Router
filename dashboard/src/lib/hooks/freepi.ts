import { useQuery } from "@tanstack/react-query";
import { consoleRequest } from "../api";
import { queryKeys } from "../query-keys";

/** One advertised model row, grouped the way the vendor page groups it. */
export interface FreepiCatalogModel {
  readonly id: string;
  readonly name: string;
  readonly maker: string | null;
  readonly group: "unlimited" | "allowance" | "credits" | "defense";
  readonly contextLimit: number | null;
  readonly vision: boolean;
  readonly reasoning: boolean;
  readonly toolCall: boolean;
  readonly intelligence: number | null;
  readonly allowanceMultiplier: number | null;
  /** Bundled default only; not proof this account can serve the model. */
  readonly served: boolean;
}

export interface FreepiCatalogResponse {
  readonly groups: readonly {
    readonly id: FreepiCatalogModel["group"];
    readonly title: string;
    readonly note: string;
    readonly models: readonly FreepiCatalogModel[];
  }[];
  readonly source: string;
}

export function useFreepiCatalog() {
  return useQuery({
    queryKey: queryKeys.quota.freepiCatalog(),
    queryFn: () => consoleRequest<FreepiCatalogResponse>("/quota/freepi-catalog"),
  });
}
