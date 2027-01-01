import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Button } from "../../components/ui/button";
import { Dialog } from "../../components/ui/dialog";
import { useXingchiVendorKeys, type XingchiVendorKeyCandidate } from "../../lib/hooks/xingchi-key-creation";
import type { ApiErrorShape } from "../../lib/api";
import { xingchiSessionError } from "./xingchi-session-errors";

/** Keep selection bounded to the latest safe metadata response; never infer a key id. */
export function selectedXingchiImportKeyIds(
  keys: readonly XingchiVendorKeyCandidate[],
  selected: ReadonlySet<string>,
): readonly string[] {
  return [...new Set(keys.filter((key) => key.importable && selected.has(key.id)).map((key) => key.id))];
}

/** Importable keys in the current preview, in listing order, deduped by id. */
export function importableXingchiKeyIds(keys: readonly XingchiVendorKeyCandidate[]): readonly string[] {
  return [...new Set(keys.filter((key) => key.importable).map((key) => key.id))];
}

/**
 * Toggle every importable key in the preview. When all importable ids are
 * already selected the toggle clears them; otherwise it adds the missing ones
 * and leaves any non-importable ids untouched (they can never be selected).
 */
export function toggleAllImportableXingchiKeys(
  keys: readonly XingchiVendorKeyCandidate[],
  selected: ReadonlySet<string>,
): ReadonlySet<string> {
  const ids = importableXingchiKeyIds(keys);
  const allSelected = ids.length > 0 && ids.every((id) => selected.has(id));
  const next = new Set<string>(selected);
  for (const id of ids) {
    if (allSelected) next.delete(id);
    else next.add(id);
  }
  return next;
}

/** Vendor group label safe for display: trimmed, single-line, capped; display-only metadata, never an identity. */
function vendorGroupLabel(key: XingchiVendorKeyCandidate): string | null {
  if (typeof key.groupName !== "string") return null;
  const label = key.groupName.trim();
  if (label.length === 0 || label.length > 100 || /[\x00-\x1f\x7f]/.test(label)) return null;
  return label;
}

/** Toggle-all control for the preview: only importable keys count toward the label and the toggle. */
export function XingchiImportKeySelectAll({ keys, selected, busy, isFetching, onToggleAll }: {
  readonly keys: readonly XingchiVendorKeyCandidate[];
  readonly selected: ReadonlySet<string>;
  readonly busy: boolean;
  readonly isFetching: boolean;
  readonly onToggleAll: () => void;
}): ReactNode {
  const importableIds = importableXingchiKeyIds(keys);
  if (importableIds.length === 0) return null;
  const allSelected = importableIds.every((id) => selected.has(id));
  const disabled = busy || isFetching;
  return (
    <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "11.5px", color: "var(--text-secondary)", cursor: disabled ? "not-allowed" : "pointer", justifySelf: "start" }}>
      <input
        type="checkbox"
        checked={allSelected}
        disabled={disabled}
        onChange={onToggleAll}
        aria-label="Select all importable vendor keys"
      />
      <span>Select all ({importableIds.length})</span>
    </label>
  );
}

/**
 * Pure row list. Group labels come from the vendor listing; a null group renders
 * nothing, and section headings only appear when the listing spans groups.
 */
export function XingchiImportKeyRows({ keys, selected, busy, isFetching, onToggle }: {
  readonly keys: readonly XingchiVendorKeyCandidate[];
  readonly selected: ReadonlySet<string>;
  readonly busy: boolean;
  readonly isFetching: boolean;
  readonly onToggle: (key: XingchiVendorKeyCandidate) => void;
}): ReactNode {
  const labels = keys.map(vendorGroupLabel);
  const distinctGroups = new Set(labels.flatMap((label) => (label === null ? [] : [label]))).size;
  return (
    <div role="group" aria-label="Vendor API keys" style={{ display: "grid", gap: "6px", maxHeight: "320px", overflowY: "auto" }}>
      {keys.map((key, index) => {
        const groupName = labels[index] ?? null;
        const showGroupHeading = groupName !== null && distinctGroups > 1 && labels[index - 1] !== groupName;
        return (
          <div key={key.id} style={{ display: "grid", gap: showGroupHeading ? "4px" : 0 }}>
            {showGroupHeading ? (
              <p style={{ margin: 0, paddingTop: index === 0 ? 0 : "4px", fontSize: "10.5px", letterSpacing: "0.04em", textTransform: "uppercase", color: "var(--text-tertiary)" }}>{groupName}</p>
            ) : null}
            <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", padding: "9px 10px", border: "1px solid var(--inner-border)", borderRadius: "8px", opacity: key.importable ? 1 : 0.62, cursor: key.importable ? "pointer" : "not-allowed" }}>
              <input type="checkbox" checked={key.importable && selected.has(key.id)} disabled={!key.importable || busy || isFetching} onChange={() => onToggle(key)} aria-label={`${key.importable ? `Select ${key.name}` : `${key.name} unavailable`}${groupName !== null ? ` (group ${groupName})` : ""}`} />
              <span style={{ display: "grid", gap: "2px", minWidth: 0 }}>
                <span style={{ display: "flex", alignItems: "center", gap: "6px", minWidth: 0, flexWrap: "wrap" }}>
                  <span style={{ fontSize: "12.5px", color: "var(--text-primary)", overflowWrap: "anywhere" }}>{key.name}</span>
                  {groupName !== null ? (
                    <span style={{ flexShrink: 0, padding: "1px 6px", borderRadius: "9999px", border: "1px solid var(--inner-border)", background: "var(--surface-muted)", color: "var(--text-secondary)", fontSize: "10.5px", lineHeight: "16px", maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{groupName}</span>
                  ) : null}
                </span>
                <span style={{ fontSize: "11px", color: "var(--text-tertiary)" }}>{key.importable ? "Available to import" : "Unavailable from vendor; cannot be selected"}</span>
              </span>
            </label>
          </div>
        );
      })}
    </div>
  );
}

export function XingchiImportKeysDialog({ sessionId, email, onClose, onImport, busy }: {
  readonly sessionId: string;
  readonly email: string;
  readonly onClose: () => void;
  readonly onImport: (keyIds: readonly string[]) => Promise<void>;
  readonly busy: boolean;
}): ReactNode {
  const query = useXingchiVendorKeys(sessionId);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [submitError, setSubmitError] = useState<string | null>(null);
  const keys = query.data?.keys ?? [];
  const selectedIds = useMemo(() => selectedXingchiImportKeyIds(keys, selected), [keys, selected]);
  useEffect(() => {
    setSelected(new Set());
    setSubmitError(null);
  }, [sessionId]);

  const refresh = () => {
    setSelected(new Set());
    setSubmitError(null);
    void query.refetch();
  };

  const toggle = (key: XingchiVendorKeyCandidate) => {
    if (!key.importable || busy || query.isFetching) return;
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(key.id)) next.delete(key.id);
      else next.add(key.id);
      return next;
    });
  };

  const toggleAll = () => {
    if (busy || query.isFetching) return;
    setSelected((current) => toggleAllImportableXingchiKeys(keys, current));
  };

  const submit = async () => {
    if (selectedIds.length === 0 || busy || query.isFetching || query.isError) return;
    setSubmitError(null);
    try {
      await onImport(selectedIds);
    } catch (error) {
      const view = xingchiSessionError("import", error as ApiErrorShape);
      setSubmitError(view.text);
      if ((error as ApiErrorShape)?.code === "invalid_key_selection") setSelected(new Set());
    }
  };

  const body = query.isPending ? (
    <p role="status" style={{ margin: 0, fontSize: "12px", color: "var(--text-secondary)" }}>Loading vendor key names…</p>
  ) : query.isError ? (
    <div role="alert" style={{ display: "grid", gap: "8px" }}>
      <span style={{ fontSize: "12px", color: "var(--red)" }}>{xingchiSessionError("import", query.error).text}</span>
      <Button size="sm" variant="secondary" disabled={query.isFetching} onClick={refresh}>Retry preview</Button>
    </div>
  ) : keys.length === 0 ? (
    <p role="status" style={{ margin: 0, fontSize: "12px", color: "var(--text-secondary)" }}>No vendor API keys are available to preview.</p>
  ) : (
    <div style={{ display: "grid", gap: "8px" }}>
      <XingchiImportKeySelectAll keys={keys} selected={selected} busy={busy} isFetching={query.isFetching} onToggleAll={toggleAll} />
      <XingchiImportKeyRows keys={keys} selected={selected} busy={busy} isFetching={query.isFetching} onToggle={toggle} />
    </div>
  );

  return (
    <Dialog open onClose={() => { if (!busy) onClose(); }} title={`Import keys — ${email}`} description="Choose which vendor key metadata to import. Secret values are never shown." width={520}>
      <div style={{ display: "grid", gap: "12px" }}>
        <p style={{ margin: 0, fontSize: "12px", color: "var(--text-secondary)" }}>Select only the keys you want to save. Nothing is selected by default.</p>
        {body}
        {submitError ? <p role="alert" style={{ margin: 0, fontSize: "12px", color: "var(--red)" }}>{submitError}</p> : null}
        {!query.isPending && !query.isError ? <Button size="sm" variant="ghost" disabled={busy || query.isFetching} onClick={refresh} style={{ justifySelf: "start" }}>Refresh preview</Button> : null}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
          <Button variant="ghost" size="sm" disabled={busy} onClick={onClose}>Cancel</Button>
          <Button variant="primary" size="sm" disabled={busy || selectedIds.length === 0 || query.isFetching || query.isPending || query.isError} onClick={() => void submit()}>{busy ? "Importing…" : `Import selected (${selectedIds.length})`}</Button>
        </div>
      </div>
    </Dialog>
  );
}
