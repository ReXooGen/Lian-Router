import type { ReactNode } from "react";
import { LogIn } from "lucide-react";
import type { XingchiKeyCreationCapability } from "../../../../src/console/quota/xingchi-key-creation-contracts";
import { Button } from "../../components/ui/button";
import { supportsXingchiBalance } from "./XingchiBalanceCard";
import { xingchiBrowserTitle, xingchiBrowserVisible } from "./XingchiRemoteBrowser";

type CapabilitySlice = Pick<
  XingchiKeyCreationCapability,
  "browserAvailable" | "localOnly" | "remoteBrowserEnabled"
>;

/**
 * Whether the Accounts toolbar should render the xingchi-only browser actions
 * ("Login with browser" / "Register Account").
 *
 * The capability query is cached under a provider-independent key, so its
 * `data` survives navigation away from xingchi even when `enabled` flips to
 * false. `enabled: false` stops fetching; it does not clear the cache. Gating
 * on the capability alone therefore leaked the xingchi buttons onto every
 * other provider page once xingchi had been visited in the same session.
 *
 * The provider check is the authoritative half: the actions must never render
 * for a provider that is not xingchi, regardless of what the shared cache
 * still holds. The capability half is `xingchiBrowserVisible`, which accepts
 * either a local browser (localOnly) or the server-side remote browser
 * (remoteBrowserEnabled) — both must keep working.
 */
export function showsXingchiBrowserActions(
  providerId: string,
  capability: CapabilitySlice | undefined,
): boolean {
  if (!supportsXingchiBalance(providerId)) return false;
  return xingchiBrowserVisible(capability);
}

/**
 * The xingchi-only pair from the Accounts toolbar. Both buttons share one gate
 * because they are the same capability surfaced twice: a browser login and the
 * account registration that feeds it. Rendering either off-provider is the
 * reported leak, so the provider check lives here rather than in each caller.
 */
export function XingchiBrowserActions({
  providerId,
  capability,
  disabled,
  onLogin,
  onRegister,
}: {
  readonly providerId: string;
  readonly capability: CapabilitySlice | undefined;
  readonly disabled: boolean;
  readonly onLogin: () => void;
  readonly onRegister: () => void;
}): ReactNode {
  if (!showsXingchiBrowserActions(providerId, capability)) return null;
  return (
    <>
      <Button
        variant="secondary"
        size="sm"
        disabled={disabled}
        icon={<LogIn size={13} />}
        onClick={onLogin}
        title={xingchiBrowserTitle(capability?.remoteBrowserEnabled === true)}
      >
        Login with browser
      </Button>
      <Button variant="secondary" size="sm" disabled={disabled} onClick={onRegister}>
        Register Account
      </Button>
    </>
  );
}
