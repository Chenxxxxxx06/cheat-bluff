import { performance } from "node:perf_hooks";
import sharp from "sharp";

export const PREREAD_GRID_WIDTH = 64;
export const PREREAD_GRID_HEIGHT = 36;
export const DEFAULT_SCREEN_PREREAD_INTERVAL_MS = 2_000;
export const DEFAULT_SCREEN_PREREAD_TTL_MS = 240_000;

const INTERIOR_ROW_START = 2;
const INTERIOR_ROW_END = PREREAD_GRID_HEIGHT - 2; // Skip top/bottom OS menubar & taskbar clock strips
const CHANGE_MAD_THRESHOLD = 0.024;
const CHANGE_CELL_RATIO_THRESHOLD = 0.042;
const STABLE_MAD_THRESHOLD = 0.014;
const STABLE_CELL_RATIO_THRESHOLD = 0.025;
const MIN_TEXT_EDGE_DENSITY = 0.032;

const DIAGRAM_ONLY_CUE_RE = /(?:架构图|时序图|流程图|拓扑图|部署图|状态机图|类图|\buML\b|\bER\s*图|火焰图|监控大盘|监控面板)/iu;

const SCREEN_CODING_TRIGGER_RE = /(?:(?:我们|咱们|那我们|接下来|下面|现在|先|来)?\s*(?:做|写|看|聊|来|出|考)(?:一)?(?:道|个)(?:在线)?(?:代码|算法|编程|手撕|机试|笔试|力扣|leetcode|牛客)题|(?:来)?手撕(?:一)?(?:道|个|段)?(?:代码|算法|题|编程)?|(?:现场)?(?:写|敲|实现)(?:一下|下)?(?:屏幕|投屏|共享(?:屏幕|画面)?|编辑器|白板|当前|这)(?:上|里|中)?(?:的)?(?:这(?:道|个))?(?:代码|算法|编程)?题|(?:把|将)这(?:道|个)(?:代码|算法|编程)?题(?:写|做|实现|解)(?:一下|出来)?|这(?:道|个)(?:代码|算法|编程)题(?:怎么(?:做|写|想|解|实现)|有什么思路|思路是什么))/iu;

export function isDiagramOnlyQuestion(value) {
  return DIAGRAM_ONLY_CUE_RE.test(String(value ?? ""));
}

export function isScreenCodingTriggerQuestion(value, { isVisualDeictic = false } = {}) {
  const normalized = String(value ?? "").trim();
  if (normalized.length < 4) return false;
  if (isDiagramOnlyQuestion(normalized)) return false;
  if (SCREEN_CODING_TRIGGER_RE.test(normalized)) return true;
  if (isVisualDeictic && !/(?:报错|异常堆栈|崩溃日志)/u.test(normalized)) return true;
  return false;
}

export async function computeFrameLuminanceFingerprint(frame) {
  if (!frame) return null;
  const startedAt = performance.now();
  const grid = new Uint8Array(PREREAD_GRID_WIDTH * PREREAD_GRID_HEIGHT);
  let srcWidth = PREREAD_GRID_WIDTH;
  let srcHeight = PREREAD_GRID_HEIGHT;

  if (
    Buffer.isBuffer(frame.bitmap)
    && Number.isInteger(frame.width)
    && Number.isInteger(frame.height)
    && frame.width >= PREREAD_GRID_WIDTH
    && frame.height >= PREREAD_GRID_HEIGHT
    && frame.bitmap.byteLength >= frame.width * frame.height * 4
  ) {
    // Sub-0.2ms direct stride sampling on Electron NativeImage.toBitmap() (BGRA / RGBA)
    srcWidth = frame.width;
    srcHeight = frame.height;
    const bmp = frame.bitmap;
    const isRgba = String(frame.format ?? "bgra").toLowerCase() === "rgba";
    const rOff = isRgba ? 0 : 2;
    const gOff = 1;
    const bOff = isRgba ? 2 : 0;
    for (let gy = 0; gy < PREREAD_GRID_HEIGHT; gy += 1) {
      const sy = Math.min(srcHeight - 1, Math.floor(((gy + 0.5) * srcHeight) / PREREAD_GRID_HEIGHT));
      const rowBase = sy * srcWidth * 4;
      const gridRow = gy * PREREAD_GRID_WIDTH;
      for (let gx = 0; gx < PREREAD_GRID_WIDTH; gx += 1) {
        const sx = Math.min(srcWidth - 1, Math.floor(((gx + 0.5) * srcWidth) / PREREAD_GRID_WIDTH));
        const px = rowBase + sx * 4;
        grid[gridRow + gx] = (bmp[px + rOff] * 77 + bmp[px + gOff] * 150 + bmp[px + bOff] * 29) >> 8;
      }
    }
  } else {
    const encoded = extractImageBuffer(frame);
    if (!encoded?.byteLength) return null;
    const { data, info } = await sharp(encoded, { sequentialRead: true })
      .resize(PREREAD_GRID_WIDTH, PREREAD_GRID_HEIGHT, { fit: "fill", kernel: "nearest" })
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    if (data.byteLength < grid.byteLength) return null;
    grid.set(data.subarray(0, grid.byteLength));
    srcWidth = Number(frame.width) || info.width;
    srcHeight = Number(frame.height) || info.height;
  }

  let highContrastEdges = 0;
  let totalPairs = 0;
  for (let gy = INTERIOR_ROW_START; gy < INTERIOR_ROW_END; gy += 1) {
    const rowOffset = gy * PREREAD_GRID_WIDTH;
    for (let gx = 0; gx < PREREAD_GRID_WIDTH - 1; gx += 1) {
      totalPairs += 1;
      if (Math.abs(grid[rowOffset + gx + 1] - grid[rowOffset + gx]) >= 24) {
        highContrastEdges += 1;
      }
    }
  }
  const textEdgeDensity = totalPairs > 0 ? highContrastEdges / totalPairs : 0;
  const computedMs = Number((performance.now() - startedAt).toFixed(3));
  return {
    grid,
    textEdgeDensity: Number(textEdgeDensity.toFixed(4)),
    width: srcWidth,
    height: srcHeight,
    computedMs,
  };
}

export function computeFrameDiff(fpA, fpB) {
  if (!fpA?.grid || !fpB?.grid || fpA.grid.length !== fpB.grid.length) {
    return { mad: 1, changedCellRatio: 1, isChanged: true, isStable: false, diffMs: 0 };
  }
  const startedAt = performance.now();
  const a = fpA.grid;
  const b = fpB.grid;
  let absSum = 0;
  let changedCells = 0;
  let count = 0;
  for (let gy = INTERIOR_ROW_START; gy < INTERIOR_ROW_END; gy += 1) {
    const rowOffset = gy * PREREAD_GRID_WIDTH;
    for (let gx = 0; gx < PREREAD_GRID_WIDTH; gx += 1) {
      const diff = Math.abs(a[rowOffset + gx] - b[rowOffset + gx]);
      absSum += diff;
      if (diff >= 18) changedCells += 1;
      count += 1;
    }
  }
  const mad = count > 0 ? absSum / (count * 255) : 0;
  const changedCellRatio = count > 0 ? changedCells / count : 0;
  const diffMs = Number((performance.now() - startedAt).toFixed(4));
  return {
    mad: Number(mad.toFixed(5)),
    changedCellRatio: Number(changedCellRatio.toFixed(5)),
    isChanged: mad >= CHANGE_MAD_THRESHOLD || changedCellRatio >= CHANGE_CELL_RATIO_THRESHOLD,
    isStable: mad <= STABLE_MAD_THRESHOLD && changedCellRatio <= STABLE_CELL_RATIO_THRESHOLD,
    diffMs,
  };
}

export function analyzeCodingScreenOcr(rawText) {
  const cleaned = String(rawText ?? "")
    .replace(/\r\n?/gu, "\n")
    .replace(/[ \t]+/gu, " ")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
  const compactChars = cleaned.replace(/\s+/gu, "").length;
  if (compactChars < 28) {
    return {
      isCodingProblem: false,
      codingScore: 0,
      problemTitle: "",
      problemText: "",
      constraints: [],
      codeTemplate: "",
      detectedLanguage: "general",
    };
  }

  let score = 0;
  if (/(?:题目描述|问题描述|代码题|算法题|编程题|在线编程|力扣|LeetCode|牛客|Nowcoder|Problem\s+Description)/iu.test(cleaned)) score += 2.5;
  if (/(?:示例\s*[1一2二]|样例\s*[1一2二]?|Example\s*[12])\b/iu.test(cleaned)) score += 2.5;
  if (/(?:输入(?:描述|格式|样例)?\s*[:：]|Input\s*:)/iu.test(cleaned) && /(?:输出(?:描述|格式|样例)?\s*[:：]|Output\s*:)/iu.test(cleaned)) score += 2.5;
  if (/(?:数据范围|约束(?:条件)?|提示\s*[:：]|Constraints\s*:|时间限制|空间限制|内存限制|\d+\s*(?:<=|≤|<)\s*[A-Za-z_][A-Za-z0-9_.]*\s*(?:<=|≤|<)|10\s*(?:\^\s*\d|[⁴⁵⁶⁷⁸⁹]))/iu.test(cleaned)) score += 2;
  if (/(?:给你一个|给定一个|给定(?:整数|数组|字符串|链表|二叉树|矩阵)|请你(?:实现|设计|编写|返回|找出|计算)|返回.{0,20}(?:最大|最小|最短|最长|个数|下标|长度|数组|链表|布尔|结果))/u.test(cleaned)) score += 2;
  if (/^\s*\d{1,4}\s*[.、]\s*[\p{Script=Han}A-Za-z][^\n]{1,42}$/mu.test(cleaned)) score += 1.5;

  const hasClassSolution = /\bclass\s+Solution\b/u.test(cleaned);
  const hasPyDef = /\bdef\s+[A-Za-z_][A-Za-z0-9_]*\s*\(/u.test(cleaned);
  const hasCppSig = /\b(?:vector\s*<|unordered_map\s*<|ListNode\s*\*|TreeNode\s*\*|#include\s*<|int\s+main\s*\()/u.test(cleaned);
  const hasJavaSig = /\b(?:public|private)\s+(?:static\s+)?(?:int|long|double|boolean|String|List|Map|TreeNode|ListNode|void|[A-Za-z0-9_<>[\]]+)\s+[A-Za-z_][A-Za-z0-9_]*\s*\(/u.test(cleaned);
  const hasJsGoSig = /\b(?:function\s+[A-Za-z_][A-Za-z0-9_]*\s*\(|func\s+[A-Za-z_][A-Za-z0-9_]*\s*\(|var\s+[A-Za-z_][A-Za-z0-9_]*\s*=\s*function)/u.test(cleaned);
  const hasStdinIo = /\b(?:sys\.stdin|Scanner\s*\(|BufferedReader|readline\s*\()/u.test(cleaned);

  if (hasClassSolution) score += 2.5;
  if (hasPyDef || hasCppSig || hasJavaSig || hasJsGoSig) score += 2;
  if (hasStdinIo) score += 1.5;

  const isCodingProblem = score >= 3.5;
  if (!isCodingProblem) {
    return {
      isCodingProblem: false,
      codingScore: score,
      problemTitle: "",
      problemText: "",
      constraints: [],
      codeTemplate: "",
      detectedLanguage: "general",
    };
  }

  const lines = cleaned.split("\n").map((line) => line.trim()).filter(Boolean);
  const problemTitle = extractProblemTitle(lines);
  const constraints = extractConstraintLines(lines);
  const codeTemplate = extractCodeTemplateLines(lines);
  const detectedLanguage = detectStarterLanguage(codeTemplate || cleaned);

  return {
    isCodingProblem: true,
    codingScore: score,
    problemTitle,
    problemText: cleaned.slice(0, 4_500),
    constraints,
    codeTemplate,
    detectedLanguage,
  };
}

export function formatPreReadCodingPromptBlock(cachedProblem) {
  if (!cachedProblem?.problemText) return "";
  const parts = [
    `【本地离线 OCR 已静默预读屏幕算法/代码题面（无需看图等待，请直接基于以下精确题面与签名作答）】`,
    cachedProblem.problemTitle ? `识别题目：${cachedProblem.problemTitle}` : "",
    `屏幕题面与示例原文：\n${cachedProblem.problemText}`,
    cachedProblem.constraints?.length
      ? `提取的数据范围与时空约束：\n${cachedProblem.constraints.map((c) => `- ${c}`).join("\n")}`
      : "",
    cachedProblem.codeTemplate
      ? `屏幕代码框起始签名/模板（若存在请严格沿用该函数名与参数签名）：\n\`\`\`${cachedProblem.detectedLanguage !== "general" ? cachedProblem.detectedLanguage : ""}\n${cachedProblem.codeTemplate}\n\`\`\``
      : "",
    `作答要求：直接给出核心解题思路、时间与空间复杂度、关键边界条件，并附上完整可运行代码与最小自测用例。`,
  ];
  return parts.filter(Boolean).join("\n\n");
}

export function createScreenPreReader({
  ocr,
  captureFrame,
  pollIntervalMs = DEFAULT_SCREEN_PREREAD_INTERVAL_MS,
  maxCacheAgeMs = DEFAULT_SCREEN_PREREAD_TTL_MS,
  minTextEdgeDensity = MIN_TEXT_EDGE_DENSITY,
  onProblemCached = null,
} = {}) {
  const intervalMs = Math.max(250, Math.round(Number(pollIntervalMs) || DEFAULT_SCREEN_PREREAD_INTERVAL_MS));
  const ttlMs = Math.max(5_000, Math.round(Number(maxCacheAgeMs) || DEFAULT_SCREEN_PREREAD_TTL_MS));
  let timer = null;
  let activeConsumers = 0;
  let disposed = false;
  let tickInFlight = false;
  let ocrInFlight = false;

  let lastObservedFingerprint = null;
  let lastPollAt = 0;
  let pendingCandidate = null;
  let lastOcrFingerprint = null;
  let cachedProblem = null;

  const stats = {
    polls: 0,
    frameDiffs: 0,
    lastFrameDiffMs: 0,
    ocrRuns: 0,
    cachedProblems: 0,
    cacheHits: 0,
  };

  const encodeFrameForOcr = async (frame) => {
    const direct = extractImageBuffer(frame);
    if (direct?.byteLength) {
      const ext = String(frame.mimeType ?? "").includes("jpeg") ? ".jpg" : ".png";
      return { bytes: direct, extension: ext };
    }
    if (
      Buffer.isBuffer(frame?.bitmap)
      && Number.isInteger(frame.width)
      && Number.isInteger(frame.height)
    ) {
      const isRgba = String(frame.format ?? "bgra").toLowerCase() === "rgba";
      let rawRgba = frame.bitmap;
      if (!isRgba) {
        rawRgba = Buffer.allocUnsafe(frame.width * frame.height * 4);
        for (let i = 0; i < rawRgba.byteLength; i += 4) {
          rawRgba[i] = frame.bitmap[i + 2];
          rawRgba[i + 1] = frame.bitmap[i + 1];
          rawRgba[i + 2] = frame.bitmap[i];
          rawRgba[i + 3] = 255;
        }
      }
      const png = await sharp(rawRgba, {
        raw: { width: frame.width, height: frame.height, channels: 4 },
      }).png({ compressionLevel: 4 }).toBuffer();
      return { bytes: png, extension: ".png" };
    }
    return null;
  };

  const runSilentOcr = async (frame, fingerprint) => {
    if (disposed || ocrInFlight || !ocr?.recognizeImage) return null;
    ocrInFlight = true;
    const ocrStart = performance.now();
    try {
      const encoded = await encodeFrameForOcr(frame);
      if (!encoded?.bytes?.byteLength || disposed) return null;
      stats.ocrRuns += 1;
      const rawText = await ocr.recognizeImage(encoded.bytes, encoded.extension);
      if (disposed) return null;
      lastOcrFingerprint = fingerprint;
      const analyzed = analyzeCodingScreenOcr(rawText);
      const ocrElapsedMs = Number((performance.now() - ocrStart).toFixed(1));
      if (analyzed.isCodingProblem) {
        cachedProblem = {
          ...analyzed,
          fingerprint,
          capturedAt: Date.now(),
          ocrElapsedMs,
          isCurrentScreen: true,
        };
        stats.cachedProblems += 1;
        onProblemCached?.(cachedProblem);
        return cachedProblem;
      }
      if (cachedProblem) {
        cachedProblem.isCurrentScreen = false;
      }
      return null;
    } catch {
      return null;
    } finally {
      ocrInFlight = false;
    }
  };

  const tickNow = async () => {
    if (disposed || tickInFlight || typeof captureFrame !== "function") return null;
    tickInFlight = true;
    stats.polls += 1;
    try {
      const frame = await captureFrame();
      if (!frame || disposed) return null;
      const fingerprint = await computeFrameLuminanceFingerprint(frame);
      if (!fingerprint || disposed) return null;
      stats.lastFrameDiffMs = fingerprint.computedMs;

      if (!lastObservedFingerprint) {
        lastObservedFingerprint = fingerprint;
        lastPollAt = Date.now();
        if (fingerprint.textEdgeDensity >= minTextEdgeDensity) {
          pendingCandidate = { fingerprint, frame, detectedAt: Date.now() };
        }
        return null;
      }

      const diffFromPrev = computeFrameDiff(lastObservedFingerprint, fingerprint);
      stats.frameDiffs += 1;
      stats.lastFrameDiffMs = Number((fingerprint.computedMs + diffFromPrev.diffMs).toFixed(3));
      lastObservedFingerprint = fingerprint;
      lastPollAt = Date.now();

      if (cachedProblem) {
        const diffFromCached = computeFrameDiff(cachedProblem.fingerprint, fingerprint);
        cachedProblem.isCurrentScreen = diffFromCached.isStable;
      }

      if (diffFromPrev.isChanged) {
        // Screen just changed / scrolling — wait for the next poll to confirm it stabilized.
        pendingCandidate = fingerprint.textEdgeDensity >= minTextEdgeDensity
          ? { fingerprint, frame, detectedAt: Date.now() }
          : null;
        return null;
      }

      if (pendingCandidate) {
        const settleDiff = computeFrameDiff(pendingCandidate.fingerprint, fingerprint);
        if (settleDiff.isStable && fingerprint.textEdgeDensity >= minTextEdgeDensity) {
          pendingCandidate = null;
          if (lastOcrFingerprint && computeFrameDiff(lastOcrFingerprint, fingerprint).isStable) {
            return cachedProblem?.isCurrentScreen ? cachedProblem : null;
          }
          return await runSilentOcr(frame, fingerprint);
        }
      }
      return null;
    } catch {
      return null;
    } finally {
      tickInFlight = false;
    }
  };

  const startLoop = () => {
    if (disposed || timer || typeof captureFrame !== "function") return;
    void ocr?.warmup?.().catch?.(() => undefined);
    timer = setInterval(() => {
      void tickNow();
    }, intervalMs);
    timer.unref?.();
  };

  const stopLoop = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    pendingCandidate = null;
  };

  return {
    acquireSession() {
      if (disposed) return () => {};
      activeConsumers += 1;
      startLoop();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        activeConsumers = Math.max(0, activeConsumers - 1);
        if (activeConsumers === 0) stopLoop();
      };
    },

    start() {
      if (disposed) return;
      activeConsumers = Math.max(1, activeConsumers);
      startLoop();
    },

    stop() {
      activeConsumers = 0;
      stopLoop();
    },

    tickNow,

    getWarmCodingProblem({ maxAgeMs = ttlMs, requireCurrentScreen = true } = {}) {
      if (!cachedProblem) return null;
      if (Date.now() - cachedProblem.capturedAt > maxAgeMs) return null;
      if (requireCurrentScreen && cachedProblem.isCurrentScreen === false) return null;
      stats.cacheHits += 1;
      return cachedProblem;
    },

    async revalidateWarmCodingProblem({ maxAgeMs = ttlMs, minRecheckAgeMs = 450 } = {}) {
      if (!cachedProblem || Date.now() - cachedProblem.capturedAt > maxAgeMs || cachedProblem.isCurrentScreen === false) {
        return null;
      }
      if (!disposed && !tickInFlight && typeof captureFrame === "function" && Date.now() - lastPollAt >= minRecheckAgeMs) {
        try {
          const freshFrame = await captureFrame();
          const freshFp = freshFrame ? await computeFrameLuminanceFingerprint(freshFrame) : null;
          if (freshFp) {
            lastObservedFingerprint = freshFp;
            lastPollAt = Date.now();
            const diff = computeFrameDiff(cachedProblem.fingerprint, freshFp);
            stats.frameDiffs += 1;
            stats.lastFrameDiffMs = Number((freshFp.computedMs + diff.diffMs).toFixed(3));
            if (!diff.isStable && diff.mad > 0.028) {
              cachedProblem.isCurrentScreen = false;
              pendingCandidate = freshFp.textEdgeDensity >= minTextEdgeDensity
                ? { fingerprint: freshFp, frame: freshFrame, detectedAt: Date.now() }
                : null;
              return null;
            }
          }
        } catch {
          // If live re-capture fails transiently, retain last verified current-screen state.
        }
      }
      stats.cacheHits += 1;
      return cachedProblem;
    },

    async matchesScreenshot(screenshot, { maxAgeMs = ttlMs, maxMad = 0.028 } = {}) {
      if (!cachedProblem || Date.now() - cachedProblem.capturedAt > maxAgeMs) return null;
      if (!screenshot) return cachedProblem.isCurrentScreen !== false ? cachedProblem : null;
      const fp = await computeFrameLuminanceFingerprint(screenshot);
      if (!fp) return null;
      const diff = computeFrameDiff(cachedProblem.fingerprint, fp);
      if (diff.mad <= maxMad) {
        stats.cacheHits += 1;
        return cachedProblem;
      }
      return null;
    },

    clearCache() {
      cachedProblem = null;
      lastOcrFingerprint = null;
      pendingCandidate = null;
    },

    getStats() {
      return {
        ...stats,
        running: Boolean(timer),
        ocrInFlight,
        hasWarmProblem: Boolean(
          cachedProblem
          && cachedProblem.isCurrentScreen !== false
          && Date.now() - cachedProblem.capturedAt <= ttlMs,
        ),
        warmProblemTitle: cachedProblem?.isCurrentScreen !== false ? (cachedProblem?.problemTitle ?? null) : null,
      };
    },

    async dispose() {
      disposed = true;
      stopLoop();
      cachedProblem = null;
    },
  };
}

function extractImageBuffer(frame) {
  if (Buffer.isBuffer(frame)) return frame;
  if (Buffer.isBuffer(frame?.buffer)) return frame.buffer;
  if (typeof frame?.imageData === "string" && frame.imageData.length > 0) {
    const raw = frame.imageData.replace(/^data:[^;]+;base64,/iu, "");
    return Buffer.from(raw, "base64");
  }
  return null;
}

function extractProblemTitle(lines) {
  for (const line of lines.slice(0, 12)) {
    if (/^\d{1,4}\s*[.、]\s*\S+/u.test(line) && line.length <= 54) return line;
    if (/^(?:题目|问题|算法题|编程题)\s*[:：]\s*\S+/u.test(line) && line.length <= 60) {
      return line.replace(/^(?:题目|问题|算法题|编程题)\s*[:：]\s*/u, "").trim();
    }
    if (
      line.length >= 3
      && line.length <= 36
      && !/^(?:牛客|力扣|LeetCode|Nowcoder|时间限制|空间限制|内存限制|通过率|难度|简单|中等|困难|企业|收藏|提交|运行)/iu.test(line)
      && /(?:之和|链表|二叉树|子串|子序列|数组|矩阵|缓存|岛屿|括号|雨水|背包|最长|最短|最大|最小|排列|组合|区间|搜索|排序|栈|队列|树|图|距离|路径|回文)/u.test(line)
    ) {
      return line;
    }
  }
  return "";
}

function extractConstraintLines(lines) {
  const out = [];
  let inConstraintSection = false;
  for (const line of lines) {
    if (/^(?:提示|数据范围|约束(?:条件)?|Constraints?)\s*[:：]?$/iu.test(line)) {
      inConstraintSection = true;
      continue;
    }
    if (/^(?:代码|提交|自测|class\s+Solution|def\s+|#include|public\s+class)/iu.test(line)) {
      inConstraintSection = false;
    }
    if (
      inConstraintSection
      || /(?:时间限制|空间限制|内存限制|复杂度要求|\d+\s*(?:<=|≤|<)\s*[A-Za-z_][A-Za-z0-9_.]*\s*(?:<=|≤|<)|10\s*(?:\^\s*\d|[⁴⁵⁶⁷⁸⁹]))/iu.test(line)
    ) {
      const clean = line.replace(/^\s*[-*•·]\s*/u, "").trim();
      if (clean.length >= 3 && clean.length <= 140 && !out.includes(clean)) {
        out.push(clean);
        if (out.length >= 6) break;
      }
    }
  }
  return out;
}

function extractCodeTemplateLines(lines) {
  const startIdx = lines.findIndex((line) =>
    /\b(?:class\s+Solution|def\s+[A-Za-z_][A-Za-z0-9_]*\s*\(|(?:public|private)\s+(?:static\s+)?[A-Za-z0-9_<>[\]]+\s+[A-Za-z_][A-Za-z0-9_]*\s*\(|vector\s*<|function\s+[A-Za-z_][A-Za-z0-9_]*\s*\(|func\s+[A-Za-z_][A-Za-z0-9_]*\s*\(|#include\s*<)/u.test(line),
  );
  if (startIdx < 0) return "";
  return lines.slice(startIdx, Math.min(lines.length, startIdx + 10)).join("\n").slice(0, 600);
}

function detectStarterLanguage(codeText) {
  const s = String(codeText ?? "");
  if (/\bdef\s+[A-Za-z_][A-Za-z0-9_]*\s*\(\s*self\b|\bsys\.stdin\b/u.test(s)) return "python";
  if (/\bvector\s*<|unordered_map\s*<|ListNode\s*\*|#include\s*</u.test(s)) return "cpp";
  if (/\bpublic\s+class\s+|\bList<|\bTreeNode\b.*\bpublic\b/u.test(s)) return "java";
  if (/\bfunc\s+[A-Za-z_][A-Za-z0-9_]*\s*\(.*\)\s*[A-Za-z0-9_*[\]]+/u.test(s)) return "go";
  if (/\bfunction\s+[A-Za-z_]|@param\s+\{/u.test(s)) return "javascript";
  return "general";
}
