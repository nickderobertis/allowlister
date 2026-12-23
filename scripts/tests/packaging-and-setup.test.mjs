// scripts/dist.sh plan and scripts/setup-check.sh, driven as subprocesses:
//   * the release plan reads each package field whether the manifest states it
//     literally or inherits it from [workspace.package], fails naming a missing
//     one, and prints the real crate's asset names unchanged;
//   * the installer extracts the Windows zip with Windows' tar.exe when unzip is
//     missing, and names its recovery when neither extractor is there;
//   * setup readiness requires Node (the orchestrator's runtime) alongside the
//     rest of the toolchain.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const skip = process.platform === "win32" ? "bash scripts" : false;
const scratch = [];
after(() => scratch.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** A one-crate cargo package whose manifest is `manifest`, with dist.sh beside it. */
function stagePackage(manifest) {
  const dir = mkdtempSync(join(tmpdir(), "dist-plan-"));
  scratch.push(dir);
  mkdirSync(join(dir, "scripts"));
  mkdirSync(join(dir, "src"));
  copyFileSync(join(repo, "scripts/dist.sh"), join(dir, "scripts/dist.sh"));
  writeFileSync(join(dir, "src/main.rs"), "fn main() {}\n");
  writeFileSync(join(dir, "Cargo.toml"), manifest);
  return dir;
}

const plan = (dir) => spawnSync("bash", ["scripts/dist.sh", "plan"], { cwd: dir, encoding: "utf8" });

const PACKAGE = (license) => `[package]
name = "allowlister"
version = "1.2.3"
edition = "2021"
${license}
repository = "https://example.com/r"
description = "d"

[[bin]]
name = "allowlister"
path = "src/main.rs"
`;

test("the plan reads literal and workspace-inherited package fields alike", { skip }, () => {
  const literal = plan(stagePackage(PACKAGE('license = "MIT"')));
  assert.equal(literal.status, 0, literal.stderr);
  assert.match(literal.stdout, /^license: {4}MIT$/m);
  const inherited = plan(stagePackage(`${PACKAGE("license.workspace = true")}\n[workspace]\n\n[workspace.package]\nlicense = "Apache-2.0"\n`));
  assert.equal(inherited.status, 0, inherited.stderr);
  assert.match(inherited.stdout, /^package: {4}allowlister 1\.2\.3$/m);
  assert.match(inherited.stdout, /^license: {4}Apache-2\.0$/m);
});

test("the plan fails naming a field the manifest does not provide", { skip }, () => {
  const out = plan(stagePackage(PACKAGE("")));
  assert.equal(out.status, 1);
  assert.match(out.stderr, /missing required package field: license/);
});

test("the real crate's plan keeps every release asset name", { skip }, () => {
  const out = spawnSync("bash", ["scripts/dist.sh", "plan"], { cwd: repo, encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  const version = readFileSync(join(repo, "Cargo.toml"), "utf8").match(/^\[package\][^[]*?^version = "([^"]+)"/ms)[1];
  for (const asset of [
    `allowlister-v${version}-x86_64-unknown-linux-musl.tar.gz`,
    `allowlister-v${version}-aarch64-unknown-linux-musl.tar.gz`,
    `allowlister-v${version}-aarch64-apple-darwin.tar.gz`,
    `allowlister-v${version}-x86_64-pc-windows-msvc.zip`,
  ]) {
    assert.ok(out.stdout.includes(asset), `plan must still name ${asset}`);
  }
  assert.match(out.stdout, /^license: {4}MIT$/m);
});

/** Run the real installer with `uname` reporting `os`/`arch`; `curl` records any download it is asked for. */
function runInstaller(os, arch) {
  const dir = mkdtempSync(join(tmpdir(), "install-host-"));
  scratch.push(dir);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "downloads.log");
  writeFileSync(join(bin, "uname"), `#!/bin/sh\nif [ "$1" = -s ]; then echo ${os}; else echo ${arch}; fi\n`);
  writeFileSync(join(bin, "curl"), `#!/bin/sh\necho "$*" >> "${log}"\nexit 22\n`);
  chmodSync(join(bin, "uname"), 0o755);
  chmodSync(join(bin, "curl"), 0o755);
  const out = spawnSync("sh", [join(repo, "scripts/install.sh"), "--version", "v0.1.0", "--to", join(dir, "install")], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  let downloads = "";
  try {
    downloads = readFileSync(log, "utf8");
  } catch {
    // Nothing was fetched.
  }
  return { ...out, downloads };
}

test("the installer refuses Intel macOS instead of fetching a missing asset", { skip }, () => {
  const out = runInstaller("Darwin", "x86_64");
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /Intel macOS is no longer supported/);
  assert.equal(out.downloads, "", "no release asset is requested for Intel macOS");
});

test("the installer still requests the Apple Silicon macOS archive", { skip }, () => {
  const out = runInstaller("Darwin", "arm64");
  assert.notEqual(out.status, 0, "the doubled transport refuses every download");
  assert.match(out.downloads, /allowlister-v0\.1\.0-aarch64-apple-darwin\.tar\.gz/);
  assert.doesNotMatch(out.stderr, /no longer supported/);
});

/**
 * Run the real installer on a Linux or Windows Git Bash host whose release asset is a
 * real archive, or `corrupt` bytes under a matching checksum. `uname`, `curl`,
 * `cygpath` and System32's `tar.exe` are stand-ins for the host; `tar.exe` extracts with
 * Python's zipfile and records its arguments. `unzip: false` hides unzip from PATH,
 * and `systemRoot: false` leaves no Windows tar.exe.
 */
function runArchiveInstaller({ windows = true, unzip = false, systemRoot = true, corrupt = false }) {
  const dir = mkdtempSync(join(tmpdir(), "install-archive-"));
  scratch.push(dir);
  const bin = join(dir, "bin");
  const tools = join(dir, "tools");
  const assets = join(dir, "assets");
  for (const d of [bin, tools, assets, join(dir, "Windows/System32")]) mkdirSync(d, { recursive: true });
  // Every tool on PATH, first occurrence winning as PATH resolves it; unzip only when asked.
  // Linked names are tracked here: existsSync follows a host's dangling links.
  const linked = new Set(unzip ? [] : ["unzip"]);
  for (const entry of process.env.PATH.split(":")) {
    if (!existsSync(entry)) continue;
    for (const name of readdirSync(entry)) {
      if (linked.has(name)) continue;
      linked.add(name);
      symlinkSync(join(entry, name), join(tools, name));
    }
  }
  const target = windows ? "x86_64-pc-windows-msvc" : "x86_64-unknown-linux-musl";
  const archive = `allowlister-v0.1.0-${target}.${windows ? "zip" : "tar.gz"}`;
  if (corrupt) writeFileSync(join(assets, archive), "not an archive\n");
  else {
    writeFileSync(join(dir, "allowlister.exe"), "windows payload\n");
    const zipped = spawnSync("python3", ["-m", "zipfile", "-c", join(assets, archive), "allowlister.exe"], { cwd: dir, encoding: "utf8" });
    assert.equal(zipped.status, 0, zipped.stderr);
  }
  const sum = createHash("sha256").update(readFileSync(join(assets, archive))).digest("hex");
  writeFileSync(join(assets, `allowlister-v0.1.0-${target}.sha256`), `${sum}  ${archive}\n`);
  const calls = join(dir, "tar-calls.log");
  const stand = {
    uname: `#!/bin/sh\nif [ "$1" = -s ]; then echo ${windows ? "MINGW64_NT-10.0-20348" : "Linux"}; else echo x86_64; fi\n`,
    curl: `#!/bin/sh\n# curl -fsSL -o FILE URL\ncp "${assets}/\${4##*/}" "$3"\n`,
    cygpath: `#!/bin/sh\nprintf '%s\\n' "$2"\n`,
  };
  for (const [name, body] of Object.entries(stand)) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
  const tarExe = join(dir, "Windows/System32/tar.exe");
  writeFileSync(tarExe, `#!/bin/sh\necho "$*" >> "${calls}"\n[ "$1" = -xf ] && [ "$3" = -C ] || exit 2\nexec python3 -m zipfile -e "$2" "$4"\n`);
  chmodSync(tarExe, 0o755);
  const env = { ...process.env, PATH: `${bin}:${tools}`, SYSTEMROOT: systemRoot ? join(dir, "Windows") : "" };
  const out = spawnSync("sh", [join(repo, "scripts/install.sh"), "--version", "v0.1.0", "--to", join(dir, "install")], { encoding: "utf8", env });
  const installed = existsSync(join(dir, "install", windows ? "allowlister.exe" : "allowlister"));
  return { ...out, dir, installed, calls: existsSync(calls) ? readFileSync(calls, "utf8") : "" };
}

test("without unzip, the installer extracts the Windows zip with Windows' tar.exe", { skip }, () => {
  const out = runArchiveInstaller({});
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.calls, /^-xf \S+allowlister-v0\.1\.0-x86_64-pc-windows-msvc\.zip -C \S+unpack$/m);
  assert.equal(readFileSync(join(out.dir, "install/allowlister.exe"), "utf8"), "windows payload\n");
});

test("with neither unzip nor Windows' tar.exe, the installer names both and how to recover", { skip }, () => {
  const out = runArchiveInstaller({ systemRoot: false });
  assert.notEqual(out.status, 0);
  assert.match(out.stderr, /need 'unzip' or Windows' tar\.exe to extract \S+\.zip; install unzip and rerun the installer/);
  assert.equal(out.calls, "");
  assert.equal(out.installed, false);
});

test("an archive that fails to extract names its recovery and installs nothing, with each extractor", { skip }, () => {
  const hostUnzip = spawnSync("sh", ["-c", "command -v unzip"]).status === 0;
  for (const [name, options, expected] of [
    ["GNU tar", { windows: false }, /could not extract \S+\.tar\.gz; check free disk space and rerun the installer/],
    ["Windows' tar.exe", {}, /could not extract \S+\.zip with Windows' tar\.exe; install unzip and rerun the installer/],
    // The real unzip is the extractor here, so the case needs it on the host.
    ...(hostUnzip ? [["unzip", { unzip: true }, /could not extract \S+\.zip; check free disk space and rerun the installer/]] : []),
  ]) {
    const out = runArchiveInstaller({ ...options, corrupt: true });
    assert.notEqual(out.status, 0, name);
    assert.match(out.stderr, expected, name);
    assert.equal(out.installed, false, name);
  }
});

/** A copy of the setup scripts plus a bin dir of stand-ins for every required tool except `missing`. */
function stageSetup(missing) {
  const dir = mkdtempSync(join(tmpdir(), "setup-check-"));
  scratch.push(dir);
  cpSync(join(repo, "scripts"), join(dir, "repo/scripts"), { recursive: true });
  for (const f of ["rust-toolchain.toml", ".tool-versions", "justfile"]) copyFileSync(join(repo, f), join(dir, "repo", f));
  const required = readFileSync(join(repo, "scripts/setup-lib.sh"), "utf8").match(/^REQUIRED_BINS="([^"]+)"/m)[1].split(" ");
  mkdirSync(join(dir, "bin"));
  for (const b of required.filter((b) => !missing.includes(b))) {
    writeFileSync(join(dir, "bin", b), "#!/bin/sh\nexit 0\n");
    chmodSync(join(dir, "bin", b), 0o755);
  }
  const env = { PATH: `${join(dir, "bin")}:/usr/bin:/bin`, HOME: join(dir, "home") };
  spawnSync("bash", ["-c", ". scripts/setup-lib.sh; _write_stamp"], { cwd: join(dir, "repo"), env });
  return { dir, env, required };
}

const setupCheck = ({ dir, env }) => spawnSync("bash", [join(dir, "repo/scripts/setup-check.sh")], { encoding: "utf8", env });

test("readiness requires node and npm beside the rest of the toolchain", { skip }, (t) => {
  for (const tool of ["node", "npm"]) {
    if (spawnSync("bash", ["-c", `command -v ${tool}`], { env: { PATH: "/usr/bin:/bin" } }).status === 0) {
      t.skip(`${tool} is installed system-wide here, so it cannot be made missing`);
      return;
    }
  }
  const ready = stageSetup([]);
  assert.ok(ready.required.includes("node") && ready.required.includes("npm"));
  assert.equal(setupCheck(ready).status, 0, setupCheck(ready).stdout);
  const out = setupCheck(stageSetup(["node", "npm"]));
  assert.equal(out.status, 1);
  assert.match(out.stdout + out.stderr, /missing tools: node npm/);
});
