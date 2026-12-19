import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import WebSocket from "ws";
import {
  isExplicitDeepDiveQuestion,
  isStandaloneFundamentalsQuestion,
  resolveConversationContext,
} from "../out/main/knowledge/conversation-context.mjs";
import { writeFileAtomic } from "../out/main/atomic-file.mjs";
import { InterviewBudgetStore } from "../out/main/interview-budget.mjs";
import { selectGroundedProjectAnswer } from "../out/main/knowledge/grounded-project-answer.mjs";
import { KnowledgeIndex } from "../out/main/knowledge/knowledge-index.mjs";
import { createPersonalLibrary } from "../out/main/knowledge/personal-library.mjs";
import {
  buildVerifiedAnswerCard,
  buildVerifiedPersonalResponse,
  collectDeliveredAssistantTexts,
} from "../out/main/knowledge/realtime-answer-card.mjs";
import { ReplicaDataStore } from "../out/main/local-api/data-store.mjs";
import { startReplicaApiServer } from "../out/main/local-api/server.mjs";
import {
  createFollowUpHotCache,
  resolveEffectiveTurnAnswerLength,
  shouldEnableDeepDiveContinuation,
} from "../out/main/speculative-engine.mjs";

const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

function createControllableAsrService() {
  const channels = new Map();
  return {
    service: {
      createSession(callbacks = {}, options = {}) {
        const channel = options.channel === "left" ? "left" : "right";
        channels.set(channel, callbacks);
        queueMicrotask(() => callbacks.onStatus?.("ready", { attempt: 0, channel, model: "mock-asr", manualOnly: false }));
        return { channel, pushStereoPcm() {}, close() {} };
      },
    },
    emitRight(itemId, text, isFinal = false) {
      channels.get("right")?.onTranscript?.({ itemId, text, isFinal, audioStartMs: 0, audioEndMs: 400 });
    },
  };
}

async function jsonRequest(url, { method = "GET", headers = {}, body } = {}) {
  const res = await fetch(url, {
    method,
    headers: {
      authorization: "Bearer test",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const parsed = await res.json();
  assert.equal(res.status, 200, `${url}: ${JSON.stringify(parsed)}`);
  return parsed;
}

async function openRealtime(api, interviewId, ticketResponse) {
  const socket = new WebSocket(
    `ws://${api.host}:${api.port}/realtime/${interviewId}?ticket=${encodeURIComponent(ticketResponse.ticket)}`,
    { headers: { origin: "cheater://localhost" } },
  );
  const all = [];
  const waiters = new Set();
  socket.on("message", (raw, isBinary) => {
    if (isBinary) return;
    const frame = JSON.parse(raw.toString("utf8"));
    all.push(frame);
    for (const waiter of [...waiters]) {
      if (frame.type === waiter.type && waiter.predicate(frame)) {
        clearTimeout(waiter.timer);
        waiters.delete(waiter);
        waiter.resolve(frame);
      }
    }
  });
  await once(socket, "open");
  return {
    socket,
    send(type, payload) {
      socket.send(JSON.stringify({ identity: ticketResponse.reservation, type, payload }));
    },
    frames: {
      all,
      waitFor(type, predicate = () => true, timeoutMs = 4_000) {
        const hit = all.find((f) => f.type === type && predicate(f));
        if (hit) return Promise.resolve(hit);
        return new Promise((resolvePromise, rejectPromise) => {
          const waiter = { type, predicate, resolve: resolvePromise, timer: null };
          waiter.timer = setTimeout(() => {
            waiters.delete(waiter);
            rejectPromise(new Error(`Timed out waiting for ${type}; seen: ${all.map((f) => f.type).join(", ")}`));
          }, timeoutMs);
          waiters.add(waiter);
        });
      },
    },
  };
}

async function closeSocket(socket) {
  if (!socket || socket.readyState === WebSocket.CLOSED) return;
  const closed = once(socket, "close").catch(() => undefined);
  socket.close();
  await closed;
}

test("CheaterComputeVerifiedRemainder prevents 6-line truncation on deep cards, preserves code blocks, and suppresses streaming duplication", async () => {
  const renderer = await readFile(new URL("../out/renderer/assets/index-D53zCVi_.js", import.meta.url), "utf8");
  const linesFnStart = renderer.indexOf("function CheaterVerifiedLeadLines(");
  const linesFnEnd = renderer.indexOf("function CheaterVerifiedLeadCard(");
  const stripFnStart = renderer.indexOf("function CheaterStripVerifiedLeadDelta(");
  const stripFnEnd = renderer.indexOf("function vVr(");
  const bvrFnStart = renderer.indexOf("function bVr(");
  const bvrFnEnd = renderer.indexOf("function xVr(");
  const tvrFnStart = renderer.indexOf("function TVr(");
  const tvrFnEnd = renderer.indexOf("function EVr(");
  const remFnStart = renderer.indexOf("function CheaterComputeVerifiedRemainder(");
  const remFnEnd = renderer.indexOf("function NVr(");
  assert.ok(linesFnStart >= 0 && linesFnEnd > linesFnStart);
  assert.ok(stripFnStart >= 0 && stripFnEnd > stripFnStart);
  assert.ok(bvrFnStart >= 0 && bvrFnEnd > bvrFnStart);
  assert.ok(tvrFnStart >= 0 && tvrFnEnd > tvrFnStart);
  assert.ok(remFnStart >= 0 && remFnEnd > remFnStart);

  const {
    CheaterVerifiedLeadLines,
    CheaterStripVerifiedLeadDelta,
    CheaterComputeVerifiedRemainder,
    TVr,
    bVr,
  } = Function(`
    const sVr = (err) => ({ code: "answer_failed", debugMessage: String(err ?? "") });
    const cVr = () => {};
    ${renderer.slice(linesFnStart, linesFnEnd)}
    ${renderer.slice(stripFnStart, stripFnEnd)}
    ${renderer.slice(bvrFnStart, bvrFnEnd)}
    ${renderer.slice(tvrFnStart, tvrFnEnd)}
    ${renderer.slice(remFnStart, remFnEnd)}
    return { CheaterVerifiedLeadLines, CheaterStripVerifiedLeadDelta, CheaterComputeVerifiedRemainder, TVr, bVr };
  `)();

  // 1. 10-sentence `deep` spoken answer: sentences 1..6 appear in CheaterVerifiedLeadCard, sentences 7..10 MUST stay in remainder!
  const sentences = Array.from({ length: 10 }, (_, idx) => `这是第${idx + 1}句深挖实现细节与边界说明。`);
  const deepFull = sentences.join("");
  const leadLines = CheaterVerifiedLeadLines(deepFull);
  assert.equal(leadLines.length, 6);

  // During streaming of first 3 sentences (inside lead card), remainder is empty (0 duplicate text on screen!)
  assert.equal(
    CheaterComputeVerifiedRemainder(sentences.slice(0, 3).join(""), { text: deepFull, answerLength: "deep" }),
    "",
  );
  // Once streaming passes sentence 6 and finishes, sentences 7..10 are preserved completely!
  const deepRemainder = CheaterComputeVerifiedRemainder(deepFull, { text: deepFull, answerLength: "deep" });
  assert.equal(deepRemainder, sentences.slice(6).join(""));

  // 2. Algorithm card with spoken prose + fenced Python code:
  //    - CheaterVerifiedLeadLines MUST NOT leak ```python or code lines into bullet lead card!
  //    - Single-delta CheaterStripVerifiedLeadDelta + CheaterComputeVerifiedRemainder MUST preserve fenced code!
  const algoCardText = [
    "先用哈希表记录已遍历元素下标，单次扫描即可在 O(n) 时间内完成配对查找。",
    "边界上需要注意重复元素不能复用同一个下标，先查表再写入即可自然规避。",
    "```python\ndef two_sum(nums, target):\n    seen = {}\n    for i, x in enumerate(nums):\n        if target - x in seen:\n            return [seen[target - x], i]\n        seen[x] = i\n```",
  ].join("\n\n");
  const algoLeadLines = CheaterVerifiedLeadLines(algoCardText);
  assert.equal(algoLeadLines.length, 2);
  assert.equal(algoLeadLines.some((l) => l.includes("```") || l.includes("def two_sum")), false);
  const algoSingleDelta = CheaterStripVerifiedLeadDelta(algoCardText, algoCardText);
  const algoRemainder = CheaterComputeVerifiedRemainder(algoSingleDelta, { text: algoCardText, answerLength: "deep" });
  assert.match(algoRemainder, /^```python/);
  assert.match(algoRemainder, /def two_sum/);

  // Single-delta emission of 10-sentence deep card (e.g. streamLead) MUST preserve sentences 7..10!
  const singleDeltaStripped = CheaterStripVerifiedLeadDelta(`${deepFull}\n\n`, deepFull);
  assert.equal(
    CheaterComputeVerifiedRemainder(singleDeltaStripped, { text: deepFull, answerLength: "deep" }).trim(),
    sentences.slice(6).join(""),
  );

  // 3. Short 3-sentence quick/standard card: 0 duplicate remainder
  const shortCard = sentences.slice(0, 3).join("");
  assert.equal(CheaterComputeVerifiedRemainder(shortCard, { text: shortCard, answerLength: "quick" }), "");

  // 4. Distinct Qwen append after stripped streamLead remains intact
  assert.equal(
    CheaterComputeVerifiedRemainder("补充线上压测吞吐与降级折中分析。", { text: shortCard, answerLength: "standard" }),
    "补充线上压测吞吐与降级折中分析。",
  );

  // 5. Boundary & edge cases: empty inputs, regex metacharacters, 8-paragraph deep card, pure code block
  assert.equal(CheaterComputeVerifiedRemainder("", { text: deepFull, answerLength: "deep" }), "");
  assert.equal(CheaterComputeVerifiedRemainder("   ", { text: deepFull, answerLength: "deep" }), "");
  assert.equal(CheaterComputeVerifiedRemainder("独立正文", null), "独立正文");
  assert.equal(CheaterComputeVerifiedRemainder("独立正文", { text: "" }), "独立正文");
  const metaSentences = Array.from(
    { length: 8 },
    (_, idx) => `步骤${idx + 1}处理 C++ 复杂度 O(n log n) 与状态转移 dp[i][j] = dp[i-1][j] + $cost(${idx})。`,
  );
  const metaFull = metaSentences.join("");
  assert.equal(
    CheaterComputeVerifiedRemainder(metaFull, { text: metaFull, answerLength: "deep" }),
    metaSentences.slice(6).join(""),
  );
  const eightParas = Array.from({ length: 8 }, (_, idx) => `第${idx + 1}段深挖要点说明`).join("\n\n");
  assert.equal(
    CheaterComputeVerifiedRemainder(eightParas, { text: eightParas, answerLength: "deep" }),
    "第7段深挖要点说明\n\n第8段深挖要点说明",
  );
  const pureCode = "```cpp\nint solve(vector<int>& a) { return (int)a.size(); }\n```";
  assert.deepEqual(CheaterVerifiedLeadLines(pureCode), []);
  assert.equal(CheaterComputeVerifiedRemainder(pureCode, { text: pureCode, answerLength: "deep" }), pureCode);

  // 6. TVr tracks alreadyDeepened only when same question was deep-dived (not on follow-up chips), and bVr syncs delivered answerLength
  let storeState = {
    currentRequestId: "req-1",
    currentAssistantMessageId: "asst-1",
    status: "streaming",
    messages: [
      { id: "usr-1", role: "user", content: "讲讲 NebulaFlow 隔离机制？", timestamp: 10 },
      { id: "asst-1", role: "assistant", questionText: "讲讲 NebulaFlow 隔离机制？", content: "标准档回答", usedAnswerLength: "standard", timestamp: 20 },
    ],
  };
  bVr((updater) => { storeState = { ...storeState, ...updater(storeState) }; }, "req-1", "completed", null, ["追问A"], "deep");
  assert.equal(storeState.messages.find((m) => m.id === "asst-1")?.usedAnswerLength, "deep");

  const projBefore = TVr({
    status: "idle",
    currentAssistantMessageId: null,
    messages: [
      { id: "usr-1", role: "user", content: "讲讲隔离？", timestamp: 10 },
      { id: "asst-1", role: "assistant", questionText: "讲讲隔离？", content: "标准回答", usedAnswerLength: "standard", timestamp: 20 },
      { id: "usr-2", role: "user", parentMessageId: "asst-1", content: "另一个不同追问？", timestamp: 30 },
      { id: "asst-2", role: "assistant", questionText: "另一个不同追问？", content: "追问回答", usedAnswerLength: "standard", timestamp: 40 },
    ],
  });
  assert.equal(projBefore.find((it) => it.message.id === "asst-1")?.alreadyDeepened, false);

  const projAfterDeep = TVr({
    status: "idle",
    currentAssistantMessageId: null,
    messages: [
      ...projBefore.map((it) => it.message),
      { id: "usr-3", role: "user", parentMessageId: "asst-1", content: "讲讲隔离？", timestamp: 50 },
      { id: "asst-3", role: "assistant", questionText: "讲讲隔离？", content: "深挖回答", usedAnswerLength: "deep", timestamp: 60 },
    ],
  });
  assert.equal(projAfterDeep.find((it) => it.message.id === "asst-1")?.alreadyDeepened, true);

  // 7. Renderer exposes one-click `继续深挖` footer button
  const nvrSource = renderer.slice(remFnEnd, renderer.indexOf("function PVr("));
  assert.match(nvrSource, /data-cheater-deep-dive-btn/);
  assert.match(nvrSource, /继续深挖/);
});

test("multi-turn project deep-dive retains scope across unnamed intros, paper tables, ablations, and Bagu keywords while dropping on topic resets", () => {
  const catalog = ["profile", "prismvision", "atlaskv"];

  // 1. Unnamed representative project intro where assistant names PrismVision -> Turn 2 deep-dive retains PrismVision!
  const afterUnnamedIntro = {
    answers: [
      { role: "user", content: "介绍一下你简历里最有代表性的一个项目。" },
      {
        role: "assistant",
        content: "我最有代表性的项目是 PrismVision，主要用双通路时空门控与离线先验规则库在低算力下做异常片段筛选。",
      },
    ],
  };

  for (const deepDiveQ of [
    "刚才你说的离线先验规则库为什么还能叫检索增强（RAG）？",
    "第 11 页正文 3.84 与表 5 的 39.00 FPS 差异是怎么回事？",
    "你在第二作者身份下独立负责的模块与合作模块的边界具体怎么划分？",
    "当时踩过最大的坑是什么？怎么解决的？",
    "做过消融实验吗？不加先验规则库指标会掉多少？",
    "这块能再深挖一下具体底层是怎么实现的吗？",
  ]) {
    assert.equal(isStandaloneFundamentalsQuestion(deepDiveQ), false, `Must not hijack as Bagu: ${deepDiveQ}`);
    const ctx = resolveConversationContext(deepDiveQ, afterUnnamedIntro, catalog);
    assert.deepEqual(ctx.projects, ["prismvision"], `Expected prismvision scope for: ${deepDiveQ}`);
    assert.equal(ctx.generalKnowledge, false);
  }

  // 2. Explicit topic switch, multi-clause textbook definitions, and standalone Bagu surveys cleanly drop project scope!
  for (const baguSwitchQ of [
    "那换个基础题，讲讲 Redis 的 RDB 和 AOF 混合持久化怎么配合？",
    "什么是幂等性？",
    "如何设计一个缓存？",
    "那 TCP 四次挥手为什么要等 2MSL 的 TIME_WAIT？",
    "什么是 AI Agent？它的本质是什么，和直接调用传统大模型（LLM）的核心区别在哪？",
    "请完整串讲一下生产级 RAG（检索增强生成）系统的离线索引构建链路与在线检索生成全流程？",
    "请深入讲讲 MySQL InnoDB 的 MVCC 实现原理？ReadView 包含哪四个核心字段？",
    "生产落地上，为什么很多一线团队放弃重型 Agent 框架而选择自己手写轻量级 Agent Loop？手写与用框架怎么权衡？",
  ]) {
    const ctx = resolveConversationContext(baguSwitchQ, afterUnnamedIntro, catalog);
    assert.deepEqual(ctx.projects, [], `Expected empty project scope on standalone Bagu: ${baguSwitchQ}`);
    assert.equal(ctx.generalKnowledge, true);
  }

  // 2B. Project-specific code symbols in active project cards retain project scope even alongside technical terms
  const syntheticCards = [
    {
      project: "prismvision",
      title: "帧预处理与乐观游标",
      question: "PrismVision 帧缩放与游标状态机怎么实现？",
      followUps: ["乐观锁 expected_version 在并发写入里防的是什么冲突？"],
      answer: "使用 ResizeImagesWithPadFn 等比缩放并在 TERMINAL_FAILED 后支持状态恢复。",
    },
  ];
  for (const symbolFollowUp of [
    "图像缩放为什么要用 ResizeImagesWithPadFn 而不是直接拉伸变形？",
    "乐观锁 expected_version 在并发写入里防的是什么冲突？",
    "状态变成 TERMINAL_FAILED 之后怎么恢复重跑？",
  ]) {
    const ctx = resolveConversationContext(symbolFollowUp, afterUnnamedIntro, catalog, { projectCards: syntheticCards });
    assert.deepEqual(ctx.projects, ["prismvision"], `Expected prismvision via projectCards for: ${symbolFollowUp}`);
    assert.equal(ctx.generalKnowledge, false);
  }

  // 3. Explicit oral deep-dive auto-escalates `standard` -> `deep` while preserving explicit `quick`
  assert.equal(isExplicitDeepDiveQuestion("能再深挖一下具体底层是怎么实现的吗？"), true);
  assert.equal(resolveEffectiveTurnAnswerLength("standard", "能再深挖一下具体底层是怎么实现的吗？"), "deep");
  assert.equal(resolveEffectiveTurnAnswerLength("quick", "能再深挖一下具体底层是怎么实现的吗？"), "quick");
  assert.equal(resolveEffectiveTurnAnswerLength("standard", "简单介绍一下这个模块。"), "standard");
});

test("direct sibling scan resolves deep-dive follow-up cards in 0ms without 3-chunk crowding and enforces multi-tier deep length guard", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cb-deep-sibling-scan-"));
  try {
    let llmCalls = 0;
    const aiService = {
      getRuntimeConfig: () => ({ autoAnswerCooldownMs: 80 }),
      async complete() {
        llmCalls += 1;
        return "这是针对未建卡追问在快速档下预合成的一句简短回答。";
      },
    };
    const store = await new ReplicaDataStore(join(dir, "data")).initialize();
    const knowledgeIndex = await new KnowledgeIndex({
      filePath: join(dir, "data", "knowledge-index.json"),
      aiService,
    }).initialize();
    const lib = createPersonalLibrary({ store, knowledgeIndex, aiService });
    await lib.initialize();
    const profile = await lib.dispatch("save-profile", { name: "深挖热槽直扫档案" });

    // Create 12 distractor cards sharing generic project keywords so BM25 top-8 chunks would otherwise crowd out sibling cards
    const distractorLines = Array.from(
      { length: 12 },
      (_, i) => `PrismVision 子模块 ${i + 1} 处理多路视频帧特征缓存与离线规则批处理流水线调度。`,
    );
    const overviewFact = "PrismVision 通过双专家门控筛选歧义视频片段，并结合离线先验规则库在低算力下输出帧级异常评分。";
    const ownerFact = "在 PrismVision 中，作为第二作者我独立负责离线先验规则库构建与双专家接口对齐；前端采集由合作者完成。";
    const ragFact = "虽然在线阶段不查向量库，但离线从外部语料抽取结构化三元组先验注入上下文，本质属于离线知识检索增强。";
    const fpsFact = "正文 3.84 秒是整段长视频端到端平均耗时，折算成吞吐帧率恰好对应表 5 中的 39.00 FPS，两者口径一致并不矛盾。";
    const fullSource = [overviewFact, ownerFact, ragFact, fpsFact, ...distractorLines].join("\n");

    const cards = [
      {
        id: "pv-01",
        project: "prismvision",
        title: "项目全景介绍",
        question: "请用一分钟介绍一下 PrismVision 项目解决什么痛点？",
        followUps: [
          "你在第二作者身份下独立负责的模块与合作模块的边界具体怎么划分？",
          "为什么离线固定注入先验规则还能叫检索增强（RAG）？",
          "第 11 页正文 3.84 与表 5 的 39.00 FPS 差异是怎么回事？",
        ],
        contributionStatus: "resume_stated",
        answer: overviewFact,
        spokenAnswers: { quick: overviewFact, standard: overviewFact, deep: overviewFact },
        evidence: [{ sourceKey: "resume-pv.md", startLine: 1, endLine: 1, quote: overviewFact }],
      },
      {
        id: "pv-02",
        project: "prismvision",
        title: "第二作者个人贡献边界",
        question: "你在 PrismVision 项目里具体负责了什么，作为第二作者的个人贡献边界是怎样的？",
        aliases: ["第二作者共同贡献与个人分工怎么解释"],
        contributionStatus: "resume_stated",
        answer: ownerFact,
        spokenAnswers: { quick: ownerFact, standard: ownerFact, deep: `${ownerFact}深挖补充接口契约与联调细节。` },
        evidence: [{ sourceKey: "resume-pv.md", startLine: 2, endLine: 2, quote: ownerFact }],
      },
      {
        id: "pv-11",
        project: "prismvision",
        title: "离线固定规则与检索增强辨析",
        question: "在线推理没有向量库检索，而是把离线规则注入 Prompt，为什么叫检索增强（RAG）？",
        aliases: ["没有在线向量检索为什么叫RAG", "固定规则注入与手写Prompt的区别"],
        contributionStatus: "technical_only",
        answer: ragFact,
        spokenAnswers: { quick: ragFact, standard: ragFact, deep: `${ragFact}深挖补充消融实验与规则去重机制。` },
        evidence: [{ sourceKey: "resume-pv.md", startLine: 3, endLine: 3, quote: ragFact }],
      },
      {
        id: "pv-33",
        project: "prismvision",
        title: "耗时与吞吐帧率口径核对",
        question: "第 11 页正文写的 3.84 与表 5 的 39.00 FPS 看似不一致怎么回应？",
        aliases: ["第11页正文3.84与表5的39.00冲突解释", "FPS到底是3.84还是39.00"],
        contributionStatus: "technical_only",
        answer: fpsFact,
        spokenAnswers: { quick: fpsFact, standard: fpsFact, deep: `${fpsFact}深挖补充不同视频长度下的批处理耗时拆解。` },
        evidence: [{ sourceKey: "resume-pv.md", startLine: 4, endLine: 4, quote: fpsFact }],
      },
      ...distractorLines.map((line, i) => ({
        id: `pv-dist-${i + 1}`,
        project: "prismvision",
        title: `离线流水线子模块 ${i + 1}`,
        question: `PrismVision 离线规则视频流水线子模块 ${i + 1} 怎么工作？`,
        contributionStatus: "technical_only",
        answer: line,
        spokenAnswers: { quick: line, standard: line, deep: line },
        evidence: [{ sourceKey: "resume-pv.md", startLine: 5 + i, endLine: 5 + i, quote: line }],
      })),
    ];

    await lib.dispatch("import-curated", {
      profileId: profile.id,
      package: {
        version: 1,
        packageId: "synthetic-prismvision-deep",
        sources: [{ key: "resume-pv.md", name: "个人简历与论文核对稿", relationship: "mine", content: fullSource }],
        cards,
      },
    });

    const hotCache = createFollowUpHotCache({
      store,
      aiService,
      knowledgeIndex,
      retrieveInterviewKnowledge: async () => ({
        citations: [],
        conversationContext: { projects: ["prismvision"] },
      }),
      buildRealtimeMessages: () => [{ role: "user", content: "follow-up" }],
    });
    const pv01 = store.state.personalLibrary.cards.find((c) => c.externalId === "pv-01");
    const interview = { id: "iv-pv", personalProfileId: profile.id, answers: [] };

    hotCache.stageTurnFollowUps({
      followUps: pv01.followUps,
      parentProject: "prismvision",
      interview,
      sourceDocumentIds: [pv01.documentId],
      sourceAnswerTexts: [overviewFact],
    });

    const stats = hotCache.getStats();
    assert.equal(stats.readySlots, 3, "All 3 sibling deep-dive cards must resolve instantaneously in 0ms");
    assert.equal(llmCalls, 0);

    // Multi-tier spoken card serves distinct `deep` variant when queried in `deep` mode!
    const deepHit = hotCache.matchUtterance("第 11 页 3.84 和 39.00 FPS 怎么回事", {
      answerLength: "deep",
      interview,
    });
    assert.ok(deepHit);
    assert.match(deepHit.text, /深挖补充不同视频长度下的批处理耗时拆解/);

    // Unmapped follow-up warmed at `quick` must NOT masquerade as a `deep` answer when user switches to `deep`!
    hotCache.stageTurnFollowUps({
      followUps: ["极端暗光噪声下门控阈值漂移怎么在线自校准？"],
      parentProject: "prismvision",
      interview,
      sourceDocumentIds: [pv01.documentId],
      sourceAnswerTexts: [overviewFact],
    });
    assert.equal(hotCache.getStats().readySlots, 0);
    await hotCache.warmOnCandidateSpeech({ interview, answerLength: "quick" });
    assert.ok(hotCache.matchUtterance("暗光噪声门控阈值漂移怎么自校准", { answerLength: "quick", interview }));
    assert.equal(
      hotCache.matchUtterance("暗光噪声门控阈值漂移怎么自校准", { answerLength: "deep", interview }),
      null,
      "Shallow quick-warmed LLM blurb must not masquerade as a deep answer",
    );

    await lib.close();
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("live WebSocket one-click 继续深挖 upgrades standard -> unspoken deep in 0 LLM calls and prevents verbatim parrot on repeated deep-dives", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cb-ws-deep-drill-"));
  const controlledAsr = createControllableAsrService();
  const llmPrompts = [];

  const aiService = {
    getRuntimeConfig: () => ({ interviewerOnlyAudio: true, autoAnswerCooldownMs: 80 }),
    async complete(req) {
      const sys = req.messages.find((m) => m.role === "system")?.content ?? "";
      const usr = req.messages.at(-1)?.content ?? "";
      llmPrompts.push({ sys, usr });
      const reply = "针对刚才已讲过的舱壁隔离底座，再往深拆一层：熔断半开探测采用指数退避单请求探针，连续三次命中才摘除隔离标签。";
      req.onDelta?.(reply);
      return reply;
    },
  };

  const store = await new ReplicaDataStore(join(dir, "data")).initialize();
  const knowledgeIndex = await new KnowledgeIndex({
    filePath: join(dir, "data", "knowledge-index.json"),
    aiService,
  }).initialize();
  const lib = createPersonalLibrary({ store, knowledgeIndex, aiService });
  await lib.initialize();
  const profile = await lib.dispatch("save-profile", { name: "深挖防复读档案" });

  const stdText = "NebulaFlow 在下游工具超时 400ms 时触发舱壁隔离并回退本地缓存。";
  const deepText = `${stdText}底层通过环形滑动窗口统计失败率，隔离期间将状态快照写入持久化游标防止任务丢帧，并在下游恢复后按幂等序号补发。`;

  await lib.dispatch("import-curated", {
    profileId: profile.id,
    package: {
      version: 1,
      packageId: "synthetic-nebulaflow-deep-drill",
      sources: [{ key: "resume-nf.md", name: "个人简历项目文档", relationship: "mine", content: deepText }],
      cards: [
        {
          id: "nf-deep-1",
          project: "nebulaflow",
          title: "超时舱壁隔离",
          question: "NebulaFlow 下游节点超时怎么做隔离降级？",
          aliases: ["讲讲 NebulaFlow 的超时舱壁隔离机制"],
          contributionStatus: "resume_stated",
          answer: deepText,
          spokenAnswers: {
            quick: "下游超时 400ms 自动触发舱壁隔离与本地缓存回退。",
            standard: stdText,
            deep: deepText,
          },
          evidence: [{ sourceKey: "resume-nf.md", startLine: 1, endLine: 1, quote: deepText }],
        },
      ],
    },
  });

  const api = await startReplicaApiServer({
    port: 0,
    authToken: "test",
    store,
    knowledgeIndex,
    aiService,
    asrService: controlledAsr.service,
  });
  const base = `http://${api.host}:${api.port}`;
  const clientSessionId = randomUUID();
  const created = await jsonRequest(`${base}/api/interviews`, {
    method: "POST",
    headers: { "idempotency-key": clientSessionId },
    body: { personalProfileId: profile.id, fallbackLanguage: "zh-CN" },
  });
  const ticket = await jsonRequest(`${base}/api/realtime/${created.interview.id}/ws-ticket`, {
    method: "POST",
    body: { clientSessionId, connectionId: randomUUID() },
  });
  const conn = await openRealtime(api, created.interview.id, ticket);
  t.after(async () => {
    await closeSocket(conn.socket);
    await api.close();
    await lib.close();
    await sleep(25);
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  await conn.frames.waitFor("connection_ready");
  conn.send("answer_settings", { automationMode: "auto", answerLength: "standard" });

  // Turn 1: Standard mode -> delivers `stdText` in 0 LLM calls
  controlledAsr.emitRight("turn-dd-1", "讲讲 NebulaFlow 的超时舱壁隔离机制？", true);
  const f1 = await conn.frames.waitFor("answer_finish", (f) => f.payload.status === "completed");
  assert.equal(f1.payload.answerLength, "standard");
  assert.equal(llmPrompts.length, 0);
  const iv = store.state.interviews.find((i) => i.id === created.interview.id);
  const turn1AssistantId = iv.answers.at(-1)?.id;
  assert.equal(iv.answers.at(-1)?.content, stdText);
  assert.deepEqual(iv.answers.at(-1)?.projects, ["nebulaflow"]);

  // Intervening standalone Bagu turn drops project scope (`projects: undefined`)
  const baguReqId = randomUUID();
  conn.send("answer_trigger", {
    requestId: baguReqId,
    text: "什么是幂等性？",
    useLatestMediaTranscript: false,
    includeScreenshot: false,
    answerLength: "quick",
  });
  await conn.frames.waitFor("answer_finish", (f) => f.payload.requestId === baguReqId && f.payload.status === "completed");
  const llmAfterBagu = llmPrompts.length;

  // Turn 2: Candidate clicks `继续深挖` (`answerLength: "deep"`, `parentMessageId: turn1AssistantId`)
  // EVEN with an unnamed question text after an intervening Bagu turn -> recovers `nebulaflow` via `parentMessageId`
  // and upgrades to unspoken `deepText` in 0ms with 0 extra LLM calls!
  const drillReqId = randomUUID();
  conn.send("answer_trigger", {
    requestId: drillReqId,
    parentMessageId: turn1AssistantId,
    text: "下游节点超时怎么做隔离降级？",
    useLatestMediaTranscript: false,
    includeScreenshot: false,
    answerLength: "deep",
  });
  const drillFinish = await conn.frames.waitFor("answer_finish", (f) => f.payload.requestId === drillReqId && f.payload.status === "completed");
  assert.equal(drillFinish.payload.answerLength, "deep");
  assert.equal(llmPrompts.length, llmAfterBagu, "Upgrading standard -> unspoken deep card variant must take 0 extra LLM calls");
  assert.equal(iv.answers.at(-1)?.content, deepText);
  assert.deepEqual(iv.answers.at(-1)?.projects, ["nebulaflow"]);

  // Turn 3: Interviewer drills down AGAIN on the same card after `deepText` was ALREADY delivered ->
  // `buildVerifiedAnswerCard` / `buildVerifiedPersonalResponse` with REAL populated citations MUST NOT parrot `deepText` verbatim!
  const realFastRetrieval = knowledgeIndex.searchFast(
    "nebulaflow 讲讲 NebulaFlow 的超时舱壁隔离机制？",
    [profile.knowledgeBaseId],
    8,
    { project: "nebulaflow" },
  );
  assert.ok(realFastRetrieval.citations.length > 0, "Real citations must be populated to test anti-parrot guard");
  assert.ok(
    buildVerifiedPersonalResponse({
      question: "讲讲 NebulaFlow 的超时舱壁隔离机制？",
      retrieval: { ...realFastRetrieval, conversationContext: { projects: ["nebulaflow"] } },
      answerLength: "deep",
      deliveredAnswers: null,
    }),
    "Without deliveredAnswers, real citation resolves verified personal response",
  );
  const delivered = collectDeliveredAssistantTexts(iv);
  assert.equal(
    buildVerifiedAnswerCard({
      question: "讲讲 NebulaFlow 的超时舱壁隔离机制？",
      retrieval: { ...realFastRetrieval, conversationContext: { projects: ["nebulaflow"] } },
      answerLength: "deep",
      deliveredAnswers: delivered,
    }),
    null,
  );
  assert.equal(
    buildVerifiedPersonalResponse({
      question: "讲讲 NebulaFlow 的超时舱壁隔离机制？",
      retrieval: { ...realFastRetrieval, conversationContext: { projects: ["nebulaflow"] } },
      answerLength: "deep",
      deliveredAnswers: delivered,
    }),
    null,
  );

  const furtherReqId = randomUUID();
  conn.send("answer_trigger", {
    requestId: furtherReqId,
    text: "讲讲 NebulaFlow 的超时舱壁隔离机制？",
    useLatestMediaTranscript: false,
    includeScreenshot: false,
    answerLength: "deep",
  });
  await conn.frames.waitFor("answer_finish", (f) => f.payload.requestId === furtherReqId && f.payload.status === "completed");
  assert.equal(llmPrompts.length, llmAfterBagu + 1, "Once deep variant was already spoken, further deep-dive must synthesize non-repetitive continuation");
  assert.match(llmPrompts.at(-1).sys, /连续深挖推进规则/);
  assert.notEqual(iv.answers.at(-1)?.content, deepText);
  assert.match(iv.answers.at(-1)?.content ?? "", /熔断半开探测/);
});

test("multi-project comparison and multi-part follow-up after exhausting Project A preserve comparison and never emit false unconfirmed error", async () => {
  const nfText = "NebulaFlow 在下游超时 400ms 时触发舱壁隔离并写入环形游标快照。";
  const akvText = "AtlasKV 通过 Raft 多数派日志复制与 ReadIndex 保证线性一致性读。";
  const makeCitation = (docId, project, question, answer) => ({
    sourceType: "personal-card",
    documentId: docId,
    documentName: `${project} · 核心机制`,
    evidenceId: `${docId}:1`,
    personalRevision: `rev-${docId}`,
    snippet: answer,
    score: 0.9,
    semanticScore: 0.86,
    aliasSemanticScore: 0.86,
    curatedAnswer: {
      version: 1,
      directAnswer: true,
      origin: "codex_curated_with_sources",
      evidenceVerified: true,
      revision: `rev-${docId}`,
      status: "confirmed",
      kind: "technical",
      contributionStatus: "resume_stated",
      project,
      question,
      answer,
      spokenAnswers: { quick: answer, standard: answer, deep: answer },
    },
  });

  const citations = [
    makeCitation("doc-nf", "nebulaflow", "NebulaFlow 下游节点超时怎么做隔离降级？", nfText),
    makeCitation("doc-akv", "atlaskv", "AtlasKV 的读写一致性怎么保证？", akvText),
  ];
  const deliveredAfterTurn1 = new Set([nfText]);

  // 1. Single-query 2-project comparison after Project A (`nebulaflow`) was already exhausted in Turn 1:
  //    MUST pair Project A + Project B rather than dropping Project A!
  const comparisonAi = {
    async complete() {
      return JSON.stringify({
        selections: [
          { card: 0, sentences: [0], answerMode: "deep" },
          { card: 1, sentences: [0], answerMode: "deep" },
        ],
      });
    },
  };
  const compRes = await selectGroundedProjectAnswer({
    aiService: comparisonAi,
    question: "对比一下 NebulaFlow 和 AtlasKV 的容错与一致性架构差异？",
    retrieval: {
      retrievalMode: "hybrid",
      citations,
      conversationContext: { projects: ["nebulaflow", "atlaskv"], note: "" },
    },
    answerLength: "deep",
    deliveredAnswers: deliveredAfterTurn1,
  });
  assert.ok(compRes);
  assert.equal(compRes.answerLength, "deep");
  assert.match(compRes.text, /NebulaFlow/);
  assert.match(compRes.text, /AtlasKV/);

  // 2. Multi-part follow-up where Part 1's card was already exhausted in Turn 1:
  //    MUST return `null` (falling through to `连续深挖推进规则` LLM) rather than falsely claiming "没有足够的材料确认"!
  const multiPartRes = await selectGroundedProjectAnswer({
    aiService: comparisonAi,
    question: "NebulaFlow 下游节点超时怎么做隔离降级？另外 AtlasKV 的读写一致性怎么保证？",
    retrieval: {
      retrievalMode: "hybrid",
      citations,
      conversationContext: { projects: ["nebulaflow", "atlaskv"], note: "" },
    },
    answerLength: "deep",
    deliveredAnswers: deliveredAfterTurn1,
  });
  assert.equal(multiPartRes, null, "Exhausted sub-part must fall through to continuation synthesis, never emit false missing-evidence text");
});

test("writeFileAtomic survives concurrent persistence bursts without leaving orphaned temp files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cb-atomic-burst-"));
  try {
    const target = join(dir, "replica-data.json");
    await Promise.all(
      Array.from({ length: 24 }, (_, idx) =>
        writeFileAtomic(target, JSON.stringify({ seq: idx, ok: true }) + "\n"),
      ),
    );
    const finalParsed = JSON.parse(await readFile(target, "utf8"));
    assert.equal(finalParsed.ok, true);
    const { readdir } = await import("node:fs/promises");
    const entries = await readdir(dir);
    assert.deepEqual(entries, ["replica-data.json"], "All temporary files must be renamed or cleaned up");
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("symbol continuity works in sharesActiveProjectDomain without projectCards", () => {
  const catalog = ["profile", "prismvision"];
  const afterAssistantWithSymbols = {
    answers: [
      { role: "user", content: "介绍一下你简历里最有代表性的一个项目。" },
      {
        role: "assistant",
        content: "我最有代表性的项目是 PrismVision，里面用了 ResizeImagesWithPadFn 做等比缩放，并用 expected_version 避免并发写入覆盖。",
      },
    ],
  };

  for (const q of [
    "为什么这里要用 ResizeImagesWithPadFn 做缩放？",
    "expected_version 在写入里防的是什么？",
  ]) {
    const ctx = resolveConversationContext(q, afterAssistantWithSymbols, catalog);
    assert.deepEqual(ctx.projects, ["prismvision"], `Expected prismvision via symbol continuity without projectCards for: ${q}`);
    assert.equal(ctx.generalKnowledge, false);
  }
});

test("shouldEnableDeepDiveContinuation avoids false continuation across unrelated topics", () => {
  const baguHistory = {
    answers: [
      { role: "user", content: "Redis 持久化 RDB 和 AOF 有什么区别？" },
      { role: "assistant", content: "RDB 做快照，AOF 记写命令，生产里通常开启混合持久化。" },
    ],
  };
  assert.equal(
    shouldEnableDeepDiveContinuation({
      interview: baguHistory,
      retrieval: { conversationContext: { projects: ["prismvision"], explicitDeepDive: false, anchor: "" } },
      answerLength: "standard",
      resolvedText: "介绍一下 PrismVision。",
      deliveredAnswers: new Set([baguHistory.answers[1].content]),
    }),
    false,
    "Brand-new project after Bagu must NOT enable deep-dive continuation",
  );

  const projectHistory = {
    answers: [
      { role: "user", content: "介绍一下 PrismVision。", projects: ["prismvision"] },
      { role: "assistant", content: "PrismVision 是低算力异常检测系统。", projects: ["prismvision"] },
    ],
  };
  assert.equal(
    shouldEnableDeepDiveContinuation({
      interview: projectHistory,
      retrieval: { conversationContext: { projects: ["prismvision"], explicitDeepDive: false, anchor: "" } },
      answerLength: "standard",
      resolvedText: "双专家门控怎么配合？",
      deliveredAnswers: new Set([projectHistory.answers[1].content]),
    }),
    true,
  );
  assert.equal(
    shouldEnableDeepDiveContinuation({
      interview: baguHistory,
      retrieval: { conversationContext: { projects: ["prismvision"], explicitDeepDive: false, anchor: "" } },
      parentMessageId: "parent-123",
      answerLength: "deep",
      resolvedText: "介绍一下 PrismVision。",
      deliveredAnswers: new Set([baguHistory.answers[1].content]),
    }),
    true,
  );
  assert.equal(
    shouldEnableDeepDiveContinuation({
      interview: baguHistory,
      retrieval: { conversationContext: { projects: ["prismvision"], explicitDeepDive: true, anchor: "" } },
      answerLength: "deep",
      resolvedText: "再深挖一下 PrismVision 底层。",
      deliveredAnswers: new Set([baguHistory.answers[1].content]),
    }),
    true,
  );
});

test("pure-code CheaterVerifiedLeadCard renders null and bVr preserves verifiedLead on error", async () => {
  const renderer = await readFile(new URL("../out/renderer/assets/index-D53zCVi_.js", import.meta.url), "utf8");
  const linesFnStart = renderer.indexOf("function CheaterVerifiedLeadLines(");
  const cardFnStart = renderer.indexOf("function CheaterVerifiedLeadCard(");
  const cardFnEnd = renderer.indexOf("var CheaterAnswerLengthOptions =");
  const bvrFnStart = renderer.indexOf("function bVr(");
  const bvrFnEnd = renderer.indexOf("function xVr(");
  assert.ok(linesFnStart >= 0 && cardFnStart > linesFnStart && cardFnEnd > cardFnStart);
  assert.ok(bvrFnStart >= 0 && bvrFnEnd > bvrFnStart);

  const { CheaterVerifiedLeadCard, bVr } = Function(`
    const P = { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
    const CheaterAnswerLengthLabels = { quick: "速答", standard: "标准", deep: "深挖" };
    const sVr = (err) => ({ code: "answer_failed", debugMessage: String(err ?? "") });
    const cVr = () => {};
    ${renderer.slice(linesFnStart, cardFnEnd)}
    ${renderer.slice(bvrFnStart, bvrFnEnd)}
    return { CheaterVerifiedLeadCard, bVr };
  `)();

  const pureCode = "```python\ndef solve(x):\n    return x * 2\n```";
  assert.equal(
    CheaterVerifiedLeadCard({ hint: { text: pureCode, confidence: 0.94, answerLength: "deep" } }),
    null,
  );

  let state = {
    currentRequestId: "req-err",
    currentAssistantMessageId: "asst-err",
    status: "streaming",
    error: null,
    messages: [
      {
        id: "asst-err",
        role: "assistant",
        content: "",
        verifiedLead: { text: "先给核心结论。", confidence: 0.92, answerLength: "standard" },
        timestamp: 10,
      },
    ],
  };
  bVr((updater) => { state = { ...state, ...updater(state) }; }, "req-err", "failed", "upstream_error");
  assert.equal(state.status, "error");
  assert.equal(state.messages.length, 1, "Message with verifiedLead must be retained even when content is empty");
});

test("InterviewBudgetStore.clearAll cleans both writeFileAtomic and legacy UUID temp files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cb-budget-clear-"));
  try {
    const filePath = join(dir, "interview-budget.json");
    const atomicTmp = `${filePath}.12345.1.abcd1234.tmp`;
    const legacyTmp = `${filePath}.11111111-2222-3333-4444-555555555555.tmp`;
    const unrelatedTmp = join(dir, "keep.tmp");
    await writeFile(filePath, "{}\n", "utf8");
    await writeFile(atomicTmp, "tmp1", "utf8");
    await writeFile(legacyTmp, "tmp2", "utf8");
    await writeFile(unrelatedTmp, "keep", "utf8");

    const store = new InterviewBudgetStore({ filePath, safeStorage: { isEncryptionAvailable: () => false } });
    await store.clearAll();
    const remaining = await readdir(dir);
    assert.deepEqual(remaining, ["keep.tmp"]);
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

test("buildVerifiedPersonalResponse promotes twoExamples contribution card to deep variant", () => {
  const stdText = "我亲手负责的两个模块是离线规则校验器和双专家对齐脚本。";
  const deepText = `${stdText}深挖补充：规则校验器通过静态模式与去重索引拦截低质量三元组，对齐脚本负责帧级输出归一化。`;
  const retrieval = {
    conversationContext: { projects: ["prismvision"] },
    citations: [
      {
        sourceType: "personal-card",
        documentId: "doc-contrib-2",
        documentName: "prismvision · 个人职责",
        evidenceId: "doc-contrib-2:1",
        personalRevision: "rev-contrib-2",
        snippet: deepText,
        curatedAnswer: {
          version: 1,
          directAnswer: true,
          origin: "codex_curated_with_sources",
          evidenceVerified: true,
          revision: "rev-contrib-2",
          status: "confirmed",
          kind: "personal",
          contributionStatus: "resume_stated",
          project: "prismvision",
          question: "举两个你在 PrismVision 中亲手负责的模块？",
          answer: deepText,
          spokenAnswers: {
            quick: stdText,
            standard: stdText,
            deep: deepText,
          },
        },
      },
    ],
  };

  const res = buildVerifiedPersonalResponse({
    question: "请再深挖一下，举两个你亲手负责的模块？",
    retrieval,
    answerLength: "standard",
    deliveredAnswers: new Set([stdText]),
  });
  assert.ok(res);
  assert.equal(res.answerLength, "deep");
  assert.equal(res.source, "verified_contribution_boundary");
  assert.equal(res.text, deepText);
});

test("parentMessageId deep-dive ignores active hot follow-up slot from a newer turn", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "cb-ws-parent-isolation-"));
  const controlledAsr = createControllableAsrService();
  const aiService = {
    getRuntimeConfig: () => ({ interviewerOnlyAudio: true, autoAnswerCooldownMs: 80 }),
    async complete(req) {
      const reply = "这里是针对旧卡片父节点触发的独立深挖回答。";
      req.onDelta?.(reply);
      return reply;
    },
  };
  const store = await new ReplicaDataStore(join(dir, "data")).initialize();
  const knowledgeIndex = await new KnowledgeIndex({
    filePath: join(dir, "data", "knowledge-index.json"),
    aiService,
  }).initialize();
  const lib = createPersonalLibrary({ store, knowledgeIndex, aiService });
  await lib.initialize();
  const profile = await lib.dispatch("save-profile", { name: "父节点隔离测试档案" });

  const oldStd = "PrismVision 使用双通路门控筛选异常视频片段。";
  const oldDeep = `${oldStd}深挖补充：双通路融合运动特征与静态规则评分，避免单路误报。`;
  const newerStd = "AtlasKV 使用多版本并发控制处理读写冲突。";
  const hotFollowUpText = "AtlasKV 回收器每隔 30 秒批量清理过期快照版本。";
  const fullSrc = [oldDeep, newerStd, hotFollowUpText].join("\n");

  await lib.dispatch("import-curated", {
    profileId: profile.id,
    package: {
      version: 1,
      packageId: "synthetic-parent-isolation",
      sources: [{ key: "resume-iso.md", name: "个人项目材料", relationship: "mine", content: fullSrc }],
      cards: [
        {
          id: "pv-iso-1",
          project: "prismvision",
          title: "双通路门控",
          question: "PrismVision 双通路门控怎么工作？",
          aliases: ["讲讲 PrismVision 双通路门控"],
          contributionStatus: "resume_stated",
          answer: oldDeep,
          spokenAnswers: { quick: oldStd, standard: oldStd, deep: oldDeep },
          evidence: [{ sourceKey: "resume-iso.md", startLine: 1, endLine: 1, quote: oldDeep }],
        },
        {
          id: "akv-iso-1",
          project: "atlaskv",
          title: "MVCC 与快照回收",
          question: "AtlasKV 怎么处理读写冲突？",
          aliases: ["讲讲 AtlasKV 读写冲突"],
          followUps: ["PrismVision 双通路门控怎么工作？"],
          contributionStatus: "resume_stated",
          answer: newerStd,
          spokenAnswers: { quick: newerStd, standard: newerStd, deep: newerStd },
          evidence: [{ sourceKey: "resume-iso.md", startLine: 2, endLine: 2, quote: newerStd }],
        },
        {
          id: "akv-iso-2",
          project: "atlaskv",
          title: "过期快照回收",
          question: "PrismVision 双通路门控怎么工作？",
          aliases: ["双通路门控过期版本回收"],
          contributionStatus: "resume_stated",
          answer: hotFollowUpText,
          spokenAnswers: { quick: hotFollowUpText, standard: hotFollowUpText, deep: hotFollowUpText },
          evidence: [{ sourceKey: "resume-iso.md", startLine: 3, endLine: 3, quote: hotFollowUpText }],
        },
      ],
    },
  });

  const api = await startReplicaApiServer({
    port: 0,
    authToken: "test",
    store,
    knowledgeIndex,
    aiService,
    asrService: controlledAsr.service,
  });
  const base = `http://${api.host}:${api.port}`;
  const clientSessionId = randomUUID();
  const created = await jsonRequest(`${base}/api/interviews`, {
    method: "POST",
    headers: { "idempotency-key": clientSessionId },
    body: { personalProfileId: profile.id, fallbackLanguage: "zh-CN" },
  });
  const ticket = await jsonRequest(`${base}/api/realtime/${created.interview.id}/ws-ticket`, {
    method: "POST",
    body: { clientSessionId, connectionId: randomUUID() },
  });
  const conn = await openRealtime(api, created.interview.id, ticket);
  t.after(async () => {
    await closeSocket(conn.socket);
    await api.close();
    await lib.close();
    await sleep(25);
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  await conn.frames.waitFor("connection_ready");
  conn.send("answer_settings", { automationMode: "auto", answerLength: "standard" });

  // Turn 1: older PrismVision turn
  const req1 = randomUUID();
  conn.send("answer_trigger", {
    requestId: req1,
    text: "讲讲 PrismVision 双通路门控",
    useLatestMediaTranscript: false,
    includeScreenshot: false,
    answerLength: "standard",
  });
  await conn.frames.waitFor("answer_finish", (f) => f.payload.requestId === req1 && f.payload.status === "completed");
  const iv = store.state.interviews.find((i) => i.id === created.interview.id);
  const oldAssistantId = iv.answers.at(-1)?.id;
  assert.equal(iv.answers.at(-1)?.content, oldStd);

  // Turn 2: newer AtlasKV turn stages a conflicting hot follow-up slot
  const req2 = randomUUID();
  conn.send("answer_trigger", {
    requestId: req2,
    text: "讲讲 AtlasKV 读写冲突",
    useLatestMediaTranscript: false,
    includeScreenshot: false,
    answerLength: "standard",
  });
  await conn.frames.waitFor("answer_finish", (f) => f.payload.requestId === req2 && f.payload.status === "completed");

  // Turn 3: clicking `继续深挖` on Turn 1 MUST ignore the newer hot follow-up slot and deliver `oldDeep`!
  const req3 = randomUUID();
  conn.send("answer_trigger", {
    requestId: req3,
    parentMessageId: oldAssistantId,
    text: "双通路门控怎么工作？",
    useLatestMediaTranscript: false,
    includeScreenshot: false,
    answerLength: "deep",
  });
  const fin3 = await conn.frames.waitFor("answer_finish", (f) => f.payload.requestId === req3 && f.payload.status === "completed");
  assert.notEqual(fin3.payload.answerSource, "followup_hot_slot");
  assert.equal(iv.answers.at(-1)?.content, oldDeep);
});
