import { existsSync, readFileSync, writeFileSync } from "node:fs";

export const WDA_NONE = 0x00000000;
export const WDA_MONITOR = 0x00000001;
export const WDA_EXCLUDEFROMCAPTURE = 0x00000011;
export const GWL_EXSTYLE = -20;
export const WS_EX_TOOLWINDOW = 0x00000080n;
export const WS_EX_APPWINDOW = 0x00040000n;
export const WS_EX_NOACTIVATE = 0x08000000n;

let cachedWin32Api = undefined;

async function resolveWin32AffinityApi() {
  if (cachedWin32Api !== undefined) return cachedWin32Api;
  if (process.platform !== "win32") {
    cachedWin32Api = null;
    return null;
  }
  try {
    const mod = await import("koffi");
    const koffi = mod.default ?? mod;
    const user32 = koffi.load("user32.dll");
    let GetWindowLongPtrW = null;
    let SetWindowLongPtrW = null;
    let GetForegroundWindow = null;
    let GetWindowRect = null;
    try {
      GetWindowLongPtrW = user32.func("intptr_t __stdcall GetWindowLongPtrW(uintptr_t hWnd, int nIndex)");
      SetWindowLongPtrW = user32.func("intptr_t __stdcall SetWindowLongPtrW(uintptr_t hWnd, int nIndex, intptr_t dwNewLong)");
    } catch {
      // Optional on non-x64 environments
    }
    try {
      GetForegroundWindow = user32.func("uintptr_t __stdcall GetForegroundWindow()");
      GetWindowRect = user32.func("bool __stdcall GetWindowRect(uintptr_t hWnd, _Out_ int32_t *lpRect)");
    } catch {
      // Optional foreground monitor probe
    }
    cachedWin32Api = {
      SetWindowDisplayAffinity: user32.func("bool __stdcall SetWindowDisplayAffinity(uintptr_t hWnd, uint32_t dwAffinity)"),
      GetWindowDisplayAffinity: user32.func("bool __stdcall GetWindowDisplayAffinity(uintptr_t hWnd, _Out_ uint32_t *pdwAffinity)"),
      GetWindowLongPtrW,
      SetWindowLongPtrW,
      GetForegroundWindow,
      GetWindowRect,
    };
  } catch {
    cachedWin32Api = null;
  }
  return cachedWin32Api;
}

export function readNativeHwnd(window) {
  if (!window || window.isDestroyed?.()) return 0n;
  try {
    const buf = window.getNativeWindowHandle?.();
    if (!Buffer.isBuffer(buf) || buf.length === 0) return 0n;
    return buf.length >= 8 ? buf.readBigUInt64LE(0) : BigInt(buf.readUInt32LE(0));
  } catch {
    return 0n;
  }
}

export async function applyWindowCaptureStealth(window, enabled = true) {
  if (!window || window.isDestroyed?.()) {
    return { applied: false, affinity: WDA_NONE, mode: "destroyed" };
  }
  const targetEnabled = Boolean(enabled);
  try {
    window.setContentProtection?.(targetEnabled);
  } catch {
    // Fallback to Win32 API below
  }

  const win32 = await resolveWin32AffinityApi();
  const hwnd = readNativeHwnd(window);
  if (win32 && hwnd !== 0n) {
    const targetAffinity = targetEnabled ? WDA_EXCLUDEFROMCAPTURE : WDA_NONE;
    try {
      win32.SetWindowDisplayAffinity(hwnd, targetAffinity);
    } catch {
      // Ignore and read back actual state
    }
    try {
      const out = [0];
      const ok = win32.GetWindowDisplayAffinity(hwnd, out);
      if (ok) {
        const affinity = Number(out[0]) >>> 0;
        return {
          applied: targetEnabled ? affinity === WDA_EXCLUDEFROMCAPTURE || affinity === WDA_MONITOR : affinity === WDA_NONE,
          affinity,
          mode: affinity === WDA_EXCLUDEFROMCAPTURE
            ? "exclude_from_capture"
            : affinity === WDA_MONITOR
              ? "monitor_blackout"
              : "visible",
        };
      }
    } catch {
      // Fall through to Electron state
    }
  }

  const isProtected = Boolean(window.isContentProtected?.() ?? targetEnabled);
  return {
    applied: isProtected === targetEnabled,
    affinity: isProtected ? WDA_EXCLUDEFROMCAPTURE : WDA_NONE,
    mode: isProtected ? "exclude_from_capture" : "visible",
  };
}

export async function applyOverlayStealthExStyles(window, { passive = false, allowActivate = false, win32Override = null } = {}) {
  const hwnd = readNativeHwnd(window);
  if (hwnd === 0n) return { applied: false, exStyle: 0n };
  const win32 = win32Override ?? await resolveWin32AffinityApi();
  if (!win32?.GetWindowLongPtrW || !win32?.SetWindowLongPtrW) {
    return { applied: false, exStyle: 0n };
  }
  try {
    const rawCurrent = win32.GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
    const current = BigInt(rawCurrent);
    const shouldNoActivate = Boolean(passive || !allowActivate);
    let next = (current | WS_EX_TOOLWINDOW) & ~WS_EX_APPWINDOW;
    if (shouldNoActivate) next |= WS_EX_NOACTIVATE;
    else next &= ~WS_EX_NOACTIVATE;
    if (next !== current) {
      win32.SetWindowLongPtrW(hwnd, GWL_EXSTYLE, next);
    }
    return { applied: true, exStyle: next };
  } catch {
    return { applied: false, exStyle: 0n };
  }
}

export function isOverlayBrowserWindow(window) {
  if (!window || window.isDestroyed?.()) return false;
  try {
    const url = String(window.webContents?.getURL?.() ?? "");
    if (url.includes("#/overlay") || url.endsWith("/overlay")) return true;
    // Overlay windows are frameless, non-resizable, alwaysOnTop, and skipTaskbar (even before loadURL completes)
    if (window.isAlwaysOnTop?.() && (!window.isFocusable?.() || window.isResizable?.() === false)) return true;
  } catch {
    return false;
  }
  return false;
}

export function createWindowStealthController({ preferencesFilePath = null, BrowserWindow }) {
  let mainWindowStealthEnabled = readPersistedStealthSetting(preferencesFilePath);
  let lastMainResult = {
    applied: mainWindowStealthEnabled,
    affinity: mainWindowStealthEnabled ? WDA_EXCLUDEFROMCAPTURE : WDA_NONE,
    mode: mainWindowStealthEnabled ? "exclude_from_capture" : "visible",
  };

  function persistSetting(enabled) {
    if (!preferencesFilePath) return;
    try {
      const current = existsSync(preferencesFilePath)
        ? JSON.parse(readFileSync(preferencesFilePath, "utf8"))
        : {};
      const next = {
        ...current,
        stealth: {
          ...(current.stealth ?? {}),
          mainWindowHiddenFromCapture: Boolean(enabled),
        },
      };
      writeFileSync(preferencesFilePath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    } catch {
      // Non-fatal preference write
    }
  }

  async function enforceWindow(window, forceOverlay = false) {
    if (!window || window.isDestroyed?.()) return null;
    const isOverlay = forceOverlay || isOverlayBrowserWindow(window);
    const shouldProtect = isOverlay ? true : mainWindowStealthEnabled;
    const result = await applyWindowCaptureStealth(window, shouldProtect);
    if (isOverlay) {
      const isPassive = window.isFocusable?.() === false;
      await applyOverlayStealthExStyles(window, {
        passive: isPassive,
        allowActivate: !isPassive && window.__cheaterAllowActivate === true,
      });
    } else {
      lastMainResult = result;
    }
    return result;
  }

  function attachWindowLifecycle(window) {
    if (!window || window.isDestroyed?.()) return;
    const refresh = () => {
      void enforceWindow(window).then(() => broadcastStatus());
    };
    refresh();
    for (const eventName of [
      "ready-to-show",
      "show",
      "restore",
      "maximize",
      "unmaximize",
      "enter-full-screen",
      "leave-full-screen",
      "always-on-top-changed",
    ]) {
      window.on(eventName, refresh);
    }
    window.webContents?.on?.("did-finish-load", refresh);
  }

  function getStatus() {
    return {
      enabled: mainWindowStealthEnabled,
      overlayLocked: true,
      affinity: lastMainResult.affinity,
      mode: lastMainResult.mode,
      platformSupported: process.platform === "win32" || process.platform === "darwin",
    };
  }

  function broadcastStatus() {
    if (!BrowserWindow?.getAllWindows) return;
    const payload = getStatus();
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed() && !win.webContents?.isDestroyed?.()) {
        win.webContents.send("window-stealth:changed", payload);
      }
    }
  }

  async function setMainWindowStealth(enabled) {
    mainWindowStealthEnabled = Boolean(enabled);
    persistSetting(mainWindowStealthEnabled);
    if (BrowserWindow?.getAllWindows) {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) await enforceWindow(win);
      }
    }
    broadcastStatus();
    return getStatus();
  }

  async function refreshAll() {
    if (BrowserWindow?.getAllWindows) {
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) await enforceWindow(win);
      }
    }
    return getStatus();
  }

  return {
    attachWindowLifecycle,
    enforceWindow,
    getStatus,
    setMainWindowStealth,
    refreshAll,
    async getForegroundWindowBounds({ ignoreHwnds = [] } = {}) {
      const win32 = await resolveWin32AffinityApi();
      if (!win32?.GetForegroundWindow || !win32?.GetWindowRect) return null;
      try {
        const fg = BigInt(win32.GetForegroundWindow() || 0);
        if (fg === 0n) return null;
        if (ignoreHwnds.some((h) => h && BigInt(h) === fg)) return null;
        const rect = [0, 0, 0, 0];
        if (!win32.GetWindowRect(fg, rect)) return null;
        const width = rect[2] - rect[0];
        const height = rect[3] - rect[1];
        if (width < 80 || height < 60) return null;
        return { x: rect[0], y: rect[1], width, height };
      } catch {
        return null;
      }
    },
  };
}

function readPersistedStealthSetting(filePath) {
  if (!filePath || !existsSync(filePath)) return true;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    if (typeof parsed?.stealth?.mainWindowHiddenFromCapture === "boolean") {
      return parsed.stealth.mainWindowHiddenFromCapture;
    }
  } catch {
    // Default to protected
  }
  return true;
}
