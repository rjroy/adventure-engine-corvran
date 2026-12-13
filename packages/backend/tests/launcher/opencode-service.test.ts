import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "bun:test";

const tableEntry = join(import.meta.dir, "../../src/table-daemon.ts");
const checkout = join(import.meta.dir, "../../../..");
const browserOrigin = "http://127.0.0.1:3000";
const sandbox = "/usr/bin/bwrap";

function profileEnvironment(cwd: string) {
  return {
    HOME: join(cwd, "home"),
    PATH: join(cwd, "bin"),
    TMPDIR: join(cwd, "tmp"),
    XDG_CONFIG_HOME: join(cwd, "config"),
    XDG_DATA_HOME: join(cwd, "data"),
    XDG_CACHE_HOME: join(cwd, "cache"),
    XDG_STATE_HOME: join(cwd, "state"),
    XDG_RUNTIME_DIR: join(cwd, "runtime"),
    TABLE_CONFIG_PATH: join(cwd, "table.json"),
    TABLE_SOCKET_PATH: join(cwd, "table.sock"),
    TABLE_BROWSER_ORIGIN: browserOrigin,
  };
}

async function withProfile(run: (env: Record<string, string>, cwd: string) => Promise<void>) {
  const tmp = existsSync("/tmp/opencode") ? "/tmp/opencode" : "/tmp";
  const cwd = await mkdtemp(join(tmp, "corvran-opencode-"));
  try {
    const adventureRoot = join(cwd, "adventure");
    const env = profileEnvironment(cwd);
    await Promise.all([
      adventureRoot, env.HOME, env.PATH, env.TMPDIR, env.XDG_CONFIG_HOME, env.XDG_DATA_HOME,
      env.XDG_CACHE_HOME, env.XDG_STATE_HOME, env.XDG_RUNTIME_DIR,
    ].map((path) => mkdir(path, { mode: 0o700 })));
    await writeFile(env.TABLE_CONFIG_PATH, JSON.stringify({
      adventureID: "local-opencode-test",
      adventureRoot,
      system: "freeform",
      participants: [
        { id: "gm", name: "GM", role: "gm", controller: "agent" },
        { id: "player", name: "Player", role: "character", controller: "human" },
      ],
    }), { mode: 0o600 });
    await run(env, cwd);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

async function launchTable(env: Record<string, string>, cwd: string, timeoutMs: number, preload?: string) {
  const args = preload === undefined ? [] : ["--preload", preload];
  const child = Bun.spawn([process.execPath, "--no-install", "--no-env-file", ...args, tableEntry], {
    cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
    signal: AbortSignal.timeout(timeoutMs), killSignal: "SIGKILL",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  return { code, signal: child.signalCode, output: `${stdout}\n${stderr}` };
}

async function installOpenCodeStub(env: Record<string, string>) {
  const cli = join(env.PATH, "opencode");
  await writeFile(cli, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$0.invoked"\nexit 1\n', { mode: 0o700 });
  return `${cli}.invoked`;
}

async function missingService() {
  // There is no registration, but a CLI is present. Table must instruct the
  // player to start OpenCode rather than invoke that CLI itself.
  await withProfile(async (env, cwd) => {
    const launcherMarker = await installOpenCodeStub(env);
    const { code, signal, output } = await launchTable(env, cwd, 15_000);
    assert.ok(!existsSync(launcherMarker), `Table invoked OpenCode without a registered service:\n${output}`);
    assert.equal(signal, null, `Daemon did not exit normally:\n${output}`);
    assert.notEqual(code, 0, `Daemon reported startup success without a service:\n${output}`);
    assert.match(output, /\bOpenCode\b/i);
    assert.match(output, /\b(?:start|launch)\b[^\n]*\b(?:OpenCode|service)\b|\bopencode\s+serve\b/i);
    assert.doesNotMatch(output, /\b(?:set|missing|requires?)\s+CORVRAN_PROVIDER_(?:BASE_URL|API_KEY)\b/i);
    assert.ok(!existsSync(env.TABLE_SOCKET_PATH), "Daemon exposed a player listener after startup failed");
  });
}

async function checkHungService(cwd: string) {
  const env = profileEnvironment(cwd);
  const registrationDir = join(env.XDG_STATE_HOME, "opencode");
  const registration = join(registrationDir, "service.json");
  const launcherMarker = await installOpenCodeStub(env);
  await mkdir(registrationDir, { mode: 0o700 });

  // This child owns the hung listener, and only its PID goes in the
  // registration. It is sacrificed if a regression sends it a signal.
  const owner = Bun.spawn([process.execPath, "--no-install", "--no-env-file", "-e", `
    import { appendFileSync, renameSync } from "node:fs";
    const listener = Bun.serve({
      hostname: "127.0.0.1", port: 0, idleTimeout: 0,
      fetch(request) {
        if (request.method !== "GET" || new URL(request.url).pathname !== "/api/info") {
          return new Response(null, { status: 404 });
        }
        appendFileSync("health-probed", ".");
        return new Promise(() => {});
      },
    });
    await Bun.write("service-url.tmp", listener.url.href);
    renameSync("service-url.tmp", "service-url");
  `], { cwd, env, stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  try {
    const address = join(cwd, "service-url");
    const readyBy = performance.now() + 5_000;
    while (!existsSync(address)) {
      assert.equal(owner.exitCode, null, "Fixture service exited before binding");
      assert.ok(performance.now() < readyBy, "Fixture service did not bind");
      await Bun.sleep(25);
    }
    const original = JSON.stringify({
      id: crypto.randomUUID(), pid: owner.pid, version: "2.5.1", url: await readFile(address, "utf8"),
    });
    await writeFile(registration, original, { mode: 0o600 });

    // Longer than discovery plus three two-second SDK probes. A regression
    // cannot pass just because the test timed out before recovery ran.
    const { code, signal, output } = await launchTable(env, cwd, 20_000);
    assert.ok(existsSync(join(cwd, "health-probed")), "Table never probed the registered fixture service");
    assert.ok(!existsSync(launcherMarker), `Table tried to launch a replacement service:\n${output}`);
    assert.equal(owner.signalCode, null, `Table signalled the registered service:\n${output}`);
    assert.equal(owner.exitCode, null, `Registered service exited during Table startup:\n${output}`);
    assert.doesNotThrow(() => process.kill(owner.pid, 0), "Registered service did not survive");
    assert.equal(await readFile(registration, "utf8"), original, "Table changed the existing service registration");
    assert.equal(signal, null, `Table did not fail on its own:\n${output}`);
    assert.notEqual(code, 0, `Table reported success with an unresponsive service:\n${output}`);
    assert.match(output, /\bOpenCode\b/i);
    assert.ok(!existsSync(env.TABLE_SOCKET_PATH), "Table left its player socket behind");
  } finally {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill("SIGKILL");
    await owner.exited;
  }
}

async function writeHealthRegistration(env: ReturnType<typeof profileEnvironment>, url: string) {
  const directory = join(env.XDG_STATE_HOME, "opencode");
  await mkdir(directory, { mode: 0o700 });
  await writeFile(join(directory, "service.json"), JSON.stringify({
    id: crypto.randomUUID(), pid: process.pid, version: "2.5.1", url, password: "synthetic-health-test",
  }), { mode: 0o600 });
}

function assertHealthStartupFailed(
  env: ReturnType<typeof profileEnvironment>, { code, signal, output }: Awaited<ReturnType<typeof launchTable>>,
) {
  assert.equal(signal, null, `Table did not fail on its own:\n${output}`);
  assert.notEqual(code, 0, `Table accepted an unsafe OpenCode registration:\n${output}`);
  assert.match(output, /\bOpenCode\b/i);
  assert.ok(!existsSync(env.TABLE_SOCKET_PATH), "Table left its player socket behind");
}

async function checkNonLoopbackRegistration(cwd: string) {
  const env = profileEnvironment(cwd);
  const preload = join(cwd, "count-fetch.ts");
  const requests = join(cwd, "fetch-count");
  await writeFile(requests, "", { mode: 0o600 });
  await writeFile(preload, `
    import { appendFileSync } from "node:fs";
    const blocked = () => {
      appendFileSync(${JSON.stringify(requests)}, ".");
      throw new Error("Fixture transport blocked network access");
    };
    globalThis.fetch = Object.assign(async () => blocked(), { preconnect: blocked });
  `, { mode: 0o600 });
  await writeHealthRegistration(env, "http://192.0.2.1:4312/");
  const result = await launchTable(env, cwd, 15_000, preload);
  assert.equal((await readFile(requests, "utf8")).length, 0, "Table attempted to fetch from a non-loopback registration");
  assertHealthStartupFailed(env, result);
}

async function checkHealthRedirect(cwd: string) {
  const env = profileEnvironment(cwd);
  let healthRequests = 0;
  let redirectedRequests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      switch (new URL(request.url).pathname) {
        case "/api/info":
          healthRequests++;
          return new Response(null, { status: 302, headers: { Location: "/redirect-target" } });
        case "/redirect-target":
          redirectedRequests++;
          return Response.json({ version: "2.5.1", pid: process.pid });
        default:
          return new Response(null, { status: 404 });
      }
    },
  });
  try {
    await writeHealthRegistration(env, server.url.href);
    const result = await launchTable(env, cwd, 15_000);
    assert.ok(healthRequests > 0, "Table never requested the registered health endpoint");
    assert.equal(redirectedRequests, 0, "Table followed the OpenCode health redirect");
    assertHealthStartupFailed(env, result);
  } finally {
    await server.stop(true);
  }
}

const sandboxedFixtures = new Map([
  ["--hung-service-fixture", checkHungService],
  ["--non-loopback-registration-fixture", checkNonLoopbackRegistration],
  ["--health-redirect-fixture", checkHealthRedirect],
]);

async function runSandboxedFixture(flag: string) {
  await withProfile(async (env, cwd) => {
    // A regression cannot signal a process outside the test's PID
    // namespace, connect to a real loopback service, or reach the network.
    const readOnlyPaths = [checkout, process.execPath].filter((path) => path.startsWith("/tmp/"));
    const fixture = Bun.spawn([
      sandbox, "--unshare-net", "--unshare-pid", "--as-pid-1", "--die-with-parent", "--new-session",
      "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc",
      "--tmpfs", "/tmp",
      ...readOnlyPaths.flatMap((path) => ["--ro-bind", path, path]),
      "--bind", cwd, cwd, "--chdir", cwd, "--",
      process.execPath, "--no-install", "--no-env-file", import.meta.path, flag,
    ], {
      cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe",
      signal: AbortSignal.timeout(30_000), killSignal: "SIGKILL",
    });
    const [code, stdout, stderr] = await Promise.all([
      fixture.exited, new Response(fixture.stdout).text(), new Response(fixture.stderr).text(),
    ]);
    assert.equal(code, 0, `${stdout}\n${stderr}`);
  });
}

const fixture = import.meta.main ? sandboxedFixtures.get(process.argv[2]) : undefined;
if (fixture) {
  assert.equal(process.pid, 1, "Run the service fixture in its own PID namespace");
  await fixture(process.cwd());
} else {
  test.skipIf(process.platform !== "linux")(
    "explains how to start a missing OpenCode service without invoking the CLI", missingService, 30_000,
  );

  const isolatedTest = test.skipIf(process.platform !== "linux" || !existsSync(sandbox));
  isolatedTest("leaves an unresponsive registered OpenCode service alive without launching a replacement",
    () => runSandboxedFixture("--hung-service-fixture"), 35_000);
  isolatedTest("rejects a non-loopback OpenCode registration before any fetch",
    () => runSandboxedFixture("--non-loopback-registration-fixture"), 35_000);
  isolatedTest("does not follow a redirect from the OpenCode health endpoint",
    () => runSandboxedFixture("--health-redirect-fixture"), 35_000);
}
