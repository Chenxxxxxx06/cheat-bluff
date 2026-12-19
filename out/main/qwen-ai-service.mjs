export class AiServiceError extends Error {
  constructor(message, { code = "ai_provider_error", status = null, cause = null } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = "AiServiceError";
    this.code = code;
    this.status = status;
    this.publicMessage = message;
  }
}

export function createQwenAiService(settingsStore, options = {}) {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? 60_000;
  if (typeof fetchImpl !== "function") throw new TypeError("A fetch implementation is required");

  return {
    async complete({ messages, image = null, tier = "standard", maxTokens = null, temperature = 0.25, onDelta = null, signal = null } = {}) {
      const credentials = settingsStore.getCredentials();
      const useFastModel = !image && tier === "fast" && Boolean(credentials.fastTextModel) && credentials.fastTextModel !== credentials.textModel;
      const model = image
        ? credentials.visionModel
        : (useFastModel ? credentials.fastTextModel : credentials.textModel);
      const resolvedMaxTokens = maxTokens === 0
        ? 0
        : (maxTokens ?? (credentials.maxAnswerTokens === 0 ? 0 : (credentials.maxAnswerTokens ?? 1400)));
      const makeRequest = (targetModel) => ({
        fetchImpl,
        timeoutMs,
        credentials,
        model: targetModel,
        messages: attachImage(messages, image),
        maxTokens: resolvedMaxTokens,
        temperature,
        disableThinking: !image
          && isDashScopeBaseUrl(credentials.baseUrl)
          && /^qwen(?:3|-(?:plus|turbo|flash|max))/i.test(String(targetModel ?? "")),
        signal,
      });
      const execute = (req) => (typeof onDelta === "function"
        ? requestChatCompletionStream({ ...req, onDelta })
        : requestChatCompletion(req));
      try {
        return await execute(makeRequest(model));
      } catch (err) {
        if (useFastModel && (err?.status === 429 || err?.status === 403 || err?.status === 404)) {
          return execute(makeRequest(credentials.textModel));
        }
        throw err;
      }
    },

    async embed(texts, options = {}) {
      if (!Array.isArray(texts) || texts.length === 0 || texts.length > 10) {
        throw new AiServiceError("单次 Embedding 请求必须包含 1–10 段文本。", { code: "ai_invalid_embedding_batch" });
      }
      const credentials = settingsStore.getCredentials();
      const payload = await requestJson({
        fetchImpl,
        timeoutMs: Number.isFinite(options.timeoutMs) ? Math.max(100, options.timeoutMs) : timeoutMs,
        url: `${credentials.baseUrl}/embeddings`,
        credentials,
        signal: options.signal,
        body: {
          model: credentials.embeddingModel,
          input: texts.map((text) => String(text ?? "").slice(0, 12_000)),
          encoding_format: "float",
        },
      });
      const vectors = [...(payload?.data ?? [])]
        .sort((left, right) => (left.index ?? 0) - (right.index ?? 0))
        .map((item) => item.embedding);
      if (vectors.length !== texts.length || vectors.some((vector) => !Array.isArray(vector) || vector.length < 2)) {
        throw new AiServiceError("Embedding 服务返回了无效向量。", { code: "ai_invalid_embedding_response" });
      }
      return { model: payload.model ?? credentials.embeddingModel, vectors };
    },

    async testConnection() {
      const reply = await this.complete({
        messages: [
          { role: "system", content: "You are a connection test. Reply briefly." },
          { role: "user", content: "请只回复：连接成功" },
        ],
        maxTokens: 16,
        temperature: 0,
      });
      return { ok: true, reply };
    },

    async testVisionConnection() {
      const reply = await this.complete({
        messages: [
          { role: "system", content: "You are a connection test. Reply briefly." },
          { role: "user", content: "请识别图片并只回复：视觉连接成功" },
        ],
        image: {
          mimeType: "image/png",
          imageData: "iVBORw0KGgoAAAANSUhEUgAAAIAAAACACAIAAABMXPacAAAACXBIWXMAAAPoAAAD6AG1e1JrAAABv0lEQVR4nO3VSREDQRADwYUzEA22wBiGHp0RQlC6vveL3g7Ch/6bRpABMaDLLdSAGNA8hhrQHIQJ6qZ8QAxoHkMNaA7CBHVTPiAGNI+hBjQHYYK6KR8QA5rHUAOagzBB3ZQPiAHNY6gBzUGYoG7KB8SA5jHUgOYgTFA35QNiQPMYakBzECaom/IBMaB5DDWgOQgT1E35gBjQPIYa0ByECeqmfEAMaB5DDWgOwgR1Uz4gBjSPoQY0B2GCuikfEAOax1ADmoMwQd2UD4gBzWOoAc1BmKBuygfEgOYx1IDmIExQN+UDYkDzGGpAcxAmqJvyATGgeQw1oDkIE9RN+YAY0DyGGtAchAnqpnxADGgeQw1oDsIEdVM+IAY0j6EGNAdhgropHxADmsdQA5qDMEHdlA+IAc1jqAHNQZigbsoHxIDmMdSA5iBMUDflA2JA8xhqQHMQJqib8gExoHkMNaA5CBPUTfmAGNA8hhrQHIQJ6qZ8QAxoHkMNaA7CBHVTPiAGNI+hBjQHYYK6KR8QA5rHUAOagzBB3ZQPiAHNY6gBzUGYoG7KB8SA5jHUgOYgTFA35QNiQPMYakBzECaoOYuJ/qGFBZL3W232AAAAAElFTkSuQmCC",
        },
        maxTokens: 24,
        temperature: 0,
      });
      return { ok: true, reply };
    },

    getRuntimeConfig() {
      const settings = settingsStore.getPublicSettings();
      return {
        maxAnswerTokens: settings.maxAnswerTokens,
        unlimitedTokens: settings.maxAnswerTokens === 0,
        autoAnswerCooldownMs: settings.autoAnswerCooldownMs,
        interviewerOnlyAudio: settings.interviewerOnlyAudio !== false,
        embeddingModel: settings.embeddingModel,
      };
    },
  };
}

export function createUnavailableAiService() {
  return {
    async complete() {
      throw new AiServiceError("请先在“设置 → AI 与本地数据 → AI 模型”中配置 API Key。", {
        code: "ai_not_configured",
      });
    },
  };
}

function isDashScopeBaseUrl(baseUrl) {
  try {
    const host = new URL(String(baseUrl ?? "")).hostname.toLowerCase();
    return host === "aliyuncs.com" || host.endsWith(".aliyuncs.com");
  } catch {
    return String(baseUrl ?? "").toLowerCase().includes("aliyuncs.com");
  }
}

function buildChatCompletionBody({ model, messages, stream, maxTokens, temperature, disableThinking }) {
  const modelId = String(model ?? "").trim();
  const isOpenAiReasoning = /^(?:o1|o3|o4)(?:[-_.]|$)/i.test(modelId);
  const usesMaxCompletionTokens = isOpenAiReasoning || /^gpt-5(?:[-_.]|$)/i.test(modelId);
  const hasTokenCap = Number.isInteger(maxTokens) && maxTokens > 0;
  return {
    model,
    messages,
    stream,
    ...(hasTokenCap
      ? (usesMaxCompletionTokens ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens })
      : {}),
    ...(!isOpenAiReasoning && Number.isFinite(temperature) ? { temperature } : {}),
    ...(disableThinking ? { enable_thinking: false } : {}),
  };
}

export function stripModelThinkingBlocks(value) {
  const raw = String(value ?? "");
  if (!raw.includes("<think>")) return raw;
  return raw.replace(/<think>[\s\S]*?<\/think>\s*/giu, "");
}

export function createThinkingTagStreamFilter() {
  const OPEN_TAG = "<think>";
  const CLOSE_TAG = "</think>";
  let decidedStart = false;
  let insideThink = false;
  let carry = "";

  return {
    push(chunk) {
      const text = String(chunk ?? "");
      if (!text) return "";
      if (!decidedStart && !insideThink) {
        carry += text;
        const trimmedLead = carry.replace(/^\s+/u, "");
        if (!trimmedLead) return "";
        const lowerLead = trimmedLead.toLowerCase();
        if (OPEN_TAG.startsWith(lowerLead) && lowerLead.length < OPEN_TAG.length) {
          return "";
        }
        if (lowerLead.startsWith(OPEN_TAG)) {
          decidedStart = true;
          insideThink = true;
          carry = trimmedLead.slice(OPEN_TAG.length);
        } else {
          decidedStart = true;
          const out = carry;
          carry = "";
          return out;
        }
      } else if (insideThink) {
        carry += text;
      } else {
        return text;
      }

      if (insideThink) {
        const closeIdx = carry.toLowerCase().indexOf(CLOSE_TAG);
        if (closeIdx === -1) {
          // Retain only trailing suffix that could partially match </think>
          if (carry.length > CLOSE_TAG.length) {
            carry = carry.slice(-(CLOSE_TAG.length - 1));
          }
          return "";
        }
        insideThink = false;
        const afterClose = carry.slice(closeIdx + CLOSE_TAG.length).replace(/^\s+/u, "");
        carry = "";
        return afterClose;
      }
      return "";
    },
    flush() {
      if (insideThink) {
        carry = "";
        insideThink = false;
        return "";
      }
      const out = carry;
      carry = "";
      return out;
    },
  };
}

async function requestChatCompletion({ fetchImpl, timeoutMs, credentials, model, messages, maxTokens, temperature, disableThinking = false, signal }) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener?.("abort", abort, { once: true });
  if (signal?.aborted) controller.abort();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  timeout.unref?.();
  try {
    const response = await fetchImpl(`${credentials.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${credentials.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(buildChatCompletionBody({
        model,
        messages,
        stream: false,
        maxTokens,
        temperature,
        disableThinking,
      })),
      signal: controller.signal,
    });
    const payload = await readJsonResponse(response);
    if (!response.ok) throw providerHttpError(response.status, payload);
    const content = stripModelThinkingBlocks(normalizeContent(payload?.choices?.[0]?.message?.content)).trim();
    if (!content) throw new AiServiceError("AI 服务返回了空内容。", { code: "ai_empty_response" });
    return content;
  } catch (error) {
    if (error instanceof AiServiceError) throw error;
    if (error?.name === "AbortError") {
      throw new AiServiceError(signal?.aborted ? "AI 请求已取消。" : "AI 请求超时，请检查网络或 Base URL。", {
        code: signal?.aborted ? "ai_cancelled" : "ai_timeout",
        cause: error,
      });
    }
    throw new AiServiceError("无法连接 AI 服务，请检查网络与 Base URL。", { code: "ai_network_error", cause: error });
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener?.("abort", abort);
  }
}

async function requestChatCompletionStream({ fetchImpl, timeoutMs, credentials, model, messages, maxTokens, temperature, disableThinking = false, onDelta, signal }) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener?.("abort", abort, { once: true });
  if (signal?.aborted) controller.abort();
  const timeout = setTimeout(() => controller.abort(), Math.max(timeoutMs, 90_000));
  timeout.unref?.();
  let response;
  try {
    response = await fetchImpl(`${credentials.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { Authorization: `Bearer ${credentials.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(buildChatCompletionBody({
        model,
        messages,
        stream: true,
        maxTokens,
        temperature,
        disableThinking,
      })),
      signal: controller.signal,
    });
    if (!response.ok) {
      const payload = await readJsonResponse(response);
      throw providerHttpError(response.status, payload);
    }
    if (!response.body) throw new AiServiceError("AI 服务没有返回流式响应。", { code: "ai_missing_stream" });
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: false });
    const thinkFilter = createThinkingTagStreamFilter();
    let pending = "";
    let result = "";
    let totalBytes = 0;
    let streamCompleted = false;
    const emitVisibleDelta = (visibleDelta) => {
      if (!visibleDelta) return;
      result += visibleDelta;
      if (result.length > 2_000_000) throw new AiServiceError("AI 流式响应过大。", { code: "ai_stream_too_large" });
      onDelta(visibleDelta);
    };
    const consumeLine = (rawLine) => {
      const line = rawLine.trim();
      if (!line.startsWith("data:")) return;
      const raw = line.slice(5).trim();
      if (!raw) return;
      if (raw === "[DONE]") {
        streamCompleted = true;
        return;
      }
      let item;
      try {
        item = JSON.parse(raw);
      } catch {
        return;
      }
      if (item?.error) throw providerHttpError(Number(item.error.status ?? 500), item);
      if (item?.choices?.[0]?.finish_reason) streamCompleted = true;
      const rawContent = item?.choices?.[0]?.delta?.content;
      const delta = typeof rawContent === "string" ? rawContent : normalizeContent(rawContent);
      if (!delta) return;
      emitVisibleDelta(thinkFilter.push(delta));
    };
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > 8 * 1024 * 1024) {
          await reader.cancel();
          throw new AiServiceError("AI 流式响应超过 8 MB 限制。", { code: "ai_stream_too_large" });
        }
        pending += decoder.decode(value, { stream: true });
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() ?? "";
        for (const line of lines) consumeLine(line);
      }
      pending += decoder.decode();
      if (pending.trim()) consumeLine(pending);
      emitVisibleDelta(thinkFilter.flush());
    } finally {
      reader.releaseLock();
    }
    if (!result.trim()) throw new AiServiceError("AI 服务返回了空的流式内容。", { code: "ai_empty_response" });
    if (!streamCompleted) {
      throw new AiServiceError("AI 流式连接在回答完成前中断，请重试。", { code: "ai_stream_incomplete" });
    }
    return result;
  } catch (error) {
    if (error instanceof AiServiceError) throw error;
    if (error?.name === "AbortError") throw new AiServiceError(signal?.aborted ? "AI 请求已取消。" : "AI 请求超时。", { code: signal?.aborted ? "ai_cancelled" : "ai_timeout", cause: error });
    throw new AiServiceError("无法连接 AI 服务，请检查网络与 Base URL。", { code: "ai_network_error", cause: error });
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener?.("abort", abort);
  }
}

async function requestJson({ fetchImpl, timeoutMs, url, credentials, body, signal = null }) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener?.("abort", abort, { once: true });
  if (signal?.aborted) controller.abort();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  timeout.unref?.();
  try {
    const response = await fetchImpl(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${credentials.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const payload = await readJsonResponse(response);
    if (!response.ok) throw providerHttpError(response.status, payload);
    return payload;
  } catch (error) {
    if (error instanceof AiServiceError) throw error;
    if (error?.name === "AbortError") {
      throw new AiServiceError(signal?.aborted ? "Embedding 请求已取消。" : "Embedding 请求超时。", {
        code: signal?.aborted ? "ai_cancelled" : "ai_timeout",
        cause: error,
      });
    }
    throw new AiServiceError("无法连接 AI 服务。", { code: "ai_network_error", cause: error });
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener?.("abort", abort);
  }
}

function providerHttpError(status, payload) {
  const providerMessage = cleanProviderMessage(payload?.error?.message ?? payload?.message);
  const message = status === 401 || status === 403
    ? "API Key 无效、无权限，或与当前地域的 Base URL 不匹配。"
    : providerMessage ? `AI 服务返回错误：${providerMessage}` : `AI 服务返回 HTTP ${status}。`;
  return new AiServiceError(message, { status });
}

function attachImage(messages, image) {
  const cloned = Array.isArray(messages)
    ? messages.map((message) => ({ ...message }))
    : [];
  if (!image) return cloned;
  const mimeType = /^image\/[a-z0-9.+-]+$/i.test(image.mimeType ?? "") ? image.mimeType : "image/png";
  const imageData = String(image.imageData ?? "").replace(/^data:[^;]+;base64,/, "");
  if (!imageData) throw new AiServiceError("截图内容为空，无法使用视觉模型。", { code: "ai_invalid_image" });
  const lastUserIndex = cloned.findLastIndex((message) => message.role === "user");
  const text = lastUserIndex >= 0 ? normalizeContent(cloned[lastUserIndex].content) : "请分析这张截图并回答其中的问题。";
  const content = [
    { type: "image_url", image_url: { url: `data:${mimeType};base64,${imageData}` } },
    { type: "text", text: text || "请分析这张截图并回答其中的问题。" },
  ];
  if (lastUserIndex >= 0) cloned[lastUserIndex] = { ...cloned[lastUserIndex], content };
  else cloned.push({ role: "user", content });
  return cloned;
}

async function readJsonResponse(response) {
  try {
    return await response.json();
  } catch (error) {
    if (error?.name === "AbortError") throw error;
    if (!response.ok) return null;
    throw new AiServiceError("AI 服务返回了无法解析的响应。", { code: "ai_invalid_response" });
  }
}

function normalizeContent(content) {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => typeof part === "string" ? part : typeof part?.text === "string" ? part.text : "")
    .filter(Boolean)
    .join("\n")
    .trim();
}

function cleanProviderMessage(value) {
  if (typeof value !== "string") return "";
  return value
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\b(?:sk-[A-Za-z0-9._-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{12,})\b/gi, "[REDACTED_KEY]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}
