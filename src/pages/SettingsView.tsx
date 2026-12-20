import { useEffect, useState } from "react";
import { CheckCircle2, KeyRound, Mic, Shield, Sliders, Wallet, XCircle } from "lucide-react";
import {
  api,
  type AppOverview,
  type AudioDeviceInfo,
  type BudgetEstimate,
  type StereoLevelFrame,
} from "../api";

interface Props {
  overview: AppOverview;
  onRefresh: () => void;
  onNotify: (msg: string) => void;
}

export function SettingsView({ overview, onRefresh, onNotify }: Props) {
  const [tab, setTab] = useState<"ai" | "audio" | "stealth" | "budget" | "appearance">("ai");

  // AI settings state
  const s = overview.aiSettings;
  const [provider, setProvider] = useState(s.provider);
  const [profileName, setProfileName] = useState(s.profileName);
  const [baseUrl, setBaseUrl] = useState(s.baseUrl);
  const [apiKey, setApiKey] = useState("");
  const [asrApiKey, setAsrApiKey] = useState("");
  const [textModel, setTextModel] = useState(s.textModel);
  const [fastTextModel, setFastTextModel] = useState(s.fastTextModel);
  const [visionModel, setVisionModel] = useState(s.visionModel);
  const [embeddingModel, setEmbeddingModel] = useState(s.embeddingModel);
  const [asrModel, setAsrModel] = useState(s.asrModel);
  const [asrUrl, setAsrUrl] = useState(s.asrUrl);
  const [asrVocabId, setAsrVocabId] = useState(s.asrVocabularyId);
  const [maxTokens, setMaxTokens] = useState(s.maxAnswerTokens);
  const [cooldownMs, setCooldownMs] = useState(s.autoAnswerCooldownMs);
  const [interviewerOnly, setInterviewerOnly] = useState(s.interviewerOnlyAudio);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    components: Record<string, { ok: boolean; detail: string }>;
  } | null>(null);

  // Audio state
  const [devices, setDevices] = useState<AudioDeviceInfo[]>([]);
  const [inputDev, setInputDev] = useState(overview.prefs.audioDevices.microphoneDeviceId);
  const [outputDev, setOutputDev] = useState(overview.prefs.audioDevices.systemAudioDeviceId);
  const [meterRunning, setMeterRunning] = useState(false);
  const [meterLvl, setMeterLvl] = useState<StereoLevelFrame | null>(null);

  // Budget state
  const [budget, setBudget] = useState<BudgetEstimate | null>(null);
  const [manualBal, setManualBal] = useState("");
  const [akId, setAkId] = useState("");
  const [akSecret, setAkSecret] = useState("");

  useEffect(() => {
    setProvider(s.provider);
    setProfileName(s.profileName);
    setBaseUrl(s.baseUrl);
    setTextModel(s.textModel);
    setFastTextModel(s.fastTextModel);
    setVisionModel(s.visionModel);
    setEmbeddingModel(s.embeddingModel);
    setAsrModel(s.asrModel);
    setAsrUrl(s.asrUrl);
    setAsrVocabId(s.asrVocabularyId);
    setMaxTokens(s.maxAnswerTokens);
    setCooldownMs(s.autoAnswerCooldownMs);
    setInterviewerOnly(s.interviewerOnlyAudio);
  }, [s.activeProfileId, s.updatedAt]);

  useEffect(() => {
    if (tab === "audio") {
      void api.getAudioDevices().then((res) => {
        setDevices(res.devices);
        setInputDev(res.selection.microphoneDeviceId);
        setOutputDev(res.selection.systemAudioDeviceId);
      });
    }
    if (tab === "budget") {
      void api.getBudget().then(setBudget);
    }
    return () => {
      void api.stopAudioMeter();
      setMeterRunning(false);
    };
  }, [tab]);

  useEffect(() => {
    const unlisten = api.onAudioMeter((lvl) => setMeterLvl(lvl));
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, []);

  const applyQwenPreset = () => {
    setProvider("qwen");
    setBaseUrl("https://dashscope.aliyuncs.com/compatible-mode/v1");
    setTextModel("qwen-plus");
    setFastTextModel("qwen-flash");
    setVisionModel("qwen3-vl-plus");
    setEmbeddingModel("text-embedding-v4");
    setAsrModel("paraformer-realtime-v2");
    setAsrUrl("wss://dashscope.aliyuncs.com/api-ws/v1/inference");
  };

  const handleSaveAi = async () => {
    try {
      await api.saveAiSettings({
        provider,
        profileName,
        baseUrl,
        textModel,
        fastTextModel,
        visionModel,
        embeddingModel,
        asrModel,
        asrUrl,
        asrVocabularyId: asrVocabId,
        maxAnswerTokens: Number(maxTokens) || 0,
        autoAnswerCooldownMs: Number(cooldownMs) || 700,
        interviewerOnlyAudio: interviewerOnly,
        ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        ...(provider === "custom" && asrApiKey.trim() ? { asrApiKey: asrApiKey.trim() } : {}),
      });
      setApiKey("");
      setAsrApiKey("");
      onRefresh();
      onNotify("AI 连接设置已通过 Windows DPAPI 加密保存");
    } catch (err) {
      onNotify(String(err));
    }
  };

  const handleTestAi = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.testAiConnections();
      setTestResult(res);
    } catch (err) {
      onNotify(String(err));
    } finally {
      setTesting(false);
    }
  };

  const toggleMeter = async () => {
    if (meterRunning) {
      await api.stopAudioMeter();
      setMeterRunning(false);
    } else {
      await api.setAudioSelection(inputDev, outputDev);
      await api.startAudioMeter();
      setMeterRunning(true);
    }
  };

  const micDevices = devices.filter((d) => d.kind === "microphone");
  const sysDevices = devices.filter((d) => d.kind === "system-audio");

  return (
    <div className="page-scroll">
      <div className="page-container stack">
        <div className="page-header" style={{ marginBottom: 6 }}>
          <div>
            <h1 className="page-title">设置</h1>
            <p className="page-subtitle">
              所有密钥与知识库均由 Windows 当前用户 DPAPI 加密保护，从不以明文落盘
            </p>
          </div>
        </div>

        <div className="segmented" style={{ alignSelf: "flex-start" }}>
          <button type="button" className={tab === "ai" ? "active" : ""} onClick={() => setTab("ai")}>
            AI 连接
          </button>
          <button type="button" className={tab === "audio" ? "active" : ""} onClick={() => setTab("audio")}>
            音频与语音
          </button>
          <button type="button" className={tab === "stealth" ? "active" : ""} onClick={() => setTab("stealth")}>
            隐身与快捷键
          </button>
          <button type="button" className={tab === "budget" ? "active" : ""} onClick={() => setTab("budget")}>
            费用与预算
          </button>
          <button type="button" className={tab === "appearance" ? "active" : ""} onClick={() => setTab("appearance")}>
            外观与数据
          </button>
        </div>

        {tab === "ai" && (
          <div className="card stack">
            <div className="row-between">
              <div className="row">
                <KeyRound size={16} />
                <span style={{ fontWeight: 600 }}>模型与统一 API Key</span>
                <span className={`badge ${s.hasApiKey ? "badge-success" : "badge-warning"}`}>
                  {s.hasApiKey ? "已加密保存" : "未配置"}
                </span>
              </div>
              <div className="row">
                <button type="button" className="btn btn-sm" onClick={applyQwenPreset}>
                  填入百炼 Qwen 预设
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={testing || !s.hasApiKey}
                  onClick={() => void handleTestAi()}
                >
                  {testing ? "正在测试 4 项连接..." : "测试全部连接"}
                </button>
              </div>
            </div>

            <div className="row" style={{ flexWrap: "wrap" }}>
              {s.connectionProfiles.length > 0 && (
                <>
                  <span style={{ fontSize: 12.5, color: "var(--fg-muted)" }}>连接配置：</span>
                  <select
                    className="select"
                    style={{ width: 220 }}
                    value={s.activeProfileId ?? ""}
                    onChange={async (e) => {
                      await api.saveAiSettings({ profileAction: "activate", profileId: e.target.value });
                      onRefresh();
                    }}
                  >
                    {s.connectionProfiles.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name} ({p.textModel})
                      </option>
                    ))}
                  </select>
                </>
              )}
              <button
                type="button"
                className="btn btn-sm"
                onClick={async () => {
                  try {
                    await api.saveAiSettings({ profileAction: "create" });
                    onRefresh();
                    onNotify("已新建空白连接配置");
                  } catch (e) {
                    onNotify(String(e));
                  }
                }}
              >
                新建配置
              </button>
              {s.connectionProfiles.length > 1 && s.activeProfileId && (
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  onClick={async () => {
                    try {
                      await api.saveAiSettings({
                        profileAction: "remove",
                        profileId: s.activeProfileId,
                      });
                      onRefresh();
                      onNotify("已删除该连接配置");
                    } catch (e) {
                      onNotify(String(e));
                    }
                  }}
                >
                  删除当前配置
                </button>
              )}
            </div>

            <div className="grid-2">
              <div className="field">
                <label>配置名称</label>
                <input
                  className="input"
                  value={profileName}
                  onChange={(e) => setProfileName(e.target.value)}
                />
              </div>
              <div className="field">
                <label>服务商类型</label>
                <select className="select" value={provider} onChange={(e) => setProvider(e.target.value)}>
                  <option value="qwen">阿里云百炼 / Qwen（统一 Key）</option>
                  <option value="custom">自定义 OpenAI 兼容接口</option>
                </select>
              </div>
            </div>

            <div className="field">
              <label>统一 API Key（留空表示保留当前已加密密钥）</label>
              <div className="row">
                <input
                  className="input"
                  type="password"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={s.hasApiKey ? "••••••••••••••••（已加密保存，填写新 Key 可覆盖）" : "粘贴你的 API Key"}
                />
                {s.hasApiKey && (
                  <button
                    type="button"
                    className="btn btn-danger btn-sm"
                    onClick={async () => {
                      await api.clearAiApiKey();
                      onRefresh();
                      onNotify("已清除本地 API Key");
                    }}
                  >
                    清除密钥
                  </button>
                )}
              </div>
            </div>

            {provider === "custom" && (
              <div className="field">
                <label>独立 ASR API Key（可选，留空则复用上方统一 Key）</label>
                <input
                  className="input"
                  type="password"
                  value={asrApiKey}
                  onChange={(e) => setAsrApiKey(e.target.value)}
                  placeholder={s.hasSeparateAsrApiKey ? "••••••••（已配置独立 ASR 密钥）" : "留空复用统一 API Key"}
                />
              </div>
            )}

            <div>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setShowAdvanced((v) => !v)}
              >
                <Sliders size={13} />
                <span>{showAdvanced ? "收起高级模型与接口地址" : "展开高级模型与接口地址"}</span>
              </button>
            </div>

            {showAdvanced && (
              <div className="stack card-subtle">
                <div className="grid-2">
                  <div className="field">
                    <label>Chat / Embedding Base URL</label>
                    <input className="input" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} />
                  </div>
                  <div className="field">
                    <label>实时语音 ASR WebSocket URL</label>
                    <input className="input" value={asrUrl} onChange={(e) => setAsrUrl(e.target.value)} />
                  </div>
                  <div className="field">
                    <label>主回答模型 (textModel)</label>
                    <input className="input" value={textModel} onChange={(e) => setTextModel(e.target.value)} />
                  </div>
                  <div className="field">
                    <label>极速抢跑模型 (fastTextModel，可选)</label>
                    <input
                      className="input"
                      value={fastTextModel}
                      onChange={(e) => setFastTextModel(e.target.value)}
                      placeholder="留空则使用主回答模型"
                    />
                  </div>
                  <div className="field">
                    <label>视觉截图模型 (visionModel)</label>
                    <input className="input" value={visionModel} onChange={(e) => setVisionModel(e.target.value)} />
                  </div>
                  <div className="field">
                    <label>向量模型 (embeddingModel)</label>
                    <input
                      className="input"
                      value={embeddingModel}
                      onChange={(e) => setEmbeddingModel(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label>实时语音模型 (asrModel)</label>
                    <input className="input" value={asrModel} onChange={(e) => setAsrModel(e.target.value)} />
                  </div>
                  <div className="field">
                    <label>ASR 热词表 ID（可选，如 vocab-xxx）</label>
                    <input
                      className="input"
                      value={asrVocabId}
                      onChange={(e) => setAsrVocabId(e.target.value)}
                      placeholder="留空不启用自定义热词表"
                    />
                  </div>
                  <div className="field">
                    <label>单次回答最大 Token（0 = 不限）</label>
                    <input
                      className="input"
                      type="number"
                      value={maxTokens}
                      onChange={(e) => setMaxTokens(Number(e.target.value))}
                    />
                  </div>
                  <div className="field">
                    <label>自动回答防抖冷却 (ms)</label>
                    <input
                      className="input"
                      type="number"
                      value={cooldownMs}
                      onChange={(e) => setCooldownMs(Number(e.target.value))}
                    />
                  </div>
                </div>
              </div>
            )}

            <div className="row" style={{ justifyContent: "flex-end" }}>
              <button type="button" className="btn btn-primary" onClick={() => void handleSaveAi()}>
                加密保存连接
              </button>
            </div>

            {testResult && (
              <div className="grid-2" style={{ paddingTop: 10, borderTop: "1px solid var(--border-subtle)" }}>
                {Object.entries(testResult.components).map(([label, item]) => (
                  <div key={label} className="card-subtle row-between">
                    <div className="row" style={{ gap: 6 }}>
                      {item.ok ? (
                        <CheckCircle2 size={15} style={{ color: "var(--success)" }} />
                      ) : (
                        <XCircle size={15} style={{ color: "var(--danger)" }} />
                      )}
                      <span style={{ fontWeight: 600, fontSize: 13 }}>{label}</span>
                    </div>
                    <span style={{ fontSize: 12, color: "var(--fg-muted)" }}>{item.detail}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {tab === "audio" && (
          <div className="card stack">
            <div className="row-between">
              <div className="row">
                <Mic size={16} />
                <span style={{ fontWeight: 600 }}>原生 WASAPI 双声道音频捕获</span>
              </div>
              <button type="button" className="btn btn-sm" onClick={() => void toggleMeter()}>
                {meterRunning ? "停止音量监测" : "实时监测双声道电平"}
              </button>
            </div>

            <div className="grid-2">
              <div className="field">
                <label>面试官声音来源（系统音频回环 Loopback）</label>
                <select
                  className="select"
                  value={outputDev}
                  onChange={(e) => {
                    setOutputDev(e.target.value);
                    void api.setAudioSelection(inputDev, e.target.value);
                  }}
                >
                  <option value="system-default">系统默认播放设备（推荐）</option>
                  {sysDevices.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.label} {d.isDefault ? "(默认)" : ""}
                    </option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label>我的声音来源（麦克风）</label>
                <select
                  className="select"
                  value={inputDev}
                  onChange={(e) => {
                    setInputDev(e.target.value);
                    void api.setAudioSelection(e.target.value, outputDev);
                  }}
                >
                  <option value="system-default">系统默认麦克风</option>
                  {micDevices.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.label} {d.isDefault ? "(默认)" : ""}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <label className="row" style={{ fontSize: 13.5, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={interviewerOnly}
                onChange={async (e) => {
                  const val = e.target.checked;
                  setInterviewerOnly(val);
                  await api.saveAiSettings({ interviewerOnlyAudio: val });
                  onRefresh();
                }}
              />
              <span>仅转写面试官（系统回环声道），省一半 ASR 费用并彻底避免自己说话误触发</span>
            </label>

            {meterRunning && (
              <div className="card-subtle stack" style={{ gap: 10 }}>
                <div className="row">
                  <span style={{ width: 92, fontSize: 12.5 }}>面试官 (系统)</span>
                  <div className="meter-track">
                    <div
                      className="meter-fill interviewer"
                      style={{ width: `${Math.min(100, Math.round((meterLvl?.systemAudio.rms ?? 0) * 400))}%` }}
                    />
                  </div>
                </div>
                <div className="row">
                  <span style={{ width: 92, fontSize: 12.5 }}>我 (麦克风)</span>
                  <div className="meter-track">
                    <div
                      className="meter-fill"
                      style={{ width: `${Math.min(100, Math.round((meterLvl?.microphone.rms ?? 0) * 400))}%` }}
                    />
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {tab === "stealth" && (
          <div className="card stack">
            <div className="row-between">
              <div className="row">
                <Shield size={16} />
                <span style={{ fontWeight: 600 }}>Windows 防屏幕共享捕获保护</span>
              </div>
              <span className="badge badge-success">悬浮窗强制锁定防截屏</span>
            </div>

            <label className="row" style={{ fontSize: 13.5, cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={overview.stealth.enabled}
                onChange={async (e) => {
                  await api.setMainStealth(e.target.checked);
                  onRefresh();
                  onNotify(e.target.checked ? "主窗口已开启防截屏捕获" : "主窗口已允许屏幕共享捕获");
                }}
              />
              <span>主窗口也开启 WDA_EXCLUDEFROMCAPTURE 防捕获保护（在腾讯会议 / Zoom / 飞书共享屏幕中完全隐身）</span>
            </label>

            <div className="card-subtle stack" style={{ gap: 8 }}>
              <div className="section-label">全局面试快捷键</div>
              {[
                ["Ctrl + Alt + I", "切换悬浮窗「穿透模式 / 交互模式」（穿透时点击直达下方会议窗口）"],
                ["Ctrl + Alt + A", "立即基于最新面试官语音触发回答"],
                ["Ctrl + Alt + S", "静默截取当前屏幕并调用视觉模型解题（自动避开本软件窗口）"],
                ["Ctrl + Alt + H", "一键隐藏 / 恢复显示隐身悬浮窗"],
                ["Ctrl + Alt + 1 / 2 / 3", "秒切口述长度：速答 / 标准 / 深挖（不与浏览器快捷键冲突）"],
                ["Ctrl + Alt + D", "一键继续深挖当前回答（防复读连续推进）"],
                ["Ctrl + Alt + X", "切换实时面试自动回答 / 手动触发模式"],
                ["Ctrl + Alt + C", "立即停止当前流式回答生成"],
                ["Ctrl + Alt + Shift + Q", "紧急秒退整个应用并安全保存记录"],
              ].map(([key, desc]) => (
                <div key={key} className="row-between" style={{ fontSize: 13 }}>
                  <code style={{ fontWeight: 600 }}>{key}</code>
                  <span style={{ color: "var(--fg-secondary)" }}>{desc}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === "budget" && (
          <div className="card stack">
            <div className="row-between">
              <div className="row">
                <Wallet size={16} />
                <span style={{ fontWeight: 600 }}>面试余额与剩余时长估算</span>
              </div>
              {budget?.hoursLow != null && budget?.hoursHigh != null && (
                <span className="badge badge-success">
                  预计可面 {budget.hoursLow.toFixed(1)} – {budget.hoursHigh.toFixed(1)} 小时
                </span>
              )}
            </div>

            <div className="grid-2">
              <div className="field">
                <label>手工录入当前余额（CNY）</label>
                <div className="row">
                  <input
                    className="input"
                    type="number"
                    value={manualBal}
                    onChange={(e) => setManualBal(e.target.value)}
                    placeholder={
                      budget?.balance?.amount != null ? String(budget.balance.amount) : "例如 50.00"
                    }
                  />
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={async () => {
                      const val = Number(manualBal);
                      if (!Number.isFinite(val)) return;
                      const updated = await api.setManualBalance(val);
                      setBudget(updated);
                      setManualBal("");
                      onNotify("已更新余额快照");
                    }}
                  >
                    保存
                  </button>
                </div>
              </div>
              <div className="card-subtle">
                <div className="section-label">当前余额</div>
                <div style={{ fontSize: 20, fontWeight: 650 }}>
                  {budget?.balance?.amount != null ? `¥ ${budget.balance.amount.toFixed(2)}` : "未录入"}
                </div>
                <div style={{ fontSize: 11.5, color: "var(--fg-muted)" }}>
                  按每小时 ¥{budget?.hourlyLowCny ?? 3} – ¥{budget?.hourlyHighCny ?? 8} 估算
                </div>
              </div>
            </div>

            <div className="card-subtle stack">
              <div style={{ fontWeight: 550, fontSize: 13 }}>可选：阿里云 RAM 账单余额直连查询</div>
              <div className="grid-2">
                <input
                  className="input"
                  value={akId}
                  onChange={(e) => setAkId(e.target.value)}
                  placeholder="RAM AccessKey ID"
                />
                <input
                  className="input"
                  type="password"
                  value={akSecret}
                  onChange={(e) => setAkSecret(e.target.value)}
                  placeholder="RAM AccessKey Secret"
                />
              </div>
              <div className="row">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={!akId.trim() || !akSecret.trim()}
                  onClick={async () => {
                    try {
                      const updated = await api.saveBillingCredentials(akId, akSecret);
                      setBudget(updated);
                      setAkId("");
                      setAkSecret("");
                      onNotify("RAM 账单凭据已加密保存");
                    } catch (e) {
                      onNotify(String(e));
                    }
                  }}
                >
                  加密保存 RAM 凭据
                </button>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={!budget?.hasBillingCredentials}
                  onClick={async () => {
                    try {
                      const updated = await api.queryAliyunBalance();
                      setBudget(updated);
                      onNotify("余额查询成功");
                    } catch (e) {
                      onNotify(String(e));
                    }
                  }}
                >
                  立即查询阿里云余额
                </button>
              </div>
            </div>
          </div>
        )}

        {tab === "appearance" && (
          <div className="card stack">
            <div className="field">
              <label>界面主题</label>
              <div className="segmented" style={{ alignSelf: "flex-start" }}>
                {(["system", "light", "dark"] as const).map((t) => (
                  <button
                    key={t}
                    type="button"
                    className={overview.prefs.theme === t ? "active" : ""}
                    onClick={async () => {
                      await api.saveDesktopPrefs({ theme: t });
                      onRefresh();
                    }}
                  >
                    {t === "system" ? "跟随系统" : t === "light" ? "浅色" : "深色"}
                  </button>
                ))}
              </div>
            </div>

            <div className="field">
              <label>默认口述回答长度</label>
              <div className="segmented" style={{ alignSelf: "flex-start" }}>
                {(["quick", "standard", "deep"] as const).map((len) => (
                  <button
                    key={len}
                    type="button"
                    className={overview.prefs.defaultAnswerLength === len ? "active" : ""}
                    onClick={async () => {
                      await api.saveDesktopPrefs({ defaultAnswerLength: len });
                      onRefresh();
                    }}
                  >
                    {len === "quick" ? "速答 (20s)" : len === "deep" ? "深挖 (80s)" : "标准 (45s)"}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid-2">
              <div className="field">
                <label>悬浮窗背景不透明度（{Math.round(overview.prefs.overlayOpacity * 100)}%）</label>
                <input
                  type="range"
                  min={0.5}
                  max={1}
                  step={0.02}
                  value={overview.prefs.overlayOpacity}
                  onChange={async (e) => {
                    await api.saveDesktopPrefs({ overlayOpacity: Number(e.target.value) });
                    onRefresh();
                  }}
                />
              </div>
              <div className="field">
                <label>悬浮窗默认字号（{overview.prefs.overlayFontSize} px）</label>
                <input
                  type="range"
                  min={12}
                  max={20}
                  step={1}
                  value={overview.prefs.overlayFontSize}
                  onChange={async (e) => {
                    await api.saveDesktopPrefs({ overlayFontSize: Number(e.target.value) });
                    onRefresh();
                  }}
                />
              </div>
            </div>

            <div className="card-subtle">
              <div className="section-label">当前挂载的本地加密数据目录</div>
              <code style={{ fontSize: 12, wordBreak: "break-all" }}>{overview.userDataDir}</code>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
