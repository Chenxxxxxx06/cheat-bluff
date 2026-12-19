import {BRAND} from "./brand.mjs";
import { app, BrowserWindow, desktopCapturer, dialog, ipcMain, safeStorage, screen, shell } from "electron";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AiSettingsStore } from "./ai-settings.mjs";
import { KnowledgeIndex } from "./knowledge/knowledge-index.mjs";
import { LocalDataCipher } from "./local-data-cipher.mjs";
import { createPaddleOcrService } from "./knowledge/paddle-ocr.mjs";
import { scanKnowledgeFolder } from "./knowledge/folder-source.mjs";
import { startReplicaApiServer } from "./local-api/server.mjs";
import { createParaformerAsrService } from "./paraformer-asr.mjs";
import { createAiService } from "./ai-service.mjs";
import { registerInterviewExportIpc, authorizeRecordExport, authorizeTrustedRendererFrame } from "./interview-export.mjs";
import { registerInterviewWorkflowIpc } from "./interview-workflow.mjs";
import { InterviewBudgetStore, registerInterviewBudgetIpc } from "./interview-budget.mjs";
import { createWindowStealthController, readNativeHwnd } from "./window-stealth.mjs";
import { registerStudyCoachIpc } from "./study-coach.mjs";

const API_PORT = Number(process.env.CHEATER_API_PORT) || 43149;
const LOCAL_API_TOKEN = randomBytes(32).toString("base64url");
process.env.CHEATER_LOCAL = "1";
app.setName(BRAND.name);
app.setAboutPanelOptions({applicationName:BRAND.name,applicationVersion:BRAND.version,copyright:`Original modifications © 2026 ${BRAND.author}`});
console.info("[cheater] Starting local desktop services...");
if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}
app.on("second-instance", () => {
  const windows = BrowserWindow.getAllWindows().filter((candidate) => !candidate.isDestroyed());
  const activeOverlay = windows.find((candidate) => candidate.isVisible() && candidate.webContents.getURL().includes("#/overlay"));
  if (activeOverlay) return;
  const window = windows.find((candidate) => !candidate.webContents.getURL().includes("#/overlay"));
  if (!window) return;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
});
const explicitUserData = process.argv.some((argument) => argument.startsWith("--user-data-dir="));
if (!explicitUserData) {
  app.setPath("userData", join(app.getPath("appData"), "CheatBluff"));
}

const userDataDirectory = app.getPath("userData");
const desktopPreferencesPath = join(userDataDirectory, "cheater-desktop-v1.json");
seedDesktopPreferences(userDataDirectory, LOCAL_API_TOKEN);
const stealthController = createWindowStealthController({
  preferencesFilePath: desktopPreferencesPath,
  BrowserWindow,
});
globalThis.__CHEATER_WINDOW_STEALTH__ = stealthController;
app.on("browser-window-created", (_event, window) => {
  window.setIcon(join(app.getAppPath(), "out/renderer/assets/cheat-bluff-icon.png"));
  stealthController.attachWindowLifecycle(window);
});
let releaseBootGate;
globalThis.__CHEATER_BOOT_READY__ = new Promise((resolve) => { releaseBootGate = resolve; });
void import("./index.mjs")
  .then(async () => {
    console.info("[cheater] Main application module loaded.");
    await initializeLocalServices();
  })
  .catch((error) => {
    console.error("[cheater] Startup failed:", error);
    app.exit(1);
  });

async function initializeLocalServices() {
  await app.whenReady();
  console.info("[cheater] Electron is ready.");

  const replicaDataDirectory = join(userDataDirectory, "replica-service");
  const dataCipher = await new LocalDataCipher({
    keyFilePath: join(replicaDataDirectory, "protected-data-key.json"),
    safeStorage,
  }).initialize();
  console.info("[cheater] Local encryption initialized.");
  const paddleOcr = createPaddleOcrService({
    runtimeDirectory: app.isPackaged
      ? join(process.resourcesPath, "ocr-runtime")
      : join(app.getAppPath(), "resources", "ocr-runtime"),
  });
  registerKnowledgeFolderIpc(paddleOcr);
  const aiSettings = await new AiSettingsStore({
    filePath: join(userDataDirectory, "ai-settings.json"),
    safeStorage,
  }).initialize();
  console.info("[cheater] AI settings initialized.");
  const interviewBudget = await new InterviewBudgetStore({filePath:join(userDataDirectory,"interview-budget.json"),safeStorage,getAiSettings:()=>aiSettings.getPublicSettings()}).initialize();
  registerInterviewBudgetIpc({ipcMain,BrowserWindow,shell,store:interviewBudget});
  const aiService = createAiService(aiSettings);
  const asrService = createParaformerAsrService(aiSettings);
  const knowledgeIndex = await new KnowledgeIndex({
    filePath: join(replicaDataDirectory, "knowledge-index.json"),
    aiService,
    cipher: dataCipher,
    ocr: paddleOcr,
  }).initialize();
  console.info("[cheater] Knowledge index initialized.");
  registerAiSettingsIpc(aiSettings, aiService, asrService);
  registerWindowStealthIpc(stealthController);

  const captureSilentCodingFrame = async () => {
    try {
      const windows = BrowserWindow.getAllWindows().filter((candidate) => !candidate.isDestroyed() && candidate.isVisible());
      const unprotectedOverlay = windows.some(
        (candidate) => candidate.webContents?.getURL?.().includes("#/overlay") && !candidate.isContentProtected(),
      );
      if (unprotectedOverlay) return null;
      const ownHwnds = windows.map((w) => readNativeHwnd(w)).filter((h) => h !== 0n);
      const fgBounds = await stealthController.getForegroundWindowBounds?.({ ignoreHwnds: ownHwnds });
      let targetDisplay = fgBounds ? screen.getDisplayMatching(fgBounds) : null;
      if (!targetDisplay) {
        try {
          targetDisplay = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
        } catch {
          targetDisplay = screen.getPrimaryDisplay();
        }
      }
      targetDisplay ??= screen.getPrimaryDisplay();
      const targetSize = targetDisplay?.size ?? screen.getPrimaryDisplay().size;
      const scale = Math.min(1, 1440 / Math.max(1, targetSize.width, targetSize.height));
      const sources = await desktopCapturer.getSources({
        types: ["screen"],
        thumbnailSize: {
          width: Math.max(640, Math.round(targetSize.width * scale)),
          height: Math.max(360, Math.round(targetSize.height * scale)),
        },
      });
      if (!sources.length) return null;
      const matchedSource = (targetDisplay?.id !== undefined
        ? sources.find((src) => String(src.display_id) === String(targetDisplay.id))
        : null) ?? sources[0];
      const image = matchedSource.thumbnail;
      const { width, height } = image.getSize();
      if (width < 64 || height < 36) return null;
      return {
        bitmap: image.toBitmap(),
        width,
        height,
        format: "bgra",
      };
    } catch {
      return null;
    }
  };

  const localApi = await startReplicaApiServer({
    host: "127.0.0.1",
    port: API_PORT,
    authToken: LOCAL_API_TOKEN,
    dataCipher,
    dataDirectory: replicaDataDirectory,
    aiService,
    asrService,
    knowledgeIndex,
    ocr: paddleOcr,
    captureScreenFrame: captureSilentCodingFrame,
    onClearLocalData: async () => {await aiSettings.clearApiKey(); await interviewBudget.clearAll();},
  });
  console.info("[cheater] Local API initialized.");
  registerInterviewExportIpc({ ipcMain, BrowserWindow, dialog, store: localApi.store });
  registerInterviewWorkflowIpc({ ipcMain, BrowserWindow, dialog, store: localApi.store });
  registerStudyCoachIpc({ ipcMain, BrowserWindow, store: localApi.store });
  ipcMain.handle("personal-library:invoke", async (event, action, input = {}) => {
    if (!authorizeRecordExport(event, BrowserWindow)) throw new Error("当前页面无权访问个人知识库。");
    if (action === "pick-folder" || action === "pick-files") {
      if (!localApi.personalLibrary.snapshot(input.profileId).profile) throw new Error("请先创建个人档案。");
      const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
        title: action === "pick-folder" ? "导入个人资料文件夹" : "批量导入个人材料",
        properties: action === "pick-folder" ? ["openDirectory", "dontAddToRecent"] : ["openFile", "multiSelections", "dontAddToRecent"],
      });
      if (result.canceled || !result.filePaths.length) return {canceled:true};
      return action === "pick-folder"
        ? localApi.personalLibrary.importFolder(input.profileId, result.filePaths[0], input.relationship)
        : localApi.personalLibrary.importFiles(input.profileId, result.filePaths, input.relationship);
    }
    return localApi.personalLibrary.dispatch(action, input);
  });
  releaseBootGate();

  if (localApi) {
    app.once("will-quit", () => {
      void localApi.close().catch(() => undefined);
      void paddleOcr.dispose?.().catch?.(() => undefined);
    });
  }
}

function registerKnowledgeFolderIpc(ocr) {
  const channel = "files:open-knowledge-folder";
  ipcMain.removeHandler(channel);
  ipcMain.handle(channel, async (event) => {
    if (!authorizeRecordExport(event, BrowserWindow)) {
      throw new Error("当前页面无权读取本地知识文件夹。");
    }
    const ownerWindow = BrowserWindow.fromWebContents(event.sender);
    const dialogOptions = {
      title: "选择要导入知识库的文件夹",
      buttonLabel: "扫描并导入",
      properties: ["openDirectory", "dontAddToRecent"],
    };
    const result = ownerWindow
      ? await dialog.showOpenDialog(ownerWindow, dialogOptions)
      : await dialog.showOpenDialog(dialogOptions);
    if (result.canceled || !result.filePaths[0]) return null;
    return scanKnowledgeFolder(result.filePaths[0], { ocr });
  });
}

function registerWindowStealthIpc(controller) {
  ipcMain.removeHandler("window-stealth:get");
  ipcMain.removeHandler("window-stealth:set");
  ipcMain.handle("window-stealth:get", (event) => {
    if (!authorizeRecordExport(event, BrowserWindow)) throw new Error("当前页面无权读取窗口防截屏状态。");
    return controller.refreshAll();
  });
  ipcMain.handle("window-stealth:set", (event, enabled) => {
    if (!authorizeRecordExport(event, BrowserWindow)) throw new Error("当前页面无权修改窗口防截屏状态。");
    return controller.setMainWindowStealth(Boolean(enabled));
  });
}

function registerAiSettingsIpc(settingsStore, service, speechService) {
  for (const ch of ["ai-settings:get", "ai-settings:save", "ai-settings:clear-key", "ai-settings:test"]) {
    ipcMain.removeHandler(ch);
  }
  ipcMain.handle("ai-settings:get", (event) => {
    if (!authorizeTrustedRendererFrame(event, BrowserWindow, { allowOverlay: true })) {
      throw new Error("当前页面无权读取 AI 连接设置。");
    }
    return settingsStore.getPublicSettings();
  });
  ipcMain.handle("ai-settings:save", (event, input) => {
    if (!authorizeRecordExport(event, BrowserWindow)) {
      throw new Error("当前页面无权修改 AI 连接设置。");
    }
    return settingsStore.save(input);
  });
  ipcMain.handle("ai-settings:clear-key", (event) => {
    if (!authorizeRecordExport(event, BrowserWindow)) {
      throw new Error("当前页面无权清除 AI 密钥。");
    }
    return settingsStore.clearApiKey();
  });
  ipcMain.handle("ai-settings:test", async (event) => {
    if (!authorizeRecordExport(event, BrowserWindow)) {
      throw new Error("当前页面无权发起 AI 连接测试。");
    }
    const requestedChecks = [
      { name: "回答模型", promise: service.testFastConnection() },
      { name: "图片模型", promise: service.testFastVisionConnection() },
      { name: "Embedding", promise: service.embed(["面试模型连接测试"]) },
      { name: "实时语音", promise: speechService.testConnection() },
    ];
    const checks = await Promise.allSettled(requestedChecks.map((check) => check.promise));
    const names = requestedChecks.map((check) => check.name);
    const components = Object.fromEntries(checks.map((result, index) => {
      if (result.status === "fulfilled") {
        const detail = names[index] === "Embedding"
          ? `${result.value.vectors[0]?.length ?? 0} 维`
          : result.value.reply ?? "已就绪";
        return [names[index], { ok: true, detail }];
      }
      return [names[index], {
        ok: false,
        detail: result.reason?.publicMessage ?? result.reason?.message ?? "连接失败",
      }];
    }));
    const message = Object.entries(components)
      .map(([name, result]) => `${name}${result.ok ? "✓" : "✗"} ${result.detail}`)
      .join("；");
    return { ok: checks.every((result) => result.status === "fulfilled"), components, message };
  });
}

function seedDesktopPreferences(directory, localApiToken) {
  mkdirSync(directory, { recursive: true });
  const filePath = join(directory, "cheater-desktop-v1.json");
  let current = {};
  if (existsSync(filePath)) {
    try {
      current = JSON.parse(readFileSync(filePath, "utf8"));
    } catch {
      current = {};
    }
  }
  const next = {
    ...current,
    onboard: {
      ...(current.onboard ?? {}),
      completed: true,
      milestones: { welcome: true, account: true, permissions: true },
    },
    onboarding: { ...(current.onboarding ?? {}), completed: true },
    auth: { access_token: localApiToken },
    locale: current.locale ?? "zh-CN",
  };
  const temporaryPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temporaryPath, filePath);
}
