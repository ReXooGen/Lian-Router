/**
 * Popup for 12ZX's 24-hour renewals (public balance and API key).
 *
 * 12ZX gates both renew endpoints on Cloudflare Turnstile, which only runs on
 * api.12zx.net. The dialog drives the vendor's own page in the gateway browser
 * (authenticated with the stored session), forwards the operator's clicks, and
 * closes once the vendor confirms the renewal.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Loader2 } from "lucide-react";
import { Dialog } from "../../components/ui/dialog";
import { Button } from "../../components/ui/button";
import { Inline } from "../../components/ui/inline";
import { getErrorMessage } from "../../lib/helpers";
import { toast } from "../../lib/toast";
import { cancelZxRenew, useStartZxRenew, useZxLoginCapability, useZxRenewFlow } from "../../lib/hooks/zx";
import { XingchiRemoteBrowser } from "./XingchiRemoteBrowser";

export interface ZxRenewRequest {
  readonly sessionId: string;
  readonly target: "quota" | "token";
}

export function ZxRenewDialog({
  request,
  onClose,
  onRenewed,
}: {
  readonly request: ZxRenewRequest | null;
  readonly onClose: () => void;
  readonly onRenewed: () => void;
}): ReactNode {
  const open = request !== null;
  const capability = useZxLoginCapability(open);
  const start = useStartZxRenew();
  const [flowId, setFlowId] = useState<string | null>(null);
  const completed = useRef(false);
  const started = useRef(false);
  const flow = useZxRenewFlow(flowId);

  useEffect(() => {
    if (!open) {
      setFlowId(null);
      completed.current = false;
      started.current = false;
      return;
    }
    if (request !== null && capability.data?.browserAvailable === true && flowId === null && !start.isPending && !started.current) {
      started.current = true;
      start.mutate({ sessionId: request.sessionId, target: request.target }, { onSuccess: result => setFlowId(result.flowId) });
    }
  }, [open, request, capability.data?.browserAvailable, flowId, start]);

  useEffect(() => {
    if (flow.data?.status !== "captured" || completed.current) return;
    completed.current = true;
    onRenewed();
    toast.success("12ZX renewed", request?.target === "token" ? "API key extended by 24 hours." : "Public balance extended by 24 hours.");
    onClose();
  }, [flow.data?.status, onRenewed, onClose, request?.target]);

  const cancel = () => {
    if (flowId !== null) void cancelZxRenew(flowId).catch(() => undefined);
    setFlowId(null);
    onClose();
  };

  const title = request?.target === "token" ? "Renew 12ZX API key" : "Renew 12ZX public balance";
  const description = request?.target === "token"
    ? "Press Renew on the key you want extended, then complete Cloudflare verification inside the gateway browser. 12ZX extends the key by 24 hours."
    : "Press renew on the vendor page, then complete Cloudflare verification inside the gateway browser. 12ZX extends the public balance by 24 hours.";
  const waiting = flow.data === undefined || flow.data.status === "starting" || flow.data.status === "awaiting_renew";

  return (
    <Dialog open={open} onClose={cancel} title={title} description={description} width={680}>
      {capability.isPending || (start.isPending && !flowId) ? (
        <Inline gap="8px"><Loader2 size={15} className="animate-spin" /><span>Starting a clean 12ZX browser…</span></Inline>
      ) : capability.isError ? (
        <p role="alert" style={{ color: "var(--red)" }}>{getErrorMessage(capability.error, "Unable to inspect browser capability")}</p>
      ) : capability.data?.browserAvailable !== true ? (
        <p>No browser is available on the gateway host.</p>
      ) : !flowId ? (
        <p role="alert" style={{ color: "var(--red)" }}>{getErrorMessage(start.error, "Could not start the 12ZX renewal browser")}</p>
      ) : (
        <>
          {waiting ? (
            <XingchiRemoteBrowser flowId={flowId} active flowBase="zx-renew-flows" />
          ) : (
            <div role="status"><Check size={16} color="var(--green)" /> {flow.data?.status === "failed" ? `Renewal failed (${flow.data.errorCode ?? "unknown"}). Retry by closing and reopening.` : flow.data?.status}</div>
          )}
          <Inline justify="flex-end" style={{ marginTop: 10 }}><Button variant="secondary" onClick={cancel}>{waiting ? "Cancel" : "Close"}</Button></Inline>
        </>
      )}
    </Dialog>
  );
}
