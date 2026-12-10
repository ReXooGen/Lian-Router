export type RemoteSupportTool = "cloudflared" | "tailscale";

export interface RemoteSupportStatus {
  readonly active: RemoteSupportTool | null;
  readonly url: string | null;
  readonly blocker: string | null;
  readonly message: string | null;
  readonly port: number;
  readonly installed: { readonly cloudflared: boolean; readonly tailscale: boolean };
}

export interface RemoteSupportOperations {
  status(): Promise<RemoteSupportStatus>;
  start(tool: RemoteSupportTool): Promise<RemoteSupportStatus>;
  stop(): Promise<RemoteSupportStatus>;
}
