import { useQuery } from "@tanstack/react-query";
import { consoleRequest, type ApiErrorShape } from "../api";
import { queryKeys } from "../query-keys";
import { QUERY_OPTIONS, querySignal } from "./common";

interface ConsoleCapabilities {
  readonly remoteSupport: boolean;
  readonly deploymentMode: "local" | "vps";
}

export function useCapabilities() {
  return useQuery<ConsoleCapabilities, ApiErrorShape>({
    queryKey: queryKeys.capabilities.current,
    queryFn: (context) => consoleRequest<ConsoleCapabilities>("/capabilities", { signal: querySignal(context) }),
    ...QUERY_OPTIONS,
  });
}

export function useRemoteSupportAvailable() {
  const capabilities = useCapabilities();
  return capabilities.isSuccess && capabilities.data.deploymentMode === "local" && capabilities.data.remoteSupport === true;
}
