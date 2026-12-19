import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

const TRANSIENT_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const RETRY_DELAYS_MS = [15, 35, 70, 130, 220];
let atomicWriteSeq = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function writeFileAtomic(targetPath, data, options = {}) {
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const seq = (atomicWriteSeq = (atomicWriteSeq + 1) >>> 0);
  const temporaryPath = `${targetPath}.${process.pid}.${seq}.${randomUUID().slice(0, 8)}.tmp`;
  const writeOpts = typeof options === "string"
    ? { encoding: options, mode: 0o600 }
    : { mode: 0o600, ...options };

  try {
    await writeFile(temporaryPath, data, writeOpts);
    let lastError = null;
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt += 1) {
      try {
        await rename(temporaryPath, targetPath);
        return;
      } catch (error) {
        lastError = error;
        if (!TRANSIENT_RENAME_CODES.has(error?.code) || attempt === RETRY_DELAYS_MS.length) {
          throw error;
        }
        await sleep(RETRY_DELAYS_MS[attempt]);
      }
    }
    throw lastError;
  } catch (error) {
    await rm(temporaryPath, { force: true }).catch(() => {});
    throw error;
  }
}
