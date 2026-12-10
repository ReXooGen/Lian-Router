import { Check, Copy, Globe, RefreshCw, ShieldAlert } from "lucide-react";
import { useState, type CSSProperties } from "react";
import type { RemoteSupportTool } from "../../../src/console/remote-support/contracts";
import { getErrorMessage } from "../lib/helpers";
import { useRemoteSupportAvailable } from "../lib/hooks/capabilities";
import { useRemoteSupportStatus, useStartRemoteSupport, useStopRemoteSupport } from "../lib/hooks/remote-support";
import { useTrackedTimeout } from "../lib/use-timeout";
import { Button } from "./ui/button";
import { Card, CardBody, CardHeader } from "./ui/card";
import { Inline } from "./ui/inline";
import { ErrorState, LoadingState } from "./ui/state";
import { Stack } from "./ui/stack";

const tools: ReadonlyArray<{ tool: RemoteSupportTool; name: string; description: string }> = [
  { tool: "cloudflared", name: "cloudflared", description: "Temporary public HTTPS URL. The quick tunnel ends when the gateway restarts." },
  { tool: "tailscale", name: "Tailscale", description: "Share through your configured Tailscale setup. Its background handler can survive a gateway restart; access depends on your tailnet policy." },
];
const descriptionStyle: CSSProperties = { fontSize: "12px", lineHeight: 1.6, color: "var(--text-secondary)" };

export function RemoteSupportPanel() {
  const available = useRemoteSupportAvailable();
  const query = useRemoteSupportStatus();
  const start = useStartRemoteSupport();
  const stop = useStopRemoteSupport();
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState<string | null>(null);
  const schedule = useTrackedTimeout();
  if (!available) return null;

  const status = query.data;
  const pending = start.isPending || stop.isPending;
  const error = start.error?.message ?? stop.error?.message ?? null;
  const activeUrl = status?.active ? status.url : null;
  const copy = async () => {
    if (!activeUrl) return;
    setCopyError(null);
    try {
      await navigator.clipboard.writeText(activeUrl);
      setCopied(true);
      schedule(() => setCopied(false), 2000);
    } catch {
      setCopyError("Could not copy the URL. Select and copy it manually.");
    }
  };
  const activate = (tool: RemoteSupportTool) => {
    stop.reset();
    setCopied(false);
    setCopyError(null);
    start.mutate(tool);
  };
  const deactivate = () => {
    start.reset();
    setCopied(false);
    setCopyError(null);
    stop.mutate();
  };

  return (
    <Card glass>
      <CardHeader title="Remote Support" subtitle="Connect to this local gateway from another device" icon={<Globe size={16} />} action={
        <Button size="sm" variant="secondary" icon={<RefreshCw size={13} className={query.isFetching ? "animate-spin" : ""} />} disabled={query.isFetching || pending} onClick={() => void query.refetch()}>Refresh</Button>
      } />
      <CardBody>
        {query.isPending ? <LoadingState label="Checking remote support readiness…" /> : query.isError || !status ? (
          <ErrorState message={getErrorMessage(query.error, "Could not check remote support.")} onRetry={() => void query.refetch()} retrying={query.isFetching} />
        ) : (
          <Stack gap="14px">
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 280px), 1fr))", gap: "12px" }} aria-busy={pending}>
              {tools.map(({ tool, name, description }) => {
                const active = status.active === tool;
                const installed = status.installed[tool];
                return (
                  <section key={tool} aria-labelledby={`remote-${tool}-heading`} style={{ minWidth: 0, padding: "16px", border: "1px solid var(--inner-border)", borderRadius: "12px", background: "var(--code-surface)" }}>
                    <Stack gap="12px">
                      <Inline justify="space-between" wrap>
                        <h3 id={`remote-${tool}-heading`} style={{ fontSize: "13px", fontWeight: 700 }}>{name}</h3>
                        <span style={{ fontSize: "11px", color: active ? "var(--green)" : "var(--text-tertiary)" }}>{active ? "Active" : installed ? "Installed · inactive" : "Not installed"}</span>
                      </Inline>
                      <p style={descriptionStyle}>{description}</p>
                      <Inline justify="space-between" wrap>
                        <span style={{ fontSize: "11px", color: "var(--text-tertiary)" }}>Gateway port {status.port}</span>
                        <Button size="sm" variant={active ? "secondary" : "primary"} disabled={pending || (!active && (!installed || status.active !== null))} onClick={() => active ? deactivate() : activate(tool)}>
                          {stop.isPending && active ? "Stopping…" : start.isPending && start.variables === tool ? "Starting…" : active ? `Stop ${name}` : `Start ${name}`}
                        </Button>
                      </Inline>
                      {!installed ? <p style={{ ...descriptionStyle, fontSize: "11px" }}>Install {name} manually on the gateway host, complete any required authentication, then refresh. Nothing is installed automatically.</p> : null}
                    </Stack>
                  </section>
                );
              })}
            </div>
            {status.active && !activeUrl ? <p role="status" style={descriptionStyle}>The service is active but has not reported a reachable URL. Refresh to check readiness.</p> : null}
            {activeUrl ? (
              <div style={{ padding: "12px", borderRadius: "10px", border: "1px solid var(--inner-border)", background: "var(--code-surface)" }}>
                <Inline justify="space-between" gap="12px" wrap>
                  <code style={{ minWidth: 0, overflowWrap: "anywhere", fontSize: "12px", color: "var(--text-primary)", fontFamily: "var(--font-mono)", flex: "1 1 220px" }}>{activeUrl}</code>
                  <Button size="sm" variant="secondary" onClick={() => void copy()} icon={copied ? <Check size={13} /> : <Copy size={13} />}>{copied ? "Copied" : "Copy URL"}</Button>
                </Inline>
              </div>
            ) : null}
            {status.active ? <p style={{ ...descriptionStyle, fontSize: "11px", color: "var(--text-tertiary)" }}>Stop the active service before starting the other one.</p> : null}
            {status.message ? <p role="status" style={descriptionStyle}>{status.message}</p> : null}
            {status.blocker ? <p role="alert" style={{ ...descriptionStyle, color: "var(--orange)" }}>{status.blocker}</p> : null}
            {error ? <p role="alert" style={{ ...descriptionStyle, color: "var(--red)" }}>{error}</p> : null}
            {copyError ? <p role="alert" style={{ ...descriptionStyle, color: "var(--red)" }}>{copyError}</p> : null}
            <div role="note" style={{ display: "flex", alignItems: "flex-start", gap: "8px", padding: "10px 12px", borderRadius: "10px", background: "var(--orange-soft)", color: "var(--orange)", fontSize: "12px", lineHeight: 1.6 }}>
              <ShieldAlert size={15} style={{ flexShrink: 0, marginTop: "2px" }} />
              <p>Remote access may expose your gateway beyond this machine. Keep console authentication enabled and share URLs only with people you trust. Configure trusted proxy addresses before relying on forwarded client IPs; never trust arbitrary forwarded headers.</p>
            </div>
          </Stack>
        )}
      </CardBody>
    </Card>
  );
}
