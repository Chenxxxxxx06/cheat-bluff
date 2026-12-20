import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Code2, FileUp, Mic, Plus, Send, Trash2 } from "lucide-react";
import { api, type PersonalProfile, type WorkspaceRecord } from "../api";
import { RichAnswerText } from "../components/RichAnswerText";

interface Props {
  onRefresh: () => void;
  onNotify: (msg: string) => void;
}

export function WorkspacesView({ onRefresh, onNotify }: Props) {
  const [workspaces, setWorkspaces] = useState<WorkspaceRecord[]>([]);
  const [profiles, setProfiles] = useState<PersonalProfile[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [profileId, setProfileId] = useState<string>("");
  const [resumeText, setResumeText] = useState("");
  const [jdText, setJdText] = useState("");
  const [messages, setMessages] = useState<{ id: string; role: string; content: string }[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [streamDraft, setStreamDraft] = useState("");
  const [subTab, setSubTab] = useState<"chat" | "materials">("chat");

  const loadList = async (preferredActiveId?: string | null) => {
    const [ws, lib] = await Promise.all([api.listWorkspaces(), api.getPersonalLibrary(null)]);
    setWorkspaces(ws);
    setProfiles(lib.profiles);
    const current = preferredActiveId === undefined ? activeId : preferredActiveId;
    if (!current || !ws.some((w) => w.id === current)) {
      setActiveId(ws.length > 0 ? ws[0].id : null);
    }
  };

  useEffect(() => {
    void loadList();
  }, []);

  useEffect(() => {
    if (!activeId) return;
    void api.getWorkspaceDetail(activeId).then((detail) => {
      setName(detail.workspace.name);
      setProfileId(detail.workspace.personalProfileId ?? "");
      setResumeText(detail.resumeText);
      setJdText(detail.jdText);
      setMessages(detail.history?.messages ?? []);
    });
  }, [activeId]);

  useEffect(() => {
    const unlistenPromise = api.onWorkspaceChatDelta((ev) => {
      if (ev.workspaceId === activeId) {
        setStreamDraft((prev) => prev + ev.delta);
      }
    });
    return () => {
      void unlistenPromise.then((fn) => fn());
    };
  }, [activeId]);

  const handleCreate = async () => {
    const ws = await api.createWorkspace("新面试准备空间", null);
    setWorkspaces((prev) => [ws, ...prev]);
    setActiveId(ws.id);
    onRefresh();
  };

  const handleSaveMaterials = async () => {
    if (!activeId) return;
    try {
      await api.saveWorkspaceMaterials({
        workspaceId: activeId,
        name,
        personalProfileId: profileId || null,
        resumeText,
        jdText,
      });
      await loadList();
      onNotify("准备材料已加密保存");
    } catch (err) {
      onNotify(String(err));
    }
  };

  const handleUploadFile = async (target: "resume" | "jd") => {
    const selected = await open({
      multiple: false,
      title: target === "resume" ? "导入简历文件" : "导入岗位 JD 文件",
    });
    if (!selected || typeof selected !== "string") return;
    try {
      const extracted = await api.extractLocalFile(selected);
      if (target === "resume") setResumeText(extracted.text);
      else setJdText(extracted.text);
      onNotify(`已提取 ${extracted.title}（${extracted.text.length} 字符）`);
    } catch (err) {
      onNotify(String(err));
    }
  };

  const handleSend = async (overridePrompt?: string) => {
    const text = (overridePrompt ?? chatInput).trim();
    if (!activeId || !text || streaming) return;
    if (!overridePrompt) setChatInput("");
    setMessages((prev) => [...prev, { id: `u-${Date.now()}`, role: "user", content: text }]);
    setStreaming(true);
    setStreamDraft("");
    try {
      const reply = await api.workspaceChatSend(activeId, text);
      setMessages((prev) => [...prev, { id: `a-${Date.now()}`, role: "assistant", content: reply }]);
      setStreamDraft("");
    } catch (err) {
      onNotify(String(err));
    } finally {
      setStreaming(false);
    }
  };

  const handleDelete = async (id: string) => {
    await api.deleteWorkspace(id);
    await loadList(null);
    onRefresh();
    onNotify("已删除准备空间");
  };

  return (
    <div className="split-layout">
      <div className="split-list">
        <div className="row-between" style={{ padding: "14px 12px 10px" }}>
          <span style={{ fontWeight: 600, fontSize: 13.5 }}>准备空间</span>
          <button type="button" className="btn btn-sm" onClick={() => void handleCreate()}>
            <Plus size={13} />
            <span>新建</span>
          </button>
        </div>
        <div className="split-list-body">
          {workspaces.map((ws) => (
            <button
              key={ws.id}
              type="button"
              className={`list-card ${activeId === ws.id ? "active" : ""}`}
              onClick={() => setActiveId(ws.id)}
            >
              <div style={{ fontWeight: 550, fontSize: 13.5 }}>{ws.name}</div>
              <div style={{ fontSize: 11.5, color: "var(--fg-muted)", marginTop: 2 }}>
                更新于 {ws.updatedAt.slice(0, 10)}
              </div>
            </button>
          ))}
          {workspaces.length === 0 && (
            <div style={{ padding: 16, fontSize: 12.5, color: "var(--fg-muted)" }}>
              点击右上角「新建」创建岗位准备空间。
            </div>
          )}
        </div>
      </div>

      <div className="split-detail">
        {!activeId ? (
          <div style={{ color: "var(--fg-muted)", paddingTop: 40, textAlign: "center" }}>
            请选择或新建一个面试准备空间
          </div>
        ) : (
          <div className="page-container stack">
            <div className="row-between">
              <div className="row">
                <h2 style={{ margin: 0, fontSize: 18, fontWeight: 650 }}>{name}</h2>
                <div className="segmented">
                  <button
                    type="button"
                    className={subTab === "chat" ? "active" : ""}
                    onClick={() => setSubTab("chat")}
                  >
                    模拟对练
                  </button>
                  <button
                    type="button"
                    className={subTab === "materials" ? "active" : ""}
                    onClick={() => setSubTab("materials")}
                  >
                    简历与 JD 材料
                  </button>
                </div>
              </div>
              <div className="row">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={() =>
                    void api
                      .startInterview({ workspaceId: activeId, title: `${name} · 实时面试` })
                      .catch((e) => onNotify(String(e)))
                  }
                >
                  <Mic size={13} />
                  <span>以此空间开面</span>
                </button>
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={() => void handleDelete(activeId)}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            </div>

            {subTab === "materials" ? (
              <div className="card stack">
                <div className="grid-2">
                  <div className="field">
                    <label>空间名称</label>
                    <input className="input" value={name} onChange={(e) => setName(e.target.value)} />
                  </div>
                  <div className="field">
                    <label>绑定个人档案</label>
                    <select
                      className="select"
                      value={profileId}
                      onChange={(e) => setProfileId(e.target.value)}
                    >
                      <option value="">默认个人档案</option>
                      {profiles.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div className="field">
                  <div className="row-between">
                    <label>个人简历正文（支持导入 PDF / DOCX / TXT / 图片 OCR）</label>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void handleUploadFile("resume")}
                    >
                      <FileUp size={13} />
                      <span>从文件提取</span>
                    </button>
                  </div>
                  <textarea
                    className="textarea"
                    style={{ minHeight: 150 }}
                    value={resumeText}
                    onChange={(e) => setResumeText(e.target.value)}
                    placeholder="粘贴简历文本，或点击右上角从本地文件提取..."
                  />
                </div>

                <div className="field">
                  <div className="row-between">
                    <label>目标岗位 JD</label>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void handleUploadFile("jd")}
                    >
                      <FileUp size={13} />
                      <span>从文件提取</span>
                    </button>
                  </div>
                  <textarea
                    className="textarea"
                    style={{ minHeight: 120 }}
                    value={jdText}
                    onChange={(e) => setJdText(e.target.value)}
                    placeholder="粘贴岗位职责与任职要求..."
                  />
                </div>

                <div className="row" style={{ justifyContent: "flex-end" }}>
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void handleSaveMaterials()}
                  >
                    保存材料
                  </button>
                </div>
              </div>
            ) : (
              <div className="stack">
                {messages.length === 0 && !streaming && (
                  <div className="card-subtle stack" style={{ gap: 10 }}>
                    <div style={{ fontWeight: 600 }}>快捷演练入口</div>
                    <div className="row" style={{ flexWrap: "wrap" }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() =>
                          void handleSend("请根据我的简历和目标 JD，给出一版 60 秒自然口语自我介绍。")
                        }
                      >
                        60 秒口语自我介绍
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() =>
                          void handleSend("请模拟面试官，针对我最核心的项目提 3 个高频深挖追问并给出真人口述示范。")
                        }
                      >
                        项目高频深挖追问
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() =>
                          void handleSend("算法题练习：请你出一道高频手撕算法题（如 LRU 缓存或链表反转），按思路、复杂度、边界和完整 Python 代码讲解。")
                        }
                      >
                        <Code2 size={13} />
                        <span>高频算法手撕练习</span>
                      </button>
                    </div>
                  </div>
                )}

                {messages.map((m) => (
                  <div
                    key={m.id}
                    className={m.role === "user" ? "card-subtle" : "card"}
                    style={{
                      borderLeft: m.role === "assistant" ? "3px solid var(--accent)" : undefined,
                    }}
                  >
                    <div
                      style={{
                        fontSize: 11.5,
                        fontWeight: 600,
                        color: "var(--fg-muted)",
                        marginBottom: 6,
                      }}
                    >
                      {m.role === "user" ? "我的提问" : "Cheat Bluff 口述演练"}
                    </div>
                    <RichAnswerText content={m.content} />
                  </div>
                ))}

                {streaming && (
                  <div className="card" style={{ borderLeft: "3px solid var(--accent)" }}>
                    <div style={{ fontSize: 11.5, color: "var(--accent)", marginBottom: 6 }}>
                      正在生成口述回答...
                    </div>
                    <RichAnswerText content={streamDraft || "..."} />
                  </div>
                )}

                <div className="card row" style={{ padding: "10px 12px" }}>
                  <input
                    className="input"
                    style={{ border: 0, boxShadow: "none", padding: "4px 6px" }}
                    value={chatInput}
                    onChange={(e) => setChatInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && !e.shiftKey) {
                        e.preventDefault();
                        void handleSend();
                      }
                    }}
                    placeholder="输入面试题、追问，或要求手撕某道算法题..."
                    disabled={streaming}
                  />
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={streaming || !chatInput.trim()}
                    onClick={() => void handleSend()}
                  >
                    <Send size={13} />
                    <span>发送</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
