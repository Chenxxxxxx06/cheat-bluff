import { useEffect, useState } from "react";
import { ChevronRight, Eye, EyeOff, Sparkles } from "lucide-react";
import { api, type JdReadinessReport, type PersonalCard, type StudyCues } from "../api";

interface Props {
  onNotify: (msg: string) => void;
}

export function StudyCoachView({ onNotify }: Props) {
  const [jdText, setJdText] = useState("");
  const [report, setReport] = useState<JdReadinessReport | null>(null);
  const [cards, setCards] = useState<PersonalCard[]>([]);
  const [cardIdx, setCardIdx] = useState(0);
  const [cues, setCues] = useState<StudyCues | null>(null);
  const [revealed, setRevealed] = useState(false);

  useEffect(() => {
    void api.getPersonalLibrary(null).then((snap) => {
      setCards(snap.cards.filter((c) => c.status === "ready" || c.status === "confirmed"));
    });
  }, []);

  const currentCard = cards[cardIdx] ?? null;

  useEffect(() => {
    if (!currentCard) {
      setCues(null);
      return;
    }
    setRevealed(false);
    void api.studyCoachCardCues(currentCard.id).then(setCues).catch(() => setCues(null));
  }, [currentCard?.id]);

  const handleAnalyze = async () => {
    try {
      const res = await api.studyCoachJdReadiness(jdText, null);
      setReport(res);
    } catch (err) {
      onNotify(String(err));
    }
  };

  return (
    <div className="page-scroll">
      <div className="page-container stack">
        <div className="page-header">
          <div>
            <h1 className="page-title">复盘与口述训练</h1>
            <p className="page-subtitle">
              岗位 JD 覆盖度诊断 · 知识卡口述提词自测（纯本地零 Token 消耗）
            </p>
          </div>
        </div>

        {/* JD Readiness Analyzer */}
        <div className="card stack">
          <div style={{ fontWeight: 600 }}>JD 知识点匹配度诊断</div>
          <textarea
            className="textarea"
            value={jdText}
            onChange={(e) => setJdText(e.target.value)}
            placeholder="粘贴目标岗位 JD，一键分析你当前知识库已覆盖的关键词与短板..."
          />
          <div className="row" style={{ justifyContent: "flex-end" }}>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!jdText.trim()}
              onClick={() => void handleAnalyze()}
            >
              <Sparkles size={14} />
              <span>开始诊断</span>
            </button>
          </div>

          {report && (
            <div className="stack" style={{ paddingTop: 8, borderTop: "1px solid var(--border-subtle)" }}>
              <div className="row-between">
                <span style={{ fontWeight: 600 }}>关键词覆盖率</span>
                <span
                  className={`badge ${
                    report.coverageRatio >= 70
                      ? "badge-success"
                      : report.coverageRatio >= 40
                        ? "badge-warning"
                        : "badge-danger"
                  }`}
                >
                  {report.coverageRatio}%（{report.matchedTerms.length} / {report.jdTermsCount}）
                </span>
              </div>
              {report.matchedTerms.length > 0 && (
                <div>
                  <div className="section-label">已覆盖关键词</div>
                  <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
                    {report.matchedTerms.map((t) => (
                      <span key={t} className="badge badge-success">
                        {t}
                      </span>
                    ))}
                  </div>
                </div>
              )}
              {report.uncoveredTerms.length > 0 && (
                <div>
                  <div className="section-label">建议补齐盲区</div>
                  <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
                    {report.uncoveredTerms.map((t) => (
                      <span key={t} className="badge badge-warning">
                        {t}
                      </span>
                    ))}
                  </div>
                </div>
              )}
              {report.drills.length > 0 && (
                <div>
                  <div className="section-label">高频突击演练题</div>
                  <div className="stack" style={{ gap: 6 }}>
                    {report.drills.map((d, idx) => (
                      <div key={idx} className="card-subtle row-between">
                        <div>
                          <span className="badge badge-accent" style={{ marginRight: 8 }}>
                            {d.kind} · {d.label}
                          </span>
                          <span style={{ fontSize: 13.5 }}>{d.question}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {/* Oral Flashcard Trainer */}
        <div className="card stack">
          <div className="row-between">
            <div style={{ fontWeight: 600 }}>
              知识卡口述自测 {cards.length > 0 ? `（${cardIdx + 1} / ${cards.length}）` : ""}
            </div>
            {cards.length > 1 && (
              <div className="row">
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setCardIdx((i) => (i - 1 + cards.length) % cards.length)}
                >
                  上一张
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setCardIdx((i) => (i + 1) % cards.length)}
                >
                  <span>下一张</span>
                  <ChevronRight size={13} />
                </button>
              </div>
            )}
          </div>

          {!currentCard ? (
            <div style={{ color: "var(--fg-muted)", fontSize: 13 }}>
              当前档案暂无已就绪知识卡，请先在「个人知识库」中导入材料或知识包。
            </div>
          ) : (
            <div className="stack">
              <div className="card-subtle">
                <div className="row" style={{ marginBottom: 6 }}>
                  {currentCard.project && <span className="badge">{currentCard.project}</span>}
                  <span style={{ fontSize: 12, color: "var(--fg-muted)" }}>{currentCard.title}</span>
                </div>
                <div style={{ fontSize: 16, fontWeight: 600 }}>
                  {currentCard.question || currentCard.title}
                </div>
              </div>

              {cues && (
                <div className="grid-2">
                  <div className="card-subtle">
                    <div className="section-label">记忆锚点</div>
                    <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
                      {cues.anchors.map((a, i) => (
                        <span key={i} className="badge badge-accent">
                          {a}
                        </span>
                      ))}
                    </div>
                  </div>
                  <div className="card-subtle">
                    <div className="section-label">关键指标与边界</div>
                    <div className="row" style={{ flexWrap: "wrap", gap: 6 }}>
                      {cues.metrics.map((m, i) => (
                        <span key={i} className="badge badge-success">
                          {m}
                        </span>
                      ))}
                      {cues.boundaries.map((b, i) => (
                        <span key={i} className="badge badge-warning">
                          {b}
                        </span>
                      ))}
                    </div>
                  </div>
                </div>
              )}

              <div>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setRevealed((v) => !v)}
                >
                  {revealed ? <EyeOff size={13} /> : <Eye size={13} />}
                  <span>{revealed ? "隐藏完整口述参考" : "展开完整口述参考"}</span>
                </button>
              </div>

              {revealed && (
                <div className="card-subtle" style={{ whiteSpace: "pre-wrap", lineHeight: 1.7 }}>
                  {currentCard.spokenAnswers?.standard || currentCard.summary}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
