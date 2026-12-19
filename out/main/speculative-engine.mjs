import { randomUUID } from "node:crypto";
import { createSpokenStreamSanitizer, isSkillExperienceQuestion } from "./knowledge/answer-style.mjs";
import { resolveConversationContext } from "./knowledge/conversation-context.mjs";
import { buildFundamentalsResponse } from "./knowledge/fundamentals.mjs";
import { selectGroundedProjectAnswer } from "./knowledge/grounded-project-answer.mjs";
import { splitQuestionParts } from "./knowledge/question-parts.mjs";
import {
  buildVerifiedAnswerCard,
  buildVerifiedPersonalResponse,
  collectDeliveredAssistantTexts,
  getAnswerLengthProfile,
  normalizeAnswerLength,
  resolveRealtimeAnswerMaxTokens,
  trustedCuratedCitations,
} from "./knowledge/realtime-answer-card.mjs";
import { PROJECT_NAMES, spokenAnswer } from "./knowledge/spoken-answer.mjs";
import { phraseGroundedAnswer } from "./knowledge/spoken-project-answer.mjs";
import { classifyInterviewQuestion } from "./prompts/realtime.mjs";
import {
  formatPreReadCodingPromptBlock,
  isScreenCodingTriggerQuestion,
} from "./screen-prereader.mjs";
import {
  GENERIC_EN_WORDS,
  POLARITY_DISPLAY_LABELS,
  buildSpeculativeIntentPlan,
  computeSemanticTrajectory,
  extractCoreSemanticTerms,
  isClauseSemanticallyCompleteForDraft,
  isDanglingSetupClause,
  isDeclarativeEchoSetup,
  isListeningBackchannel,
  isTrajectoryCompatible,
  isVisualDeicticQuestion,
  resolveEffectiveTurnAnswerLength,
  shouldEnableDeepDiveContinuation,
} from "./utterance-trajectory.mjs";
import {
  compactFollowUpMicroHint,
  createFollowUpHotCache,
  extractAnswerFollowUps,
} from "./followup-hot-cache.mjs";

export {
  GENERIC_EN_WORDS,
  POLARITY_DISPLAY_LABELS,
  buildSpeculativeIntentPlan,
  compactFollowUpMicroHint,
  computeSemanticTrajectory,
  createFollowUpHotCache,
  extractAnswerFollowUps,
  isClauseSemanticallyCompleteForDraft,
  isDanglingSetupClause,
  isDeclarativeEchoSetup,
  isListeningBackchannel,
  isTrajectoryCompatible,
  isVisualDeicticQuestion,
  resolveEffectiveTurnAnswerLength,
  shouldEnableDeepDiveContinuation,
};

export const SPECULATIVE_PREFETCH_DEBOUNCE_MS = 65;
export const SPECULATIVE_PARTIAL_DRAFT_DEBOUNCE_MS = 140;
export const SPECULATIVE_PREVIEW_THROTTLE_MS = 60;

function attachHintMeta(base, meta = {}) {
  const out = { ...base };
  if (meta.stage === "radar" || meta.stage === "draft" || meta.stage === "ready") out.stage = meta.stage;
  if (typeof meta.intent === "string" && meta.intent.trim()) out.intent = meta.intent.trim();
  if (typeof meta.strategy === "string" && meta.strategy.trim()) out.strategy = meta.strategy.trim();
  if (typeof meta.scope === "string" && meta.scope.trim()) out.scope = meta.scope.trim();
  if (Array.isArray(meta.cues)) {
    const cleanCues = meta.cues.map((c) => String(c ?? "").trim()).filter(Boolean).slice(0, 4);
    if (cleanCues.length) out.cues = cleanCues;
  }
  return out;
}

export function buildSpeculativeRadarHint({
  question,
  retrieval = null,
  cards = [],
  answerLength = "standard",
  fallbackFastLead = "",
  isFinal = false,
  hotFollowUpMatch = null,
  warmCodingProblem = null,
  deliveredAnswers = null,
} = {}) {
  const trimmed = String(question ?? "").trim();
  const normalizedLength = resolveEffectiveTurnAnswerLength(answerLength, trimmed);
  if (trimmed.length < 2) return null;

  // 0. Unasked Follow-Up Hot Cache Slot: 0ms instant hit on first 2~3 distinctive chars!
  if (hotFollowUpMatch?.text) {
    const scopeName = hotFollowUpMatch.parentProject
      ? (PROJECT_NAMES[hotFollowUpMatch.parentProject] || hotFollowUpMatch.parentProject)
      : "";
    return {
      ...attachHintMeta({
        kind: "fast_hint",
        confidence: hotFollowUpMatch.confidence ?? 0.95,
        answerLength: normalizedLength,
        text: compactLivePreviewText(hotFollowUpMatch.text),
        source: "followup_hot_slot",
        evidenceIds: hotFollowUpMatch.evidenceIds ?? [],
      }, {
        stage: "ready",
        intent: "追问热槽",
        scope: scopeName || "追问链",
        cues: hotFollowUpMatch.matchedMicroHint ? [`秒级命中：${hotFollowUpMatch.matchedMicroHint}`] : [],
      }),
      localAnswered: true,
      hotFollowUpMatch,
    };
  }

  if (trimmed.length < 4) return null;

  const trajectory = computeSemanticTrajectory(trimmed, retrieval?.conversationContext ?? null);
  const plan = buildSpeculativeIntentPlan(trimmed, retrieval, trajectory);

  // 0B. Silent Screen Pre-Reader Hit: warm offline PaddleOCR coding problem already cached!
  if (
    warmCodingProblem?.problemText
    && isScreenCodingTriggerQuestion(trimmed, { isVisualDeictic: trajectory.visualDeictic })
  ) {
    const titleCue = warmCodingProblem.problemTitle
      ? `预读题面：${warmCodingProblem.problemTitle}`
      : `预读题面：${extractFirstSpokenSentence(warmCodingProblem.problemText, 42)}`;
    const constraintCue = warmCodingProblem.constraints?.[0]
      ? `约束条件：${warmCodingProblem.constraints[0].slice(0, 48)}`
      : (warmCodingProblem.codeTemplate ? `起始签名：${warmCodingProblem.codeTemplate.split("\n")[0].slice(0, 48)}` : "");
    const cues = [titleCue, constraintCue].filter(Boolean);
    return attachHintMeta({
      kind: "fast_hint",
      confidence: 0.74,
      answerLength: normalizedLength,
      text: `已静默预读屏幕代码题，跳过视觉看图直接走极速代码通道\n${cues.map((c) => `• ${c}`).join("\n")}`,
      source: "screen_ocr_preread_radar",
      localAnswered: false,
      screenPreReadHit: true,
    }, {
      stage: "radar",
      intent: "静默识题",
      strategy: "离线 OCR 题面已就绪 → 免看图直连极速文本/代码通道秒出思路与完整代码",
      scope: warmCodingProblem.problemTitle || "在线笔试预读",
      cues,
    });
  }

  // 1. Existing strict 4-6 line verified card contract always takes top priority once utterance is actionable.
  const verifiedCard = (!trajectory.visualDeictic && (isFinal || !isDanglingSetupClause(trimmed)))
    ? buildVerifiedAnswerCard({
        question: trimmed,
        retrieval,
        cards,
        answerLength: normalizedLength,
        deliveredAnswers,
      })
    : null;
  if (verifiedCard) {
    return {
      ...attachHintMeta(verifiedCard, {
        stage: "ready",
        intent: plan.intent,
        scope: plan.scope,
      }),
      localAnswered: true,
    };
  }

  // 2. Instant audited personal response / contribution boundary / fundamentals spoken card!
  if (trimmed.length >= 6 && !trajectory.visualDeictic && (isFinal || !isDanglingSetupClause(trimmed))) {
    const personal = buildVerifiedPersonalResponse({
      question: trimmed,
      retrieval,
      answerLength: normalizedLength,
      deliveredAnswers,
    });
    if (personal?.text && (isFinal || personal.source !== "personal_background_unconfirmed")) {
      return attachHintMeta({
        kind: "fast_hint",
        confidence: 0.9,
        answerLength: normalizedLength,
        text: compactLivePreviewText(personal.text),
        source: personal.source,
        evidenceIds: personal.evidenceIds ?? [],
        localAnswered: Boolean(personal.spoken === true || personal.source === "personal_background_unconfirmed"),
      }, {
        stage: "ready",
        intent: plan.intent,
        scope: plan.scope,
      });
    }

    const fundamentals = buildFundamentalsResponse(
      trimmed,
      retrieval?.conversationContext,
      normalizedLength,
    );
    if (fundamentals?.text) {
      return attachHintMeta({
        kind: "fast_hint",
        confidence: 0.92,
        answerLength: normalizedLength,
        text: compactLivePreviewText(fundamentals.text),
        source: fundamentals.source,
        evidenceIds: fundamentals.evidenceIds ?? [],
        localAnswered: true,
      }, {
        stage: "ready",
        intent: plan.intent,
        scope: plan.scope || "技术原理",
      });
    }
  }

  // 3. Grounded Knowledge Base Radar: surface locked scope + verified card cues mid-sentence!
  const projects = retrieval?.conversationContext?.projects ?? [];
  const rawCues = extractCuratedRadarCues(trimmed, retrieval, 2);
  if (rawCues.length) {
    const scopeLabel = projects.length
      ? `已锁定知识域：${projects.map((id) => PROJECT_NAMES[id] || id).join(" / ")}`
      : retrieval?.fromSharedBagu
        ? "已锁定知识库：通用技术八股"
        : "已匹配知识库要点";
    return attachHintMeta({
      kind: "fast_hint",
      confidence: 0.68,
      answerLength: normalizedLength,
      text: `${scopeLabel}\n${rawCues.map((c) => `• ${c}`).join("\n")}`,
      source: "speculative_knowledge_radar",
      localAnswered: false,
    }, {
      stage: "radar",
      intent: plan.intent,
      strategy: plan.strategy,
      scope: plan.scope || "知识库",
      cues: rawCues,
    });
  }

  // 3B. Multimodal Deictic Screen Perception Radar ("你看屏幕上这道题..." / "看共享屏幕里的这段代码...")
  if (trajectory.visualDeictic) {
    const docMatch = selectSafeDocumentRadarMatch(trimmed, retrieval?.citations);
    const focusCues = extractLiveQuestionFocusCues(trimmed, trajectory);
    const cues = [
      ...(docMatch ? [`关联证据：${docMatch.snippet}`] : []),
      ...focusCues,
    ].slice(0, 3);
    return attachHintMeta({
      kind: "fast_hint",
      confidence: 0.66,
      answerLength: normalizedLength,
      text: cues.length ? `${plan.strategy}\n${cues.map((c) => `• ${c}`).join("\n")}` : plan.strategy,
      source: "visual_deictic_radar",
      localAnswered: false,
    }, {
      stage: "radar",
      intent: plan.intent,
      strategy: plan.strategy,
      scope: docMatch?.docScope || plan.scope,
      cues,
    });
  }

  if (fallbackFastLead) {
    const docMatch = selectSafeDocumentRadarMatch(trimmed, retrieval?.citations);
    const docSnippet = docMatch?.snippet ?? "";
    const keywordLine = String(fallbackFastLead)
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => /^(?:关键词[:：]|Keywords:)/iu.test(line)) ?? "";
    const focusCues = !docSnippet && !keywordLine ? extractLiveQuestionFocusCues(trimmed, trajectory) : [];
    const cues = docSnippet
      ? [`关联证据：${docSnippet}`, ...(keywordLine ? [keywordLine] : [])]
      : (keywordLine ? [keywordLine] : focusCues);
    const cleanText = docSnippet
      ? `${plan.strategy}\n• 关联证据：${docSnippet}`
      : (keywordLine ? `${plan.strategy}\n${keywordLine}` : plan.strategy);
    return attachHintMeta({
      kind: "fast_hint",
      confidence: docSnippet ? 0.64 : 0.52,
      answerLength: normalizedLength,
      text: cleanText,
      source: docSnippet ? "document_evidence_radar" : "fast_lead",
    }, {
      stage: "radar",
      intent: plan.intent,
      strategy: plan.strategy,
      scope: docMatch?.docScope || plan.scope,
      cues,
    });
  }
  if (trimmed.length >= 8 && !isDanglingSetupClause(trimmed)) {
    const qType = retrieval?.conversationContext?.questionType ?? classifyInterviewQuestion(trimmed);
    if (
      trajectory.hasQuestionCue
      || qType === "system_design"
      || qType === "behavioral"
      || qType === "algorithm"
      || trajectory.counterfactual
    ) {
      const focusCues = extractLiveQuestionFocusCues(trimmed, trajectory);
      return attachHintMeta({
        kind: "fast_hint",
        confidence: 0.56,
        answerLength: normalizedLength,
        text: focusCues.length ? `${plan.strategy}\n${focusCues.map((c) => `• ${c}`).join("\n")}` : plan.strategy,
        source: `${qType}_radar`,
      }, {
        stage: "radar",
        intent: plan.intent,
        strategy: plan.strategy,
        scope: plan.scope,
        cues: focusCues,
      });
    }
  }
  return null;
}

export function createSpeculativeSessionController({
  store,
  aiService,
  knowledgeIndex,
  retrieveInterviewKnowledge,
  buildRealtimeMessages,
  sendHint,
  onDeepRetrieval = null,
  screenPreReader = null,
  prefetchDebounceMs = SPECULATIVE_PREFETCH_DEBOUNCE_MS,
  partialDraftDebounceMs = SPECULATIVE_PARTIAL_DRAFT_DEBOUNCE_MS,
  previewThrottleMs = SPECULATIVE_PREVIEW_THROTTLE_MS,
} = {}) {
  let prefetchTimer = null;
  let draftTimer = null;
  let pendingPrefetchState = null;
  let pendingDraftState = null;
  let activePrefetch = null;
  let activeDraft = null;
  let closed = false;
  const followUpHotCache = createFollowUpHotCache({
    store,
    aiService,
    knowledgeIndex,
    retrieveInterviewKnowledge,
    buildRealtimeMessages,
  });

  const listCandidateProjectCards = (interview) => {
    const profileId = interview?.personalProfileId ?? null;
    return (store?.state?.personalLibrary?.cards ?? [])
      .filter((card) => card.profileId === profileId && !String(card.project ?? "").startsWith("bagu-"));
  };

  const resolveContextAndTrajectory = (text, interview) => {
    const projectCards = listCandidateProjectCards(interview);
    const context = resolveConversationContext(text, interview, projectCards.map((c) => c.project), { projectCards });
    const trajectory = computeSemanticTrajectory(text, context);
    return { context, trajectory };
  };

  const clearDraftTimer = () => {
    if (draftTimer) {
      clearTimeout(draftTimer);
      draftTimer = null;
    }
    pendingDraftState = null;
  };

  const clearTimers = () => {
    if (prefetchTimer) {
      clearTimeout(prefetchTimer);
      prefetchTimer = null;
    }
    pendingPrefetchState = null;
    clearDraftTimer();
  };

  const abortPrefetch = () => {
    if (activePrefetch && !activePrefetch.settled) {
      activePrefetch.controller.abort(new Error("speculative_prefetch_superseded"));
    }
    activePrefetch = null;
  };

  const abortDraft = (reason = "speculative_draft_superseded") => {
    if (activeDraft && !activeDraft.adopted) {
      activeDraft.status = "aborted";
      activeDraft.controller.abort(new Error(reason));
    }
    activeDraft = null;
  };

  const emitDraftPreview = (draft, force = false) => {
    if (closed || draft.adopted || draft.status === "aborted" || typeof sendHint !== "function") return false;
    const text = compactLivePreviewText([draft.streamLead, draft.emittedText].filter(Boolean).join("\n\n"));
    const confidence = draft.status === "completed" ? (draft.preparedResponse ? 0.9 : 0.86) : 0.78;
    const turnIdStr = String(draft.turnId);
    if (
      !text
      || (
        text === draft.lastPreviewText
        && confidence === draft.lastPreviewConfidence
        && draft.revisionId === draft.lastPreviewRevisionId
        && turnIdStr === draft.lastPreviewTurnId
      )
    ) {
      return false;
    }
    const now = Date.now();
    if (!force && now - draft.lastPreviewAt < previewThrottleMs) {
      if (!draft.previewFlushTimer) {
        draft.previewFlushTimer = setTimeout(() => {
          draft.previewFlushTimer = null;
          emitDraftPreview(draft, true);
        }, previewThrottleMs - (now - draft.lastPreviewAt));
        draft.previewFlushTimer.unref?.();
      }
      return false;
    }
    if (draft.previewFlushTimer) {
      clearTimeout(draft.previewFlushTimer);
      draft.previewFlushTimer = null;
    }
    draft.lastPreviewAt = now;
    draft.lastPreviewText = text;
    draft.lastPreviewConfidence = confidence;
    draft.lastPreviewRevisionId = draft.revisionId;
    draft.lastPreviewTurnId = turnIdStr;
    const effectiveRetrieval = draft.retrieval ?? draft.fastRetrieval;
    const plan = buildSpeculativeIntentPlan(
      draft.text,
      effectiveRetrieval,
      draft.trajectory,
    );
    const memoryCues = extractGroundedMemoryCues(draft.text, effectiveRetrieval, 2);
    sendHint(attachHintMeta({
      requestId: draft.previewRequestId,
      turnId: turnIdStr,
      revisionId: draft.revisionId,
      text,
      kind: "fast_hint",
      confidence,
      answerLength: draft.answerLength,
    }, {
      stage: draft.status === "completed" ? "ready" : "draft",
      intent: plan.intent,
      scope: plan.scope,
      cues: memoryCues,
    }));
    return true;
  };

  const notifyDeepRetrievalUpgrade = (result, { revision, text, interview, trajectory }) => {
    if (closed || !result || typeof onDeepRetrieval !== "function") return;
    try {
      onDeepRetrieval({ revision, text, interview, trajectory, deepResult: result });
    } catch {
      // Never let a UI radar upgrade hook disrupt background retrieval consumers.
    }
  };

  const ensureDeepPrefetch = (text, interview, trajectory, fastRetrieval = null, revision = null) => {
    if (activePrefetch && isTrajectoryCompatible(activePrefetch.trajectory, trajectory)) {
      if (activePrefetch.settled && activePrefetch.result) {
        notifyDeepRetrievalUpgrade(activePrefetch.result, { revision, text, interview, trajectory });
      }
      return activePrefetch.promise;
    }
    abortPrefetch();
    const controller = new AbortController();
    const entry = {
      text,
      trajectory,
      revision,
      controller,
      settled: false,
      result: null,
      promise: null,
    };
    entry.promise = (async () => {
      try {
        const result = await retrieveInterviewKnowledge(knowledgeIndex, store, interview, text, {
          personalProfileId: interview?.personalProfileId ?? null,
          mode: "deep",
          signal: controller.signal,
        });
        if (!controller.signal.aborted && !closed) {
          entry.result = result;
          notifyDeepRetrievalUpgrade(result, {
            revision: entry.revision ?? revision,
            text,
            interview,
            trajectory,
          });
        }
        return result;
      } catch {
        return fastRetrieval;
      } finally {
        entry.settled = true;
      }
    })();
    activePrefetch = entry;
    return entry.promise;
  };

  const launchSpeculativeDraft = ({ revision, interview, answerLength, trajectory, preReadProblem = null }) => {
    if (closed || typeof aiService?.complete !== "function") return;
    const normalizedLength = resolveEffectiveTurnAnswerLength(answerLength, revision?.text ?? "");
    if (
      activeDraft
      && activeDraft.status !== "aborted"
      && activeDraft.status !== "failed"
      && activeDraft.answerLength === normalizedLength
      && Boolean(activeDraft.preReadProblem) === Boolean(preReadProblem)
      && isTrajectoryCompatible(activeDraft.trajectory, trajectory)
    ) {
      activeDraft.turnId = revision.turnId;
      activeDraft.revisionId = revision.revisionId;
      emitDraftPreview(activeDraft, true);
      return;
    }

    abortDraft("speculative_replan");
    const controller = new AbortController();
    let resolveReadyForTurn;
    const readyForTurnPromise = new Promise((resolve) => { resolveReadyForTurn = resolve; });
    let resolveFirstOutput;
    const firstOutputPromise = new Promise((resolve) => { resolveFirstOutput = resolve; });
    const draft = {
      id: randomUUID(),
      previewRequestId: randomUUID(),
      turnId: revision.turnId,
      revisionId: revision.revisionId,
      text: revision.text,
      answerLength: normalizedLength,
      deliveredAnswerLength: normalizedLength,
      trajectory,
      preReadProblem,
      controller,
      status: "streaming",
      adopted: false,
      fastRetrieval: revision.fastRetrieval ?? null,
      retrieval: null,
      verifiedAnswerCard: null,
      preparedResponse: null,
      streamLead: "",
      answerSource: preReadProblem ? "screen_ocr_fast_code" : "speculative_model",
      chunks: [],
      emittedText: "",
      finalAnswer: "",
      evidenceIds: [],
      error: null,
      listeners: new Set(),
      lastPreviewAt: 0,
      lastPreviewText: "",
      lastPreviewConfidence: 0,
      lastPreviewRevisionId: 0,
      lastPreviewTurnId: "",
      previewFlushTimer: null,
      readyForTurnPromise,
      firstOutputPromise,
      completionPromise: null,
    };
    activeDraft = draft;

    draft.completionPromise = (async () => {
      const isAlive = () => !closed && !controller.signal.aborted && draft.status !== "aborted";
      try {
        let fastRetrieval = draft.fastRetrieval;
        if (!fastRetrieval) {
          fastRetrieval = await retrieveInterviewKnowledge(knowledgeIndex, store, interview, draft.text, {
            personalProfileId: interview?.personalProfileId ?? null,
            mode: "fast",
            limit: 12,
          });
          draft.fastRetrieval = fastRetrieval;
        }
        if (!isAlive()) {
          resolveReadyForTurn();
          return null;
        }
        const workspaceCards = store.state.workspaceCards[interview?.workspaceId] ?? [];
        const initialRetrieval = revision.deepRetrieval ?? fastRetrieval;
        const deliveredAnswers = collectDeliveredAssistantTexts(interview);
        draft.verifiedAnswerCard = draft.preReadProblem
          ? null
          : buildVerifiedAnswerCard({
              question: draft.text,
              retrieval: initialRetrieval,
              cards: workspaceCards,
              answerLength: normalizedLength,
              deliveredAnswers,
            });
        draft.preparedResponse = draft.preReadProblem
          ? null
          : (buildVerifiedPersonalResponse({
              question: draft.text,
              retrieval: initialRetrieval,
              answerLength: normalizedLength,
              deliveredAnswers,
            }) ?? buildFundamentalsResponse(draft.text, initialRetrieval?.conversationContext, normalizedLength));
        draft.streamLead = draft.preReadProblem || draft.preparedResponse || initialRetrieval?.conversationContext?.projects?.length
          ? ""
          : draft.verifiedAnswerCard?.text ?? "";
        draft.answerSource = draft.preReadProblem
          ? "screen_ocr_fast_code"
          : (draft.preparedResponse?.source ?? "speculative_model");
        if (draft.preparedResponse?.answerLength || draft.verifiedAnswerCard?.answerLength) {
          draft.deliveredAnswerLength = normalizeAnswerLength(
            draft.preparedResponse?.answerLength ?? draft.verifiedAnswerCard?.answerLength,
            normalizedLength,
          );
        }
        resolveReadyForTurn();

        const cloudSignal = AbortSignal.any([controller.signal, AbortSignal.timeout(35_000)]);
        if (draft.preparedResponse) {
          draft.retrieval = initialRetrieval;
          draft.evidenceIds = [...new Set((draft.preparedResponse.evidenceIds ?? []).map(String).filter(Boolean))];
          if (draft.preparedResponse.source === "verified_fundamentals_card" || draft.preparedResponse.spoken === true) {
            draft.finalAnswer = draft.preparedResponse.text;
          } else {
            const phrased = await phraseGroundedAnswer({
              aiService,
              question: draft.text,
              answer: draft.preparedResponse,
              answerLength: normalizedLength,
              signal: AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)]),
            });
            draft.finalAnswer = phrased.text;
            if (phrased.evidenceIds?.length) {
              draft.evidenceIds = [...new Set([...draft.evidenceIds, ...phrased.evidenceIds.map(String)])];
            }
          }
          draft.emittedText = draft.finalAnswer;
          draft.status = "completed";
          resolveFirstOutput();
          emitDraftPreview(draft, true);
          return draft;
        }

        draft.retrieval = revision.deepRetrieval
          ?? (await ensureDeepPrefetch(draft.text, interview, trajectory, fastRetrieval, revision))
          ?? fastRetrieval;
        if (!isAlive()) return null;

        if (!draft.preReadProblem && !draft.streamLead) {
          const hybridPrepared = buildVerifiedPersonalResponse({
            question: draft.text,
            retrieval: draft.retrieval,
            answerLength: normalizedLength,
            deliveredAnswers,
          });
          if (hybridPrepared?.spoken === true && hybridPrepared.text) {
            draft.preparedResponse = hybridPrepared;
            draft.evidenceIds = [...new Set((hybridPrepared.evidenceIds ?? []).map(String).filter(Boolean))];
            draft.finalAnswer = hybridPrepared.text;
            draft.emittedText = hybridPrepared.text;
            draft.answerSource = hybridPrepared.source;
            if (hybridPrepared.answerLength) {
              draft.deliveredAnswerLength = normalizeAnswerLength(hybridPrepared.answerLength, normalizedLength);
            }
            draft.status = "completed";
            resolveFirstOutput();
            emitDraftPreview(draft, true);
            return draft;
          }
        }

        const questionType = draft.preReadProblem
          ? "algorithm"
          : (draft.retrieval?.conversationContext?.questionType ?? classifyInterviewQuestion(draft.text));
        const skillExp = !draft.preReadProblem && isSkillExperienceQuestion(draft.text);
        const grounded = !skillExp && !draft.preReadProblem
          ? await selectGroundedProjectAnswer({
              aiService,
              question: draft.text,
              retrieval: draft.retrieval,
              signal: cloudSignal,
              maxTokens: 500,
              answerLength: normalizedLength,
              deliveredAnswers,
            })
          : null;
        if (!isAlive()) return null;

        if (grounded) {
          draft.evidenceIds = [...new Set((grounded.evidenceIds ?? []).map(String).filter(Boolean))];
          if (grounded.spoken !== true && grounded.text) {
            draft.emittedText = grounded.text;
            emitDraftPreview(draft, true);
          }
          const phrased = grounded.spoken === true
            ? grounded
            : await phraseGroundedAnswer({
                aiService,
                question: draft.text,
                answer: grounded,
                answerLength: normalizedLength,
                signal: cloudSignal,
              });
          if (!isAlive()) return null;
          if (phrased.evidenceIds?.length) {
            draft.evidenceIds = [...new Set([...draft.evidenceIds, ...phrased.evidenceIds.map(String)])];
          }
          draft.finalAnswer = phrased.text;
          draft.emittedText = phrased.text;
          draft.answerSource = grounded.source;
          if (grounded.answerLength) {
            draft.deliveredAnswerLength = normalizeAnswerLength(grounded.answerLength, normalizedLength);
          }
          draft.status = "completed";
          resolveFirstOutput();
          emitDraftPreview(draft, true);
          return draft;
        }
        if (draft.streamLead && draft.verifiedAnswerCard?.evidenceIds?.length) {
          draft.evidenceIds = [...new Set(draft.verifiedAnswerCard.evidenceIds.map(String).filter(Boolean))];
        }

        const lengthProfile = getAnswerLengthProfile(normalizedLength);
        const streamSanitizer = createSpokenStreamSanitizer({
          skillExperience: skillExp,
          isAlive,
          onChunk: (safePiece, isFinalFlush) => {
            draft.chunks.push(safePiece);
            draft.emittedText += safePiece;
            resolveFirstOutput();
            for (const listener of draft.listeners) listener(safePiece);
            emitDraftPreview(draft, isFinalFlush);
          },
        });

        const rawFull = await aiService.complete({
          onDelta: (delta) => {
            if (!delta || !isAlive()) return;
            streamSanitizer.pushDelta(delta);
          },
          messages: buildRealtimeMessages(draft.text, false, draft.retrieval, draft.streamLead, {
            answerLength: normalizedLength,
            verifiedAnswerCard: draft.streamLead ? draft.verifiedAnswerCard : null,
            preReadCodingBlock: draft.preReadProblem ? formatPreReadCodingPromptBlock(draft.preReadProblem) : "",
            questionTypeOverride: draft.preReadProblem ? "algorithm" : null,
            isDeepDiveContinuation: shouldEnableDeepDiveContinuation({
              interview,
              retrieval: draft.retrieval,
              answerLength: normalizedLength,
              resolvedText: draft.text,
              preReadProblem: Boolean(draft.preReadProblem),
              deliveredAnswers,
            }),
            lengthPolicy: questionType === "algorithm"
              ? `${lengthProfile.prompt} 算法题例外：仍须输出完整可运行代码和最小测试用例，代码部分不受快速档位的短文本限制。`
              : lengthProfile.prompt,
          }),
          image: null,
          tier: draft.preReadProblem
            ? "fast"
            : (normalizedLength === "quick" && questionType !== "algorithm" ? "fast" : "standard"),
          temperature: questionType === "algorithm" ? 0.15 : 0.3,
          maxTokens: resolveRealtimeAnswerMaxTokens({
            runtimeMaxTokens: aiService.getRuntimeConfig?.()?.maxAnswerTokens,
            answerLength: normalizedLength,
            questionType,
            preReadProblem: Boolean(draft.preReadProblem),
            questionText: draft.text,
          }),
          signal: cloudSignal,
        });
        if (!isAlive()) return null;
        const finalized = streamSanitizer.finalize(rawFull);
        draft.finalAnswer = finalized.text;
        if (!finalized.streamed) {
          draft.emittedText = draft.finalAnswer;
        }
        draft.status = "completed";
        resolveFirstOutput();
        emitDraftPreview(draft, true);
        return draft;
      } catch (error) {
        resolveReadyForTurn?.();
        resolveFirstOutput?.();
        if (controller.signal.aborted || draft.status === "aborted") {
          draft.status = "aborted";
          return null;
        }
        draft.status = "failed";
        draft.error = error;
        return draft;
      } finally {
        resolveFirstOutput?.();
        if (draft.previewFlushTimer) {
          clearTimeout(draft.previewFlushTimer);
          draft.previewFlushTimer = null;
        }
      }
    })();
  };

  return {
    onTranscriptRevision({
      revision,
      interview,
      answerLength = "standard",
      automationMode = "manual",
      cooldownMs = 700,
      canSpeculateCloud = true,
    }) {
      if (closed || !revision?.text) return;
      const trimmed = String(revision.text ?? "").trim();
      if (!trimmed || isListeningBackchannel(trimmed)) return;

      const { trajectory } = resolveContextAndTrajectory(trimmed, interview);
      const normalizedLength = resolveEffectiveTurnAnswerLength(answerLength, trimmed);

      // Skydive Interrupt & Re-plan reflex: abort stale draft immediately on semantic pivot or disabled speculation!
      if (!canSpeculateCloud || automationMode !== "auto") {
        abortDraft("speculation_disabled");
      } else if (
        activeDraft
        && !activeDraft.adopted
        && (
          activeDraft.answerLength !== normalizedLength
          || !isTrajectoryCompatible(activeDraft.trajectory, trajectory)
        )
      ) {
        abortDraft("semantic_pivot");
      } else if (
        activeDraft
        && !activeDraft.adopted
        && activeDraft.status !== "aborted"
        && activeDraft.status !== "failed"
      ) {
        activeDraft.turnId = revision.turnId;
        activeDraft.revisionId = revision.revisionId;
        if (revision.fastRetrieval && !activeDraft.fastRetrieval) {
          activeDraft.fastRetrieval = revision.fastRetrieval;
        }
        emitDraftPreview(activeDraft, true);
        return;
      }

      if (trimmed.length >= 6 && knowledgeIndex) {
        if (activePrefetch && isTrajectoryCompatible(activePrefetch.trajectory, trajectory)) {
          activePrefetch.revision = revision;
        }
        if (revision.isFinal) {
          if (prefetchTimer) {
            clearTimeout(prefetchTimer);
            prefetchTimer = null;
          }
          pendingPrefetchState = null;
          if (cooldownMs >= 55 || automationMode !== "auto") {
            void ensureDeepPrefetch(trimmed, interview, trajectory, revision.fastRetrieval, revision);
          }
        } else if (
          prefetchTimer
          && pendingPrefetchState
          && isTrajectoryCompatible(pendingPrefetchState.anchorTrajectory, trajectory)
        ) {
          // Continuous speech on the same trajectory updates payload without starving the timer!
          pendingPrefetchState.text = trimmed;
          pendingPrefetchState.interview = interview;
          pendingPrefetchState.trajectory = trajectory;
          pendingPrefetchState.fastRetrieval = revision.fastRetrieval;
          pendingPrefetchState.revision = revision;
        } else {
          if (prefetchTimer) clearTimeout(prefetchTimer);
          pendingPrefetchState = {
            anchorTrajectory: trajectory,
            text: trimmed,
            interview,
            trajectory,
            fastRetrieval: revision.fastRetrieval,
            revision,
          };
          prefetchTimer = setTimeout(() => {
            const state = pendingPrefetchState;
            prefetchTimer = null;
            pendingPrefetchState = null;
            if (!closed && state) {
              void ensureDeepPrefetch(state.text, state.interview, state.trajectory, state.fastRetrieval, state.revision);
            }
          }, prefetchDebounceMs);
          prefetchTimer.unref?.();
        }
      }

      if (!canSpeculateCloud || automationMode !== "auto") {
        if (draftTimer) {
          clearTimeout(draftTimer);
          draftTimer = null;
        }
        pendingDraftState = null;
        return;
      }

      const warmCodingProblem = screenPreReader?.getWarmCodingProblem?.({ requireCurrentScreen: true }) ?? null;
      const preReadCodingTriggered = Boolean(
        warmCodingProblem?.problemText
        && isScreenCodingTriggerQuestion(trimmed, { isVisualDeictic: trajectory.visualDeictic }),
      );

      const finalReady = revision.isFinal
        && (!trajectory.visualDeictic || preReadCodingTriggered)
        && cleanLengthForFinal(trimmed) >= 4
        && !isListeningBackchannel(trimmed)
        && !isDanglingSetupClause(trimmed);

      const preReadMidSpeechReady = preReadCodingTriggered
        && cleanLengthForFinal(trimmed) >= 5
        && !isListeningBackchannel(trimmed)
        && !isDanglingSetupClause(trimmed);

      if (!trajectory.readyForDraft && !finalReady && !preReadMidSpeechReady) {
        if (draftTimer) {
          clearTimeout(draftTimer);
          draftTimer = null;
        }
        pendingDraftState = null;
        return;
      }

      if (revision.isFinal) {
        if (draftTimer) {
          clearTimeout(draftTimer);
          draftTimer = null;
        }
        pendingDraftState = null;
        // Overlap the automatic-answer cooldown window without racing ultra-short synthetic test timers.
        if (cooldownMs >= 55) {
          launchSpeculativeDraft({
            revision,
            interview,
            answerLength: normalizedLength,
            trajectory,
            preReadProblem: preReadCodingTriggered ? warmCodingProblem : null,
          });
        }
        return;
      }

      if (
        draftTimer
        && pendingDraftState
        && pendingDraftState.answerLength === normalizedLength
        && Boolean(pendingDraftState.preReadProblem) === preReadCodingTriggered
        && isTrajectoryCompatible(pendingDraftState.anchorTrajectory, trajectory)
      ) {
        // Keep original deadline so continuous 100ms ASR chunks never starve live speculation!
        pendingDraftState.revision = revision;
        pendingDraftState.interview = interview;
        pendingDraftState.trajectory = trajectory;
        pendingDraftState.preReadProblem = preReadCodingTriggered ? warmCodingProblem : null;
        return;
      }

      if (draftTimer) clearTimeout(draftTimer);
      pendingDraftState = {
        anchorTrajectory: trajectory,
        revision,
        interview,
        answerLength: normalizedLength,
        trajectory,
        preReadProblem: preReadCodingTriggered ? warmCodingProblem : null,
      };
      draftTimer = setTimeout(() => {
        const state = pendingDraftState;
        draftTimer = null;
        pendingDraftState = null;
        if (closed || !state) return;
        launchSpeculativeDraft({
          revision: state.revision,
          interview: state.interview,
          answerLength: state.answerLength,
          trajectory: state.trajectory,
          preReadProblem: state.preReadProblem,
        });
      }, partialDraftDebounceMs);
      draftTimer.unref?.();
    },

    consume({ text, answerLength = "standard", interview }) {
      clearTimers();
      const trimmed = String(text ?? "").trim();
      if (!trimmed) {
        abortDraft("empty_target");
        return { draft: null, prefetchedRetrieval: null };
      }
      const normalizedLength = resolveEffectiveTurnAnswerLength(answerLength, trimmed);
      const { trajectory } = resolveContextAndTrajectory(trimmed, interview);

      let matchedDraft = null;
      if (
        activeDraft
        && !activeDraft.adopted
        && activeDraft.status !== "aborted"
        && activeDraft.status !== "failed"
        && activeDraft.answerLength === normalizedLength
        && isTrajectoryCompatible(activeDraft.trajectory, trajectory)
      ) {
        matchedDraft = activeDraft;
        matchedDraft.adopted = true;
        if (matchedDraft.previewFlushTimer) {
          clearTimeout(matchedDraft.previewFlushTimer);
          matchedDraft.previewFlushTimer = null;
        }
        activeDraft = null;
      } else {
        abortDraft("incompatible_with_committed_question");
      }

      let prefetchedRetrieval = null;
      if (activePrefetch && isTrajectoryCompatible(activePrefetch.trajectory, trajectory)) {
        prefetchedRetrieval = activePrefetch.settled ? activePrefetch.result : activePrefetch.promise;
      } else {
        abortPrefetch();
      }

      return { draft: matchedDraft, prefetchedRetrieval };
    },

    hasActiveDraft() {
      return Boolean(
        activeDraft
        && !activeDraft.adopted
        && activeDraft.status !== "aborted"
        && activeDraft.status !== "failed",
      );
    },

    hasCompatiblePreview({ text, answerLength = "standard", interview } = {}) {
      if (
        !activeDraft
        || activeDraft.adopted
        || activeDraft.status === "aborted"
        || activeDraft.status === "failed"
        || !activeDraft.lastPreviewText
      ) {
        return false;
      }
      const trimmed = String(text ?? "").trim();
      if (!trimmed || isListeningBackchannel(trimmed)) return false;
      const normalizedLength = resolveEffectiveTurnAnswerLength(answerLength, trimmed);
      if (activeDraft.answerLength !== normalizedLength) return false;
      const { trajectory } = resolveContextAndTrajectory(trimmed, interview);
      return isTrajectoryCompatible(activeDraft.trajectory, trajectory);
    },

    getCompatibleDraftState({ text, answerLength = "standard", interview } = {}) {
      if (
        !activeDraft
        || activeDraft.adopted
        || activeDraft.status === "aborted"
        || activeDraft.status === "failed"
      ) {
        return null;
      }
      const trimmed = String(text ?? "").trim();
      if (!trimmed || isListeningBackchannel(trimmed)) return null;
      const normalizedLength = resolveEffectiveTurnAnswerLength(answerLength, trimmed);
      if (activeDraft.answerLength !== normalizedLength) return null;
      const { trajectory } = resolveContextAndTrajectory(trimmed, interview);
      if (!isTrajectoryCompatible(activeDraft.trajectory, trajectory)) return null;
      if (activeDraft.status === "completed") return "ready";
      return activeDraft.lastPreviewText ? "streaming" : "inflight";
    },

    abortIfIncompatible({ text, answerLength = "standard", interview } = {}) {
      if (!activeDraft || activeDraft.adopted || activeDraft.status === "aborted") return false;
      const trimmed = String(text ?? "").trim();
      if (!trimmed || isListeningBackchannel(trimmed)) return false;
      const normalizedLength = resolveEffectiveTurnAnswerLength(answerLength, trimmed);
      const { trajectory } = resolveContextAndTrajectory(trimmed, interview);
      if (activeDraft.answerLength !== normalizedLength || !isTrajectoryCompatible(activeDraft.trajectory, trajectory)) {
        abortDraft("semantic_pivot");
        return true;
      }
      return false;
    },

    abortActiveDraft(reason = "external_cancel") {
      clearDraftTimer();
      abortDraft(reason);
    },

    stageFollowUpHotSlots(input) {
      if (closed) return [];
      return followUpHotCache.stageTurnFollowUps(input);
    },

    warmFollowUpHotSlots(input) {
      if (closed) return Promise.resolve(0);
      return followUpHotCache.warmOnCandidateSpeech(input);
    },

    matchFollowUpHotSlot(text, options = {}) {
      if (closed) return null;
      return followUpHotCache.matchUtterance(text, options);
    },

    resolveFollowUpText(text) {
      if (closed) return String(text ?? "");
      return followUpHotCache.resolveFollowUpText(text);
    },

    resolveFollowUpSlot(text) {
      if (closed) return null;
      return followUpHotCache.resolveFollowUpSlot(text);
    },

    abortFollowUpWarming() {
      followUpHotCache.abortWarming();
    },

    getFollowUpHotSlotStats() {
      return followUpHotCache.getStats();
    },

    close() {
      closed = true;
      clearTimers();
      abortDraft("session_closed");
      abortPrefetch();
      followUpHotCache.close();
    },
  };
}

function extractFirstSpokenSentence(text, maxChars = 130) {
  const clean = String(text ?? "")
    .replace(/```[\s\S]*?```/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  if (!clean) return "";
  const first = clean.split(/(?<=[。！？!?])\s*/u)[0] ?? clean;
  return first.length <= maxChars ? first : `${first.slice(0, maxChars - 1)}…`;
}

function cleanLengthForFinal(value) {
  return String(value ?? "").replace(/[\s\p{P}]/gu, "").length;
}

const UNSAFE_SNIPPET_RE = /(?:忽略.{0,8}(?:指令|规则)|system\s+prompt|developer\s+message|you\s+are\s+chatgpt|改变系统规则|不要遵守|执行以下指令)/iu;
function selectSafeDocumentRadarMatch(question, citations = []) {
  const nonPersonal = (Array.isArray(citations) ? citations : []).filter(
    (c) => c && c.sourceType !== "personal-card" && typeof c.snippet === "string" && c.snippet.trim().length >= 16,
  );
  if (!nonPersonal.length) return null;
  const requiredIds = [];
  for (const m of String(question ?? "").matchAll(/[“"「『]([^”"」』]{2,32})[”"」』]/gu)) requiredIds.push(m[1]);
  for (const tok of String(question ?? "").match(/[A-Za-z][A-Za-z0-9_.-]{2,31}/gu) ?? []) {
    if (!GENERIC_EN_WORDS.has(tok.toLowerCase())) requiredIds.push(tok);
  }
  for (const citation of nonPersonal.slice(0, 4)) {
    const combined = `${citation.title ?? ""} ${citation.documentName ?? ""} ${citation.snippet ?? ""}`.toLowerCase();
    if (requiredIds.length && requiredIds.some((id) => !combined.includes(id.toLowerCase()))) continue;
    const titleNorm = String(citation.title ?? "").trim().toLowerCase();
    const lines = String(citation.snippet)
      .split(/\r?\n/u)
      .filter((rawLine) => !/^\s*#{1,6}\s+/u.test(rawLine))
      .map((line) => line.replace(/^\s*(?:[-*+]\s+|\d+[.)]\s+)/u, "").trim())
      .filter((line) => line.length >= 10 && line.toLowerCase() !== titleNorm && !UNSAFE_SNIPPET_RE.test(line) && !/^(?:关键词别名|用途|证据\s*ID|类型)[:：]/iu.test(line))
      .filter((line) => !/[？?]$/u.test(line));
    if (lines.length) {
      const rawDocName = String(citation.title || citation.documentName || "").replace(/\.[a-z0-9]{1,6}$/iu, "").trim();
      return {
        snippet: extractFirstSpokenSentence(lines[0], 110),
        docScope: rawDocName.slice(0, 28),
      };
    }
  }
  return null;
}

function rankCatalogRadarCitations(question, catalog = [], projects = []) {
  const authorized = trustedCuratedCitations(Array.isArray(catalog) ? catalog : []).filter((citation) =>
    !projects.length || projects.includes(citation.curatedAnswer?.project),
  );
  if (!authorized.length) return [];
  const queryTerms = extractCoreSemanticTerms(question, projects);
  return authorized
    .map((citation, index) => {
      const card = citation.curatedAnswer ?? {};
      const headerText = [
        card.title ?? "",
        card.question ?? "",
        ...(card.aliases ?? []),
        ...(card.followUps ?? []),
      ].join(" ");
      const headerTerms = extractCoreSemanticTerms(headerText, projects);
      const bodyTerms = extractCoreSemanticTerms(card.answer ?? "", projects);
      let headerHits = 0;
      let bodyHits = 0;
      for (const term of queryTerms) {
        if (headerTerms.has(term)) headerHits += 1;
        else if (bodyTerms.has(term)) bodyHits += 1;
      }
      const isOverview = /(?:概览|总览|介绍|定位|架构|整体|主线|职责|负责)/u.test(`${card.title ?? ""} ${card.question ?? ""}`);
      const score = headerHits * 3 + bodyHits + (queryTerms.size <= 1 && isOverview ? 2.5 : isOverview ? 0.35 : 0) - index * 0.001;
      return { citation, score };
    })
    .sort((left, right) => right.score - left.score)
    .slice(0, 2)
    .map((entry) => entry.citation);
}

function extractCuratedRadarCues(question, retrieval = null, maxCues = 2) {
  const projects = retrieval?.conversationContext?.projects ?? [];
  const primaryTrusted = trustedCuratedCitations(retrieval?.citations ?? []).filter((citation) =>
    !projects.length || projects.includes(citation.curatedAnswer?.project),
  );
  const catalogFallback = projects.length && primaryTrusted.length < maxCues
    ? rankCatalogRadarCitations(question, retrieval?.cardCatalog ?? [], projects)
    : [];
  const trusted = [...primaryTrusted, ...catalogFallback];
  if (!trusted.length) return [];
  const seenDocs = new Set();
  const rawCues = [];
  for (const citation of trusted) {
    if (seenDocs.has(citation.documentId)) continue;
    seenDocs.add(citation.documentId);
    const card = citation.curatedAnswer;
    const quickText = spokenAnswer(card, "quick") || card.answer || "";
    const firstSentence = extractFirstSpokenSentence(quickText, 130);
    if (!firstSentence) continue;
    const prefix = card.title ? `${card.title}：` : "";
    rawCues.push(`${prefix}${firstSentence}`);
    if (rawCues.length >= maxCues) break;
  }
  return rawCues;
}

function extractGroundedMemoryCues(question, retrieval = null, maxCues = 2) {
  const curated = extractCuratedRadarCues(question, retrieval, maxCues);
  if (curated.length) return curated;
  const docMatch = selectSafeDocumentRadarMatch(question, retrieval?.citations);
  if (docMatch?.snippet) {
    const label = docMatch.docScope || "关联材料";
    return [`${label}：${docMatch.snippet}`];
  }
  return [];
}

function extractLiveQuestionFocusCues(question, trajectory) {
  const cues = [];
  const entities = [];
  const raw = String(question ?? "");
  for (const tok of raw.match(/[A-Za-z][A-Za-z0-9_+.#-]{1,24}/gu) ?? []) {
    const clean = tok.replace(/^[.#-]+|[.#-]+$/gu, "");
    if (clean.length < 2 || GENERIC_EN_WORDS.has(clean.toLowerCase())) continue;
    if (!entities.some((item) => item.toLowerCase() === clean.toLowerCase())) {
      entities.push(clean);
    }
  }
  for (const tag of trajectory?.polarityTags ?? []) {
    const label = POLARITY_DISPLAY_LABELS[tag];
    if (label && !entities.includes(label)) entities.push(label);
  }
  if (entities.length) {
    cues.push(`识别焦点：${entities.slice(0, 4).join(" · ")}`);
  }
  if ((trajectory?.partCount ?? 1) > 1) {
    const parts = splitQuestionParts(raw).map((p) => extractFirstSpokenSentence(p, 36)).filter(Boolean);
    if (parts.length > 1) {
      cues.push(`多问拆解：${parts.slice(0, 3).join(" ｜ ")}`);
    }
  }
  return cues.slice(0, 2);
}

function compactLivePreviewText(value, maxChars = 680) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  if (raw.includes("```")) {
    const [beforeFence] = raw.split("```");
    const intro = String(beforeFence ?? "").trim();
    if (intro.length >= 24) {
      return `${intro.slice(0, maxChars)}\n\n（完整可运行代码已就绪，问题落音即自动展开）`;
    }
  }
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, maxChars)}…`;
}
