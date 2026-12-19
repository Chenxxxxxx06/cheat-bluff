import { readdir, readFile, lstat } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_AI_SETTINGS, AiSettingsStore } from "../out/main/ai-settings.mjs";

const ignore = new Set([".git", "node_modules", "dist", "artifacts", ".cache"]);
const SECRET_RE = /\bsk-[A-Za-z0-9_-]{28,}|\bgh[pousr]_[A-Za-z0-9_]{30,}|\bgithub_pat_[A-Za-z0-9_]{22,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/;
const LOCAL_USER_PATH_RE = /[A-Za-z]:\\Users\\[^\\/\s]+/i;

const violations = [];
let files = 0;

async function walk(dir = ".") {
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (ignore.has(e.name)) continue;
    const file = join(dir, e.name);
    const normPath = file.replaceAll("\\", "/");
    if (/^resources\/ocr-runtime\/(python|model-cache)(\/|$)/.test(normPath)) continue;
    if ((await lstat(file)).isSymbolicLink()) {
      violations.push({ file: normPath, reason: "unexpected symlink" });
      continue;
    }
    if (e.isDirectory()) {
      await walk(file);
      continue;
    }
    files++;
    if (
      /^(?:ai-settings|replica-data|protected-data-key|knowledge-index|cheater-desktop-v1|interview-budget)\.json$/.test(e.name)
      || /^\.env/.test(e.name)
      || /\.(?:key|pem|p12|pfx|log|tmp)$/.test(e.name)
    ) {
      violations.push({ file: normPath, reason: "private configuration or runtime file" });
    }
    if (/\.(?:mjs|js|json|md|yml|yaml|html|css|py|ps1|cmd)$/.test(file)) {
      const text = await readFile(file, "utf8");
      if (SECRET_RE.test(text)) {
        violations.push({ file: normPath, reason: "possible secret (value omitted)" });
      }
      if (normPath !== "tools/audit-public.mjs" && LOCAL_USER_PATH_RE.test(text)) {
        violations.push({ file: normPath, reason: "hardcoded local user path" });
      }
    }
  }
}

await walk();
const store = new AiSettingsStore({ filePath: "unused" });
if (store.getPublicSettings().hasApiKey || store.getPublicSettings().hasSeparateAsrApiKey) {
  violations.push({ reason: "nonempty default credential" });
}
if (!new URL(DEFAULT_AI_SETTINGS.baseUrl).hostname.endsWith(".invalid")) {
  violations.push({ reason: "live default endpoint" });
}
if (violations.length) {
  console.error(JSON.stringify({ status: "failed", violations }, null, 2));
  process.exitCode = 1;
} else {
  console.log(
    JSON.stringify(
      {
        status: "passed",
        files,
        emptyDefaultCredentials: true,
        placeholderEndpoint: true,
        scope: "Source-file and default-settings checks; screenshots require visual review.",
      },
      null,
      2,
    ),
  );
}
