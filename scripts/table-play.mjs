import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { get } from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { backend, checkDotenv, checkPrerequisites, localEnv, repo, run, selectedEnv, StartupError, web } from "./table-common.mjs";
import { parsePublicOrigin } from "./table-origin.mjs";
import { prepareProfile } from "./table-profile.mjs";

const host = "127.0.0.1";

function serviceSettings() {
  const { TABLE_PORT: port, TABLE_PUBLIC_ORIGIN: origin } = process.env;
  if (port === undefined && origin === undefined) return;
  if (port === undefined || origin === undefined) {
    throw new StartupError("Set TABLE_PORT and TABLE_PUBLIC_ORIGIN together for private Tailscale Serve.");
  }
  if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535) {
    throw new StartupError("TABLE_PORT must be a decimal port from 1 to 65535.");
  }
  const browser = parsePublicOrigin(origin);
  if (!browser) {
    throw new StartupError("TABLE_PUBLIC_ORIGIN must be an exact HTTPS origin on a .ts.net host, without a trailing slash.");
  }
  return { port: Number(port), browser };
}

function findProductionNext() {
  try {
    if (!readFileSync(join(web, ".next/BUILD_ID"), "utf8").trim()) throw new Error();
    return createRequire(join(web, "package.json")).resolve("next/dist/bin/next");
  } catch {
    throw new StartupError("No runnable production Table build. Run ./setup, then ./play.");
  }
}

async function reservePort(requestedPort = 0) {
  // Check a fixed port before starting either child. Next also fails if a
  // different process takes the port after the check.
  const reservation = createServer((connection) => connection.destroy());
  try {
    reservation.listen(requestedPort, host);
    await once(reservation, "listening");
  } catch (error) {
    if (requestedPort) {
      throw new StartupError(error.code === "EADDRINUSE"
        ? `The loopback port ${requestedPort} is already in use. Stop its listener or reconfigure Play and Serve.`
        : `Could not bind 127.0.0.1:${requestedPort}. Check TABLE_PORT and loopback permissions.`);
    }
    throw new StartupError("Could not get a loopback port. Check that 127.0.0.1 is enabled and rerun ./play.");
  }
  return reservation;
}

function statusOf(options, signal) {
  return new Promise((resolve) => {
    const probe = get({
      ...options,
      agent: false,
      signal: AbortSignal.any([signal, AbortSignal.timeout(1_000)]),
    }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    probe.once("error", () => resolve(undefined));
  });
}

async function waitForHealth({ daemonAuthority, browserAuthority, socketPath, port, signal }) {
  const deadline = performance.now() + 45_000;
  // Connect directly to Next, but exercise the same Host check as the browser.
  const webProbe = { host, port, headers: { Host: browserAuthority } };
  let daemonReady = false;
  for (;;) {
    signal.throwIfAborted();
    if (!daemonReady) {
      daemonReady = (await statusOf({
        socketPath, path: "/library", headers: { Host: daemonAuthority },
      }, signal)) === 200;
    }
    if (daemonReady && (await statusOf({ ...webProbe, path: "/api/library" }, signal)) === 200) {
      const status = await statusOf({ ...webProbe, path: "/" }, signal);
      if (status === 200 || [301, 302, 303, 307, 308].includes(status)) {
        signal.throwIfAborted();
        return;
      }
    }
    if (performance.now() >= deadline) {
      throw new StartupError(daemonReady
        ? "The daemon is ready, but the web Table did not pass its health check. Rerun ./setup and ./play."
        : "The daemon did not serve the adventure library. Check the daemon's messages above, then retry ./play.");
    }
    await sleep(150, undefined, { signal });
  }
}

const webPrefix = "[table-web] ";
const webImportId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const webFailureReasons = new Set(["proxy_timeout", "upstream_unavailable", "upstream_invalid_response"]);

function relayWebDiagnostic(line) {
  if (line.length > 512 || !line.startsWith(webPrefix)) return;
  let record;
  try {
    record = JSON.parse(line.slice(webPrefix.length));
  } catch {
    return;
  }
  if (record === null || typeof record !== "object" || Array.isArray(record) || Object.keys(record).length !== 5) return;
  const { event, importId, stage, reason, elapsedMs } = record;
  if (stage !== "proxy" || typeof importId !== "string" || importId.length !== 36 || !webImportId.test(importId) ||
    !Number.isSafeInteger(elapsedMs) || elapsedMs < 0) return;
  const cancelled = event === "library.import.proxy_cancelled" && reason === "request_aborted";
  const failed = event === "library.import.proxy_failed" && webFailureReasons.has(reason);
  if (!cancelled && !failed) return;
  console.error(`${webPrefix}${JSON.stringify({ event, importId, stage, reason, elapsedMs })}`);
}

function startChild(kind, command, args, options, stop) {
  const isDaemon = kind === "daemon";
  const child = spawn(command, args, {
    ...options,
    detached: true,
    stdio: ["ignore", isDaemon ? "pipe" : "ignore", "pipe"],
  });
  let addressInUse = false;
  for (const stream of [child.stdout, child.stderr]) {
    if (!stream) continue;
    createInterface({ input: stream }).on("line", (line) => {
      if (isDaemon) {
        // The daemon entry point emits deliberately sanitized diagnostics under this prefix.
        if (line.startsWith("[table-daemon] ")) console.error(line);
      } else {
        if (/\bEADDRINUSE\b/.test(line)) addressInUse = true;
        relayWebDiagnostic(line);
      }
    });
  }
  child.on("error", () => {});
  const closed = new Promise((resolve) => child.once("close", (code, signal) => {
    resolve();
    const outcome = signal ?? (code === null ? "could not start" : `exit ${code}`);
    const action = isDaemon
      ? "Check the Table daemon messages above. If another Table owns this save, stop it first."
      : addressInUse
        ? "The loopback port was taken during startup. Retry ./play."
        : "Rerun ./setup, then ./play.";
    stop.abort(new StartupError(`The ${kind} stopped (${outcome}). ${action}`));
  }));
  return { child, closed };
}

function signalGroup(child, signal) {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (error.code !== "ESRCH") throw error;
  }
}

async function stopChildren(children) {
  // Let the daemon close its store before forcing either process group to stop.
  for (const { child } of children) child.kill("SIGTERM");
  const done = Promise.all(children.map(({ closed }) => closed));
  const timeout = new AbortController();
  const forced = await Promise.race([
    done.then(() => false),
    sleep(5_000, true, { signal: timeout.signal }),
  ]);
  timeout.abort();
  for (const { child } of children) signalGroup(child, "SIGKILL");
  await done;
  if (forced) {
    throw new StartupError("A Table process did not shut down in time and was stopped. The next launch will check save recovery.");
  }
}

function openBrowser(url) {
  const env = {
    ...localEnv,
    ...selectedEnv("DISPLAY", "WAYLAND_DISPLAY", "DBUS_SESSION_BUS_ADDRESS", "XAUTHORITY", "XDG_CURRENT_DESKTOP"),
  };
  const commands = process.env.BROWSER
    ? [[process.env.BROWSER, url]]
    : [["xdg-open", url], ["gio", "open", url]];
  function tryCommand(index) {
    const [command, ...args] = commands[index];
    const child = spawn(command, args, { env, detached: true, stdio: "ignore" });
    const warn = () => console.error("[play] Could not open the browser. Open the Table URL shown above.");
    child.on("error", () => index + 1 < commands.length ? tryCommand(index + 1) : warn());
    child.on("exit", (code) => { if (code !== 0) warn(); });
    child.unref();
  }
  tryCommand(0);
}

await run("play", async () => {
  const stop = new AbortController();
  const children = [];
  const signals = ["SIGHUP", "SIGINT", "SIGTERM"];
  let interrupted = false;
  const interrupt = () => {
    interrupted = true;
    stop.abort();
  };
  for (const signal of signals) process.on(signal, interrupt);
  let socketDir;
  try {
    const service = serviceSettings();
    const fixture = process.env.CORVRAN_TEST_FIXTURE === "1";
    checkPrerequisites({ checkPolicy: !fixture });
    checkDotenv();
    const next = findProductionNext();
    process.umask(0o077);
    const reservation = await reservePort(service?.port);
    const { port } = reservation.address();
    let config;
    try {
      stop.signal.throwIfAborted();
      config = prepareProfile(fixture);
      socketDir = mkdtempSync("/tmp/corvran-table-");
    } finally {
      await new Promise((resolve) => reservation.close(resolve));
    }
    const socketPath = join(socketDir, "player.sock");
    stop.signal.throwIfAborted();
    const loopback = new URL(`http://${host}:${port}`);
    const browser = service?.browser ?? loopback;
    const tableEnv = { TABLE_SOCKET_PATH: socketPath, TABLE_BROWSER_ORIGIN: loopback.origin };
    const webEnv = {
      ...localEnv,
      ...tableEnv,
      ...(service ? { TABLE_PUBLIC_ORIGIN: browser.origin } : {}),
      NODE_ENV: "production",
      NEXT_TELEMETRY_DISABLED: "1",
    };
    const daemonEnv = {
      ...localEnv,
      ...tableEnv,
      TABLE_CONFIG_PATH: config,
      TABLE_LIBRARY_ROOT: dirname(config),
      ...Object.fromEntries(Object.entries(selectedEnv("CORVRAN_HOME", "ADVENTURES_PATH"))
        .filter(([, path]) => path).map(([name, path]) => [name, resolve(path)])),
      ...(!fixture ? selectedEnv("CODEX_HOME") : {}),
      ...(fixture ? { CORVRAN_TEST_FIXTURE: "1" } : {}),
    };

    console.log("[play] Starting the Table daemon and local web server.");
    children.push(startChild("web server", process.execPath, [
      next, "start", "--hostname", host, "--port", String(port),
    ], { cwd: web, env: webEnv }, stop));
    children.push(startChild("daemon", "bun", [
      "--no-install", "--no-env-file", join(backend, "src/table-daemon.ts"),
    ], { cwd: repo, env: daemonEnv }, stop));

    await waitForHealth({
      daemonAuthority: loopback.host, browserAuthority: browser.host, socketPath, port, signal: stop.signal,
    });
    const url = `${browser.origin}/`;
    console.log(`[play] The Table is ready: ${url}`);
    if (!service && process.env.TABLE_NO_BROWSER !== "1") openBrowser(url);
    await once(stop.signal, "abort");
    stop.signal.throwIfAborted();
  } catch (error) {
    if (!interrupted) throw stop.signal.aborted ? stop.signal.reason : error;
  } finally {
    try {
      if (socketDir) console.log("[play] Stopping the Table.");
      await stopChildren(children);
    } finally {
      try {
        if (socketDir) rmSync(socketDir, { recursive: true, force: true });
      } finally {
        for (const signal of signals) process.off(signal, interrupt);
      }
    }
  }
});
