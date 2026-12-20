import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const projectRoot = process.cwd();
const parentWorkspace = path.resolve(projectRoot, "..");
const homeDir = os.homedir();
const cargoHome = process.env.CARGO_HOME || path.join(homeDir, ".cargo");
const rustupHome = process.env.RUSTUP_HOME || path.join(homeDir, ".rustup");

function addVariants(map, rawPath, target) {
  if (!rawPath) return;
  const norm = path.resolve(rawPath);
  const candidates = new Set([
    norm,
    norm.replaceAll("\\", "/"),
    norm.replace(/^[A-Z]:/, (m) => m.toLowerCase()),
    norm.replace(/^[a-z]:/, (m) => m.toUpperCase()),
  ]);
  for (const c of candidates) {
    if (!map.has(c)) {
      map.set(c, target);
    }
  }
}

// Order matters: more specific prefixes first before broader parents
const remaps = new Map();
addVariants(remaps, cargoHome, "/cargo");
addVariants(remaps, rustupHome, "/rustup");
addVariants(remaps, projectRoot, "/src");
addVariants(remaps, parentWorkspace, "/workspace");
addVariants(remaps, homeDir, "/home");

const existingEncoded = process.env.CARGO_ENCODED_RUSTFLAGS
  ? process.env.CARGO_ENCODED_RUSTFLAGS.split("\x1f").filter(Boolean)
  : process.env.RUSTFLAGS
    ? process.env.RUSTFLAGS.split(/\s+/).filter(Boolean)
    : [];

const flags = [...existingEncoded];
for (const [from, to] of remaps.entries()) {
  flags.push(`--remap-path-prefix=${from}=${to}`);
}

const env = {
  ...process.env,
  CARGO_ENCODED_RUSTFLAGS: flags.join("\x1f"),
};
delete env.RUSTFLAGS;

const extraArgs = process.argv.slice(2);
const tauriBin = path.join(
  projectRoot,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "tauri.cmd" : "tauri",
);

const res = spawnSync(
  process.platform === "win32" ? "cmd.exe" : tauriBin,
  process.platform === "win32"
    ? ["/c", tauriBin, "build", ...extraArgs]
    : ["build", ...extraArgs],
  {
    cwd: projectRoot,
    env,
    stdio: "inherit",
  },
);

if (res.status !== 0) {
  process.exit(res.status ?? 1);
}

const exePath = path.join(
  projectRoot,
  "src-tauri",
  "target",
  "release",
  process.platform === "win32" ? "cheat-bluff.exe" : "cheat-bluff",
);
if (existsSync(exePath)) {
  const verify = spawnSync(
    process.execPath,
    [path.join(projectRoot, "tools", "verify-binary-hygiene.mjs"), exePath],
    { cwd: projectRoot, stdio: "inherit" },
  );
  if (verify.status !== 0) {
    process.exit(verify.status ?? 1);
  }
}
