import { Bot, Brain, ChevronRight, ExternalLink, Eye, Wrench } from "lucide-react";
import { useId, useState, type ReactNode } from "react";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { ProviderIcon } from "../../components/ProviderIcon";
import { Card, CardBody, CardHeader } from "../../components/ui/card";
import { ClipboardButton } from "../../components/patterns/clipboard-button";
import type { ModelCatalogEntry, ProviderAccountResponse } from "../../lib/contracts";
import { useFreepiCatalog, type FreepiCatalogModel } from "../../lib/hooks/freepi";
import { FREEPI_API_URL, FREEPI_REF, FREEPI_SIGN_IN, FREEPI_USAGE_URL } from "./freepi-links";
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
    <VendorLink href={FREEPI_SIGN_IN}>Register Account</VendorLink>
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

/** A shared email groups local keys, not a verified vendor session. */
function accountGroups(accounts: readonly Account[]) {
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
  group: ReturnType<typeof accountGroups>[number];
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
    <Catalog registry={registry} />
  </> : null;
}
