import {
  AlertTriangle,
  Bot,
  Brain,
  ChevronRight,
  ExternalLink,
  Eye,
  EyeOff,
  Link2,
  Loader2,
  RefreshCw,
  Wrench,
} from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { ProviderIcon } from "../../components/ProviderIcon";
import { Card, CardBody, CardHeader } from "../../components/ui/card";
import { ConfirmDialog } from "../../components/ConfirmDialog";
import { Dialog } from "../../components/ui/dialog";
import { Inline } from "../../components/ui/inline";
import { Input } from "../../components/ui/input";
import { Stack } from "../../components/ui/stack";
import { ClipboardButton } from "../../components/patterns/clipboard-button";
import type { ModelCatalogEntry, ProviderAccountResponse } from "../../lib/contracts";
import { getErrorMessage } from "../../lib/helpers";
import { queryKeys } from "../../lib/query-keys";
import { toast } from "../../lib/toast";
import {
  useFreepiAllowance,
  useFreepiCatalog,
  useFreepiSessions,
  useLinkFreepiSession,
  useUnlinkFreepiSession,
  type FreepiCatalogModel,
  type FreepiVendorSession,
} from "../../lib/hooks/freepi";
import { FREEPI_API_URL, FREEPI_REF, FREEPI_SIGN_IN, FREEPI_SIGN_UP, FREEPI_USAGE_URL } from "./freepi-links";
import { FreepiAllowance } from "./FreepiAllowance";
import "./FreepiCard.css";

export function supportsFreepi(providerId: string): boolean {
  return providerId.trim().toLowerCase() === "freepi";
}

function VendorLink({ href, children }: { href: string; children: ReactNode }) {
  return <a className="btn btn-secondary btn-sm" href={href} target="_blank" rel="noopener noreferrer">
    {children} <ExternalLink size={12} aria-hidden="true" />
  </a>;
}

export function FreepiSignIn() {
  return <>
    <VendorLink href={FREEPI_SIGN_UP}>Register Account</VendorLink>
    <VendorLink href={FREEPI_SIGN_IN}>Login</VendorLink>
  </>;
}

type Account = ProviderAccountResponse;
interface AccountsProps {
  accounts: readonly Account[];
  onImport: () => void;
  renderAccounts: (accounts: readonly Account[]) => ReactNode;
}

function gatewayUsage(accounts: readonly Account[], period: "usageToday" | "usageAllTime"): string {
  let tokens = 0;
  let requests = 0;
  for (const account of accounts) {
    tokens += account[period].totalTokens;
    requests += account[period].requests;
  }
  return `${tokens.toLocaleString()} tokens · ${requests.toLocaleString()} requests`;
}

interface AccountGroup {
  readonly id: string;
  readonly rows: readonly Account[];
  readonly label: string;
  readonly snapshotId: string;
}

/** A shared email groups local keys, not a verified vendor session. */
function accountGroups(accounts: readonly Account[]): AccountGroup[] {
  const groups = new Map<string, Account[]>();
  for (const account of accounts) {
    if (account.providerId !== "freepi") continue;
    const email = account.accountEmail?.trim().toLowerCase();
    const key = email ? JSON.stringify([account.tenantId, email]) : account.id;
    const group = groups.get(key);
    if (group) group.push(account);
    else groups.set(key, [account]);
  }
  return Array.from(groups, ([id, rows]) => {
    const first = rows[0]!;
    return { id, rows, label: first.accountEmail?.trim() || first.label || first.id.slice(0, 8), snapshotId: first.id };
  });
}

function VendorGroup({ group, renderAccounts, initiallyOpen }: {
  group: AccountGroup;
  renderAccounts: AccountsProps["renderAccounts"];
  initiallyOpen: boolean;
}) {
  const [expanded, setExpanded] = useState(initiallyOpen);
  const region = useId();
  const active = group.rows.filter((row) => row.status === "active").length;
  const status = active === group.rows.length ? "Active" : active ? active + " active" : "Inactive";
  const count = group.rows.filter((row) => row.credentialKind === "api_key").length;
  return <div className="fp-vendor">
    <Button variant="ghost" className="fp-toggle" aria-expanded={expanded} aria-controls={region}
      onClick={() => setExpanded(!expanded)}>
      <ChevronRight size={14} aria-hidden="true" />
      <strong>{group.label}</strong>
      <Badge tone={active === group.rows.length ? "ok" : "warn"} dot>{status}</Badge>
      <span>{count} API key{count === 1 ? "" : "s"}</span>
    </Button>
    <div id={region} hidden={!expanded}>{renderAccounts(group.rows)}</div>
  </div>;
}

export function FreepiAccounts({ accounts, onImport, renderAccounts }: AccountsProps) {
  const groups = accountGroups(accounts);
  const count = accounts.filter((row) => row.providerId === "freepi" && row.credentialKind === "api_key").length;
  return <section className="fp-accounts" aria-label="Freepi vendor accounts">
    <div className="fp-line">
      <div>
        <h3>API keys ({count})</h3>
        <span>API keys authenticate model requests.</span>
      </div>
      <div className="fp-actions">
        <Button size="sm" onClick={onImport} title="Paste an existing API key in Add Account">Import Existing Keys</Button>
        <VendorLink href={FREEPI_API_URL}>Create API Key</VendorLink>
      </div>
    </div>
    {groups.length === 0 && <p>Create a key on Freepi, then paste it into Add Account.</p>}
    {groups.map((group, index) => <VendorGroup key={group.id} group={group} initiallyOpen={index === 0}
      renderAccounts={renderAccounts} />)}
  </section>;
}

function FreepiUsage({ accounts }: { accounts: readonly Account[] }) {
  const groups = accountGroups(accounts);
  if (!groups.length) return null;
  return <Card className="fp-usage-card">
    <CardHeader title="Freepi usage summary" icon={<ProviderIcon icon="freepi" name="Freepi" size={16} />}
      subtitle="Gateway totals and manual allowance snapshots are separate."
      action={<VendorLink href={FREEPI_USAGE_URL}>Freepi usage</VendorLink>} />
    <CardBody>
      {groups.map(({ id, rows, label, snapshotId }) => <section key={id} className="fp-usage-group">
        <h3>{label}</h3>
        <div className="fp-usage" aria-label="Gateway usage for these keys">
          <strong>Gateway usage</strong>
          <span>Today: {gatewayUsage(rows, "usageToday")}</span>
          <span>All time: {gatewayUsage(rows, "usageAllTime")}</span>
        </div>
        <FreepiAllowance accountId={snapshotId} key={snapshotId} />
      </section>)}
    </CardBody>
  </Card>;
}

const formatCredits = (value: number | null): string => value === null ? "—" : value.toLocaleString("en-US");

/** Percent of the daily cap still available; `null` when either side is unknown. */
function remainingPercent(left: number | null, cap: number | null): number | null {
  if (left === null || cap === null || cap <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((left / cap) * 100)));
}

function AllowanceDial({ left, cap }: { readonly left: number | null; readonly cap: number | null }) {
  const percent = remainingPercent(left, cap);
  const radius = 26;
  const circumference = 2 * Math.PI * radius;
  const filled = percent === null ? 0 : (percent / 100) * circumference;
  return <div className="fp-dial">
    <svg width={64} height={64} viewBox="0 0 64 64" aria-hidden="true">
      <circle cx="32" cy="32" r={radius} fill="none" stroke="var(--border)" strokeWidth="5" />
      <circle cx="32" cy="32" r={radius} fill="none" stroke="var(--green)" strokeWidth="5"
        strokeLinecap="round" strokeDasharray={`${filled} ${circumference}`} transform="rotate(-90 32 32)" />
    </svg>
    <span>{percent === null ? "—" : `${percent}%`}</span>
  </div>;
}

function Metric({ label, value }: { readonly label: string; readonly value: string }) {
  return <div className="fp-metric">
    <div className="fp-metric-value">{value}</div>
    <div className="fp-metric-label">{label}</div>
  </div>;
}

/** Live allowance read through the linked dashboard session. Fails closed. */
function AllowanceBlock({ sessionId }: { readonly sessionId: string }) {
  const allowance = useFreepiAllowance(sessionId);
  if (allowance.isPending) {
    return <Inline gap="8px" style={{ color: "var(--text-secondary)", fontSize: "12px" }}>
      <Loader2 size={13} className="animate-spin" /> Reading the vendor dashboard…
    </Inline>;
  }
  if (allowance.data?.needsLogin) {
    return <Inline gap="8px" style={{ color: "var(--text-secondary)", fontSize: "12px" }}>
      <AlertTriangle size={13} /> Sign-in required. The linked session has expired. Link it again to refresh usage.
    </Inline>;
  }
  // A failed read and an unrecognized response both mean unknown, not zero.
  const data = allowance.isSuccess && allowance.data.available ? allowance.data : undefined;
  const quota = data?.allowance;
  const usage = data?.usage;
  const metrics = [
    ["Used today", quota?.used],
    ["Resets in", quota?.resetsIn],
    ["Requests today", usage?.requestsToday],
    ["Tokens today", usage?.tokensToday],
    ["Lifetime requests", usage?.lifetimeRequests],
    ["Credits balance", usage?.creditBalance],
    ["API keys", data?.keys.length || undefined],
    ["Suspended", data?.suspended ? "yes" : undefined],
  ] as const;
  return <Stack gap="10px">
    {quota && quota.left !== null && quota.cap !== null && quota.cap > 0 ? (
      <Inline gap="14px" align="center">
        <AllowanceDial left={quota.left} cap={quota.cap} />
        <Stack gap="2px">
          <span style={{ fontSize: "13px", fontWeight: 600 }}>
            {formatCredits(quota.left)} of {formatCredits(quota.cap)} credits left today
          </span>
          <span style={{ fontSize: "11px", color: "var(--text-secondary)" }}>
            Paid for by terminal ads · shared across all CLI sessions
          </span>
        </Stack>
      </Inline>
    ) : (
      <Inline wrap gap="8px" style={{ color: "var(--text-secondary)", fontSize: "12px" }}>
        <AlertTriangle size={13} aria-hidden="true" />
        <span>Daily allowance unavailable</span>
        <a href={FREEPI_USAGE_URL} target="_blank" rel="noopener noreferrer" style={{ textDecoration: "underline" }}>
          Check /usage in the Freepi CLI
        </a>
      </Inline>
    )}
    {metrics.some(([, value]) => value != null) ? (
      <div className="fp-metrics">
        {metrics.map(([label, value]) => value == null ? null : <Metric key={label} label={label}
          value={typeof value === "number" ? formatCredits(value) : value} />)}
      </div>
    ) : null}
  </Stack>;
}

function Identity({ session, hidden, busy, onForget }: {
  readonly session: FreepiVendorSession;
  readonly hidden: boolean;
  readonly busy: boolean;
  readonly onForget: () => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const region = useId();
  return <Stack gap="6px" style={{ fontSize: "12px", minWidth: 0 }}>
    <Inline wrap justify="space-between" gap="8px">
      <Button variant="ghost" aria-expanded={expanded} aria-controls={region}
        onClick={() => setExpanded((open) => !open)}
        style={{ minWidth: 0, height: "auto", justifyContent: "flex-start", flexWrap: "wrap", padding: "6px 0" }}>
        <ChevronRight size={14} aria-hidden="true" style={{ transform: expanded ? "rotate(90deg)" : undefined }} />
        <span style={{ overflowWrap: "anywhere", textAlign: "left" }}>{hidden ? "••••@••••" : session.email}</span>
        <Badge tone={session.status === "connected" ? "info" : "warn"}>
          {session.status === "connected" ? "Linked" : "Sign-in required"}
        </Badge>
        <span style={{ fontSize: "11px", color: "var(--text-secondary)" }}>Dashboard session</span>
      </Button>
      <Button variant="secondary" size="sm" disabled={busy} onClick={onForget}
        title="Forget the saved dashboard session only">Forget session</Button>
    </Inline>
    <div id={region} hidden={!expanded}>
      {expanded ? <Stack gap="4px" style={{ color: "var(--text-secondary)", overflowWrap: "anywhere", marginBottom: "8px" }}>
        <span>Linked {new Date(session.connectedAt).toLocaleString()}</span>
        {!hidden && session.referralCode ? <span>Referral: {session.referralCode}</span> : null}
        <span>Allowance and usage appear below. API keys are managed separately.</span>
      </Stack> : null}
    </div>
  </Stack>;
}

/** Paste-a-cookie-bundle dialog for linking a signed-in dashboard session. */
function LinkSessionDialog({ onClose }: { readonly onClose: () => void }) {
  const link = useLinkFreepiSession();
  const [email, setEmail] = useState("");
  const [raw, setRaw] = useState("");
  const [error, setError] = useState<string | null>(null);

  /**
   * Accepts the browser's cookie list as pasted: `name<TAB>value` per line, or
   * `name=value; name=value`. Both are what a devtools cookie pane copies as.
   */
  const parseCookies = (input: string): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const line of input.split(/\r?\n/)) {
      const tab = line.indexOf("\t");
      if (tab > 0) {
        const name = line.slice(0, tab).trim();
        const value = line.slice(tab + 1).split("\t")[0]!.trim();
        if (name.length > 0 && value.length > 0) out[name] = value;
        continue;
      }
      for (const pair of line.split(";")) {
        const eq = pair.indexOf("=");
        if (eq <= 0) continue;
        const name = pair.slice(0, eq).trim();
        const value = pair.slice(eq + 1).trim();
        if (name.length > 0 && value.length > 0) out[name] = value;
      }
    }
    return out;
  };

  const submit = () => {
    setError(null);
    const cookies = parseCookies(raw);
    if (!("__session" in cookies) || !("__client_uat" in cookies)) {
      setError("The bundle needs both __session and __client_uat.");
      return;
    }
    link.mutate({ email, cookies }, {
      onSuccess: () => {
        toast.success("Freepi session linked");
        onClose();
      },
      onError: (cause) => setError(getErrorMessage(cause, "Could not link the session")),
    });
  };

  return <Dialog open onClose={onClose} title="Link a Freepi session">
    <Stack gap="14px">
      <p style={{ fontSize: "12px", color: "var(--text-secondary)", margin: 0 }}>
        Sign in at{" "}
        <a href="https://freepi.ai/sign-in" target="_blank" rel="noreferrer" style={{ color: "var(--accent)" }}>
          freepi.ai/sign-in
        </a>{" "}
        — new accounts should open{" "}
        <a href={FREEPI_SIGN_UP} target="_blank" rel="noreferrer" style={{ color: "var(--accent)" }}>
          the referral link
        </a>{" "}
        (code <code>{FREEPI_REF}</code>) so the daily allowance is credited. Then copy the{" "}
        <code>__session</code> and <code>__client_uat</code> cookies from devtools and paste them below.
      </p>
      <Stack gap="6px">
        <label style={{ fontSize: "12px", fontWeight: 600 }}>Account email</label>
        <Input value={email} onChange={(event) => setEmail(event.target.value)} placeholder="you@example.com" />
      </Stack>
      <Stack gap="6px">
        <label style={{ fontSize: "12px", fontWeight: 600 }}>Cookie bundle</label>
        <textarea value={raw} onChange={(event) => setRaw(event.target.value)} rows={6}
          placeholder={"__session\teyJhbGciOi...\n__client_uat\t1797138429"}
          style={{
            width: "100%", fontFamily: "var(--font-mono, monospace)", fontSize: "11px", padding: "8px",
            borderRadius: "8px", border: "1px solid var(--border)", background: "var(--surface-2)",
            color: "var(--text-primary)", resize: "vertical",
          }} />
      </Stack>
      {error !== null ? <span style={{ fontSize: "12px", color: "var(--red)" }}>{error}</span> : null}
      <Inline justify="flex-end" gap="8px">
        <Button variant="secondary" size="sm" onClick={onClose} disabled={link.isPending}>Cancel</Button>
        <Button variant="primary" size="sm" onClick={submit}
          disabled={link.isPending || email.trim().length === 0 || raw.trim().length === 0}>
          {link.isPending ? "Verifying…" : "Link session"}
        </Button>
      </Inline>
    </Stack>
  </Dialog>;
}

/** Live dashboard sessions: link, forget, and the allowance each one reads. */
function FreepiSessions() {
  const sessions = useFreepiSessions();
  const unlink = useUnlinkFreepiSession();
  const client = useQueryClient();
  const [linking, setLinking] = useState(false);
  const [forget, setForget] = useState<FreepiVendorSession | null>(null);
  const [hidden, setHidden] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const identities = sessions.data?.sessions ?? [];
  const refresh = async () => {
    setRefreshing(true);
    try {
      const result = await sessions.refetch();
      if (result.isSuccess) {
        await Promise.all(result.data.sessions.map(({ id }) =>
          client.invalidateQueries({ queryKey: queryKeys.quota.freepiAllowance(id), exact: true })));
      }
    } finally {
      setRefreshing(false);
    }
  };
  return <Card className="fp-sessions">
    <CardHeader title="Freepi allowance" subtitle="Daily allowance and vendor usage"
      icon={<ProviderIcon icon="freepi" name="Freepi" size={16} />}
      action={<Inline wrap gap="8px">
        {identities.length ? <Badge tone="info">{identities.length} linked</Badge> : null}
        {identities.length ? <Button variant="secondary" size="sm"
          icon={hidden ? <Eye size={13} /> : <EyeOff size={13} />} aria-pressed={hidden}
          onClick={() => setHidden((current) => !current)}>
          {hidden ? "Show emails" : "Hide emails"}
        </Button> : null}
        <Button variant="secondary" size="sm" icon={<Link2 size={13} />}
          disabled={unlink.isPending} onClick={() => setLinking(true)}>Link session</Button>
        <Button variant="secondary" size="sm"
          icon={<RefreshCw size={13} className={refreshing || sessions.isFetching ? "animate-spin" : ""} />}
          disabled={refreshing || sessions.isFetching} onClick={() => void refresh()}>Refresh</Button>
      </Inline>} />
    <CardBody>
      {sessions.isPending ? (
        <Inline gap="8px" style={{ color: "var(--text-secondary)", fontSize: "12px" }}>
          <Loader2 size={13} className="animate-spin" /> Loading…
        </Inline>
      ) : sessions.isError ? (
        <span style={{ fontSize: "12px", color: "var(--text-secondary)" }}>Could not read vendor sessions. Try Refresh.</span>
      ) : !identities.length ? (
        <Stack gap="4px" style={{ fontSize: "12px", color: "var(--text-secondary)" }}>
          <strong>No Freepi session linked</strong>
          <span>Use Link session to view allowance and usage. API keys work independently.</span>
        </Stack>
      ) : (
        <Stack gap="8px">
          {identities.map((session) => <Stack key={session.id} gap="10px" className="fp-session-row">
            <Identity session={session} hidden={hidden} busy={unlink.isPending}
              onForget={() => setForget(session)} />
            <AllowanceBlock sessionId={session.id} />
          </Stack>)}
        </Stack>
      )}
    </CardBody>
    {linking ? <LinkSessionDialog onClose={() => setLinking(false)} /> : null}
    {forget ? <ConfirmDialog open danger title="Forget this Freepi session?"
      message="Only the saved dashboard session will be removed. Your gateway API keys will stay in place."
      confirmLabel="Forget session" onClose={() => setForget(null)}
      onConfirm={async () => {
        await unlink.mutateAsync(forget.id);
        toast.success("Freepi session forgotten");
      }} /> : null}
  </Card>;
}

const contextFormat = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 });

type Registry = readonly ModelCatalogEntry[] | undefined;

// Discovery is evidence of a previous sync, not a live inference or quota check.
// A disabled wire must not hide another enabled route for the same exact id.
function catalogStatus(id: string, registry: Registry) {
  if (!registry) return <Badge>Status unknown</Badge>;
  const matches = registry.filter((row) => row.provider === "freepi" && row.modelId === id);
  if (!matches.length) return <Badge>Catalog only</Badge>;
  const enabled = matches.filter((row) => row.enabled === true);
  if (!enabled.length) return <Badge tone="warn">Disabled</Badge>;
  if (enabled.some((row) => row.source === "discovered")) return <Badge tone="ok">Discovered</Badge>;
  if (enabled.some((row) => row.source === "builtin")) return <Badge tone="info">Bundled</Badge>;
  if (enabled.some((row) => row.source === "manual")) return <Badge tone="info">Manual</Badge>;
  return <Badge tone="info">Registered</Badge>;
}

const categoryLabels: Record<FreepiCatalogModel["group"], string> = {
  unlimited: "No daily limit", allowance: "Daily allowance", credits: "Premium credits", defense: "Defense",
};

function CatalogCard({ model, registry }: { model: FreepiCatalogModel; registry: Registry }) {
  const command = /^[a-z0-9][a-z0-9._-]*$/i.test(model.id) ? `freepi --ref ${FREEPI_REF} --model ${model.id}` : null;
  const rate = model.allowanceMultiplier == null
    ? model.group === "unlimited" ? "Free" : "—"
    : "~" + model.allowanceMultiplier + "×";
  return <li className="model-card fp-model">
    <div className="fp-model-heading">
      <span className="fp-model-icon"><Bot size={14} aria-hidden="true" /></span>
      <div className="fp-model-title">
        <strong>{model.name}</strong>
        <code>{model.id}</code>
      </div>
      <span className="fp-model-rate">{rate}</span>
    </div>
    <div className="fp-facts">
      {model.reasoning && <span role="img" aria-label="Reasoning" title="Reasoning"><Brain size={12} color="var(--purple)" /></span>}
      {model.vision && <span role="img" aria-label="Vision" title="Vision"><Eye size={12} color="var(--status-info)" /></span>}
      {model.toolCall && <span role="img" aria-label="Tool calling" title="Tool calling"><Wrench size={12} color="var(--orange)" /></span>}
      {model.contextLimit != null && <span>{contextFormat.format(model.contextLimit)} context</span>}
      {model.intelligence != null && <span>· Intelligence {model.intelligence}</span>}
      {model.contextLimit == null && model.intelligence == null && !model.reasoning && !model.vision && !model.toolCall
        && <span>Specifications not listed</span>}
    </div>
    <div className="fp-model-footer">
      {model.maker && <span>{model.maker}</span>}
      {command && <ClipboardButton size="sm" variant="ghost" value={command} label="Copy CLI" title={command}
        aria-label={"Copy CLI for " + model.name} />}
      {catalogStatus(model.id, registry)}
    </div>
  </li>;
}

function Catalog({ registry }: { registry: Registry }) {
  const catalog = useFreepiCatalog();
  const [selected, setSelected] = useState<FreepiCatalogModel["group"]>("unlimited");
  const gridId = useId();
  const groups = catalog.data?.groups ?? [];
  const group = groups.find((item) => item.id === selected) ?? groups[0];
  return <Card className="fp-catalog">
    <CardHeader title="Freepi models" icon={<ProviderIcon icon="freepi" name="Freepi" size={16} />}
      subtitle={group ? group.title + " · " + group.models.length + (group.models.length === 1 ? " model" : " models") : "Published models"}
      action={group ? <div className="fp-categories" role="group" aria-label="Model category">
        {groups.map((item) => <Button key={item.id} size="sm" variant={item.id === group.id ? "primary" : "secondary"}
          aria-pressed={item.id === group.id} aria-controls={gridId} title={item.note}
          onClick={() => setSelected(item.id)}>
          {categoryLabels[item.id]} <span>{item.models.length}</span>
        </Button>)}
      </div> : null} />
    <CardBody>
      {catalog.isPending ? <span role="status">Loading catalog…</span> : catalog.isError ? (
        <div role="alert">Catalog unavailable. <Button size="sm" onClick={() => void catalog.refetch()}>Retry</Button></div>
      ) : !group ? <span>No models listed.</span> : <>
        <ul className="fp-grid" id={gridId} aria-label={group.title}>
          {group.models.map((model) => <CatalogCard key={model.id} model={model} registry={registry} />)}
        </ul>
        <div className="fp-catalog-source">
          <a href="https://freepi.ai/models" target="_blank" rel="noopener noreferrer">Official catalog</a>
          <span>{group.id === "unlimited" ? "Limited-time offer." : group.note}</span>
          <span>Rates are estimates. Saved models do not guarantee API access.</span>
        </div>
      </>}
    </CardBody>
  </Card>;
}

export function FreepiCard({ providerId, registry, accounts }: {
  providerId: string; registry: Registry; accounts: readonly Account[];
}) {
  return supportsFreepi(providerId) ? <>
    <FreepiUsage accounts={accounts} />
    <FreepiSessions />
    <Catalog registry={registry} />
  </> : null;
}
