import { guardModelSelfClaims, isSkillExperienceQuestion } from "./knowledge/answer-style.mjs";
import { asksPersonalContribution, resolveConversationContext } from "./knowledge/conversation-context.mjs";
import { buildFundamentalsResponse } from "./knowledge/fundamentals.mjs";
import { isCounterfactualDesignQuestion, selectGroundedProjectAnswer } from "./knowledge/grounded-project-answer.mjs";
import {
  buildVerifiedPersonalResponse,
  getAnswerLengthProfile,
  normalizeAnswerLength,
  resolveRealtimeAnswerMaxTokens,
  trustedCuratedCitations,
} from "./knowledge/realtime-answer-card.mjs";
import { spokenAnswer } from "./knowledge/spoken-answer.mjs";
import { classifyInterviewQuestion } from "./prompts/realtime.mjs";
import {
  computeSemanticTrajectory,
  isListeningBackchannel,
  isVisualDeicticQuestion,
} from "./utterance-trajectory.mjs";

const HOT_FOLLOWUP_OPENING_FILLER_RE = /^(?:(?:嗯+|啊+|哦+|好(?:的|吧)?|行|对|ok|okay|那(?:么)?|再(?:追)?问(?:一下|一个|一句|一点)?|追问(?:一下|一个|一句)?|顺便(?:再)?问(?:一下|下)?|我想问(?:一下)?|请问(?:一下)?|刚才你(?:说|提到|讲到|讲)|你(?:刚才)?(?:说|提到|讲到)|那关于|关于|至于|还有(?:就是)?)[，,、\s]*)+/iu;
const HOT_FOLLOWUP_TOPIC_RESET_RE = /^(?:(?:好[的吧]?|嗯+|行|对|那)[，,、\s]*)*(?:换(?:个|道|一题|个问题|个方向|个基础题|个项目)|先不(?:聊|说|讲)|下一个(?:问题|项目)|聊聊别的|我们做(?:一)?道(?:代码|算法|编程)题)/iu;
const HOT_FOLLOWUP_STOPWORDS_RE = /(?:请问|为什么|为何|图啥|怎么(?:样|回事)?|如何|怎样|咋(?:样|搞|做|办|整)?|什么(?:样|意思|原因)?|啥(?:意思|原因)?|哪(?:个|些|块|里|种|部分)|是不是|会不会|能不能|能否|可不可以|有没有|是否|具体|到底|本质上|大概|一般|通常|当时|你们|咱们|我们|你的|你|我|它|这(?:个|里|块|种|套|篇|条)?|那(?:个|里|块|种)?|里面|其中|之中|一下|问题|吗|么|呢|啊|吧|嘛|的|了|是|在|和|与|跟|把|被|对|从|到)/gu;
const GENERIC_SINGLE_ASCII = new Set(["a", "i", "c", "s", "t", "n", "k", "x", "y"]);

export function compactFollowUpMicroHint(rawFollowUp, maxChars = 28) {
  let clean = String(rawFollowUp ?? "")
    .replace(/`/gu, "")
    .replace(/\s+/gu, " ")
    .replace(/\s*(?:吗|么|呢)?[？?。！!；;，,]+$/gu, "")
    .trim();
  if (!clean) return "";
  const strippedClause = clean
    .replace(/^(?:请问(?:一下)?[，,\s]*)/iu, "")
    .replace(/^(?:既然[^，,]{2,24}[，,]\s*|在[^，,]{2,22}(?:里|中|下|阶段|过程)[，,]\s*)/u, "")
    .trim();
  if (strippedClause.length >= 8) clean = strippedClause;
  clean = clean
    .replace(/为什么\s*String\s*中\s*/iu, "")
    .replace(/的分界线在现代\s*Redis\s*版本里恰好是/iu, " 为什么卡 ")
    .replace(/在现代\s*[A-Za-z0-9_-]+\s*版本里/iu, "")
    .replace(/(\d+)\s*字节/gu, "$1B")
    .replace(/(\d+B)(?=[\p{Script=Han}A-Za-z])/gu, "$1 ")
    .replace(/\s+/gu, " ")
    .trim();
  if (clean.length > maxChars) {
    clean = clean.replace(/^(?:那(?:么)?|如果|假如)\s*/u, "").trim();
  }
  if (clean.length <= maxChars) return clean;
  let cut = maxChars - 1;
  while (cut < clean.length && cut < maxChars + 4 && /[A-Za-z0-9_+.#-]/u.test(clean[cut])) {
    cut += 1;
  }
  if (cut >= clean.length) return clean;
  while (cut > 10 && /[A-Za-z0-9_+.#-]/u.test(clean[cut - 1]) && /[A-Za-z0-9_+.#-]/u.test(clean[cut])) {
    cut -= 1;
  }
  return `${clean.slice(0, cut).trimEnd()}…`;
}

export function extractAnswerFollowUps({
  preparedResponse = null,
  retrieval = null,
  answerEvidenceIds = [],
  fullAnswer = "",
} = {}) {
  const evList = [
    ...(answerEvidenceIds ?? []),
    ...(preparedResponse?.evidenceIds ?? []),
  ].map(String).filter(Boolean);
  const evSet = new Set(evList);
  const sourceDocumentIds = new Set(
    evList.map((id) => id.split(":")[0]).filter(Boolean),
  );
  const sourceAnswerTexts = new Set(
    [fullAnswer, preparedResponse?.text]
      .map((s) => String(s ?? "").trim())
      .filter(Boolean),
  );
  const addCardSource = (citation) => {
    if (!citation) return;
    if (citation.documentId) sourceDocumentIds.add(String(citation.documentId));
    if (citation.evidenceId) sourceDocumentIds.add(String(citation.evidenceId).split(":")[0]);
    const ca = citation.curatedAnswer;
    if (ca) {
      for (const variant of [
        ca.answer,
        ca.spokenAnswers?.quick,
        ca.spokenAnswers?.standard,
        ca.spokenAnswers?.deep,
      ]) {
        const clean = String(variant ?? "").trim();
        if (clean) sourceAnswerTexts.add(clean);
      }
    }
  };

  if (Array.isArray(preparedResponse?.followUps) && preparedResponse.followUps.length) {
    for (const c of [...(retrieval?.citations ?? []), ...(retrieval?.cardCatalog ?? [])]) {
      if (c?.evidenceId && evSet.has(String(c.evidenceId))) addCardSource(c);
    }
    return {
      followUps: preparedResponse.followUps.map((x) => String(x ?? "").trim()).filter(Boolean).slice(0, 3),
      parentProject: preparedResponse.parentProject ?? "",
      sourceDocumentIds: [...sourceDocumentIds],
      sourceAnswerTexts: [...sourceAnswerTexts],
    };
  }
  const pool = [
    ...(retrieval?.citations ?? []),
    ...(retrieval?.cardCatalog ?? []),
  ];
  const primary = pool.find((c) => c?.curatedAnswer?.followUps?.length && evSet.has(String(c.evidenceId)))
    ?? (retrieval?.citations ?? []).find((c) => c?.curatedAnswer?.directAnswer && c?.curatedAnswer?.followUps?.length);
  if (!primary?.curatedAnswer?.followUps?.length) {
    return { followUps: [], parentProject: "", sourceDocumentIds: [...sourceDocumentIds], sourceAnswerTexts: [...sourceAnswerTexts] };
  }
  addCardSource(primary);
  return {
    followUps: primary.curatedAnswer.followUps.map((x) => String(x ?? "").trim()).filter(Boolean).slice(0, 3),
    parentProject: String(primary.curatedAnswer.project ?? ""),
    sourceDocumentIds: [...sourceDocumentIds],
    sourceAnswerTexts: [...sourceAnswerTexts],
  };
}

function extractHotSlotDistinctiveTerms(value, parentProject = "") {
  let clean = String(value ?? "").replace(/(\d),(?=\d{3}(?:,\d{3})*(?!\d))/gu, "$1").normalize("NFKC").toLowerCase().replace(/`/gu, " ");
  if (parentProject) clean = clean.split(String(parentProject).toLowerCase()).join(" ");
  clean = clean.replace(HOT_FOLLOWUP_STOPWORDS_RE, " ");
  const out = new Set();
  for (const tok of clean.match(/[a-z0-9][a-z0-9_+.#-]{0,30}/gu) ?? []) {
    const trimmed = tok.replace(/^[._-]+|[._-]+$/gu, "");
    if (!trimmed) continue;
    if (trimmed.length === 1 && !/\d/u.test(trimmed) && GENERIC_SINGLE_ASCII.has(trimmed)) continue;
    if (trimmed.length >= 2 || /\d/u.test(trimmed)) out.add(trimmed);
  }
  for (const seq of clean.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    if (seq.length === 2) {
      out.add(seq);
      continue;
    }
    for (let i = 0; i < seq.length - 1; i += 1) {
      out.add(seq.slice(i, i + 2));
    }
  }
  return out;
}

function normalizeHotCompactText(value, parentProject = "") {
  let clean = String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/`/gu, "")
    .replace(HOT_FOLLOWUP_OPENING_FILLER_RE, "");
  if (parentProject) clean = clean.split(String(parentProject).toLowerCase()).join("");
  return clean.replace(/[\s\p{P}]/gu, "");
}

function buildAllLengthVariantsFromCard(card) {
  if (!card) return null;
  if (card.spokenAnswers) {
    return {
      quick: spokenAnswer(card, "quick"),
      standard: spokenAnswer(card, "standard"),
      deep: spokenAnswer(card, "deep"),
    };
  }
  if (typeof card.answer === "string" && card.answer.trim()) {
    return {
      quick: card.answer.trim(),
      standard: card.answer.trim(),
      deep: card.answer.trim(),
    };
  }
  return null;
}

export function createFollowUpHotCache({
  store,
  aiService,
  knowledgeIndex,
  retrieveInterviewKnowledge,
  buildRealtimeMessages = null,
} = {}) {
  let activeSlots = [];
  let warmController = null;
  let warmingStarted = false;
  let warmingPromise = null;
  let stats = { stagedCount: 0, warmedCount: 0, instantHits: 0 };

  const abortWarming = () => {
    if (warmController) {
      warmController.abort(new Error("followup_hot_cache_superseded"));
      warmController = null;
    }
    warmingPromise = null;
  };

  const listCandidateProjectCards = (interview) => {
    const profileId = interview?.personalProfileId ?? null;
    return (store?.state?.personalLibrary?.cards ?? [])
      .filter((card) => card.profileId === profileId && !String(card.project ?? "").startsWith("bagu-"));
  };

  const listCandidateProjects = (interview) => listCandidateProjectCards(interview).map((card) => card.project);

  const isParentSelfCitation = (slot, citation) => {
    if (!citation) return true;
    if (citation.followUpOnlyMatch === true) return true;
    const docId = String(citation.documentId || String(citation.evidenceId ?? "").split(":")[0] || "");
    if (docId && slot.sourceDocumentIds?.has(docId)) return true;
    const ca = citation.curatedAnswer;
    if (ca && slot.sourceAnswerTexts?.size) {
      const candidateStd = String(ca.spokenAnswers?.standard || ca.answer || "").trim();
      if (candidateStd && slot.sourceAnswerTexts.has(candidateStd)) return true;
    }
    return false;
  };

  const scoreSiblingCardLexicalMatch = (slot, card) => {
    const qTerms = extractHotSlotDistinctiveTerms(slot.followUpQuestion, slot.parentProject);
    if (!qTerms.size || !card) {
      return { hits: 0, qCov: 0, score: 0, unionHits: 0, unionQCov: 0, anchorHits: 0 };
    }
    const phrases = [card.question, ...(card.aliases ?? []), card.title ?? ""];
    let bestHits = 0;
    let bestQCov = 0;
    let bestScore = 0;
    const unionTerms = new Set();
    for (const phrase of phrases) {
      const pTerms = extractHotSlotDistinctiveTerms(phrase, slot.parentProject);
      if (!pTerms.size) continue;
      for (const pt of pTerms) unionTerms.add(pt);
      let hits = 0;
      for (const t of qTerms) if (pTerms.has(t)) hits += 1;
      const qCov = hits / qTerms.size;
      const pCov = (hits / pTerms.size) * 0.9;
      const cov = Math.max(qCov, pCov);
      if (hits >= 2 && cov > bestScore) {
        bestHits = hits;
        bestQCov = qCov;
        bestScore = cov;
      }
    }
    let unionHits = 0;
    let anchorHits = 0;
    for (const t of qTerms) {
      if (unionTerms.has(t)) {
        unionHits += 1;
        if (/^[a-z0-9_+.#-]+$/iu.test(t) && (t.length >= 2 || /\d/u.test(t))) {
          anchorHits += 1;
        }
      }
    }
    const unionQCov = unionHits / qTerms.size;
    return {
      hits: bestHits,
      qCov: bestQCov,
      score: bestScore,
      unionHits,
      unionQCov,
      anchorHits,
    };
  };

  const isSlotReadyForLength = (slot, normalizedLength) => {
    if (!slot || slot.status !== "ready" || !slot.answers?.[normalizedLength]) return false;
    if (slot.hasMultiTierVariants !== false) return true;
    if (!slot.warmedLength || slot.warmedLength === normalizedLength) return true;
    return normalizedLength === "quick" && slot.warmedLength === "standard";
  };

  const populateSlotFromCard = (slot, card, evidenceId) => {
    const variants = buildAllLengthVariantsFromCard(card);
    if (!variants) return false;
    slot.answers = variants;
    slot.hasMultiTierVariants = Boolean(card?.spokenAnswers);
    slot.warmedLength = null;
    slot.evidenceIds = [String(evidenceId)];
    slot.targetCard = card;
    slot.nextFollowUps = (card.followUps ?? []).slice(0, 3);
    for (const extraAlias of (card.aliases ?? []).slice(0, 4)) {
      for (const term of extractHotSlotDistinctiveTerms(extraAlias, slot.parentProject)) {
        slot.secondaryTerms.add(term);
      }
    }
    slot.status = "ready";
    stats.warmedCount += 1;
    return true;
  };

  const dotUnitVectors = (left, right) => {
    let sum = 0;
    for (let i = 0; i < left.length; i += 1) sum += left[i] * right[i];
    return sum;
  };

  const tryResolveInMemoryVectorGraphSlot = (slot, knowledgeBaseId) => {
    const docs = knowledgeIndex?.state?.documents;
    if (!docs || typeof docs !== "object" || !slot.sourceDocumentIds?.size) return false;
    let followUpVector = null;
    let vectorModel = null;
    const targetFuKey = slot.followUpQuestion.trim().toLowerCase();
    for (const parentDocId of slot.sourceDocumentIds) {
      const parentDoc = docs[parentDocId];
      const parentCard = parentDoc?.metadata?.curatedAnswer;
      if (!parentCard || typeof parentCard.question !== "string") continue;
      const parentChunk = (parentDoc.chunks ?? []).find(
        (c) => Array.isArray(c?.anchorEmbeddings) && c.anchorEmbeddings.length > 0 && c.embeddingModel,
      );
      if (!parentChunk) continue;
      const seen = new Set([parentCard.question.trim().toLowerCase()]);
      let aliasCount = 0;
      for (const rawAlias of (parentCard.aliases ?? []).slice(0, 14)) {
        const clean = String(rawAlias ?? "").trim().toLowerCase();
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        aliasCount += 1;
        if (aliasCount >= 14) break;
      }
      const fuKeys = [];
      for (const rawFu of (parentCard.followUps ?? []).slice(0, 4)) {
        const clean = String(rawFu ?? "").trim().toLowerCase();
        if (!clean || seen.has(clean)) continue;
        seen.add(clean);
        fuKeys.push(clean);
      }
      const fuAnchors = parentChunk.anchorEmbeddings.filter(
        (a) => a?.kind === "followup" && Array.isArray(a.vector) && a.vector.length > 1,
      );
      const fuIdx = fuKeys.indexOf(targetFuKey);
      if (fuIdx >= 0 && fuIdx < fuAnchors.length) {
        followUpVector = fuAnchors[fuIdx].vector;
        vectorModel = parentChunk.embeddingModel;
        break;
      }
    }
    if (!followUpVector || !vectorModel) return false;

    const isBaguParent = String(slot.parentProject ?? "").startsWith("bagu-");
    const candidates = [];
    for (const doc of Object.values(docs)) {
      if (!doc || doc.knowledgeBaseId !== knowledgeBaseId || doc.sourceType !== "personal-card") continue;
      if (slot.sourceDocumentIds.has(String(doc.documentId))) continue;
      const ca = doc.metadata?.curatedAnswer;
      if (!ca) continue;
      if (slot.parentProject && !isBaguParent && ca.project !== slot.parentProject) continue;
      if (isBaguParent && !String(ca.project ?? "").startsWith("bagu-")) continue;
      const answerChunk = (doc.chunks ?? []).find(
        (c) => c?.embeddingModel === vectorModel && (Array.isArray(c.anchorEmbeddings) || Array.isArray(c.embedding)),
      );
      if (!answerChunk) continue;
      const syntheticCitation = {
        sourceType: "personal-card",
        documentId: doc.documentId,
        evidenceId: answerChunk.id,
        personalRevision: doc.metadata?.personalRevision,
        snippet: ca.answer ?? "",
        curatedAnswer: { ...ca, directAnswer: true },
      };
      if (!trustedCuratedCitations([syntheticCitation]).length || isParentSelfCitation(slot, syntheticCitation)) {
        continue;
      }
      let bestSim = -Infinity;
      const directAnchors = Array.isArray(answerChunk.anchorEmbeddings)
        ? answerChunk.anchorEmbeddings.filter((a) => a?.kind !== "followup" && Array.isArray(a.vector) && a.vector.length === followUpVector.length)
        : [];
      if (directAnchors.length) {
        for (const anchor of directAnchors) {
          const sim = dotUnitVectors(followUpVector, anchor.vector);
          if (sim > bestSim) bestSim = sim;
        }
      } else if (Array.isArray(answerChunk.embedding) && answerChunk.embedding.length === followUpVector.length) {
        bestSim = dotUnitVectors(followUpVector, answerChunk.embedding);
      }
      if (Number.isFinite(bestSim) && bestSim >= 0.68) {
        candidates.push({ sim: bestSim, card: ca, evidenceId: String(answerChunk.id) });
      }
    }
    if (!candidates.length) return false;
    candidates.sort((a, b) => b.sim - a.sim);
    const top = candidates[0];
    const second = candidates[1];
    const gap = second ? top.sim - second.sim : top.sim;
    const lex = scoreSiblingCardLexicalMatch(slot, top.card);
    if (!((top.sim >= 0.78 && gap >= 0.035) || (top.sim >= 0.70 && gap >= 0.03 && (lex.hits >= 1 || lex.unionHits >= 1)))) {
      return false;
    }
    return populateSlotFromCard(slot, top.card, top.evidenceId);
  };

  const tryResolveDirectSiblingScanSlot = (slot, knowledgeBaseId) => {
    const docs = knowledgeIndex?.state?.documents;
    if (!docs || typeof docs !== "object") return false;
    const isBaguParent = String(slot.parentProject ?? "").startsWith("bagu-");
    const fuCounterfactual = isCounterfactualDesignQuestion(slot.followUpQuestion);
    const fuAsksOwner = asksPersonalContribution(slot.followUpQuestion);
    const candidates = [];

    for (const doc of Object.values(docs)) {
      if (!doc || doc.knowledgeBaseId !== knowledgeBaseId || doc.sourceType !== "personal-card") continue;
      if (slot.sourceDocumentIds?.has(String(doc.documentId))) continue;
      const ca = doc.metadata?.curatedAnswer;
      if (!ca) continue;
      if (slot.parentProject && !isBaguParent && ca.project !== slot.parentProject) continue;
      if (isBaguParent && !String(ca.project ?? "").startsWith("bagu-")) continue;
      const answerChunk = (doc.chunks ?? []).find(
        (c) => typeof ca.answer === "string" && ca.answer.length >= 20 && String(c?.content ?? "").includes(ca.answer.slice(0, Math.min(80, ca.answer.length))),
      ) ?? doc.chunks?.[1] ?? doc.chunks?.[0];
      if (!answerChunk) continue;
      const syntheticCitation = {
        sourceType: "personal-card",
        documentId: doc.documentId,
        evidenceId: answerChunk.id,
        personalRevision: doc.metadata?.personalRevision,
        snippet: ca.answer ?? "",
        curatedAnswer: { ...ca, directAnswer: true },
      };
      if (!trustedCuratedCitations([syntheticCitation]).length || isParentSelfCitation(slot, syntheticCitation)) {
        continue;
      }
      const headerText = [ca.title ?? "", ca.question ?? "", ...(ca.aliases ?? [])].join(" ");
      if (fuCounterfactual && !isCounterfactualDesignQuestion(headerText)) continue;
      if (fuAsksOwner && !asksPersonalContribution(headerText) && !/(?:负责|贡献|分工|职责|作者)/.test(headerText)) continue;
      const lex = scoreSiblingCardLexicalMatch(slot, ca);
      if (lex.unionHits < 2 && lex.hits < 2) continue;
      const combinedScore = Math.max(
        lex.score,
        lex.unionQCov * 0.88 + Math.min(0.18, lex.anchorHits * 0.07),
      );
      candidates.push({
        card: ca,
        evidenceId: String(answerChunk.id),
        lex,
        combinedScore,
      });
    }

    if (!candidates.length) return false;
    candidates.sort((a, b) => b.combinedScore - a.combinedScore || b.lex.unionHits - a.lex.unionHits);
    const best = candidates[0];
    const second = candidates[1];
    const margin = second ? best.combinedScore - second.combinedScore : best.combinedScore;
    const { hits, qCov, score, unionHits, unionQCov, anchorHits } = best.lex;
    const strongPhrase = hits >= 2 && qCov >= 0.40 && score >= 0.52 && margin >= 0.08;
    const strongUnion = (
      (unionHits >= 4 && unionQCov >= 0.36 && margin >= 0.11)
      || (anchorHits >= 2 && unionHits >= 3 && unionQCov >= 0.32 && margin >= 0.11)
      || (fuAsksOwner && unionHits >= 3 && unionQCov >= 0.28 && margin >= 0.12)
    );
    if (!strongPhrase && !strongUnion) return false;
    return populateSlotFromCard(slot, best.card, best.evidenceId);
  };

  const tryResolveLocalFastSlot = (slot, interview) => {
    const projectCards = listCandidateProjectCards(interview);
    const ctx = resolveConversationContext(slot.queryWithScope, interview, projectCards.map((c) => c.project), { projectCards });
    const fundQuick = buildFundamentalsResponse(slot.followUpQuestion, { ...ctx, generalKnowledge: true }, "quick");
    const fundStd = buildFundamentalsResponse(slot.followUpQuestion, { ...ctx, generalKnowledge: true }, "standard");
    const fundDeep = buildFundamentalsResponse(slot.followUpQuestion, { ...ctx, generalKnowledge: true }, "deep");
    if (
      fundStd?.text
      && !slot.sourceAnswerTexts?.has(fundStd.text.trim())
      && (!slot.parentProject || slot.parentProject.startsWith("bagu-"))
    ) {
      slot.answers = {
        quick: fundQuick?.text ?? fundStd.text,
        standard: fundStd.text,
        deep: fundDeep?.text ?? fundStd.text,
      };
      slot.hasMultiTierVariants = true;
      slot.warmedLength = null;
      slot.evidenceIds = [...new Set((fundStd.evidenceIds ?? []).map(String))];
      slot.nextFollowUps = Array.isArray(fundStd.followUps) ? fundStd.followUps.slice(0, 3) : [];
      slot.status = "ready";
      stats.warmedCount += 1;
      return true;
    }
    if (!knowledgeIndex?.searchFast || !store) return false;
    const profiles = store.state?.personalLibrary?.profiles ?? [];
    const allCards = store.state?.personalLibrary?.cards ?? [];
    const targetProfile = slot.parentProject.startsWith("bagu-")
      ? (profiles.find((p) => p.role === "shared_bagu" || /八股/.test(p.name ?? ""))
          ?? profiles.find((p) => allCards.some((c) => c.profileId === p.id && String(c.project ?? "").startsWith("bagu-"))))
      : (profiles.find((p) => p.id === interview?.personalProfileId)
          ?? profiles.find((p) => p.id === store.state?.personalLibrary?.activeProfileId));
    if (!targetProfile?.knowledgeBaseId) return false;
    if (tryResolveInMemoryVectorGraphSlot(slot, targetProfile.knowledgeBaseId)) return true;
    if (tryResolveDirectSiblingScanSlot(slot, targetProfile.knowledgeBaseId)) return true;
    const searchOpts = slot.parentProject && !slot.parentProject.startsWith("bagu-")
      ? { project: slot.parentProject }
      : {};
    const fastRes = knowledgeIndex.searchFast(slot.queryWithScope, [targetProfile.knowledgeBaseId], 12, searchOpts);
    const trusted = trustedCuratedCitations(fastRes?.citations ?? []).filter((c) =>
      (!slot.parentProject || c.parentProject === slot.parentProject || c.curatedAnswer?.project === slot.parentProject || (slot.parentProject.startsWith("bagu-") && String(c.curatedAnswer?.project ?? "").startsWith("bagu-")))
      && !isParentSelfCitation(slot, c),
    );
    if (trusted.length) {
      let bestCitation = null;
      let bestScore = 0;
      let bestQCov = 0;
      for (const citation of trusted) {
        const { hits, qCov, score } = scoreSiblingCardLexicalMatch(slot, citation.curatedAnswer);
        if (hits >= 2 && qCov >= 0.42 && score > bestScore) {
          bestScore = score;
          bestQCov = qCov;
          bestCitation = citation;
        }
      }
      if (bestCitation && bestScore >= 0.54 && bestQCov >= 0.42) {
        return populateSlotFromCard(slot, bestCitation.curatedAnswer, bestCitation.evidenceId);
      }
    }
    return false;
  };

  return {
    stageTurnFollowUps({
      followUps = [],
      parentProject = "",
      interview = null,
      sourceDocumentIds = [],
      sourceAnswerTexts = [],
    } = {}) {
      abortWarming();
      warmingStarted = false;
      const cleanList = [];
      const seen = new Set();
      for (const raw of followUps) {
        const text = String(raw ?? "").trim();
        const key = text.toLowerCase();
        if (!text || seen.has(key)) continue;
        seen.add(key);
        cleanList.push(text);
        if (cleanList.length >= 3) break;
      }
      if (!cleanList.length) {
        activeSlots = [];
        return [];
      }
      const docIdSet = new Set((sourceDocumentIds ?? []).map(String).filter(Boolean));
      const answerTextSet = new Set((sourceAnswerTexts ?? []).map((s) => String(s ?? "").trim()).filter(Boolean));
      const projectCards = listCandidateProjectCards(interview);
      const projects = projectCards.map((c) => c.project);
      activeSlots = cleanList.map((fu, index) => {
        const microHint = compactFollowUpMicroHint(fu);
        const queryWithScope = parentProject && !parentProject.startsWith("bagu-") && !fu.toLowerCase().includes(parentProject.toLowerCase())
          ? `${parentProject} ${fu}`
          : fu;
        const ctx = resolveConversationContext(queryWithScope, interview, projects, { projectCards });
        const trajectory = computeSemanticTrajectory(fu, ctx);
        const distinctiveTerms = extractHotSlotDistinctiveTerms(`${fu} ${microHint}`, parentProject);
        const slot = {
          index,
          followUpQuestion: fu,
          queryWithScope,
          microHint,
          parentProject,
          sourceDocumentIds: docIdSet,
          sourceAnswerTexts: answerTextSet,
          distinctiveTerms,
          secondaryTerms: new Set(),
          distinctiveTextNorm: normalizeHotCompactText(fu, parentProject),
          microHintNorm: normalizeHotCompactText(microHint, parentProject),
          trajectory,
          status: "staged",
          answers: null,
          hasMultiTierVariants: false,
          warmedLength: null,
          evidenceIds: [],
          nextFollowUps: [],
          targetCard: null,
        };
        tryResolveLocalFastSlot(slot, interview);
        return slot;
      });
      stats.stagedCount += activeSlots.length;
      return activeSlots.map((s) => s.microHint).filter(Boolean);
    },

    async warmOnCandidateSpeech({ interview = null, answerLength = "standard" } = {}) {
      if (!activeSlots.length) return 0;
      const normalizedLength = normalizeAnswerLength(answerLength);
      if (warmingStarted) {
        if (warmingPromise) return warmingPromise;
        const needsDeepRewarm = activeSlots.some((s) => !isSlotReadyForLength(s, normalizedLength));
        if (!needsDeepRewarm) return 0;
      }
      const pending = activeSlots.filter((s) => !isSlotReadyForLength(s, normalizedLength));
      warmingStarted = true;
      if (!pending.length) return 0;

      const controller = new AbortController();
      warmController = controller;
      warmingPromise = (async () => {
        let newlyWarmed = 0;
        for (const slot of pending) {
          if (controller.signal.aborted) break;
          const hadPriorAnswers = slot.status === "ready" && Boolean(slot.answers);
          if (!hadPriorAnswers) slot.status = "warming";
          try {
            if (typeof retrieveInterviewKnowledge === "function" && knowledgeIndex && store) {
              const deepRes = await retrieveInterviewKnowledge(
                knowledgeIndex,
                store,
                interview,
                slot.queryWithScope,
                { mode: "deep", signal: controller.signal, limit: 8 },
              );
              if (controller.signal.aborted) break;
              const siblingCitations = (deepRes?.citations ?? []).filter((c) => !isParentSelfCitation(slot, c));
              const siblingRetrieval = { ...deepRes, citations: siblingCitations };
              const personal = buildVerifiedPersonalResponse({
                question: slot.queryWithScope,
                retrieval: siblingRetrieval,
                answerLength: normalizedLength,
              });
              if (
                personal?.text
                && personal.source !== "personal_background_unconfirmed"
                && !slot.sourceAnswerTexts?.has(personal.text.trim())
              ) {
                const topCard = trustedCuratedCitations(siblingCitations)[0]?.curatedAnswer ?? null;
                const cardVariants = buildAllLengthVariantsFromCard(topCard);
                slot.answers = cardVariants ?? {
                  ...(slot.answers ?? {}),
                  quick: personal.text,
                  standard: personal.text,
                  deep: personal.text,
                };
                slot.hasMultiTierVariants = Boolean(cardVariants && topCard?.spokenAnswers);
                slot.warmedLength = slot.hasMultiTierVariants ? null : normalizedLength;
                slot.evidenceIds = [...new Set((personal.evidenceIds ?? []).map(String))];
                slot.targetCard = topCard;
                slot.nextFollowUps = (topCard?.followUps ?? []).slice(0, 3);
                slot.status = "ready";
                newlyWarmed += 1;
                if (!hadPriorAnswers) stats.warmedCount += 1;
                continue;
              }
              const topTrusted = trustedCuratedCitations(siblingCitations).find(
                (c) => !slot.parentProject || c.curatedAnswer?.project === slot.parentProject,
              );
              if (topTrusted) {
                const directSem = topTrusted.aliasSemanticScore ?? topTrusted.semanticScore ?? 0;
                const lex = scoreSiblingCardLexicalMatch(slot, topTrusted.curatedAnswer);
                if (directSem >= 0.76 || (directSem >= 0.64 && lex.hits >= 2 && lex.qCov >= 0.44 && lex.score >= 0.5)) {
                  const variants = buildAllLengthVariantsFromCard(topTrusted.curatedAnswer);
                  if (variants) {
                    slot.answers = variants;
                    slot.hasMultiTierVariants = Boolean(topTrusted.curatedAnswer?.spokenAnswers);
                    slot.warmedLength = null;
                    slot.evidenceIds = [String(topTrusted.evidenceId)];
                    slot.targetCard = topTrusted.curatedAnswer;
                    slot.nextFollowUps = (topTrusted.curatedAnswer.followUps ?? []).slice(0, 3);
                    slot.status = "ready";
                    newlyWarmed += 1;
                    if (!hadPriorAnswers) stats.warmedCount += 1;
                    continue;
                  }
                }
              }
              if (typeof aiService?.complete === "function") {
                const warmSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
                if (
                  siblingRetrieval?.conversationContext?.projects?.length
                  && siblingCitations.length > 0
                  && !isCounterfactualDesignQuestion(slot.followUpQuestion)
                ) {
                  const grounded = await selectGroundedProjectAnswer({
                    aiService,
                    question: slot.queryWithScope,
                    retrieval: siblingRetrieval,
                    signal: warmSignal,
                    maxTokens: 420,
                    answerLength: normalizedLength,
                  }).catch(() => null);
                  if (
                    !controller.signal.aborted
                    && grounded?.text
                    && grounded.source !== "grounded_evidence_unavailable"
                    && grounded.source !== "grounded_evidence_fallback"
                    && !slot.sourceAnswerTexts?.has(grounded.text.trim())
                  ) {
                    slot.answers = {
                      ...(slot.answers ?? {}),
                      [normalizedLength]: grounded.text,
                      ...(normalizedLength === "standard" ? { quick: slot.answers?.quick ?? grounded.text } : {}),
                    };
                    slot.hasMultiTierVariants = false;
                    slot.warmedLength = normalizedLength;
                    slot.evidenceIds = [...new Set((grounded.evidenceIds ?? []).map(String))];
                    slot.status = "ready";
                    newlyWarmed += 1;
                    if (!hadPriorAnswers) stats.warmedCount += 1;
                    continue;
                  }
                }
                if (typeof buildRealtimeMessages === "function") {
                  const lengthProfile = getAnswerLengthProfile(normalizedLength);
                  const skillExp = isSkillExperienceQuestion(slot.followUpQuestion);
                  const messages = buildRealtimeMessages(slot.queryWithScope, false, deepRes, "", {
                    answerLength: normalizedLength,
                    lengthPolicy: lengthProfile.prompt,
                  });
                  const rawGenerated = await aiService.complete({
                    messages,
                    image: null,
                    tier: normalizedLength === "deep" ? "standard" : "fast",
                    temperature: 0.22,
                    maxTokens: resolveRealtimeAnswerMaxTokens({
                      runtimeMaxTokens: aiService.getRuntimeConfig?.()?.maxAnswerTokens,
                      answerLength: normalizedLength,
                      questionType: classifyInterviewQuestion(slot.followUpQuestion),
                      questionText: slot.followUpQuestion,
                    }),
                    signal: warmSignal,
                  });
                  const cleaned = guardModelSelfClaims(String(rawGenerated ?? ""), { skillExperience: skillExp }).trim();
                  if (!controller.signal.aborted && cleaned.length >= 16 && !slot.sourceAnswerTexts?.has(cleaned)) {
                    slot.answers = {
                      ...(slot.answers ?? {}),
                      [normalizedLength]: cleaned,
                      ...(normalizedLength === "standard" ? { quick: slot.answers?.quick ?? cleaned } : {}),
                    };
                    slot.hasMultiTierVariants = false;
                    slot.warmedLength = normalizedLength;
                    slot.evidenceIds = [...new Set((deepRes?.citations ?? []).slice(0, 3).map((c) => c?.evidenceId && String(c.evidenceId)).filter(Boolean))];
                    slot.status = "ready";
                    newlyWarmed += 1;
                    if (!hadPriorAnswers) stats.warmedCount += 1;
                    continue;
                  }
                }
              }
            }
            if (slot.status === "warming") slot.status = "staged";
          } catch {
            if (slot.status === "warming") slot.status = "staged";
          }
        }
        return newlyWarmed;
      })().finally(() => {
        warmingPromise = null;
      });
      return warmingPromise;
    },

    resolveFollowUpText(rawText) {
      const raw = String(rawText ?? "").trim();
      if (!raw || !activeSlots.length) return String(rawText ?? "");
      const key = raw.toLowerCase();
      const matched = activeSlots.find(
        (slot) => slot.microHint?.trim().toLowerCase() === key || slot.followUpQuestion?.trim().toLowerCase() === key,
      );
      return matched ? matched.followUpQuestion : String(rawText ?? "");
    },

    resolveFollowUpSlot(rawText) {
      const raw = String(rawText ?? "").trim();
      if (!raw || !activeSlots.length) return null;
      const key = raw.toLowerCase();
      const matched = activeSlots.find(
        (slot) => slot.microHint?.trim().toLowerCase() === key || slot.followUpQuestion?.trim().toLowerCase() === key,
      );
      return matched
        ? {
            followUpQuestion: matched.followUpQuestion,
            parentProject: matched.parentProject || "",
            microHint: matched.microHint || "",
          }
        : null;
    },

    matchUtterance(rawUtterance, { answerLength = "standard", interview = null } = {}) {
      if (!activeSlots.length) return null;
      const raw = String(rawUtterance ?? "").trim();
      const normalizedLength = normalizeAnswerLength(answerLength);
      const exactKey = raw.toLowerCase();
      if (exactKey) {
        const exactSlot = activeSlots.find(
          (slot) =>
            isSlotReadyForLength(slot, normalizedLength)
            && (slot.microHint?.trim().toLowerCase() === exactKey || slot.followUpQuestion?.trim().toLowerCase() === exactKey),
        );
        if (exactSlot) {
          stats.instantHits += 1;
          return {
            slotIndex: exactSlot.index,
            matchedFollowUp: exactSlot.followUpQuestion,
            matchedMicroHint: exactSlot.microHint,
            parentProject: exactSlot.parentProject,
            text: exactSlot.answers[normalizedLength],
            evidenceIds: exactSlot.evidenceIds,
            nextFollowUps: exactSlot.nextFollowUps,
            answerSource: "followup_hot_slot",
            confidence: 0.97,
          };
        }
      }
      if (!raw || isListeningBackchannel(raw) || HOT_FOLLOWUP_TOPIC_RESET_RE.test(raw) || isVisualDeicticQuestion(raw)) {
        return null;
      }
      const coreRaw = raw.replace(HOT_FOLLOWUP_OPENING_FILLER_RE, "").trim();
      if (!coreRaw) return null;
      const projects = listCandidateProjects(interview);
      const explicitCtx = resolveConversationContext(raw, null, projects);
      const utteranceTrajectory = computeSemanticTrajectory(raw, explicitCtx);

      const scored = [];
      for (const slot of activeSlots) {
        if (!isSlotReadyForLength(slot, normalizedLength)) continue;
        // Reject if utterance explicitly switches to an unrelated project
        if (
          slot.parentProject
          && !slot.parentProject.startsWith("bagu-")
          && explicitCtx.projects.length > 0
          && !explicitCtx.projects.includes(slot.parentProject)
          && !explicitCtx.projects.some((p) => slot.followUpQuestion.toLowerCase().includes(p.toLowerCase()))
        ) {
          continue;
        }
        // Reject if interviewer adds counterfactual/negation/multi-part constraints absent from the staged follow-up
        if (utteranceTrajectory.counterfactual && !slot.trajectory.counterfactual) continue;
        if (utteranceTrajectory.partCount > slot.trajectory.partCount) continue;
        if (
          utteranceTrajectory.constraints.some((c) => !slot.trajectory.constraints.includes(c))
          && normalizeHotCompactText(coreRaw, slot.parentProject).length >= 6
        ) {
          continue;
        }

        const coreNorm = normalizeHotCompactText(coreRaw, slot.parentProject);
        const distinctiveCoreNorm = normalizeHotCompactText(
          coreRaw.replace(HOT_FOLLOWUP_STOPWORDS_RE, " "),
          slot.parentProject,
        );
        if (coreNorm.length < 2 || distinctiveCoreNorm.length < 2) continue;
        const uTerms = extractHotSlotDistinctiveTerms(coreRaw, slot.parentProject);
        if (!uTerms.size) continue;

        let primaryHits = 0;
        let secondaryHits = 0;
        let strongSingleTokenHit = false;
        for (const term of uTerms) {
          if (slot.distinctiveTerms.has(term) || (term.length >= 2 && slot.distinctiveTextNorm.includes(term))) {
            primaryHits += 1;
            if (/^[a-z0-9_+.#-]+$/iu.test(term) ? (term.length >= 3 || /\d/u.test(term)) : term.length >= 2) {
              strongSingleTokenHit = true;
            }
          } else if (slot.secondaryTerms.has(term)) {
            secondaryHits += 0.75;
          }
        }
        const totalHits = primaryHits + secondaryHits;
        if (totalHits <= 0) continue;

        const precision = Math.min(1, totalHits / uTerms.size);
        const recall = Math.min(1, primaryHits / Math.max(1, slot.distinctiveTerms.size));
        const substringHit = (
          (coreNorm.length >= 2 && (slot.distinctiveTextNorm.includes(coreNorm) || slot.microHintNorm.includes(coreNorm)))
          || (
            distinctiveCoreNorm.length >= 2
            && (slot.distinctiveTextNorm.includes(distinctiveCoreNorm) || slot.microHintNorm.includes(distinctiveCoreNorm))
          )
        );
        const score = precision * 0.68 + recall * 0.22 + (substringHit ? 0.18 : 0);
        scored.push({
          slot,
          score,
          precision,
          recall,
          primaryHits,
          totalHits,
          coreLen: distinctiveCoreNorm.length,
          substringHit,
          strongSingleTokenHit,
        });
      }

      if (!scored.length) return null;
      scored.sort((a, b) => b.score - a.score || b.primaryHits - a.primaryHits);
      const best = scored[0];
      const second = scored[1];
      const margin = second ? best.score - second.score : best.score;

      const accepted = best.coreLen <= 8
        ? (
            best.precision >= 0.85
            && ((best.substringHit && best.strongSingleTokenHit) || best.primaryHits >= 2)
            && margin >= 0.24
          )
        : (
            best.precision >= 0.68
            && (best.recall >= 0.26 || best.primaryHits >= 2)
            && margin >= 0.16
          );
      if (!accepted) return null;

      stats.instantHits += 1;
      return {
        slotIndex: best.slot.index,
        matchedFollowUp: best.slot.followUpQuestion,
        matchedMicroHint: best.slot.microHint,
        parentProject: best.slot.parentProject,
        text: best.slot.answers[normalizedLength],
        evidenceIds: best.slot.evidenceIds,
        nextFollowUps: best.slot.nextFollowUps,
        answerSource: "followup_hot_slot",
        confidence: 0.95,
      };
    },

    abortWarming,

    getStats() {
      return {
        ...stats,
        activeSlots: activeSlots.length,
        readySlots: activeSlots.filter((s) => s.status === "ready").length,
        microHints: activeSlots.map((s) => s.microHint),
      };
    },

    close() {
      abortWarming();
      activeSlots = [];
    },
  };
}
