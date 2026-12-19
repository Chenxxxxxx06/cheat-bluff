import { randomUUID } from "node:crypto";
import { isoNow } from "./data-store.mjs";
import { isActivitySequence, sameIdentity, splitAnswer } from "./http-utils.mjs";
import { buildWorkspaceContext, formatKnowledgeContext, resolveWorkspaceLanguage, retrieveInterviewKnowledge } from "./workspace-preparation.mjs";
import { phraseGroundedAnswer } from "../knowledge/spoken-project-answer.mjs";
import { createSpokenStreamSanitizer, isSkillExperienceQuestion } from "../knowledge/answer-style.mjs";
import { selectGroundedProjectAnswer } from "../knowledge/grounded-project-answer.mjs";
import { buildFundamentalsResponse } from "../knowledge/fundamentals.mjs";
import { resolveConversationContext } from "../knowledge/conversation-context.mjs";
import { resolvePersonalProfile, formatPersonalProfile } from "../knowledge/personal-library.mjs";
import { buildVerifiedAnswerCard, buildVerifiedPersonalResponse, collectDeliveredAssistantTexts, getAnswerLengthProfile, normalizeAnswerLength, resolveRealtimeAnswerMaxTokens } from "../knowledge/realtime-answer-card.mjs";
import { buildRealtimeSystemPrompt, classifyInterviewQuestion } from "../prompts/realtime.mjs";
import { extractDynamicLexiconTerms, normalizeInterviewSpeechText } from "../asr-tech-lexicon.mjs";
import {
  buildSpeculativeRadarHint,
  computeSemanticTrajectory,
  createSpeculativeSessionController,
  extractAnswerFollowUps,
  isDeclarativeEchoSetup,
  isListeningBackchannel,
  isTrajectoryCompatible,
  isVisualDeicticQuestion,
  resolveEffectiveTurnAnswerLength,
  shouldEnableDeepDiveContinuation,
} from "../speculative-engine.mjs";
import {
  formatPreReadCodingPromptBlock,
  isDiagramOnlyQuestion,
  isScreenCodingTriggerQuestion,
} from "../screen-prereader.mjs";

import {
  BARGE_IN_CUE_RE,
  DEFAULT_AUTO_ANSWER_COOLDOWN_MS,
  LOCAL_PCM_EARLY_ENDPOINT_SILENCE_MS,
  SPECULATIVE_ZERO_GAP_READY_MS,
  SPECULATIVE_ZERO_GAP_STREAMING_MS,
  analyzeRealtimeStereoLevel,
  attenuateLeftChannelPcm,
  classifyStereoSpeakerActivity,
  computeTranscriptEchoOverlap,
  createPcmEarlyEndpointTracker,
  createStereoSpeakerTracker,
  isBackchannelFiller,
  isCompleteQuestionForEarlyEndpoint,
  isIncompleteSetupFragment,
  pushRecentChannelTranscript,
  resolveAutomaticAnswerDelay,
  resolveSpeculativeCommitDelayMs,
  sanitizeAsrStatusMessage,
  shouldSuppressAcousticEchoTranscript,
  smoothRealtimeAudioLevel,
  updatePcmEarlyEndpointTracker,
} from "./realtime-audio-endpoint.mjs";

export {
  DEFAULT_AUTO_ANSWER_COOLDOWN_MS,
  LOCAL_PCM_EARLY_ENDPOINT_SILENCE_MS,
  SPECULATIVE_ZERO_GAP_READY_MS,
  SPECULATIVE_ZERO_GAP_STREAMING_MS,
  analyzeRealtimeStereoLevel,
  classifyStereoSpeakerActivity,
  computeTranscriptEchoOverlap,
  createPcmEarlyEndpointTracker,
  createStereoSpeakerTracker,
  isBackchannelFiller,
  isCompleteQuestionForEarlyEndpoint,
  isIncompleteSetupFragment,
  resolveAutomaticAnswerDelay,
  resolveSpeculativeCommitDelayMs,
  shouldSuppressAcousticEchoTranscript,
  updatePcmEarlyEndpointTracker,
};

function formatAnswerHintPayload({ requestId = randomUUID(), turnId, revisionId, hint, fallbackLength = "standard" }) {
  const payload = {
    requestId,
    turnId: String(turnId),
    revisionId: Number.isInteger(revisionId) && revisionId > 0 ? revisionId : 1,
    text: hint.text,
    kind: hint.kind === "verified_card" ? "verified_card" : "fast_hint",
    confidence: hint.confidence ?? (hint.kind === "verified_card" ? 0.85 : 0.65),
    answerLength: hint.answerLength ?? fallbackLength,
  };
  if (hint.stage === "radar" || hint.stage === "draft" || hint.stage === "ready") payload.stage = hint.stage;
  if (typeof hint.intent === "string" && hint.intent.trim()) payload.intent = hint.intent.trim();
  if (typeof hint.strategy === "string" && hint.strategy.trim()) payload.strategy = hint.strategy.trim();
  if (typeof hint.scope === "string" && hint.scope.trim()) payload.scope = hint.scope.trim();
  if (Array.isArray(hint.cues)) {
    const cleanCues = hint.cues.map((c) => String(c ?? "").trim()).filter(Boolean).slice(0, 4);
    if (cleanCues.length) payload.cues = cleanCues;
  }
  return payload;
}

export function configureRealtimeSocket(socket, ticketRecord, store, aiService, asrService, knowledgeIndex, extraServices = {}) {
  const screenPreReader = extraServices?.screenPreReader ?? null;
  const releaseScreenPreReader = screenPreReader?.acquireSession?.() ?? null;
  const { reservation, resumed, session } = ticketRecord;
  // The desktop uses an exact-key validator for identity. Ticket metadata must
  // never leak into this object or it will close the connection with code 1002.
  const identity = {
    interviewId: reservation.interviewId,
    clientSessionId: reservation.clientSessionId,
    connectionId: reservation.connectionId,
    leaseGeneration: reservation.leaseGeneration,
  };
  let autoAnswerTimer = null;
  let autoAnswerDueAt = 0;
  let pendingAutoCaptureAbort = null;
  let pendingAutoCapturePromise = null;
  const cancelPendingAutoSchedule = () => {
    if (autoAnswerTimer) {
      clearTimeout(autoAnswerTimer);
      autoAnswerTimer = null;
    }
    autoAnswerDueAt = 0;
    if (pendingAutoCaptureAbort) {
      pendingAutoCaptureAbort.abort(new Error("auto_schedule_cancelled"));
      pendingAutoCaptureAbort = null;
    }
    pendingAutoCapturePromise = null;
  };
  let automationMode = "manual";
  let answerLength = normalizeAnswerLength(session.answerLength);
  session.answerLength = answerLength;
  let lastActivitySequence = -1;
  let latestFinalTranscriptId = session.latestFinalTranscriptId ?? null;
  const answerControllers = new Map();
  const pendingScreenshotCaptures = new Map();
  session.questionRevision ??= null;
  session.manualRevision ??= 0;
  session.manualLockedTurn ??= null;
  session.cancelledTurn ??= null;
  session.earlyCommittedTurn ??= null;
  session.lastHintTurnId ??= null;
  session.lastAnsweredQuestion ??= "";
  let asrManualOnly = false;
  const pcmEndpoint = createPcmEarlyEndpointTracker();

  const listInterviewProjectCards = (iv) => {
    const profileId = iv?.personalProfileId ?? null;
    return (store?.state?.personalLibrary?.cards ?? [])
      .filter((card) => card.profileId === profileId && !String(card.project ?? "").startsWith("bagu-"));
  };
  const computeTurnTrajectory = (text, iv) => {
    const projectCards = listInterviewProjectCards(iv);
    const ctx = resolveConversationContext(text, iv, projectCards.map((c) => c.project), { projectCards });
    return computeSemanticTrajectory(text, ctx);
  };
  const isTurnManuallyLocked = (turnId, text, iv) => {
    const activeManual = [...answerControllers.values()].some(
      (record) => record.triggerSource === "manual" && (
        record.inputMode !== "latest_media_transcript"
        || record.lockedTurnId === turnId
      ),
    );
    if (activeManual) return true;
    const locked = session.manualLockedTurn;
    if (!locked || locked.turnId !== turnId) return false;
    return isTrajectoryCompatible(locked.trajectory, computeTurnTrajectory(text, iv));
  };
  const isTurnUserCancelled = (turnId, text, iv) => {
    const cancelled = session.cancelledTurn;
    if (!cancelled || cancelled.turnId !== turnId) return false;
    return isTrajectoryCompatible(cancelled.trajectory, computeTurnTrajectory(text, iv));
  };

  const send = (type, payload) => {
    if (socket.readyState === 1) socket.send(JSON.stringify({ identity, type, payload }));
  };
  const requestLiveScreenshot = (requestId, signal) => {
    if (socket.readyState !== 1) return Promise.resolve(null);
    const configuredTimeout = Number(aiService.getRuntimeConfig?.()?.visionCaptureTimeoutMs);
    const timeoutMs = Number.isFinite(configuredTimeout)
      ? Math.min(4000, Math.max(80, Math.round(configuredTimeout)))
      : 1200;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        pendingScreenshotCaptures.delete(requestId);
        resolve(value);
      };
      const onAbort = () => finish(null);
      const timer = setTimeout(() => finish(null), timeoutMs);
      timer.unref?.();
      if (signal?.aborted) {
        finish(null);
        return;
      }
      signal?.addEventListener("abort", onAbort, { once: true });
      pendingScreenshotCaptures.set(requestId, { finish });
      send("answer_capture_screenshot_request", { requestId, timeoutMs });
    });
  };
  const speculative = createSpeculativeSessionController({
    store,
    aiService,
    knowledgeIndex,
    retrieveInterviewKnowledge,
    screenPreReader,
    buildRealtimeMessages: (resolvedText, hasScreenshot, retrieval, fastOpening, msgOptions) =>
      buildRealtimeMessages(store, reservation.interviewId, resolvedText, hasScreenshot, retrieval, fastOpening, msgOptions),
    sendHint: (hintPayload) => {
      if (answerControllers.size > 0) return;
      session.lastHintTurnId = hintPayload.turnId;
      send("answer_hint", hintPayload);
      if (hintPayload.stage === "ready" || hintPayload.stage === "draft") {
        if (tryCommitEarlyPcmEndpoint()) return;
      }
      if (
        autoAnswerTimer
        && (hintPayload.stage === "ready" || hintPayload.stage === "draft")
        && session.questionRevision?.isFinal
        && String(session.questionRevision.turnId) === String(hintPayload.turnId)
        && autoAnswerDueAt - Date.now() > SPECULATIVE_ZERO_GAP_STREAMING_MS + 15
      ) {
        scheduleAutomaticAnswer();
      }
    },
    onDeepRetrieval: ({ revision: prefetchedRevision, trajectory, deepResult, interview: prefetchedIv }) => {
      if (answerControllers.size > 0 || socket.readyState !== 1) return;
      const currentRev = session.questionRevision;
      if (!currentRev?.text) return;
      if (prefetchedRevision?.turnId && currentRev.turnId !== prefetchedRevision.turnId) return;
      const iv = prefetchedIv ?? store.state.interviews.find((item) => item.id === reservation.interviewId);
      if (!isTrajectoryCompatible(trajectory, computeTurnTrajectory(currentRev.text, iv))) return;
      currentRev.deepRetrieval = deepResult;
      if (String(currentRev.text).trim().length < 4) return;
      const bundle = iv?.workspaceId ? store.state.workspaceMaterials[iv.workspaceId] : null;
      const workspaceCards = store.state.workspaceCards[iv?.workspaceId] ?? [];
      const fallbackFastLead = buildFastAnswerLead(
        currentRev.text,
        deepResult,
        [],
        resolveWorkspaceLanguage(bundle, iv),
      );
      const deepHint = buildSpeculativeRadarHint({
        question: currentRev.text,
        retrieval: deepResult,
        cards: workspaceCards,
        answerLength,
        fallbackFastLead,
        isFinal: currentRev.isFinal,
        hotFollowUpMatch: currentRev.hotFollowUpMatch ?? null,
        warmCodingProblem: screenPreReader?.getWarmCodingProblem?.({ requireCurrentScreen: true }) ?? null,
        deliveredAnswers: collectDeliveredAssistantTexts(iv),
      });
      if (!deepHint?.text) return;
      const liveDraftActive = automationMode === "auto"
        && speculative.hasCompatiblePreview({ text: currentRev.text, answerLength, interview: iv });
      if (liveDraftActive && !deepHint.localAnswered) return;
      const prevHint = currentRev.lastRadarHint;
      const isUpgrade = !prevHint?.text
        || (deepHint.kind === "verified_card" && prevHint.kind !== "verified_card")
        || ((deepHint.confidence ?? 0) > (prevHint.confidence ?? 0) + 0.005)
        || (
          deepResult?.retrievalMode === "hybrid"
          && currentRev.fastRetrieval?.retrievalMode !== "hybrid"
          && deepHint.text !== prevHint.text
          && (deepHint.confidence ?? 0) >= (prevHint.confidence ?? 0)
        );
      if (!isUpgrade) return;
      currentRev.lastRadarHint = deepHint;
      session.lastHintTurnId = currentRev.turnId;
      send("answer_hint", formatAnswerHintPayload({
        turnId: currentRev.turnId,
        revisionId: currentRev.revisionId,
        hint: deepHint,
        fallbackLength: answerLength,
      }));
      if (deepHint.localAnswered) {
        currentRev.localCardAnswered = true;
        speculative.abortActiveDraft("upgraded_to_verified_local_card");
        if (tryCommitEarlyPcmEndpoint()) return;
        if (
          autoAnswerTimer
          && currentRev.isFinal
          && autoAnswerDueAt - Date.now() > SPECULATIVE_ZERO_GAP_READY_MS + 15
        ) {
          scheduleAutomaticAnswer();
        }
      }
    },
  });
  const interviewerOnlyAudio = () => aiService.getRuntimeConfig?.()?.interviewerOnlyAudio === true;
  let lastAudioLevelAt = 0;
  let lastCandidateSpeechAt = 0;
  let smoothedAudioLevel = null;
  const speakerTracker = createStereoSpeakerTracker();
  const recentMediaFinals = [];
  const recentRightTranscripts = [];
  const recentLeftTranscripts = [];
  const markMediaItemsAnswerStarted = (itemIds = []) => {
    if (!itemIds.length) return;
    const idSet = new Set(itemIds);
    for (const item of recentMediaFinals) {
      if (idSet.has(item.itemId)) item.answerStarted = true;
    }
  };
  const markMediaItemsSuperseded = (itemIds = []) => {
    if (!itemIds.length) return;
    const idSet = new Set(itemIds);
    for (const item of recentMediaFinals) {
      if (idSet.has(item.itemId)) item.superseded = true;
    }
  };
  const markMediaItemsCompleted = (itemIds = []) => {
    if (!itemIds.length) return;
    const idSet = new Set(itemIds);
    const priorIds = new Set(itemIds.length > 1 ? itemIds.slice(0, -1) : []);
    for (const item of recentMediaFinals) {
      if (idSet.has(item.itemId)) {
        item.answerStarted = true;
        item.answered = true;
      }
      if (priorIds.has(item.itemId)) item.mergedIntoFollowup = true;
    }
  };
  const emitAudioLevel = (bytes) => {
    const now = Date.now();
    const raw = analyzeRealtimeStereoLevel(bytes);
    if (!raw) return null;
    const speakerActivity = classifyStereoSpeakerActivity(raw, speakerTracker, now);
    updatePcmEarlyEndpointTracker(pcmEndpoint, raw, bytes?.byteLength ?? 0, speakerActivity, now);
    if (speakerActivity.isCandidateSpeaking) {
      lastCandidateSpeechAt = now;
      if (pcmEndpoint.candidateSpeakingFrames >= 2) {
        const currentIv = store.state.interviews.find((item) => item.id === reservation.interviewId);
        void speculative.warmFollowUpHotSlots({ interview: currentIv, answerLength });
      }
    }
    const effective = interviewerOnlyAudio()
      ? {
          microphone: { rms: 0, peak: 0 },
          systemAudio: raw.systemAudio,
        }
      : {
          microphone: speakerActivity.bleedSuppressed
            ? { rms: raw.microphone.rms * 0.2, peak: raw.microphone.peak * 0.2 }
            : raw.microphone,
          systemAudio: raw.systemAudio,
        };
    smoothedAudioLevel = smoothRealtimeAudioLevel(smoothedAudioLevel, effective);
    if (now - lastAudioLevelAt >= 80) {
      lastAudioLevelAt = now;
      send("audio_level", { ...smoothedAudioLevel, timestamp: now });
    }
    return speakerActivity;
  };

  function tryCommitEarlyPcmEndpoint() {
    if (asrManualOnly || automationMode !== "auto" || session.autoAnswerSent || answerControllers.size > 0 || socket.readyState !== 1) {
      return false;
    }
    const revision = session.questionRevision;
    if (!revision || revision.isFinal || revision.earlyEndpointCommitted || !revision.text?.trim()) {
      return false;
    }
    if (
      !pcmEndpoint.hadSpeech
      || pcmEndpoint.committedSpeechEpoch === pcmEndpoint.speechEpoch
      || pcmEndpoint.postSpeechSilentMs < LOCAL_PCM_EARLY_ENDPOINT_SILENCE_MS
    ) {
      return false;
    }
    const currentIv = store.state.interviews.find((item) => item.id === reservation.interviewId);
    const currentText = revision.text;
    if (
      isTurnUserCancelled(revision.turnId, currentText, currentIv)
      || isTurnManuallyLocked(revision.turnId, currentText, currentIv)
    ) {
      return false;
    }
    const trajectory = computeTurnTrajectory(currentText, currentIv);
    const rawTurnText = revision.rawTurnText ?? currentText;
    if (!isCompleteQuestionForEarlyEndpoint(rawTurnText, trajectory, {
      hasHotFollowUp: Boolean(revision.hotFollowUpMatch),
      hasPreReadCoding: Boolean(revision.preReadCodingProblem),
    })) {
      return false;
    }
    const draftState = speculative.getCompatibleDraftState({
      text: currentText,
      answerLength,
      interview: currentIv,
    });
    const hasReadyAnswer = draftState === "ready"
      || draftState === "streaming"
      || Boolean(revision.localCardAnswered)
      || Boolean(revision.lastRadarHint?.localAnswered)
      || Boolean(revision.hotFollowUpMatch?.text);
    if (!hasReadyAnswer) return false;

    cancelPendingAutoSchedule();
    pcmEndpoint.committedSpeechEpoch = pcmEndpoint.speechEpoch;
    revision.isFinal = true;
    revision.earlyEndpointCommitted = true;
    latestFinalTranscriptId = revision.turnId;
    session.latestFinalTranscriptId = revision.turnId;
    session.earlyCommittedTurn = {
      turnId: revision.turnId,
      trajectory,
    };
    const now = Date.now();
    const existingIdx = recentMediaFinals.findIndex((item) => item.itemId === revision.turnId);
    const prevEntry = existingIdx >= 0 ? recentMediaFinals[existingIdx] : null;
    const nextEntry = {
      itemId: revision.turnId,
      text: rawTurnText,
      at: now,
      answerStarted: true,
      answered: Boolean(prevEntry?.answered),
      superseded: false,
      mergedIntoFollowup: Boolean(prevEntry?.mergedIntoFollowup),
    };
    if (existingIdx >= 0) recentMediaFinals[existingIdx] = nextEntry;
    else recentMediaFinals.push(nextEntry);
    while (recentMediaFinals.length > 4) recentMediaFinals.shift();

    cancelSupersededAnswers(answerControllers, send, revision);
    session.autoAnswerSent = true;
    markMediaItemsAnswerStarted(revision.mergedItemIds ?? [revision.turnId]);
    const earlyRequestId = randomUUID();
    void emitAiAnswer(send, {
      requestId: earlyRequestId,
      text: "",
      useLatestMediaTranscript: true,
      includeScreenshot: false,
    }, reservation.interviewId, store, aiService, {
      triggerSource: "auto",
      sourceTranscriptId: latestFinalTranscriptId,
      controllers: answerControllers,
      knowledgeIndex,
      revision,
      isCurrent: () => isSameQuestionRevision(session.questionRevision, revision),
      onCompleted: () => markMediaItemsCompleted(revision.mergedItemIds ?? [revision.turnId]),
      fastRetrieval: revision.fastRetrieval,
      answerLength,
      speculative,
      screenPreReader,
      requestLiveScreenshot,
      onResolvedQuestion: (q) => { if (q) session.lastAnsweredQuestion = q; },
    });
    return true;
  }

  const asrSessions = [];
  const asrChannelStates = new Map();
  let lastAsrStatusPayload = null;
  const emitCombinedAsrStatus = (changedChannel = "all") => {
    const entries = [...asrChannelStates.entries()];
    const states = entries.map(([, state]) => state);
    if (!states.length) return;
    const attempt = Math.max(0, ...states.map((item) => item.attempt ?? 0));
    const readyStates = states.filter((item) => item.state === "ready" || item.state === "reconnected");
    let state;
    if (states.every((item) => item.manualOnly === true)) {
      state = "manual_only";
    } else if (readyStates.length === states.length) {
      state = states.some((item) => item.state === "reconnected") ? "reconnected" : "ready";
    } else if (readyStates.length > 0) {
      state = "degraded";
    } else if (states.some((item) => item.state === "reconnecting" || item.state === "failed")) {
      state = "reconnecting";
    } else {
      state = "connecting";
    }
    const changedState = asrChannelStates.get(changedChannel);
    const errorEntry = entries.findLast(([, item]) => item.message);
    const relevantEntry = (state === "ready" || state === "reconnected")
      ? entries.find(([channel]) => channel === changedChannel) ?? entries.at(-1)
      : errorEntry ?? entries.find(([channel]) => channel === changedChannel) ?? entries.at(-1);
    const relevant = relevantEntry?.[1] ?? changedState ?? states.at(-1);
    const statusChannel = relevantEntry?.[0] ?? changedChannel;
    asrManualOnly = state === "manual_only";
    if (asrManualOnly) {
      automationMode = "manual";
      session.autoAnswerSent = true;
      cancelPendingAutoSchedule();
    }
    const payload = {
      state,
      attempt,
      channel: statusChannel === "left" || statusChannel === "right" ? statusChannel : "all",
      mode: asrManualOnly ? "manual" : states.some((item) => item.fallback) ? "fallback" : "live",
      ...(relevant?.code ? { code: relevant.code } : {}),
      ...(relevant?.message ? { message: sanitizeAsrStatusMessage(relevant.message) } : {}),
      ...(typeof relevant?.recoverable === "boolean" ? { recoverable: relevant.recoverable } : {}),
      ...(relevant?.model ? { model: String(relevant.model).slice(0, 128) } : {}),
      ...(typeof relevant?.fallback === "boolean" ? { fallback: relevant.fallback } : {}),
      ...(Number.isSafeInteger(relevant?.nextRetryMs) && relevant.nextRetryMs >= 0
        ? { nextRetryMs: relevant.nextRetryMs }
        : {}),
    };
    const serialized = JSON.stringify(payload);
    if (serialized === lastAsrStatusPayload) return;
    lastAsrStatusPayload = serialized;
    send("asr_status", payload);
  };
  const activeChannels = interviewerOnlyAudio() ? ["right"] : ["right", "left"];
  for (const channel of activeChannels) {
    try {
      const asrSession = asrService.createSession({
        onStatus: (state, details = {}) => {
          const previous = asrChannelStates.get(channel);
          const isReady = state === "ready" || state === "reconnected";
          asrChannelStates.set(channel, {
            state: state === "ready" && details.attempt > 0 ? "reconnected" : state,
            attempt: details.attempt ?? 0,
            recoverable: details.recoverable,
            code: isReady ? undefined : details.code ?? previous?.code,
            message: isReady ? undefined : details.message ?? previous?.message,
            model: details.model,
            fallback: details.fallback === true,
            manualOnly: details.manualOnly === true,
            nextRetryMs: isReady ? undefined : details.nextRetryMs ?? previous?.nextRetryMs,
          });
          emitCombinedAsrStatus(channel);
        },
        onError: (message, details = {}) => {
          asrChannelStates.set(channel, {
            state: "failed",
            attempt: details.attempt ?? 0,
            recoverable: details.recoverable,
            code: details.code ?? "asr_provider_failed",
            message,
            model: details.model,
            fallback: details.fallback === true,
            manualOnly: details.manualOnly === true,
            nextRetryMs: details.nextRetryMs,
          });
          emitCombinedAsrStatus(channel);
        },
        onTranscript: (event) => {
          const now = Date.now();
          const currentIv = store.state.interviews.find((item) => item.id === reservation.interviewId);
          const dynamicTerms = extractDynamicLexiconTerms(store, currentIv);
          const normalizedSpeech = normalizeInterviewSpeechText(event.text, dynamicTerms);
          const normalizedEvent = { ...event, text: normalizedSpeech };
          const transcript = { channel, ...normalizedEvent };
          const latestAssistantAnswer = [...(currentIv?.answers ?? [])]
            .reverse()
            .find((msg) => msg.role === "assistant" && msg.content)?.content ?? "";
          const echoCheck = shouldSuppressAcousticEchoTranscript({
            channel,
            text: normalizedEvent.text,
            now,
            tracker: speakerTracker,
            recentRightTranscripts,
            recentLeftTranscripts,
            latestAssistantAnswer,
          });
          if (echoCheck.suppress) {
            return;
          }
          if (channel === "left" && normalizedEvent.text.trim()) {
            const bleedOnlyMic = now - (speakerTracker.lastBleedAt ?? 0) <= 1_400
              && now - (speakerTracker.lastGenuineCandidateMicAt ?? 0) > 1_400;
            if (!bleedOnlyMic) {
              lastCandidateSpeechAt = now;
              speakerTracker.lastCandidateSpeechAt = now;
              speakerTracker.lastGenuineCandidateMicAt = now;
              void speculative.warmFollowUpHotSlots({ interview: currentIv, answerLength });
            }
            pushRecentChannelTranscript(recentLeftTranscripts, normalizedEvent.itemId, normalizedEvent.text, now);
          } else if (channel === "right" && normalizedEvent.text.trim()) {
            pushRecentChannelTranscript(recentRightTranscripts, normalizedEvent.itemId, normalizedEvent.text, now);
          }
          const suppressBackchannel = channel === "right"
            && isBackchannelFiller(normalizedEvent.text)
            && (
              now - lastCandidateSpeechAt <= 5_000
              || answerControllers.size > 0
              || Boolean(session.questionRevision?.text)
              || (currentIv?.answers?.length ?? 0) > 0
            );
          if (suppressBackchannel) {
            send("asr_transcript", transcript);
            persistLocalTranscript(store, reservation.interviewId, transcript);
            return;
          }
          if (channel === "right") {
            const combined = buildCombinedMediaQuestion(
              recentMediaFinals,
              normalizedEvent.itemId,
              normalizedEvent.text,
              now,
              lastCandidateSpeechAt,
            );
            if (normalizedEvent.isFinal && normalizedEvent.text.trim()) {
              const existingIdx = recentMediaFinals.findIndex((item) => item.itemId === normalizedEvent.itemId);
              const prevEntry = existingIdx >= 0 ? recentMediaFinals[existingIdx] : null;
              const alreadyManuallyAnswered = session.manualLockedTurn?.turnId === normalizedEvent.itemId;
              const alreadyEarlyCommitted = session.earlyCommittedTurn?.turnId === normalizedEvent.itemId
                && isTrajectoryCompatible(
                  session.earlyCommittedTurn.trajectory,
                  computeTurnTrajectory(combined.text, currentIv),
                );
              const alreadyCancelled = session.cancelledTurn?.turnId === normalizedEvent.itemId;
              const nextEntry = {
                itemId: normalizedEvent.itemId,
                text: normalizedEvent.text,
                at: now,
                answerStarted: Boolean(alreadyManuallyAnswered || alreadyEarlyCommitted || prevEntry?.answerStarted),
                answered: Boolean(alreadyManuallyAnswered || prevEntry?.answered),
                superseded: Boolean(alreadyCancelled || prevEntry?.superseded),
                mergedIntoFollowup: Boolean(prevEntry?.mergedIntoFollowup),
              };
              if (existingIdx >= 0) recentMediaFinals[existingIdx] = nextEntry;
              else recentMediaFinals.push(nextEntry);
              while (recentMediaFinals.length > 4) recentMediaFinals.shift();
              if (alreadyEarlyCommitted) {
                latestFinalTranscriptId = normalizedEvent.itemId;
                session.latestFinalTranscriptId = normalizedEvent.itemId;
                send("asr_transcript", transcript);
                persistLocalTranscript(store, reservation.interviewId, transcript);
                return;
              }
            }
            if (
              session.earlyCommittedTurn?.turnId === normalizedEvent.itemId
              && isTrajectoryCompatible(
                session.earlyCommittedTurn.trajectory,
                computeTurnTrajectory(combined.text, currentIv),
              )
            ) {
              send("asr_transcript", transcript);
              persistLocalTranscript(store, reservation.interviewId, transcript);
              return;
            }
            const previous = session.questionRevision;
            const sameTurn = previous?.turnId === normalizedEvent.itemId;
            const changed = !sameTurn || previous?.text !== combined.text || previous?.isFinal !== normalizedEvent.isFinal;
            if (changed) {
              if (!normalizedEvent.isFinal) cancelPendingAutoSchedule();
              let earlyCommitInvalidated = false;
              if (!sameTurn) {
                speculative.abortFollowUpWarming();
                session.autoAnswerSent = false;
                session.manualLockedTurn = null;
                session.cancelledTurn = null;
                session.earlyCommittedTurn = null;
              } else {
                if (
                  session.earlyCommittedTurn?.turnId === normalizedEvent.itemId
                  && !isTrajectoryCompatible(session.earlyCommittedTurn.trajectory, computeTurnTrajectory(combined.text, currentIv))
                ) {
                  earlyCommitInvalidated = true;
                  session.earlyCommittedTurn = null;
                  session.autoAnswerSent = false;
                  const earlyMediaEntry = recentMediaFinals.find((item) => item.itemId === normalizedEvent.itemId);
                  if (earlyMediaEntry) {
                    earlyMediaEntry.answerStarted = false;
                    earlyMediaEntry.answered = false;
                  }
                }
                if (
                  session.manualLockedTurn?.turnId === normalizedEvent.itemId
                  && !isTurnManuallyLocked(normalizedEvent.itemId, combined.text, currentIv)
                ) {
                  session.manualLockedTurn = null;
                  session.autoAnswerSent = false;
                }
                if (
                  session.cancelledTurn?.turnId === normalizedEvent.itemId
                  && !isTurnUserCancelled(normalizedEvent.itemId, combined.text, currentIv)
                ) {
                  session.cancelledTurn = null;
                  session.autoAnswerSent = false;
                }
              }
              const carryDeepRetrieval = Boolean(
                sameTurn
                && previous?.deepRetrieval
                && previous?.text
                && isTrajectoryCompatible(
                  computeTurnTrajectory(previous.text, currentIv),
                  computeTurnTrajectory(combined.text, currentIv),
                ),
              );
              const hotFollowUpMatch = speculative.matchFollowUpHotSlot(combined.text, {
                answerLength,
                interview: currentIv,
              });
              const warmCodingProblem = screenPreReader?.getWarmCodingProblem?.({ requireCurrentScreen: true }) ?? null;
              const preReadCodingProblem = warmCodingProblem?.problemText
                && isScreenCodingTriggerQuestion(combined.text, { isVisualDeictic: isVisualDeicticQuestion(combined.text) })
                ? warmCodingProblem
                : null;
              session.questionRevision = {
                sessionId: reservation.clientSessionId,
                turnId: normalizedEvent.itemId,
                revisionId: sameTurn ? previous.revisionId + 1 : 1,
                text: combined.text,
                rawTurnText: normalizedEvent.text,
                mergedItemIds: combined.itemIds,
                isFinal: Boolean(normalizedEvent.isFinal),
                fastRetrieval: null,
                deepRetrieval: carryDeepRetrieval ? previous.deepRetrieval : null,
                lastRadarHint: carryDeepRetrieval ? previous.lastRadarHint : null,
                localCardAnswered: Boolean(hotFollowUpMatch || (carryDeepRetrieval && previous?.lastRadarHint?.localAnswered)),
                hotFollowUpMatch,
                preReadCodingProblem,
              };
              const revision = session.questionRevision;
              const interview = currentIv;
              speculative.abortIfIncompatible({ text: combined.text, answerLength, interview });
              if (earlyCommitInvalidated && answerControllers.size > 0) {
                cancelSupersededAnswers(answerControllers, send, revision);
              }
              if (
                answerControllers.size > 0
                && !isTurnManuallyLocked(revision.turnId, combined.text, interview)
                && shouldInterruptActiveAnswerOnBargeIn({
                  answerControllers,
                  turnId: revision.turnId,
                  rawTurnText: normalizedEvent.text,
                  combinedText: combined.text,
                  interview,
                  computeTurnTrajectory,
                })
              ) {
                session.autoAnswerSent = false;
                const combinedIdSet = new Set(revision.mergedItemIds ?? [revision.turnId]);
                for (const activeRecord of answerControllers.values()) {
                  const oldIds = (activeRecord.revision?.mergedItemIds ?? [activeRecord.revision?.turnId])
                    .filter((id) => id && !combinedIdSet.has(id));
                  markMediaItemsSuperseded(oldIds);
                }
                cancelSupersededAnswers(answerControllers, send, revision);
              }
              const effectiveCooldownMs = resolveAutomaticAnswerDelay(
                revision.rawTurnText ?? revision.text,
                aiService.getRuntimeConfig?.().autoAnswerCooldownMs,
              );
              // 0ms Instant Hot-Slot Preview even on first 2~3 distinctive characters!
              if (hotFollowUpMatch?.text && !isTurnUserCancelled(revision.turnId, combined.text, interview) && answerControllers.size === 0) {
                const instantHotHint = buildSpeculativeRadarHint({
                  question: combined.text,
                  answerLength,
                  isFinal: revision.isFinal,
                  hotFollowUpMatch,
                });
                if (instantHotHint?.text) {
                  revision.lastRadarHint = instantHotHint;
                  revision.localCardAnswered = true;
                  session.lastHintTurnId = revision.turnId;
                  send("answer_hint", formatAnswerHintPayload({
                    turnId: revision.turnId,
                    revisionId: revision.revisionId,
                    hint: instantHotHint,
                    fallbackLength: answerLength,
                  }));
                }
              }
              void retrieveInterviewKnowledge(knowledgeIndex, store, interview, combined.text, { mode: "fast", limit: 12 })
                .then((result) => {
                  if (!isSameQuestionRevision(session.questionRevision, revision)) return;
                  revision.fastRetrieval = result;
                  const effectiveRetrieval = revision.deepRetrieval ?? result;
                  let localCardAnswered = Boolean(revision.hotFollowUpMatch);
                  let radarHint = revision.hotFollowUpMatch ? revision.lastRadarHint : null;
                  if (!revision.hotFollowUpMatch && String(combined.text ?? "").trim().length >= 4) {
                    const bundle = interview?.workspaceId ? store.state.workspaceMaterials[interview.workspaceId] : null;
                    const workspaceCards = store.state.workspaceCards[interview?.workspaceId] ?? [];
                    const fallbackFastLead = buildFastAnswerLead(
                      combined.text,
                      effectiveRetrieval,
                      [],
                      resolveWorkspaceLanguage(bundle, interview),
                    );
                    radarHint = buildSpeculativeRadarHint({
                      question: combined.text,
                      retrieval: effectiveRetrieval,
                      cards: workspaceCards,
                      answerLength,
                      fallbackFastLead,
                      isFinal: revision.isFinal,
                      warmCodingProblem: revision.preReadCodingProblem,
                      deliveredAnswers: collectDeliveredAssistantTexts(interview),
                    });
                    localCardAnswered = Boolean(radarHint?.localAnswered);
                    revision.localCardAnswered = localCardAnswered;
                  }
                  const turnCancelled = isTurnUserCancelled(revision.turnId, combined.text, interview);
                  const turnLocked = turnCancelled || isTurnManuallyLocked(revision.turnId, combined.text, interview);
                  if (!revision.isFinal && tryCommitEarlyPcmEndpoint()) {
                    return;
                  }
                  if (
                    localCardAnswered
                    && revision.isFinal
                    && automationMode === "auto"
                    && !asrManualOnly
                    && !session.autoAnswerSent
                    && !turnLocked
                    && answerControllers.size === 0
                    && autoAnswerTimer
                  ) {
                    scheduleAutomaticAnswer();
                  }
                  const canSpeculateCloud = !localCardAnswered && !asrManualOnly && !session.autoAnswerSent && !turnLocked && answerControllers.size === 0;
                  const keepLiveDraftPreview = canSpeculateCloud
                    && automationMode === "auto"
                    && speculative.hasCompatiblePreview({ text: combined.text, answerLength, interview });
                  if (!revision.hotFollowUpMatch && radarHint?.text && !keepLiveDraftPreview && !turnCancelled) {
                    revision.lastRadarHint = radarHint;
                    session.lastHintTurnId = revision.turnId;
                    send("answer_hint", formatAnswerHintPayload({
                      turnId: revision.turnId,
                      revisionId: revision.revisionId,
                      hint: radarHint,
                      fallbackLength: answerLength,
                    }));
                  }
                  speculative.onTranscriptRevision({
                    revision,
                    interview,
                    answerLength,
                    automationMode,
                    cooldownMs: effectiveCooldownMs,
                    canSpeculateCloud,
                  });
                  if (!turnCancelled && !radarHint?.text && !keepLiveDraftPreview && !speculative.hasActiveDraft() && session.lastHintTurnId === revision.turnId && answerControllers.size === 0) {
                    send("answer_hint", formatAnswerHintPayload({
                      turnId: revision.turnId,
                      revisionId: revision.revisionId,
                      hint: {
                        text: "已检测到提问补充或方向切换，正在重新锁定问题焦点…",
                        kind: "fast_hint",
                        confidence: 0.45,
                        answerLength,
                        stage: "radar",
                        intent: "焦点切换",
                        strategy: "检测到新约束或方向转换，正在重新对齐问题上下文",
                      },
                      fallbackLength: answerLength,
                    }));
                  }
                })
                .catch(() => undefined);
            }
          }
          if (channel === "right" && normalizedEvent.isFinal) {
            latestFinalTranscriptId = normalizedEvent.itemId;
            session.latestFinalTranscriptId = normalizedEvent.itemId;
            const turnText = session.questionRevision?.text ?? normalizedEvent.text;
            const manualTurnLocked = isTurnManuallyLocked(normalizedEvent.itemId, turnText, currentIv)
              || isTurnUserCancelled(normalizedEvent.itemId, turnText, currentIv);
            if (!manualTurnLocked) {
              session.autoAnswerSent = false;
              cancelSupersededAnswers(answerControllers, send, session.questionRevision);
            }
          }
          send("asr_transcript", transcript);
          persistLocalTranscript(store, reservation.interviewId, transcript);
          if (channel === "right" && normalizedEvent.isFinal && automationMode === "auto") scheduleAutomaticAnswer();
        },
      }, { channel });
      asrSession.channel = channel;
      asrSessions.push(asrSession);
    } catch (error) {
      asrChannelStates.set(channel, {
        state: "failed",
        attempt: 0,
        recoverable: false,
        code: error?.code ?? "asr_configuration_failed",
        message: error?.publicMessage ?? error?.message ?? "实时语音识别初始化失败。",
        fallback: false,
        manualOnly: true,
      });
    }
  }
  emitCombinedAsrStatus("all");

  const scheduleAutomaticAnswer = () => {
    if (asrManualOnly || automationMode !== "auto" || session.autoAnswerSent) return;
    const activeRevision = session.questionRevision;
    const currentText = activeRevision?.text ?? "";
    const currentIv = store.state.interviews.find((item) => item.id === reservation.interviewId);
    if (
      activeRevision?.turnId
      && (
        isTurnUserCancelled(activeRevision.turnId, currentText, currentIv)
        || isTurnManuallyLocked(activeRevision.turnId, currentText, currentIv)
      )
    ) {
      return;
    }
    cancelPendingAutoSchedule();
    const draftState = speculative.getCompatibleDraftState({
      text: currentText,
      answerLength,
      interview: currentIv,
    });
    const cooldownMs = resolveSpeculativeCommitDelayMs({
      rawTurnText: activeRevision?.rawTurnText ?? currentText,
      fullText: currentText,
      configuredMs: aiService.getRuntimeConfig?.().autoAnswerCooldownMs,
      draftState,
      localCardAnswered: Boolean(
        activeRevision?.localCardAnswered
        || activeRevision?.lastRadarHint?.localAnswered
        || activeRevision?.hotFollowUpMatch,
      ),
      preReadCodingReady: Boolean(activeRevision?.preReadCodingProblem),
    });
    const scheduledRequestId = randomUUID();
    let captureAbort = null;
    let capturePromise = null;
    if (isVisualDeicticQuestion(currentText) && !activeRevision?.preReadCodingProblem && socket.readyState === 1) {
      captureAbort = new AbortController();
      capturePromise = requestLiveScreenshot(scheduledRequestId, captureAbort.signal);
      pendingAutoCaptureAbort = captureAbort;
      pendingAutoCapturePromise = capturePromise;
    }
    autoAnswerDueAt = Date.now() + cooldownMs;
    autoAnswerTimer = setTimeout(() => {
      autoAnswerTimer = null;
      autoAnswerDueAt = 0;
      pendingAutoCaptureAbort = null;
      pendingAutoCapturePromise = null;
      if (asrManualOnly || automationMode !== "auto" || session.autoAnswerSent || socket.readyState !== 1) {
        captureAbort?.abort(new Error("auto_schedule_skipped"));
        return;
      }
      const revision = session.questionRevision;
      if (!revision?.isFinal) {
        captureAbort?.abort(new Error("revision_not_final"));
        return;
      }
      cancelSupersededAnswers(answerControllers, send, revision);
      session.autoAnswerSent = true;
      markMediaItemsAnswerStarted(revision.mergedItemIds ?? [revision.turnId]);
      void emitAiAnswer(send, {
        requestId: scheduledRequestId,
        text: "",
        useLatestMediaTranscript: true,
        includeScreenshot: false,
      }, reservation.interviewId, store, aiService, {
        triggerSource: "auto",
        sourceTranscriptId: latestFinalTranscriptId,
        controllers: answerControllers,
        knowledgeIndex,
        revision,
        isCurrent: () => isSameQuestionRevision(session.questionRevision, revision),
        onCompleted: () => markMediaItemsCompleted(revision.mergedItemIds ?? [revision.turnId]),
        fastRetrieval: revision.fastRetrieval,
        answerLength,
        speculative,
        screenPreReader,
        requestLiveScreenshot,
        prefetchedScreenshotPromise: capturePromise,
        prefetchedScreenshotAbort: captureAbort,
        onResolvedQuestion: (q) => { if (q) session.lastAnsweredQuestion = q; },
      });
    }, cooldownMs);
    autoAnswerTimer.unref?.();
  };

  const cleanup = () => {
    cancelPendingAutoSchedule();
    releaseScreenPreReader?.();
    speculative.close();
    for (const pending of pendingScreenshotCaptures.values()) pending.finish(null);
    pendingScreenshotCaptures.clear();
    for (const asrSession of asrSessions) asrSession.close();
    for (const record of answerControllers.values()) record.controller.abort();
    answerControllers.clear();
  };

  send("connection_ready", {
    serverObservedAt: isoNow(),
    ownerExpiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    resumed,
    heartbeatIntervalMs: 5000,
    activityIntervalMs: 1000,
    maxActivityGapMs: 15000,
  });

  socket.on("message", (bytes, isBinary) => {
    if (isBinary) {
      const speakerActivity = emitAudioLevel(bytes);
      tryCommitEarlyPcmEndpoint();
      const gatedLeftBytes = speakerActivity?.bleedSuppressed && asrSessions.some((s) => s.channel === "left")
        ? attenuateLeftChannelPcm(bytes, 0.08)
        : null;
      for (const asrSession of asrSessions) {
        asrSession.pushStereoPcm(asrSession.channel === "left" && gatedLeftBytes ? gatedLeftBytes : bytes);
      }
      return;
    }
    let frame;
    try {
      frame = JSON.parse(bytes.toString("utf8"));
    } catch {
      socket.close(1002, "Invalid JSON");
      return;
    }
    if (!sameIdentity(frame.identity, identity)) {
      socket.close(1008, "Identity mismatch");
      return;
    }
    if (frame.type === "heartbeat") {
      if (!isActivitySequence(frame.payload?.sequence)) {
        socket.close(1002, "Invalid heartbeat");
        return;
      }
      send("heartbeat_ack", { sequence: frame.payload.sequence, serverObservedAt: isoNow() });
      return;
    }
    if (frame.type === "client_activity") {
      if (!isActivitySequence(frame.payload?.sequence)) {
        socket.close(1002, "Invalid client activity");
        return;
      }
      lastActivitySequence = Math.max(lastActivitySequence, frame.payload.sequence);
      send("client_activity_ack", {
        sequence: frame.payload.sequence,
        serverObservedAt: isoNow(),
        accepted: true,
        billableMsAccrued: Math.max(0, (lastActivitySequence + 1) * 1000),
        // This is a protocol compatibility field, not a purchased quota. The
        // local edition does not decrement or display it.
        sessionSecondsRemaining: 2_147_483_647,
      });
      return;
    }
    if (frame.type === "answer_settings") {
      const prevMode = automationMode;
      const prevLength = answerLength;
      automationMode = frame.payload?.automationMode === "auto" && !asrManualOnly ? "auto" : "manual";
      answerLength = normalizeAnswerLength(frame.payload?.answerLength, answerLength);
      session.answerLength = answerLength;
      if (automationMode !== "auto" && prevMode === "auto") speculative.abortActiveDraft("switched_to_manual");
      const activeRev = session.questionRevision;
      if (
        activeRev?.text
        && !session.autoAnswerSent
        && answerControllers.size === 0
        && (answerLength !== prevLength || automationMode !== prevMode)
      ) {
        const currentIv = store.state.interviews.find((item) => item.id === reservation.interviewId);
        activeRev.hotFollowUpMatch = speculative.matchFollowUpHotSlot(activeRev.text, {
          answerLength,
          interview: currentIv,
        });
        const effectiveRetrieval = activeRev.deepRetrieval ?? activeRev.fastRetrieval;
        let localCardAnswered = Boolean(activeRev.hotFollowUpMatch);
        let radarHint = null;
        if (activeRev.hotFollowUpMatch?.text) {
          radarHint = buildSpeculativeRadarHint({
            question: activeRev.text,
            answerLength,
            isFinal: activeRev.isFinal,
            hotFollowUpMatch: activeRev.hotFollowUpMatch,
          });
          localCardAnswered = Boolean(radarHint?.localAnswered);
        } else if (effectiveRetrieval && String(activeRev.text).trim().length >= 4) {
          const bundle = currentIv?.workspaceId ? store.state.workspaceMaterials[currentIv.workspaceId] : null;
          const workspaceCards = store.state.workspaceCards[currentIv?.workspaceId] ?? [];
          const fallbackFastLead = buildFastAnswerLead(
            activeRev.text,
            effectiveRetrieval,
            [],
            resolveWorkspaceLanguage(bundle, currentIv),
          );
          radarHint = buildSpeculativeRadarHint({
            question: activeRev.text,
            retrieval: effectiveRetrieval,
            cards: workspaceCards,
            answerLength,
            fallbackFastLead,
            isFinal: activeRev.isFinal,
            warmCodingProblem: activeRev.preReadCodingProblem ?? null,
            deliveredAnswers: collectDeliveredAssistantTexts(currentIv),
          });
          localCardAnswered = Boolean(radarHint?.localAnswered);
        }
        activeRev.localCardAnswered = localCardAnswered;
        const turnCancelled = isTurnUserCancelled(activeRev.turnId, activeRev.text, currentIv);
        const turnLocked = turnCancelled || isTurnManuallyLocked(activeRev.turnId, activeRev.text, currentIv);
        const canSpeculateCloud = !localCardAnswered && !asrManualOnly && !session.autoAnswerSent && !turnLocked && answerControllers.size === 0;
        const keepLiveDraftPreview = canSpeculateCloud
          && automationMode === "auto"
          && speculative.hasCompatiblePreview({ text: activeRev.text, answerLength, interview: currentIv });
        if (radarHint?.text && !keepLiveDraftPreview && !turnCancelled) {
          activeRev.lastRadarHint = radarHint;
          session.lastHintTurnId = activeRev.turnId;
          send("answer_hint", formatAnswerHintPayload({
            turnId: activeRev.turnId,
            revisionId: activeRev.revisionId,
            hint: radarHint,
            fallbackLength: answerLength,
          }));
        }
        speculative.onTranscriptRevision({
          revision: activeRev,
          interview: currentIv,
          answerLength,
          automationMode,
          cooldownMs: resolveAutomaticAnswerDelay(
            activeRev.rawTurnText ?? activeRev.text,
            aiService.getRuntimeConfig?.().autoAnswerCooldownMs,
          ),
          canSpeculateCloud,
        });
      }
      if (latestFinalTranscriptId && session.questionRevision?.isFinal) scheduleAutomaticAnswer();
      return;
    }
    if (frame.type === "answer_trigger") {
      cancelPendingAutoSchedule();
      session.autoAnswerSent = true;
      session.cancelledTurn = null;
      const useMedia = Boolean(frame.payload.useLatestMediaTranscript && !frame.payload.text?.trim() && session.questionRevision);
      const capturedMediaRevision = useMedia ? session.questionRevision : null;
      if (capturedMediaRevision?.turnId && capturedMediaRevision?.text) {
        const currentIv = store.state.interviews.find((item) => item.id === reservation.interviewId);
        session.manualLockedTurn = {
          turnId: capturedMediaRevision.turnId,
          trajectory: computeTurnTrajectory(capturedMediaRevision.text, currentIv),
        };
        markMediaItemsAnswerStarted(capturedMediaRevision.mergedItemIds ?? [capturedMediaRevision.turnId]);
      }
      const revision = capturedMediaRevision
        ? (capturedMediaRevision.isFinal
            ? capturedMediaRevision
            : { ...capturedMediaRevision, isFinal: true })
        : {
            sessionId: reservation.clientSessionId,
            turnId: frame.payload.requestId,
            revisionId: ++session.manualRevision,
            text: frame.payload.text ?? "",
            isFinal: true,
            fastRetrieval: null,
          };
      cancelSupersededAnswers(answerControllers, send, revision);
      void emitAiAnswer(send, frame.payload, reservation.interviewId, store, aiService, {
        triggerSource: "manual",
        lockedTurnId: capturedMediaRevision?.turnId ?? null,
        fallbackQuestion: session.lastAnsweredQuestion || "",
        onResolvedQuestion: (q) => { if (q) session.lastAnsweredQuestion = q; },
        sourceTranscriptId: frame.payload.useLatestMediaTranscript
          ? (latestFinalTranscriptId ?? capturedMediaRevision?.turnId ?? null)
          : null,
        controllers: answerControllers,
        knowledgeIndex,
        revision,
        isCurrent: () => true,
        onCompleted: () => {
          if (frame.payload.useLatestMediaTranscript) {
            markMediaItemsCompleted(revision.mergedItemIds ?? [revision.turnId]);
          }
        },
        fastRetrieval: revision.fastRetrieval,
        answerLength: normalizeAnswerLength(frame.payload?.answerLength, answerLength),
        speculative,
        screenPreReader,
        requestLiveScreenshot,
      });
      return;
    }
    if (frame.type === "answer_cancel") {
      cancelPendingAutoSchedule();
      session.autoAnswerSent = true;
      if (session.questionRevision?.turnId && session.questionRevision?.text) {
        const currentIv = store.state.interviews.find((item) => item.id === reservation.interviewId);
        session.cancelledTurn = {
          turnId: session.questionRevision.turnId,
          trajectory: computeTurnTrajectory(session.questionRevision.text, currentIv),
        };
        markMediaItemsSuperseded(session.questionRevision.mergedItemIds ?? [session.questionRevision.turnId]);
      }
      speculative.abortActiveDraft(frame.payload?.reason ?? "user_cancelled");
      const requestId = frame.payload?.requestId;
      const targets = requestId
        ? (answerControllers.has(requestId) ? [[requestId, answerControllers.get(requestId)]] : [])
        : [...answerControllers.entries()];
      for (const [id, record] of targets) {
        record?.controller.abort();
        if (record && !record.finished) {
          record.finished = true;
          send("answer_finish", { requestId: id, status: "cancelled" });
        }
        answerControllers.delete(id);
      }
      return;
    }
    if (frame.type === "answer_screenshot_result") {
      const pending = pendingScreenshotCaptures.get(frame.payload?.requestId);
      if (pending) {
        pending.finish(frame.payload?.ok && frame.payload?.screenshot ? frame.payload.screenshot : null);
      }
      return;
    }
    if (frame.type === "answer_attachment_upload_result") return;
    socket.close(1002, "Unsupported realtime command");
  });
  socket.once("close", cleanup);
  socket.once("error", cleanup);
}

function isSameQuestionRevision(left, right) {
  return Boolean(left && right
    && left.sessionId === right.sessionId
    && left.turnId === right.turnId
    && left.revisionId === right.revisionId);
}

function shouldInterruptActiveAnswerOnBargeIn({
  answerControllers,
  turnId,
  rawTurnText,
  combinedText,
  interview,
  computeTurnTrajectory,
}) {
  const cleanRaw = String(rawTurnText ?? "").trim();
  const hasExplicitBargeOrContinuation = BARGE_IN_CUE_RE.test(cleanRaw) || DEPENDENT_CONTINUATION_CLAUSE_RE.test(cleanRaw);
  const minChars = hasExplicitBargeOrContinuation ? 5 : 8;
  if (cleanRaw.length < minChars || isListeningBackchannel(cleanRaw) || isDeclarativeEchoSetup(cleanRaw)) {
    return false;
  }
  const records = [...answerControllers.values()];
  if (!records.length) return false;
  const allInterruptible = records.every(
    (record) => !(
      record.triggerSource === "manual"
      && (record.inputMode !== "latest_media_transcript" || record.lockedTurnId === turnId)
    ),
  );
  if (!allInterruptible) return false;
  const nextTrajectory = computeTurnTrajectory(combinedText, interview);
  if (!BARGE_IN_CUE_RE.test(cleanRaw) && !nextTrajectory.readyForDraft && !nextTrajectory.visualDeictic) {
    return false;
  }
  return records.every((record) => {
    const prevText = String(record.revision?.text ?? "").trim();
    if (!prevText) return true;
    return !isTrajectoryCompatible(computeTurnTrajectory(prevText, interview), nextTrajectory);
  });
}

function cancelSupersededAnswers(controllers, send, currentRevision) {
  for (const [requestId, record] of controllers) {
    if (isSameQuestionRevision(record.revision, currentRevision)) continue;
    record.controller.abort(new Error("问题已补充或被新问题替代。"));
    if (!record.finished) {
      record.finished = true;
      send("answer_finish", { requestId, status: "cancelled" });
    }
    controllers.delete(requestId);
  }
}

async function emitAiAnswer(send, payload, interviewId, store, aiService, options = {}) {
  const requestId = payload.requestId;
  const controller = new AbortController();
  let attemptStarted=false, partialText="", attemptInitPromise=Promise.resolve();
  const saveAttempt=async(status,extra={})=>{
    if(!attemptStarted)return;
    await attemptInitPromise.catch(()=>undefined);
    await store.update(state=>{const item=state.interviews.find(i=>i.id===interviewId)?.answerAttempts?.find(a=>a.id===requestId);
      if(item&&!(status==='cancelled'&&item.status==='completed'))Object.assign(item,{status,partialText,updatedAt:isoNow(),...extra});});
  };
  const hasManualText = typeof payload.text === "string" && payload.text.trim().length > 0;
  const inputMode = hasManualText
    ? "manual_text"
    : payload.useLatestMediaTranscript
      ? "latest_media_transcript"
      : payload.includeScreenshot
        ? "screenshot_only"
        : "manual_text";
  const record = {
    controller,
    revision: options.revision ?? { sessionId: interviewId, turnId: requestId, revisionId: 1 },
    triggerSource: options.triggerSource ?? "manual",
    inputMode,
    lockedTurnId: options.lockedTurnId ?? null,
    finished: false,
  };
  options.controllers?.set(requestId, record);
  controller.signal.addEventListener('abort',()=>{void saveAttempt('cancelled').catch(()=>console.error('[record] Cancelled answer could not be saved.'));},{once:true});
  const isCurrent = () => !controller.signal.aborted && options.isCurrent?.() !== false;
  const finishCancelled = () => {
    if (record.finished) return;
    record.finished = true;
    send("answer_finish", { requestId, status: "cancelled" });
    void saveAttempt("cancelled").catch(()=>console.error("[record] Cancelled answer could not be saved."));
  };
  const cleanup = () => {
    if (options.controllers?.get(requestId) === record) options.controllers.delete(requestId);
  };
  if (!isCurrent()) {
    cleanup();
    return;
  }

  const userMessageId = randomUUID();
  const assistantMessageId = randomUUID();
  // The captured ASR revision is authoritative while its disk write is queued.
  // Reading the persisted transcript here can answer the previous revision.
  const rawResolvedText = payload.useLatestMediaTranscript && !payload.text?.trim() && options.revision?.text
    ? options.revision.text
    : resolveRealtimeQuestion(store, interviewId, payload, options.fallbackQuestion);
  const matchedFollowUpSlot = hasManualText && options.speculative?.resolveFollowUpSlot
    ? options.speculative.resolveFollowUpSlot(rawResolvedText)
    : null;
  const resolvedText = matchedFollowUpSlot?.followUpQuestion
    ?? (hasManualText && options.speculative?.resolveFollowUpText
      ? options.speculative.resolveFollowUpText(rawResolvedText)
      : rawResolvedText);
  const interviewForScope = store.state.interviews.find((item) => item.id === interviewId);
  const parentScopedProjects = payload.parentMessageId
    ? (interviewForScope?.answers?.find((m) => m?.id === payload.parentMessageId)?.projects ?? []).filter(
        (p) => p && p !== "profile" && !String(p).startsWith("bagu-"),
      )
    : [];
  const preferredProject = matchedFollowUpSlot?.parentProject && !matchedFollowUpSlot.parentProject.startsWith("bagu-")
    ? matchedFollowUpSlot.parentProject
    : (parentScopedProjects.length === 1 ? parentScopedProjects[0] : undefined);
  const preferredProjects = !preferredProject && parentScopedProjects.length > 1
    ? parentScopedProjects
    : undefined;
  options.onResolvedQuestion?.(resolvedText);
  const sourceTranscriptIds = options.sourceTranscriptId ? [options.sourceTranscriptId] : [];
  let screenshot = payload.includeScreenshot && payload.screenshot?.imageData
    ? { mimeType: payload.screenshot.mimeType, imageData: payload.screenshot.imageData }
    : null;
  let preReadProblem = null;
  if (
    !screenshot
    && options.screenPreReader
    && (
      options.revision?.preReadCodingProblem
      || isScreenCodingTriggerQuestion(resolvedText, { isVisualDeictic: isVisualDeicticQuestion(resolvedText) })
    )
  ) {
    preReadProblem = options.screenPreReader.revalidateWarmCodingProblem
      ? await options.screenPreReader.revalidateWarmCodingProblem()
      : (options.screenPreReader.getWarmCodingProblem?.({ requireCurrentScreen: true }) ?? null);
  }
  if (
    screenshot
    && options.screenPreReader
    && !isDiagramOnlyQuestion(resolvedText)
  ) {
    const matched = await options.screenPreReader.matchesScreenshot?.(screenshot);
    if (matched?.isCodingProblem) {
      preReadProblem = matched;
    }
  }
  if (
    !screenshot
    && !preReadProblem
    && inputMode === "latest_media_transcript"
    && isVisualDeicticQuestion(resolvedText)
    && (options.prefetchedScreenshotPromise || typeof options.requestLiveScreenshot === "function")
  ) {
    if (options.prefetchedScreenshotAbort) {
      controller.signal.addEventListener(
        "abort",
        () => options.prefetchedScreenshotAbort.abort(controller.signal.reason),
        { once: true },
      );
    }
    const captured = options.prefetchedScreenshotPromise
      ? await options.prefetchedScreenshotPromise
      : await options.requestLiveScreenshot(requestId, controller.signal);
    if (!isCurrent()) {
      finishCancelled();
      cleanup();
      return;
    }
    if (captured?.imageData && captured?.mimeType) {
      screenshot = { mimeType: captured.mimeType, imageData: captured.imageData };
    }
  }
  const effectiveIncludeScreenshot = Boolean(screenshot);
  const modelImage = preReadProblem ? null : screenshot;
  const interview = store.state.interviews.find((item) => item.id === interviewId);
  if(interview){
    attemptStarted=true;
    attemptInitPromise=store.update(()=>{
      interview.answerAttempts??=[];
      interview.answerAttempts.push({id:requestId,question:resolvedText,inputMode,includeScreenshot:Boolean(screenshot),sourceTranscriptIds,status:"generating",partialText:"",createdAt:isoNow()});
    });
  }
  const bundle = interview?.workspaceId ? store.state.workspaceMaterials[interview.workspaceId] : null;
  const answerLength = resolveEffectiveTurnAnswerLength(options.answerLength, resolvedText);
  const lengthProfile = getAnswerLengthProfile(answerLength);
  const deliveredAnswers = collectDeliveredAssistantTexts(interview);
  if (modelImage && options.speculative) {
    options.speculative.abortActiveDraft("superseded_by_vision_capture");
  }
  const speculativeMatch = !modelImage && !payload.parentMessageId && options.speculative
    ? options.speculative.consume({ text: resolvedText, answerLength, interview })
    : { draft: null, prefetchedRetrieval: null };
  const adoptedDraft = speculativeMatch.draft;
  if (adoptedDraft) {
    controller.signal.addEventListener(
      "abort",
      () => adoptedDraft.controller.abort(controller.signal.reason),
      { once: true },
    );
    await adoptedDraft.readyForTurnPromise;
  }
  const rawHotFollowUpMatch = !adoptedDraft && !modelImage && !preReadProblem && !payload.parentMessageId
    ? (options.speculative?.matchFollowUpHotSlot?.(resolvedText, { answerLength, interview }) ?? null)
    : null;
  const hotFollowUpMatch = rawHotFollowUpMatch?.text && !deliveredAnswers.has(String(rawHotFollowUpMatch.text).normalize("NFKC").replace(/\s+/gu, " ").trim())
    ? rawHotFollowUpMatch
    : null;
  let fastRetrieval = adoptedDraft?.fastRetrieval ?? options.fastRetrieval;
  if (!fastRetrieval) {
    fastRetrieval = await retrieveInterviewKnowledge(options.knowledgeIndex, store, interview, resolvedText, {
      personalProfileId: interview?.personalProfileId ?? null,
      mode: "fast",
      limit: 12,
      ...(preferredProject ? { preferredProject } : {}),
      ...(preferredProjects ? { preferredProjects } : {}),
    });
  }
  if (!isCurrent()) {
    finishCancelled();
    cleanup();
    return;
  }
  const workspaceCards = store.state.workspaceCards[interview?.workspaceId] ?? [];
  const initialRetrieval = !modelImage && options.revision?.deepRetrieval
    ? options.revision.deepRetrieval
    : fastRetrieval;
  const verifiedAnswerCard = adoptedDraft
    ? adoptedDraft.verifiedAnswerCard
    : (preReadProblem || hotFollowUpMatch
        ? null
        : buildVerifiedAnswerCard({
            question: resolvedText,
            retrieval: initialRetrieval,
            cards: workspaceCards,
            answerLength,
            deliveredAnswers,
          }));
  const preparedResponse = adoptedDraft
    ? adoptedDraft.preparedResponse
    : (hotFollowUpMatch
        ? {
            text: hotFollowUpMatch.text,
            evidenceIds: hotFollowUpMatch.evidenceIds ?? [],
            source: "followup_hot_slot",
            spoken: true,
            followUps: hotFollowUpMatch.nextFollowUps ?? [],
            parentProject: hotFollowUpMatch.parentProject ?? "",
          }
        : (!modelImage && !preReadProblem
            ? (buildVerifiedPersonalResponse({question:resolvedText,retrieval:initialRetrieval,answerLength,deliveredAnswers}) ?? buildFundamentalsResponse(resolvedText, initialRetrieval?.conversationContext, answerLength))
            : null));
  const fastLead = preparedResponse?.text ?? verifiedAnswerCard?.text
    ?? buildFastAnswerLead(resolvedText, initialRetrieval, [], resolveWorkspaceLanguage(bundle, interview));
  // Project selection returns a complete reviewed answer. Its earlier hint is
  // provisional and must not become a repeated (or irrelevant) answer prefix.
  const streamLead = adoptedDraft
    ? adoptedDraft.streamLead
    : (preReadProblem || preparedResponse || initialRetrieval?.conversationContext?.projects?.length ? '' : verifiedAnswerCard?.text ?? ''); // No generic template prefix.
  if (verifiedAnswerCard) {
    const revision = options.revision ?? record.revision;
    send("answer_hint", formatAnswerHintPayload({
      requestId,
      turnId: String(revision.turnId || requestId),
      revisionId: Number.isInteger(revision.revisionId) && revision.revisionId > 0 ? revision.revisionId : 1,
      hint: { ...verifiedAnswerCard, kind: "verified_card", stage: "ready" },
      fallbackLength: answerLength,
    }));
  }
  if (
    adoptedDraft
    && adoptedDraft.status === "streaming"
    && adoptedDraft.chunks.length === 0
    && !adoptedDraft.finalAnswer
    && !streamLead
    && !verifiedAnswerCard
  ) {
    await adoptedDraft.firstOutputPromise;
    if (adoptedDraft.status === "aborted" || !isCurrent()) {
      finishCancelled();
      cleanup();
      return;
    }
  }
  send("answer_turn", {
    userMessageId,
    assistantMessageId,
    ...(payload.parentMessageId ? { parentMessageId: payload.parentMessageId } : {}),
    resolvedText,
    inputMode,
    ...(sourceTranscriptIds.length ? { sourceTranscriptIds } : {}),
    requestId,
    triggerSource: options.triggerSource ?? "manual",
    currentQuestionConfidence: verifiedAnswerCard ? "high" : fastLead ? "medium" : "low",
    currentQuestionSource: payload.includeScreenshot ? "screenshot_only" : payload.useLatestMediaTranscript ? "fallback_latest_media" : "manual",
    ...(options.sourceTranscriptId ? { currentQuestionAsOfTranscriptId: options.sourceTranscriptId } : {}),
  });
  send("answer_text_start", { requestId, messageId: assistantMessageId });
  if (streamLead) {partialText=`${streamLead}\n\n`;send("answer_text_delta", { requestId, messageId: assistantMessageId, delta: partialText });}

  let retrieval;
  let answerSource = preReadProblem ? "screen_ocr_fast_code" : (preparedResponse?.source ?? "model");
  let deliveredAnswerLength = normalizeAnswerLength(
    adoptedDraft?.deliveredAnswerLength ?? preparedResponse?.answerLength ?? verifiedAnswerCard?.answerLength ?? answerLength,
    answerLength,
  );
  let answerEvidenceIds=[];
  let answer = "";
  let streamed = false;
  let failure = null;
  try {
    if (adoptedDraft) {
      let emittedFromDraft = "";
      const forwardChunk = (piece) => {
        if (!piece || !isCurrent()) return;
        streamed = true;
        emittedFromDraft += piece;
        partialText = [streamLead, emittedFromDraft].filter(Boolean).join("\n\n");
        send("answer_text_delta", { requestId, messageId: assistantMessageId, delta: piece });
      };
      const snapshotCount = adoptedDraft.chunks.length;
      for (let i = 0; i < snapshotCount; i += 1) {
        forwardChunk(adoptedDraft.chunks[i]);
      }
      const liveListener = (piece) => forwardChunk(piece);
      if (adoptedDraft.status === "streaming") {
        adoptedDraft.listeners.add(liveListener);
      }
      try {
        await adoptedDraft.completionPromise;
      } finally {
        adoptedDraft.listeners.delete(liveListener);
      }
      if (adoptedDraft.status === "aborted" || !isCurrent()) {
        finishCancelled();
        return;
      }
      if (adoptedDraft.status === "failed" && adoptedDraft.error) {
        throw adoptedDraft.error;
      }
      retrieval = adoptedDraft.retrieval ?? options.revision?.deepRetrieval ?? fastRetrieval;
      answerSource = adoptedDraft.answerSource ?? "model";
      answerEvidenceIds = adoptedDraft.evidenceIds ?? [];
      answer = adoptedDraft.finalAnswer;
    } else if (preparedResponse) {
      retrieval=options.revision?.deepRetrieval??fastRetrieval;
      answerEvidenceIds=preparedResponse.evidenceIds??[];
      if (preparedResponse.source === 'verified_fundamentals_card' || preparedResponse.source === 'followup_hot_slot' || preparedResponse.spoken === true) { answer = preparedResponse.text; } else { const phrased = await phraseGroundedAnswer({aiService,question:resolvedText,answer:preparedResponse,answerLength,signal:AbortSignal.any([controller.signal,AbortSignal.timeout(25000)])}); answer = phrased.text; if(phrased.evidenceIds?.length)answerEvidenceIds=[...new Set([...answerEvidenceIds,...phrased.evidenceIds])]; }
    } else {
    retrieval = (!modelImage && options.revision?.deepRetrieval)
      ? options.revision.deepRetrieval
      : (!modelImage && speculativeMatch.prefetchedRetrieval)
        ? ((await speculativeMatch.prefetchedRetrieval) ?? await retrieveInterviewKnowledge(options.knowledgeIndex, store, interview, resolvedText, {
            personalProfileId: interview?.personalProfileId ?? null,
            mode: "deep",
            signal: controller.signal,
            ...(preferredProject ? { preferredProject } : {}),
            ...(preferredProjects ? { preferredProjects } : {}),
          }))
        : await retrieveInterviewKnowledge(options.knowledgeIndex, store, interview, resolvedText, {
            personalProfileId: interview?.personalProfileId ?? null,
            mode: "deep",
            signal: controller.signal,
            ...(preferredProject ? { preferredProject } : {}),
            ...(preferredProjects ? { preferredProjects } : {}),
          });
    if (!isCurrent()) {
      finishCancelled();
      return;
    }
    const questionType = preReadProblem
      ? "algorithm"
      : (retrieval?.conversationContext?.questionType ?? classifyInterviewQuestion(resolvedText));
    const cloudSignal=AbortSignal.any([controller.signal,AbortSignal.timeout(35000)]);
    const hybridPersonal=!modelImage&&!preReadProblem&&!streamLead?buildVerifiedPersonalResponse({question:resolvedText,retrieval,answerLength,deliveredAnswers}):null;
    if(hybridPersonal?.spoken===true&&hybridPersonal.text){answerEvidenceIds=hybridPersonal.evidenceIds??[];answer=hybridPersonal.text;answerSource=hybridPersonal.source;if(hybridPersonal.answerLength)deliveredAnswerLength=normalizeAnswerLength(hybridPersonal.answerLength,deliveredAnswerLength);}
    else {
    const grounded=!modelImage&&!preReadProblem&&!isSkillExperienceQuestion(resolvedText)?await selectGroundedProjectAnswer({aiService,question:resolvedText,retrieval,signal:cloudSignal,maxTokens:500,answerLength,deliveredAnswers}):null;
    if(grounded){answerEvidenceIds=grounded.evidenceIds??[];if(grounded.answerLength)deliveredAnswerLength=normalizeAnswerLength(grounded.answerLength,deliveredAnswerLength);const phrased=grounded.spoken===true?grounded:await phraseGroundedAnswer({aiService,question:resolvedText,answer:grounded,answerLength:deliveredAnswerLength,signal:cloudSignal});answer=phrased.text;answerSource=grounded.source;if(phrased.evidenceIds?.length)answerEvidenceIds=[...new Set([...answerEvidenceIds,...phrased.evidenceIds])];}
    else {
    const skillExp = !preReadProblem && isSkillExperienceQuestion(resolvedText);
    const isDeepDiveContinuation = shouldEnableDeepDiveContinuation({
      interview,
      retrieval,
      answerLength,
      parentMessageId: payload.parentMessageId ?? null,
      resolvedText,
      preReadProblem: Boolean(preReadProblem),
      deliveredAnswers,
    });
    const streamSanitizer = createSpokenStreamSanitizer({
      skillExperience: skillExp,
      isAlive: isCurrent,
      onChunk: (safePiece) => {
        streamed = true;
        partialText = [streamLead, streamSanitizer.previewCombined()].filter(Boolean).join("\n\n");
        send("answer_text_delta", { requestId, messageId: assistantMessageId, delta: safePiece });
      },
    });
    const rawFull = await aiService.complete({
      onDelta: (delta) => {
        if (!delta || !isCurrent()) return;
        streamSanitizer.pushDelta(delta);
        partialText = [streamLead, streamSanitizer.previewCombined()].filter(Boolean).join("\n\n");
      },
      messages: buildRealtimeMessages(store, interviewId, resolvedText, Boolean(modelImage), retrieval, streamLead, {
        answerLength,
        verifiedAnswerCard:streamLead?verifiedAnswerCard:null,
        preReadCodingBlock: preReadProblem ? formatPreReadCodingPromptBlock(preReadProblem) : "",
        questionTypeOverride: preReadProblem ? "algorithm" : null,
        isDeepDiveContinuation,
        lengthPolicy: questionType === "algorithm"
          ? `${lengthProfile.prompt} 算法题例外：仍须输出完整可运行代码和最小测试用例，代码部分不受快速档位的短文本限制。`
          : lengthProfile.prompt,
      }),
      image: modelImage,
      tier: preReadProblem
        ? "fast"
        : (answerLength === "quick" && questionType !== "algorithm" ? "fast" : "standard"),
      temperature: questionType === "algorithm" ? 0.15 : 0.3,
      maxTokens: resolveRealtimeAnswerMaxTokens({
        runtimeMaxTokens: aiService.getRuntimeConfig?.()?.maxAnswerTokens,
        answerLength,
        questionType,
        preReadProblem: Boolean(preReadProblem),
        questionText: resolvedText,
      }),
      signal: cloudSignal,
    });
    const finalized = streamSanitizer.finalize(rawFull);
    streamed = finalized.streamed;
    answer = finalized.text;
    }
    }
    }
  } catch (error) {
    if (controller.signal.aborted || !isCurrent()) {
      finishCancelled();
      return;
    }
    failure = error?.publicMessage ?? "AI 服务调用失败，请检查设置和网络后重试。";
  } finally {
    cleanup();
  }
  if (!isCurrent()) {
    finishCancelled();
    return;
  }
  if (!failure && !streamed) {
    for (const delta of splitAnswer(answer)) {
      if (!isCurrent()) {
        finishCancelled();
        return;
      }
      send("answer_text_delta", { requestId, messageId: assistantMessageId, delta });
    }
  }
  if (record.finished) return;
  send("answer_text_end", { requestId, messageId: assistantMessageId });
  if(failure){await saveAttempt("failed",{error:String(failure).slice(0,500)});record.finished=true;send("answer_finish",{requestId,status:"failed",error:String(failure).slice(0,500)});return;}
  if (!interview || !isCurrent()) {finishCancelled();return;}

  const fullAnswer = [streamLead, answer].filter(Boolean).join("\n\n");
  partialText=fullAnswer;
  const normalizedAnswerEvidenceIds = [...new Set((answerEvidenceIds ?? []).map(String).filter(Boolean))];
  const baseCitations = retrieval?.citations ?? [];
  const seenCitationEvidenceIds = new Set(baseCitations.map((c) => c?.evidenceId && String(c.evidenceId)).filter(Boolean));
  const catalogSelectedCitations = (retrieval?.cardCatalog ?? []).filter(
    (c) => c?.evidenceId && normalizedAnswerEvidenceIds.includes(String(c.evidenceId)) && !seenCitationEvidenceIds.has(String(c.evidenceId)),
  );
  const effectiveCitations = [...baseCitations, ...catalogSelectedCitations];
  await saveAttempt("completed",{answerSource,retrievalQuery:retrieval?.query??resolvedText,
    conversationContext:retrieval?.conversationContext??null,
    evidence:effectiveCitations.map(c=>({evidenceId:c.evidenceId,documentId:c.documentId,title:c.documentName,revision:c.personalRevision,snippet:c.snippet,curatedAnswer:c.curatedAnswer}))});
  await store.update(() => {
    if (!isCurrent()) return;
    interview.answers ??= [];
    const revision = options.revision ?? record.revision;
    const resolvedProjects = (retrieval?.conversationContext?.projects ?? []).filter(Boolean);
    interview.answers.push(
      {
        id: userMessageId,
        role: "user",
        parentMessageId: payload.parentMessageId ?? null,
        content: resolvedText,
        sourceTranscriptIds,
        includeScreenshot: effectiveIncludeScreenshot || Boolean(payload.includeScreenshot),
        inputMode,
        sessionId: revision.sessionId,
        turnId: revision.turnId,
        revisionId: revision.revisionId,
        answerLength: deliveredAnswerLength,
        ...(resolvedProjects.length ? { projects: resolvedProjects } : {}),
        createdAt: isoNow(),
      },
      {
        id: assistantMessageId,
        role: "assistant",
        parentMessageId: userMessageId,
        content: fullAnswer,
        sourceTranscriptIds,
        includeScreenshot: false,
        inputMode,
        sessionId: revision.sessionId,
        turnId: revision.turnId,
        revisionId: revision.revisionId,
        answerLength: deliveredAnswerLength,
        ...(resolvedProjects.length ? { projects: resolvedProjects } : {}),
        evidenceIds: [...new Set([
          ...normalizedAnswerEvidenceIds,
          ...(verifiedAnswerCard?.evidenceIds?.map(String) ?? []),
          ...effectiveCitations.map((citation) => citation?.evidenceId && String(citation.evidenceId)).filter(Boolean),
        ])],
        createdAt: isoNow(),
      },
    );
  });
  const followUpInfo = !preReadProblem
    ? extractAnswerFollowUps({
        preparedResponse,
        retrieval,
        answerEvidenceIds: normalizedAnswerEvidenceIds,
        fullAnswer,
      })
    : { followUps: [], parentProject: "", sourceDocumentIds: [], sourceAnswerTexts: [] };
  const nextFollowUps = options.speculative?.stageFollowUpHotSlots
    ? options.speculative.stageFollowUpHotSlots({
        followUps: followUpInfo.followUps,
        parentProject: followUpInfo.parentProject,
        sourceDocumentIds: followUpInfo.sourceDocumentIds,
        sourceAnswerTexts: followUpInfo.sourceAnswerTexts,
        interview,
      })
    : [];
  record.finished=true;
  options.onCompleted?.();
  send("answer_finish",{
    requestId,
    status:"completed",
    answerSource,
    answerLength: deliveredAnswerLength,
    ...(nextFollowUps.length ? { nextFollowUps } : {}),
  });
}

export function buildFastAnswerLead(question, retrieval, cards, language) {
  const verifiedCard = cards?.[0];
  // Personal cards either pass the explicit verified-answer path or wait for the
  // evidence-grounded model answer; metadata headings are not answer openings.
  const citations = (retrieval?.citations ?? []).filter(citation=>citation.sourceType!=="personal-card");
  if (!verifiedCard && !citations.length && classifyInterviewQuestion(question) !== "algorithm") return "";
  if (verifiedCard?.answer) {
    const opening = verifiedCard.answer.split(/(?<=[。！？.!?])\s*/u)[0].slice(0, 180);
    const keywords = verifiedCard.keywords?.slice(0, 5).join("、");
    return keywords ? `${opening}\n关键词：${keywords}` : opening;
  }
  const type = classifyInterviewQuestion(question);
  const opening = type === "algorithm"
    ? "解题思路 → 核心伪代码 → 时间/空间复杂度 → 边界条件与完整代码"
    : type === "system_design"
      ? "明确读写规模与一致性目标 → 核心架构模块 → 扩容与降级权衡"
      : type === "behavioral"
        ? "交代真实处境与约束 → 个人关键行动 → 可验证结果"
        : "定性结论先行 → 核心机制与项目证据 → 关键边界权衡";
  const genericEn = new Set(["project", "projects", "recent", "latest", "introduce", "experience", "your", "about", "system", "design"]);
  const requiredIds = [
    ...[...String(question ?? "").matchAll(/[“"「『]([^”"」』]{2,32})[”"」』]/gu)].map((m) => m[1]),
    ...((String(question ?? "").match(/[A-Za-z][A-Za-z0-9_.-]{2,31}/gu) ?? []).filter((t) => !genericEn.has(t.toLowerCase()))),
  ];
  const matchedCitations = requiredIds.length
    ? citations.filter((citation) => {
        const hay = `${citation.title ?? ""} ${citation.documentName ?? ""} ${citation.snippet ?? ""}`.toLowerCase();
        return requiredIds.every((id) => hay.includes(id.toLowerCase()));
      })
    : citations;
  const keywords = matchedCitations.slice(0, 4).map((citation) => citation.title || citation.documentName).filter(Boolean);
  if (language === "zh-CN") return keywords.length ? `${opening}\n关键词：${[...new Set(keywords)].join("、")}` : opening;
  return keywords.length ? `${opening}\nKeywords: ${[...new Set(keywords)].join(", ")}` : opening;
}

function persistLocalTranscript(store, interviewId, transcript) {
  void store.update((state) => {
    const interview = state.interviews.find((item) => item.id === interviewId);
    if (!interview) return;
    interview.transcripts ??= [];
    const source = transcript.channel === "left" ? "mic" : "media";
    const existing = interview.transcripts.find((item) => item.id === transcript.itemId && item.source === source);
    if (existing) {
      existing.revisions??=[];
      if(existing.content!==transcript.text||existing.isFinal!==transcript.isFinal)existing.revisions.push({content:existing.content,isFinal:existing.isFinal,updatedAt:existing.updatedAt??existing.createdAt});
      existing.content = transcript.text;
      existing.isFinal = transcript.isFinal;
      existing.updatedAt = isoNow();
      existing.audioStartMs = transcript.audioStartMs ?? existing.audioStartMs;
      existing.audioEndMs = transcript.audioEndMs ?? existing.audioEndMs;
      return;
    }
    interview.transcripts.push({
      id: transcript.itemId,
      source,
      content: transcript.text,
      isFinal: transcript.isFinal,
      audioStartMs: transcript.audioStartMs ?? null,
      audioEndMs: transcript.audioEndMs ?? null,
      createdAt: isoNow(),
    });
  }).catch(()=>console.error("[record] Speech transcript could not be saved."));
}

function buildRealtimeMessages(store, interviewId, resolvedText, hasScreenshot, retrieval = null, fastOpening = "", options = {}) {
  const interview = store.state.interviews.find((item) => item.id === interviewId);
  const bundle = interview?.workspaceId
    ? store.state.workspaceMaterials[interview.workspaceId]
    : null;
  const context = (isSkillExperienceQuestion(resolvedText)||retrieval?.conversationContext?.generalKnowledge) ? '' : [buildWorkspaceContext(bundle, resolvedText, store.state.workspaceCards[interview?.workspaceId] ?? []),
    formatPersonalProfile(store, resolvePersonalProfile(store, interview?.workspaceId, interview?.personalProfileId ?? null))].filter(Boolean).join("\n\n");
  const explicitTopicReset = /^(?:(?:好[的吧]?|嗯+|行|那)[，,、\s]*)*(?:换(?:个|道|一题|个问题|个方向|个基础题)|下一个问题)/u.test(resolvedText);
  const standaloneGeneral = retrieval?.conversationContext?.generalKnowledge && (
    explicitTopicReset
    || !/(?:刚才|上面|前面|那它|这个方法|这种方案|这里面|这块|其中|^那|^(?:如果|假如|要是|要求|不用|不能用|不要用|改成|换成|追问|顺便|重点(?:讲|说|聊)))/u.test(resolvedText)
  );
  const history = isSkillExperienceQuestion(resolvedText)||standaloneGeneral ? [] : buildRecentRealtimeHistory(interview);
  const questionType = options.questionTypeOverride ?? retrieval?.conversationContext?.questionType ?? classifyInterviewQuestion(resolvedText);
  return [
    {
      role: "system",
      content: buildRealtimeSystemPrompt(resolveWorkspaceLanguage(bundle, interview), questionType, fastOpening, {
        question: resolvedText,
        skillExperience: isSkillExperienceQuestion(resolvedText),
        verifiedCard: options.verifiedAnswerCard,
        generalKnowledge: retrieval?.conversationContext?.generalKnowledge===true,
        answerLength: normalizeAnswerLength(options.answerLength),
        lengthPolicy: options.lengthPolicy ?? getAnswerLengthProfile(options.answerLength).prompt,
        isDeepDiveContinuation: options.isDeepDiveContinuation === true,
      }),
    },
    ...history,
    {
      role: "user",
      content: [
        hasScreenshot ? "请结合所附截图理解题目。" : "",
        options.preReadCodingBlock ? options.preReadCodingBlock : "",
        `本轮面试问题：${resolvedText}`,
        isSkillExperienceQuestion(resolvedText) ? "" : retrieval?.conversationContext?.note ?? "",
        context ? `候选人事实与岗位画像：\n${context}` : "",
        isSkillExperienceQuestion(resolvedText) ? "技能经历未提供直接证明；按用户指定的未实操、愿意学习口径写草稿，不要从其他项目推断本地练习或部署经历。" : (retrieval?.conversationContext?.generalKnowledge && !retrieval?.fromSharedBagu && !(retrieval?.citations ?? []).some((c) => c.sourceType !== "personal-card")) ? "" : formatKnowledgeContext(retrieval),
      ].filter(Boolean).join("\n\n"),
    },
  ];
}

function buildRecentRealtimeHistory(interview) {
  const answers = interview?.answers ?? [];
  return answers
    .filter((message) => (message.role === "user" || message.role === "assistant") && message.status !== "failed" && message.status !== "cancelled")
    .slice(-12)
    .map((message) => ({ role: message.role, content: String(message.content ?? "").slice(0, 2_000) }));
}

function resolveRealtimeQuestion(store, interviewId, payload, fallbackQuestion = "") {
  if (typeof payload.text === "string" && payload.text.trim()) return payload.text.trim();
  if (payload.useLatestMediaTranscript) {
    const interview = store.state.interviews.find((item) => item.id === interviewId);
    const latest = [...(interview?.transcripts ?? [])].reverse().find((item) => item.source === "media" && item.content);
    if (latest) return latest.content;
  }
  if (!payload.includeScreenshot && typeof fallbackQuestion === "string" && fallbackQuestion.trim()) {
    return fallbackQuestion.trim();
  }
  return payload.includeScreenshot ? "请回答截图中的面试问题。" : "请根据当前上下文继续回答面试问题。";
}

const TOPIC_SWITCH_OR_BARGE_IN_RE = /^(?:(?:好[的吧]?|嗯+|行|对)[，,、\s]*)*(?:等一下|等等|停一下|打断一下|先不(?:聊|说|讲)|不对.{0,6}(?:换|先不|我是问|我想问)|换(?:个|道|一题|个问题|个方向|个基础题)|另外(?:问|想问|一个问题)?(?![，,、\s]*(?:要求|还要|需要注意))|下一个问题|那我们(?:再)?聊聊|再问(?:一个|一道))/u;
const DEPENDENT_CONTINUATION_CLAUSE_RE = /^(?:(?:嗯+|啊+|那个|那|我|再|还有(?:就是)?)[，,、\s]*)*(?:要求|但(?:是)?(?:要求)?|不过(?:要求)?|注意|限制|前提是|条件是|不用|不能用|不要用|禁止|不借助|不依赖|并且|而且|同时|以及|(?:(?:我|再)*)?补充(?:问)?(?:一下|一点|一句|个问题)?|(?:(?:我|再)*)?追问(?:一下|一点|一句|个问题)?|顺便(?:再)?(?:问|讲|说|聊|分析)(?:一下|一点)?|我的意思是|我是说|确切地说|准确地说|具体来说|重点(?:讲|说|聊|分析|介绍|结合))/iu;

function buildCombinedMediaQuestion(recentMediaFinals, currentItemId, currentText, now, lastCandidateSpeechAt) {
  const trimmedCurrent = String(currentText ?? "").trim();
  if (!trimmedCurrent) return { text: "", itemIds: currentItemId ? [currentItemId] : [] };
  if (TOPIC_SWITCH_OR_BARGE_IN_RE.test(trimmedCurrent)) {
    return { text: trimmedCurrent, itemIds: currentItemId ? [currentItemId] : [] };
  }
  const dependentContinuation = DEPENDENT_CONTINUATION_CLAUSE_RE.test(trimmedCurrent);
  const eligible = recentMediaFinals.filter((entry) =>
    entry.itemId !== currentItemId
    && now - entry.at <= 11_000
    && entry.at > lastCandidateSpeechAt
    && !entry.mergedIntoFollowup
    && !entry.superseded
    && (
      (!entry.answered && !entry.answerStarted)
      || isIncompleteSetupFragment(entry.text)
      || (dependentContinuation && now - entry.at <= 8_000)
    ),
  ).slice(-2);
  if (!eligible.length) {
    return { text: trimmedCurrent, itemIds: currentItemId ? [currentItemId] : [] };
  }
  const parts = [];
  const itemIds = [];
  let totalChars = trimmedCurrent.length;
  for (let i = eligible.length - 1; i >= 0; i -= 1) {
    const piece = String(eligible[i].text ?? "").trim();
    if (!piece || totalChars + piece.length > 240) break;
    parts.unshift(piece);
    itemIds.unshift(eligible[i].itemId);
    totalChars += piece.length;
  }
  parts.push(trimmedCurrent);
  if (currentItemId) itemIds.push(currentItemId);
  return { text: parts.join(" "), itemIds };
}
