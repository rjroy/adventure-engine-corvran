import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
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

async function withServeDaemon(
  exercise: (socket: string, profile: string) => Promise<void>,
  prepare?: (profile: string) => Promise<void>,
) {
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
    await prepare?.(profile);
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

    await exercise(socket, profile);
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
}

test.skipIf(process.platform !== "linux")("Serve origin reaches the library and player routes without widening daemon authority", async () => {
  await withServeDaemon(async (socket) => {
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
  });
}, 30_000);

function assertPrivateRevalidation(response: Response) {
  const policy = (response.headers.get("cache-control") ?? "").toLowerCase().split(/\s*,\s*/);
  assert.ok(policy.includes("private"), "Only a private cache may retain artwork");
  assert.ok(!policy.includes("public") && !policy.includes("no-store"), "A private cache must be able to reuse verified bytes");
  assert.ok(policy.includes("no-cache") || (policy.includes("max-age=0") && policy.includes("must-revalidate")),
    "Cached artwork must be revalidated before reuse");
}

test.skipIf(process.platform !== "linux")("only the current intact artwork can revalidate without a PNG body", async () => {
  const version = "a93e0d85-0961-4bde-8acc-a4a1e279c0d0";
  const retired = "f0dea5eb-75f0-45c8-95fa-5ff63ee5ff52";
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=", "base64",
  );
  // Use a timestamp exactly representable by the filesystem and utimes.
  const publishedAt = new Date("2025-01-01T00:00:00Z");
  const libraryPath = "/api/library";
  const imagePath = (version: string) => `${libraryPath}?${new URLSearchParams({ art: adventureId, version })}`;
  const artworkDirectory = (profile: string) => join(profile, "art", adventureId);
  const imageFile = (profile: string) => join(artworkDirectory(profile), `${version}.png`);
  await withServeDaemon(async (_socket, profile) => {
    const path = imagePath(version);
    const current = await getLibrary(serveRequest(path));
    assert.equal(current.status, 200);
    assert.equal(current.headers.get("content-type"), "image/png");
    assertPrivateRevalidation(current);
    const tag = current.headers.get("etag");
    assert.ok(tag, "Published artwork must have an HTTP entity tag");
    assert.match(tag, /^(?:W\/)?"[^"]+"$/);
    assert.deepEqual(Buffer.from(await current.arrayBuffer()), png);

    const conditional = { "If-None-Match": tag };
    const unchanged = await getLibrary(serveRequest(path, conditional));
    assert.equal(unchanged.status, 304);
    assert.equal(unchanged.headers.get("etag"), tag);
    assertPrivateRevalidation(unchanged);
    assert.equal((await unchanged.arrayBuffer()).byteLength, 0, "Revalidation must not download an unchanged PNG");

    const mismatch = await getLibrary(serveRequest(path, { "If-None-Match": '"unrelated-version"' }));
    assert.equal(mismatch.status, 200, "A different cached representation does not validate");
    assert.equal(mismatch.headers.get("etag"), tag);
    assert.deepEqual(Buffer.from(await mismatch.arrayBuffer()), png);

    const stale = await getLibrary(serveRequest(imagePath(retired), conditional));
    await responseJson(stale, 404, "A matching tag and leftover file cannot authorize a retired version");
    assert.match(stale.headers.get("cache-control") ?? "", /\bno-store\b/);
    await responseJson(await getLibrary(serveRequest(path, { ...conditional, "Sec-Fetch-Site": "cross-site" })),
      403, "A matching tag does not bypass the origin guard");

    const changed = Buffer.from(png);
    changed[32] ^= 1;
    await writeFile(imageFile(profile), changed);
    await utimes(imageFile(profile), publishedAt, publishedAt);
    const tampered = await getLibrary(serveRequest(path, conditional));
    await responseJson(tampered, 404, "Same-size tampering with restored mtime must not return 304");
    assert.match(tampered.headers.get("cache-control") ?? "", /\bno-store\b/);

    await writeFile(imageFile(profile), png);
    const restored = await getLibrary(serveRequest(path));
    assert.equal(restored.status, 200, "Verify the PNG is available again before opting out");
    assert.equal(restored.headers.get("etag"), tag);
    assert.deepEqual(Buffer.from(await restored.arrayBuffer()), png);
    await responseJson(await postLibrary(serveRequest(libraryPath, {}, {
      kind: "art", id: adventureId, enabled: false, artStyle: "",
    })), 200, "Disable artwork");
    const revoked = await getLibrary(serveRequest(path, conditional));
    await responseJson(revoked, 404, "Opting out revokes the last valid URL immediately");
    assert.match(revoked.headers.get("cache-control") ?? "", /\bno-store\b/);
  }, async (profile) => {
    const directory = artworkDirectory(profile);
    await mkdir(directory, { mode: 0o700, recursive: true });
    await writeFile(imageFile(profile), png, { mode: 0o600 });
    await utimes(imageFile(profile), publishedAt, publishedAt);
    await writeFile(join(directory, `${retired}.png`), png, { mode: 0o600 });
    await writeFile(join(directory, "state.json"), JSON.stringify({
      enabled: true, status: "ready", style: "", lastScene: null,
      illustration: { version, digest: createHash("sha256").update(png).digest("hex") },
    }), { mode: 0o600 });
  });
}, 30_000);
