import { ArrowUpCircle, LoaderCircle, RefreshCw } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactElement } from "react";
import { createPortal } from "react-dom";

import { useCheckUpdate, useUpdateStatus } from "../lib/hooks/update";
import { versionLabel } from "../lib/update-view";
import { DASHBOARD_RELEASE_LABEL } from "../lib/version";
import { ReleaseNotes } from "./ReleaseNotes";
import { UpdateModal } from "./UpdateModal";

/** Mounted only inside the console's QueryClient provider. */
export function VersionUpdateControl(): ReactElement {
  const statusQuery = useUpdateStatus();
  const check = useCheckUpdate();
  const status = statusQuery.data;
  const [modalOpen, setModalOpen] = useState(false);
  const [preview, setPreview] = useState<{ left: number; top: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const previewId = useId();
  const running = status?.running === true;
  const available = status?.available ?? check.data?.available ?? false;
  const release = status ?? check.data;
  const latest = release?.latest?.trim().replace(/^v/, "");
  const current = release?.current.trim().replace(/^v/, "");
  const error = check.error ?? (statusQuery.isError ? statusQuery.error : null);
  const label = check.isPending ? "Checking…" : running ? "View progress" : available ? "Update" : "Check for update";
  const checkedMessage = latest ? latest === current
    ? "Up to date with the latest checked release."
    : "No compatible update available in the latest check."
    : "Check GitHub for a newer release";

  // A gateway served over HTTP has no launcher to install anything: the update
  // control belongs to the desktop install, and showing "Check for update" on a
  // server only offers a button whose install path ends in a terminal command.
  // The build label stays, because a server still needs to say which version it
  // is running; only the install affordance is dropped.
  if (status?.launcher !== true) {
    return (
      <div className="brand-subline">
        <div className="brand-version-badge"><span>{versionLabel(status, DASHBOARD_RELEASE_LABEL)}</span></div>
      </div>
    );
  }

  const cancelClose = (): void => {
    clearTimeout(closeTimer.current);
    closeTimer.current = undefined;
  };
  const openPreview = (): void => {
    cancelClose();
    if (!available || modalOpen || check.isPending) return;
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const width = Math.min(360, window.innerWidth - 24);
    setPreview({
      left: Math.max(12, Math.min(rect.left, window.innerWidth - width - 12)),
      top: Math.max(12, Math.min(rect.bottom + 8, window.innerHeight - 120)),
    });
  };
  const closePreview = (): void => {
    cancelClose();
    closeTimer.current = setTimeout(() => {
      const focus = document.activeElement;
      if (!triggerRef.current?.contains(focus) && !previewRef.current?.contains(focus)) setPreview(null);
    }, 120);
  };

  useEffect(() => () => {
    clearTimeout(closeTimer.current);
  }, []);

  useEffect(() => {
    if (preview === null) return;
    const dismiss = (): void => setPreview(null);
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.preventDefault();
        if (previewRef.current?.contains(document.activeElement)) triggerRef.current?.focus();
        dismiss();
      }
    };
    const onPointerDown = (event: PointerEvent): void => {
      if (event.target instanceof Node && !triggerRef.current?.contains(event.target) && !previewRef.current?.contains(event.target)) dismiss();
    };
    window.addEventListener("resize", dismiss);
    document.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("resize", dismiss);
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [preview]);

  return (
    <>
      <div className="brand-subline">
        <div className="brand-version-badge"><span>{versionLabel(status, DASHBOARD_RELEASE_LABEL)}</span></div>
        <button
          ref={triggerRef}
          type="button"
          className={`brand-update-button${available || running ? " brand-update-button--available" : ""}`}
          aria-label={label}
          aria-busy={check.isPending}
          title={!available && !running ? checkedMessage : undefined}
          aria-haspopup={available || running ? "dialog" : undefined}
          aria-expanded={available ? preview !== null : undefined}
          aria-controls={preview !== null ? previewId : undefined}
          disabled={check.isPending}
          onMouseEnter={openPreview}
          onMouseLeave={closePreview}
          onFocus={openPreview}
          onBlur={closePreview}
          onKeyDown={(event) => {
            if (available && (event.key === "ArrowDown" || (event.key === "Tab" && !event.shiftKey && preview !== null))) {
              event.preventDefault();
              openPreview();
              requestAnimationFrame(() => previewRef.current?.querySelector<HTMLElement>("[tabindex], a")?.focus());
            }
          }}
          onClick={() => {
            cancelClose();
            setPreview(null);
            if (available || running) setModalOpen(true);
            else check.mutate();
          }}
        >
          {check.isPending ? <LoaderCircle size={12} aria-hidden="true" className="brand-update-spinner" /> : available || running ? <ArrowUpCircle size={12} aria-hidden="true" /> : <RefreshCw size={12} aria-hidden="true" />}
          <span className="brand-update-button-label">{label}</span>
          {available && !check.isPending ? <span className="brand-update-dot" aria-hidden="true" /> : null}
        </button>
      </div>
      {error && !check.isPending ? (
        <div className="brand-update-feedback" role="alert">
          <span>Update check failed: {error.message}</span>{" "}
          <button type="button" onClick={() => check.mutate()}>Retry</button>
        </div>
      ) : check.isSuccess && !check.isPending && !running && !available ? (
        <p className="brand-update-status" role="status">{checkedMessage}</p>
      ) : null}
      {preview !== null && available && !modalOpen ? createPortal(
        <div
          id={previewId}
          ref={previewRef}
          role="dialog"
          aria-label={`LianRouter ${release?.latest ?? "update"} release notes`}
          className="brand-update-preview"
          style={{ left: preview.left, top: preview.top, maxHeight: `calc(100dvh - ${preview.top + 12}px)` }}
          onMouseEnter={cancelClose}
          onMouseLeave={closePreview}
          onFocus={cancelClose}
          onBlur={closePreview}
        >
          <p className="brand-update-preview-version">LianRouter {release?.latest}</p>
          <ReleaseNotes notes={release?.releaseNotes} notesUrl={release?.notesUrl} />
        </div>, document.body,
      ) : null}
      <UpdateModal open={modalOpen} onClose={() => setModalOpen(false)} />
    </>
  );
}
