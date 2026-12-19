import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { access, cp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const OCR_TIMEOUT_MS = 10 * 60_000;
const DAEMON_BOOT_TIMEOUT_MS = 45_000;
const DAEMON_IDLE_TIMEOUT_MS = 75_000;
const MAX_OUTPUT_BYTES = 30 * 1024 * 1024;

export function createPaddleOcrService(options = {}) {
  const root = options.runtimeDirectory ?? resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../../../resources/ocr-runtime",
  );
  const python = options.pythonPath ?? join(root, "python", "python.exe");
  const script = options.scriptPath ?? join(root, "ocr_worker.py");
  const bundledModelsDirectory = options.bundledModelsDirectory ?? join(root, "model-cache");
  const allowDaemon = options.persistentWorker !== false && /\.py$/i.test(script);
  const idleTimeoutMs = Number.isFinite(options.idleTimeoutMs)
    ? Math.max(1_000, Math.round(options.idleTimeoutMs))
    : DAEMON_IDLE_TIMEOUT_MS;

  let stagedModelsDir = null;
  let stagingPromise = null;
  let daemon = null;
  let daemonBootPromise = null;
  let daemonQueue = Promise.resolve();
  let idleTimer = null;
  let disposed = false;

  const hasAllModelFiles = async (baseDir) => {
    const required = ["PP-OCRv5_mobile_det", "PP-OCRv5_mobile_rec"];
    const present = await Promise.all(required.flatMap((name) => ["inference.json", "inference.pdiparams"].map(async (file) => {
      try {
        await access(join(baseDir, "official_models", name, file));
        return true;
      } catch {
        return false;
      }
    })));
    return present.every(Boolean);
  };

  const ensureBundledModels = async () => {
    if (await hasAllModelFiles(bundledModelsDirectory)) return;
    throw new Error("Cheater 的本地 OCR 模型不完整，请重新安装 OCR 组件。");
  };

  const ensureStagedModelsDirectory = async () => {
    await ensureBundledModels();
    if (stagedModelsDir && await hasAllModelFiles(stagedModelsDir)) {
      return stagedModelsDir;
    }
    if (stagingPromise) return stagingPromise;
    stagingPromise = (async () => {
      // Paddle's Windows PIR loader cannot open model paths containing
      // non-ASCII characters. Stage once per OCR service instance into an
      // ASCII temp directory instead of re-copying ~20MB on every recognition.
      const dir = join(tmpdir(), `cheater-ocr-models-${process.pid}-${randomUUID().slice(0, 8)}`);
      await mkdir(dir, { recursive: true });
      await cp(bundledModelsDirectory, dir, { recursive: true, force: false });
      stagedModelsDir = dir;
      return dir;
    })().finally(() => {
      stagingPromise = null;
    });
    return stagingPromise;
  };

  const killDaemon = () => {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    const active = daemon;
    daemon = null;
    daemonBootPromise = null;
    if (active) {
      try {
        active.child.stdin?.write(`${JSON.stringify({ action: "shutdown" })}\n`);
      } catch {}
      try {
        active.child.kill();
      } catch {}
      active.rejectPending?.(new Error("PaddleOCR 后台进程已关闭。"));
    }
  };

  const touchDaemonIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    if (!daemon) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      killDaemon();
    }, idleTimeoutMs);
    idleTimer.unref?.();
  };

  const ensureDaemon = async (cacheDirectory) => {
    if (daemon && !daemon.closed) return daemon;
    if (daemonBootPromise) return daemonBootPromise;
    daemonBootPromise = new Promise((resolvePromise, rejectPromise) => {
      const child = spawn(python, [script, "--daemon"], {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          PYTHONUTF8: "1",
          PADDLE_PDX_CACHE_HOME: cacheDirectory,
          PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK: "True",
          HF_HUB_OFFLINE: "1",
          TRANSFORMERS_OFFLINE: "1",
        },
      });
      const setDaemonRef = (active) => {
        if (active) {
          child.ref?.();
          child.stdin?.ref?.();
          child.stdout?.ref?.();
          child.stderr?.ref?.();
        } else {
          child.unref?.();
          child.stdin?.unref?.();
          child.stdout?.unref?.();
          child.stderr?.unref?.();
        }
      };
      let buffer = "";
      let stderr = "";
      let ready = false;
      let currentWaiter = null;
      const state = {
        child,
        closed: false,
        request(payload, timeoutMs = OCR_TIMEOUT_MS) {
          return new Promise((res, rej) => {
            if (state.closed || child.exitCode !== null) {
              rej(new Error("PaddleOCR 守护进程不可用。"));
              return;
            }
            setDaemonRef(true);
            const timer = setTimeout(() => {
              if (currentWaiter?.rej === rej) currentWaiter = null;
              setDaemonRef(false);
              killDaemon();
              rej(new Error("PaddleOCR 处理超时。"));
            }, timeoutMs);
            timer.unref?.();
            currentWaiter = {
              res: (val) => {
                clearTimeout(timer);
                setDaemonRef(false);
                res(val);
              },
              rej: (err) => {
                clearTimeout(timer);
                setDaemonRef(false);
                rej(err);
              },
            };
            try {
              child.stdin.write(`${JSON.stringify(payload)}\n`);
            } catch (err) {
              clearTimeout(timer);
              currentWaiter = null;
              setDaemonRef(false);
              rej(err);
            }
          });
        },
        rejectPending(err) {
          const waiter = currentWaiter;
          currentWaiter = null;
          setDaemonRef(false);
          waiter?.rej(err);
        },
      };

      const bootTimer = setTimeout(() => {
        if (!ready) {
          state.closed = true;
          try { child.kill(); } catch {}
          rejectPromise(new Error(stderr.trim() || "PaddleOCR 守护进程启动超时。"));
        }
      }, DAEMON_BOOT_TIMEOUT_MS);
      bootTimer.unref?.();

      child.stdout.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        if (buffer.length > MAX_OUTPUT_BYTES) {
          state.closed = true;
          try { child.kill(); } catch {}
          state.rejectPending(new Error("PaddleOCR 输出超过安全限制。"));
          return;
        }
        let nlIndex;
        while ((nlIndex = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nlIndex).trim();
          buffer = buffer.slice(nlIndex + 1);
          if (!line) continue;
          let parsed = null;
          try {
            parsed = JSON.parse(line);
          } catch {
            continue;
          }
          if (!ready && parsed?.ready === true) {
            ready = true;
            clearTimeout(bootTimer);
            daemon = state;
            setDaemonRef(false);
            touchDaemonIdle();
            resolvePromise(state);
            continue;
          }
          if (currentWaiter && typeof parsed?.ok === "boolean") {
            const waiter = currentWaiter;
            currentWaiter = null;
            touchDaemonIdle();
            if (parsed.ok) waiter.res(parsed);
            else {
              const daemonErr = new Error(parsed.error || "PaddleOCR 识别失败。");
              daemonErr.fromDaemonResponse = true;
              waiter.rej(daemonErr);
            }
          }
        }
      });
      child.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-8_000); });
      child.once("error", (err) => {
        state.closed = true;
        clearTimeout(bootTimer);
        if (daemon === state) daemon = null;
        if (!ready) rejectPromise(err);
        else state.rejectPending(err);
      });
      child.once("exit", (code) => {
        state.closed = true;
        clearTimeout(bootTimer);
        if (daemon === state) daemon = null;
        const err = new Error(stderr.trim() || `PaddleOCR 守护进程退出（${code}）。`);
        if (!ready) rejectPromise(err);
        else state.rejectPending(err);
      });
    }).finally(() => {
      daemonBootPromise = null;
    });
    return daemonBootPromise;
  };

  const cleanupSync = () => {
    killDaemon();
    if (stagedModelsDir) {
      const dir = stagedModelsDir;
      stagedModelsDir = null;
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    }
  };
  process.once("exit", cleanupSync);

  const isAvailable = async () => {
    try {
      await Promise.all([access(python), access(script)]);
      return true;
    } catch {
      return false;
    }
  };

  const recognize = async (bytes, inputExtension, workerOptions = {}) => {
    if (disposed) throw new Error("PaddleOCR 服务已释放。");
    if (!(await isAvailable())) {
      throw new Error("本地 PaddleOCR 运行时缺失，请重新安装 Cheater 的 OCR 组件。");
    }
    const modelDir = await ensureStagedModelsDirectory();
    const jobDirectory = join(tmpdir(), `cheater-ocr-${process.pid}-${randomUUID()}`);
    await mkdir(jobDirectory, { recursive: true });
    const inputPath = join(jobDirectory, `input${inputExtension}`);
    await writeFile(inputPath, bytes, { mode: 0o600 });
    try {
      let payload = null;
      if (allowDaemon) {
        const runViaDaemon = daemonQueue.catch(() => undefined).then(async () => {
          const worker = await ensureDaemon(modelDir);
          return worker.request({
            input: inputPath,
            pages: workerOptions.pages?.length ? workerOptions.pages.join(",") : "",
          });
        });
        daemonQueue = runViaDaemon.catch(() => undefined);
        try {
          payload = await runViaDaemon;
        } catch (daemonErr) {
          if (disposed || daemonErr?.fromDaemonResponse) throw daemonErr;
          payload = await runWorker(python, script, inputPath, modelDir, workerOptions);
        }
      } else {
        payload = await runWorker(python, script, inputPath, modelDir, workerOptions);
      }
      if (!payload.ok || typeof payload.text !== "string" || !payload.text.trim()) {
        throw new Error(payload.error || "PaddleOCR 没有识别到可检索文字。");
      }
      return payload.text.trim();
    } finally {
      await rm(jobDirectory, { recursive: true, force: true });
    }
  };

  return {
    async isAvailable() {
      return isAvailable();
    },

    async warmup() {
      if (disposed || !allowDaemon || !(await isAvailable())) return false;
      try {
        const modelDir = await ensureStagedModelsDirectory();
        await ensureDaemon(modelDir);
        return true;
      } catch {
        return false;
      }
    },

    async recognizePdf(bytes, options = {}) {
      const pages = normalizePdfPages(options.pages);
      return recognize(bytes, ".pdf", { pages });
    },

    async recognizeImage(bytes, extension = ".png") {
      const normalized = String(extension).toLowerCase().match(/^\.(?:png|jpe?g|bmp|webp)$/)?.[0];
      if (!normalized) throw new Error("PaddleOCR 不支持该图片格式。");
      return recognize(bytes, normalized);
    },

    async dispose() {
      disposed = true;
      process.removeListener("exit", cleanupSync);
      killDaemon();
      if (stagedModelsDir) {
        const dir = stagedModelsDir;
        stagedModelsDir = null;
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}

function normalizePdfPages(value) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) throw new TypeError("OCR 页码必须是数组。");
  const pages = [...new Set(value.map(Number))];
  if (!pages.length || pages.length > 1_000
    || pages.some((page) => !Number.isSafeInteger(page) || page < 1 || page > 1_000)) {
    throw new Error("OCR 页码范围无效。");
  }
  return pages.sort((left, right) => left - right);
}

function runWorker(python, script, inputPath, cacheDirectory, options = {}) {
  return new Promise((resolvePromise, reject) => {
    const workerArguments = [script, inputPath];
    if (options.pages?.length) workerArguments.push("--pages", options.pages.join(","));
    const child = spawn(python, workerArguments, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        PYTHONUTF8: "1",
        PADDLE_PDX_CACHE_HOME: cacheDirectory,
        PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK: "True",
        HF_HUB_OFFLINE: "1",
        TRANSFORMERS_OFFLINE: "1",
      },
    });
    let stdout = Buffer.alloc(0);
    let stderr = "";
    let settled = false;
    const finish = (error, payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      error ? reject(error) : resolvePromise(payload);
    };
    const timer = setTimeout(() => {
      child.kill();
      finish(new Error("PaddleOCR 处理超时。"));
    }, OCR_TIMEOUT_MS);
    timer.unref?.();
    child.stdout.on("data", (chunk) => {
      stdout = Buffer.concat([stdout, chunk]);
      if (stdout.byteLength > MAX_OUTPUT_BYTES) {
        child.kill();
        finish(new Error("PaddleOCR 输出超过安全限制。"));
      }
    });
    child.stderr.on("data", (chunk) => { stderr = `${stderr}${chunk}`.slice(-8_000); });
    child.once("error", (error) => finish(error));
    child.once("exit", (code) => {
      if (settled) return;
      let payload;
      try {
        payload = JSON.parse(stdout.toString("utf8").trim().split(/\r?\n/).at(-1));
      } catch {
        finish(new Error(stderr.trim() || `PaddleOCR 返回了无效结果（${code}）。`));
        return;
      }
      code === 0 && payload.ok
        ? finish(null, payload)
        : finish(new Error(payload.error || stderr.trim() || `PaddleOCR 失败（${code}）。`));
    });
  });
}
