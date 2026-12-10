import { Minimize2, TriangleAlert } from "lucide-react";
import type { CSSProperties } from "react";
import type { RuntimeSettingsResponse } from "../lib/contracts";
import { getErrorMessage } from "../lib/helpers";
import { useRuntimeSettings, useUpdateRuntimeSettings } from "../lib/hooks/settings";
import { Card, CardBody, CardHeader } from "./ui/card";
import { Button } from "./ui/button";
import { Inline } from "./ui/inline";
import { Select } from "./ui/select";
import { ErrorState, LoadingState } from "./ui/state";
import { Stack } from "./ui/stack";
import { Switch } from "./ui/switch";

type CompressionLevel = RuntimeSettingsResponse["rtkPruneLevel"];
const levels = [
  { value: "lite", label: "Lite" },
  { value: "full", label: "Full" },
  { value: "ultra", label: "Ultra" },
];
const descriptionStyle: CSSProperties = { fontSize: "12px", lineHeight: 1.6, color: "var(--text-secondary)" };
const rowStyle: CSSProperties = { padding: "16px", border: "1px solid var(--inner-border)", borderRadius: "12px", background: "var(--code-surface)", minWidth: 0 };
function isLevel(value: string): value is CompressionLevel {
  return value === "lite" || value === "full" || value === "ultra";
}

export function CompressionPanel() {
  const query = useRuntimeSettings();
  const mutation = useUpdateRuntimeSettings();
  const settings = query.data;
  const disabled = mutation.isPending;

  return (
    <Card glass>
      <CardHeader title="Compression" subtitle="Reduce tool-output noise and guide minimal working changes" icon={<Minimize2 size={16} />} action={settings ? <span style={{ fontSize: "11px", fontWeight: 600, padding: "4px 10px", borderRadius: "999px", background: settings.rtkPruneEnabled || settings.ponyTailEnabled ? "var(--green-soft)" : "var(--code-surface)", color: settings.rtkPruneEnabled || settings.ponyTailEnabled ? "var(--green)" : "var(--text-tertiary)" }}>{settings.rtkPruneEnabled || settings.ponyTailEnabled ? "Active" : "Off"}</span> : null} />
      <CardBody>
        {query.isPending ? <LoadingState label="Loading compression settings…" /> : query.isError || !settings ? (
          <ErrorState message={getErrorMessage(query.error, "Could not load compression settings.")} onRetry={() => void query.refetch()} retrying={query.isFetching} />
        ) : (
          <Stack gap="14px">
            <div style={{ display: "flex", flexDirection: "column", gap: "12px" }} aria-busy={disabled}>
              <section style={rowStyle} aria-labelledby="rtk-prune-heading">
                <Inline justify="space-between" gap="16px" wrap>
                  <div style={{ flex: "1 1 300px", minWidth: 0 }}>
                    <h3 id="rtk-prune-heading" style={{ fontSize: "13px", fontWeight: 700, marginBottom: "4px" }}>Prune tool output (RTK)</h3>
                    <p style={descriptionStyle}>Remove repetitive tool-output noise before it reaches the model. Lite preserves more detail; Full and Ultra prune progressively more aggressively.</p>
                  </div>
                  <Inline gap="12px" style={{ flexShrink: 0 }}>
                    <Select id="rtk-prune-level" aria-label="RTK pruning level" size="sm" style={{ width: "110px" }} value={settings.rtkPruneLevel} options={levels} disabled={disabled} onValueChange={(value) => { if (isLevel(value)) mutation.mutate({ rtkPruneLevel: value }); }} />
                    <Switch id="rtk-prune-enabled" aria-label="Prune tool output (RTK)" checked={settings.rtkPruneEnabled} disabled={disabled} onChange={(enabled) => mutation.mutate({ rtkPruneEnabled: enabled })} />
                  </Inline>
                </Inline>
              </section>
              <section style={rowStyle} aria-labelledby="ponytail-heading">
                <Inline justify="space-between" gap="16px" wrap>
                  <div style={{ flex: "1 1 300px", minWidth: 0 }}>
                    <h3 id="ponytail-heading" style={{ fontSize: "13px", fontWeight: 700, marginBottom: "4px" }}>PonyTail (system directive)</h3>
                    <p style={descriptionStyle}>Guide the model toward the smallest working change: less unnecessary code, simpler solutions, and deletion over added complexity. Full and Ultra apply this directive more strongly.</p>
                  </div>
                  <Inline gap="12px" style={{ flexShrink: 0 }}>
                    <Select id="ponytail-level" aria-label="PonyTail directive level" size="sm" style={{ width: "110px" }} value={settings.ponyTailLevel} options={levels} disabled={disabled} onValueChange={(value) => { if (isLevel(value)) mutation.mutate({ ponyTailLevel: value }); }} />
                    <Switch id="ponytail-enabled" aria-label="PonyTail (system directive)" checked={settings.ponyTailEnabled} disabled={disabled} onChange={(enabled) => mutation.mutate({ ponyTailEnabled: enabled })} />
                  </Inline>
                </Inline>
              </section>
            </div>
            <p style={{ ...descriptionStyle, color: "var(--text-tertiary)", fontSize: "11px" }}>Each control is independent. Level choices are saved even while a feature is off.</p>
            {settings.rtkPruneEnabled || settings.ponyTailEnabled ? (
              <div role="note" style={{ display: "flex", alignItems: "flex-start", gap: "8px", padding: "10px 12px", borderRadius: "10px", background: "var(--orange-soft)", color: "var(--orange)", fontSize: "12px", lineHeight: 1.6 }}>
                <TriangleAlert size={15} style={{ flexShrink: 0, marginTop: "2px" }} />
                <p>Compression can reduce answer quality or omit context, especially at Ultra. Disable it for tasks where full detail matters.</p>
              </div>
            ) : null}
            {mutation.isPending ? <p role="status" style={descriptionStyle}>Saving compression settings…</p> : null}
            {mutation.isError ? (
              <Inline gap="12px" wrap>
                <p role="alert" style={{ ...descriptionStyle, color: "var(--red)", flex: "1 1 240px" }}>{getErrorMessage(mutation.error, "Could not save compression settings.")} Your last saved values are still shown.</p>
                <Button size="sm" variant="secondary" onClick={() => { if (mutation.variables) mutation.mutate(mutation.variables); }}>Retry saving</Button>
              </Inline>
            ) : null}
          </Stack>
        )}
      </CardBody>
    </Card>
  );
}
