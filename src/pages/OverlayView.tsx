import { useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  Camera,
  ChevronDown,
  ChevronUp,
  Layers,
  Lock,
  MousePointerClick,
  Power,
  Send,
  Square,
  Zap,
} from "lucide-react";
import { api, type SessionSnapshot, type StereoLevelFrame } from "../api";
import { RichAnswerText } from "../components/RichAnswerText";

interface TranscriptRow {
  id: string;
  channel: "right" | "left";
  text: string;
  isFinal: boolean;
}

interface FollowUpChip {
  question: string;
  hint: string;
}

interface AnswerTurnView {
  requestId: string;
  messageId: string;
  question: string;
  content: string;
  status: "streaming" | "completed" | "cancelled" | "failed";
  answerSource?: string;
  answerLength?: string;
  latencyMs?: number;
  error?: string;
  followUps: FollowUpChip[];
}

function parseFollowUpChips(raw: unknown): FollowUpChip[] {
  if (!Array.isArray(raw)) return [];
  const out: FollowUpChip[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const s = item.trim();
      if (s) out.push({ question: s, hint: s });
    } else if (item && typeof item === "object") {
      const rec = item as { question?: unknown; hint?: unknown };
      const q = String(rec.question ?? "").trim();
      const h = String(rec.hint ?? q).trim();
      if (q) out.push({ question: q, hint: h || q });
    }
  }
  return out;
}

const SOURCE_LABELS: Record<string, string> = {
  followup_hot_slot: "热槽秒答",
  verified_personal_knowledge_card: "已核验卡片",
  speculative_model: "抢跑预生成",
  screen_ocr_fast_code: "屏幕预读解题",
  model: "实时流式",
};

export function OverlayView() {
  const [snapshot, setSnapshot] = useState<SessionSnapshot | null>(null);
  const [passive, setPassive] = useState(false);
  const [levels, setLevels] = useState<StereoLevelFrame | null>(null);
  const [transcripts, setTranscripts] = useState<TranscriptRow[]>([]);
  const [showTranscripts, setShowTranscripts] = useState(false);
  const [radarHint, setRadarHint] = useState<{ title: string; text: string; kind: string } | null>(
    null,
  );
  const [turns, setTurns] = useState<AnswerTurnView[]>([]);
  const [hotFollowUps, setHotFollowUps] = useState<Record<string, string[]>>({});
  const [notice, setNotice] = useState<string | null>(null);
  const [asrMessage, setAsrMessage] = useState<string | null>(null);
  const [manualInput, setManualInput] = useState("");
  const [fontSize, setFontSize] = useState(14);
  const [opacity, setOpacity] = useState(0.92);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [confirmEnd, setConfirmEnd] = useState(false);
  const [confirmQuit, setConfirmQuit] = useState(false);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  const showNotice = (msg: string) => {
    const clean = msg.replace(/^Error:\s*/i, "").trim();
    if (!clean || clean === "cancelled") return;
    setNotice(clean);
    setTimeout(() => setNotice((cur) => (cur === clean ? null : cur)), 3800);
  };

  useEffect(() => {
    document.documentElement.classList.add("overlay-mode");
    void api.getSessionSnapshot().then(setSnapshot);
    void api.getOverlayPassive().then(setPassive);
    void api.getDesktopPrefs().then((p) => {
      if (typeof p.overlayFontSize === "number") setFontSize(p.overlayFontSize);
      if (typeof p.overlayOpacity === "number") setOpacity(p.overlayOpacity);
    });
    const unlistenPrefs = api.onPrefsChanged((p) => {
      if (typeof p.overlayFontSize === "number") setFontSize(p.overlayFontSize);
      if (typeof p.overlayOpacity === "number") setOpacity(p.overlayOpacity);
    });
    return () => {
      document.documentElement.classList.remove("overlay-mode");
      void unlistenPrefs.then((fn) => fn());
    };
  }, []);

  useEffect(() => {
    const timer = setInterval(() => setElapsedSec((s) => s + 1), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!confirmEnd) return;
    const t = setTimeout(() => setConfirmEnd(false), 4000);
    return () => clearTimeout(t);
  }, [confirmEnd]);

  useEffect(() => {
    if (!confirmQuit) return;
    const t = setTimeout(() => setConfirmQuit(false), 4000);
    return () => clearTimeout(t);
  }, [confirmQuit]);

  useEffect(() => {
    const unlisteners = [
      api.onAudioLevels(setLevels),
      api.onOverlayMode((p) => setPassive(p.passive)),
      api.onShortcutAction((p) => {
        if (p.action === "trigger-answer") {
          void api.triggerAnswer({ useLatestTranscript: true }).catch((e) => showNotice(String(e)));
        } else if (p.action === "screenshot-answer") {
          void api
            .triggerAnswer({ includeScreenshot: true, useLatestTranscript: true })
            .catch((e) => showNotice(String(e)));
        } else if (p.action === "deep-dive") {
          setTurns((curr) => {
            const last = curr[curr.length - 1];
            if (last) {
              void api
                .triggerAnswer({
                  text: last.question,
                  parentMessageId: last.messageId,
                  isDeepDive: true,
                  answerLength: "deep",
                })
                .catch((e) => showNotice(String(e)));
            } else {
              showNotice("尚无上一轮回答可继续深挖");
            }
            return curr;
          });
        }
      }),
      api.onInterviewEvent((ev) => {
        const type = String(ev.type ?? "");
        if (type === "snapshot" && ev.snapshot) {
          setSnapshot(ev.snapshot as SessionSnapshot);
        } else if (type === "asr_status") {
          const st = String(ev.state ?? "");
          const msg = ev.message ? String(ev.message) : null;
          if (ev.channel === "right") {
            setAsrMessage(st === "ready" ? null : msg);
          }
          setSnapshot((prev) =>
            prev
              ? {
                  ...prev,
                  asrState: st || prev.asrState,
                  asrModel: String(ev.model ?? prev.asrModel),
                }
              : prev,
          );
        } else if (type === "followup_slots_ready") {
          const pid = String(ev.parentMessageId ?? "");
          const slots = Array.isArray(ev.slots) ? (ev.slots as { question?: string }[]) : [];
          const qs = slots.map((s) => String(s.question ?? "")).filter(Boolean);
          if (pid && qs.length > 0) {
            setHotFollowUps((prev) => ({ ...prev, [pid]: qs }));
          }
        } else if (type === "screen_preread" && ev.problem) {
          setSnapshot((prev) =>
            prev ? { ...prev, prereadProblem: ev.problem as SessionSnapshot["prereadProblem"] } : prev,
          );
        } else if (type === "asr_transcript") {
          const id = String(ev.itemId ?? Date.now());
          const ch = ev.channel === "left" ? "left" : "right";
          const text = String(ev.text ?? "");
          const isFinal = Boolean(ev.isFinal);
          setTranscripts((prev) => {
            const idx = prev.findIndex((r) => r.id === id && r.channel === ch);
            if (idx >= 0) {
              const next = [...prev];
              next[idx] = { id, channel: ch, text, isFinal };
              return next;
            }
            return [...prev.slice(-40), { id, channel: ch, text, isFinal }];
          });
        } else if (type === "answer_hint") {
          setRadarHint({
            kind: String(ev.kind ?? "fast_hint"),
            title: String(ev.title ?? "本地雷达提示"),
            text: String(ev.text ?? ""),
          });
        } else if (type === "answer_turn") {
          setRadarHint(null);
          const turn: AnswerTurnView = {
            requestId: String(ev.requestId ?? ""),
            messageId: String(ev.assistantMessageId ?? ""),
            question: String(ev.resolvedText ?? ""),
            content: "",
            status: "streaming",
            answerLength: ev.answerLength ? String(ev.answerLength) : undefined,
            followUps: [],
          };
          setTurns((prev) => [...prev.slice(-12), turn]);
        } else if (type === "answer_text_delta") {
          const reqId = String(ev.requestId ?? "");
          const delta = String(ev.delta ?? "");
          setTurns((prev) =>
            prev.map((t) => (t.requestId === reqId ? { ...t, content: t.content + delta } : t)),
          );
        } else if (type === "answer_finish") {
          const reqId = String(ev.requestId ?? "");
          const status = (ev.status as AnswerTurnView["status"]) ?? "completed";
          setTurns((prev) =>
            prev.map((t) =>
              t.requestId === reqId
                ? {
                    ...t,
                    status,
                    answerSource: ev.answerSource ? String(ev.answerSource) : t.answerSource,
                    answerLength: ev.answerLength ? String(ev.answerLength) : t.answerLength,
                    latencyMs: typeof ev.latencyMs === "number" ? ev.latencyMs : t.latencyMs,
                    error: ev.error ? String(ev.error) : undefined,
                    followUps: Array.isArray(ev.nextFollowUps)
                      ? parseFollowUpChips(ev.nextFollowUps)
                      : t.followUps,
                  }
                : t,
            ),
          );
        }
      }),
    ];
    return () => {
      unlisteners.forEach((p) => void p.then((fn) => fn()));
    };
  }, []);

  useEffect(() => {
    if (bodyRef.current) {
      bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
    }
  }, [turns]);

  const activeTurn = turns[turns.length - 1] ?? null;
  const isStreaming = activeTurn?.status === "streaming";
  const mins = String(Math.floor(elapsedSec / 60)).padStart(2, "0");
  const secs = String(elapsedSec % 60).padStart(2, "0");
  const currentLength = snapshot?.answerLength ?? "standard";

  const handleManualSubmit = async () => {
    const q = manualInput.trim();
    if (!q) {
      await api.triggerAnswer({ useLatestTranscript: true }).catch((e) => showNotice(String(e)));
      return;
    }
    setManualInput("");
    await api.triggerAnswer({ text: q, useLatestTranscript: false }).catch((e) => showNotice(String(e)));
  };

  const adjustFontSize = (delta: number) => {
    setFontSize((prev) => {
      const next = Math.max(12, Math.min(20, prev + delta));
      void api.saveDesktopPrefs({ overlayFontSize: next }).catch(() => {});
      return next;
    });
  };

  return (
    <div
      className={`overlay-root ${passive ? "passive-border" : ""}`}
      style={{ ["--overlay-alpha" as string]: String(opacity) }}
    >
      {/* Draggable Top Bar */}
      <div
        className="overlay-topbar"
        onMouseDown={(e) => {
          if ((e.target as HTMLElement).closest("button")) return;
          void getCurrentWindow().startDragging();
        }}
      >
        <div className="row" style={{ gap: 7 }}>
          <span
            className={`live-dot ${
              snapshot?.asrState === "failed"
                ? "failed"
                : snapshot?.asrState === "connecting" || snapshot?.asrState === "reconnecting"
                  ? "connecting"
                  : ""
            }`}
          />
          <span style={{ fontWeight: 650, fontSize: 12.5, letterSpacing: "-0.01em" }}>
            Cheat Bluff
          </span>
          <span style={{ fontSize: 11.5, opacity: 0.65, fontVariantNumeric: "tabular-nums" }}>
            {mins}:{secs}
          </span>
          <span
            title="已锁定 WDA_EXCLUDEFROMCAPTURE，屏幕共享不可见"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 3,
              fontSize: 10.5,
              padding: "1px 6px",
              borderRadius: 99,
              background: "rgba(48, 209, 88, 0.16)",
              color: "#30d158",
            }}
          >
            <Lock size={10} />
            隐身
          </span>
        </div>

        <div className="row" style={{ gap: 5 }}>
          <button
            type="button"
            className="btn btn-sm"
            style={{ height: 24, padding: "0 8px", fontSize: 11 }}
            onClick={() => void api.setOverlayPassive(!passive)}
            title="Ctrl+Alt+I 切换穿透与交互模式"
          >
            <MousePointerClick size={11} />
            <span>{passive ? "穿透中 (Ctrl+Alt+I)" : "交互中"}</span>
          </button>

          <button
            type="button"
            className={`btn btn-sm ${confirmEnd ? "btn-danger" : ""}`}
            style={{ height: 24, padding: "0 8px", fontSize: 11 }}
            onClick={() => {
              if (!confirmEnd) {
                setConfirmEnd(true);
              } else {
                void api.endInterview();
              }
            }}
          >
            <span>{confirmEnd ? "确认结束面试？" : "结束面试"}</span>
          </button>

          <button
            type="button"
            className={`btn btn-sm ${confirmQuit ? "btn-danger" : "btn-ghost"}`}
            style={{ height: 24, padding: "0 7px", fontSize: 11 }}
            onClick={() => {
              if (!confirmQuit) {
                setConfirmQuit(true);
              } else {
                void api.quitApp();
              }
            }}
            title="退出软件 (Ctrl+Alt+Shift+Q)"
          >
            <Power size={11} />
            <span>{confirmQuit ? "确认退出" : "退出"}</span>
          </button>
        </div>
      </div>

      {/* Sub-bar: Length Segmented + Auto/Manual + Screenshot + Pre-read + Audio Meters */}
      <div className="overlay-subbar">
        <div className="row" style={{ gap: 6 }}>
          <div className="segmented" style={{ padding: 2 }}>
            {(
              [
                ["quick", "速答"],
                ["standard", "标准"],
                ["deep", "深挖"],
              ] as const
            ).map(([len, label]) => (
              <button
                key={len}
                type="button"
                style={{ padding: "2px 8px", fontSize: 11 }}
                className={currentLength === len ? "active" : ""}
                onClick={() => void api.updateRealtimeSettings({ answerLength: len })}
              >
                {label}
              </button>
            ))}
          </div>

          <button
            type="button"
            className="btn btn-sm"
            style={{ height: 23, padding: "0 7px", fontSize: 11 }}
            onClick={() =>
              void api.updateRealtimeSettings({
                automationMode: snapshot?.automationMode === "auto" ? "manual" : "auto",
              })
            }
          >
            {snapshot?.automationMode === "auto" ? "自动答" : "手动答"}
          </button>

          <button
            type="button"
            className="btn btn-sm"
            style={{ height: 23, padding: "0 7px", fontSize: 11 }}
            onClick={() =>
              void api
                .triggerAnswer({ includeScreenshot: true, useLatestTranscript: true })
                .catch((e) => showNotice(String(e)))
            }
            title="静默截图解题 (Ctrl+Alt+S)"
          >
            <Camera size={11} />
            <span>截图解题</span>
          </button>

          {snapshot?.prereadProblem && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              style={{ height: 23, padding: "0 7px", fontSize: 11 }}
              onClick={() =>
                void api
                  .triggerAnswer({
                    text: `请解答屏幕上这道编程题：${snapshot.prereadProblem?.problemTitle ?? ""}`,
                    useLatestTranscript: false,
                  })
                  .catch((e) => showNotice(String(e)))
              }
            >
              <Zap size={11} />
              <span>已预读题面</span>
            </button>
          )}
        </div>

        <div className="row" style={{ gap: 6, width: 110 }}>
          <div className="meter-track" title="面试官声音">
            <div
              className="meter-fill interviewer"
              style={{
                width: `${Math.min(100, Math.round((levels?.systemAudio.rms ?? 0) * 420))}%`,
              }}
            />
          </div>
          <div className="meter-track" title="我的声音">
            <div
              className="meter-fill"
              style={{
                width: `${Math.min(100, Math.round((levels?.microphone.rms ?? 0) * 420))}%`,
              }}
            />
          </div>
        </div>
      </div>

      {/* Main Answer & Radar Stage */}
      <div className="overlay-body" ref={bodyRef}>
        {(notice || asrMessage) && (
          <div
            style={{
              padding: "6px 10px",
              borderRadius: 8,
              fontSize: 11.5,
              background: "rgba(255, 159, 10, 0.14)",
              border: "1px solid rgba(255, 159, 10, 0.32)",
              color: "var(--warning)",
            }}
          >
            {notice ?? asrMessage}
          </div>
        )}

        {radarHint && !isStreaming && (
          <div className="overlay-radar">
            <div style={{ fontSize: 11, fontWeight: 650, opacity: 0.8, marginBottom: 3 }}>
              {radarHint.kind === "verified_card" ? "命中已核验卡片 · " : "边听边查提示 · "}
              {radarHint.title}
            </div>
            <div>{radarHint.text}</div>
          </div>
        )}

        {turns.length === 0 ? (
          <div style={{ margin: "auto", textAlign: "center", opacity: 0.65, padding: "24px 12px" }}>
            <div style={{ fontSize: 14, fontWeight: 600, marginBottom: 6 }}>
              正在静默监听面试官声音
            </div>
            <div style={{ fontSize: 12, lineHeight: 1.7 }}>
              对方停顿 160ms 自动出词 · Ctrl+Alt+1/2/3 切换速答/标准/深挖
              <br />
              Ctrl+Alt+S 静默截图解题 · Ctrl+Alt+I 切换穿透模式
            </div>
          </div>
        ) : (
          turns.map((turn, idx) => {
            const isLatest = idx === turns.length - 1;
            return (
              <div
                key={turn.requestId}
                className="overlay-answer-card"
                style={{ opacity: isLatest ? 1 : 0.62 }}
              >
                <div
                  className="row-between"
                  style={{ marginBottom: 8, fontSize: 11.5, opacity: 0.78 }}
                >
                  <span style={{ fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {turn.question}
                  </span>
                  <div className="row" style={{ gap: 6, flexShrink: 0 }}>
                    {turn.status === "cancelled" && (
                      <span className="badge badge-warning">已中断</span>
                    )}
                    {turn.answerSource && (
                      <span className="badge badge-accent">
                        {SOURCE_LABELS[turn.answerSource] ?? turn.answerSource}
                      </span>
                    )}
                    {typeof turn.latencyMs === "number" && (
                      <span style={{ fontVariantNumeric: "tabular-nums" }}>{turn.latencyMs}ms</span>
                    )}
                  </div>
                </div>

                {turn.status === "failed" && turn.error ? (
                  <div style={{ color: "var(--danger)", fontSize: 13 }}>{turn.error}</div>
                ) : turn.status === "cancelled" && !turn.content ? (
                  <div style={{ color: "var(--fg-muted)", fontSize: 12.5 }}>
                    已中断，等待下一轮提问
                  </div>
                ) : (
                  <RichAnswerText content={turn.content || "正在组织口述要点..."} fontSize={fontSize} />
                )}

                {isLatest && turn.status === "completed" && (
                  <div className="overlay-followup-row">
                    <button
                      type="button"
                      className="overlay-chip"
                      style={{ borderColor: "var(--accent)", color: "var(--accent)" }}
                      onClick={() =>
                        void api
                          .triggerAnswer({
                            text: turn.question,
                            parentMessageId: turn.messageId,
                            isDeepDive: true,
                            answerLength: "deep",
                          })
                          .catch((e) => showNotice(String(e)))
                      }
                    >
                      <Layers size={11} style={{ marginRight: 4, verticalAlign: -1 }} />
                      继续深挖 (Ctrl+Alt+D)
                    </button>
                    {turn.followUps.map((fq, fIdx) => {
                      const isHot =
                        currentLength !== "deep" &&
                        (hotFollowUps[turn.messageId] ?? []).some(
                          (hq) =>
                            hq === fq.question ||
                            hq.includes(fq.question) ||
                            fq.question.includes(hq),
                        );
                      return (
                        <button
                          key={fIdx}
                          type="button"
                          className="overlay-chip"
                          style={
                            isHot
                              ? { borderColor: "rgba(48, 209, 88, 0.55)" }
                              : undefined
                          }
                          title={
                            isHot
                              ? `热槽已预热，点击毫秒级秒答：${fq.question}`
                              : fq.question
                          }
                          onClick={() =>
                            void api
                              .triggerAnswer({
                                text: fq.question,
                                parentMessageId: turn.messageId,
                                useLatestTranscript: false,
                              })
                              .catch((e) => showNotice(String(e)))
                          }
                        >
                          {isHot ? <Zap size={10} style={{ marginRight: 3, verticalAlign: -1 }} /> : null}
                          {fq.hint}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })
        )}
      </div>

      {/* Collapsible Live Transcript Drawer + Quick Input */}
      <div className="overlay-footer">
        <div className="row-between" style={{ fontSize: 11.5 }}>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            style={{ height: 22, padding: "0 6px", fontSize: 11, color: "inherit" }}
            onClick={() => setShowTranscripts((v) => !v)}
          >
            {showTranscripts ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
            <span>
              实时转写（{transcripts.length}）
              {transcripts.length > 0
                ? ` · ${transcripts[transcripts.length - 1].text.slice(0, 26)}`
                : ""}
            </span>
          </button>

          <div className="row" style={{ gap: 4 }}>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ height: 22, padding: "0 6px", fontSize: 11, color: "inherit" }}
              onClick={() => adjustFontSize(-1)}
            >
              A-
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              style={{ height: 22, padding: "0 6px", fontSize: 11, color: "inherit" }}
              onClick={() => adjustFontSize(1)}
            >
              A+
            </button>
          </div>
        </div>

        {showTranscripts && (
          <div
            style={{
              maxHeight: 115,
              overflowY: "auto",
              display: "flex",
              flexDirection: "column",
              gap: 4,
              padding: "4px 2px",
              fontSize: 12,
            }}
          >
            {transcripts.slice(-10).map((t, i) => (
              <div key={`${t.id}-${i}`} className="row-between" style={{ gap: 8 }}>
                <span>
                  <strong style={{ opacity: 0.72, marginRight: 6 }}>
                    {t.channel === "right" ? "面试官" : "我"}
                  </strong>
                  {t.text}
                </span>
                {t.channel === "right" && (
                  <button
                    type="button"
                    className="overlay-chip"
                    style={{ padding: "1px 7px", fontSize: 10.5, flexShrink: 0 }}
                    onClick={() =>
                      void api
                        .triggerAnswer({ text: t.text, useLatestTranscript: false })
                        .catch((e) => showNotice(String(e)))
                    }
                  >
                    回答
                  </button>
                )}
              </div>
            ))}
          </div>
        )}

        <div className="row" style={{ gap: 6 }}>
          <input
            className="input"
            style={{
              height: 32,
              fontSize: 12.5,
              background: "rgba(128, 128, 140, 0.14)",
              borderColor: "rgba(128, 128, 140, 0.28)",
              color: "inherit",
            }}
            value={manualInput}
            onChange={(e) => setManualInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void handleManualSubmit();
              }
            }}
            placeholder="输入问题回车秒答，或直接按 Ctrl+Alt+A 回答面试官最新提问..."
          />
          {isStreaming ? (
            <button
              type="button"
              className="btn btn-danger btn-sm"
              style={{ height: 32 }}
              onClick={() => void api.cancelAnswer()}
            >
              <Square size={12} />
              <span>停止</span>
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              style={{ height: 32 }}
              onClick={() => void handleManualSubmit()}
            >
              <Send size={12} />
              <span>答</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
