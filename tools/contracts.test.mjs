import assert from "node:assert/strict";
import test from "node:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

async function collectFiles(dir, exts) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await collectFiles(full, exts)));
    } else if (exts.some((e) => entry.name.endsWith(e))) {
      out.push(full);
    }
  }
  return out;
}

test("every frontend invoke() command is registered in Rust tauri::generate_handler!", async () => {
  const apiTs = await readFile("src/api.ts", "utf8");
  const libRs = await readFile("src-tauri/src/lib.rs", "utf8");

  const handlerMatch = libRs.match(/tauri::generate_handler!\[([\s\S]*?)\]/);
  assert.ok(handlerMatch, "generate_handler! block must exist in lib.rs");
  const registered = new Set(
    handlerMatch[1]
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean),
  );

  const invoked = [...apiTs.matchAll(/invoke(?:<[^>]*>)?\(\s*"([a-z0-9_]+)"/g)].map((m) => m[1]);
  assert.ok(invoked.length >= 25, "expected at least 25 Tauri IPC commands");
  for (const cmd of invoked) {
    assert.ok(registered.has(cmd), `frontend invokes unregistered Rust command: ${cmd}`);
  }
});

test("frontend UI source contains zero emojis (minimalist Fluent/Apple aesthetic)", async () => {
  const files = await collectFiles("src", [".ts", ".tsx", ".css"]);
  const emojiRe = /\p{Extended_Pictographic}/u;
  for (const file of files) {
    const text = await readFile(file, "utf8");
    assert.equal(emojiRe.test(text), false, `unexpected emoji found in ${file}`);
  }
});

test("no bare Alt+1/2/3 or Alt+D global shortcut hijacking in Rust backend", async () => {
  const libRs = await readFile("src-tauri/src/lib.rs", "utf8");
  assert.equal(
    /Shortcut::new\(\s*Some\(\s*Modifiers::ALT\s*\)/.test(libRs),
    false,
    "bare Modifiers::ALT global shortcuts hijack browser/explorer keys",
  );
});
