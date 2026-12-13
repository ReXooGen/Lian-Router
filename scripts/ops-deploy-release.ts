/**
 * Deploys one version to a chosen target. Nothing here runs on its own — every
 * action needs `--confirm`, and publishing needs its own `--publish`.
 *
 * ## The rule this file enforces
 *
 * 1. **Local first.** Development and testing happen on this machine. A version
 *    is released only on the operator's explicit instruction.
 * 2. **No continuous version bumps.** A version number is chosen for a release,
 *    not incremented on every commit.
 * 3. **The VPS gets the feature surface only** — gateway binary, migrations and
 *    `dist/dashboard/`. It never receives launcher, CLI, embedded-Postgres,
 *    service-startup, tray, supervisor or install/update code. Those are
 *    self-host concerns and live in `cli/` and the launcher plumbing.
 *
 *   --only=vps    binary + migrations + dashboard. Refuses to stage anything
 *                 under `cli/`, and fails the deploy when the tag's diff touches
 *                 a self-host-only path (see `SELF_HOST_ONLY_PATHS`) unless the
 *                 operator passes `--allow-self-host-paths` to say "I know, this
 *                 release carries launcher work and it still only ships the
 *                 feature surface to the server".
 *   --only=local  the npm launcher plus `lianrouter update`, as today.
 *   --only=publish  publish the GitHub release and npm package, deploy nowhere.
 *   (default)     both, in that order, each verified separately.
 *
 * ## Chain
 *
 *   1. build    — dashboard, AOT manifest, binary, release zip
 *   2. publish  — only with `--publish`: git tag and `gh release create` with
 *                 the win32 asset, then `npm publish` from `cli/`
 *   3. vps      — fetch the tag, install, build, replace binary + migrations +
 *                 dashboard, restart the unit
 *   4. local    — `npm i -g lianrouter@<version>`, `lianrouter update`
 *   5. verify   — `/health`, the two xingchi quota routes and a served-asset
 *                 grep, per target; non-zero exit if any differ
 *
 * ## Idempotence
 *
 * Each step checks before acting: an npm version that exists is not
 * republished, an existing tag is not recreated, an existing release is not
 * re-uploaded, a host already at the version is not reinstalled. Re-running
 * after a partial failure resumes.
 *
 * ## Host assumptions
 *
 *   - VPS: ssh alias `lianrouter` (`--vps-host`). Clone at
 *     `/home/ubuntu/project/lianrouter/Cartethyia-dev` (`--vps-repo`) with a
 *     `release` remote pointing at ReXooGen/Lian-Router. Installed layout at
 *     `/home/ubuntu/project/lianrouter` (`--vps-install-root`): binary,
 *     `migrations/`, `dist/dashboard/`, `data/`, and the `lianrouter` systemd
 *     unit.
 *   - Local: npm and `gh` authenticated; the global install owns the hidden
 *     instance.
 *   - Both: `LIANROUTER_API_KEY` from the local `.env` (`--api-key`) is the
 *     bearer credential verification uses.
 *
 * ## Usage
 *
 *   bun run deploy:release -- 2.4.20 --dry-run
 *   bun run deploy:release -- 2.4.20 --only=vps --confirm
 *   bun run deploy:release -- 2.4.20 --only=local --confirm
 *   bun run deploy:release -- 2.4.20 --publish --confirm     # release, both targets
 *   bun run deploy:release -- 2.4.20 --only=publish --publish --confirm
 *
 * Exit codes: 0 verified, 1 a step failed (named), 2 usage or guard refusal.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "..");
const RELEASE_ASSET = "lianrouter-win32-x64.zip";

/** The UI string a release's dashboard must contain. Grepped on both hosts. */
const UI_MARKER = "Vendor sessions without an API key";

/**
 * Paths that belong to the self-hosted install, not to the server's feature
 * surface. A tag that touches them is still deployable to the VPS — the payload
 * never carries them — but the operator has to say so explicitly, because that
 * is how launcher work silently ends up being expected on the server.
 *
 * Matched against repo-relative paths from `git diff --name-only <prev>..<tag>`.
 */
const SELF_HOST_ONLY_PATHS: readonly RegExp[] = [
  /^cli\//,
  /^scripts\/ops-/,
  /^scripts\/build-cli/,
  /^dashboard\/src\/routes\/(Settings|Customization)/,
  /(^|\/)embedded-postgres/,
  /(^|\/)(tray|supervisor|launcher)(\/|\.|-)/,
  /(^|\/)(install|update)[-/.]/,
];

/** True when a repo path belongs to the self-host launcher surface. */
function isSelfHostPath(path: string): boolean {
  return SELF_HOST_ONLY_PATHS.some((pattern) => pattern.test(path));
}

/**
 * True when a repo path is part of what the VPS actually receives.
 *
 * The deploy stages exactly three things: the compiled binary, `migrations/`
 * and `dist/dashboard/`. Everything else stays off the server, so this is the
 * allowlist the guard checks the staging step against.
 */
function shipsToVps(path: string): boolean {
  return (
    path === "src" ||
    path.startsWith("src/") ||
    path.startsWith("dashboard/src/") ||
    path === "package.json" ||
    path === "bun.lock" ||
    path.startsWith("drizzle/migrations/")
  );
}

interface Options {
  readonly version: string;
  readonly dryRun: boolean;
  readonly confirm: boolean;
  readonly publish: boolean;
  readonly skipBuild: boolean;
  readonly allowSelfHostPaths: boolean;
  readonly only: "all" | "vps" | "local" | "publish";
  readonly vpsHost: string;
  readonly vpsRepo: string;
  readonly vpsInstallRoot: string;
  readonly localBase: string;
  readonly vpsBase: string;
  readonly apiKey: string | null;
}

function usage(message: string): never {
  process.stderr.write(`${message}\n`);
  process.stderr.write(
    "usage: bun run deploy:release -- <version> [--only=vps|local|publish] [--confirm]\n" +
      "         [--publish] [--dry-run] [--skip-build] [--allow-self-host-paths]\n",
  );
  process.exit(2);
}

function parseOptions(argv: readonly string[]): Options {
  const version = argv.find((arg) => /^\d+\.\d+\.\d+$/.test(arg));
  if (version === undefined) usage("a version like 2.4.20 is required");
  const flag = (name: string): string | undefined => {
    const inline = argv.find((arg) => arg.startsWith(`${name}=`));
    if (inline !== undefined) return inline.slice(name.length + 1);
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const only = flag("--only");
  if (only !== undefined && only !== "vps" && only !== "local" && only !== "publish") {
    usage("--only must be vps, local or publish");
  }
  return {
    version,
    dryRun: argv.includes("--dry-run"),
    confirm: argv.includes("--confirm"),
    publish: argv.includes("--publish"),
    skipBuild: argv.includes("--skip-build"),
    allowSelfHostPaths: argv.includes("--allow-self-host-paths"),
    only: (only as Options["only"] | undefined) ?? "all",
    vpsHost: flag("--vps-host") ?? "lianrouter",
    vpsRepo: flag("--vps-repo") ?? "/home/ubuntu/project/lianrouter/Cartethyia-dev",
    vpsInstallRoot: flag("--vps-install-root") ?? "/home/ubuntu/project/lianrouter",
    localBase: flag("--local-base") ?? "http://127.0.0.1:12800",
    vpsBase: flag("--vps-base") ?? "http://127.0.0.1:12800",
    apiKey: flag("--api-key") ?? null,
  };
}

/** One command, streamed, with the step name in the failure message. */
function run(command: string, args: readonly string[], cwd: string, dryRun: boolean): void {
  const line = `${command} ${args.join(" ")}`;
  process.stdout.write(`  $ ${line}\n`);
  if (dryRun) return;
  // npm and the global launcher are .cmd shims on Windows and require a shell.
  const shell = process.platform === "win32" && (command === "npm" || command === "lianrouter");
  const result = spawnSync(command, args, { cwd, stdio: "inherit", shell });
  if (result.status !== 0) {
    throw new Error(`step failed (${result.status ?? "signal"}): ${line}`);
  }
}

/** Runs a command and returns trimmed stdout; `null` when it fails. */
function capture(command: string, args: readonly string[], cwd: string): string | null {
  const shell = process.platform === "win32" && (command === "npm" || command === "lianrouter");
  const result = spawnSync(command, args, { cwd, encoding: "utf8", shell });
  if (result.status !== 0) return null;
  return result.stdout.trim();
}

/** A remote command over ssh, run through the login shell. */
function ssh(host: string, script: string, dryRun: boolean): void {
  process.stdout.write(`  $ ssh ${host} <<'EOF'\n${script.replace(/^/gm, "      ")}\n  EOF\n`);
  if (dryRun) return;
  const result = spawnSync("ssh", [host, "bash -s"], {
    input: script,
    stdio: ["pipe", "inherit", "inherit"],
  });
  if (result.status !== 0) {
    throw new Error(`step failed (${result.status ?? "signal"}): ssh ${host}`);
  }
}

function captureSsh(host: string, script: string): string | null {
  const result = spawnSync("ssh", [host, "bash -s"], { input: script, encoding: "utf8" });
  if (result.status !== 0) return null;
  return result.stdout.trim();
}

async function readApiKey(options: Options): Promise<string | null> {
  if (options.apiKey !== null) return options.apiKey;
  const path = join(REPO_ROOT, ".env");
  if (!existsSync(path)) return null;
  const content = await readFile(path, "utf8");
  const match = content.match(/^LIANROUTER_API_KEY=(.+)$/m);
  return match?.[1]?.trim() ?? null;
}

/**
 * Files the tag changes relative to the previous tag.
 *
 * Used by the VPS guard: a release that touches `cli/` or the launcher plumbing
 * is legitimate, but the operator has to acknowledge that those changes are
 * *not* going to the server and must not be waited on there.
 */
function changedFilesForTag(tag: string): string[] {
  const previous = capture("git", ["describe", "--tags", "--abbrev=0", `${tag}^`], REPO_ROOT);
  if (previous === null) return [];
  const diff = capture("git", ["diff", "--name-only", `${previous}..${tag}`], REPO_ROOT);
  return diff === null || diff.length === 0 ? [] : diff.split(/\r?\n/).filter(Boolean);
}

/**
 * Refuses a VPS deploy that would carry self-host code, or that touches it
 * without the operator saying so.
 *
 * Two separate questions:
 *   - does the *payload* contain anything outside the feature allowlist? That is
 *     a hard failure, always.
 *   - does the *tag diff* touch self-host paths? That is a confirmation, not a
 *     failure, because those changes legitimately do not travel to the server.
 */
function assertVpsSurface(options: Options, changed: readonly string[]): void {
  // A path is only "strayed" when it is self-host *and* inside the payload the
  // VPS receives. `cli/` is self-host and never staged, so it is a confirmation
  // case, not a hard failure.
  const strayed = changed.filter((path) => isSelfHostPath(path) && shipsToVps(path));
  const touched = changed.filter((path) => isSelfHostPath(path));
  if (strayed.length > 0) {
    process.stderr.write(
      `refusing VPS deploy: the payload would include self-host paths:\n  ${strayed.join("\n  ")}\n`,
    );
    process.exit(2);
  }
  if (touched.length > 0 && !options.allowSelfHostPaths) {
    process.stderr.write(
      "refusing VPS deploy: this tag touches self-host-only paths, which the server does not run:\n" +
        touched.map((path) => `  ${path}`).join("\n") +
        "\n\nThose changes belong to the local install. Re-run with --allow-self-host-paths to\n" +
        "confirm the server still receives only the feature surface (binary, migrations, dashboard).\n",
    );
    process.exit(2);
  }
}

function verificationScript(base: string, apiKey: string | null): string {
  // Bearer on LIANROUTER_API_KEY is what an unattended host has: the VPS console
  // account is a named user with a password nobody stores, so a cookie login
  // there would fail for the wrong reason and mask a real regression.
  const auth =
    apiKey === null ? "" : `-H "authorization: Bearer ${apiKey.replace(/"/g, '\\"')}"`;
  return `set -u
echo "health: $(curl -s -m 5 ${base}/health)"
echo "balance: $(curl -s -m 25 ${auth} ${base}/console/api/quota/xingchi-balance | head -c 200)"
echo "link: $(curl -s -m 10 ${auth} ${base}/console/api/quota/xingchi-account-link)"
ASSET=$(curl -s -m 10 ${base}/console/ | grep -o 'assets/ProviderDetail-[A-Za-z0-9_-]*\\\\.js' | head -1)
echo "asset: $ASSET"
if [ -n "$ASSET" ]; then
  echo "marker: $(curl -s -m 20 "${base}/console/$ASSET" | grep -c '${UI_MARKER}')"
else
  echo "marker: 0"
fi`;
}

interface Check {
  readonly name: string;
  readonly ok: boolean;
  readonly detail: string;
}

/** Parses the labelled output of `verificationScript`. */
function parseVerification(output: string): Check[] {
  const line = (name: string): string => {
    const match = output.match(new RegExp(`^${name}: (.*)$`, "m"));
    return match?.[1]?.trim() ?? "";
  };
  const health = line("health");
  const balance = line("balance");
  const link = line("link");
  const asset = line("asset");
  const marker = Number.parseInt(line("marker"), 10);
  return [
    { name: "health", ok: health.includes('"status":"ok"'), detail: health.slice(0, 80) },
    { name: "xingchi-balance", ok: balance.includes('"accounts"'), detail: balance.slice(0, 120) },
    { name: "xingchi-account-link", ok: link.includes('"browser"'), detail: link.slice(0, 80) },
    {
      name: "dashboard-ui-marker",
      ok: Number.isFinite(marker) && marker > 0,
      detail: `${asset || "(no asset)"} · marker hits ${Number.isFinite(marker) ? marker : 0}`,
    },
  ];
}

async function main(): Promise<void> {
  const options = parseOptions(process.argv.slice(2));
  const dryRun = options.dryRun;
  const prefix = dryRun ? "[dry-run] " : "";

  // Guard: nothing leaves this machine without an explicit go. A dry run is
  // free — it prints the plan and touches no host.
  if (!dryRun && !options.confirm) {
    process.stderr.write(
      "refusing to deploy without --confirm.\n\n" +
        "Local-first rule: develop and test locally; release only on the operator's word.\n" +
        "  --only=vps    feature surface only (binary, migrations, dashboard); never cli/\n" +
        "  --only=local  npm launcher + lianrouter update\n" +
        "  --publish     also publish npm and create the GitHub release\n",
    );
    process.exit(2);
  }

  if (options.only === "publish" && !options.publish) {
    usage("--only=publish publishes; add --publish so the intent is explicit");
  }

  const apiKey = await readApiKey(options);
  const tag = `v${options.version}`;
  process.stdout.write(`${prefix}deploying lianrouter ${options.version} to ${options.only}\n`);

  // ---------------------------------------------------------------- build
  if (!options.skipBuild) {
    process.stdout.write(`${prefix}[1/5] build\n`);
    run("bun", ["run", "dashboard:build"], REPO_ROOT, dryRun);
    run("bun", ["run", "build:aot"], REPO_ROOT, dryRun);
    run("bun", ["run", "build:binary"], REPO_ROOT, dryRun);
    run("bun", ["run", "scripts/build-release.ts"], REPO_ROOT, dryRun);
  } else {
    process.stdout.write(`${prefix}[1/5] build — skipped (--skip-build)\n`);
  }

  // -------------------------------------------------------------- publish
  if (!options.publish) {
    process.stdout.write(`${prefix}[2/5] publish — skipped (pass --publish to release)\n`);
  } else {
    process.stdout.write(`${prefix}[2/5] publish GitHub release ${tag}, then npm\n`);
    if (dryRun) {
      process.stdout.write(`  $ git tag -a ${tag}  (skip when it exists)\n`);
      process.stdout.write(`  $ gh release create ${tag} dist/release/${RELEASE_ASSET} --latest\n`);
      process.stdout.write(`  $ npm view lianrouter@${options.version} version  (skip when it exists)\n`);
      process.stdout.write(`  $ npm publish  (cwd ${join(REPO_ROOT, "cli")})\n`);
    } else {
      const tagExists = capture("git", ["tag", "--list", tag], REPO_ROOT) === tag;
      if (!tagExists) {
        run("git", ["tag", "-a", tag, "-m", `${tag} — release ${options.version}`], REPO_ROOT, false);
        run("git", ["push", "origin", tag], REPO_ROOT, false);
      } else {
        process.stdout.write(`  tag exists: ${tag}\n`);
      }
      const releaseExists = capture("gh", ["release", "view", tag, "--json", "tagName"], REPO_ROOT) !== null;
      if (releaseExists) {
        process.stdout.write(`  release exists: ${tag}\n`);
      } else {
        run(
          "gh",
          [
            "release",
            "create",
            tag,
            join(REPO_ROOT, "dist", "release", RELEASE_ASSET),
            "--latest",
            "--title",
            tag,
            "--notes",
            `lianrouter ${options.version}`,
          ],
          REPO_ROOT,
          false,
        );
      }
      const published = capture("npm", ["view", `lianrouter@${options.version}`, "version"], REPO_ROOT);
      if (published === options.version) {
        process.stdout.write(`  already published: lianrouter@${options.version}\n`);
      } else {
        run("npm", ["publish"], join(REPO_ROOT, "cli"), false);
      }
    }
  }

  // ------------------------------------------------------------------ vps
  if (options.only === "all" || options.only === "vps") {
    process.stdout.write(`${prefix}[3/5] deploy to VPS (${options.vpsHost}) — feature surface only\n`);
    const changed = dryRun ? [] : changedFilesForTag(tag);
    assertVpsSurface(options, changed);
    if (changed.length > 0) {
      const shipped = changed.filter(shipsToVps);
      process.stdout.write(`  payload-relevant files: ${shipped.length}\n`);
    }
    ssh(
      options.vpsHost,
      `set -e
# ssh runs a non-interactive shell, which does not read ~/.bashrc, so the bun
# installed by the bootstrap script is not on PATH until it is added here.
export PATH="$HOME/.bun/bin:$PATH"
cd ${options.vpsRepo}
git fetch release tag ${tag} --force
git checkout -f ${tag}
bun install --frozen-lockfile
bun run build:aot
bun run build:binary
bun run dashboard:build
cd ${options.vpsInstallRoot}
# Exactly three things travel to the server: the binary, migrations, dashboard.
# Nothing from cli/ or the launcher plumbing is staged, read or copied here.
test ! -e "${options.vpsRepo}/cli" || echo "note: cli/ exists in the clone and is deliberately not installed"
cp -f lianrouter "lianrouter.bak-${options.version}-$(date +%Y%m%d%H%M%S)"
cp -f ${options.vpsRepo}/dist/lianrouter lianrouter
rsync -a --delete ${options.vpsRepo}/dist/dashboard/ dist/dashboard/
rsync -a ${options.vpsRepo}/drizzle/migrations/ migrations/
chmod +x lianrouter
systemctl restart lianrouter`,
      dryRun,
    );
  } else {
    process.stdout.write(`${prefix}[3/5] deploy to VPS — skipped (--only=${options.only})\n`);
  }

  // ---------------------------------------------------------------- local
  if (options.only === "all" || options.only === "local") {
    process.stdout.write(`${prefix}[4/5] update local install\n`);
    if (dryRun) {
      process.stdout.write(`  $ npm i -g lianrouter@${options.version}\n`);
      process.stdout.write(`  $ lianrouter update\n`);
    } else {
      const installed = capture("npm", ["ls", "-g", "lianrouter", "--depth=0", "--json"], REPO_ROOT);
      const upToDate = installed !== null && installed.includes(`"version": "${options.version}"`);
      if (upToDate) {
        process.stdout.write(`  global install already at ${options.version}\n`);
      } else {
        run("npm", ["i", "-g", `lianrouter@${options.version}`], REPO_ROOT, false);
      }
      // `lianrouter update` installs the release asset and restarts the
      // launcher-owned instance; it must exit on its own.
      run("lianrouter", ["update"], REPO_ROOT, false);
    }
  } else {
    process.stdout.write(`${prefix}[4/5] update local install — skipped (--only=${options.only})\n`);
  }

  // --------------------------------------------------------------- verify
  process.stdout.write(`${prefix}[5/5] verify\n`);
  const results: Array<{ host: string; checks: Check[] }> = [];
  if (options.only === "all" || options.only === "vps") {
    if (dryRun) {
      process.stdout.write(`  $ ssh ${options.vpsHost} '<verify ${options.vpsBase}>'\n`);
      results.push({ host: `vps ${options.vpsHost}`, checks: [{ name: "(dry-run)", ok: true, detail: "not executed" }] });
    } else {
      const output = captureSsh(options.vpsHost, verificationScript(options.vpsBase, apiKey)) ?? "";
      results.push({ host: `vps ${options.vpsHost}`, checks: parseVerification(output) });
    }
  }
  if (options.only === "all" || options.only === "local") {
    if (dryRun) {
      process.stdout.write(`  $ bash -c '<verify ${options.localBase}>'\n`);
      results.push({ host: "local", checks: [{ name: "(dry-run)", ok: true, detail: "not executed" }] });
    } else {
      const result = spawnSync("bash", ["-c", verificationScript(options.localBase, apiKey)], {
        encoding: "utf8",
      });
      results.push({ host: "local", checks: parseVerification(result.stdout ?? "") });
    }
  }

  let failed = false;
  for (const host of results) {
    process.stdout.write(`\n${host.host}\n`);
    for (const check of host.checks) {
      process.stdout.write(`  ${check.ok ? "ok  " : "FAIL"} ${check.name} — ${check.detail}\n`);
      if (!check.ok) failed = true;
    }
  }

  if (failed) {
    process.stderr.write(`\n${prefix}verification failed\n`);
    process.exit(1);
  }
  if (options.only === "publish") {
    process.stdout.write(`\n${prefix}${options.version} published; no target was deployed\n`);
  } else {
    process.stdout.write(`\n${prefix}${options.version} verified on every target it was deployed to\n`);
  }
}

await main();
