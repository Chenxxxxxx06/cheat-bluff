import { useEffect, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import { Edit3, FileUp, FolderOpen, PackagePlus, Plus, Search, Trash2 } from "lucide-react";
import {
  api,
  type PersonalCard,
  type PersonalProfile,
  type PersonalSource,
  type SearchHit,
} from "../api";

interface Props {
  onRefresh: () => void;
  onNotify: (msg: string) => void;
}

export function LibraryView({ onRefresh, onNotify }: Props) {
  const [profiles, setProfiles] = useState<PersonalProfile[]>([]);
  const [activeProfileId, setActiveProfileId] = useState<string | null>(null);
  const [profile, setProfile] = useState<PersonalProfile | null>(null);
  const [sources, setSources] = useState<PersonalSource[]>([]);
  const [cards, setCards] = useState<PersonalCard[]>([]);
  const [indexedChunks, setIndexedChunks] = useState(0);

  const [tab, setTab] = useState<"cards" | "sources" | "profile" | "search">("cards");
  const [cardFilter, setCardFilter] = useState("");
  const [selectedCard, setSelectedCard] = useState<PersonalCard | null>(null);
  const [cardLengthPreview, setCardLengthPreview] = useState<"quick" | "standard" | "deep">("standard");
  const [editingCard, setEditingCard] = useState(false);
  const [cTitle, setCTitle] = useState("");
  const [cProject, setCProject] = useState("");
  const [cQuestion, setCQuestion] = useState("");
  const [cQuick, setCQuick] = useState("");
  const [cStandard, setCStandard] = useState("");
  const [cDeep, setCDeep] = useState("");
  const [cTags, setCTags] = useState("");
  const [cFollowUps, setCFollowUps] = useState("");

  // Profile editor state
  const [profName, setProfName] = useState("");
  const [profRole, setProfRole] = useState("");
  const [profBg, setProfBg] = useState("");
  const [profExp, setProfExp] = useState("");

  // Paste source state
  const [pasteName, setPasteName] = useState("");
  const [pasteContent, setPasteContent] = useState("");

  // Search playground state
  const [searchQ, setSearchQ] = useState("");
  const [searchHits, setSearchHits] = useState<SearchHit[]>([]);
  const [searchMs, setSearchMs] = useState<number | null>(null);

  const load = async (pid?: string | null) => {
    const snap = await api.getPersonalLibrary(pid ?? activeProfileId);
    setProfiles(snap.profiles);
    setActiveProfileId(snap.activeProfileId);
    setProfile(snap.profile);
    setSources(snap.sources);
    setCards(snap.cards);
    setIndexedChunks(snap.indexedChunks);
    if (snap.profile) {
      setProfName(snap.profile.name);
      setProfRole(snap.profile.targetRole);
      setProfBg(snap.profile.background);
      setProfExp(snap.profile.confirmedExperience);
    }
  };

  useEffect(() => {
    void load(null);
  }, []);

  const handleSwitchProfile = async (id: string) => {
    await api.setActiveProfile(id);
    setSelectedCard(null);
    await load(id);
  };

  const handleCreateProfile = async () => {
    const created = await api.savePersonalProfile({ name: "新个人档案" });
    await load(created.id);
    setTab("profile");
    onRefresh();
    onNotify("已创建个人档案");
  };

  const handleSaveProfile = async () => {
    try {
      const saved = await api.savePersonalProfile({
        id: profile?.id,
        name: profName,
        targetRole: profRole,
        background: profBg,
        confirmedExperience: profExp,
      });
      await load(saved.id);
      onRefresh();
      onNotify("个人档案已加密保存");
    } catch (err) {
      onNotify(String(err));
    }
  };

  const handleImportFiles = async (directory: boolean) => {
    if (!activeProfileId) return onNotify("请先创建个人档案");
    const picked = await open({
      directory,
      multiple: !directory,
      title: directory ? "导入资料文件夹" : "批量导入资料文件",
    });
    if (!picked) return;
    const paths = Array.isArray(picked) ? picked : [picked];
    try {
      const res = await api.importPersonalFiles(activeProfileId, paths, "mine");
      await load(activeProfileId);
      onRefresh();
      onNotify(`导入完成：成功 ${res.imported} 份，跳过 ${res.skipped} 份`);
    } catch (err) {
      onNotify(String(err));
    }
  };

  const handleImportPackage = async () => {
    if (!activeProfileId) return onNotify("请先创建个人档案");
    const picked = await open({
      multiple: false,
      title: "导入精校知识包 JSON",
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    if (!picked || typeof picked !== "string") return;
    try {
      const res = await api.importCuratedPackage(activeProfileId, picked);
      await load(activeProfileId);
      onRefresh();
      onNotify(`已导入 ${res.sources} 份原文与 ${res.cards} 张精校知识卡`);
    } catch (err) {
      onNotify(String(err));
    }
  };

  const handlePasteImport = async () => {
    if (!activeProfileId || !pasteContent.trim()) return;
    try {
      await api.importPersonalText(activeProfileId, pasteName || "手工笔记", pasteContent, "mine");
      setPasteName("");
      setPasteContent("");
      await load(activeProfileId);
      onRefresh();
      onNotify("粘贴材料已加密并建入本地索引");
    } catch (err) {
      onNotify(String(err));
    }
  };

  const openCardEditor = (card: PersonalCard | null) => {
    setSelectedCard(card);
    setCTitle(card?.title ?? "");
    setCProject(card?.project ?? "");
    setCQuestion(card?.question ?? "");
    setCQuick(card?.spokenAnswers?.quick ?? "");
    setCStandard(card?.spokenAnswers?.standard ?? card?.summary ?? "");
    setCDeep(card?.spokenAnswers?.deep ?? "");
    setCTags((card?.tags ?? []).join(", "));
    setCFollowUps((card?.followUps ?? []).join("\n"));
    setEditingCard(true);
  };

  const handleSaveCard = async () => {
    if (!activeProfileId) return onNotify("请先创建个人档案");
    if (!cTitle.trim() || !cStandard.trim()) {
      return onNotify("请填写卡片标题与标准口述内容");
    }
    try {
      const saved = await api.savePersonalCard({
        id: selectedCard?.id,
        profileId: activeProfileId,
        title: cTitle.trim(),
        project: cProject.trim() || undefined,
        question: cQuestion.trim() || cTitle.trim(),
        summary: cStandard.trim(),
        spokenQuick: cQuick.trim() || undefined,
        spokenStandard: cStandard.trim(),
        spokenDeep: cDeep.trim() || undefined,
        tags: cTags
          .split(/[,，、]/)
          .map((s) => s.trim())
          .filter(Boolean),
        followUps: cFollowUps
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean),
      });
      setEditingCard(false);
      setSelectedCard(saved);
      await load(activeProfileId);
      onRefresh();
      onNotify("知识卡已加密保存并建入本地索引");
    } catch (err) {
      onNotify(String(err));
    }
  };

  const handleSearch = async () => {
    if (!searchQ.trim()) return;
    const t0 = performance.now();
    const hits = await api.searchKnowledge(searchQ.trim(), 10);
    setSearchMs(Number((performance.now() - t0).toFixed(1)));
    setSearchHits(hits);
  };

  const filteredCards = cards.filter((c) => {
    const q = cardFilter.trim().toLowerCase();
    if (!q) return true;
    return (
      c.title.toLowerCase().includes(q) ||
      c.question.toLowerCase().includes(q) ||
      (c.project ?? "").toLowerCase().includes(q) ||
      c.tags.some((t) => t.toLowerCase().includes(q))
    );
  });

  return (
    <div className="page-scroll">
      <div className="page-container stack">
        <div className="page-header" style={{ marginBottom: 4 }}>
          <div>
            <h1 className="page-title">个人知识库</h1>
            <p className="page-subtitle">
              全量本地 AES-256-GCM 加密 · {cards.length} 张知识卡 · {sources.length} 份原文 ·{" "}
              {indexedChunks} 索引片段
            </p>
          </div>
          <div className="row">
            {profiles.length > 0 && (
              <select
                className="select"
                style={{ width: 200 }}
                value={activeProfileId ?? ""}
                onChange={(e) => void handleSwitchProfile(e.target.value)}
              >
                {profiles.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            )}
            <button type="button" className="btn btn-sm" onClick={() => void handleCreateProfile()}>
              <Plus size={13} />
              <span>新建档案</span>
            </button>
          </div>
        </div>

        <div className="row-between">
          <div className="segmented">
            <button type="button" className={tab === "cards" ? "active" : ""} onClick={() => setTab("cards")}>
              精校知识卡 ({cards.length})
            </button>
            <button type="button" className={tab === "sources" ? "active" : ""} onClick={() => setTab("sources")}>
              原始资料 ({sources.length})
            </button>
            <button type="button" className={tab === "profile" ? "active" : ""} onClick={() => setTab("profile")}>
              个人档案
            </button>
            <button type="button" className={tab === "search" ? "active" : ""} onClick={() => setTab("search")}>
              极速检索测试
            </button>
          </div>

          <div className="row">
            <button type="button" className="btn btn-sm" onClick={() => void handleImportFiles(true)}>
              <FolderOpen size={13} />
              <span>导入文件夹</span>
            </button>
            <button type="button" className="btn btn-sm" onClick={() => void handleImportFiles(false)}>
              <FileUp size={13} />
              <span>导入文件</span>
            </button>
            <button type="button" className="btn btn-sm" onClick={() => void handleImportPackage()}>
              <PackagePlus size={13} />
              <span>导入知识包</span>
            </button>
          </div>
        </div>

        {tab === "cards" && (
          <div className="stack">
            <div className="row">
              <input
                className="input"
                value={cardFilter}
                onChange={(e) => setCardFilter(e.target.value)}
                placeholder="按标题、问题、项目名或标签筛选知识卡..."
              />
              <button
                type="button"
                className="btn btn-primary btn-sm"
                onClick={() => openCardEditor(null)}
              >
                <Plus size={13} />
                <span>新建卡片</span>
              </button>
            </div>

            <div className="grid-2" style={{ alignItems: "start" }}>
              <div className="stack" style={{ gap: 8, maxHeight: 540, overflowY: "auto" }}>
                {filteredCards.slice(0, 120).map((card) => (
                  <button
                    key={card.id}
                    type="button"
                    className={`list-card ${selectedCard?.id === card.id ? "active" : ""}`}
                    style={{ border: "1px solid var(--border-subtle)" }}
                    onClick={() => {
                      setEditingCard(false);
                      setSelectedCard(card);
                    }}
                  >
                    <div className="row-between" style={{ marginBottom: 3 }}>
                      <span style={{ fontWeight: 600, fontSize: 13 }}>{card.title}</span>
                      {card.project && <span className="badge">{card.project}</span>}
                    </div>
                    <div
                      style={{
                        fontSize: 12,
                        color: "var(--fg-muted)",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {card.question || card.summary}
                    </div>
                  </button>
                ))}
                {filteredCards.length === 0 && (
                  <div className="card-subtle" style={{ color: "var(--fg-muted)", fontSize: 13 }}>
                    当前档案暂无匹配的知识卡。可导入文件夹、文件或精校知识包 JSON，或点击右上角新建。
                  </div>
                )}
              </div>

              <div className="card stack">
                {editingCard ? (
                  <>
                    <div className="row-between">
                      <h3 style={{ margin: 0, fontSize: 15 }}>
                        {selectedCard ? "编辑知识卡" : "新建手工知识卡"}
                      </h3>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => setEditingCard(false)}
                      >
                        取消
                      </button>
                    </div>
                    <div className="grid-2">
                      <div className="field">
                        <label>标题</label>
                        <input className="input" value={cTitle} onChange={(e) => setCTitle(e.target.value)} />
                      </div>
                      <div className="field">
                        <label>归属项目 / 模块（可选）</label>
                        <input className="input" value={cProject} onChange={(e) => setCProject(e.target.value)} />
                      </div>
                    </div>
                    <div className="field">
                      <label>面试官常见问法</label>
                      <input className="input" value={cQuestion} onChange={(e) => setCQuestion(e.target.value)} />
                    </div>
                    <div className="field">
                      <label>标准口述版（40–50s）</label>
                      <textarea className="textarea" value={cStandard} onChange={(e) => setCStandard(e.target.value)} />
                    </div>
                    <div className="field">
                      <label>速答口述版（20s，可选）</label>
                      <textarea
                        className="textarea"
                        style={{ minHeight: 68 }}
                        value={cQuick}
                        onChange={(e) => setCQuick(e.target.value)}
                      />
                    </div>
                    <div className="field">
                      <label>深挖口述版（80s，可选）</label>
                      <textarea
                        className="textarea"
                        style={{ minHeight: 80 }}
                        value={cDeep}
                        onChange={(e) => setCDeep(e.target.value)}
                      />
                    </div>
                    <div className="grid-2">
                      <div className="field">
                        <label>标签（逗号分隔）</label>
                        <input className="input" value={cTags} onChange={(e) => setCTags(e.target.value)} />
                      </div>
                      <div className="field">
                        <label>预判追问（每行一条）</label>
                        <textarea
                          className="textarea"
                          style={{ minHeight: 64 }}
                          value={cFollowUps}
                          onChange={(e) => setCFollowUps(e.target.value)}
                        />
                      </div>
                    </div>
                    <div className="row" style={{ justifyContent: "flex-end" }}>
                      <button type="button" className="btn btn-primary" onClick={() => void handleSaveCard()}>
                        保存卡片
                      </button>
                    </div>
                  </>
                ) : !selectedCard ? (
                  <div style={{ color: "var(--fg-muted)", fontSize: 13 }}>
                    点击左侧卡片查看三档口述版本、追问提示与原文引用证据。
                  </div>
                ) : (
                  <>
                    <div className="row-between">
                      <h3 style={{ margin: 0, fontSize: 16 }}>{selectedCard.title}</h3>
                      <div className="row" style={{ gap: 6 }}>
                        <span className="badge badge-success">{selectedCard.status}</span>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => openCardEditor(selectedCard)}
                        >
                          <Edit3 size={12} />
                          <span>编辑</span>
                        </button>
                      </div>
                    </div>
                    {selectedCard.question && (
                      <div style={{ fontSize: 13, color: "var(--fg-secondary)", fontWeight: 500 }}>
                        问：{selectedCard.question}
                      </div>
                    )}
                    {selectedCard.spokenAnswers && (
                      <div className="segmented" style={{ alignSelf: "flex-start" }}>
                        {(["quick", "standard", "deep"] as const).map((len) => (
                          <button
                            key={len}
                            type="button"
                            className={cardLengthPreview === len ? "active" : ""}
                            onClick={() => setCardLengthPreview(len)}
                          >
                            {len === "quick" ? "速答" : len === "deep" ? "深挖" : "标准"}
                          </button>
                        ))}
                      </div>
                    )}
                    <div style={{ whiteSpace: "pre-wrap", fontSize: 13.5, lineHeight: 1.65 }}>
                      {selectedCard.spokenAnswers?.[cardLengthPreview] || selectedCard.summary}
                    </div>
                    {selectedCard.followUps.length > 0 && (
                      <div className="card-subtle">
                        <div className="section-label">预测连环追问</div>
                        {selectedCard.followUps.map((f, i) => (
                          <div key={i} style={{ fontSize: 12.5, marginBottom: 4 }}>
                            {f}
                          </div>
                        ))}
                      </div>
                    )}
                    {selectedCard.quote && (
                      <div className="card-subtle" style={{ fontSize: 12, color: "var(--fg-muted)" }}>
                        <div className="section-label">
                          原文证据 {selectedCard.lineStart ? `L${selectedCard.lineStart}–L${selectedCard.lineEnd}` : ""}
                        </div>
                        <div style={{ whiteSpace: "pre-wrap" }}>{selectedCard.quote.slice(0, 420)}</div>
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>
        )}

        {tab === "sources" && (
          <div className="stack">
            <div className="card stack">
              <div style={{ fontWeight: 600 }}>直接粘贴文本材料</div>
              <div className="grid-2">
                <input
                  className="input"
                  value={pasteName}
                  onChange={(e) => setPasteName(e.target.value)}
                  placeholder="材料名称（如：分布式缓存复盘笔记）"
                />
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!pasteContent.trim()}
                  onClick={() => void handlePasteImport()}
                >
                  加密入库并建索引
                </button>
              </div>
              <textarea
                className="textarea"
                value={pasteContent}
                onChange={(e) => setPasteContent(e.target.value)}
                placeholder="粘贴项目文档、技术笔记或代码片段..."
              />
            </div>

            <div className="card stack" style={{ gap: 8 }}>
              {sources.map((src) => (
                <div
                  key={src.id}
                  className="row-between"
                  style={{
                    padding: "8px 10px",
                    borderRadius: 7,
                    border: "1px solid var(--border-subtle)",
                  }}
                >
                  <div>
                    <div style={{ fontWeight: 550, fontSize: 13 }}>{src.name}</div>
                    <div style={{ fontSize: 11.5, color: "var(--fg-muted)" }}>
                      {src.relationship} · {src.charCount ?? 0} 字符 · {src.updatedAt.slice(0, 10)}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={async () => {
                      await api.deletePersonalSource(src.id);
                      await load(activeProfileId);
                      onRefresh();
                      onNotify("已移除来源并清理关联索引");
                    }}
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              ))}
              {sources.length === 0 && (
                <div style={{ color: "var(--fg-muted)", fontSize: 13 }}>暂无已导入资料。</div>
              )}
            </div>
          </div>
        )}

        {tab === "profile" && (
          <div className="card stack">
            <div className="grid-2">
              <div className="field">
                <label>档案名称</label>
                <input className="input" value={profName} onChange={(e) => setProfName(e.target.value)} />
              </div>
              <div className="field">
                <label>目标岗位</label>
                <input
                  className="input"
                  value={profRole}
                  onChange={(e) => setProfRole(e.target.value)}
                  placeholder="如：后端研发工程师 / AI 算法工程师"
                />
              </div>
            </div>
            <div className="field">
              <label>个人背景摘要</label>
              <textarea
                className="textarea"
                value={profBg}
                onChange={(e) => setProfBg(e.target.value)}
              />
            </div>
            <div className="field">
              <label>用户明确确认的个人经历与职责边界（严防模型编造）</label>
              <textarea
                className="textarea"
                style={{ minHeight: 130 }}
                value={profExp}
                onChange={(e) => setProfExp(e.target.value)}
              />
            </div>
            <div className="row" style={{ justifyContent: "flex-end" }}>
              <button type="button" className="btn btn-primary" onClick={() => void handleSaveProfile()}>
                保存档案
              </button>
            </div>
          </div>
        )}

        {tab === "search" && (
          <div className="stack">
            <div className="row">
              <input
                className="input"
                value={searchQ}
                onChange={(e) => setSearchQ(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void handleSearch();
                }}
                placeholder="输入任意面试问题，实测原生 Rust BM25 检索速度与命中..."
              />
              <button type="button" className="btn btn-primary" onClick={() => void handleSearch()}>
                <Search size={14} />
                <span>检索</span>
              </button>
            </div>
            {searchMs !== null && (
              <div style={{ fontSize: 12, color: "var(--fg-muted)" }}>
                检索耗时：{searchMs} ms · 命中 {searchHits.length} 条片段
              </div>
            )}
            {searchHits.map((hit) => (
              <div key={hit.chunkId} className="card stack" style={{ gap: 6 }}>
                <div className="row-between">
                  <span style={{ fontWeight: 600 }}>{hit.title}</span>
                  <span className="badge">score {hit.score.toFixed(2)}</span>
                </div>
                <div style={{ fontSize: 12, color: "var(--fg-muted)" }}>{hit.documentName}</div>
                <div style={{ fontSize: 13, whiteSpace: "pre-wrap" }}>
                  {hit.content.slice(0, 360)}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
