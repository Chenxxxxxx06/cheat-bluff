import { useEffect, useState } from "react";
import { save } from "@tauri-apps/plugin-dialog";
import { ArchiveRestore, BookPlus, Download, Trash2 } from "lucide-react";
import { api, type InterviewRecord } from "../api";
import { RichAnswerText } from "../components/RichAnswerText";

interface Props {
  onNotify: (msg: string) => void;
}

export function RecordsView({ onNotify }: Props) {
  const [records, setRecords] = useState<InterviewRecord[]>([]);
  const [showDeleted, setShowDeleted] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [titleEdit, setTitleEdit] = useState("");
  const [notesEdit, setNotesEdit] = useState("");
  const [detailTab, setDetailTab] = useState<"answers" | "transcripts" | "notes">("answers");

  const load = async (inc = showDeleted) => {
    const list = await api.listInterviews(inc);
    setRecords(list);
    setSelectedId((prev) => {
      if (prev && list.some((r) => r.id === prev)) return prev;
      return list.length > 0 ? list[0].id : null;
    });
  };

  useEffect(() => {
    void load(showDeleted);
  }, [showDeleted]);

  const selected = records.find((r) => r.id === selectedId) ?? null;

  useEffect(() => {
    if (selected) {
      setTitleEdit(selected.title);
      setNotesEdit(selected.reviewNotes ?? "");
    }
  }, [selected?.id]);

  const handleSaveMeta = async (onlyIfChanged = false) => {
    if (!selected) return;
    if (
      onlyIfChanged &&
      titleEdit.trim() === selected.title.trim() &&
      notesEdit === (selected.reviewNotes ?? "")
    ) {
      return;
    }
    await api.updateInterviewRecord({
      id: selected.id,
      title: titleEdit,
      reviewNotes: notesEdit,
    });
    await load();
    onNotify("面试记录已更新");
  };

  const handleExport = async (format: "html" | "markdown" | "json") => {
    if (!selected) return;
    const ext = format === "markdown" ? "md" : format;
    const output = await save({
      title: "导出面试记录与复盘",
      defaultPath: `CheatBluff-${selected.title.replace(/[<>:"/\\|?*]/g, "_")}.${ext}`,
    });
    if (!output) return;
    try {
      await api.exportInterviewFile(selected.id, format, output);
      onNotify(`已导出到 ${output}`);
    } catch (err) {
      onNotify(String(err));
    }
  };

  return (
    <div className="split-layout">
      <div className="split-list">
        <div className="row-between" style={{ padding: "14px 12px 10px" }}>
          <span style={{ fontWeight: 600, fontSize: 13.5 }}>面试记录 ({records.length})</span>
          <label style={{ fontSize: 11.5, color: "var(--fg-muted)", display: "flex", gap: 4, alignItems: "center" }}>
            <input
              type="checkbox"
              checked={showDeleted}
              onChange={(e) => setShowDeleted(e.target.checked)}
            />
            回收站
          </label>
        </div>
        <div className="split-list-body">
          {records.map((rec) => (
            <button
              key={rec.id}
              type="button"
              className={`list-card ${selectedId === rec.id ? "active" : ""}`}
              style={{ opacity: rec.deletedAt ? 0.55 : 1 }}
              onClick={() => setSelectedId(rec.id)}
            >
              <div style={{ fontWeight: 550, fontSize: 13 }}>{rec.title}</div>
              <div style={{ fontSize: 11.5, color: "var(--fg-muted)", marginTop: 2 }}>
                {rec.startAt.slice(0, 16).replace("T", " ")} ·{" "}
                {rec.answers.filter((a) => a.role === "assistant").length} 答
              </div>
            </button>
          ))}
        </div>
      </div>

      <div className="split-detail">
        {!selected ? (
          <div style={{ color: "var(--fg-muted)", textAlign: "center", paddingTop: 48 }}>
            暂无选中的面试记录
          </div>
        ) : (
          <div className="page-container stack">
            <div className="row-between">
              <div className="row" style={{ flex: 1 }}>
                <input
                  className="input"
                  style={{ maxWidth: 340, fontWeight: 600 }}
                  value={titleEdit}
                  onChange={(e) => setTitleEdit(e.target.value)}
                  onBlur={() => void handleSaveMeta(true)}
                />
                <span className="badge">{selected.status === "ended" ? "已结束" : selected.status}</span>
              </div>
              <div className="row">
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void handleExport("html")}
                >
                  <Download size={13} />
                  <span>导出打印版 HTML/PDF</span>
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void handleExport("markdown")}
                >
                  Markdown
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={async () => {
                    try {
                      await api.transferInterviewToFeedback(selected.id);
                      onNotify("已将真题转存到个人知识库复盘记录");
                    } catch (e) {
                      onNotify(String(e));
                    }
                  }}
                >
                  <BookPlus size={13} />
                  <span>转存真题</span>
                </button>
                {selected.deletedAt ? (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={async () => {
                      await api.updateInterviewRecord({ id: selected.id, restore: true });
                      await load();
                      onNotify("已恢复面试记录");
                    }}
                  >
                    <ArchiveRestore size={13} />
                    <span>恢复</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={async () => {
                      await api.updateInterviewRecord({ id: selected.id, softDelete: true });
                      await load();
                      onNotify("已移入回收站");
                    }}
                  >
                    <Trash2 size={13} />
                  </button>
                )}
              </div>
            </div>

            <div className="segmented" style={{ alignSelf: "flex-start" }}>
              <button
                type="button"
                className={detailTab === "answers" ? "active" : ""}
                onClick={() => setDetailTab("answers")}
              >
                问答时间轴 ({selected.answers.length})
              </button>
              <button
                type="button"
                className={detailTab === "transcripts" ? "active" : ""}
                onClick={() => setDetailTab("transcripts")}
              >
                双声道转写 ({selected.transcripts.length})
              </button>
              <button
                type="button"
                className={detailTab === "notes" ? "active" : ""}
                onClick={() => setDetailTab("notes")}
              >
                复盘笔记
              </button>
            </div>

            {detailTab === "answers" && (
              <div className="stack">
                {selected.answers.map((a) => (
                  <div
                    key={a.id}
                    className={a.role === "user" ? "card-subtle" : "card"}
                    style={{
                      borderLeft: a.role === "assistant" ? "3px solid var(--accent)" : undefined,
                    }}
                  >
                    <div className="row-between" style={{ marginBottom: 6, fontSize: 11.5, color: "var(--fg-muted)" }}>
                      <span>{a.role === "user" ? "面试官 / 提问" : "AI 口述参考"}</span>
                      <div className="row" style={{ gap: 6 }}>
                        {a.answerSource && <span className="badge">{a.answerSource}</span>}
                        {a.answerLength && <span className="badge">{a.answerLength}</span>}
                      </div>
                    </div>
                    <RichAnswerText content={a.content} />
                  </div>
                ))}
                {selected.answers.length === 0 && (
                  <div className="card-subtle" style={{ color: "var(--fg-muted)" }}>
                    本次面试尚无问答记录。
                  </div>
                )}
              </div>
            )}

            {detailTab === "transcripts" && (
              <div className="stack" style={{ gap: 8 }}>
                {selected.transcripts.map((t, idx) => (
                  <div key={`${t.id}-${idx}`} className="card-subtle">
                    <div className="row-between" style={{ marginBottom: 4, fontSize: 11.5 }}>
                      <span className={`badge ${t.source === "media" ? "badge-accent" : "badge-success"}`}>
                        {t.source === "media" ? "面试官 (系统音频)" : "我 (麦克风)"}
                      </span>
                      <span style={{ color: "var(--fg-muted)" }}>{t.createdAt.slice(11, 19)}</span>
                    </div>
                    <div style={{ fontSize: 13.5 }}>{t.content}</div>
                  </div>
                ))}
                {selected.transcripts.length === 0 && (
                  <div className="card-subtle" style={{ color: "var(--fg-muted)" }}>
                    本次面试没有保存的语音转写。
                  </div>
                )}
              </div>
            )}

            {detailTab === "notes" && (
              <div className="card stack">
                <textarea
                  className="textarea"
                  style={{ minHeight: 220 }}
                  value={notesEdit}
                  onChange={(e) => setNotesEdit(e.target.value)}
                  placeholder="记录哪些问题答得顺畅、哪些底层原理需要补齐、下次面试前的改进动作..."
                />
                <div className="row" style={{ justifyContent: "flex-end" }}>
                  <button type="button" className="btn btn-primary" onClick={() => void handleSaveMeta()}>
                    保存复盘笔记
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
