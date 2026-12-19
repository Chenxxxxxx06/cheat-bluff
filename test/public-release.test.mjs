import assert from "node:assert/strict";
import test from "node:test";
import { resolveConversationContext } from "../out/main/knowledge/conversation-context.mjs";
import { selectGroundedProjectAnswer, isCounterfactualDesignQuestion } from "../out/main/knowledge/grounded-project-answer.mjs";
import { resolveAutomaticAnswerDelay, isBackchannelFiller, isIncompleteSetupFragment } from "../out/main/local-api/realtime-session.mjs";
import { normalizeInterviewSpeechText } from "../out/main/asr-tech-lexicon.mjs";
import { projectFamily, matchesProject } from "../out/renderer/assets/personal-library-ui.js";

test("public edition uses synthetic project examples and preserves all v0.8.0 intelligence upgrades", async () => {
  const catalog = ["atlas-agent", "query-memory", "sim-policy", "sim-engine", "profile"];
  const whole = resolveConversationContext("SimPolicy 整体由哪几部分组成？", {}, catalog);
  assert.deepEqual(whole.projects, ["sim-policy", "sim-engine"]);
  assert.equal(projectFamily("sim-engine"), "sim-project");
  assert.equal(matchesProject({ project: "sim-policy" }, "sim-project"), true);

  // Hybrid vector direct hit with synthetic project
  const direct = await selectGroundedProjectAnswer({
    aiService: { complete: async () => { throw new Error("unexpected LLM call"); } },
    question: "QueryMemory 怎么避免多轮上下文污染？",
    retrieval: {
      retrievalMode: "hybrid",
      conversationContext: { projects: ["query-memory"], note: "" },
      citations: [{
        sourceType: "personal-card",
        documentId: "syn-1",
        documentName: "状态摘要机制",
        evidenceId: "ev-syn-1",
        score: 0.88,
        semanticScore: 0.62,
        personalRevision: "r1",
        curatedAnswer: {
          version: 1,
          directAnswer: true,
          origin: "codex_curated_with_sources",
          evidenceVerified: true,
          revision: "r1",
          status: "ready",
          kind: "knowledge",
          contributionStatus: "resume_stated",
          project: "query-memory",
          question: "怎么避免多轮上下文污染？",
          answer: "仅保留经校验的表级状态摘要，过滤作废中间结果。",
          spokenAnswers: {
            quick: "只保留经校验的状态摘要。",
            standard: "在 QueryMemory 中，我们只保留经校验的表级状态摘要，避免错误中间产物污染后续推理。",
            deep: "在 QueryMemory 中，我们只保留经校验的表级状态摘要，避免错误中间产物污染后续推理。",
          },
        },
      }],
    },
    answerLength: "standard",
  });
  assert.equal(direct?.source, "grounded_hybrid_direct");

  // Counterfactual routing & speech gates
  assert.equal(isCounterfactualDesignQuestion("假如现在让你把 QueryMemory 改成强化学习路由，怎么设计状态空间？"), true);
  assert.equal(isIncompleteSetupFragment("我看你简历里写的那个 AtlasAgent 项目啊，"), true);
  assert.equal(resolveAutomaticAnswerDelay("我看你简历里写的那个 AtlasAgent 项目啊，", 280), 920);
  assert.equal(isBackchannelFiller("嗯，好的。"), true);
  assert.equal(normalizeInterviewSpeechText("讲一下 K V 凯奇 和 佩奇的 attention", ["AtlasAgent"]), "讲一下 KV Cache 和 PagedAttention");
});
