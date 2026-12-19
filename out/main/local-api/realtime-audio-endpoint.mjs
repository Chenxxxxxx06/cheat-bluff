import {
  isDanglingSetupClause,
  isDeclarativeEchoSetup,
  isListeningBackchannel,
  isVisualDeicticQuestion,
} from "../utterance-trajectory.mjs";

export const DEFAULT_AUTO_ANSWER_COOLDOWN_MS = 700;
export const SPECULATIVE_ZERO_GAP_READY_MS = 25;
export const SPECULATIVE_ZERO_GAP_STREAMING_MS = 45;
export const LOCAL_PCM_EARLY_ENDPOINT_SILENCE_MS = 160;


export const BARGE_IN_CUE_RE = /(?:不对|等一下|等等|停一下|打断一下|先不(?:聊|说|讲)|换(?:个|道|一题|个问题|个方向)|我是问|我想问|另外(?:问|想问)?|再问(?:一个|一道)?)/u;


const ACOUSTIC_BLEED_CANDIDATE_LAGS = Object.freeze([16, 32, 48, 72, 104, 144, 192, 256, 320, 400, 480]);

export function attenuateLeftChannelPcm(input, scale = 0.08) {
  const src = Buffer.from(input ?? []);
  const out = Buffer.from(src);
  const frameCount = Math.floor(out.byteLength / 4);
  for (let frame = 0; frame < frameCount; frame += 1) {
    const offset = frame * 4;
    out.writeInt16LE(Math.round(src.readInt16LE(offset) * scale), offset);
  }
  return out;
}

export function analyzeRealtimeStereoLevel(input) {
  const bytes = Buffer.from(input ?? []);
  const frameCount = Math.floor(bytes.byteLength / 4);
  if (frameCount <= 0) return null;
  let microphoneSquareSum = 0;
  let systemAudioSquareSum = 0;
  let crossProductSum = 0;
  let microphonePeak = 0;
  let systemAudioPeak = 0;
  const subBlockCount = 8;
  const subBlockLen = Math.max(1, Math.floor(frameCount / subBlockCount));
  const micEnv = new Float64Array(subBlockCount);
  const sysEnv = new Float64Array(subBlockCount);
  for (let frame = 0; frame < frameCount; frame += 1) {
    const offset = frame * 4;
    const microphone = bytes.readInt16LE(offset);
    const systemAudio = bytes.readInt16LE(offset + 2);
    microphoneSquareSum += microphone * microphone;
    systemAudioSquareSum += systemAudio * systemAudio;
    crossProductSum += microphone * systemAudio;
    microphonePeak = Math.max(microphonePeak, Math.abs(microphone));
    systemAudioPeak = Math.max(systemAudioPeak, Math.abs(systemAudio));
    const bucket = Math.min(subBlockCount - 1, Math.floor(frame / subBlockLen));
    micEnv[bucket] += Math.abs(microphone);
    sysEnv[bucket] += Math.abs(systemAudio);
  }
  const denom = Math.sqrt(microphoneSquareSum * systemAudioSquareSum);
  let correlation = denom > 0 ? Math.min(1, Math.abs(crossProductSum) / denom) : 0;

  // Multi-lag coarse cross-correlation catches 1ms–30ms physical DAC->speaker->air->mic propagation lag.
  if (denom > 0 && correlation < 0.56 && frameCount >= 96) {
    const stride = frameCount >= 320 ? 3 : 2;
    for (const lag of ACOUSTIC_BLEED_CANDIDATE_LAGS) {
      if (lag >= frameCount - 32) break;
      let lagMicSq = 0;
      let lagSysSq = 0;
      let lagCross = 0;
      for (let frame = lag; frame < frameCount; frame += stride) {
        const mic = bytes.readInt16LE(frame * 4);
        const sys = bytes.readInt16LE((frame - lag) * 4 + 2);
        lagMicSq += mic * mic;
        lagSysSq += sys * sys;
        lagCross += mic * sys;
      }
      const lagDenom = Math.sqrt(lagMicSq * lagSysSq);
      if (lagDenom > 0) {
        const lagCorr = Math.min(1, Math.abs(lagCross) / lagDenom);
        if (lagCorr > correlation) correlation = lagCorr;
      }
    }
    // Sub-block amplitude envelope modulation correlation catches room reverb where waveform phase scrambles.
    let micMean = 0;
    let sysMean = 0;
    for (let b = 0; b < subBlockCount; b += 1) {
      micMean += micEnv[b];
      sysMean += sysEnv[b];
    }
    micMean /= subBlockCount;
    sysMean /= subBlockCount;
    let envCov = 0;
    let envMicVar = 0;
    let envSysVar = 0;
    for (let b = 0; b < subBlockCount; b += 1) {
      const dm = micEnv[b] - micMean;
      const ds = sysEnv[b] - sysMean;
      envCov += dm * ds;
      envMicVar += dm * dm;
      envSysVar += ds * ds;
    }
    const envDenom = Math.sqrt(envMicVar * envSysVar);
    if (envDenom > 1e-3 && envCov > 0) {
      const envCorr = Math.min(1, envCov / envDenom) * 0.88;
      if (envCorr > correlation) correlation = envCorr;
    }
  }

  return {
    microphone: {
      rms: Math.sqrt(microphoneSquareSum / frameCount) / 32768,
      peak: microphonePeak / 32768,
    },
    systemAudio: {
      rms: Math.sqrt(systemAudioSquareSum / frameCount) / 32768,
      peak: systemAudioPeak / 32768,
    },
    correlation,
  };
}

export function createStereoSpeakerTracker() {
  return {
    lastCandidateSpeechAt: 0,
    lastGenuineCandidateMicAt: 0,
    lastInterviewerSpeechAt: 0,
    lastBleedAt: 0,
    recentCandidatePeakRms: 0,
    recentSystemRms: 0,
  };
}

export function classifyStereoSpeakerActivity(raw, tracker = createStereoSpeakerTracker(), now = Date.now()) {
  const micRms = raw?.microphone?.rms ?? 0;
  const sysRms = raw?.systemAudio?.rms ?? 0;
  const corr = raw?.correlation ?? 0;
  const sysActive = sysRms >= 0.008;
  const micAboveFloor = micRms >= 0.018;
  const micToSysRatio = micRms / Math.max(1e-5, sysRms);
  const sinceSysActiveMs = now - (tracker.lastInterviewerSpeechAt ?? 0);
  const sinceBleedMs = now - (tracker.lastBleedAt ?? 0);
  const inReverbTail = !sysActive
    && (tracker.lastInterviewerSpeechAt ?? 0) > 0
    && sinceSysActiveMs >= 0
    && sinceSysActiveMs <= 260
    && micRms < 0.048
    && (
      ((tracker.lastBleedAt ?? 0) > 0 && sinceBleedMs <= 320 && micRms <= Math.max(0.036, (tracker.recentSystemRms ?? 0) * 0.78))
      || micRms < Math.min(0.032, Math.max(0.022, (tracker.recentSystemRms ?? 0) * 0.65))
    );

  // Detect laptop/external loudspeaker bleed (including 1–30ms delayed bleed & <280ms room-reverb tail).
  const bleedSuppressed = Boolean(
    micAboveFloor
    && (
      (
        sysActive
        && (
          (corr >= 0.48 && micToSysRatio < 1.55)
          || (micToSysRatio < 1.08 && micRms < 0.052)
        )
      )
      || inReverbTail
    ),
  );
  const isCandidateSpeaking = Boolean(
    micAboveFloor
    && !bleedSuppressed
    && (!sysActive || micToSysRatio >= 1.38 || micRms >= 0.062),
  );

  if (sysActive) {
    tracker.lastInterviewerSpeechAt = now;
    tracker.recentSystemRms = sysRms;
  } else {
    tracker.recentSystemRms = (tracker.recentSystemRms ?? 0) * 0.85;
  }

  if (bleedSuppressed) {
    tracker.lastBleedAt = now;
  }

  if (isCandidateSpeaking) {
    tracker.lastCandidateSpeechAt = now;
    tracker.lastGenuineCandidateMicAt = now;
    tracker.recentCandidatePeakRms = Math.max(micRms, (tracker.recentCandidatePeakRms ?? 0) * 0.9);
  } else if (now - (tracker.lastGenuineCandidateMicAt ?? 0) > 2_400) {
    tracker.recentCandidatePeakRms = (tracker.recentCandidatePeakRms ?? 0) * 0.82;
  }

  const activeSpeaker = sysActive && isCandidateSpeaking
    ? "overlap"
    : sysActive
      ? "interviewer"
      : isCandidateSpeaking
        ? "candidate"
        : "idle";

  return {
    activeSpeaker,
    isInterviewerSpeaking: sysActive,
    isCandidateSpeaking,
    bleedSuppressed,
  };
}

export function pushRecentChannelTranscript(list, itemId, text, at) {
  const clean = String(text ?? "").trim();
  if (!clean) return;
  const idx = itemId ? list.findIndex((entry) => entry.itemId === itemId) : -1;
  if (idx >= 0) {
    list[idx] = { itemId, text: clean, at };
  } else {
    list.push({ itemId, text: clean, at });
    while (list.length > 6) list.shift();
  }
}

export function computeTranscriptEchoOverlap(candidateText, referenceText) {
  const cleanA = String(candidateText ?? "").normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "");
  const cleanB = String(referenceText ?? "").normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "");
  if (!cleanA || !cleanB) return 0;
  if (cleanA.length < 3 || cleanB.length < 3) {
    return cleanA.length >= 2 && cleanB.includes(cleanA) ? 1 : 0;
  }
  const refBigrams = new Set();
  for (let i = 0; i < cleanB.length - 1; i += 1) {
    refBigrams.add(cleanB.slice(i, i + 2));
  }
  let total = 0;
  let hits = 0;
  for (let i = 0; i < cleanA.length - 1; i += 1) {
    total += 1;
    if (refBigrams.has(cleanA.slice(i, i + 2))) hits += 1;
  }
  return total > 0 ? hits / total : 0;
}

export function shouldSuppressAcousticEchoTranscript({
  channel,
  text,
  now = Date.now(),
  tracker = null,
  recentRightTranscripts = [],
  recentLeftTranscripts = [],
  latestAssistantAnswer = "",
} = {}) {
  const trimmed = String(text ?? "").trim();
  if (trimmed.length < 2) return { suppress: false, reason: null };

  // 1. Suppress loudspeaker bleed picked up by candidate's microphone (`left` channel)
  if (channel === "left") {
    const recentBleed = Boolean(tracker && now - (tracker.lastBleedAt ?? 0) <= 2_600);
    for (let i = recentRightTranscripts.length - 1; i >= 0; i -= 1) {
      const rightItem = recentRightTranscripts[i];
      if (!rightItem || now - rightItem.at > 3_200) continue;
      const overlap = computeTranscriptEchoOverlap(trimmed, rightItem.text);
      if (overlap >= 0.68 || (recentBleed && overlap >= 0.5)) {
        return { suppress: true, reason: "loudspeaker_bleed_on_mic" };
      }
    }
    return { suppress: false, reason: null };
  }

  // 2. Suppress remote conference-room echo of candidate's own voice returning on `right` (system audio) channel
  if (channel === "right" && tracker) {
    const sinceGenuineCandidateMs = now - (tracker.lastGenuineCandidateMicAt ?? 0);
    const hasCandidateVoicePeak = (tracker.lastGenuineCandidateMicAt ?? 0) > 0
      && (tracker.recentCandidatePeakRms ?? 0) >= 0.02;
    const candidateRecentlySpoke = hasCandidateVoicePeak && sinceGenuineCandidateMs <= 3_200;
    const candidateSpokeWithinEchoWindow = hasCandidateVoicePeak && sinceGenuineCandidateMs <= 8_000;
    const remoteSignalWeak = (tracker.recentSystemRms ?? 0) < Math.max(0.032, (tracker.recentCandidatePeakRms ?? 0) * 0.65);
    const hasInterviewerQuestionCue = BARGE_IN_CUE_RE.test(trimmed)
      || /[？?]$/u.test(trimmed)
      || /(?:请问|想问|追问|为什么|怎么|如何|如果|假如|那你|你能|能不能|讲讲|介绍一下|刚才|你说|你提到|那这块|那这里)/u.test(trimmed);
    if (!hasInterviewerQuestionCue && candidateSpokeWithinEchoWindow) {
      const cleanChars = trimmed.replace(/[\s\p{P}]/gu, "").length;
      for (let i = recentLeftTranscripts.length - 1; i >= 0; i -= 1) {
        const leftItem = recentLeftTranscripts[i];
        if (!leftItem || now - leftItem.at > 8_000) continue;
        const overlap = computeTranscriptEchoOverlap(trimmed, leftItem.text);
        if ((candidateRecentlySpoke && remoteSignalWeak && overlap >= 0.65) || (cleanChars >= 4 && overlap >= 0.76)) {
          return { suppress: true, reason: "remote_candidate_voice_echo" };
        }
      }
      if (latestAssistantAnswer) {
        const assistantOverlap = computeTranscriptEchoOverlap(trimmed, latestAssistantAnswer);
        if (
          (cleanChars >= 5 && candidateRecentlySpoke && remoteSignalWeak && assistantOverlap >= 0.68)
          || (cleanChars >= 6 && assistantOverlap >= 0.78)
        ) {
          return { suppress: true, reason: "remote_assistant_reading_echo" };
        }
      }
    }
  }

  return { suppress: false, reason: null };
}

export function sanitizeAsrStatusMessage(value) {
  return String(value ?? "")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [已隐藏]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{12,})\b/gi, "[API Key 已隐藏]")
    .replace(/\b(?:connect\s+)?(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|ENETUNREACH)\b[^；。]*/gi, "语音服务暂时无法连接")
    .replace(/\b(?:https?|wss?):\/\/[^\s；。]+/gi, "[服务地址已隐藏]")
    .replace(/\b(?:\d{1,3}\.){3}\d{1,3}:\d{2,5}\b/g, "[服务地址已隐藏]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

export function smoothRealtimeAudioLevel(previous, current) {
  if (!previous) return current;
  const smoothChannel = (before, next) => ({
    rms: Math.min(1, before.rms * 0.58 + next.rms * 0.42),
    peak: Math.min(1, Math.max(next.peak, before.peak * 0.78)),
  });
  return {
    microphone: smoothChannel(previous.microphone, current.microphone),
    systemAudio: smoothChannel(previous.systemAudio, current.systemAudio),
  };
}


export function isBackchannelFiller(value) {
  return isListeningBackchannel(value);
}

export function isIncompleteSetupFragment(value) {
  return isDanglingSetupClause(value);
}


export function resolveAutomaticAnswerDelay(text, configuredMs = DEFAULT_AUTO_ANSWER_COOLDOWN_MS) {
  const numeric = Number(configuredMs);
  const baseMs = Number.isFinite(numeric)
    ? Math.min(10_000, Math.max(0, Math.round(numeric)))
    : DEFAULT_AUTO_ANSWER_COOLDOWN_MS;
  if (baseMs < 100) return baseMs;
  const normalized = String(text ?? "").trim();
  if (!normalized) return baseMs;
  if (isIncompleteSetupFragment(normalized)) {
    return Math.min(10_000, Math.max(baseMs + 220, 920));
  }
  if (baseMs < 500) {
    if (/[？?]$/u.test(normalized) && normalized.length >= 5) return Math.max(200, baseMs - 40);
    if (normalized.length < 6 && !/[。！？?!]$/u.test(normalized)) return baseMs + 140;
    return baseMs;
  }
  if (/[。！？?!]$/u.test(normalized) && normalized.length >= 6) return Math.max(500, baseMs - 100);
  if (normalized.length < 8 && !/[。！？?!]$/u.test(normalized)) return Math.min(10_000, baseMs + 100);
  return baseMs;
}

export function createPcmEarlyEndpointTracker() {
  return {
    hadSpeech: false,
    speechEpoch: 0,
    committedSpeechEpoch: -1,
    lastSpeechAt: 0,
    postSpeechSilentMs: 0,
    consecutiveSilentFrames: 0,
    candidateSpeakingFrames: 0,
    ambientFloorRms: null,
    observedQuietFloor: false,
    recentSpeechPeakRms: 0,
  };
}

export function updatePcmEarlyEndpointTracker(
  tracker = createPcmEarlyEndpointTracker(),
  raw = null,
  bytesLength = 0,
  speakerActivity = null,
  now = Date.now(),
) {
  const frameCount = Math.floor(Math.max(0, Number(bytesLength) || 0) / 4);
  const chunkDurationMs = frameCount > 0 ? frameCount / 16 : 0;
  const sysRms = raw?.systemAudio?.rms ?? 0;
  const sysPeak = raw?.systemAudio?.peak ?? 0;

  if (sysRms <= 0.0025 && sysPeak < 0.01) {
    tracker.observedQuietFloor = true;
    tracker.ambientFloorRms = tracker.ambientFloorRms === null
      ? sysRms
      : Math.min(tracker.ambientFloorRms, tracker.ambientFloorRms * 0.5 + sysRms * 0.5);
  } else if (sysRms < 0.0076 && sysPeak < 0.018 && !tracker.observedQuietFloor) {
    tracker.ambientFloorRms = tracker.ambientFloorRms === null
      ? sysRms
      : tracker.ambientFloorRms * 0.7 + sysRms * 0.3;
  }

  const adaptiveFloorGate = !tracker.observedQuietFloor
    && tracker.ambientFloorRms !== null
    && tracker.recentSpeechPeakRms >= sysRms * 6
    ? Math.min(0.0075, Math.max(0.0045, tracker.ambientFloorRms * 1.32))
    : 0.0045;

  if (sysRms >= 0.008) {
    if (tracker.postSpeechSilentMs > 0 || !tracker.hadSpeech) {
      tracker.speechEpoch += 1;
    }
    tracker.hadSpeech = true;
    tracker.lastSpeechAt = now;
    tracker.recentSpeechPeakRms = Math.max(sysRms, (tracker.recentSpeechPeakRms ?? 0) * 0.92);
    tracker.postSpeechSilentMs = 0;
    tracker.consecutiveSilentFrames = 0;
  } else if (sysRms >= adaptiveFloorGate || sysPeak >= 0.018) {
    tracker.postSpeechSilentMs = 0;
    tracker.consecutiveSilentFrames = 0;
  } else if (tracker.hadSpeech && chunkDurationMs > 0) {
    tracker.postSpeechSilentMs = Number((tracker.postSpeechSilentMs + chunkDurationMs).toFixed(2));
    tracker.consecutiveSilentFrames += 1;
  }

  if (speakerActivity?.isCandidateSpeaking) {
    tracker.candidateSpeakingFrames += 1;
  } else {
    tracker.candidateSpeakingFrames = 0;
  }
  return tracker;
}

const CLEFT_QUESTION_DE_END_RE = /(?:怎么|如何|怎样|为什么|为何|什么原因|靠什么|用什么|通过什么|基于什么|按什么|哪(?:个|些|里|块)|谁)(?:[^，,。？?]{0,18}?)(?:做|实现|设计|解决|处理|优化|保证|防止|避免|考虑|选|定|算|划分|导致|造成|工作|运转|配合|对齐|校验|隔离|拆分|迁移|恢复|容错|兜底|压缩|拦截|过滤|训练|微调|推理|检索|调度|同步|切换|演进|排查|定位|评估|衡量|落地|支撑|适配|接入|干什么|做什么)(?:[^，,。？?的]{0,12})的[？?。！!]?$/u;
const BARE_POSSESSIVE_PRONOUN_DE_END_RE = /(?:你|你们|我|我们|咱们|他|他们|它|它们|自己)的[？?。！!]?$/u;
const DANGLING_HESITATION_END_RE = /(?:就是|那个|这个|比如说|那如果|假如说|还有就是|另外就是|以及|或者|还是|而且|并且|但是|不过)$/u;
const UNFINISHED_HOT_TOPIC_PREFIX_RE = /^(?:(?:嗯+|啊+|好[的吧]?|行|对|那(?:么)?|再(?:追)?问(?:一下|一句)?|请问(?:一下)?)[，,、\s]*)*(?:(?:关于|至于|对于|针对|说到)\s*[^，,。？?吗么呢]{1,18}|(?:为什么|为何)\s*[A-Za-z0-9_+.#-]+)$/iu;

export function isCompleteQuestionForEarlyEndpoint(rawText, trajectory = null, options = {}) {
  const clean = String(rawText ?? "").trim();
  if (!clean) return false;
  if (isListeningBackchannel(clean) || isDeclarativeEchoSetup(clean)) {
    return false;
  }
  const withoutEndPunct = clean.replace(/[。！!.]+$/u, "").trim();
  const isEllipticalHotFollowUpNe = Boolean(
    options.hasHotFollowUp
    && /呢$/u.test(withoutEndPunct)
    && !/[，,、：:—–-]/u.test(withoutEndPunct)
    && clean.replace(/[\s\p{P}]/gu, "").length >= 4
    && !UNFINISHED_HOT_TOPIC_PREFIX_RE.test(withoutEndPunct.replace(/呢$/u, "").trim()),
  );
  if (!isEllipticalHotFollowUpNe && (isDanglingSetupClause(clean) || isIncompleteSetupFragment(clean))) {
    return false;
  }
  if (/[,，、：:—–-]$/u.test(clean)) return false;
  if (DANGLING_HESITATION_END_RE.test(withoutEndPunct)) return false;
  if (
    /的$/u.test(withoutEndPunct)
    && !/[？?]$/u.test(clean)
    && (BARE_POSSESSIVE_PRONOUN_DE_END_RE.test(withoutEndPunct) || !CLEFT_QUESTION_DE_END_RE.test(withoutEndPunct))
  ) {
    return false;
  }
  if (options.hasHotFollowUp && clean.replace(/[\s\p{P}]/gu, "").length >= 3) {
    if (!/[？?]$/u.test(clean) && UNFINISHED_HOT_TOPIC_PREFIX_RE.test(withoutEndPunct)) {
      return false;
    }
    if (
      trajectory?.readyForDraft
      || /[？?]$/u.test(clean)
      || /(?:吗|么|呢|吧|对吧|是吧)$/u.test(withoutEndPunct)
      || Boolean(trajectory?.hasQuestionCue && clean.replace(/[\s\p{P}]/gu, "").length >= 5)
    ) {
      return true;
    }
    return false;
  }
  if (options.hasPreReadCoding && clean.replace(/[\s\p{P}]/gu, "").length >= 5) {
    return true;
  }
  if (!trajectory?.readyForDraft) return false;
  return Boolean(
    /[？?]$/u.test(clean)
    || trajectory.hasQuestionCue
    || /(?:吗|么|呢|吧|怎么|如何|为什么|为何|是什么|有哪些|是多少|讲讲|介绍一下|说说|聊聊)$/iu.test(withoutEndPunct),
  );
}

export function resolveSpeculativeCommitDelayMs({
  rawTurnText = "",
  fullText = "",
  configuredMs = DEFAULT_AUTO_ANSWER_COOLDOWN_MS,
  draftState = null,
  localCardAnswered = false,
  preReadCodingReady = false,
} = {}) {
  const effectiveRaw = String(rawTurnText || fullText || "").trim();
  const effectiveFull = String(fullText || rawTurnText || "").trim();
  const baseMs = resolveAutomaticAnswerDelay(effectiveRaw, configuredMs);
  if (baseMs <= SPECULATIVE_ZERO_GAP_READY_MS) return baseMs;
  if (
    !effectiveFull
    || isIncompleteSetupFragment(effectiveRaw)
    || (isVisualDeicticQuestion(effectiveFull) && !preReadCodingReady)
  ) {
    return baseMs;
  }
  if (draftState === "ready" || localCardAnswered === true || preReadCodingReady === true) {
    return Math.min(baseMs, SPECULATIVE_ZERO_GAP_READY_MS);
  }
  if (draftState === "streaming" || draftState === "inflight") {
    return Math.min(baseMs, SPECULATIVE_ZERO_GAP_STREAMING_MS);
  }
  return baseMs;
}
