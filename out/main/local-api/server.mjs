import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { recoverInterruptedInterviews } from "../interview-workflow.mjs";
import { ReplicaDataStore, cleanName, isoNow, replicaSession } from "./data-store.mjs";
import { KnowledgeIndex } from "../knowledge/knowledge-index.mjs";
import { createPersonalLibrary } from "../knowledge/personal-library.mjs";
import { extractUploadedDocument } from "../knowledge/extractors.mjs";
import { generateVerifiedInterviewCards } from "../knowledge/interview-cards.mjs";
import { createUnavailableAsrService } from "../paraformer-asr.mjs";
import { createUnavailableAiService } from "../qwen-ai-service.mjs";
import {
  DEFAULT_JSON_LIMIT_BYTES,
  HttpRequestError,
  applyCors,
  clampInteger,
  isAllowedLocalHost,
  isAuthorizedLocalRequest,
  isSafeResourceId,
  isTextLikeContentType,
  listen,
  readJson,
  readRaw,
  resolveContainedPath,
  sanitizePlainObject,
  sanitizeSensitiveErrorText,
  sendJson,
  sendNotFound,
} from "./http-utils.mjs";
import {
  folderIngestionKey,
  ingestKnowledgeSource,
  recoverInterruptedKnowledgeDocuments,
  recoverPendingKnowledgeReplacements,
  runSerializedSourceIngestion,
} from "./knowledge-ingestion.mjs";
import {
  applyPreparationIntent,
  beginLocalAgentTurn,
   cancelLocalAgentTurn,
  completeLocalAgentTurn,
  finishInterview,
  interviewSummary,
  preparationSnapshot,
  resolveWorkspaceLanguage,
  retrieveInterviewKnowledge,
  retrieveWorkspaceKnowledge,
  serializeAgentSse,
} from "./workspace-preparation.mjs";
import {
  buildFastAnswerLead,
  configureRealtimeSocket,
  resolveAutomaticAnswerDelay,
} from "./realtime-session.mjs";
import { createScreenPreReader } from "../screen-prereader.mjs";

export { buildFastAnswerLead, resolveAutomaticAnswerDelay, retrieveInterviewKnowledge, retrieveWorkspaceKnowledge };

const DEFAULT_HOST = "127.0.0.1";
const APP_VERSION = JSON.parse(await readFile(new URL('../../../package.json', import.meta.url), 'utf8')).version;
const DEFAULT_PORT = 43149;
const JSON_LIMIT_BYTES = DEFAULT_JSON_LIMIT_BYTES;
const WS_TICKET_TTL_MS = 60_000;

function pruneExpiredTickets(tickets, now = Date.now()) {
  for (const [key, record] of tickets.entries()) {
    if (!record || (Number.isFinite(record.expiresAt) && record.expiresAt <= now)) {
      tickets.delete(key);
    }
  }
}

export async function startReplicaApiServer(options = {}) {
  const host = options.host ?? DEFAULT_HOST;
  const requestedPort = options.port ?? DEFAULT_PORT;
  const authToken = options.authToken ?? randomUUID().replaceAll("-", "");
  const store = options.store ?? (await new ReplicaDataStore(options.dataDirectory, { cipher: options.dataCipher }).initialize());
  await recoverInterruptedInterviews(store);
  const aiService = options.aiService ?? createUnavailableAiService();
  const asrService = options.asrService ?? createUnavailableAsrService();
  const knowledgeIndex = options.knowledgeIndex ?? (await new KnowledgeIndex({
    filePath: join(store.dataDirectory, "knowledge-index.json"),
    aiService,
    cipher: options.dataCipher,
  }).initialize());
  await recoverPendingKnowledgeReplacements(store, knowledgeIndex);
  await recoverInterruptedKnowledgeDocuments(store, knowledgeIndex);
  const personalLibrary = createPersonalLibrary({store, knowledgeIndex, aiService, ocr: options.ocr});
  await personalLibrary.initialize();
  const screenPreReader = options.screenPreReader
    ?? (options.ocr && typeof options.captureScreenFrame === "function"
      ? createScreenPreReader({
          ocr: options.ocr,
          captureFrame: options.captureScreenFrame,
          pollIntervalMs: options.screenPreReadIntervalMs,
        })
      : null);
  const ownsScreenPreReader = !options.screenPreReader && Boolean(screenPreReader);
  const tickets = new Map();
  const sourceIngestionLocks = new Map();
  // Tickets are single-use, so lease state must outlive the ticket that created it.
  // The desktop actor treats a lease generation rollback as a different physical
  // identity and rejects every subsequent server frame.
  const realtimeSessions = new Map();
  const server = createServer((request, response) => {
    routeRequest({
      request,
      response,
      store,
      host,
      port: server.address()?.port ?? requestedPort,
      tickets,
      sourceIngestionLocks,
      realtimeSessions,
      aiService,
      knowledgeIndex,
      personalLibrary,
      authToken,
      onClearLocalData: options.onClearLocalData,
    })
      .catch((error) => {
        if (error instanceof HttpRequestError) {
          if (!response.headersSent) sendJson(response, error.status, { message: error.publicMessage });
          else response.destroy();
          return;
        }
        console.error("[replica-api] Request failed:", sanitizeSensitiveErrorText(error));
        if (!response.headersSent) sendJson(response, 500, { message: "本地服务处理失败，请查看日志后重试。" });
        else response.destroy();
      });
  });
  const sockets = new WebSocketServer({ noServer: true });

  server.on("upgrade", (request, socket, head) => {
    const origin = request.headers.origin;
    if (!isAllowedLocalHost(request.headers.host) || (origin && origin !== "cheater://localhost")) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    let url;
    try {
      url = new URL(request.url, `http://${host}`);
    } catch {
      socket.destroy();
      return;
    }
    const match = url.pathname.match(/^\/(?:api\/)?realtime\/([^/]+)$/);
    pruneExpiredTickets(tickets);
    const ticket = url.searchParams.get("ticket");
    const ticketRecord = ticket ? tickets.get(ticket) : null;
    const reservation = ticketRecord?.reservation ?? null;
    let requestedInterviewId = "";
    try {
      requestedInterviewId = match ? decodeURIComponent(match[1]) : "";
    } catch {
      requestedInterviewId = "";
    }
    if (!match || !isSafeResourceId(requestedInterviewId) || !reservation || reservation.interviewId !== requestedInterviewId) {
      socket.write("HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    tickets.delete(ticket);
    ticketRecord.session.hasConnected = true;
    sockets.handleUpgrade(request, socket, head, (webSocket) => {
      sockets.emit("connection", webSocket, request, ticketRecord);
    });
  });

  sockets.on("connection", (socket, _request, ticketRecord) => {
    configureRealtimeSocket(socket, ticketRecord, store, aiService, asrService, knowledgeIndex, {
      screenPreReader,
    });
  });

  await listen(server, requestedPort, host);
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : requestedPort;
  console.info(`[replica-api] Listening at http://${host}:${port}`);
  return {
    host,
    port,
    store,
    server,
    sockets,
    authToken,
    personalLibrary,
    screenPreReader,
    async close() {
      if (ownsScreenPreReader) await screenPreReader?.dispose?.();
      await personalLibrary.close();
      for (const client of sockets.clients) client.close(1001, "Replica service stopping");
      server.closeIdleConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function routeRequest(context) {
  const { request, response, store, host, port, tickets, sourceIngestionLocks, realtimeSessions, aiService, knowledgeIndex, authToken, onClearLocalData } = context;
  if (!isAllowedLocalHost(request.headers.host)) {
    sendJson(response, 400, { message: "本地 API 主机地址无效。" });
    return;
  }
  if (!applyCors(request, response)) {
    sendJson(response, 403, { message: "当前来源无权访问本地 API。" });
    return;
  }
  if (request.method === "OPTIONS") {
    response.writeHead(204);
    response.end();
    return;
  }

  let url;
  let path;
  try {
    url = new URL(request.url, `http://${host}:${port}`);
    if (/%2f|%5c|%00/i.test(url.pathname)) {
      throw new HttpRequestError(400, "请求路径包含非法编码分隔符。");
    }
    path = decodeURIComponent(url.pathname.replace(/\/+$/, "") || "/");
  } catch (error) {
    if (error instanceof HttpRequestError) throw error;
    throw new HttpRequestError(400, "请求路径格式无效。", { cause: error });
  }
  if (path.includes("\\") || path.includes("\0")) {
    throw new HttpRequestError(400, "请求路径包含非法字符。");
  }
  const method = request.method ?? "GET";

  if (path === "/health") {
    sendJson(response, 200, { ok: true, service: "cheater-local", version: APP_VERSION });
    return;
  }
  if (!isAuthorizedLocalRequest(request, url, authToken)) {
    sendJson(response, 401, { message: "访问本地 API 需要启动令牌。" });
    return;
  }

  const libraryAction = path.match(/^\/api\/personal-library\/([a-z-]+)$/);
  if (libraryAction && method === "POST") {
    try { sendJson(response, 200, await context.personalLibrary.dispatch(libraryAction[1], await readJson(request, JSON_LIMIT_BYTES))); }
    catch (error) { sendJson(response, 400, {message: String(error.message).slice(0, 240)}); }
    return;
  }

  if (path === "/auth/get-session" && method === "GET") {
    sendJson(response, 200, replicaSession(store.state.user));
    return;
  }
  if (path === "/auth/sign-out" && method === "POST") {
    sendJson(response, 200, { success: true });
    return;
  }

  if (path === "/api/account/consent" && method === "PATCH") {
    const body = await readJson(request, JSON_LIMIT_BYTES);
    await store.update((state) => {
      if (typeof body.marketingConsent === "boolean") {
        state.user.marketingConsent = body.marketingConsent;
        state.user.consentMetadata.marketing = body.marketingConsent;
      }
      if (typeof body.acceptedLegalVersion === "string") {
        state.user.consentMetadata.legal = {
          version: body.acceptedLegalVersion,
          acceptedAt: isoNow(),
        };
      }
      state.user.updatedAt = isoNow();
    });
    sendJson(response, 200, { user: store.state.user });
    return;
  }
  if (path === "/api/account" && method === "DELETE") {
    tickets.clear();
    realtimeSessions.clear();
    await context.personalLibrary.cancelAll();
    await knowledgeIndex.clear();
    await store.clearAll();
    await onClearLocalData?.();
    sendJson(response, 200, { success: true });
    return;
  }

  if (path === "/api/role-tracks" && method === "GET") {
    sendJson(response, 200, { roleTracks: store.state.roleTracks });
    return;
  }
  if (path === "/api/role-tracks" && method === "POST") {
    const body = await readJson(request, JSON_LIMIT_BYTES);
    const roleTrack = store.newRoleTrack(body);
    await store.update((state) => state.roleTracks.push(roleTrack));
    sendJson(response, 200, { roleTrack });
    return;
  }
  const roleTrackMatch = path.match(/^\/api\/role-tracks\/([^/]+)$/);
  if (roleTrackMatch) {
    const id = roleTrackMatch[1];
    if (!isSafeResourceId(id)) return sendNotFound(response, "未找到职业方向。");
    const roleTrack = store.state.roleTracks.find((item) => item.id === id);
    if (!roleTrack) return sendNotFound(response, "未找到职业方向。");
    if (method === "PATCH") {
      const body = await readJson(request, JSON_LIMIT_BYTES);
      await store.update(() => {
        roleTrack.name = cleanName(body.name, roleTrack.name);
        roleTrack.updatedAt = isoNow();
      });
      sendJson(response, 200, { roleTrack });
      return;
    }
    if (method === "DELETE") {
      const workspaceIds = store.state.workspaces
        .filter((item) => item.roleTrackId === id)
        .map((item) => item.id);
      await store.update((state) => {
        state.roleTracks = state.roleTracks.filter((item) => item.id !== id);
        state.workspaces = state.workspaces.filter((item) => item.roleTrackId !== id);
        for (const workspaceId of workspaceIds) {
          delete state.workspaceMaterials[workspaceId];
          delete state.workspaceHistories[workspaceId];
          delete state.workspaceAgentStates[workspaceId];
          delete state.workspaceAgentTurns[workspaceId];
          delete state.workspaceCards[workspaceId];
        }
      });
      sendJson(response, 200, { id, workspaceIds });
      return;
    }
  }

  if (path === "/api/workspaces" && method === "GET") {
    const roleTrackId = url.searchParams.get("roleTrackId");
    const workspaces = roleTrackId
      ? store.state.workspaces.filter((item) => item.roleTrackId === roleTrackId)
      : store.state.workspaces;
    sendJson(response, 200, { workspaces:workspaces.filter(item=>!item.archivedAt) });
    return;
  }
  if (path === "/api/workspaces" && method === "POST") {
    const body = await readJson(request, JSON_LIMIT_BYTES);
    const workspace = store.newWorkspace(body);
    await store.update((state) => state.workspaces.push(workspace));
    sendJson(response, 200, { workspace });
    return;
  }

  const workspaceAttachmentPresign = path.match(/^\/api\/workspaces\/([^/]+)\/attachments\/presign$/);
  if (workspaceAttachmentPresign && method === "POST") {
    const workspaceId = workspaceAttachmentPresign[1];
    if (!isSafeResourceId(workspaceId)) throw new HttpRequestError(400, "无效的面试档案编号。");
    const body = await readJson(request, JSON_LIMIT_BYTES);
    const assetId = randomUUID();
    await store.update((state) => {
      state.assets[assetId] = {
        ...body,
        workspaceId,
        kind: "workspace-attachment",
        extraction: String(body.contentType ?? "").startsWith("image/")
          ? { status: "skipped", error: null }
          : { status: "pending", error: null },
        createdAt: isoNow(),
      };
    });
    sendJson(response, 200, {
      assetId,
      uploadUrl: `http://${host}:${port}/uploads/${assetId}?access_token=${encodeURIComponent(authToken)}`,
      requiredHeaders: { "Content-Type": body.contentType ?? "application/octet-stream" },
    });
    return;
  }
  const workspaceAttachmentAction = path.match(/^\/api\/workspaces\/([^/]+)\/attachments\/([^/]+)\/(confirm|read)$/);
  if (workspaceAttachmentAction && method === "POST") {
    const [, workspaceId, assetId, action] = workspaceAttachmentAction;
    if (!isSafeResourceId(workspaceId) || !isSafeResourceId(assetId)) {
      throw new HttpRequestError(400, "无效的附件编号。");
    }
    const asset = Object.hasOwn(store.state.assets, assetId) ? store.state.assets[assetId] : null;
    if (!asset || asset.workspaceId !== workspaceId) return sendNotFound(response, "未找到附件。");
    if (action === "confirm") {
      sendJson(response, 200, { assetId, extraction: asset.extraction ?? { status: "pending", error: null } });
    } else {
      sendJson(response, 200, { downloadUrl: `http://${host}:${port}/uploads/${assetId}?access_token=${encodeURIComponent(authToken)}` });
    }
    return;
  }

  const workspaceAgentState = path.match(/^\/api\/workspaces\/([^/]+)\/agent-state$/);
  if (workspaceAgentState && method === "GET") {
    const workspaceId = workspaceAgentState[1];
    if (!isSafeResourceId(workspaceId)) throw new HttpRequestError(400, "无效的面试档案编号。");
    store.ensureWorkspaceData(workspaceId);
    sendJson(response, 200, { session: store.state.workspaceAgentStates[workspaceId] });
    return;
  }
  const workspaceAgentTurns = path.match(/^\/api\/workspaces\/([^/]+)\/agent-turns$/);
  if (workspaceAgentTurns && method === "POST") {
    const workspaceId = workspaceAgentTurns[1];
    if (!isSafeResourceId(workspaceId)) throw new HttpRequestError(400, "无效的面试档案编号。");
    const body = await readJson(request, JSON_LIMIT_BYTES);
    const rawReqId = cleanName(body.clientRequestId, randomUUID());
    const requestId = isSafeResourceId(rawReqId) ? rawReqId : randomUUID();
    const admission = await beginLocalAgentTurn(store, workspaceId, requestId, body);
    sendJson(response, 202, admission);
    return;
  }
  const workspaceAgentAction = path.match(/^\/api\/workspaces\/([^/]+)\/agent-turns\/([^/]+)\/(input-responses|cancel|events)$/);
  if (workspaceAgentAction) {
    const [, workspaceId, requestId, action] = workspaceAgentAction;
    if (!isSafeResourceId(workspaceId) || !isSafeResourceId(requestId)) {
      throw new HttpRequestError(400, "无效的对话请求编号。");
    }
    store.ensureWorkspaceData(workspaceId);
    if (action === "events" && method === "GET") {
      const after = url.searchParams.get("after");
      response.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      let streamed = false;
      const frames = await completeLocalAgentTurn(store, workspaceId, requestId, aiService, knowledgeIndex, (frame) => {
        streamed = true;
        response.write(serializeAgentSse([frame], null));
      });
      response.end(streamed ? "" : serializeAgentSse(frames, after));
      return;
    }
    if (action === "cancel" && method === "POST") {
      await readJson(request, JSON_LIMIT_BYTES);
      const disposition = await cancelLocalAgentTurn(store, workspaceId, requestId);
      sendJson(response, 202, { requestId, disposition });
      return;
    }
    if (action === "input-responses" && method === "POST") {
      await readJson(request, JSON_LIMIT_BYTES);
      sendJson(response, 202, { requestId, disposition: "existing" });
      return;
    }
  }

  const workspacePreparation = path.match(/^\/api\/workspaces\/([^/]+)\/preparation$/);
  if (workspacePreparation && method === "GET") {
    const workspaceId = workspacePreparation[1];
    if (!isSafeResourceId(workspaceId)) throw new HttpRequestError(400, "无效的面试档案编号。");
    store.ensureWorkspaceData(workspaceId);
    sendJson(response, 200, { snapshot: preparationSnapshot(store, workspaceId) });
    return;
  }
  const workspacePreparationIntent = path.match(/^\/api\/workspaces\/([^/]+)\/preparation\/intents$/);
  if (workspacePreparationIntent && method === "POST") {
    const workspaceId = workspacePreparationIntent[1];
    if (!isSafeResourceId(workspaceId)) throw new HttpRequestError(400, "无效的面试档案编号。");
    const body = await readJson(request, JSON_LIMIT_BYTES);
    store.ensureWorkspaceData(workspaceId);
    const result = await applyPreparationIntent(store, workspaceId, body);
    sendJson(response, 200, result);
    return;
  }
  const workspaceHistory = path.match(/^\/api\/workspaces\/([^/]+)\/history$/);
  if (workspaceHistory && method === "GET") {
    const workspaceId = workspaceHistory[1];
    if (!isSafeResourceId(workspaceId)) throw new HttpRequestError(400, "无效的面试档案编号。");
    store.ensureWorkspaceData(workspaceId);
    sendJson(response, 200, store.state.workspaceHistories[workspaceId]);
    return;
  }
  const workspaceMaterial = path.match(/^\/api\/workspaces\/([^/]+)\/material$/);
  if (workspaceMaterial) {
    const workspaceId = workspaceMaterial[1];
    if (!isSafeResourceId(workspaceId)) throw new HttpRequestError(400, "无效的面试档案编号。");
    store.ensureWorkspaceData(workspaceId);
    if (method === "GET") {
      sendJson(response, 200, store.state.workspaceMaterials[workspaceId]);
      return;
    }
    if (method === "PATCH") {
      const body = sanitizePlainObject(await readJson(request, JSON_LIMIT_BYTES));
      delete body.workspaceId;
      await store.update((state) => {
        const current = state.workspaceMaterials[workspaceId];
        current.material = { ...current.material, ...body, workspaceId, updatedAt: isoNow() };
      });
      sendJson(response, 200, store.state.workspaceMaterials[workspaceId]);
      return;
    }
  }
  const workspaceCards = path.match(/^\/api\/workspaces\/([^/]+)\/interview-cards$/);
  if (workspaceCards) {
    const workspaceId = workspaceCards[1];
    if (!isSafeResourceId(workspaceId)) throw new HttpRequestError(400, "无效的面试档案编号。");
    store.ensureWorkspaceData(workspaceId);
    if (method === "GET") {
      sendJson(response, 200, { cards: store.state.workspaceCards[workspaceId] ?? [] });
      return;
    }
    if (method === "POST") {
      const body = await readJson(request, JSON_LIMIT_BYTES);
      const bundle = store.state.workspaceMaterials[workspaceId];
      const query = [
        bundle?.hydrated?.jobProfile?.roleTitle,
        ...(bundle?.hydrated?.jobProfile?.mustHaveSkills ?? []).slice(0, 8).map((item) => item.text),
        body.focus,
      ].filter(Boolean).join(" ") || "项目 技术 行为 面试";
      const retrieval = await retrieveWorkspaceKnowledge(knowledgeIndex, store, workspaceId, query, { mode: "deep" });
      const cards = await generateVerifiedInterviewCards({
        aiService,
        language: resolveWorkspaceLanguage(bundle),
        jobProfile: bundle?.hydrated?.jobProfile,
        candidateProfile: bundle?.hydrated?.candidateProfile,
        retrieval,
        existingCards: store.state.workspaceCards[workspaceId] ?? [],
        requestedCount: body.count,
      });
      await store.update((state) => { state.workspaceCards[workspaceId] = cards; });
      sendJson(response, 200, {
        cards,
        summary: {
          total: cards.length,
          verified: cards.filter((card) => card.verification?.status === "verified").length,
          needsReview: cards.filter((card) => card.verification?.status === "needs_review").length,
          rejected: cards.filter((card) => card.verification?.status === "rejected").length,
        },
      });
      return;
    }
  }
  const workspaceMatch = path.match(/^\/api\/workspaces\/([^/]+)$/);
  if (workspaceMatch) {
    const id = workspaceMatch[1];
    if (!isSafeResourceId(id)) return sendNotFound(response, "未找到面试档案。");
    const workspace = store.state.workspaces.find((item) => item.id === id);
    if (!workspace) return sendNotFound(response, "未找到面试档案。");
    if (method === "GET") {
      sendJson(response, 200, { workspace });
      return;
    }
    if (method === "PATCH") {
      const body = await readJson(request, JSON_LIMIT_BYTES);
      await store.update(() => {
        workspace.name = cleanName(body.name, workspace.name);
        workspace.updatedAt = isoNow();
      });
      sendJson(response, 200, { workspace });
      return;
    }
    if (method === "DELETE") {
      await store.update((state) => {
        state.workspaces = state.workspaces.filter((item) => item.id !== id);
        delete state.workspaceMaterials[id];
        delete state.workspaceHistories[id];
        delete state.workspaceAgentStates[id];
        delete state.workspaceAgentTurns[id];
        delete state.workspaceCards[id];
      });
      sendJson(response, 200, { id });
      return;
    }
  }

  if ((path === "/api/knowledgeBases" || path === "/api/knowledge-bases") && method === "GET") {
    sendJson(response, 200, { knowledgeBases: store.state.knowledgeBases.filter(item => !item.personalProfileId) });
    return;
  }
  if ((path === "/api/knowledgeBases" || path === "/api/knowledge-bases") && method === "POST") {
    const body = await readJson(request, JSON_LIMIT_BYTES);
    const knowledgeBase = store.newKnowledgeBase(body);
    await store.update((state) => state.knowledgeBases.push(knowledgeBase));
    sendJson(response, 200, { knowledgeBase });
    return;
  }
  const knowledgeDocuments = path.match(/^\/api\/(?:knowledgeBases|knowledge-bases)\/([^/]+)\/documents$/);
  if (knowledgeDocuments && method === "GET") {
    const id = knowledgeDocuments[1];
    if (!isSafeResourceId(id)) return sendJson(response, 200, { documents: [] });
    sendJson(response, 200, {
      documents: store.state.documents.filter((item) => item.knowledgeBaseId === id),
    });
    return;
  }
  const knowledgeSourceMatch = path.match(/^\/api\/(?:knowledgeBases|knowledge-bases)\/([^/]+)\/sources$/);
  if (knowledgeSourceMatch && method === "POST") {
    const knowledgeBaseId = knowledgeSourceMatch[1];
    if (!isSafeResourceId(knowledgeBaseId)) return sendNotFound(response, "未找到知识库。");
    const knowledgeBase = store.state.knowledgeBases.find((item) => item.id === knowledgeBaseId);
    if (!knowledgeBase) return sendNotFound(response, "未找到知识库。");
    const body = await readJson(request, JSON_LIMIT_BYTES);
    const imported = await runSerializedSourceIngestion(
      sourceIngestionLocks,
      folderIngestionKey(knowledgeBaseId, body),
      () => ingestKnowledgeSource({ body, knowledgeBaseId, store, knowledgeIndex }),
    );
    sendJson(response, 200, imported);
    return;
  }
  const knowledgeBaseMatch = path.match(/^\/api\/(?:knowledgeBases|knowledge-bases)\/([^/]+)$/);
  if (knowledgeBaseMatch) {
    const id = knowledgeBaseMatch[1];
    if (!isSafeResourceId(id)) return sendNotFound(response, "未找到知识库。");
    const knowledgeBase = store.state.knowledgeBases.find((item) => item.id === id);
    if (!knowledgeBase) return sendNotFound(response, "未找到知识库。");
    if (knowledgeBase.personalProfileId && method !== "GET") return sendJson(response, 400, {message:"请在个人资料与知识库页面管理该资料库。"});
    if (method === "PATCH") {
      const body = await readJson(request, JSON_LIMIT_BYTES);
      await store.update(() => {
        knowledgeBase.name = cleanName(body.name, knowledgeBase.name);
        knowledgeBase.updatedAt = isoNow();
      });
      sendJson(response, 200, { knowledgeBase });
      return;
    }
    if (method === "DELETE") {
      const assetIds = store.state.documents
        .filter((item) => item.knowledgeBaseId === id)
        .map((item) => item.assetId)
        .filter(Boolean);
      await knowledgeIndex.removeKnowledgeBase(id);
      await store.update((state) => {
        state.knowledgeBases = state.knowledgeBases.filter((item) => item.id !== id);
        state.documents = state.documents.filter((item) => item.knowledgeBaseId !== id);
        state.sourceImports = state.sourceImports.filter((item) => item.knowledgeBaseId !== id);
      });
      await store.deleteAssets(assetIds);
      sendJson(response, 200, { id });
      return;
    }
  }

  if (path === "/api/documents/presign" && method === "POST") {
    const body = await readJson(request, JSON_LIMIT_BYTES);
    const assetId = randomUUID();
    await store.update((state) => {
      state.assets[assetId] = { ...body, kind: "knowledge-document", createdAt: isoNow() };
    });
    sendJson(response, 200, {
      assetId,
      presignedUrl: `http://${host}:${port}/uploads/${assetId}?access_token=${encodeURIComponent(authToken)}`,
    });
    return;
  }
  if (path === "/api/documents/confirm" && method === "POST") {
    const body = await readJson(request, JSON_LIMIT_BYTES);
    if (!isSafeResourceId(body.assetId)) return sendNotFound(response, "未找到上传文件。");
    const asset = Object.hasOwn(store.state.assets, body.assetId) ? store.state.assets[body.assetId] : null;
    if (!asset) return sendNotFound(response, "未找到上传文件。");
    let document = store.state.documents.find((item) => item.assetId === body.assetId);
    if (!document) {
      document = { ...store.newDocument(asset), assetId: body.assetId };
      await store.update((state) => state.documents.push(document));
    }
    sendJson(response, 200, { document });
    return;
  }
  const documentMatch = path.match(/^\/api\/documents\/([^/]+)$/);
  if (documentMatch) {
    const id = documentMatch[1];
    if (!isSafeResourceId(id)) return sendNotFound(response, "未找到文档。");
    const document = store.state.documents.find((item) => item.id === id);
    if (!document) return sendNotFound(response, "未找到文档。");
    if (method === "GET") {
      sendJson(response, 200, { document });
      return;
    }
    if (method === "DELETE") {
      await knowledgeIndex.removeDocument(id);
      await store.update((state) => {
        state.documents = state.documents.filter((item) => item.id !== id);
        state.sourceImports = state.sourceImports.filter((item) => item.documentId !== id);
      });
      if (document.assetId) await store.deleteAsset(document.assetId);
      sendJson(response, 200, { id });
      return;
    }
  }
  if (path === "/api/bailian/lease" && method === "POST") {
    const body = await readJson(request, JSON_LIMIT_BYTES);
    if (!isSafeResourceId(body.documentId)) throw new HttpRequestError(400, "无效的文档编号。");
    const leaseId = randomUUID();
    sendJson(response, 200, {
      leaseId,
      url: `http://${host}:${port}/processing-uploads/${encodeURIComponent(body.documentId)}/${leaseId}?access_token=${encodeURIComponent(authToken)}`,
      headers: { "Content-Type": "application/octet-stream" },
    });
    return;
  }
  if (path === "/api/bailian/process" && method === "POST") {
    const body = await readJson(request, JSON_LIMIT_BYTES);
    if (!isSafeResourceId(body.documentId)) return sendNotFound(response, "未找到文档。");
    const document = store.state.documents.find((item) => item.id === body.documentId);
    if (!document) return sendNotFound(response, "未找到文档。");
    const asset = isSafeResourceId(document.assetId) && Object.hasOwn(store.state.assets, document.assetId)
      ? store.state.assets[document.assetId]
      : null;
    if (!asset) return sendNotFound(response, "未找到文档上传内容。");
    const assetFilePath = resolveContainedPath(store.uploadDirectory, document.assetId);
    await store.update(() => {
      document.status = "processing";
      document.updatedAt = isoNow();
    });
    try {
      const indexResult = await knowledgeIndex.indexDocument({
        document,
        asset: { ...asset, id: document.assetId },
        bytes: store.unprotectBytes(await readFile(assetFilePath)),
      });
      let committed = false;
      await store.update((state) => {
        const currentDocument = state.documents.find((item) => item.id === document.id);
        if (!currentDocument) return;
        currentDocument.status = "ready";
        currentDocument.metadata = { ...currentDocument.metadata, ...indexResult, indexedAt: isoNow() };
        currentDocument.updatedAt = isoNow();
        committed = true;
      });
      if (!committed) {
        await knowledgeIndex.removeDocument(document.id);
        throw new Error("文档处理期间已被删除；本次索引结果已丢弃。");
      }
    } catch (error) {
      await store.update((state) => {
        const currentDocument = state.documents.find((item) => item.id === document.id);
        if (!currentDocument) return;
        currentDocument.status = "failed";
        currentDocument.metadata = { ...currentDocument.metadata, error: String(error?.message ?? error).slice(0, 500) };
        currentDocument.updatedAt = isoNow();
      });
      throw error;
    }
    sendJson(response, 200, { document });
    return;
  }

  if (path === "/api/interviews" && method === "GET") {
    const limit = clampInteger(url.searchParams.get("limit"), 20, 1, 100);
    const offset = clampInteger(url.searchParams.get("offset"), 0, 0, Number.MAX_SAFE_INTEGER);
    const sorted = store.state.interviews.filter(item => !item.deletedAt).sort((a, b) => String(b.startAt).localeCompare(String(a.startAt)));
    sendJson(response, 200, {
      interviews: sorted.slice(offset, offset + limit).map(interviewSummary),
      total: sorted.length,
    });
    return;
  }
  if (path === "/api/interviews" && method === "POST") {
    const body = await readJson(request, JSON_LIMIT_BYTES);
    const clientSessionId = request.headers["idempotency-key"] || randomUUID();
    let interview = store.state.interviews.find((item) => item.clientSessionId === clientSessionId);
    if (!interview) {
      interview = { ...store.newInterview(body), clientSessionId };
      await store.update((state) => state.interviews.push(interview));
    }
    sendJson(response, 200, { clientSessionId, interview: { id: interview.id } });
    return;
  }
  const interviewEnd = path.match(/^\/api\/interviews\/([^/]+)\/end$/);
  if (interviewEnd && method === "POST") {
    const interviewId = interviewEnd[1];
    if (!isSafeResourceId(interviewId)) throw new HttpRequestError(400, "无效的面试记录编号。");
    const body = await readJson(request, JSON_LIMIT_BYTES);
    const interview = store.state.interviews.find((item) => item.id === interviewId);
    if (interview) {
      await store.update(() => finishInterview(interview));
    }
    for (const [ticketKey, record] of tickets.entries()) {
      if (record?.reservation?.interviewId === interviewId) tickets.delete(ticketKey);
    }
    for (const sessionKey of realtimeSessions.keys()) {
      if (sessionKey.startsWith(`${interviewId}:`)) realtimeSessions.delete(sessionKey);
    }
    sendJson(response, 200, {
      session: { interviewId, clientSessionId: body.clientSessionId },
      endRequestId: body.endRequestId,
    });
    return;
  }
  const interviewMatch = path.match(/^\/api\/interviews\/([^/]+)$/);
  if (interviewMatch && method === "GET") {
    if (!isSafeResourceId(interviewMatch[1])) return sendNotFound(response, "未找到面试记录。");
    const interview = store.state.interviews.find((item) => item.id === interviewMatch[1] && !item.deletedAt);
    if (!interview) return sendNotFound(response, "未找到面试记录。");
    sendJson(response, 200, {
      interview: interviewSummary(interview),
      transcripts: interview.transcripts ?? [],
      answerMessages: interview.answers ?? [],
    });
    return;
  }
  const wsTicketMatch = path.match(/^\/api\/realtime\/([^/]+)\/ws-ticket$/);
  if (wsTicketMatch && method === "POST") {
    const interviewId = wsTicketMatch[1];
    if (!isSafeResourceId(interviewId)) return sendNotFound(response, "面试已结束或记录已删除。");
    const interview=store.state.interviews.find(item=>item.id===interviewId&&!item.deletedAt);
    if(!interview||interview.status!=='in_progress')return sendNotFound(response,'面试已结束或记录已删除。');
    pruneExpiredTickets(tickets);
    const body = await readJson(request, JSON_LIMIT_BYTES);
    const ticket = randomUUID();
    const sessionKey = `${interviewId}:${body.clientSessionId}`;
    const session = realtimeSessions.get(sessionKey) ?? {
      hasConnected: false,
      lastLeaseGeneration: 0,
      scriptedTranscriptId: null,
      scriptedTranscriptSent: false,
      autoAnswerSent: false,
    };
    session.lastLeaseGeneration += 1;
    realtimeSessions.set(sessionKey, session);
    const reservation = {
      interviewId,
      clientSessionId: body.clientSessionId,
      connectionId: body.connectionId,
      leaseGeneration: session.lastLeaseGeneration,
    };
    tickets.set(ticket, {
      reservation,
      resumed: session.hasConnected,
      session,
      expiresAt: Date.now() + WS_TICKET_TTL_MS,
    });
    sendJson(response, 200, { ticket, reservation });
    return;
  }

  const uploadMatch = path.match(/^\/uploads\/([^/]+)$/);
  if (uploadMatch) {
    const assetId = uploadMatch[1];
    if (!isSafeResourceId(assetId) || !Object.hasOwn(store.state.assets, assetId)) {
      return sendNotFound(response, "未找到上传内容。");
    }
    const asset = store.state.assets[assetId];
    const filePath = resolveContainedPath(store.uploadDirectory, assetId);
    if (method === "PUT") {
      const bytes = await readRaw(request, JSON_LIMIT_BYTES);
      await writeFile(filePath, store.protectBytes(bytes), { mode: 0o600 });
      let extraction = null;
      let rawText = null;
      if (asset.kind === "workspace-attachment" && !String(asset.contentType ?? "").startsWith("image/")) {
        try {
          const extracted = await extractUploadedDocument(
            bytes,
            asset.displayName ?? asset.filename ?? "未命名材料",
            asset.contentType,
            { ocr: knowledgeIndex.ocr },
          );
          rawText = extracted.text.slice(0, 512 * 1024);
          extraction = {
            status: "ready",
            mediaType: extracted.mediaType,
            characterCount: extracted.text.length,
            truncated: extracted.text.length > rawText.length,
            extractedAt: isoNow(),
            error: null,
          };
        } catch (error) {
          extraction = {
            status: "failed",
            mediaType: asset.contentType ?? "application/octet-stream",
            characterCount: 0,
            truncated: false,
            extractedAt: isoNow(),
            error: String(error?.message ?? error).slice(0, 500),
          };
        }
      } else if (asset.kind === "workspace-attachment") {
        extraction = { status: "skipped", mediaType: asset.contentType, characterCount: 0, truncated: false, extractedAt: isoNow(), error: null };
      } else if (isTextLikeContentType(asset.contentType)) {
        rawText = bytes.toString("utf8").slice(0, 512 * 1024);
      }
      await store.update(() => {
        asset.byteLength = bytes.length;
        asset.uploadedAt = isoNow();
        asset.rawText = rawText;
        if (extraction) asset.extraction = extraction;
      });
      response.writeHead(200, { "Content-Type": "text/plain" });
      response.end("ok");
      return;
    }
    if (method === "GET") {
      try {
        const bytes = store.unprotectBytes(await readFile(filePath));
        response.writeHead(200, {
          "Content-Type": asset.contentType ?? "application/octet-stream",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'; sandbox",
          "Cache-Control": "no-store",
        });
        response.end(bytes);
      } catch {
        sendNotFound(response, "未找到上传文件正文。");
      }
      return;
    }
  }
  if (/^\/processing-uploads\/[^/]+\/[^/]+$/.test(path) && method === "PUT") {
    await readRaw(request, JSON_LIMIT_BYTES);
    response.writeHead(200, { "Content-Type": "text/plain" });
    response.end("ok");
    return;
  }

  console.warn(`[replica-api] Unhandled ${method} ${path}`);
  sendJson(response, 404, { message: `本地接口尚未实现：${method} ${path}` });
}
