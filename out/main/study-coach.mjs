import { authorizeRecordExport } from "./interview-export.mjs";
import { usablePersonalCards } from "./knowledge/personal-library.mjs";
import { PROJECT_NAMES, spokenAnswer } from "./knowledge/spoken-answer.mjs";

const TECH_TOKEN_RE = /\b(?:Python|Java|C\+\+|Golang|Go|Rust|TypeScript|JavaScript|SQL|MySQL|PostgreSQL|Redis|Kafka|Docker|Kubernetes|Linux|Git|PyTorch|TensorFlow|Transformer|Attention|LLM|Agent|RAG|BM25|Embedding|Rerank|LoRA|QLoRA|SFT|RLHF|PPO|DPO|GRPO|VLA|Diffusion|ROS|Isaac|USD|FastAPI|React|Electron|Node\.js|gRPC|WebSocket|TCP|HTTP|HTTPS|MVCC)\b|(?:大模型|多智能体|智能体|具身智能|强化学习|微调|向量检索|混合检索|知识库|分布式|高并发|缓存|微服务|数据结构|算法|操作系统|计算机网络|数据库|多模态|视频理解|异常检测|代码生成|提示词|上下文工程)/giu;

const FUNDAMENTAL_DRILLS = Object.freeze([
  { match: /Transformer|Attention|大模型|LLM|多模态/i, q: "Transformer 的 Self-Attention 为什么要除以根号 d_k？KV Cache 又是怎么省算力的？" },
  { match: /RAG|向量|检索|BM25|知识库|Embedding/i, q: "RAG 系统里为什么要做 BM25 加向量的混合检索？Rerank 精排解决什么痛点？" },
  { match: /Agent|智能体|多智能体|工具调用/i, q: "多智能体（Multi-Agent）协作时如何防止错误累积与幻觉放大？" },
  { match: /LoRA|SFT|微调|RLHF|PPO|DPO|GRPO|强化学习/i, q: "LoRA 微调的核心低秩分解原理是什么？相比全量微调有哪些取舍？" },
  { match: /Redis|缓存|高并发/i, q: "Redis 缓存穿透、缓存击穿和缓存雪崩分别怎么理解，工程上怎么防？" },
  { match: /MySQL|SQL|数据库|PostgreSQL|MVCC/i, q: "MySQL InnoDB 的 MVCC 是如何配合 ReadView 解决不可重复读的？" },
  { match: /Linux|操作系统|C\+\+|Python|Go|并发/i, q: "操作系统中进程、线程和协程的核心区别是什么？上下文切换开销差在哪里？" },
  { match: /TCP|HTTP|HTTPS|网络|WebSocket|gRPC/i, q: "TCP 三次握手与四次挥手的核心原因是什么？主动关闭方为什么要等 2MSL？" },
]);

export function extractKeyTerms(text, limit = 18) {
  const raw = String(text ?? "");
  const seen = new Map();
  for (const m of raw.matchAll(TECH_TOKEN_RE)) {
    const token = m[0].trim();
    const key = token.toLowerCase();
    if (!seen.has(key)) seen.set(key, token);
    if (seen.size >= limit) break;
  }
  return [...seen.values()];
}

export function buildStructuredStudyCues(card = {}) {
  const baseText = String(
    (card.spokenAnswers ? spokenAnswer(card, "standard") : "")
      || card.summary
      || "",
  ).trim();

  const sentences = baseText
    .split(/(?<=[。！？!?])\s*|\n+/u)
    .map((s) => s.trim())
    .filter(Boolean);

  const thesis = sentences[0] || card.title || "先用一句话点明核心目标与结论。";

  // Extract 3-4 concise memory anchor phrases
  const anchors = [];
  if (Array.isArray(card.tags)) {
    for (const tag of card.tags) {
      const clean = String(tag).trim();
      if (clean && clean.length <= 18 && !anchors.includes(clean)) anchors.push(clean);
      if (anchors.length >= 2) break;
    }
  }
  for (const s of sentences.slice(1)) {
    const firstClause = s.split(/[，,；;：:]/u)[0]?.trim() ?? "";
    if (firstClause.length >= 4 && firstClause.length <= 22 && !anchors.includes(firstClause)) {
      anchors.push(firstClause);
    }
    if (anchors.length >= 4) break;
  }
  if (!anchors.length && sentences.length > 1) {
    anchors.push(...sentences.slice(1, 4).map((s) => s.slice(0, 18)));
  }

  // Extract exact metrics / numbers & boundary reminders
  const metrics = [...new Set((baseText.match(/\d+(?:\.\d+)?%|\b\d+(?:\.\d+)?\s*(?:ms|s|倍|维|条|篇|轮|层|GB|MB|k|K)\b/gu) ?? []).slice(0, 6))];
  const boundaries = Array.isArray(card.uncertainties) ? card.uncertainties.slice(0, 2) : [];

  return {
    thesis,
    anchors: anchors.slice(0, 4),
    metrics,
    boundaries,
  };
}

export function analyzeJdReadiness({ cards = [], jdText = "" }) {
  const cleanJd = String(jdText ?? "").trim();
  if (!cleanJd) {
    throw new Error("请先粘贴目标岗位的职责或要求（JD）。");
  }
  const jdTerms = extractKeyTerms(cleanJd, 24);
  const matchedTerms = [];
  const uncoveredTerms = [];

  const corpusByCard = cards.map((card) => ({
    card,
    haystack: `${card.title ?? ""} ${card.question ?? ""} ${card.summary ?? ""} ${(card.tags ?? []).join(" ")} ${(card.aliases ?? []).join(" ")}`.toLowerCase(),
  }));

  for (const term of jdTerms) {
    const needle = term.toLowerCase();
    const hit = corpusByCard.some((entry) => entry.haystack.includes(needle));
    if (hit) matchedTerms.push(term);
    else uncoveredTerms.push(term);
  }

  // Score projects by term overlap with the JD
  const projectScores = new Map();
  const lowerJdTokens = jdTerms.map((t) => t.toLowerCase());
  for (const { card, haystack } of corpusByCard) {
    const proj = card.project || "other";
    if (proj === "profile") continue;
    let score = 0;
    for (const tok of lowerJdTokens) {
      if (haystack.includes(tok)) score += 2;
    }
    if (cleanJd.toLowerCase().includes(proj.toLowerCase())) score += 3;
    if (score > 0 || !lowerJdTokens.length) {
      const prev = projectScores.get(proj) ?? { project: proj, name: PROJECT_NAMES[proj] || proj, score: 0, sampleQuestions: [] };
      prev.score += Math.max(1, score);
      if (card.question && prev.sampleQuestions.length < 2 && !prev.sampleQuestions.includes(card.question)) {
        prev.sampleQuestions.push(card.question);
      }
      projectScores.set(proj, prev);
    }
  }

  const recommendedProjects = [...projectScores.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, 3);

  const projectDrills = recommendedProjects
    .flatMap((p) => p.sampleQuestions.map((q) => ({ kind: "项目深挖", label: p.name, question: q })))
    .slice(0, 3);

  const fundamentalDrills = FUNDAMENTAL_DRILLS
    .filter((item) => item.match.test(cleanJd))
    .slice(0, 3)
    .map((item) => ({ kind: "基础原理", label: "高频必考", question: item.q }));

  if (!fundamentalDrills.length) {
    fundamentalDrills.push(
      { kind: "基础原理", label: "通用必考", question: FUNDAMENTAL_DRILLS[0].q },
      { kind: "基础原理", label: "通用必考", question: FUNDAMENTAL_DRILLS[4].q },
    );
  }

  const coverageRatio = jdTerms.length ? Math.round((matchedTerms.length / jdTerms.length) * 100) : 100;

  return {
    coverageRatio,
    jdTermsCount: jdTerms.length,
    matchedTerms,
    uncoveredTerms,
    recommendedProjects,
    drills: [...projectDrills, ...fundamentalDrills],
  };
}

export function buildInterviewReviewDigest(record) {
  if (!record || typeof record !== "object") throw new Error("找不到对应的面试记录。");
  const mediaQuestions = (record.transcripts ?? [])
    .filter((t) => t.source === "media" && t.isFinal !== false && String(t.content ?? "").trim().length >= 4)
    .map((t) => String(t.content).trim());
  const manualQuestions = (record.answers ?? [])
    .filter((a) => a.role === "user" && String(a.content ?? "").trim())
    .map((a) => String(a.content).trim());
  const allQuestions = [...new Set([...mediaQuestions, ...manualQuestions])];

  const mySpokenCount = (record.transcripts ?? []).filter((t) => t.source === "mic" && t.isFinal !== false && String(t.content ?? "").trim()).length;
  const incompleteAttempts = (record.answerAttempts ?? [])
    .filter((a) => a.status !== "completed" && a.question)
    .map((a) => String(a.question).trim());

  const lines = [
    `【复盘摘要】${record.title || "未命名面试"}${record.company || record.jobRole ? `（${[record.company, record.jobRole].filter(Boolean).join(" · ")}）` : ""}`,
    `- 识别提问：${allQuestions.length} 个｜我的语音段落：${mySpokenCount} 段`,
  ];
  if (allQuestions.length) {
    lines.push("", "【本场核心问题清单】");
    allQuestions.slice(0, 12).forEach((q, idx) => {
      lines.push(`${idx + 1}. ${q}`);
    });
  }
  if (incompleteAttempts.length) {
    lines.push("", "【待重点补强 / 当场未完结问题】");
    [...new Set(incompleteAttempts)].slice(0, 6).forEach((q) => {
      lines.push(`- [ ] ${q}`);
    });
  }
  lines.push("", "【改进行动】", "- [ ] 核对上述问题是否已有三档口述卡，补充缺失细节与边界说明");

  return {
    questionCount: allQuestions.length,
    mySpokenCount,
    incompleteCount: incompleteAttempts.length,
    questions: allQuestions.slice(0, 15),
    markdown: lines.join("\n"),
  };
}

export function registerStudyCoachIpc({ ipcMain, BrowserWindow, store }) {
  ipcMain.removeHandler("study-coach:invoke");
  ipcMain.handle("study-coach:invoke", (event, action, input = {}) => {
    if (!authorizeRecordExport(event, BrowserWindow)) {
      throw new Error("当前页面无权调用备考分析助手。");
    }
    if (action === "jd-readiness") {
      const profileId = input.profileId ?? store.state.personalLibrary?.activeProfileId;
      const cards = profileId ? usablePersonalCards(store, profileId) : [];
      return analyzeJdReadiness({ cards, jdText: input.jdText });
    }
    if (action === "card-cues") {
      return buildStructuredStudyCues(input.card ?? {});
    }
    if (action === "review-digest") {
      const record = store.state.interviews.find((i) => i.id === input.interviewId && !i.deletedAt);
      return buildInterviewReviewDigest(record);
    }
    throw new Error("未知备考助手操作。");
  });
}
