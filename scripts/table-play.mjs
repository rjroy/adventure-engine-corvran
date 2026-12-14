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
import { prepareProfile } from "./table-profile.mjs";

const host = "127.0.0.1";

function findProductionNext() {
  try {
    if (!readFileSync(join(web, ".next/BUILD_ID"), "utf8").trim()) throw new Error();
    return createRequire(join(web, "package.json")).resolve("next/dist/bin/next");
  } catch {
    throw new StartupError("No runnable production Table build. Run ./setup, then ./play.");
  }
}

async function availablePort() {
  // Minimize the gap between releasing the ephemeral port and handing it to Next.
  const reservation = createServer();
  reservation.listen(0, host);
  try {
    await once(reservation, "listening");
  } catch {
    throw new StartupError("Could not get a loopback port. Check that 127.0.0.1 is enabled and rerun ./play.");
  }
  const { port } = reservation.address();
  await new Promise((resolve) => reservation.close(resolve));
  return port;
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

async function waitForHealth({ authority, socketPath, port, signal }) {
  const deadline = performance.now() + 45_000;
  let daemonReady = false;
  for (;;) {
    signal.throwIfAborted();
    if (!daemonReady) {
      daemonReady = (await statusOf({
        socketPath, path: "/library", headers: { Host: authority },
      }, signal)) === 200;
    }
    if (daemonReady && (await statusOf({ host, port, path: "/api/library" }, signal)) === 200) {
      const status = await statusOf({ host, port, path: "/" }, signal);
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
      // The daemon entry point emits deliberately sanitized diagnostics under this prefix.
      if (isDaemon && line.startsWith("[table-daemon] ")) console.error(line);
      if (!isDaemon && /\bEADDRINUSE\b/.test(line)) addressInUse = true;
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
    const fixture = process.env.CORVRAN_TEST_FIXTURE === "1";
    checkPrerequisites({ checkPolicy: !fixture });
    checkDotenv();
    const next = findProductionNext();
    process.umask(0o077);
    const config = prepareProfile(fixture);
    socketDir = mkdtempSync("/tmp/corvran-table-");
    const socketPath = join(socketDir, "player.sock");
    const port = await availablePort();
    stop.signal.throwIfAborted();
    const authority = `${host}:${port}`;
    const origin = `http://${authority}`;
    const tableEnv = { TABLE_SOCKET_PATH: socketPath, TABLE_BROWSER_ORIGIN: origin };
    const webEnv = { ...localEnv, ...tableEnv, NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1" };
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

    await waitForHealth({ authority, socketPath, port, signal: stop.signal });
    const url = `${origin}/`;
    console.log(`[play] The Table is ready: ${url}`);
    if (process.env.TABLE_NO_BROWSER !== "1") openBrowser(url);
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
