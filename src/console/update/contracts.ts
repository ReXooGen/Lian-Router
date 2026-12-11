// Update control-plane contracts and operations.
//
// Release discovery works for every gateway, including manual installs. Only
// the launcher owns installation: it survives replacing and restarting the
// gateway. Its loopback token stays inside `launcher-client.ts`.

import type { ConsoleAccessResolver } from "../auth/access";
import type { AuditSink } from "../domains/audit/contracts";
import { ConsoleDomainError, requireTenantScope } from "../shared/errors";
import type { AccessDecision } from "../../security/access-control";
import { LIANROUTER_VERSION } from "../../transport/version";
import { compareVersions, normalizeReleaseNotes, type UpdateSource } from "../../../cli/update/contracts";
import { checkForUpdate } from "../../../cli/update/engine";
import {
  checkLauncherUpdate,
  fetchLauncherUpdateState,
  readLauncherHandshake,
  startLauncherUpdate,
  type LauncherHandshake,
  type LauncherProgress,
  type LauncherSnapshot,
} from "./launcher-client";

/** One progress sample, flattened so absent counters are explicit nulls. */
export interface UpdateProgressResponse {
  readonly phase: string;
  readonly percent: number;
  readonly message: string;
  readonly bytesReceived: number | null;
  readonly bytesTotal: number | null;
  readonly error: string | null;
}

/**
 * The dashboard's whole update surface.
 *
 * `launcher` indicates whether an install can be started. `available` describes
 * the release independently: a manual install can discover an update but must
 * attach a launcher before installing it.
 */
export interface UpdateStatusResponse {
  readonly launcher: boolean;
  readonly current: string;
  readonly latest: string | null;
  readonly available: boolean;
  readonly notesUrl: string | null;
  readonly releaseNotes?: string | null;
  readonly publishedAt: string | null;
  readonly running: boolean;
  readonly progress: UpdateProgressResponse | null;
}

/** `202` from `POST /update/start`; the flow continues after the response. */
export interface UpdateStartResponse {
  readonly accepted: true;
}

/**
 * `POST /update/check`: the release metadata just read.
 *
 * Only the snapshot, not the whole status: `running` and `progress` describe an
 * install this route cannot observe, and the dashboard refetches `GET /update`
 * straight after a check anyway. Returning the status shape here would mean
 * inventing those two fields.
 */
export interface UpdateCheckResponse {
  readonly current: string;
  readonly latest: string;
  readonly available: boolean;
  readonly notesUrl: string | null;
  readonly releaseNotes?: string | null;
  readonly publishedAt: string | null;
}

export interface UpdateRoutesConfig {
  readonly accessResolver: ConsoleAccessResolver;
  readonly auditSink?: AuditSink;
  readonly releaseSource?: UpdateSource;
}

/** The access-checked operations the routes call; each takes the caller's decision. */
export interface UpdateOperations {
  status(access: AccessDecision | undefined): Promise<UpdateStatusResponse>;
  check(access: AccessDecision | undefined): Promise<UpdateCheckResponse>;
  start(access: AccessDecision | undefined): Promise<UpdateStartResponse>;
}

/**
 * Reads the launcher handshake for this request.
 *
 * Deliberately per call, never memoized: the launcher mints a new port and token
 * on every boot, and an update restarts nothing but the gateway — so a cached
 * handshake would survive a launcher restart and point at a socket nobody owns.
 */
async function currentHandshake(): Promise<LauncherHandshake | undefined> {
  const home = process.env["LIANROUTER_LAUNCHER_HOME"]?.trim();
  if (home === undefined || home.length === 0) return undefined;
  return await readLauncherHandshake(home);
}

function toProgress(progress: LauncherProgress): UpdateProgressResponse {
  return {
    phase: progress.phase,
    percent: progress.percent,
    message: progress.message,
    bytesReceived: progress.bytesReceived,
    bytesTotal: progress.bytesTotal,
    error: progress.error,
  };
}

function toStatus(
  launcher: boolean,
  snapshot: LauncherSnapshot | null,
  running: boolean,
  progress: LauncherProgress | null,
): UpdateStatusResponse {
  return {
    launcher,
    current: LIANROUTER_VERSION,
    latest: snapshot?.latest ?? null,
    available: snapshot !== null && snapshot.available && compareVersions(snapshot.latest, LIANROUTER_VERSION) > 0,
    notesUrl: snapshot?.notesUrl ?? null,
    releaseNotes: normalizeReleaseNotes(snapshot?.releaseNotes),
    publishedAt: snapshot?.publishedAt ?? null,
    running,
    progress: progress === null ? null : toProgress(progress),
  };
}

export function createUpdateOperations(config: UpdateRoutesConfig): UpdateOperations {
  // One last successful snapshot and one in-flight metadata read per route
  // instance; no release history or unbounded per-request cache is retained.
  let lastCheck: LauncherSnapshot | null = null;
  let metadataCheck: Promise<LauncherSnapshot> | undefined;
  const checkMetadata = (): Promise<LauncherSnapshot> => {
    if (metadataCheck !== undefined) return metadataCheck;
    metadataCheck = checkForUpdate({
      currentVersion: LIANROUTER_VERSION,
      ...(config.releaseSource === undefined ? {} : { source: config.releaseSource }),
    }).then((info): LauncherSnapshot => ({
      current: LIANROUTER_VERSION,
      latest: info.latest,
      available: info.available,
      notesUrl: info.notesUrl ?? null,
      releaseNotes: normalizeReleaseNotes(info.releaseNotes),
      publishedAt: info.publishedAt ?? null,
    })).catch((error: unknown) => {
      throw new ConsoleDomainError(
        "update_check_unavailable", 502,
        error instanceof Error ? error.message : "Release discovery is unavailable",
      );
    }).finally(() => { metadataCheck = undefined; });
    return metadataCheck;
  };
  return {
    async status(access: AccessDecision | undefined): Promise<UpdateStatusResponse> {
      requireTenantScope(access, "dashboard:read");
      const handshake = await currentHandshake();
      if (handshake === undefined) return toStatus(false, lastCheck, false, null);
      const state = await fetchLauncherUpdateState(handshake);
      // A launcher that cannot be read is reported as absent, not as an error:
      // the dashboard's honest rendering of "no update control" is the same
      // whether the launcher never existed or just exited.
      if (!state.ok) return toStatus(false, lastCheck, false, null);
      return toStatus(true, state.data.snapshot ?? lastCheck, state.data.running, state.data.progress);
    },

    async check(access: AccessDecision | undefined): Promise<UpdateCheckResponse> {
      // `dashboard:read`, not `dashboard:write`: a check reads the release feed
      // and publishes the answer. It installs nothing, replaces no file, and is
      // idempotent — the same call the launcher makes for itself at boot. It
      // also returns exactly what `GET /update` already exposes to this scope,
      // so requiring write here would demand more authority than the data it
      // hands back.
      requireTenantScope(access, "dashboard:read");
      const handshake = await currentHandshake();
      let snapshot: LauncherSnapshot;
      if (handshake === undefined) {
        snapshot = await checkMetadata();
      } else {
        const checked = await checkLauncherUpdate(handshake);
        if (checked.ok) {
          snapshot = checked.data;
        } else if (checked.status === undefined) {
          // A stale handshake is not an installation manager, but it must not
          // prevent the gateway from reading public release metadata.
          snapshot = await checkMetadata();
        } else if (checked.status === 409) {
          throw new ConsoleDomainError("update_in_progress", 409, checked.error);
        } else {
          throw new ConsoleDomainError("launcher_error", 502, checked.error);
        }
      }
      lastCheck = snapshot;
      // Discovery is read-only. Only installation is written to the audit log.
      return {
        current: LIANROUTER_VERSION,
        latest: snapshot.latest,
        available: snapshot.available && compareVersions(snapshot.latest, LIANROUTER_VERSION) > 0,
        notesUrl: snapshot.notesUrl,
        releaseNotes: normalizeReleaseNotes(snapshot.releaseNotes),
        publishedAt: snapshot.publishedAt,
      };
    },

    async start(access: AccessDecision | undefined): Promise<UpdateStartResponse> {
      const authorized = requireTenantScope(access, "dashboard:write");
      const handshake = await currentHandshake();
      if (handshake === undefined) {
        throw new ConsoleDomainError(
          "launcher_unavailable",
          503,
          "The launcher is not running; start LianRouter from the CLI to install updates",
        );
      }
      // Read the state first so the audit row names the versions the operator
      // actually saw when they confirmed. A read failure here is not fatal —
      // the start below is what the caller asked for.
      const state = await fetchLauncherUpdateState(handshake);
      const snapshot = state.ok ? state.data.snapshot : null;
      const started = await startLauncherUpdate(handshake);
      if (!started.ok) {
        if (started.status === 409) {
          throw new ConsoleDomainError("update_in_progress", 409, started.error);
        }
        if (started.status === undefined) {
          // The handshake was readable but the socket is not: the launcher
          // exited between the file read and the call.
          throw new ConsoleDomainError("launcher_unavailable", 503, started.error);
        }
        throw new ConsoleDomainError("launcher_error", 502, started.error);
      }
      await config.auditSink?.record({
        access: authorized,
        action: "settings.update.started",
        target: LIANROUTER_VERSION,
        detail: { latest: snapshot?.latest ?? null },
      });
      return { accepted: true };
    },
  };
}
