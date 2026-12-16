import assert from "node:assert/strict";
import {
  chmodSync, lstatSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { StartupError } from "../../scripts/table-common.mjs";
import { prepareProfile } from "../../scripts/table-profile.mjs";

function withProfile(run) {
  const root = mkdtempSync(join(tmpdir(), "table-profile-"));
  const temporary = join(root, "tmp");
  const dataHome = join(temporary, "data");
  const env = {
    HOME: join(root, "home"),
    TMPDIR: temporary,
    XDG_CACHE_HOME: join(root, "cache"),
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: dataHome,
    XDG_RUNTIME_DIR: join(root, "runtime"),
    XDG_STATE_HOME: join(root, "state"),
  };
  const previous = Object.keys(env).map((name) => [name, process.env[name]]);
  const appRoot = join(dataHome, "corvran-table");
  const profile = join(appRoot, "library-fixture");
  const directories = [appRoot, profile, join(profile, "library-data")];
  const config = join(profile, "library.json");

  try {
    mkdirSync(temporary, { mode: 0o700 });
    Object.assign(process.env, env);
    run({ temporary, dataHome, appRoot, directories, config });
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
    assert.throws(() => lstatSync(root), { code: "ENOENT" });
  }
}

test("prepareProfile accepts existing game directories without changing their modes", () => {
  withProfile(({ directories, config }) => {
    mkdirSync(directories.at(-1), { recursive: true });
    for (const mode of [0o755, 0o777]) {
      for (const directory of directories) chmodSync(directory, mode);
      assert.equal(prepareProfile(true), config);
      for (const directory of directories) {
        assert.equal(lstatSync(directory).mode & 0o777, mode, directory);
      }
    }
  });
});

test("prepareProfile still creates private paths and requires private config and fixture TMPDIR", () => {
  withProfile(({ temporary, directories, config }) => {
    assert.equal(prepareProfile(true), config);
    for (const directory of directories) assert.equal(lstatSync(directory).mode & 0o077, 0, directory);
    assert.equal(lstatSync(config).mode & 0o777, 0o600);

    chmodSync(config, 0o644);
    assert.throws(() => prepareProfile(true), /library config/i);
    chmodSync(config, 0o600);

    chmodSync(temporary, 0o755);
    assert.throws(() => prepareProfile(true), /fixture TMPDIR/i);
  });
});

test("prepareProfile rejects files and symlinks at a game directory path", () => {
  withProfile(({ dataHome, appRoot }) => {
    const target = join(dataHome, "target");
    mkdirSync(target, { recursive: true, mode: 0o700 });
    writeFileSync(appRoot, "", { mode: 0o600 });
    assert.throws(() => prepareProfile(true), StartupError);

    rmSync(appRoot);
    symlinkSync(target, appRoot);
    assert.throws(() => prepareProfile(true), StartupError);
  });
});
