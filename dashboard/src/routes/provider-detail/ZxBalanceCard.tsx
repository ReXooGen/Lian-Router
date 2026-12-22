import { useEffect, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { CalendarClock, Check, CircleAlert, KeyRound, Loader2, Plus, RefreshCw, Trash2, Wallet } from "lucide-react";
import { Badge } from "../../components/ui/badge";
import { Button } from "../../components/ui/button";
import { Card, CardBody, CardHeader } from "../../components/ui/card";
import { Dialog } from "../../components/ui/dialog";
import { Input } from "../../components/ui/input";
import { Inline } from "../../components/ui/inline";
import { EmptyState } from "../../components/ui/state";
import { getErrorMessage } from "../../lib/helpers";
import { toast } from "../../lib/toast";
import { useZxActions, useZxAutoClaim, useZxBalance, type ZxCookieImportResult, type ZxSessionBalance, type ZxTokenRow } from "../../lib/hooks/zx";
import { queryKeys } from "../../lib/query-keys";
import { ZxRenewDialog } from "./ZxRenewDialog";
import { parseZxCredentialBatch } from "../../lib/zx-batch-credentials";
import { parseZxCookieBatch } from "../../lib/zx-batch-cookies";
import { zxPublicAiExchange } from "../../lib/zx-exchange";
import { buildZxLauncherScript } from "../../lib/zx-browser-launch";

export function supportsZx(providerId: string): boolean { return providerId.trim().toLowerCase() === "zx"; }

const ZX_VENDOR_AUTH_URL: Readonly<Record<"login" | "register", string>> = {
  login: "https://api.12zx.net/login",
  register: "https://api.12zx.net/register",
};

/** Downloads the fresh-profile launcher (.cmd, double-click to run) for the operator's own PC. */
export function downloadZxLauncher(entry: "login" | "register"): void {
  const script = buildZxLauncherScript(ZX_VENDOR_AUTH_URL[entry]);
  const blob = new Blob([script], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = entry === "register" ? "zx-register-fresh.cmd" : "zx-login-fresh.cmd";
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}


export function formatZxBalance(balance: number, quotaPerUnit: number | null): { readonly quota: string; readonly usd: string | null } {
  return {
    quota: `${balance.toLocaleString()} quota`,
    usd: quotaPerUnit !== null && quotaPerUnit > 0
      ? `$${(balance / quotaPerUnit).toFixed(2)}`
      : null,
  };
}

export function formatZxCountdown(expiresAt: number | null, now = Date.now()): string {
  if (expiresAt === null || expiresAt <= 0) return "No expiry";
  const seconds = Math.max(0, Math.floor(expiresAt - Math.floor(now / 1000)));
  if (seconds === 0) return "Expired";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = seconds % 60;
  return `${hours}h ${minutes}m ${remainder}s`;
}

function TokenExpiry({ token }: { readonly token: ZxTokenRow }): ReactNode {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (token.expiresAt === null || token.expiresAt <= 0) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [token.expiresAt]);
  const remaining = token.expiresAt === null || token.expiresAt <= 0 ? null : token.expiresAt - Math.floor(now / 1000);
  return <span style={{ fontFamily: "var(--font-mono)", color: remaining !== null && remaining < 3600 ? "var(--red)" : "var(--text-secondary)" }}>{formatZxCountdown(token.expiresAt, now)}</span>;
}

function QuotaExpiry({ quota }: { readonly quota: NonNullable<ZxSessionBalance["quota"]> }): ReactNode {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (quota.nearestExpiryAt === null || quota.nearestExpiryAt <= 0) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [quota.nearestExpiryAt]);
  if (quota.nearestExpiryAt === null || quota.nearestExpiryAt <= 0) return <span style={{ color: "var(--text-tertiary)" }}>No expiry</span>;
  const remaining = quota.nearestExpiryAt - Math.floor(now / 1000);
  return <span style={{ fontFamily: "var(--font-mono)", color: remaining < 3600 ? "var(--red)" : "var(--text-primary)" }}>{formatZxCountdown(quota.nearestExpiryAt, now)}</span>;
}

function ZxConnectDialog({ open, onClose, onLinked, authEntry = null }: { readonly open: boolean; readonly onClose: () => void; readonly onLinked: () => void; readonly authEntry?: "login" | "register" | null }): ReactNode {
  const actions = useZxActions();
  const [accessToken, setAccessToken] = useState("");
  const [webCookie, setWebCookie] = useState("");
  const [error, setError] = useState<string | null>(null);
  const entries = parseZxCredentialBatch(accessToken);
  const candidates = entries.length > 0 ? entries : accessToken.trim() ? [{ accessToken: accessToken.trim(), ...(webCookie.trim() ? { webCookie: webCookie.trim() } : {}) }] : [];
  useEffect(() => { if (open) { setAccessToken(""); setWebCookie(""); setError(null); } }, [open]);
  const paste = async () => {
    try {
      setAccessToken(await navigator.clipboard.readText());
      setError(null);
    } catch {
      setError("Clipboard access denied");
    }
  };
  const submit = async (event: React.FormEvent) => {
    event.preventDefault(); setError(null);
    const failed: string[] = [];
    let linked = 0;
    for (const [index, entry] of candidates.entries()) {
      try {
        const result = await actions.link.mutateAsync({ accessToken: entry.accessToken, ...((entry.webCookie ?? (candidates.length === 1 ? webCookie.trim() : "")) ? { webCookie: entry.webCookie ?? webCookie.trim() } : {}) });
        linked += 1;
        if (candidates.length === 1) toast.success("12ZX connected", result.session.username);
      } catch (cause) { failed.push(`Account ${index + 1}: ${getErrorMessage(cause, "12ZX login could not be verified")}`); }
    }
    if (linked > 0) onLinked();
    if (failed.length > 0) { setError(`${linked} connected; ${failed.length} failed. ${failed.slice(0, 3).join(" · ")}`); return; }
    setAccessToken(""); setWebCookie("");
    if (candidates.length > 1) toast.success(`${linked} 12ZX accounts connected`);
    onClose();
  };
  return <Dialog open={open} onClose={onClose} title="Add 12ZX accounts (session + cookie)" description="Connect one or many API sessions. Include each account's web cookie in the same block to enable points exchange.">
    <form onSubmit={(event) => void submit(event)} style={{ display: "grid", gap: 12 }}>
      <p style={{ margin: 0, fontSize: 12, color: "var(--text-secondary)" }}>The gateway cannot pass Cloudflare Turnstile from its datacenter IP, and a normal tab reuses your existing 12ZX login. Download the launcher and double-click it on your PC: it opens Chrome/Edge/Brave with a <strong>throwaway profile</strong> (no saved 12ZX login), waits until you sign in, then copies the fresh <code>access_token</code> + web cookie to your clipboard. Click <strong>Paste</strong> below to fill the dialog. Tokens and cookies are encrypted at rest.</p>
      <Inline gap="8px" style={{ flexWrap: "wrap" }}><Button type="button" variant="secondary" size="sm" onClick={() => downloadZxLauncher(authEntry ?? "login")}>Download {authEntry === "register" ? "register" : "login"} fresh-profile launcher (.cmd)</Button><a href={ZX_VENDOR_AUTH_URL[authEntry ?? "login"]} target="_blank" rel="noreferrer" style={{ fontSize: 12 }}>Open in tab instead</a></Inline>
      <label style={{ display: "grid", gap: 5, fontSize: 12 }}>Access token + web cookie — one block per account</label>
      <Inline gap="8px" align="flex-start"><textarea required value={accessToken} onChange={event => setAccessToken(event.target.value)} rows={5} autoComplete="off" spellCheck={false} aria-label="12ZX access tokens and web cookies" placeholder={"access_token: ...\\nweb_cookie: ...\\n\\naccess_token: ...\\nweb_cookie: ..."} style={{ flex: 1, minWidth: 0, resize: "vertical", background: "var(--surface-2)", color: "var(--text-primary)", border: "1px solid var(--inner-border)", borderRadius: 8, padding: 9, fontFamily: "var(--font-mono)", fontSize: 11 }} /><Button type="button" variant="secondary" size="sm" onClick={() => void paste()}>Paste</Button></Inline>
      <p style={{ margin: "-6px 0 0", fontSize: 11, color: "var(--text-tertiary)" }}>Paste one block per account or a JSON array. Detected: {candidates.length} account{candidates.length === 1 ? "" : "s"}. Each web cookie must belong to the API token in its block.</p>
      <label style={{ display: "grid", gap: 5, fontSize: 12 }}>Optional web cookie for one raw access token<textarea value={webCookie} onChange={event => setWebCookie(event.target.value)} rows={2} autoComplete="off" spellCheck={false} placeholder="__Secure-next-auth.session-token value" style={{ resize: "vertical", background: "var(--surface-2)", color: "var(--text-primary)", border: "1px solid var(--inner-border)", borderRadius: 8, padding: 9, fontFamily: "var(--font-mono)", fontSize: 11 }} /></label>
      {error ? <p role="alert" style={{ margin: 0, color: "var(--red)", fontSize: 12 }}>{error}</p> : null}
      <Inline justify="flex-end" gap="8px"><Button type="button" variant="secondary" onClick={onClose}>Cancel</Button><Button type="submit" disabled={candidates.length === 0 || actions.link.isPending}>{actions.link.isPending ? "Verifying…" : candidates.length > 1 ? `Connect ${candidates.length} accounts` : "Connect account"}</Button></Inline>
    </form>
  </Dialog>;
}

const COOKIE_IMPORT_CODES: Readonly<Record<string, string>> = {
  duplicate_cookie: "duplicate in this paste",
  invalid_cookie: "invalid or incomplete cookie",
  no_matching_session: "no stored 12ZX account matches this cookie",
  replaced: "replaced the previous cookie",
};

function ZxCookieBatchDialog({ open, onClose, onImported }: { readonly open: boolean; readonly onClose: () => void; readonly onImported: () => void }): ReactNode {
  const actions = useZxActions();
  const [raw, setRaw] = useState("");
  const [results, setResults] = useState<readonly ZxCookieImportResult[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const entries = parseZxCookieBatch(raw);
  useEffect(() => { if (open) { setRaw(""); setResults(null); setError(null); } }, [open]);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault(); setError(null);
    try {
      const response = await actions.addWebCookies.mutateAsync(entries);
      setResults(response.results);
      const linked = response.results.filter(item => item.linked).length;
      if (linked > 0) onImported();
      if (linked > 0) toast.success(`${linked} web session${linked === 1 ? "" : "s"} linked`, "Points exchange is ready for those accounts.");
      if (linked < response.results.length) setError(`${response.results.length - linked} of ${response.results.length} cookies were not linked.`);
    } catch (cause) { setError(getErrorMessage(cause, "12ZX web cookies could not be imported")); }
  };
  return <Dialog open={open} onClose={onClose} title="Link 12ZX web cookies (batch)" description="One account per line. Cookies are matched to stored accounts by the 12ZX account they belong to.">
    <form onSubmit={(event) => void submit(event)} style={{ display: "grid", gap: 12 }}>
      <p style={{ margin: 0, fontSize: 12, color: "var(--text-secondary)" }}>Sign in at <a href="https://www.12zx.net" target="_blank" rel="noreferrer">www.12zx.net</a> for each account, then paste the whole <code>Cookie:</code> header (or just the session token). Cookies are encrypted at rest.</p>
      <textarea required value={raw} onChange={event => { setRaw(event.target.value); setResults(null); }} rows={6} autoComplete="off" spellCheck={false} aria-label="12ZX web cookie headers" placeholder={"__Secure-next-auth.session-token=…; __Host-next-auth.csrf-token=…\n__Secure-next-auth.session-token=…"} style={{ resize: "vertical", background: "var(--surface-2)", color: "var(--text-primary)", border: "1px solid var(--inner-border)", borderRadius: 8, padding: 9, fontFamily: "var(--font-mono)", fontSize: 11 }} />
      <p style={{ margin: 0, fontSize: 11, color: "var(--text-tertiary)" }}>Detected: {entries.length} cookie{entries.length === 1 ? "" : "s"}. Matching uses the account email or 12ZX user id, so the cookie must come from the account already linked here.</p>
      {results ? <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, display: "grid", gap: 4 }}>{results.map(item => <li key={item.index} style={{ color: item.linked ? "var(--text-secondary)" : "var(--red)" }}>Line {item.index + 1}: {item.linked ? `linked ${item.username ?? "account"}` : (COOKIE_IMPORT_CODES[item.code ?? ""] ?? item.code ?? "rejected")}</li>)}</ul> : null}
      {error ? <p role="alert" style={{ margin: 0, color: "var(--red)", fontSize: 12 }}>{error}</p> : null}
      <Inline justify="flex-end" gap="8px"><Button type="button" variant="secondary" onClick={onClose}>Close</Button><Button type="submit" disabled={entries.length === 0 || actions.addWebCookies.isPending}>{actions.addWebCookies.isPending ? "Verifying…" : entries.length > 1 ? `Link ${entries.length} cookies` : "Link cookie"}</Button></Inline>
    </form>
  </Dialog>;
}

function ZxTokenCreator({ sessionId, onClose }: { readonly sessionId: string; readonly onClose: () => void }): ReactNode {
  const actions = useZxActions();
  const [name, setName] = useState("");
  const [hours, setHours] = useState(24);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ preview: string; expiresAt: number } | null>(null);
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const timer = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(timer); }, []);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault(); setError(null);
    try {
      const result = await actions.createKey.mutateAsync({ sessionId, name: name.trim() || crypto.randomUUID().replaceAll("-", "").slice(0, 12), expiresInHours: hours });
      setCreated({ preview: result.token.keyPreview, expiresAt: result.token.expiresAt });
      toast.success("API key created", "The vendor key is linked to the ZX provider.");
    } catch (cause) { setError(getErrorMessage(cause, "12ZX API key creation failed")); }
  };
  return <Dialog open onClose={onClose} title="Create 12ZX API key" description="Vendor API keys are limited to 24 hours and linked into the ZX provider.">
    {created ? <div style={{ display: "grid", gap: 12 }}><div role="status" style={{ padding: 12, border: "1px solid var(--inner-border)", borderRadius: 10 }}><Inline gap="8px"><Check size={14} color="var(--green)" /><strong>Key created</strong></Inline><p style={{ fontFamily: "var(--font-mono)", wordBreak: "break-all" }}>{created.preview}</p><p style={{ margin: 0, color: "var(--text-secondary)", fontSize: 12 }}>Expires in {formatZxCountdown(created.expiresAt, now)}. Full key is not shown again.</p></div><Inline justify="flex-end"><Button onClick={onClose}>Done</Button></Inline></div> : <form onSubmit={(event) => void submit(event)} style={{ display: "grid", gap: 12 }}>
      <Input label="Key name" value={name} onChange={event => setName(event.target.value)} placeholder="Leave empty for a random name" maxLength={100} />
      <label style={{ display: "grid", gap: 5, fontSize: 12 }}>Expires after<select value={hours} onChange={event => setHours(Number(event.target.value))} style={{ minHeight: 36, background: "var(--surface-2)", color: "var(--text-primary)", border: "1px solid var(--inner-border)", borderRadius: 8, padding: "0 10px" }}>{[1, 6, 12, 24].map(value => <option key={value} value={value}>{value} hours</option>)}</select></label>
      <p style={{ margin: 0, fontSize: 12, color: "var(--text-secondary)" }}><CalendarClock size={13} style={{ verticalAlign: "-2px" }} /> Expiry countdown preview: {formatZxCountdown(Math.floor(now / 1000) + hours * 3600, now)}</p>
      {error ? <p role="alert" style={{ margin: 0, color: "var(--red)", fontSize: 12 }}>{error}</p> : null}
      <Inline justify="flex-end" gap="8px"><Button type="button" variant="secondary" onClick={onClose}>Cancel</Button><Button type="submit" disabled={actions.createKey.isPending}>{actions.createKey.isPending ? "Creating…" : "Create key"}</Button></Inline>
    </form>}
  </Dialog>;
}

function ZxWebCookieDialog({ sessionId, onClose }: { readonly sessionId: string; readonly onClose: () => void }): ReactNode {
  const actions = useZxActions();
  const [webCookie, setWebCookie] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setWebCookie(""); setError(null); }, [sessionId]);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    try {
      await actions.addWebCookie.mutateAsync({ sessionId, webCookie: webCookie.trim() });
      toast.success("Web session linked", "12ZX points exchange is ready to check.");
      onClose();
    } catch (cause) {
      setError(getErrorMessage(cause, "12ZX web session could not be verified"));
    }
  };
  return <Dialog open onClose={onClose} title="Link 12ZX web session" description="Paste the www.12zx.net session cookie for this same account. The API login is rechecked before linking; the cookie is encrypted at rest.">
    <form onSubmit={event => void submit(event)} style={{ display: "grid", gap: 12 }}>
      <label style={{ display: "grid", gap: 5, fontSize: 12 }}>Web session cookie<textarea required value={webCookie} onChange={event => setWebCookie(event.target.value)} rows={3} autoComplete="off" spellCheck={false} placeholder="__Secure-next-auth.session-token value" style={{ resize: "vertical", background: "var(--surface-2)", color: "var(--text-primary)", border: "1px solid var(--inner-border)", borderRadius: 8, padding: 9, fontFamily: "var(--font-mono)", fontSize: 11 }} /></label>
      {error ? <p role="alert" style={{ margin: 0, color: "var(--red)", fontSize: 12 }}>{error}</p> : null}
      <Inline justify="flex-end" gap="8px"><Button type="button" variant="secondary" onClick={onClose}>Cancel</Button><Button type="submit" disabled={!webCookie.trim() || actions.addWebCookie.isPending}>{actions.addWebCookie.isPending ? "Verifying…" : "Verify and enable exchange"}</Button></Inline>
    </form>
  </Dialog>;
}

function SessionPanel({ row, onCreate, quotaPerUnit }: { readonly row: ZxSessionBalance; readonly onCreate: (sessionId: string) => void; readonly quotaPerUnit: number | null }): ReactNode {
  const actions = useZxActions();
  const client = useQueryClient();
  const session = row.session;
  const [points, setPoints] = useState("");
  const [linkCookieOpen, setLinkCookieOpen] = useState(false);
  const [renewTarget, setRenewTarget] = useState<"quota" | "token" | null>(null);
  const refreshAfterRenew = () => { void client.invalidateQueries({ queryKey: queryKeys.zx.balance }); };
  const exchange = async () => {
    const amount = Number(points);
    if (!Number.isSafeInteger(amount) || amount < 1) { toast.error("Invalid points", "Enter a positive whole number."); return; }
    try { await actions.exchange.mutateAsync({ sessionId: session.id, points: amount }); toast.success("Exchange requested", "12ZX accepted the points exchange."); }
    catch (error) { toast.error("Exchange failed", getErrorMessage(error)); }
  };
  return <><section style={{ display: "grid", gap: 10, padding: 12, border: "1px solid var(--inner-border)", borderRadius: 10 }}>
    <Inline gap="8px" style={{ flexWrap: "wrap" }}>
      <Button size="sm" variant="secondary" icon={<RefreshCw size={12} />} disabled={row.quota?.quotaRenewLocked === true} title={row.quota?.quotaRenewLocked === true ? "Renewal is locked by 12ZX administration" : "Renew the public balance for 24 hours through Cloudflare verification"} onClick={() => setRenewTarget("quota")}>Renew balance</Button>
      <span style={{ fontSize: 11, color: "var(--text-tertiary)" }}>{row.quota?.quotaRenewLocked === true ? "Balance renewal is locked by 12ZX administration." : "Balance renewal opens the vendor page in a popup to complete Cloudflare verification."}</span>
    </Inline>
    <Inline justify="space-between" gap="8px"><div><strong style={{ fontSize: 13 }}>{session.username}</strong><div style={{ color: "var(--text-tertiary)", fontSize: 11 }}>{session.email ?? "Email not reported"} · linked {new Date(session.connectedAt).toLocaleString()}</div></div><Inline gap="6px">{session.hasWebCookie && session.webCookieState !== "expired" ? <Badge tone="ok">Web linked</Badge> : <Button size="sm" variant="secondary" icon={<Wallet size={12} />} onClick={() => setLinkCookieOpen(true)}>{session.webCookieState === "expired" ? "Reconnect web session" : "Enable exchange"}</Button>}<Button size="sm" variant="secondary" icon={<Plus size={12} />} onClick={() => onCreate(session.id)}>New key</Button><Button size="sm" variant="ghost" icon={actions.removeSession.isPending ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />} onClick={() => actions.removeSession.mutate(session.id, { onSuccess: () => toast.success("Session removed") })} title="Remove linked session" /></Inline></Inline>
    {!row.available ? <Inline gap="6px"><CircleAlert size={14} color="var(--red)" /><span style={{ fontSize: 12, color: "var(--red)" }}>{row.error ?? "Session unavailable"}</span></Inline> : <>
      <Inline gap="18px" style={{ flexWrap: "wrap" }}><span style={{ fontSize: 12 }}>Balance <strong>{row.quota ? formatZxBalance(row.quota.balance, quotaPerUnit).quota : "—"}</strong>{row.quota ? <span style={{ marginLeft: 5, color: "var(--text-secondary)" }}>({formatZxBalance(row.quota.balance, quotaPerUnit).usd ?? "USD unavailable"})</span> : null}</span>{row.quota ? <span style={{ fontSize: 12 }}>Quota expiry <QuotaExpiry quota={row.quota} />{row.quota.expiringQuota24h > 0 ? <span style={{ marginLeft: 5, color: "var(--text-secondary)" }}>(within 24h {formatZxBalance(row.quota.expiringQuota24h, quotaPerUnit).usd ?? formatZxBalance(row.quota.expiringQuota24h, quotaPerUnit).quota})</span> : null}</span> : null}<span style={{ fontSize: 12 }}>Check-in <strong>{row.checkin?.claimedToday ? "Claimed today" : row.checkin?.enabled ? "Available" : "Unavailable"}</strong></span><span style={{ fontSize: 12 }}>Reward <strong>{row.checkin?.rewardPoints ?? 0} points</strong></span><Button size="sm" variant="secondary" icon={<Check size={12} />} disabled={row.checkin?.claimedToday || !row.checkin?.enabled || actions.checkin.isPending} onClick={() => actions.checkin.mutate(session.id, { onSuccess: () => toast.success("Check-in complete") })}>Check in</Button></Inline>
      {(row.tokens?.length ?? 0) > 0 ? <div style={{ display: "grid", gap: 6 }}>{row.tokens!.map(token => <TokenRow key={token.id} sessionId={session.id} token={token} keyLocked={row.quota?.keyRenewLocked === true} onRenew={() => setRenewTarget("token")} />)}</div> : <p style={{ margin: 0, color: "var(--text-tertiary)", fontSize: 12 }}>No API keys linked yet.</p>}
      {(() => {
        const exchangeState = row.exchange
          ? zxPublicAiExchange({ available: row.exchange.available, level: row.exchange.level, offers: row.exchange.offers })
          : null;
        const available = exchangeState?.available ?? 0;
        const cookieDead = session.hasWebCookie && session.webCookieState === "expired";
        const exchangeDisabled = !session.hasWebCookie || cookieDead || !exchangeState?.canExchange || !points || Number(points) > available || actions.exchange.isPending;
        const exchangeMessage = cookieDead ? "The stored www.12zx.net session expired. Link a fresh cookie to convert points." : !session.hasWebCookie ? "Link the same account's www.12zx.net cookie to enable point conversion." : exchangeState?.reason === "exchange_unavailable" ? "The public AI exchange is currently unavailable." : exchangeState?.reason === "level_too_low" ? "This account's level does not meet the public AI exchange requirement." : exchangeState?.reason === "no_points" ? "No exchangeable points are currently available." : exchangeState?.rate ? `Rate: ${exchangeState.rate} public AI units per point.` : "";
        return <div style={{ display: "grid", gap: 6, paddingTop: 8, borderTop: "1px solid var(--inner-border)" }}>
          <div style={{ display: "flex", alignItems: "end", gap: 8, flexWrap: "wrap" }}>
            <span style={{ marginRight: "auto", fontSize: 12 }}>Exchangeable points <strong>{row.exchange?.available ?? "—"}</strong>{row.exchange ? <span style={{ marginLeft: 6, color: "var(--text-secondary)" }}>· level {row.exchange.level}</span> : null}</span>
            <Input label="Points to exchange" type="number" min={1} max={available || undefined} value={points} onChange={event => setPoints(event.target.value)} />
            <Button size="sm" variant="secondary" icon={<Wallet size={12} />} disabled={exchangeDisabled} onClick={() => void exchange()}>Exchange</Button>
          </div>
          {exchangeMessage ? <p style={{ margin: 0, color: "var(--text-tertiary)", fontSize: 11 }}>{exchangeMessage}</p> : null}
          {row.exchange && exchangeState?.canExchange && exchangeState.rate !== null ? <p style={{ margin: 0, color: "var(--text-secondary)", fontSize: 11 }}>{exchangeState.rate} public AI units per point · up to {exchangeState.available * exchangeState.rate} units for current points.</p> : null}
        </div>;
      })()}
    </>}
  </section>{linkCookieOpen ? <ZxWebCookieDialog sessionId={session.id} onClose={() => setLinkCookieOpen(false)} /> : null}<ZxRenewDialog request={renewTarget === null ? null : { sessionId: session.id, target: renewTarget }} onClose={() => setRenewTarget(null)} onRenewed={refreshAfterRenew} /></>;
}
function TokenRow({ sessionId, token, keyLocked, onRenew }: { readonly sessionId: string; readonly token: ZxTokenRow; readonly keyLocked: boolean; readonly onRenew: () => void }): ReactNode {
  const actions = useZxActions();
  return <Inline justify="space-between" gap="8px" style={{ padding: "6px 8px", borderRadius: 7, background: "var(--surface-2)" }}><Inline gap="8px"><KeyRound size={13} color="var(--text-tertiary)" /><span style={{ fontSize: 12, fontWeight: 600 }}>{token.name}</span><Badge tone={token.status === 1 ? "ok" : "disabled"}>{token.status === 1 ? "active" : "inactive"}</Badge></Inline><Inline gap="8px"><span style={{ fontSize: 11 }}>expires <TokenExpiry token={token} /></span><Button variant="secondary" size="sm" icon={<RefreshCw size={12} />} disabled={keyLocked} title={keyLocked ? "Key renewal is locked by 12ZX administration" : "Renew this API key for 24 hours through Cloudflare verification"} onClick={onRenew}>Renew key</Button><Button variant="ghost" size="sm" icon={<Trash2 size={12} />} aria-label={`Delete ${token.name}`} onClick={() => actions.deleteKey.mutate({ sessionId, tokenId: token.id }, { onSuccess: () => toast.success("API key revoked") })} /></Inline></Inline>;
}

export function ZxBalanceCard({ providerId }: { readonly providerId: string }): ReactNode {
  const balance = useZxBalance(); const auto = useZxAutoClaim(); const actions = useZxActions();
  const [connectOpen, setConnectOpen] = useState(false); const [connectEntry, setConnectEntry] = useState<"login" | "register" | null>(null); const [cookieOpen, setCookieOpen] = useState(false); const [createSessionId, setCreateSessionId] = useState<string | null>(null);
  if (!supportsZx(providerId)) return null;
  const rows = balance.data?.sessions ?? [];
  const quotaPerUnit = balance.data?.quotaPerUnit ?? null;
  return <>
    <Card><CardHeader title="12ZX account tools" subtitle="Daily check-in, expiring API keys, and points exchange" icon={<KeyRound size={16} />} action={<Inline gap="8px"><Button size="sm" variant="secondary" disabled={actions.setAutoClaim.isPending} onClick={() => actions.setAutoClaim.mutate(!auto.data?.enabled)}>{auto.data?.enabled ? "Auto check-in on" : "Auto check-in off"}</Button><Button size="sm" variant="secondary" icon={balance.isFetching ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />} onClick={() => void balance.refetch()}>Refresh</Button><Button size="sm" variant="secondary" onClick={() => { setConnectEntry("login"); setConnectOpen(true); }}>Login in browser</Button><Button size="sm" variant="secondary" onClick={() => { setConnectEntry("register"); setConnectOpen(true); }}>Register</Button><Button size="sm" variant="secondary" onClick={() => setCookieOpen(true)}>Link cookies</Button><Button size="sm" icon={<Plus size={12} />} onClick={() => setConnectOpen(true)}>Connect with token</Button></Inline>} /><CardBody style={{ display: "grid", gap: 10 }}>{balance.isPending && !balance.data ? <p style={{ margin: 0, fontSize: 12 }}>Loading 12ZX accounts…</p> : balance.isError ? <p role="alert" style={{ color: "var(--red)", fontSize: 12 }}>{getErrorMessage(balance.error, "Failed to load 12ZX accounts")}</p> : rows.length === 0 ? <EmptyState title="No 12ZX sessions linked" message="Connect an API login session to create and manage vendor keys." /> : rows.map(row => <SessionPanel key={row.session.id} row={row} onCreate={setCreateSessionId} quotaPerUnit={quotaPerUnit} />)}</CardBody></Card>
    <ZxConnectDialog open={connectOpen} authEntry={connectEntry} onClose={() => { setConnectOpen(false); setConnectEntry(null); }} onLinked={() => void balance.refetch()} />
    <ZxCookieBatchDialog open={cookieOpen} onClose={() => setCookieOpen(false)} onImported={() => void balance.refetch()} />
    {createSessionId ? <ZxTokenCreator sessionId={createSessionId} onClose={() => setCreateSessionId(null)} /> : null}
  </>;
}
