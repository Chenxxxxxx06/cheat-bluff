import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export interface StealthStatus {
  enabled: boolean;
  overlayLocked: boolean;
  affinity: number;
  mode: string;
  platformSupported: boolean;
}

export interface DesktopPrefs {
  theme: string;
  locale: string;
  accent: string | null;
  stealth: { mainWindowHiddenFromCapture: boolean };
  audioDevices: { microphoneDeviceId: string; systemAudioDeviceId: string };
  defaultAnswerLength: "quick" | "standard" | "deep" | string;
  overlayOpacity: number;
  overlayFontSize: number;
  overlayBounds?: {
    x: number;
    y: number;
    width: number;
    height: number;
    physicalX?: number | null;
    physicalY?: number | null;
    scaleFactor?: number | null;
  } | null;
}

export interface PublicConnectionProfile {
  id: string;
  name: string;
  provider: string;
  baseUrl: string;
  textModel: string;
}

export interface PublicAiSettings {
  profileName: string;
  activeProfileId: string | null;
  connectionProfiles: PublicConnectionProfile[];
  provider: string;
  baseUrl: string;
  textModel: string;
  fastTextModel: string;
  visionModel: string;
  embeddingModel: string;
  asrModel: string;
  asrUrl: string;
  maxAnswerTokens: number;
  unlimitedTokens: boolean;
  autoAnswerCooldownMs: number;
  interviewerOnlyAudio: boolean;
  asrVocabularyId: string;
  hasApiKey: boolean;
  hasSeparateAsrApiKey: boolean;
  singleApiKeyMode: boolean;
  updatedAt: string | null;
}

export interface PreReadCodingProblem {
  isCodingProblem: boolean;
  codingScore: number;
  problemTitle: string;
  problemText: string;
  detectedLanguage: string;
  capturedAtMs: number;
}

export interface SessionSnapshot {
  active: boolean;
  interviewId: string | null;
  workspaceId: string | null;
  title: string;
  automationMode: "auto" | "manual" | string;
  answerLength: "quick" | "standard" | "deep" | string;
  asrState: string;
  asrModel: string;
  screenPrereadEnabled: boolean;
  prereadProblem: PreReadCodingProblem | null;
  startedAt: string | null;
}

export interface AppOverview {
  version: string;
  userDataDir: string;
  ocrLanguages: string[];
  stealth: StealthStatus;
  prefs: DesktopPrefs;
  aiSettings: PublicAiSettings;
  session: SessionSnapshot;
  profileCount: number;
  cardCount: number;
  indexedChunks: number;
  workspaceCount: number;
  interviewCount: number;
}

export interface AudioDeviceInfo {
  id: string;
  label: string;
  kind: "microphone" | "system-audio" | string;
  isDefault: boolean;
}

export interface StereoLevelFrame {
  microphone: { rms: number; peak: number };
  systemAudio: { rms: number; peak: number };
  correlation: number;
  timestamp: number;
}

export interface WorkspaceRecord {
  id: string;
  name: string;
  roleTrackId: string | null;
  personalProfileId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PersonalProfile {
  id: string;
  name: string;
  role?: string | null;
  targetRole: string;
  background: string;
  confirmedExperience: string;
  createdAt: string;
  updatedAt: string;
}

export interface PersonalSource {
  id: string;
  profileId: string;
  name: string;
  path?: string | null;
  contentHash: string;
  relationship: string;
  charCount?: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface SpokenAnswers {
  quick?: string | null;
  standard?: string | null;
  deep?: string | null;
}

export interface PersonalCard {
  id: string;
  profileId: string;
  sourceId: string;
  title: string;
  summary: string;
  quote: string;
  question: string;
  project?: string | null;
  kind: string;
  category: string;
  status: string;
  spokenAnswers?: SpokenAnswers | null;
  aliases: string[];
  followUps: string[];
  uncertainties: string[];
  tags: string[];
  lineStart?: number | null;
  lineEnd?: number | null;
  updatedAt: string;
}

export interface SearchHit {
  chunkId: string;
  documentId: string;
  documentName: string;
  title: string;
  content: string;
  sourceType: string;
  score: number;
  semanticScore?: number | null;
}

export interface InterviewTranscriptItem {
  id: string;
  source: "media" | "mic" | string;
  content: string;
  isFinal: boolean;
  createdAt: string;
}

export interface InterviewAnswerMessage {
  id: string;
  role: "user" | "assistant" | string;
  content: string;
  parentMessageId?: string | null;
  answerSource?: string | null;
  answerLength?: string | null;
  evidenceIds: string[];
  includeScreenshot: boolean;
  createdAt: string;
}

export interface InterviewRecord {
  id: string;
  workspaceId?: string | null;
  personalProfileId?: string | null;
  title: string;
  language: string;
  status: string;
  startAt: string;
  endAt?: string | null;
  deletedAt?: string | null;
  durationSeconds?: number | null;
  reviewNotes?: string | null;
  transcripts: InterviewTranscriptItem[];
  answers: InterviewAnswerMessage[];
}

export interface StudyCues {
  thesis: string;
  anchors: string[];
  metrics: string[];
  boundaries: string[];
}

export interface JdReadinessReport {
  coverageRatio: number;
  jdTermsCount: number;
  matchedTerms: string[];
  uncoveredTerms: string[];
  drills: { kind: string; label: string; question: string }[];
}

export interface BudgetEstimate {
  status: string;
  spendableCny: number | null;
  hourlyLowCny: number;
  hourlyHighCny: number;
  hoursLow: number | null;
  hoursHigh: number | null;
  balance: { amount: number | null; currency: string; source: string; updatedAt: string | null } | null;
  assumptions: {
    mode: string;
    reserveCny: number;
    hourlyLowCny: number;
    hourlyHighCny: number;
    asrStreams: number;
    asrMinutesPerHour: number;
    questionsPerHourLow: number;
    questionsPerHourHigh: number;
    localCardPercent: number;
    contingencyPercent: number;
  };
  hasBillingCredentials: boolean;
}

export const api = {
  getOverview: () => invoke<AppOverview>("get_app_overview"),
  getStealth: () => invoke<StealthStatus>("get_stealth_status"),
  setMainStealth: (enabled: boolean) => invoke<StealthStatus>("set_main_stealth", { enabled }),
  getDesktopPrefs: () => invoke<DesktopPrefs>("get_desktop_prefs"),
  saveDesktopPrefs: (patch: {
    theme?: string;
    accent?: string;
    defaultAnswerLength?: string;
    overlayOpacity?: number;
    overlayFontSize?: number;
  }) => invoke<DesktopPrefs>("save_desktop_prefs", patch),

  getAiSettings: () => invoke<PublicAiSettings>("get_ai_settings"),
  saveAiSettings: (input: Record<string, unknown>) =>
    invoke<PublicAiSettings>("save_ai_settings", { input }),
  clearAiApiKey: () => invoke<PublicAiSettings>("clear_ai_api_key"),
  testAiConnections: () =>
    invoke<{ ok: boolean; components: Record<string, { ok: boolean; detail: string }> }>(
      "test_ai_connections",
    ),

  getAudioDevices: () =>
    invoke<{
      devices: AudioDeviceInfo[];
      selection: { microphoneDeviceId: string; systemAudioDeviceId: string };
    }>("get_audio_devices"),
  setAudioSelection: (microphoneDeviceId: string, systemAudioDeviceId: string) =>
    invoke("set_audio_selection", { microphoneDeviceId, systemAudioDeviceId }),
  startAudioMeter: () => invoke("start_audio_meter"),
  stopAudioMeter: () => invoke("stop_audio_meter"),

  startInterview: (params: { workspaceId?: string | null; title?: string; language?: string }) =>
    invoke<SessionSnapshot>("start_realtime_interview", params),
  endInterview: () => invoke<SessionSnapshot>("end_realtime_interview"),
  getSessionSnapshot: () => invoke<SessionSnapshot>("get_realtime_snapshot"),
  updateRealtimeSettings: (patch: {
    automationMode?: string;
    answerLength?: string;
    screenPrereadEnabled?: boolean;
  }) => invoke<SessionSnapshot>("update_realtime_settings", patch),
  triggerAnswer: (input: {
    text?: string;
    useLatestTranscript?: boolean;
    includeScreenshot?: boolean;
    answerLength?: string;
    parentMessageId?: string;
    isDeepDive?: boolean;
  }) => invoke<string>("trigger_realtime_answer", { input }),
  cancelAnswer: () => invoke("cancel_realtime_answer"),
  setOverlayPassive: (passive: boolean) => invoke<boolean>("set_overlay_passive", { passive }),
  getOverlayPassive: () => invoke<boolean>("get_overlay_passive"),
  quitApp: () => invoke("quit_application"),

  listWorkspaces: () => invoke<WorkspaceRecord[]>("list_workspaces"),
  createWorkspace: (name?: string, personalProfileId?: string | null) =>
    invoke<WorkspaceRecord>("create_workspace", { name, personalProfileId }),
  getWorkspaceDetail: (workspaceId: string) =>
    invoke<{
      workspace: WorkspaceRecord;
      resumeText: string;
      jdText: string;
      history: { messages: { id: string; role: string; content: string; createdAt: string }[] };
    }>("get_workspace_detail", { workspaceId }),
  saveWorkspaceMaterials: (params: {
    workspaceId: string;
    name?: string;
    personalProfileId?: string | null;
    resumeText?: string;
    jdText?: string;
  }) => invoke("save_workspace_materials", params),
  deleteWorkspace: (workspaceId: string) => invoke("delete_workspace", { workspaceId }),
  extractLocalFile: (path: string) =>
    invoke<{ title: string; text: string; mediaType: string }>("extract_local_file", { path }),
  workspaceChatSend: (workspaceId: string, prompt: string) =>
    invoke<string>("workspace_chat_send", { workspaceId, prompt }),

  getPersonalLibrary: (profileId?: string | null) =>
    invoke<{
      profiles: PersonalProfile[];
      activeProfileId: string | null;
      profile: PersonalProfile | null;
      sources: PersonalSource[];
      cards: PersonalCard[];
      feedback: { id: string; role: string; questions: string; notes: string; createdAt: string }[];
      indexedDocuments: number;
      indexedChunks: number;
    }>("get_personal_library", { profileId }),
  savePersonalProfile: (input: {
    id?: string;
    name: string;
    targetRole?: string;
    background?: string;
    confirmedExperience?: string;
  }) => invoke<PersonalProfile>("save_personal_profile", { input }),
  setActiveProfile: (profileId: string) => invoke("set_active_profile", { profileId }),
  importPersonalFiles: (profileId: string, paths: string[], relationship?: string) =>
    invoke<{ imported: number; skipped: number }>("import_personal_files", {
      profileId,
      paths,
      relationship,
    }),
  importPersonalText: (profileId: string, name: string, content: string, relationship?: string) =>
    invoke("import_personal_text", { profileId, name, content, relationship }),
  importCuratedPackage: (profileId: string, path: string) =>
    invoke<{ sources: number; cards: number }>("import_curated_package_file", { profileId, path }),
  savePersonalCard: (input: {
    id?: string;
    profileId: string;
    title: string;
    question: string;
    summary: string;
    project?: string;
    kind?: string;
    status?: string;
    spokenQuick?: string;
    spokenStandard?: string;
    spokenDeep?: string;
    tags?: string[];
    followUps?: string[];
  }) => invoke<PersonalCard>("save_personal_card", { input }),
  deletePersonalSource: (sourceId: string) => invoke("delete_personal_source", { sourceId }),
  searchKnowledge: (query: string, limit?: number) =>
    invoke<SearchHit[]>("search_knowledge_playground", { query, limit }),

  listInterviews: (includeDeleted = false) =>
    invoke<InterviewRecord[]>("list_interviews", { includeDeleted }),
  updateInterviewRecord: (params: {
    id: string;
    title?: string;
    reviewNotes?: string;
    softDelete?: boolean;
    restore?: boolean;
  }) => invoke<InterviewRecord>("update_interview_record", params),
  exportInterviewFile: (id: string, format: "html" | "markdown" | "json", outputPath: string) =>
    invoke<string>("export_interview_file", { id, format, outputPath }),
  transferInterviewToFeedback: (interviewId: string) =>
    invoke("transfer_interview_to_feedback", { interviewId }),

  studyCoachJdReadiness: (jdText: string, profileId?: string | null) =>
    invoke<JdReadinessReport>("study_coach_jd_readiness", { jdText, profileId }),
  studyCoachCardCues: (cardId: string) => invoke<StudyCues>("study_coach_card_cues", { cardId }),

  getBudget: () => invoke<BudgetEstimate>("get_budget_estimate"),
  setManualBalance: (amount: number) => invoke<BudgetEstimate>("set_manual_budget_balance", { amount }),
  saveBudgetAssumptions: (assumptions: BudgetEstimate["assumptions"]) =>
    invoke<BudgetEstimate>("save_budget_assumptions", { assumptions }),
  saveBillingCredentials: (accessKeyId: string, accessKeySecret: string) =>
    invoke<BudgetEstimate>("save_billing_credentials", { accessKeyId, accessKeySecret }),
  queryAliyunBalance: () => invoke<BudgetEstimate>("query_aliyun_balance"),

  onInterviewEvent: (cb: (payload: Record<string, unknown>) => void): Promise<UnlistenFn> =>
    listen<Record<string, unknown>>("interview:event", (e) => cb(e.payload)),
  onAudioLevels: (cb: (lvl: StereoLevelFrame) => void): Promise<UnlistenFn> =>
    listen<StereoLevelFrame>("audio:levels", (e) => cb(e.payload)),
  onAudioMeter: (cb: (lvl: StereoLevelFrame) => void): Promise<UnlistenFn> =>
    listen<StereoLevelFrame>("audio:meter", (e) => cb(e.payload)),
  onOverlayMode: (cb: (p: { passive: boolean }) => void): Promise<UnlistenFn> =>
    listen<{ passive: boolean }>("overlay:mode-changed", (e) => cb(e.payload)),
  onShortcutAction: (cb: (p: { action: string }) => void): Promise<UnlistenFn> =>
    listen<{ action: string }>("shortcut:action", (e) => cb(e.payload)),
  onStealthChanged: (cb: (s: StealthStatus) => void): Promise<UnlistenFn> =>
    listen<StealthStatus>("stealth:changed", (e) => cb(e.payload)),
  onPrefsChanged: (cb: (p: DesktopPrefs) => void): Promise<UnlistenFn> =>
    listen<DesktopPrefs>("prefs:changed", (e) => cb(e.payload)),
  onWorkspaceChatDelta: (
    cb: (p: { workspaceId: string; turnId: string; delta: string }) => void,
  ): Promise<UnlistenFn> =>
    listen<{ workspaceId: string; turnId: string; delta: string }>("workspace:chat-delta", (e) =>
      cb(e.payload),
    ),
};
