import { readdir, readFile, lstat } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

const IGNORE_DIRS = new Set([".git", "node_modules", "dist", "target", "gen", ".cache", ".local"]);
const SECRET_RE =
  /\bsk-[A-Za-z0-9_-]{28,}|\bgh[pousr]_[A-Za-z0-9_]{30,}|\bgithub_pat_[A-Za-z0-9_]{22,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/;
const LOCAL_USER_PATH_RE = /[A-Za-z]:\\Users\\[^\\/\s]+/i;

function escapeRegExp(literal) {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function loadOptionalLocalDenylist() {
  const candidates = [
    process.env.PUBLIC_AUDIT_DENYLIST_FILE,
    resolve("..", ".local", "public-audit-denylist.txt"),
  ].filter(Boolean);

  for (const filePath of candidates) {
    if (!existsSync(filePath)) continue;
    const raw = await readFile(filePath, "utf8");
    const terms = raw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"));
    if (terms.length === 0) return null;
    const pattern = terms.map(escapeRegExp).join("|");
    return new RegExp(pattern, "iu");
  }
  return null;
}

const localDenyRe = await loadOptionalLocalDenylist();
const violations = [];
let filesChecked = 0;

async function walk(dir = ".") {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    const norm = full.replaceAll("\\", "/");
    if ((await lstat(full)).isSymbolicLink()) {
      violations.push({ file: norm, reason: "unexpected symlink" });
      continue;
    }
    if (entry.isDirectory()) {
      await walk(full);
      continue;
    }
    filesChecked += 1;

    if (
      /^(?:ai-settings|replica-data|protected-data-key|knowledge-index|cheater-desktop-v1|interview-budget)\.json$/.test(
        entry.name,
      ) ||
      entry.name === "Local State" ||
      entry.name === "AGENTS.md" ||
      /^\.env/.test(entry.name) ||
      /\.(?:key|pem|p12|pfx|log|tmp|bin)$/.test(entry.name)
    ) {
      violations.push({ file: norm, reason: "private runtime or credential file" });
      continue;
    }

    if (/\.(?:rs|toml|ts|tsx|js|mjs|json|md|html|css|yml|yaml|ps1|cmd)$/.test(entry.name)) {
      const text = await readFile(full, "utf8");
      if (SECRET_RE.test(text)) {
        violations.push({ file: norm, reason: "possible secret credential" });
      }
      if (norm !== "tools/audit-public.mjs" && LOCAL_USER_PATH_RE.test(text)) {
        violations.push({ file: norm, reason: "hardcoded local Windows user path" });
      }
      if (localDenyRe && localDenyRe.test(text)) {
        violations.push({ file: norm, reason: "matched local privacy denylist" });
      }
    }
  }
}

await walk();

// Verify default AI settings in settings.rs use placeholder .invalid endpoints
const settingsRs = await readFile("src-tauri/src/settings.rs", "utf8");
if (
  !settingsRs.includes("https://api.example.invalid/v1") ||
  !settingsRs.includes("wss://speech.example.invalid/inference")
) {
  violations.push({
    file: "src-tauri/src/settings.rs",
    reason: "missing .invalid placeholder default endpoints",
  });
}

if (violations.length > 0) {
  console.error(JSON.stringify({ status: "failed", filesChecked, violations }, null, 2));
  process.exitCode = 1;
} else {
  console.log(
    JSON.stringify(
      {
        status: "passed",
        filesChecked,
        emptyDefaultCredentials: true,
        placeholderEndpoint: true,
        localDenylistChecked: Boolean(localDenyRe),
      },
      null,
      2,
    ),
  );
}
