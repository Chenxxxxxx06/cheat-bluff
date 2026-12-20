import { useEffect, useState } from "react";
import { ArrowRight, FolderPlus, Mic, ShieldCheck, ShieldOff } from "lucide-react";
import { api, type AppOverview, type InterviewRecord, type WorkspaceRecord } from "../api";

interface Props {
  overview: AppOverview;
  onNavigate: (tab: string) => void;
  onRefresh: () => void;
  onNotify: (msg: string) => void;
}

export function HomeView({ overview, onNavigate, onRefresh, onNotify }: Props) {
  const [workspaces, setWorkspaces] = useState<WorkspaceRecord[]>([]);
  const [recentRecords, setRecentRecords] = useState<InterviewRecord[]>([]);
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string>("");
  const [starting, setStarting] = useState(false);

  useEffect(() => {
    void api.listWorkspaces().then((ws) => {
      setWorkspaces(ws);
      if (ws.length > 0 && !selectedWorkspaceId) {
        setSelectedWorkspaceId(ws[0].id);
      }
    });
    void api.listInterviews(false).then((recs) => setRecentRecords(recs.slice(0, 5)));
  }, [overview.workspaceCount, overview.interviewCount]);

  const handleStartLive = async () => {
    setStarting(true);
    try {
      const ws = workspaces.find((w) => w.id === selectedWorkspaceId);
      await api.startInterview({
        workspaceId: selectedWorkspaceId || null,
        title: ws ? `${ws.name} · 实时面试` : undefined,
        language: "zh-CN",
      });
      onRefresh();
    } catch (err) {
      onNotify(String(err));
    } finally {
      setStarting(false);
    }
  };

  const handleCreateWorkspace = async () => {
    try {
      await api.createWorkspace(undefined, null);
      onRefresh();
      onNavigate("workspaces");
    } catch (err) {
      onNotify(String(err));
    }
  };

  return (
    <div className="page-scroll">
      <div className="page-container">
        <div className="home-hero">
          <h1>准备就绪，随时开面</h1>
          <p>
            原生 Rust 引擎 · Windows 底层防截屏隐身 · 160ms 端侧判停 · 系统离线 OCR 预读
          </p>

          <div className="home-actions">
            <button
              type="button"
              className="btn btn-primary btn-lg"
              disabled={starting}
              onClick={() => void handleStartLive()}
            >
              <Mic size={16} />
              <span>{starting ? "正在启动隐身悬浮窗..." : "开始实时面试"}</span>
            </button>
            <button type="button" className="btn btn-lg" onClick={() => void handleCreateWorkspace()}>
              <FolderPlus size={16} />
              <span>新建准备空间</span>
            </button>
          </div>

          {workspaces.length > 0 && (
            <div
              className="row"
              style={{ justifyContent: "center", marginBottom: 28, fontSize: 13 }}
            >
              <span style={{ color: "var(--fg-muted)" }}>绑定准备空间：</span>
              <select
                className="select"
                style={{ width: 260 }}
                value={selectedWorkspaceId}
                onChange={(e) => setSelectedWorkspaceId(e.target.value)}
              >
                <option value="">不绑定特定空间（仅用个人档案与知识库）</option>
                {workspaces.map((ws) => (
                  <option key={ws.id} value={ws.id}>
                    {ws.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        {/* Concise Status Strip */}
        <div className="grid-3" style={{ marginBottom: 24 }}>
          <div className="card-subtle">
            <div className="row-between" style={{ marginBottom: 4 }}>
              <span style={{ fontSize: 12, color: "var(--fg-muted)" }}>窗口防共享隐身</span>
              {overview.stealth.enabled ? (
                <ShieldCheck size={15} style={{ color: "var(--success)" }} />
              ) : (
                <ShieldOff size={15} style={{ color: "var(--warning)" }} />
              )}
            </div>
            <div style={{ fontSize: 14, fontWeight: 600 }}>
              {overview.stealth.enabled ? "已开启防截屏捕获" : "仅悬浮窗锁定隐身"}
            </div>
            <div style={{ fontSize: 11.5, color: "var(--fg-muted)", marginTop: 2 }}>
              WDA_EXCLUDEFROMCAPTURE
            </div>
          </div>

          <div className="card-subtle">
            <div className="row-between" style={{ marginBottom: 4 }}>
              <span style={{ fontSize: 12, color: "var(--fg-muted)" }}>AI 模型与实时语音</span>
              <span className={`badge ${overview.aiSettings.hasApiKey ? "badge-success" : "badge-warning"}`}>
                {overview.aiSettings.hasApiKey ? "已加密就绪" : "待配置 Key"}
              </span>
            </div>
            <div style={{ fontSize: 14, fontWeight: 600 }}>
              {overview.aiSettings.textModel}
            </div>
            <div style={{ fontSize: 11.5, color: "var(--fg-muted)", marginTop: 2 }}>
              {overview.aiSettings.hasApiKey ? (
                <span>ASR：{overview.aiSettings.asrModel}</span>
              ) : (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  style={{ padding: 0, height: "auto", color: "var(--accent)" }}
                  onClick={() => onNavigate("settings")}
                >
                  前往设置填写 API Key
                </button>
              )}
            </div>
          </div>

          <div className="card-subtle">
            <div className="row-between" style={{ marginBottom: 4 }}>
              <span style={{ fontSize: 12, color: "var(--fg-muted)" }}>本地加密知识库</span>
              <span className="badge badge-accent">
                OCR {overview.ocrLanguages.length > 0 ? overview.ocrLanguages[0] : "就绪"}
              </span>
            </div>
            <div style={{ fontSize: 14, fontWeight: 600 }}>
              {overview.cardCount} 张知识卡 · {overview.indexedChunks} 索引片段
            </div>
            <div style={{ fontSize: 11.5, color: "var(--fg-muted)", marginTop: 2 }}>
              {overview.profileCount} 个个人档案 · 系统离线 OCR 0 MB
            </div>
          </div>
        </div>

        {/* Recent Interview Records */}
        {recentRecords.length > 0 && (
          <div className="card">
            <div className="row-between" style={{ marginBottom: 12 }}>
              <span className="section-label" style={{ margin: 0 }}>
                最近面试记录
              </span>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => onNavigate("records")}
              >
                <span>全部记录</span>
                <ArrowRight size={13} />
              </button>
            </div>
            <div className="stack" style={{ gap: 6 }}>
              {recentRecords.map((rec) => (
                <button
                  key={rec.id}
                  type="button"
                  className="list-card"
                  style={{ border: "1px solid var(--border-subtle)" }}
                  onClick={() => onNavigate("records")}
                >
                  <div className="row-between">
                    <span style={{ fontWeight: 550 }}>{rec.title}</span>
                    <span style={{ fontSize: 12, color: "var(--fg-muted)" }}>
                      {rec.answers.filter((a) => a.role === "assistant").length} 轮问答 ·{" "}
                      {rec.startAt.slice(0, 10)}
                    </span>
                  </div>
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
