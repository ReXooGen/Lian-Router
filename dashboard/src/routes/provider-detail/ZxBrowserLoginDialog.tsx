import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Loader2 } from "lucide-react";
import { Dialog } from "../../components/ui/dialog";
import { Button } from "../../components/ui/button";
import { Inline } from "../../components/ui/inline";
import { consoleRequest } from "../../lib/api";
import { getErrorMessage } from "../../lib/helpers";
import { toast } from "../../lib/toast";
import { useStartZxLogin, useZxLoginCapability, useZxLoginFlow } from "../../lib/hooks/zx";
import { XingchiRemoteBrowser } from "./XingchiRemoteBrowser";

export function cancelZxLoginFlow(
  flowId: string | null,
  onClose: () => void,
  cancelRemote: (id: string) => Promise<unknown> = (id) => consoleRequest(`/quota/zx-login-flows/${encodeURIComponent(id)}`, { method: "DELETE" }),
): void {
  if (flowId !== null) void cancelRemote(flowId).catch(() => undefined);
  onClose();
}

export function ZxBrowserLoginDialog({ open, onClose, onConnected, entry = "login" }: { readonly open: boolean; readonly onClose: () => void; readonly onConnected: () => void; readonly entry?: "login" | "register" }): ReactNode {
  const capability = useZxLoginCapability(open);
  const start = useStartZxLogin();
  const [flowId, setFlowId] = useState<string | null>(null);
  const completed = useRef(false);
  const started = useRef(false);
  const flow = useZxLoginFlow(flowId);
  useEffect(() => {
    if (!open) { setFlowId(null); completed.current = false; started.current = false; return; }
    if (capability.data?.browserAvailable && flowId === null && !start.isPending && !started.current) {
      started.current = true;
      start.mutate(entry, { onSuccess: result => setFlowId(result.flowId) });
    }
  }, [open, entry, capability.data?.browserAvailable, flowId, start]);
  useEffect(() => {
    if (flow.data?.status === "captured" && flow.data.session && !completed.current) {
      completed.current = true;
      onConnected();
      toast.success("12ZX connected", flow.data.session.username);
      onClose();
    }
  }, [flow.data?.status, flow.data?.session, onConnected, onClose]);
  const cancel = () => cancelZxLoginFlow(flowId, () => { setFlowId(null); onClose(); });
  const waiting = flow.data?.status === "starting" || flow.data?.status === "awaiting_login" || flow.data === undefined;
  return <Dialog open={open} onClose={() => void cancel()} title={entry === "register" ? "Register 12ZX account" : "12ZX browser login"} description={entry === "register" ? "A clean browser profile opens the 12ZX sign-up page. Complete registration and CAPTCHA in the gateway browser; the new session is stored encrypted automatically." : "Complete the vendor login and CAPTCHA in the gateway browser. Session values are stored encrypted and never shown in this dialog."} width={680}>
    {capability.isPending || (start.isPending && !flowId) ? <Inline gap="8px"><Loader2 size={15} className="animate-spin" /><span>Starting a clean 12ZX browser…</span></Inline> : capability.isError ? <p role="alert" style={{ color: "var(--red)" }}>{getErrorMessage(capability.error, "Unable to inspect browser capability")}</p> : capability.data?.browserAvailable !== true ? <p>No browser is available on the gateway host. Use “Connect with token” instead.</p> : !flowId ? <p role="alert" style={{ color: "var(--red)" }}>{getErrorMessage(start.error, "Could not start browser login")}</p> : <>
      {waiting ? <XingchiRemoteBrowser flowId={flowId} active flowBase="zx-login-flows" /> : <div role="status"><Check size={16} color="var(--green)" /> {flow.data?.status === "failed" ? `Login failed (${flow.data.errorCode ?? "unknown"}). Retry by closing and reopening.` : flow.data?.status}</div>}
      <Inline justify="flex-end" style={{ marginTop: 10 }}><Button variant="secondary" onClick={cancel}>Cancel</Button></Inline>

    </>}
  </Dialog>;
}
