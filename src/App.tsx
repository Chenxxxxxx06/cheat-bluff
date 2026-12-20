import { useCallback, useEffect, useState } from "react";
import {
  BookOpen,
  Briefcase,
  Clock,
  GraduationCap,
  Home,
  Settings,
  ShieldCheck,
  ShieldOff,
} from "lucide-react";
import { api, type AppOverview } from "./api";
import { HomeView } from "./pages/HomeView";
import { LibraryView } from "./pages/LibraryView";
import { OverlayView } from "./pages/OverlayView";
import { RecordsView } from "./pages/RecordsView";
import { SettingsView } from "./pages/SettingsView";
import { StudyCoachView } from "./pages/StudyCoachView";
import { WorkspacesView } from "./pages/WorkspacesView";

type TabId = "home" | "workspaces" | "library" | "records" | "coach" | "settings";

function applyThemeClass(theme: string) {
  const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  const dark = theme === "dark" || (theme === "system" && prefersDark);
  document.documentElement.classList.toggle("dark", dark);
}

export function App() {
  const isOverlay = window.location.hash.startsWith("#/overlay");
  const [tab, setTab] = useState<TabId>("home");
  const [overview, setOverview] = useState<AppOverview | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const notify = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((cur) => (cur === msg ? null : cur)), 3200);
  }, []);

  const refresh = useCallback(() => {
    void api.getOverview().then((ov) => {
      setOverview(ov);
      applyThemeClass(ov.prefs.theme);
    });
  }, []);

  useEffect(() => {
    if (isOverlay) {
      void api.getDesktopPrefs().then((p) => applyThemeClass(p.theme));
      const unlistenPrefs = api.onPrefsChanged((p) => applyThemeClass(p.theme));
      return () => {
        void unlistenPrefs.then((fn) => fn());
      };
    }
    refresh();
    const unlisten = api.onStealthChanged((stealth) => {
      setOverview((prev) => (prev ? { ...prev, stealth } : prev));
    });
    const unlistenPrefs = api.onPrefsChanged((prefs) => {
      applyThemeClass(prefs.theme);
      setOverview((prev) => (prev ? { ...prev, prefs } : prev));
    });
    return () => {
      void unlisten.then((fn) => fn());
      void unlistenPrefs.then((fn) => fn());
    };
  }, [isOverlay, refresh]);

  if (isOverlay) {
    return <OverlayView />;
  }

  const navItems: { id: TabId; label: string; icon: typeof Home }[] = [
    { id: "home", label: "开始", icon: Home },
    { id: "workspaces", label: "面试准备", icon: Briefcase },
    { id: "library", label: "个人知识库", icon: BookOpen },
    { id: "records", label: "面试记录", icon: Clock },
    { id: "coach", label: "复盘训练", icon: GraduationCap },
    { id: "settings", label: "设置", icon: Settings },
  ];

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="brand-row">
          <span className="brand-name">Cheat Bluff</span>
          <span className="brand-version">v{overview?.version ?? "1.0.0"}</span>
        </div>

        <nav className="nav-list">
          {navItems.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              className={`nav-item ${tab === id ? "active" : ""}`}
              onClick={() => setTab(id)}
            >
              <Icon size={16} strokeWidth={1.8} />
              <span>{label}</span>
            </button>
          ))}
        </nav>

        <div className="sidebar-footer">
          {overview && (
            <button
              type="button"
              className={`stealth-pill ${overview.stealth.enabled ? "protected" : ""}`}
              onClick={async () => {
                await api.setMainStealth(!overview.stealth.enabled);
                refresh();
              }}
              title="点击切换主窗口防屏幕共享保护（悬浮窗始终锁定保护）"
            >
              {overview.stealth.enabled ? <ShieldCheck size={14} /> : <ShieldOff size={14} />}
              <span>{overview.stealth.enabled ? "防共享隐身已开启" : "主窗口可见"}</span>
            </button>
          )}
        </div>
      </aside>

      <main className="main-stage">
        {!overview ? (
          <div style={{ margin: "auto", color: "var(--fg-muted)" }}>正在加载本地加密引擎...</div>
        ) : (
          <>
            {tab === "home" && (
              <HomeView
                overview={overview}
                onNavigate={(t) => setTab(t as TabId)}
                onRefresh={refresh}
                onNotify={notify}
              />
            )}
            {tab === "workspaces" && <WorkspacesView onRefresh={refresh} onNotify={notify} />}
            {tab === "library" && <LibraryView onRefresh={refresh} onNotify={notify} />}
            {tab === "records" && <RecordsView onNotify={notify} />}
            {tab === "coach" && <StudyCoachView onNotify={notify} />}
            {tab === "settings" && (
              <SettingsView overview={overview} onRefresh={refresh} onNotify={notify} />
            )}
          </>
        )}
      </main>

      {toast && <div className="toast">{toast}</div>}
    </div>
  );
}
