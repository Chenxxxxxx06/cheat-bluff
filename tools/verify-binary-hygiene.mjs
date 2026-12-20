import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const targetPath =
  process.argv[2] ||
  path.join("src-tauri", "target", "release", "cheat-bluff.exe");

if (!existsSync(targetPath)) {
  console.error(`Binary not found: ${targetPath}`);
  process.exit(1);
}

const buf = await readFile(targetPath);
const asciiText = buf.toString("latin1");
const utf16Text = buf.toString("utf16le");

const userPathRe = new RegExp("[A-Za-z]:[\\\\/]Users[\\\\/][^\\x00\"'\\r\\n]{1,120}", "gi");
const posixUserPathRe = /\/Users\/[A-Za-z0-9._-]{2,}\/[^\x00"'\r\n]{1,80}/g;

const username = os.userInfo().username;
const parentDirName = path.basename(path.resolve(".."));

const findings = [];

function checkPattern(label, text, re) {
  const matches = [...text.matchAll(re)].map((m) => m[0]);
  if (matches.length > 0) {
    findings.push({
      label,
      count: matches.length,
      samples: matches.slice(0, 5),
    });
  }
}

checkPattern("ascii:windows_user_path", asciiText, userPathRe);
checkPattern("utf16:windows_user_path", utf16Text, userPathRe);
checkPattern("ascii:posix_user_path", asciiText, posixUserPathRe);

if (username && username.length >= 4 && !["user", "root", "admin", "runner"].includes(username.toLowerCase())) {
  const esc = username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const userRe = new RegExp(`.{0,24}${esc}.{0,40}`, "gi");
  checkPattern("ascii:os_username", asciiText, userRe);
  checkPattern("utf16:os_username", utf16Text, userRe);
}

if (parentDirName && parentDirName.length >= 4 && parentDirName !== "cheat-bluff-tauri") {
  const esc = parentDirName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const dirRe = new RegExp(`.{0,24}${esc}.{0,40}`, "gi");
  checkPattern("ascii:workspace_dir", asciiText, dirRe);
  checkPattern("utf16:workspace_dir", utf16Text, dirRe);
}

if (findings.length > 0) {
  console.error(
    JSON.stringify(
      { status: "failed", binary: targetPath, sizeBytes: buf.length, findings },
      null,
      2,
    ),
  );
  process.exit(1);
}

console.log(
  JSON.stringify(
    {
      status: "passed",
      binary: targetPath,
      sizeBytes: buf.length,
      localUserPaths: 0,
      osUsernameLeaks: 0,
      workspacePathLeaks: 0,
    },
    null,
    2,
  ),
);
