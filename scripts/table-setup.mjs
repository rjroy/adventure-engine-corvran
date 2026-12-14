import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { backend, checkDotenv, checkPrerequisites, localEnv, repo, run, selectedEnv, StartupError, web } from "./table-common.mjs";

function checkOpenCodeVersions() {
  for (const pkg of ["sdk", "plugin"]) {
    let version;
    try {
      const location = join("node_modules/@opencode", pkg, "package.json");
      const local = join(backend, location);
      const manifest = existsSync(local) ? local : join(repo, location);
      version = JSON.parse(readFileSync(manifest, "utf8")).version;
    } catch {
      throw new StartupError(`The locked install did not provide @opencode/${pkg}. Check Bun's workspace installation.`);
    }
    if (version !== "2.5.1") {
      throw new StartupError(`Expected the locked @opencode/${pkg} 2.5.1. Restore the checkout's lockfile and rerun ./setup.`);
    }
  }
}

function bun(args, env, failure) {
  // Registry and build errors can contain credentials. Report the failed step, not raw subprocess output.
  if (spawnSync("bun", args, { cwd: repo, env, stdio: "ignore" }).status !== 0) {
    throw new StartupError(failure);
  }
}

await run("setup", () => {
  checkPrerequisites();
  checkDotenv({ building: true });
  const env = { ...localEnv, NEXT_TELEMETRY_DISABLED: "1", DO_NOT_TRACK: "1" };
  const installEnv = {
    ...env,
    ...selectedEnv(
      "BUN_INSTALL_CACHE_DIR", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
      "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy",
    ),
  };
  console.log("[setup] Installing locked workspace dependencies.");
  bun(["install", "--frozen-lockfile"], installEnv,
    "Locked install failed. Check the Bun installation, registry access or cache, and that bun.lock matches the checkout.");
  checkOpenCodeVersions();
  console.log("[setup] Building the production Table.");
  bun(["--no-env-file", "run", "build"], env,
    "Production build failed. Run `bun run build` in a checkout without secrets to inspect the build error.");
  try {
    if (!readFileSync(join(web, ".next/BUILD_ID"), "utf8").trim()) throw new Error();
  } catch {
    throw new StartupError("The build did not produce a production Next.js build in packages/web/.next.");
  }
  console.log("[setup] Ready. Run ./play.");
});
