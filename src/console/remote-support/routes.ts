import { Elysia, t } from "elysia";
import { isRemoteSupportEnabled } from "../../runtime/deployment-mode";
import type { ConsoleAccessResolver } from "../auth/access";
import type { AuditSink } from "../domains/audit/contracts";
import { ConsoleDomainError, errorResponse, requireGlobalAdmin, requireTenantScope } from "../shared/errors";
import type { RemoteSupportOperations } from "./contracts";

export interface RemoteSupportRoutesConfig {
  readonly service: RemoteSupportOperations;
  readonly accessResolver: ConsoleAccessResolver;
  readonly auditSink?: AuditSink;
}

export function createRemoteSupportRoutes(config: RemoteSupportRoutesConfig): Elysia {
  const authorize = (request: Request, write: boolean) => {
    if (!isRemoteSupportEnabled()) {
      throw new ConsoleDomainError("remote_support_disabled", 404, "Remote Support is available only in Local deployments");
    }
    const access = config.accessResolver(request);
    requireGlobalAdmin(access);
    return requireTenantScope(access, write ? "dashboard:write" : "dashboard:read");
  };
  return new Elysia()
    .get("/remote-support", async ({ request, set }) => {
      try {
        authorize(request, false);
        return await config.service.status();
      } catch (error) {
        return errorResponse(error, set, "Remote Support status failed", { detailsPolicy: "omit" });
      }
    })
    .post("/remote-support/start", {
      body: t.Object({ tool: t.Union([t.Literal("cloudflared"), t.Literal("tailscale")]) }),
    }, async ({ request, body, set }) => {
      try {
        const access = authorize(request, true);
        try {
          const status = await config.service.start(body.tool);
          await config.auditSink?.record({ access, action: "remote_support.started", target: "remote-support", detail: { tool: body.tool, url: status.url } });
          return status;
        } catch (error) {
          await config.auditSink?.record({ access, action: "remote_support.start_failed", target: "remote-support", detail: { tool: body.tool } });
          throw error;
        }
      } catch (error) {
        return errorResponse(error, set, "Remote Support start failed", { detailsPolicy: "omit" });
      }
    })
    .post("/remote-support/stop", async ({ request, set }) => {
      try {
        const access = authorize(request, true);
        const status = await config.service.stop();
        await config.auditSink?.record({ access, action: "remote_support.stopped", target: "remote-support" });
        return status;
      } catch (error) {
        return errorResponse(error, set, "Remote Support stop failed", { detailsPolicy: "omit" });
      }
    }) as unknown as Elysia;
}
