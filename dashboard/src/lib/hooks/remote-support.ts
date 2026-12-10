import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { RemoteSupportStatus, RemoteSupportTool } from "../../../../src/console/remote-support/contracts";
import { consoleRequest, type ApiErrorShape } from "../api";
import { queryKeys } from "../query-keys";
import { QUERY_OPTIONS, querySignal } from "./common";
import { useRemoteSupportAvailable } from "./capabilities";

export function useRemoteSupportStatus() {
  const available = useRemoteSupportAvailable();
  return useQuery<RemoteSupportStatus, ApiErrorShape>({
    queryKey: queryKeys.remoteSupport.status,
    queryFn: (context) => consoleRequest<RemoteSupportStatus>("/remote-support", { signal: querySignal(context) }),
    ...QUERY_OPTIONS,
    enabled: available,
    refetchInterval: available ? 5_000 : false,
  });
}

export function useStartRemoteSupport() {
  const client = useQueryClient();
  const available = useRemoteSupportAvailable();
  return useMutation<RemoteSupportStatus, ApiErrorShape, RemoteSupportTool>({
    mutationKey: queryKeys.remoteSupport.status,
    mutationFn: (tool) => {
      if (!available) throw { status: 403, message: "Remote support is unavailable on this deployment." };
      return consoleRequest<RemoteSupportStatus>("/remote-support/start", { method: "POST", body: JSON.stringify({ tool }) });
    },
    onSuccess: (status) => { client.setQueryData(queryKeys.remoteSupport.status, status); },
    onError: () => { void client.invalidateQueries({ queryKey: queryKeys.remoteSupport.status }); },
  });
}

export function useStopRemoteSupport() {
  const client = useQueryClient();
  const available = useRemoteSupportAvailable();
  return useMutation<RemoteSupportStatus, ApiErrorShape, void>({
    mutationKey: queryKeys.remoteSupport.status,
    mutationFn: () => {
      if (!available) throw { status: 403, message: "Remote support is unavailable on this deployment." };
      return consoleRequest<RemoteSupportStatus>("/remote-support/stop", { method: "POST" });
    },
    onSuccess: (status) => { client.setQueryData(queryKeys.remoteSupport.status, status); },
    onError: () => { void client.invalidateQueries({ queryKey: queryKeys.remoteSupport.status }); },
  });
}
