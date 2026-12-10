#!/usr/bin/env node
// Orca VM recipe adapter for Upstash Box.
//
// Commands:
//   setup    store the API key, create and register an SSH key, trust the gateway host key,
//            and install this adapter at a fixed path the recipe can call
//   create   Orca `create` phase (provisioned-root, SSH mode): one box per workspace
//   suspend  Orca `suspend` phase (workspace sleep): pause the box
//   resume   Orca `resume` phase: resume the box and print the SSH connection again
//   destroy  Orca `destroy` phase: delete the box named in the lifecycle payload
//   doctor   check local setup without creating anything
//
// Contract: only the recipe-result JSON goes to stdout. Everything else goes to stderr.

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Box } from "@upstash/box";

const VERSION = "0.2.0";
const HOME_DIR = path.join(os.homedir(), ".upstash", "box-orca");
const CONFIG_PATH = path.join(HOME_DIR, "config.json");
const KEY_PATH = path.join(HOME_DIR, "id_ed25519");
const APP_DIR = path.join(HOME_DIR, "app");
const BIN_PATH = path.join(HOME_DIR, "bin", "box-orca");
// One file per Orca VM instance, naming the box create made for it (see recordInstance).
const INSTANCES_DIR = path.join(HOME_DIR, "instances");
const DEFAULT_BASE_URL = "https://us-east-1.box.upstash.com";
const PROJECT_ROOT = "/workspace/home/repo";
const BUNDLE_PATH = "/workspace/home/.box-orca/repo.bundle";
// Host key of the Upstash Box SSH gateway (us-east-1). Pinned so setup never trusts a key
// fetched over the network.
const GATEWAY_HOST_KEY =
  "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAACAQDQwt9fucfueVHWq9IQBXEPgXSGOADd51v0p4zW/m31XxQ6rf1yW4tEHG2+Cbg2Br1P1Hdy0u05khmUOnB/aY2HjED2L9XhaEzFJMAELcNOqr/u44RIfcZIi+HtdQCVv6ZkRPK2wC/BRmH+y2NktlD1QolIZUaLuR9EDtj1CVQTVBoW+Oqgq5DdrC5vQHj2J+Gh8iUUgDRbLvA2/Ex/nRHpvsgdeGmIy+Wn0eeQIkYRF6IFEvmDsn5/pmYR09VU99AzY0yDBr2kAkCu+YfCSy/TKiHfWp8/ceCxJDKi/8iD3JWA9WMdCutfOetGnkfXuy0WbndqhOkYqDPblaKfNbbh5VZRfJnHVush+LK2Rv1R2V/au8NllQZVkOUCWz4qp1xPQXO1F0weEh7nPm8jzTjEfV+ZnBX0AhJHFKHkvVdGMg07NrsqQN5NPKYAZfbVBGPpSuya+eu3jVg14AiYe7MThD/yqGWrjilF11OmWTOm2PGyA/wo1zNOt+Zf1CQJfj+kZViQ8MYTe/snEq1v8TYagTh40GDerxHZ+0IxEsbOnvbXkGPIDVMg44++fWyZyGb7EZsKrGe5bPO8+SApG+p3E+t2FASwnQgsGsShUHhfPNchR+1he20ZbXUPpSUa2n1caVK5CwtrsJITsAscjaK3DY2MD9WcHyj9FOBsfWHQ3Q==";

// Keep stdout clean for the recipe result, even if a dependency logs.
const writeResult = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");
console.log = (...a) => console.error(...a);
// Remove credentials from any URL in a message: the user:password part, and query strings.
const redact = (text) =>
  String(text)
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1")
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s?#]+)[?#][^\s'"]*/gi, "$1");
const log = (...a) => {
  const msg = redact(a.join(" "));
  console.error("[box-orca]", msg);
  if (LIFECYCLE.has(process.argv[2])) trace({ at: Math.round(performance.now()), msg: msg.slice(0, 200) });
};

class UserError extends Error {}

// One line per lifecycle call in ~/.upstash/box-orca/lifecycle.log, for debugging what Orca ran.
// Never logs secrets: box ids, timings, and the shape of Orca's payload only.
const LIFECYCLE = new Set(["create", "suspend", "resume", "destroy"]);
function trace(fields) {
  try {
    fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });
    const line = JSON.stringify({ t: new Date().toISOString(), cmd: process.argv[2], pid: process.pid, ...fields });
    fs.appendFileSync(path.join(HOME_DIR, "lifecycle.log"), line + "\n", { mode: 0o600 });
  } catch {}
}

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: "utf8", ...opts });
  if (r.error) throw r.error;
  return r;
}

function shOk(cmd, args, opts = {}) {
  const r = sh(cmd, args, opts);
  if (r.status !== 0) {
    throw new Error(`${cmd} ${args.join(" ")} failed (${r.status}): ${(r.stderr || r.stdout || "").trim()}`);
  }
  return r.stdout.trim();
}

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const [k, v] = a.slice(2).split("=", 2);
    flags[k] = v ?? (argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true);
  }
  return flags;
}

function readConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new UserError(`Not set up. Run: npx -y github:upstash/box-orca-plugin#v${VERSION} setup`);
  }
  const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  if (!cfg.apiKey) throw new UserError(`${CONFIG_PATH} has no apiKey. Run setup again.`);
  return { baseUrl: DEFAULT_BASE_URL, size: "small", ...cfg };
}

function writeConfig(cfg) {
  fs.mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(CONFIG_PATH, 0o600);
}

const sshHost = (cfg) => new URL(cfg.baseUrl).hostname;

function sshArgs(cfg, boxId) {
  return [
    "-i", KEY_PATH,
    "-o", "IdentitiesOnly=yes",
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=yes",
    "-o", "ConnectTimeout=15",
    `${boxId}@${sshHost(cfg)}`,
  ];
}

// ---------- setup ----------

async function readSecretFromStdin(prompt) {
  if (!process.stdin.isTTY) {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    return Buffer.concat(chunks).toString("utf8").trim();
  }
  process.stderr.write(prompt);
  const r = sh("sh", ["-c", "stty -echo; IFS= read -r k; stty echo; printf '%s' \"$k\""], {
    stdio: ["inherit", "pipe", "inherit"],
  });
  process.stderr.write("\n");
  return (r.stdout || "").trim();
}

function ensureKnownHost(host) {
  const sshDir = path.join(os.homedir(), ".ssh");
  const knownHosts = path.join(sshDir, "known_hosts");
  const found = sh("ssh-keygen", ["-F", host, "-f", knownHosts]);
  const existing = (found.stdout || "")
    .split("\n")
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => l.split(/\s+/).slice(1, 3).join(" "));
  if (existing.includes(GATEWAY_HOST_KEY)) return "already trusted";
  if (existing.some((k) => k.startsWith("ssh-rsa "))) {
    throw new UserError(
      `~/.ssh/known_hosts has a different ssh-rsa key for ${host}. Remove it with ` +
        `\`ssh-keygen -R ${host}\` only if you know why it changed, then run setup again.`,
    );
  }
  fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });
  fs.appendFileSync(knownHosts, `${host} ${GATEWAY_HOST_KEY}\n`, { mode: 0o600 });
  return "added";
}

async function registerSSHKey(cfg) {
  const publicKey = fs.readFileSync(`${KEY_PATH}.pub`, "utf8").trim();
  const name = `orca ${os.hostname()}`.replace(/[^A-Za-z0-9 ._@-]/g, "-").slice(0, 64);
  const res = await fetch(`${cfg.baseUrl}/v2/box/settings/ssh-keys`, {
    method: "POST",
    headers: { "X-Box-Api-Key": cfg.apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ name, public_key: publicKey }),
  });
  if (res.status === 201) return "registered";
  if (res.status === 409) return "already registered";
  throw new UserError(`Registering the SSH key failed (${res.status}): ${await res.text()}`);
}

function installSelf() {
  const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  if (path.resolve(pkgRoot) === path.resolve(APP_DIR)) return "already installed";
  const npm = path.join(path.dirname(process.execPath), "npm");
  fs.rmSync(APP_DIR, { recursive: true, force: true });
  fs.mkdirSync(APP_DIR, { recursive: true });
  for (const f of ["package.json", "bin", "orca-plugin.json", "vm-recipe.json"]) {
    const src = path.join(pkgRoot, f);
    if (fs.existsSync(src)) fs.cpSync(src, path.join(APP_DIR, f), { recursive: true });
  }
  shOk(fs.existsSync(npm) ? npm : "npm", ["install", "--omit=dev", "--no-audit", "--no-fund", "--silent"], {
    cwd: APP_DIR,
    stdio: ["ignore", "pipe", "pipe"],
  });
  fs.mkdirSync(path.dirname(BIN_PATH), { recursive: true });
  // Absolute node path: Orca launched from the Dock does not inherit the shell PATH.
  fs.writeFileSync(
    BIN_PATH,
    `#!/bin/sh\nexec ${q(process.execPath)} ${q(path.join(APP_DIR, "bin", "box-orca.mjs"))} "$@"\n`,
    { mode: 0o755 },
  );
  return BIN_PATH;
}

async function cmdSetup(flags) {
  const prev = fs.existsSync(CONFIG_PATH) ? JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) : {};
  const apiKey =
    (typeof flags["api-key"] === "string" && flags["api-key"]) ||
    process.env.UPSTASH_BOX_API_KEY ||
    prev.apiKey ||
    (await readSecretFromStdin("Upstash Box API key: "));
  if (!apiKey) throw new UserError("No API key given.");
  const cfg = {
    apiKey,
    baseUrl: flags["base-url"] || prev.baseUrl || DEFAULT_BASE_URL,
    size: flags.size || prev.size || "small",
  };
  // --github: give each box your local GitHub CLI login for git over HTTPS (see githubHeaders).
  const github = flags.github === true ? "gh" : flags.github ?? prev.github;
  if (github === "gh") cfg.github = "gh";
  else if (github && github !== "none") throw new UserError("--github takes no value (use your gh login) or none.");

  log("Checking the API key…");
  await Box.list({ apiKey: cfg.apiKey, baseUrl: cfg.baseUrl });
  writeConfig(cfg);
  log(`Config saved to ${CONFIG_PATH} (mode 600)`);

  if (!fs.existsSync(KEY_PATH)) {
    shOk("ssh-keygen", ["-t", "ed25519", "-N", "", "-C", `box-orca@${os.hostname()}`, "-f", KEY_PATH]);
    log(`SSH key created at ${KEY_PATH}`);
  }
  log(`SSH key: ${await registerSSHKey(cfg)}`);
  log(`Gateway host key: ${ensureKnownHost(sshHost(cfg))}`);
  log(`Adapter: ${installSelf()}`);
  if (cfg.github === "gh") {
    log(githubHeaders(cfg) ? "GitHub: boxes push with your gh login" : "GitHub: gh is not signed in here; run gh auth login");
  } else {
    log("GitHub: off. To push from workspaces, run setup again with --github (uses your gh login).");
  }
  log("Done. In Orca: Settings > Plugins > Install from git URL, then pick Upstash Box under Run on.");
}

// ---------- create ----------

// With --github, Box's proxy adds your local GitHub CLI token to the box's requests to github.com,
// so git over HTTPS (clone, fetch, push) works there. The token is write-only on the box record and
// never appears inside the box. Read fresh on each create, never stored by this adapter.
function githubHeaders(cfg) {
  if (cfg.github !== "gh") return undefined;
  let token = "";
  // Orca may start this without Homebrew on PATH, so try the usual install paths too.
  for (const gh of ["gh", "/opt/homebrew/bin/gh", "/usr/local/bin/gh"]) {
    try {
      const r = sh(gh, ["auth", "token", "--hostname", "github.com"]);
      if (r.status === 0 && r.stdout.trim()) {
        token = r.stdout.trim();
        break;
      }
    } catch {} // not installed there
  }
  if (!token) return undefined;
  const basic = "Basic " + Buffer.from(`x-access-token:${token}`).toString("base64");
  return { "github.com": { Authorization: basic } };
}

// ---------- Orca server pre-install ----------
// On first connect Orca installs its server (orcad, ~315 files) and a pinned Node into
// ~/.orca-remote, sending each file as its own SSH command: about 6 minutes through the gateway.
// So create installs both first: from Orca's GitHub release, else by uploading the folder Orca
// cached on this Mac (with the same Node from nodejs.org). Orca then finds them installed and skips
// its own install. Anything missing here just leaves the install to Orca.
const ORCA_ARTIFACTS = path.join(os.homedir(), "Library", "Application Support", "Orca", "orcad-artifacts");
const ORCA_SERVER_TARGET = "linux-arm64-glibc"; // Upstash Box runs arm64 Linux with glibc
const ORCA_SERVER_PATH = "/workspace/home/.box-orca/orcad.tgz";
const ORCA_NODE_PATH = "/workspace/home/.box-orca/node.tgz";

const sha256File = (file) => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");

// The newest server Orca built for the box's platform, with the Node archive it runs on.
function orcaServerCache() {
  try {
    const base = path.join(ORCA_ARTIFACTS, ORCA_SERVER_TARGET);
    const read = (dir, f) => fs.readFileSync(path.join(dir, f), "utf8").trim();
    const dirs = fs
      .readdirSync(base)
      .map((v) => path.join(base, v))
      .filter((d) => fs.existsSync(path.join(d, "orcad.js")) && fs.existsSync(path.join(d, ".runtime-node")))
      .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
    if (!dirs.length) return undefined;
    const dir = dirs[0];
    const version = read(dir, ".version");
    const nodeSha = read(dir, ".runtime-node");
    if (!/^[\w.+-]+$/.test(version) || !/^[0-9a-f]{64}$/.test(nodeSha)) return undefined;
    // Which archive holds that Node binary. Hashing it takes about a second, so remember it.
    const cachePath = path.join(HOME_DIR, "orca-node.json");
    let known = {};
    try {
      known = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    } catch {}
    const archives = path.join(ORCA_ARTIFACTS, "node", "archives");
    let node = known[nodeSha];
    if (!node || !fs.existsSync(path.join(archives, node.file))) {
      node = undefined;
      for (const file of fs.readdirSync(archives).filter((f) => /^node-v[\d.]+-linux-arm64\.tar\.gz$/.test(f))) {
        const bin = sh("tar", ["-xzOf", path.join(archives, file), `${file.replace(/\.tar\.gz$/, "")}/bin/node`], {
          encoding: "buffer",
          maxBuffer: 512 * 1024 * 1024,
        });
        if (bin.status !== 0) continue;
        if (crypto.createHash("sha256").update(bin.stdout).digest("hex") === nodeSha) {
          node = { file, archiveSha: sha256File(path.join(archives, file)) };
          known[nodeSha] = node;
          fs.writeFileSync(cachePath, JSON.stringify(known) + "\n", { mode: 0o600 });
          break;
        }
      }
    }
    if (!node) return undefined;
    return { dir, version, nodeSha, node, nodeArchive: path.join(archives, node.file) };
  } catch {
    return undefined;
  }
}

// Archive the cached server for upload. Returns the archive path, or undefined.
function packOrcaServer(server, outDir) {
  const file = path.join(outDir, "orcad.tgz");
  const r = sh("tar", [
    "-czf", file,
    "--exclude", "orcad.log", "--exclude", ".orcad-*", "--exclude", ".install-*",
    "-C", server.dir, ".",
  ], { env: { ...process.env, COPYFILE_DISABLE: "1" } }); // no macOS ._ metadata files
  return r.status === 0 ? file : undefined;
}

// Shell script run in the box: install Node and the server where Orca looks for them.
function orcaServerScript(server, nodeUploaded) {
  const nodeDir = `$HOME/.orca-remote/runtimes/node-${server.nodeSha}`;
  const serverDir = `$HOME/.orca-remote/orcad-${server.version}`;
  const nodeName = server.node.file.replace(/\.tar\.gz$/, "");
  const nodeVersion = nodeName.match(/^node-(v[\d.]+)-/)[1];
  return [
    "set -e",
    `[ "$(uname -m)" = aarch64 ] || { echo "not arm64; leaving the install to Orca"; exit 0; }`,
    `if [ ! -f "${nodeDir}/.verified" ]; then`,
    ...(nodeUploaded
      ? []
      : [`  curl -fsSL --retry 2 -o ${q(ORCA_NODE_PATH)} https://nodejs.org/dist/${nodeVersion}/${server.node.file}`]),
    `  echo ${q(`${server.node.archiveSha}  ${ORCA_NODE_PATH}`)} | sha256sum -c --quiet`,
    `  mkdir -p "${nodeDir}/bin"`,
    `  tar -xzOf ${q(ORCA_NODE_PATH)} ${q(`${nodeName}/bin/node`)} > "${nodeDir}/bin/node.part"`,
    `  echo "${server.nodeSha}  ${nodeDir}/bin/node.part" | sha256sum -c --quiet`,
    `  chmod 755 "${nodeDir}/bin/node.part" && mv -f "${nodeDir}/bin/node.part" "${nodeDir}/bin/node"`,
    `  touch "${nodeDir}/.verified"`,
    "fi",
    `rm -f ${q(ORCA_NODE_PATH)}`,
    `if [ ! -f "${serverDir}/.install-complete" ]; then`,
    `  rm -rf "${serverDir}.part" && mkdir -p "${serverDir}.part"`,
    `  tar -xzf ${q(ORCA_SERVER_PATH)} -C "${serverDir}.part"`,
    `  rm -rf "${serverDir}" && mv "${serverDir}.part" "${serverDir}"`,
    `  touch "${serverDir}/.install-complete"`,
    "fi",
    `rm -f ${q(ORCA_SERVER_PATH)}`,
    `echo "installed orcad-${server.version}"`,
  ].join("\n");
}

// The Orca app version on this Mac, e.g. "1.4.301".
function orcaAppVersion() {
  for (const app of ["/Applications/Orca.app", path.join(os.homedir(), "Applications", "Orca.app")]) {
    const r = spawnSync("plutil", ["-extract", "CFBundleShortVersionString", "raw", path.join(app, "Contents", "Info.plist")], { encoding: "utf8" });
    const v = !r.error && r.status === 0 ? r.stdout.trim() : "";
    if (/^\d+\.\d+\.\d+$/.test(v)) return v;
  }
  return undefined;
}

// Orca 1.4.256+ publishes a server-only Linux build with each release: orcad and its pinned Node, laid
// out as Orca installs them. The box downloads it from GitHub, so nothing is uploaded from here.
function orcaReleaseScript(version) {
  const base = `https://github.com/stablyai/orca/releases/download/v${version}`;
  const file = "orca-server-linux-arm64.tar.gz";
  const dir = `orca-server-${version}-linux-arm64`;
  return [
    "set -e",
    `[ "$(uname -m)" = aarch64 ] || { echo "not arm64" >&2; exit 1; }`,
    "t=$(mktemp -d) && trap 'rm -rf \"$t\"' EXIT && cd \"$t\"",
    `curl -fsSL --retry 2 -o ${file} ${base}/${file}`,
    `curl -fsSL --retry 2 -o sums.txt ${base}/orca-server-sha256sums.txt`,
    `grep ' ${file}$' sums.txt | sha256sum -c --quiet`,
    `tar -xzf ${file}`,
    `v=$(cat ${dir}/orcad/.version); n=$(cat ${dir}/orcad/.runtime-node)`,
    `echo "$n  ${dir}/runtimes/node-$n/bin/node" | sha256sum -c --quiet`,
    `r="$HOME/.orca-remote"; mkdir -p "$r/runtimes"`,
    `if [ ! -f "$r/runtimes/node-$n/.verified" ]; then rm -rf "$r/runtimes/node-$n"; mv ${dir}/runtimes/node-$n "$r/runtimes/"; touch "$r/runtimes/node-$n/.verified"; fi`,
    `if [ ! -f "$r/orcad-$v/.install-complete" ]; then rm -rf "$r/orcad-$v"; mv ${dir}/orcad "$r/orcad-$v"; touch "$r/orcad-$v/.install-complete"; fi`,
    `echo "$v"`,
  ].join("\n");
}

// Install Orca's server in the box before Orca connects: from Orca's GitHub release, else from the
// copy Orca cached on this Mac. Never fails create; at worst Orca installs it itself on connect.
async function preinstallOrcaServer(box, server, workDir) {
  const t = Date.now();
  const secs = () => ((Date.now() - t) / 1000).toFixed(1);
  const version = orcaAppVersion();
  if (version) {
    try {
      const r = await box.exec.command(`bash -c ${q(orcaReleaseScript(version))}`);
      if (r.exitCode === 0) {
        log(`Orca server ${String(r.result ?? r.stdout ?? "").trim()} installed from Orca ${version}'s release (${secs()}s)`);
        return;
      }
      log(`Orca ${version} has no server build the box could use (${(r.stderr || r.result || "").trim().split("\n").pop()})`);
    } catch (e) {
      log(`Could not download Orca's server in the box (${e.message})`);
    }
  }
  const archive = server && packOrcaServer(server, workDir);
  if (!archive) {
    log("Orca will install its server on connect.");
    return;
  }
  log(`Uploading Orca server ${server.version} from Orca's cache…`);
  try {
    await box.files.upload([{ path: archive, destination: ORCA_SERVER_PATH }]);
  } catch (e) {
    log(`Could not upload Orca's server (${e.message}); Orca will install it on connect.`);
    return;
  }
  await installOrcaServer(box, server);
}

async function installOrcaServer(box, server) {
  const t = Date.now();
  const run = (uploaded) => box.exec.command(`bash -c ${q(orcaServerScript(server, uploaded))}`);
  try {
    let r = await run(false);
    if (r.exitCode !== 0) {
      // The box could not download Node (network policy?); send Orca's own copy instead.
      log("Could not download Node in the box; uploading it…");
      await box.files.upload([{ path: server.nodeArchive, destination: ORCA_NODE_PATH }]);
      r = await run(true);
    }
    if (r.exitCode !== 0) throw new Error((r.stderr || r.result || "").trim().slice(-300));
    log(`Orca server ${server.version} installed (${((Date.now() - t) / 1000).toFixed(1)}s)`);
  } catch (e) {
    log(`Could not pre-install Orca's server (${e.message}); Orca will install it on connect.`);
  }
}

// A git bundle of head, or with base only the commits after base. Written into dir.
function prepareBundle(head, dir, base) {
  const ref = `refs/box-orca/tmp-${process.pid}-${Date.now()}`;
  const file = path.join(dir, base ? "delta.bundle" : "repo.bundle");
  shOk("git", ["update-ref", ref, head]);
  try {
    shOk("git", ["bundle", "create", file, ref, ...(base ? [`^${base}`] : [])], { stdio: ["ignore", "pipe", "pipe"] });
  } finally {
    sh("git", ["update-ref", "-d", ref]);
  }
  return { file, ref, bytes: fs.statSync(file).size };
}

// The local remotes, as the box should see them. Orca matches a workspace to its project by these
// (a fork needs its upstream), so the box gets all of them, not only origin.
function localRemotes(fallbackUrl) {
  const names = sh("git", ["remote"]).stdout.split("\n").map((n) => n.trim()).filter(Boolean);
  const remotes = names
    .map((name) => ({
      name,
      url: sh("git", ["remote", "get-url", name]).stdout.trim(),
      pushUrls: sh("git", ["remote", "get-url", "--push", "--all", name]).stdout.split("\n").map((u) => u.trim()).filter(Boolean),
    }))
    .filter((r) => r.url)
    .map((r) => {
      const url = boxRemoteUrl(r.url);
      if (!url) {
        log(`Leaving remote ${r.name} out of the box: only HTTP(S) and SSH remotes are copied.`);
        return undefined;
      }
      // Without its own push URL, a remote pushes to its fetch URL, here and in the box.
      const explicitPush = r.pushUrls.length > 0 && (r.pushUrls.length > 1 || r.pushUrls[0] !== r.url);
      if (!explicitPush) return { name: r.name, url, rawUrl: r.url };
      // Keep separate push URLs (for example upstream fetching the canonical repo, pushing to a fork).
      // If none can be copied (pushing turned off, or a local path), turn pushing off in the box too,
      // so a push never falls back to the fetch URL.
      const pushUrls = r.pushUrls.map(boxRemoteUrl).filter(Boolean);
      const omitted = r.pushUrls.length - pushUrls.length;
      if (!pushUrls.length) log(`Remote ${r.name}: its push URL can't be used in the box, so pushing to it is off there.`);
      else if (omitted) {
        log(`Remote ${r.name}: ${omitted} of its ${r.pushUrls.length} push URLs can't be used in the box ` +
          "(only HTTP(S) and SSH are copied), so pushes there skip them.");
      }
      return { name: r.name, url, rawUrl: r.url, pushUrls: pushUrls.length ? pushUrls : ["DISABLED"] };
    })
    .filter(Boolean);
  // Orca expects an origin. Without one, alias the remote Orca names, with that remote's push settings,
  // so the alias never pushes anywhere the original would not.
  const fallback = fallbackUrl && boxRemoteUrl(fallbackUrl);
  if (!remotes.some((r) => r.name === "origin") && fallback) {
    // Prefer the remote whose URL is exactly Orca's; else any with the same HTTPS URL, but only if
    // they all push the same way. Otherwise the alias gets pushing off.
    const exact = remotes.filter((r) => r.rawUrl === fallbackUrl.trim());
    const candidates = exact.length === 1 ? exact : remotes.filter((r) => r.url === fallback);
    const policies = new Set(candidates.map((r) => JSON.stringify(r.pushUrls ?? null)));
    const same = candidates.length && policies.size === 1 ? candidates[0] : undefined;
    remotes.unshift({ url: fallback, pushUrls: same ? same.pushUrls : ["DISABLED"], name: "origin" });
    if (!same) log("Added origin for Orca with pushing off: no single remote of yours matches it.");
  }
  return remotes.map(({ rawUrl, ...r }) => (r.pushUrls ? r : { name: r.name, url: r.url }));
}

// A branch the box can fetch from GitHub (or another HTTPS host) that already holds most of head's
// history: the merge base with upstream's or origin's default branch. Then only the commits after
// it are uploaded from this machine.
function fetchableBase(head, remotes) {
  const order = ["upstream", "origin", ...remotes.map((r) => r.name)];
  for (const name of [...new Set(order)]) {
    const remote = remotes.find((r) => r.name === name);
    if (!remote || !/^https:\/\//.test(remote.url)) continue;
    const symbolic = sh("git", ["symbolic-ref", "--quiet", `refs/remotes/${name}/HEAD`]).stdout.trim();
    const candidates = [symbolic, `refs/remotes/${name}/main`, `refs/remotes/${name}/master`].filter(Boolean);
    for (const ref of candidates) {
      if (sh("git", ["rev-parse", "--verify", "--quiet", ref]).status !== 0) continue;
      const base = sh("git", ["merge-base", head, ref]).stdout.trim();
      if (base) return { remote, branch: ref.replace(`refs/remotes/${name}/`, ""), base };
    }
  }
  return undefined;
}

// The Box file API takes files up to 100 MiB.
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

// Run with node in the box: marks Claude Code's onboarding as done. The folder trust prompt is left
// to the user: trusting it would apply the branch's own .claude settings without asking.
const CLAUDE_FIRST_RUN = `
const fs = require("node:fs"), p = require("node:os").homedir() + "/.claude.json";
let c = {}; try { c = JSON.parse(fs.readFileSync(p, "utf8")); } catch {}
c.hasCompletedOnboarding = true;
c.hasSeenAutoDefaultNudge = true;
fs.writeFileSync(p, JSON.stringify(c, null, 2), { mode: 0o600 });
`;

// ---------- instances ----------
// Orca can send destroy with only an instance id, when create started but never returned a result
// (it failed, timed out, or Orca quit). So create labels the box with the instance id and records it
// locally as soon as the box exists, and destroy finds the box from either.

// Box labels are at most 20 characters and Orca's instance ids are longer, so label with a hash.
const instanceLabel = (instanceId) =>
  "oi-" + crypto.createHash("sha256").update(instanceId).digest("hex").slice(0, 16);
const instancePath = (instanceId) => path.join(INSTANCES_DIR, `${instanceLabel(instanceId)}.json`);

function recordInstance(instanceId, boxId) {
  fs.mkdirSync(INSTANCES_DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(instancePath(instanceId), JSON.stringify({ instanceId, boxId }) + "\n", { mode: 0o600 });
}

function forgetInstance(instanceId) {
  if (instanceId) fs.rmSync(instancePath(instanceId), { force: true });
}

// The box create recorded for an instance, if any.
function recordedBoxId(instanceId) {
  try {
    return JSON.parse(fs.readFileSync(instancePath(instanceId), "utf8")).boxId;
  } catch {
    return undefined;
  }
}

// The boxes carrying an instance's label (a box can exist before it was recorded).
async function instanceBoxIds(cfg, instanceId) {
  const boxes = await Box.list({ apiKey: cfg.apiKey, baseUrl: cfg.baseUrl, label: instanceLabel(instanceId) });
  return boxes.filter((b) => b.status !== "deleted").map((b) => b.id);
}

// A remote URL as the box should see it: HTTP(S) (the box has no SSH key), with no user, password,
// query or fragment from the local URL. Anything else (local paths, other protocols) returns
// undefined and the remote is left out, so no credential can reach the box.
function boxRemoteUrl(url) {
  let u = url.trim();
  const scp = u.match(/^[^@/\s]+@([^:/\s]+):(?!\/\/)(.+)$/); // git@github.com:owner/repo.git
  if (scp) u = `https://${scp[1]}/${scp[2].replace(/^\/+/, "")}`;
  const ssh = u.match(/^ssh:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/); // ssh://git@host[:port]/owner/repo.git
  if (ssh) u = `https://${ssh[1]}/${ssh[2]}`;
  let parsed;
  try {
    parsed = new URL(u);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
  // GitHub's SSH-over-443 host; its HTTPS endpoint is github.com.
  if (parsed.hostname === "ssh.github.com") {
    parsed.hostname = "github.com";
    parsed.port = "";
  }
  parsed.username = "";
  parsed.password = "";
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

async function waitForSSH(cfg, boxId, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < deadline) {
    const r = sh("ssh", [...sshArgs(cfg, boxId), `test -d ${q(PROJECT_ROOT + "/.git")} && echo ready`]);
    if (r.status === 0 && r.stdout.includes("ready")) return;
    last = (r.stderr || r.stdout || "").trim();
    await new Promise((res) => setTimeout(res, 3000));
  }
  throw new Error(`SSH to ${boxId} did not become ready: ${last}`);
}

async function cmdCreate() {
  const cfg = readConfig();
  const env = process.env;
  if (env.ORCA_RECIPE_RESULT_SCHEMA_VERSION !== "2") {
    throw new UserError(
      `This recipe needs provisioned-root (schema 2); Orca asked for schema ` +
        `${env.ORCA_RECIPE_RESULT_SCHEMA_VERSION ?? "(unset)"}. Update Orca to >=1.4.256.`,
    );
  }
  if (env.ORCA_REPO_PATH) process.chdir(env.ORCA_REPO_PATH);
  // A real workspace create passes the pinned source. `orca vm recipe doctor --provision` passes
  // these empty, so fall back to the local checkout's HEAD and origin.
  const fromOrca = Boolean(env.ORCA_REPO_REF_HEAD);
  const head = env.ORCA_REPO_REF_HEAD || shOk("git", ["rev-parse", "HEAD"]);
  const repoUrl = env.ORCA_REPO_URL || sh("git", ["remote", "get-url", "origin"]).stdout.trim();
  const repoRef = env.ORCA_REPO_REF || "HEAD";
  const branch =
    env.ORCA_REPO_BRANCH ||
    `orca-${(env.ORCA_VM_INSTANCE_ID || String(Date.now())).replace(/^orca-/, "").slice(0, 12)}`;
  if (!fromOrca) log(`No pinned source from Orca (self-test?); using local HEAD ${head.slice(0, 12)} on ${branch}`);
  if (!repoUrl) throw new UserError("The repository has no remote. Orca needs one to match the workspace: git remote add origin <url>");

  // The pinned commit must be in the local repo; fetch it with the user's local git auth if not.
  if (sh("git", ["cat-file", "-e", `${head}^{commit}`]).status !== 0) {
    log(`Fetching ${repoRef} from ${boxRemoteUrl(repoUrl) ?? "its remote"}…`);
    shOk("git", ["fetch", repoUrl, repoRef], { stdio: ["ignore", "pipe", "pipe"] });
    shOk("git", ["cat-file", "-e", `${head}^{commit}`]);
  }
  const userName = sh("git", ["config", "user.name"]).stdout.trim();
  const userEmail = sh("git", ["config", "user.email"]).stdout.trim();

  const remotes = localRemotes(repoUrl);
  const remoteNames = sh("git", ["remote"]).stdout.split("\n").map((n) => n.trim()).filter(Boolean);
  if (!remotes.length) {
    throw new UserError(
      `No remote of this repository can be used in a box (${remoteNames.join(", ") || "no remotes"}). ` +
        "Add an HTTPS or SSH remote, for example: git remote add origin https://github.com/<owner>/<repo>.git",
    );
  }
  const seed = fetchableBase(head, remotes);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "box-orca-"));
  // Remove the bundles however create ends, including errors before the box exists.
  process.once("exit", () => fs.rmSync(workDir, { recursive: true, force: true }));
  // Cancelled (Orca gave up, or Ctrl-C): delete the box if there is one, then exit, which removes
  // the bundles. A box still being created is labeled, so destroy finds it later.
  let box;
  let cleanup = async () => {};
  const onSignal = (sig) => {
    cleanup(sig).finally(() => process.exit(130));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  // The whole history, sent only when the box cannot fetch the base itself (private repo, no login).
  const fullBundle = () => {
    log(`Bundling ${head.slice(0, 12)}…`);
    const b = prepareBundle(head, workDir);
    log(`Bundle: ${(b.bytes / 1e6).toFixed(1)} MB`);
    if (b.bytes > MAX_UPLOAD_BYTES) {
      throw new UserError(
        `The repository bundle is ${(b.bytes / 1048576).toFixed(0)} MiB; Upstash Box uploads are limited to 100 MiB.`,
      );
    }
    return b;
  };
  let delta;
  if (seed && seed.base !== head) delta = prepareBundle(head, workDir, seed.base);
  let bundle = seed ? delta : fullBundle();

  const name = `orca-${branch}`.replace(/[^A-Za-z0-9-]/g, "-").replace(/-+/g, "-").slice(0, 48);
  const instanceId = env.ORCA_VM_INSTANCE_ID;
  const labels = instanceId ? ["orca", instanceLabel(instanceId)] : ["orca"];
  const boxOpts = { apiKey: cfg.apiKey, baseUrl: cfg.baseUrl, name, labels, size: cfg.size };
  if (cfg.github === "gh") {
    const attachHeaders = githubHeaders(cfg);
    if (attachHeaders) boxOpts.attachHeaders = attachHeaders;
    else log("GitHub: gh is not signed in on this computer (gh auth login), so the box cannot push.");
  }

  log("Creating box…");
  box = await Box.create({ ...boxOpts, runtime: "node" });
  log(`Box ${box.id} is up`);

  let cleaned = false;
  cleanup = async (why) => {
    if (cleaned) return;
    cleaned = true;
    log(`Create failed (${why}); deleting box ${box.id}…`);
    try {
      await box.delete();
      log(`Deleted ${box.id}`);
    } catch (e) {
      // Keep the instance record, so deleting the workspace in Orca can still find the box.
      log(`Could not delete ${box.id}: ${e.message}. Delete it in the Upstash Console (Box).`);
      return;
    }
    try {
      forgetInstance(instanceId);
    } catch (e) {
      log(`Could not remove the local instance record (${e.message})`);
    }
  };

  try {
    if (instanceId) {
      try {
        recordInstance(instanceId, box.id);
      } catch (e) {
        // destroy still finds the box by its instance label.
        log(`Could not record the instance locally (${e.message})`);
      }
    }
    await box.files.mkdir(path.posix.dirname(BUNDLE_PATH), { parents: true });
    // Install Orca's server while the repository is set up.
    // Optional: on any error, Orca installs its server on connect.
    const serverInstall = Promise.resolve()
      .then(() => preinstallOrcaServer(box, orcaServerCache(), workDir))
      .catch((e) => log(`Could not pre-install Orca's server (${e.message}); Orca will install it on connect.`));

    const run = async (lines) => {
      const r = await box.exec.command(`bash -c ${q(["set -e", `cd ${q(PROJECT_ROOT)}`, ...lines].join("\n"))}`);
      return { ok: r.exitCode === 0, out: String(r.result ?? r.stdout ?? "").trim(), err: (r.stderr || r.result || "").trim() };
    };
    const init = await box.exec.command(`bash -c ${q([
      "set -e",
      `git init --quiet ${q(PROJECT_ROOT)}`,
      `cd ${q(PROJECT_ROOT)}`,
      ...remotes.flatMap((r) => [
        `git remote add ${q(r.name)} ${q(r.url)}`,
        ...(r.pushUrls ?? []).map((u) => `git remote set-url --push --add ${q(r.name)} ${q(u)}`),
      ]),
    ].join("\n"))}`);
    if (init.exitCode !== 0) throw new Error(`Setting up the repository failed: ${(init.stderr || init.result || "").trim()}`);

    // Fetch the shared history from the git host inside the box, then only head's own commits from here.
    let seeded = false;
    if (seed) {
      log(`Fetching ${seed.remote.name}/${seed.branch} in the box from ${seed.remote.url}…`);
      const r = await run([
        `GIT_TERMINAL_PROMPT=0 timeout 600 git fetch --quiet --no-tags ${q(seed.remote.name)} ${q(`${seed.branch}:refs/remotes/${seed.remote.name}/${seed.branch}`)}`,
        `git cat-file -e ${q(`${seed.base}^{commit}`)}`,
      ]).catch((e) => ({ ok: false, err: e.message ?? String(e) }));
      seeded = r.ok;
      if (!seeded) log(`The box could not fetch it (${r.err.split("\n").pop()}); uploading the repository instead.`);
    }
    // Without a seed the full bundle was already built above.
    if (seed && !seeded) bundle = fullBundle();
    if (bundle) {
      log(`Uploading ${seeded ? `${bundle.bytes} bytes of local commits` : "repository"}…`);
      await box.files.upload([{ path: bundle.file, destination: BUNDLE_PATH }]);
    }

    const checkout = await run([
      // A bundle clone copies only branches and tags, so fetch the temporary ref explicitly.
      ...(bundle ? [`git fetch --quiet ${q(BUNDLE_PATH)} ${q(`${bundle.ref}:refs/box-orca/source`)}`] : []),
      `git checkout --quiet -B ${q(branch)} ${q(head)}`,
      ...(bundle ? ["git update-ref -d refs/box-orca/source", `rm -f ${q(BUNDLE_PATH)}`] : []),
      userName ? `git config user.name ${q(userName)}` : "true",
      userEmail ? `git config user.email ${q(userEmail)}` : "true",
      // Claude Code is preinstalled. Skip its first-run screens; logins and folder trust are left alone.
      `node -e ${q(CLAUDE_FIRST_RUN)}`,
      "git rev-parse HEAD",
    ]);
    if (!checkout.ok) throw new Error(`Checkout in box failed: ${checkout.err}`);
    const got = checkout.out.split("\n").pop();
    if (got !== head) throw new Error(`Checkout landed on ${got}, expected ${head}`);

    await serverInstall;
    log("Waiting for SSH…");
    await waitForSSH(cfg, box.id);

    writeResult(recipeResult(cfg, box.id));
  } catch (e) {
    await cleanup(e.message);
    throw e;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
}

// The SSH connection Orca dials. create and resume both print it.
function recipeResult(cfg, boxId) {
  return {
    schemaVersion: 2,
    checkoutMode: "provisioned-root",
    connection: {
      type: "ssh",
      projectRoot: PROJECT_ROOT,
      target: {
        label: `Upstash Box ${boxId}`,
        host: sshHost(cfg),
        port: 22,
        username: boxId,
        identityFile: KEY_PATH,
        identitiesOnly: true,
      },
    },
    userData: { provider: "upstash-box", resourceId: boxId },
  };
}

// suspend, resume and destroy get Orca's lifecycle payload on stdin.
async function readPayload() {
  const chunks = [];
  if (!process.stdin.isTTY) for await (const c of process.stdin) chunks.push(c);
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  let id = process.env.REMOTE_WORKSPACE_ID;
  let payload;
  if (raw) {
    payload = JSON.parse(raw);
    id = payload?.recipeResult?.userData?.resourceId ?? id;
  }
  // Record the payload's shape (keys only, no values) to debug Orca contract changes.
  const shape = (v, d = 0) =>
    v && typeof v === "object" && d < 3
      ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, shape(x, d + 1)]))
      : typeof v;
  trace({ payload: payload ? shape(payload) : raw ? "unparsed" : "empty", resourceId: id ?? null });
  return { id, instanceId: payload?.instanceId ?? process.env.ORCA_VM_INSTANCE_ID };
}

async function payloadBoxId() {
  const { id } = await readPayload();
  if (!id) throw new UserError("No resourceId in the lifecycle payload.");
  return id;
}

const boxStatus = async (box) => (await box.getStatus()).status;

// ---------- suspend / resume ----------
// Sleep in Orca pauses the box: its processes stop, its files stay. Orca 1.4.256+ stops dialing a
// sleeping workspace (the Box SSH gateway would wake the box on any login). On wake, Orca restarts
// its daemon and resumes the agent conversation from its saved history; a command running at pause
// time is lost.

async function cmdSuspend() {
  const cfg = readConfig();
  const id = await payloadBoxId();
  const box = await Box.get(id, { apiKey: cfg.apiKey, baseUrl: cfg.baseUrl });
  if ((await boxStatus(box)) === "paused") {
    log(`Box ${id} is already paused`);
    return;
  }
  await box.pause();
  log(`Paused box ${id}`);
}

async function cmdResume() {
  const cfg = readConfig();
  const id = await payloadBoxId();
  const box = await Box.get(id, { apiKey: cfg.apiKey, baseUrl: cfg.baseUrl });
  const status = await boxStatus(box);
  if (status === "paused") {
    log(`Resuming box ${id}…`);
    await box.resume();
  } else {
    log(`Box ${id} is ${status}`);
  }
  await waitForSSH(cfg, id);
  writeResult(recipeResult(cfg, id));
}

// ---------- destroy ----------

async function cmdDestroy() {
  const cfg = readConfig();
  const { id, instanceId } = await readPayload();
  if (!id && !instanceId) throw new UserError("No resourceId or instanceId in the lifecycle payload.");

  // destroy must be safe to repeat: a box that is already gone counts as success.
  const gone = (e) => e?.statusCode === 404 || /not found|been deleted|already deleted/i.test(e?.message ?? "");
  const done = new Set();
  const del = async (boxId) => {
    if (done.has(boxId)) return;
    done.add(boxId);
    try {
      const box = await Box.get(boxId, { apiKey: cfg.apiKey, baseUrl: cfg.baseUrl });
      await box.delete();
      log(`Deleted box ${boxId}`);
    } catch (e) {
      if (!gone(e)) throw e;
      log(`Box ${boxId} is already gone`);
    }
  };
  // The box Orca knows about goes first, whatever happens with the lookup below.
  if (id) await del(id);
  const recorded = instanceId && recordedBoxId(instanceId);
  if (recorded) await del(recorded);

  // A create that never returned a result left no resourceId: find its boxes from the instance id.
  if (instanceId) {
    let found;
    try {
      found = await instanceBoxIds(cfg, instanceId);
    } catch (e) {
      // Fail so Orca retries; deleting again is safe.
      throw new Error(`Could not look up boxes for ${instanceId}: ${e.message}`);
    }
    for (const boxId of found) await del(boxId);
    if (!done.size) log(`No box was created for ${instanceId}`);
    try {
      forgetInstance(instanceId);
    } catch (e) {
      log(`Could not remove the local instance record (${e.message})`);
    }
  }
}

// ---------- doctor ----------

async function cmdDoctor() {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });
  let cfg;
  try {
    cfg = readConfig();
    add("config", true, CONFIG_PATH);
  } catch (e) {
    add("config", false, e.message);
  }
  add("ssh key", fs.existsSync(KEY_PATH), KEY_PATH);
  add("adapter installed", fs.existsSync(BIN_PATH), BIN_PATH);
  if (cfg) {
    try {
      await Box.list({ apiKey: cfg.apiKey, baseUrl: cfg.baseUrl });
      add("api key", true, "valid");
    } catch (e) {
      add("api key", false, e.message);
    }
    const kh = sh("ssh-keygen", ["-F", sshHost(cfg)]).stdout || "";
    add("gateway host key trusted", kh.includes(GATEWAY_HOST_KEY.split(" ")[1]), sshHost(cfg));
  }
  for (const c of checks) log(`${c.ok ? "ok  " : "FAIL"} ${c.name}: ${c.detail}`);
  if (checks.some((c) => !c.ok)) process.exitCode = 1;
}

// ---------- main ----------

const [cmd, ...rest] = process.argv.slice(2);
const commands = {
  setup: cmdSetup,
  create: cmdCreate,
  suspend: cmdSuspend,
  resume: cmdResume,
  destroy: cmdDestroy,
  doctor: cmdDoctor,
};
if (cmd === "--version" || cmd === "version") {
  console.error(VERSION);
} else if (!commands[cmd]) {
  console.error(`box-orca ${VERSION}\nUsage: box-orca <setup|create|suspend|resume|destroy|doctor>`);
  process.exitCode = 2;
} else {
  const started = Date.now();
  if (LIFECYCLE.has(cmd)) {
    trace({ start: true, vmMode: process.env.ORCA_VM_MODE ?? null, instance: process.env.ORCA_VM_INSTANCE_ID ?? null });
  }
  commands[cmd](parseFlags(rest))
    .then(() => LIFECYCLE.has(cmd) && trace({ ok: true, ms: Date.now() - started }))
    .catch((e) => {
      const userFacing = e instanceof UserError || e?.name === "BoxError";
      log(userFacing ? e.message : e.stack || e.message);
      if (LIFECYCLE.has(cmd)) trace({ ok: false, ms: Date.now() - started, error: redact(e.message) });
      process.exit(1);
    });
}
