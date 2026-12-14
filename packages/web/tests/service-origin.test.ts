import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "bun:test";
import { LibraryIndexSchema, LibraryOpenSchema, PlayerReceiptSchema, PlayerSnapshotSchema } from "@corvran/shared";
import { GET as getLibrary, POST as postLibrary } from "../app/api/library/route";
import { POST as postCommand } from "../app/api/player/commands/route";
import { GET as getSnapshot } from "../app/api/player/snapshot/route";

const loopback = "http://127.0.0.1:13030";
const publicOrigin = "https://table.example.ts.net:3030";
const publicHost = new URL(publicOrigin).host;
const daemonEntry = fileURLToPath(new URL("../../backend/src/table-daemon.ts", import.meta.url));
const adventureId = "service-origin-fixture";

function serveRequest(path: string, headers: Record<string, string | null> = {}, body?: object) {
  // Serve terminates TLS before proxying over HTTP. Host and Origin still describe the public URL.
  const requestHeaders = new Headers({
    Host: publicHost, "X-Forwarded-Proto": "https", "Sec-Fetch-Site": "same-origin",
    ...(body ? { Origin: publicOrigin, "Content-Type": "application/json" } : {}),
  });
  for (const [name, value] of Object.entries(headers)) {
    if (value === null) requestHeaders.delete(name);
    else requestHeaders.set(name, value);
  }
  return new Request(`${loopback}${path}`, {
    method: body ? "POST" : "GET",
    headers: requestHeaders,
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(5_000),
  });
}

async function responseJson(response: Response, status: number, label: string): Promise<unknown> {
  const body = await response.text();
  assert.equal(response.status, status, `${label}: ${body}`);
  return JSON.parse(body);
}

function setWebEnv(values: Record<string, string>) {
  const previous = new Map(Object.keys(values).map((name) => [name, process.env[name]]));
  Object.assign(process.env, values);
  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}

async function waitForSocket(socket: string, child: Bun.Subprocess, logs: Promise<string>) {
  const deadline = performance.now() + 8_000;
  while (performance.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      assert.fail(`Fixture daemon exited before serving its library:\n${await logs}`);
    }
    const response = await fetch(`${loopback}/library`, {
      unix: socket, proxy: false, signal: AbortSignal.timeout(500),
    }).catch(() => undefined);
    if (response) {
      await responseJson(response, 200, "internal library readiness");
      return;
    }
    await Bun.sleep(25);
  }
  assert.fail("Fixture daemon did not serve its library within 8 seconds");
}

test.skipIf(process.platform !== "linux")("Serve origin reaches the library and player routes without widening daemon authority", async () => {
  const root = await mkdtemp(join(tmpdir(), "table-serve-"));
  const socket = join(root, "table.sock");
  const restoreWebEnv = setWebEnv({
    TABLE_SOCKET_PATH: socket,
    TABLE_BROWSER_ORIGIN: loopback,
    TABLE_PUBLIC_ORIGIN: publicOrigin,
  });
  let child: Bun.Subprocess | undefined;
  try {
    const profile = join(root, "profile");
    const runtime = join(root, "runtime");
    const config = join(profile, "library.json");
    await Promise.all([join(profile, "save"), runtime, join(root, "home")]
      .map((path) => mkdir(path, { recursive: true, mode: 0o700 })));
    await writeFile(config, JSON.stringify({
      adventureID: adventureId, adventureRoot: "./save", system: "freeform",
      participants: [
        { id: "gm", name: "Game Master", role: "gm", controller: "agent" },
        { id: "rhea", name: "Rhea", role: "character", controller: "human" },
      ],
    }), { mode: 0o600 });
    const daemon = Bun.spawn([process.execPath, "--no-install", "--no-env-file", daemonEntry], {
      cwd: root, stdin: "ignore", stdout: "ignore", stderr: "pipe",
      env: {
        HOME: join(root, "home"), TMPDIR: root, PATH: "/usr/bin:/bin",
        XDG_CONFIG_HOME: join(root, "config"), XDG_CACHE_HOME: join(root, "cache"),
        XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_RUNTIME_DIR: runtime,
        CORVRAN_TEST_FIXTURE: "1",
        TABLE_CONFIG_PATH: config, TABLE_LIBRARY_ROOT: profile,
        TABLE_SOCKET_PATH: socket, TABLE_BROWSER_ORIGIN: loopback,
      },
    });
    child = daemon;
    await waitForSocket(socket, daemon, new Response(daemon.stderr).text());

    const libraryPath = "/api/library";
    const library = LibraryIndexSchema.parse(await responseJson(
      await getLibrary(serveRequest(libraryPath)), 200, "public library GET without Origin",
    ));
    assert.ok(library.adventures.some(({ id }) => id === adventureId));
    const open = { kind: "open", id: adventureId };
    for (const [label, headers] of [
      ["unconfigured host", { Host: "elsewhere.example.ts.net:3030" }],
      ["missing host port", { Host: "table.example.ts.net" }],
      ["spoofed proxy headers", {
        Host: "wrong.invalid:3030", "X-Forwarded-Host": publicHost, Forwarded: `host="${publicHost}";proto=https`,
      }],
      ["wrong origin port", { Origin: "https://table.example.ts.net" }],
      ["wrong origin scheme", { Origin: "http://table.example.ts.net:3030" }],
      ["missing POST origin", { Origin: null }],
      ["cross-site request", { "Sec-Fetch-Site": "cross-site" }],
    ] as const) {
      await responseJson(await postLibrary(serveRequest(libraryPath, headers, open)), 403, label);
    }
    const selected = LibraryOpenSchema.parse(await responseJson(
      await postLibrary(serveRequest(libraryPath, { "X-Forwarded-Host": publicHost }, open)),
      200, "public library open",
    ));
    const query = new URLSearchParams({ adventure: selected.adventure.id, selection: selected.selection });
    const snapshotPath = `/api/player/snapshot?${query}`;
    await responseJson(await getSnapshot(serveRequest(snapshotPath, {
      Host: "wrong.invalid:3030", "X-Forwarded-Host": publicHost,
    })), 403, "spoofed forwarded host on player GET without Origin");
    const snapshot = PlayerSnapshotSchema.parse(await responseJson(
      await getSnapshot(serveRequest(snapshotPath)), 200, "public player snapshot GET without Origin",
    ));
    assert.equal(snapshot.character.name, "Rhea");

    const commandsPath = `/api/player/commands?${query}`;
    const text = "A note sent through the public Table origin.";
    const command = {
      key: crypto.randomUUID(), expectedRevision: snapshot.sceneRevision, intent: { kind: "remember", text },
    };
    await responseJson(
      await postCommand(serveRequest(commandsPath, { Origin: "https://other.example.ts.net:3030" }, command)),
      403, "wrong player POST origin",
    );
    const receipt = PlayerReceiptSchema.parse(await responseJson(
      await postCommand(serveRequest(commandsPath, {}, command)), 202, "public player command",
    ));
    assert.equal(receipt.key, command.key);
    const after = PlayerSnapshotSchema.parse(await responseJson(
      await getSnapshot(serveRequest(snapshotPath)), 200, "public player snapshot after command",
    ));
    assert.deepEqual(after.memory, [...snapshot.memory, text]);

    for (const path of ["/library", `/player/snapshot?${query}`]) {
      for (const [name, value] of [["Host", publicHost], ["Origin", publicOrigin]]) {
        const direct = await fetch(`${loopback}${path}`, {
          unix: socket, proxy: false, headers: { [name]: value },
          signal: AbortSignal.timeout(2_000),
        });
        await responseJson(direct, 403, `direct public ${name} on daemon socket: ${path}`);
      }
    }

    for (const invalid of ["https://table.example.invalid:3030", `${publicOrigin}/path`, "not a URL"]) {
      process.env.TABLE_PUBLIC_ORIGIN = invalid;
      const request = new Request(`${loopback}${libraryPath}`, { headers: { Host: new URL(loopback).host } });
      await responseJson(await getLibrary(request), 503, `invalid public config must not fall back: ${invalid}`);
    }
  } finally {
    restoreWebEnv();
    try {
      if (child) {
        child.kill("SIGTERM");
        const watchdog = setTimeout(() => child?.kill("SIGKILL"), 5_000);
        try {
          await child.exited;
        } finally {
          clearTimeout(watchdog);
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
      await assert.rejects(lstat(root), { code: "ENOENT" });
    }
  }
}, 30_000);
