export type DeploymentMode = "local" | "vps";

/** Remote-control tools are opt-in; an absent or misspelled mode fails closed. */
export function resolveDeploymentMode(): DeploymentMode {
  return process.env.LIANROUTER_DEPLOYMENT_MODE === "local" ? "local" : "vps";
}

export function isRemoteSupportEnabled(): boolean {
  return resolveDeploymentMode() === "local";
}
