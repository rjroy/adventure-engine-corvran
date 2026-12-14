import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startFixture } from "./fixture.mjs";

const host = "127.0.0.1";
const web = fileURLToPath(new URL("../../", import.meta.url));
const nextBin = createRequire(join(web, "package.json")).resolve("next/dist/bin/next");
const browserTools = process.env.TABLE_BROWSER_TOOLS ?? "/tmp/opencode/table-browser-tools";
const { chromium, expect: playwrightExpect } = createRequire(join(browserTools, "package.json"))("@playwright/test");
export const expect = playwrightExpect.configure({ timeout: 20_000 });

async function freePort() {
  const listener = createServer().listen(0, host);
  await once(listener, "listening");
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function copyWeb(dir) {
  const packages = join(dir, "packages");
  const app = join(packages, "web");
  const scripts = join(dir, "scripts");
  await mkdir(app, { recursive: true, mode: 0o700 });
  await mkdir(scripts, { mode: 0o700 });
  // Copy sources only. Running Next here keeps its .next, generated types, and
  // logs outside the working checkout and never loads its dotenv files.
  for (const name of ["app", "public", "global.d.ts", "next.config.ts", "package.json", "tsconfig.json"]) {
    await cp(join(web, name), join(app, name), { recursive: true });
  }
  if (existsSync(join(web, "lib"))) await cp(join(web, "lib"), join(app, "lib"), { recursive: true });
  for (const name of ["table-origin.mjs", "table-origin.d.mts"]) {
    await copyFile(join(web, "../../scripts", name), join(scripts, name));
  }
  await symlink(join(web, "node_modules"), join(app, "node_modules"), "dir");
  await symlink(join(web, "../shared"), join(packages, "shared"), "dir");
  return app;
}

function startNext(app, env, port) {
  // Webpack can resolve the workspace dependencies outside the copied app.
  const child = spawn(process.execPath, [nextBin, "dev", "--webpack", "--hostname", host, "--port", String(port)], {
    cwd: app, env, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  let failure;
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => { output = (output + chunk).slice(-12_000); });
  }
  const closed = new Promise((resolve) => {
    child.once("error", (error) => { failure = error; });
    child.once("close", resolve);
  });
  return {
    logs: () => output,
    assertRunning() {
      if (failure) throw failure;
      assert.ok(child.exitCode === null && child.signalCode === null, "Next exited before serving HTTP");
    },
    async stop() {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
      try {
        await closed;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

async function waitForNext(origin, next) {
  for (let attempt = 0; attempt < 120; attempt++) {
    next.assertRunning();
    try {
      const response = await fetch(`${origin}/favicon-32x32.png`, { signal: AbortSignal.timeout(500) });
      await response.body?.cancel();
      if (response.ok) return;
    } catch {
      // The loopback server has not finished starting.
    }
    await sleep(250);
  }
  throw new Error("Next dev server did not start");
}

export async function withLibraryBrowser(exercise) {
  const dir = await mkdtemp(join(tmpdir(), "library-smoke-"));
  let fixture;
  let next;
  let browser;
  try {
    const env = {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: join(dir, "home"),
      TMPDIR: join(dir, "tmp"),
      XDG_CONFIG_HOME: join(dir, "config"),
      XDG_CACHE_HOME: join(dir, "cache"),
      XDG_DATA_HOME: join(dir, "data"),
      XDG_STATE_HOME: join(dir, "state"),
      XDG_RUNTIME_DIR: join(dir, "runtime"),
    };
    await Promise.all(Object.entries(env)
      .filter(([name]) => name !== "PATH")
      .map(([, path]) => mkdir(path, { mode: 0o700 })));
    const app = await copyWeb(dir);
    const port = await freePort();
    const origin = `http://${host}:${port}`;
    const socket = join(dir, "fixture.sock");
    fixture = await startFixture(socket);
    next = startNext(app, {
      ...env, NEXT_TELEMETRY_DISABLED: "1",
      TABLE_SOCKET_PATH: socket,
      TABLE_BROWSER_ORIGIN: origin,
      TABLE_LIBRARY_ROOT: dir,
    }, port);
    await waitForNext(origin, next);
    browser = await chromium.launch({
      executablePath: process.env.TABLE_CHROMIUM || "/usr/bin/chromium",
      env,
      args: ["--no-proxy-server", "--disable-background-networking"],
    });
    const external = new Set();
    const newPage = async (options) => {
      const context = await browser.newContext({ serviceWorkers: "block", ...options });
      await context.route("**/*", (route) => {
        const url = new URL(route.request().url());
        if (url.origin === origin) return route.continue();
        external.add(url.origin);
        return route.abort();
      });
      return context.newPage();
    };
    await exercise({ newPage, origin, fixture });
    fixture.check();
    assert.deepEqual([...external], [], "The browser must not need any service outside the smoke");
  } catch (error) {
    const logs = next?.logs();
    if (logs) console.error(logs);
    fixture?.check();
    throw error;
  } finally {
    const stops = await Promise.allSettled([browser?.close(), next?.stop(), fixture?.close()]);
    await rm(dir, { force: true, recursive: true });
    assert.ok(!existsSync(dir), `Library smoke scratch directory remains: ${dir}`);
    const failures = stops.filter(({ status }) => status === "rejected").map(({ reason }) => reason);
    if (failures.length) throw new AggregateError(failures, "Could not stop all library smoke processes");
  }
}
