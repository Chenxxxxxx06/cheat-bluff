import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "../atomic-file.mjs";
import { extractUploadedDocument } from "./extractors.mjs";
import { FOLDER_FILE_SENTINEL_PREFIX } from "./folder-source.mjs";

const MAX_CHARS = 1_200;
const OVERLAP_CHARS = 180;
const EMBEDDING_BATCH_SIZE = 10;
const MAX_BULK_SOURCE_EMBEDDING_CHUNKS = 120;
const INDEX_EMBEDDING_BATCH_TIMEOUT_MS = 4_000;
const BULK_INDEX_EMBEDDING_BUDGET_MS = 10_000;
const DOCUMENT_INDEX_EMBEDDING_BUDGET_MS = 15_000;
const MAX_DOCUMENT_CHUNKS = 5_000;
const MAX_TOTAL_CHUNKS = 100_000;

export class KnowledgeIndex {
  constructor({ filePath, aiService, cipher = null, ocr = null }) {
    this.filePath = filePath;
    this.aiService = aiService;
    this.cipher = cipher;
    this.ocr = ocr;
    this.state = { version: 1, documents: {}, pendingDocumentReplacements: {} };
    this.lexicalCache = new Map();
    this.queryEmbeddingCache = new Map();
    this.mutationQueue = Promise.resolve();
    this.writeQueue = Promise.resolve();
  }

  async initialize() {
    try {
      const stored = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(this.cipher ? this.cipher.decryptText(stored) : stored);
      if (parsed?.version === 1 && parsed.documents && typeof parsed.documents === "object") {
        unpackIndexVectorsInPlace(parsed);
        this.state = {
          ...parsed,
          pendingDocumentReplacements: parsed.pendingDocumentReplacements
            && typeof parsed.pendingDocumentReplacements === "object"
            && !Array.isArray(parsed.pendingDocumentReplacements)
            ? parsed.pendingDocumentReplacements
            : {},
        };
      }
      if (this.cipher && !this.cipher.isEncrypted(stored)) await this.persist();
    } catch (error) {
      if (error?.code !== "ENOENT") throw new Error("知识库索引无法读取；已停止启动以避免覆盖原索引。", { cause: error });
    }
    this.rebuildLexicalCache();
    return this;
  }

  async indexDocument({ document, asset, bytes }) {
    const extracted = await extractUploadedDocument(bytes, document.filename, document.contentType, { ocr: this.ocr });
    return this.indexTextDocument({
      document,
      asset,
      text: extracted.text,
      title: extracted.title,
      mediaType: extracted.mediaType,
      sourceType: document.sourceType ?? "text",
      metadata: document.metadata ?? {},
    });
  }

  async indexTextDocument(input) {
    return this.enqueueMutation(() => this.indexTextDocumentUnlocked(input));
  }

  async beginDocumentReplacement(input) {
    const replacementToken = randomUUID();
    const result = await this.enqueueMutation(() => this.indexTextDocumentUnlocked(input, { replacementToken }));
    return { ...result, replacementToken };
  }

  async indexTextDocumentUnlocked({ document, asset = null, text, title = null, mediaType = "text/plain", sourceType = "text", metadata = {}, skipEmbedding = false }, { replacementToken = null } = {}) {
    const activeReplacement = Object.values(this.state.pendingDocumentReplacements)
      .find((item) => item?.documentId === document.id);
    if (activeReplacement) throw new Error("该文档存在尚未完成的索引替换；请重启应用完成恢复后重试。");
    const allChunks = chunkText(text, title ?? document.filename);
    if (allChunks.length > MAX_DOCUMENT_CHUNKS) {
      throw new Error(`文档生成了 ${allChunks.length} 个片段，超过 ${MAX_DOCUMENT_CHUNKS} 个安全限制；请拆分文件后重试。`);
    }
    const existingChunkCount = Object.values(this.state.documents)
      .filter((item) => item.documentId !== document.id)
      .reduce((sum, item) => sum + (item.chunks?.length ?? 0), 0);
    if (existingChunkCount + allChunks.length > MAX_TOTAL_CHUNKS) {
      throw new Error(`知识库索引最多保存 ${MAX_TOTAL_CHUNKS} 个片段；请删除旧资料或拆分知识库后重试。`);
    }
    const chunks = allChunks.map((chunk) => ({
      id: `${document.id}:${createHash("sha256").update(chunk.content).digest("hex").slice(0, 20)}:${chunk.ordinal}`,
      knowledgeBaseId: document.knowledgeBaseId,
      documentId: document.id,
      documentName: document.filename,
      title: chunk.title,
      sourcePath: chunk.sourcePath ?? null,
      content: chunk.content,
      ordinal: chunk.ordinal,
      sourceType,
      embedding: null,
      embeddingModel: null,
    }));
    if (!chunks.length) throw new Error("文档没有生成可检索片段。");
    let retrievalMode = "lexical";
    const bulkSource = sourceType === "folder" || sourceType === "code";
    const curatedAnswerMeta = sourceType === "personal-card" ? metadata?.curatedAnswer : null;
    const answerChunk = curatedAnswerMeta
      ? (chunks.find((chunk) => isCuratedAnswerChunk(chunk, curatedAnswerMeta)) ?? chunks[0])
      : null;
    if (answerChunk && Array.isArray(metadata?.precomputedMultiVectors) && metadata.precomputedMultiVectors.length) {
      applyPrecomputedMultiVectors(answerChunk, metadata.precomputedMultiVectors, metadata.precomputedEmbeddingModel);
    }
    const embeddingChunks = bulkSource
      ? selectRepresentativeChunks(chunks, MAX_BULK_SOURCE_EMBEDDING_CHUNKS)
      : chunks;
    try {
      if (!skipEmbedding) {
        if (answerChunk && curatedAnswerMeta) {
          await this.embedCuratedCardChunk(answerChunk, metadata, {
            totalBudgetMs: DOCUMENT_INDEX_EMBEDDING_BUDGET_MS,
          });
        } else {
          await this.embedChunks(embeddingChunks, {
            totalBudgetMs: bulkSource ? BULK_INDEX_EMBEDDING_BUDGET_MS : DOCUMENT_INDEX_EMBEDDING_BUDGET_MS,
          });
        }
      }
    } catch (error) {
      console.warn("[knowledge] Embedding unavailable; indexed with BM25 only:", error?.publicMessage ?? error?.message ?? String(error));
    }
    const embeddedChunkCount = chunks.filter((chunk) => chunk.embedding).length;
    if (embeddedChunkCount) retrievalMode = "hybrid";
    const previousDocument = this.state.documents[document.id] ?? null;
    const previousKnowledgeBaseId = previousDocument?.knowledgeBaseId ?? null;
    if (replacementToken && !previousDocument) throw new Error("索引替换要求原文档仍然存在。");
    if (replacementToken) {
      this.state.pendingDocumentReplacements[replacementToken] = {
        token: replacementToken,
        documentId: document.id,
        previousDocument,
        stagedAt: new Date().toISOString(),
      };
    }
    this.state.documents[document.id] = {
      documentId: document.id,
      knowledgeBaseId: document.knowledgeBaseId,
      documentName: document.filename,
      mediaType,
      sourceType,
      metadata,
      assetId: asset?.id ?? document.assetId ?? null,
      indexedAt: new Date().toISOString(),
      chunks,
    };
    // A staged replacement is durable but deliberately invisible to searches
    // until the business metadata has committed its matching token.
    if (!replacementToken) {
      this.rebuildLexicalCache(document.knowledgeBaseId);
      if (previousKnowledgeBaseId && previousKnowledgeBaseId !== document.knowledgeBaseId) {
        this.rebuildLexicalCache(previousKnowledgeBaseId);
      }
    }
    try {
      await this.persist();
    } catch (error) {
      if (replacementToken) delete this.state.pendingDocumentReplacements[replacementToken];
      if (previousDocument) this.state.documents[document.id] = previousDocument;
      else delete this.state.documents[document.id];
      this.rebuildLexicalCache(document.knowledgeBaseId);
      if (previousKnowledgeBaseId && previousKnowledgeBaseId !== document.knowledgeBaseId) {
        this.rebuildLexicalCache(previousKnowledgeBaseId);
      }
      throw error;
    }
    return { chunkCount: chunks.length, embeddedChunkCount, retrievalMode, sourceType };
  }

  async commitDocumentReplacement(replacementToken) {
    return this.enqueueMutation(async () => {
      const pending = this.state.pendingDocumentReplacements[replacementToken];
      if (!pending) return false;
      delete this.state.pendingDocumentReplacements[replacementToken];
      const replacementDocument = this.state.documents[pending.documentId] ?? null;
      this.rebuildLexicalCache(replacementDocument?.knowledgeBaseId);
      if (replacementDocument?.knowledgeBaseId && pending.previousDocument?.knowledgeBaseId
        && replacementDocument.knowledgeBaseId !== pending.previousDocument.knowledgeBaseId) {
        this.rebuildLexicalCache(pending.previousDocument.knowledgeBaseId);
      }
      try {
        await this.persist();
      } catch (error) {
        // The caller invokes commit only after the business metadata journal is
        // durable. Keep the WAL entry for a later persistence retry, but serve
        // the matching replacement immediately instead of reverting live
        // queries to the old snapshot.
        pending.metadataCommitted = true;
        this.state.pendingDocumentReplacements[replacementToken] = pending;
        this.rebuildLexicalCache(replacementDocument?.knowledgeBaseId);
        if (replacementDocument?.knowledgeBaseId && pending.previousDocument?.knowledgeBaseId
          && replacementDocument.knowledgeBaseId !== pending.previousDocument.knowledgeBaseId) {
          this.rebuildLexicalCache(pending.previousDocument.knowledgeBaseId);
        }
        throw error;
      }
      return true;
    });
  }

  async rollbackDocumentReplacement(replacementToken) {
    return this.enqueueMutation(async () => {
      const pending = this.state.pendingDocumentReplacements[replacementToken];
      if (!pending) return false;
      const replacementDocument = this.state.documents[pending.documentId] ?? null;
      delete this.state.pendingDocumentReplacements[replacementToken];
      if (isIndexDocument(pending.previousDocument, pending.documentId)) {
        this.state.documents[pending.documentId] = pending.previousDocument;
      } else {
        delete this.state.documents[pending.documentId];
      }
      this.rebuildLexicalCache(replacementDocument?.knowledgeBaseId ?? pending.previousDocument?.knowledgeBaseId);
      if (replacementDocument?.knowledgeBaseId && pending.previousDocument?.knowledgeBaseId
        && replacementDocument.knowledgeBaseId !== pending.previousDocument.knowledgeBaseId) {
        this.rebuildLexicalCache(pending.previousDocument.knowledgeBaseId);
      }
      try {
        await this.persist();
      } catch (error) {
        // Keep serving the restored snapshot even if the disk rollback failed.
        // The durable pending record still contains the same snapshot, so the
        // next startup will retry recovery instead of exposing replacement data
        // beside stale business metadata.
        this.state.pendingDocumentReplacements[replacementToken] = pending;
        throw error;
      }
      return true;
    });
  }

  async recoverPendingDocumentReplacements(resolveDisposition) {
    return this.enqueueMutation(async () => {
      const pendingEntries = Object.entries(this.state.pendingDocumentReplacements);
      if (!pendingEntries.length) return { committed: 0, rolledBack: 0, discarded: 0 };
      const previousState = structuredClone(this.state);
      let committed = 0;
      let rolledBack = 0;
      let discarded = 0;
      try {
        for (const [replacementToken, pending] of pendingEntries) {
          const disposition = await resolveDisposition?.({
            replacementToken,
            documentId: pending?.documentId,
            stagedAt: pending?.stagedAt ?? null,
          });
          delete this.state.pendingDocumentReplacements[replacementToken];
          if (disposition === true || disposition === "commit") {
            committed += 1;
            continue;
          }
          if (disposition === "discard") {
            if (typeof pending?.documentId === "string") delete this.state.documents[pending.documentId];
            discarded += 1;
            continue;
          }
          if (isIndexDocument(pending?.previousDocument, pending?.documentId)) {
            this.state.documents[pending.documentId] = pending.previousDocument;
          } else if (typeof pending?.documentId === "string") {
            delete this.state.documents[pending.documentId];
          }
          rolledBack += 1;
        }
        this.rebuildLexicalCache();
        await this.persist();
      } catch (error) {
        this.state = previousState;
        this.rebuildLexicalCache();
        throw error;
      }
      return { committed, rolledBack, discarded };
    });
  }

  async removeDocument(documentId) {
    return this.enqueueMutation(async () => {
      const previousDocument = this.state.documents[documentId] ?? null;
      const removedPendingReplacements = Object.fromEntries(Object.entries(this.state.pendingDocumentReplacements)
        .filter(([, pending]) => pending?.documentId === documentId));
      const knowledgeBaseId = previousDocument?.knowledgeBaseId;
      delete this.state.documents[documentId];
      for (const replacementToken of Object.keys(removedPendingReplacements)) {
        delete this.state.pendingDocumentReplacements[replacementToken];
      }
      if (knowledgeBaseId) this.rebuildLexicalCache(knowledgeBaseId);
      try {
        await this.persist();
      } catch (error) {
        if (previousDocument) this.state.documents[documentId] = previousDocument;
        Object.assign(this.state.pendingDocumentReplacements, removedPendingReplacements);
        if (knowledgeBaseId) this.rebuildLexicalCache(knowledgeBaseId);
        throw error;
      }
    });
  }

  async removeKnowledgeBase(knowledgeBaseId) {
    return this.enqueueMutation(async () => {
      const removed = Object.fromEntries(Object.entries(this.state.documents)
        .filter(([, document]) => document.knowledgeBaseId === knowledgeBaseId));
      const removedPendingReplacements = Object.fromEntries(Object.entries(this.state.pendingDocumentReplacements)
        .filter(([, pending]) => pending?.previousDocument?.knowledgeBaseId === knowledgeBaseId
          || this.state.documents[pending?.documentId]?.knowledgeBaseId === knowledgeBaseId));
      for (const documentId of Object.keys(removed)) delete this.state.documents[documentId];
      for (const replacementToken of Object.keys(removedPendingReplacements)) {
        delete this.state.pendingDocumentReplacements[replacementToken];
      }
      this.lexicalCache.delete(knowledgeBaseId);
      try {
        await this.persist();
      } catch (error) {
        Object.assign(this.state.documents, removed);
        Object.assign(this.state.pendingDocumentReplacements, removedPendingReplacements);
        this.rebuildLexicalCache(knowledgeBaseId);
        throw error;
      }
    });
  }

  async clear() {
    return this.enqueueMutation(async () => {
      const previousState = this.state;
      this.state = { version: 1, documents: {}, pendingDocumentReplacements: {} };
      this.lexicalCache.clear();
      this.queryEmbeddingCache.clear();
      try {
        await this.persist();
      } catch (error) {
        this.state = previousState;
        this.rebuildLexicalCache();
        throw error;
      }
    });
  }

  async search(query, knowledgeBaseIds, limit = 6, options = {}) {
    return this.searchDeep(query, knowledgeBaseIds, limit, options);
  }

  searchFast(query, knowledgeBaseIds, limit = 6, options = {}) {
    const prepared = this.prepareSearch(query, knowledgeBaseIds, options);
    if (!prepared.chunks.length) return { query: prepared.normalized, retrievalMode: "none", citations: [] };
    const lexical = rankPreparedBm25(prepared.lexicalDocuments, prepared.normalized);
    return this.buildSearchResult(prepared.normalized, "lexical", lexical, limit);
  }

  async searchDeep(query, knowledgeBaseIds, limit = 6, options = {}) {
    const prepared = this.prepareSearch(query, knowledgeBaseIds, options);
    if (!prepared.chunks.length) return { query: prepared.normalized, retrievalMode: "none", citations: [] };
    throwIfAborted(options.signal);
    const lexical = rankPreparedBm25(prepared.lexicalDocuments, prepared.normalized);
    let ranked = lexical;
    let retrievalMode = "lexical";
    let semanticScores = null;
    let aliasSemanticScores = null;
    let followUpOnlyMatches = null;
    const embedded = prepared.chunks.filter((chunk) => Array.isArray(chunk.embedding) && chunk.embedding.length > 1);
    if (embedded.length) {
      try {
        const normalizedKey = normalizeQueryEmbeddingCacheKey(prepared.normalized);
        const runtimeEmbedModel = String(this.aiService.getRuntimeConfig?.()?.embeddingModel ?? "");
        const cacheKey = normalizedKey ? `${runtimeEmbedModel}::${normalizedKey}` : "";
        const now = Date.now();
        const cached = cacheKey ? this.queryEmbeddingCache.get(cacheKey) : null;
        let queryResult;
        if (cached && now - cached.cachedAt <= 10 * 60_000) {
          this.queryEmbeddingCache.delete(cacheKey);
          this.queryEmbeddingCache.set(cacheKey, cached);
          queryResult = cached.result;
        } else {
          if (cached) this.queryEmbeddingCache.delete(cacheKey);
          queryResult = await this.aiService.embed([prepared.normalized], {
            signal: options.signal,
            timeoutMs: options.timeoutMs,
          });
          if (cacheKey && Array.isArray(queryResult?.vectors?.[0])) {
            this.queryEmbeddingCache.set(cacheKey, { result: queryResult, cachedAt: Date.now() });
            while (this.queryEmbeddingCache.size > 64) {
              const oldestKey = this.queryEmbeddingCache.keys().next().value;
              if (!oldestKey) break;
              this.queryEmbeddingCache.delete(oldestKey);
            }
          }
        }
        throwIfAborted(options.signal);
        const queryVector = normalizeVector(queryResult.vectors[0]);
        const compatibleEmbedded = embedded
          .filter((chunk) => chunk.embeddingModel === queryResult.model && chunk.embedding.length === queryVector.length);
        const semantic = compatibleEmbedded
          .map((chunk) => scoreChunkMultiVector(queryVector, chunk))
          .sort((left, right) => right.score - left.score);
        if (semantic.length) {
          semanticScores = new Map();
          aliasSemanticScores = new Map();
          followUpOnlyMatches = new Set();
          for (const item of semantic) {
            semanticScores.set(item.chunk.id, item.score);
            const docKey = `doc:${item.chunk.documentId}`;
            if (item.score > (semanticScores.get(docKey) ?? -Infinity)) {
              semanticScores.set(docKey, item.score);
            }
            if (Number.isFinite(item.aliasScore)) {
              aliasSemanticScores.set(item.chunk.id, item.aliasScore);
              if (item.aliasScore > (aliasSemanticScores.get(docKey) ?? -Infinity)) {
                aliasSemanticScores.set(docKey, item.aliasScore);
              }
            }
            if (item.followUpOnlyMatch) {
              followUpOnlyMatches.add(item.chunk.id);
              followUpOnlyMatches.add(docKey);
            }
          }
          const embeddedDocIds = new Set(compatibleEmbedded.map((c) => c.documentId));
          const partialEmbeddingCoverage = prepared.chunks.some((c) =>
            c.sourceType === "personal-card"
              ? !embeddedDocIds.has(c.documentId)
              : !semanticScores.has(c.id),
          );
          ranked = reciprocalRankFusion(
            lexical,
            semantic,
            partialEmbeddingCoverage ? { lexical: 0.72, semantic: 0.28 } : undefined,
          );
          if (partialEmbeddingCoverage && lexical[0]) ranked = promoteRankedItem(ranked, lexical[0]);
          retrievalMode = "hybrid";
        }
      } catch (error) {
        if (options.signal?.aborted) throw error;
        console.warn("[knowledge] Hybrid query fell back to BM25:", error?.publicMessage ?? error?.message ?? String(error));
      }
    }
    throwIfAborted(options.signal);
    return this.buildSearchResult(prepared.normalized, retrievalMode, ranked, limit, semanticScores, aliasSemanticScores, followUpOnlyMatches);
  }

  prepareSearch(query, knowledgeBaseIds, options = {}) {
    const normalized = String(query ?? "").trim().slice(0, 4_000);
    const allowed = new Set((knowledgeBaseIds ?? []).filter((id) => typeof id === "string"));
    if (!normalized || !allowed.size) return { normalized, lexicalDocuments: [], chunks: [] };
    let lexicalDocuments = [...allowed].flatMap((knowledgeBaseId) => this.lexicalCache.get(knowledgeBaseId) ?? []);
    // Explicit project names constrain curated results, preventing another project's similar
    // terminology from outranking the project the interviewer actually named.
    const lowered=normalized.toLowerCase();
    const projects=new Set(lexicalDocuments.map(d=>this.state.documents[d.chunk.documentId]?.metadata?.project).filter(Boolean));
    const mentioned=typeof options.project==='string'?new Set([options.project]):new Set([...projects].filter(p=>p.length>=3&&lowered.includes(p.toLowerCase())));
    if(mentioned.size)lexicalDocuments=lexicalDocuments.filter(d=>{
      const project=this.state.documents[d.chunk.documentId]?.metadata?.project;
      return !project||mentioned.has(project);
    });
    return { normalized, lexicalDocuments, chunks: lexicalDocuments.map((document) => document.chunk) };
  }

  buildSearchResult(query, retrievalMode, ranked, limit, semanticScores = null, aliasSemanticScores = null, followUpOnlyMatches = null) {
    const citations = [];
    const perSource = new Map();
    for (const item of ranked) {
      if (citations.length >= Math.max(1, Math.min(12, limit))) break;
      const sourceKey = item.chunk.sourceType === "folder" && item.chunk.sourcePath
        ? `${item.chunk.documentId}:${item.chunk.sourcePath}`
        : item.chunk.documentId;
      const count = perSource.get(sourceKey) ?? 0;
      if (count >= 3) continue;
      perSource.set(sourceKey, count + 1);
      const metadata=this.state.documents[item.chunk.documentId]?.metadata;
      const answer=metadata?.curatedAnswer;
      // Only the answer paragraph can produce an immediate hint. The same document's
      // attribution header and raw evidence chunks must not inherit that capability.
      const directAnswer=item.chunk.sourceType==="personal-card"&&answer?.version===1
        &&answer.origin==="codex_curated_with_sources"&&answer.evidenceVerified===true
        &&answer.revision===metadata.personalRevision&&["ready","confirmed"].includes(answer.status)
        &&(answer.kind!=="personal"||answer.status==="confirmed")
        &&isCuratedAnswerChunk(item.chunk, answer);
      citations.push({
        evidenceId: item.chunk.id,
        knowledgeBaseId: item.chunk.knowledgeBaseId,
        documentId: item.chunk.documentId,
        documentName: item.chunk.documentName,
        title: item.chunk.title,
        sourcePath: item.chunk.sourcePath ?? null,
        ordinal: item.chunk.ordinal,
        sourceType: item.chunk.sourceType ?? "text",
        ...(directAnswer?{personalRevision:metadata.personalRevision,curatedAnswer:{...answer,directAnswer:true}}:{}),
        snippet: item.chunk.content.slice(0, 1_000),
        score: Number(item.score.toFixed(6)),
        ...(() => {
          const semVal = semanticScores?.get(item.chunk.id) ?? semanticScores?.get(`doc:${item.chunk.documentId}`);
          const aliasVal = aliasSemanticScores?.get(item.chunk.id) ?? aliasSemanticScores?.get(`doc:${item.chunk.documentId}`);
          const fuOnly = Boolean(followUpOnlyMatches?.has(item.chunk.id) || followUpOnlyMatches?.has(`doc:${item.chunk.documentId}`));
          return {
            ...(Number.isFinite(semVal) ? { semanticScore: Number(semVal.toFixed(4)) } : {}),
            ...(Number.isFinite(aliasVal) ? { aliasSemanticScore: Number(aliasVal.toFixed(4)) } : {}),
            ...(fuOnly ? { followUpOnlyMatch: true } : {}),
          };
        })(),
      });
    }
    return { query, retrievalMode, citations };
  }

  async embedCuratedCardChunk(answerChunk, metadata, { totalBudgetMs = DOCUMENT_INDEX_EMBEDDING_BUDGET_MS } = {}) {
    const anchors = buildCuratedCardAnchors(metadata);
    if (!anchors.length) return;
    const startedAt = Date.now();
    const embeddedAnchors = [];
    let resolvedModel = null;
    for (let offset = 0; offset < anchors.length; offset += EMBEDDING_BATCH_SIZE) {
      const remainingBudgetMs = totalBudgetMs - (Date.now() - startedAt);
      if (remainingBudgetMs < 100) throw new Error("Embedding 入库超过时间预算，剩余片段改用 BM25。");
      const batch = anchors.slice(offset, offset + EMBEDDING_BATCH_SIZE);
      const result = await this.aiService.embed(
        batch.map((anchor) => anchor.text.slice(0, 4_000)),
        { timeoutMs: Math.min(INDEX_EMBEDDING_BATCH_TIMEOUT_MS, remainingBudgetMs) },
      );
      resolvedModel = result.model;
      for (let i = 0; i < batch.length; i += 1) {
        embeddedAnchors.push({
          kind: batch[i].kind,
          weight: batch[i].weight,
          vector: normalizeVector(result.vectors[i]),
        });
      }
    }
    if (embeddedAnchors.length && resolvedModel) {
      answerChunk.embedding = embeddedAnchors[0].vector;
      answerChunk.embeddingModel = resolvedModel;
      answerChunk.anchorEmbeddings = embeddedAnchors;
    }
  }

  async compileMultiVectorAnchors({
    knowledgeBaseIds = null,
    documentIds = null,
    force = false,
    batchTimeoutMs = 10_000,
    onProgress = null,
  } = {}) {
    return this.enqueueMutation(async () => {
      const kbFilter = Array.isArray(knowledgeBaseIds) && knowledgeBaseIds.length ? new Set(knowledgeBaseIds) : null;
      const docFilter = Array.isArray(documentIds) && documentIds.length ? new Set(documentIds) : null;
      const runtimeModel = String(this.aiService.getRuntimeConfig?.()?.embeddingModel ?? "").trim();
      const targets = [];
      let skippedCards = 0;
      for (const doc of Object.values(this.state.documents)) {
        if (doc.sourceType !== "personal-card" || !doc.metadata?.curatedAnswer) continue;
        if (kbFilter && !kbFilter.has(doc.knowledgeBaseId)) continue;
        if (docFilter && !docFilter.has(doc.documentId)) continue;
        const answerChunk = (doc.chunks ?? []).find((c) => isCuratedAnswerChunk(c, doc.metadata.curatedAnswer)) ?? doc.chunks?.[0];
        if (!answerChunk) continue;
        const expectedAnchors = buildCuratedCardAnchors(doc.metadata);
        if (!expectedAnchors.length) continue;
        const alreadyCompiled = !force
          && Array.isArray(answerChunk.anchorEmbeddings)
          && answerChunk.anchorEmbeddings.length === expectedAnchors.length
          && Array.isArray(answerChunk.embedding)
          && (!runtimeModel || answerChunk.embeddingModel === runtimeModel);
        if (alreadyCompiled) {
          skippedCards += 1;
          continue;
        }
        targets.push({ doc, answerChunk, anchors: expectedAnchors });
      }
      if (!targets.length) {
        return { compiledCards: 0, skippedCards, totalAnchors: 0, embeddingModel: runtimeModel || null };
      }
      const flatTasks = [];
      for (const target of targets) {
        target.collected = new Array(target.anchors.length);
        for (let idx = 0; idx < target.anchors.length; idx += 1) {
          flatTasks.push({ target, idx, anchor: target.anchors[idx] });
        }
      }
      let resolvedModel = runtimeModel || null;
      const batches = [];
      for (let offset = 0; offset < flatTasks.length; offset += EMBEDDING_BATCH_SIZE) {
        batches.push(flatTasks.slice(offset, offset + EMBEDDING_BATCH_SIZE));
      }
      let nextBatchIndex = 0;
      let doneAnchors = 0;
      const workerCount = Math.max(1, Math.min(4, batches.length));
      const runBatchWithRetry = async (batch) => {
        let lastErr = null;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            return await this.aiService.embed(
              batch.map((item) => item.anchor.text.slice(0, 4_000)),
              { timeoutMs: batchTimeoutMs },
            );
          } catch (err) {
            lastErr = err;
            if (err?.status === 401 || err?.status === 403 || err?.code === "ai_not_configured") throw err;
            if (attempt < 2) {
              await new Promise((res) => setTimeout(res, 350 * (attempt + 1)));
            }
          }
        }
        throw lastErr;
      };
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (nextBatchIndex < batches.length) {
            const currentIdx = nextBatchIndex;
            nextBatchIndex += 1;
            const batch = batches[currentIdx];
            const result = await runBatchWithRetry(batch);
            resolvedModel = result.model;
            for (let i = 0; i < batch.length; i += 1) {
              batch[i].target.collected[batch[i].idx] = {
                kind: batch[i].anchor.kind,
                weight: batch[i].anchor.weight,
                vector: normalizeVector(result.vectors[i]),
              };
            }
            doneAnchors += batch.length;
            onProgress?.({ doneAnchors, totalAnchors: flatTasks.length });
          }
        }),
      );
      const touchedKbs = new Set();
      for (const target of targets) {
        for (const chunk of target.doc.chunks ?? []) {
          if (chunk !== target.answerChunk) {
            chunk.embedding = null;
            chunk.embeddingModel = null;
            delete chunk.anchorEmbeddings;
          }
        }
        target.answerChunk.embedding = target.collected[0].vector;
        target.answerChunk.embeddingModel = resolvedModel;
        target.answerChunk.anchorEmbeddings = target.collected;
        touchedKbs.add(target.doc.knowledgeBaseId);
      }
      for (const kbId of touchedKbs) this.rebuildLexicalCache(kbId);
      await this.persist();
      return {
        compiledCards: targets.length,
        skippedCards,
        totalAnchors: flatTasks.length,
        embeddingModel: resolvedModel,
      };
    });
  }

  async embedChunks(chunks, { totalBudgetMs = DOCUMENT_INDEX_EMBEDDING_BUDGET_MS } = {}) {
    const startedAt = Date.now();
    for (let offset = 0; offset < chunks.length; offset += EMBEDDING_BATCH_SIZE) {
      const remainingBudgetMs = totalBudgetMs - (Date.now() - startedAt);
      if (remainingBudgetMs < 100) throw new Error("Embedding 入库超过时间预算，剩余片段改用 BM25。");
      const batch = chunks.slice(offset, offset + EMBEDDING_BATCH_SIZE);
      const result = await this.aiService.embed(
        batch.map((chunk) => `${chunk.title}\n${chunk.content}`.slice(0, 8_000)),
        { timeoutMs: Math.min(INDEX_EMBEDDING_BATCH_TIMEOUT_MS, remainingBudgetMs) },
      );
      for (let index = 0; index < batch.length; index += 1) {
        batch[index].embedding = normalizeVector(result.vectors[index]);
        batch[index].embeddingModel = result.model;
      }
    }
  }

  rebuildLexicalCache(knowledgeBaseId = null) {
    this.queryEmbeddingCache?.clear?.();
    const pendingByDocumentId = new Map(Object.values(this.state.pendingDocumentReplacements ?? {})
      .filter((pending) => pending?.metadataCommitted !== true
        && isIndexDocument(pending?.previousDocument, pending?.documentId))
      .map((pending) => [pending.documentId, pending.previousDocument]));
    // Replacements are durable before their matching business metadata is.
    // Continue serving the prior snapshot until the replacement is committed.
    const searchableDocuments = Object.values(this.state.documents)
      .map((document) => pendingByDocumentId.get(document.documentId) ?? document);
    const searchableById = new Map(searchableDocuments.map((document) => [document.documentId, document]));
    const targetIds = knowledgeBaseId
      ? [knowledgeBaseId]
      : [...new Set(searchableDocuments.map((document) => document.knowledgeBaseId))];
    if (!knowledgeBaseId) this.lexicalCache.clear();
    for (const targetId of targetIds) {
      const chunks = searchableDocuments
        .filter((document) => document.knowledgeBaseId === targetId)
        .flatMap((document) => document.chunks ?? []);
      if (chunks.length) this.lexicalCache.set(targetId, prepareLexicalDocuments(chunks, searchableById));
      else this.lexicalCache.delete(targetId);
    }
  }

  enqueueMutation(task) {
    const operation = this.mutationQueue.then(task);
    this.mutationQueue = operation.catch(() => undefined);
    return operation;
  }

  async persist() {
    const operation = this.writeQueue.catch(() => undefined).then(async () => {
      const serialized = `${serializeIndexStateCompact(this.state)}\n`;
      await writeFileAtomic(this.filePath, this.cipher ? this.cipher.encryptText(serialized) : serialized, { mode: 0o600 });
    });
    this.writeQueue = operation.catch(() => undefined);
    return operation;
  }
}

function isIndexDocument(value, documentId) {
  return Boolean(value
    && typeof value === "object"
    && !Array.isArray(value)
    && typeof documentId === "string"
    && value.documentId === documentId
    && Array.isArray(value.chunks));
}

function selectRepresentativeChunks(chunks, limit) {
  if (chunks.length <= limit) return chunks;
  const groups = [...Map.groupBy(chunks, (chunk) => chunk.sourcePath
    ? `path:${chunk.sourcePath}`
    : `title:${chunk.title}`).values()];
  const selected = [];
  const selectedIds = new Set();
  const groupCount = Math.min(groups.length, limit);
  for (let index = 0; index < groupCount; index += 1) {
    const group = groups[Math.floor(index * groups.length / groupCount)];
    const representative = group.reduce((best, chunk) => chunk.content.length > best.content.length ? chunk : best);
    selected.push(representative);
    selectedIds.add(representative.id);
  }
  if (selected.length < limit) {
    const remaining = chunks.filter((chunk) => !selectedIds.has(chunk.id));
    const available = limit - selected.length;
    for (let index = 0; index < available; index += 1) {
      selected.push(remaining[Math.floor(index * remaining.length / available)]);
    }
  }
  return selected;
}

export function chunkText(text, fallbackTitle) {
  const cleaned = String(text ?? "").replace(/\r\n?/g, "\n").replace(/[\t\f\v]+/g, " ").replace(/ {2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  if (!cleaned) return [];
  const paragraphs = cleaned.split(/\n{2,}/).map((value) => value.trim()).filter(Boolean);
  const chunks = [];
  let current = "";
  let currentTitle = fallbackTitle;
  let currentFolderPath = null;
  const push = () => {
    const value = current.trim();
    if (!value) return;
    chunks.push({ title: currentTitle, sourcePath: currentFolderPath, content: value, ordinal: chunks.length });
    current = value.slice(Math.max(0, value.length - OVERLAP_CHARS));
  };
  for (const paragraph of paragraphs) {
    const folderBoundary = parseFolderFileBoundary(paragraph);
    let chunkParagraph = folderBoundary?.visibleContent ?? paragraph;
    if (folderBoundary) {
      if (current) push();
      current = "";
      currentFolderPath = folderBoundary.path;
      currentTitle = `文件：${folderBoundary.path}`;
    }
    const nextTitle = !folderBoundary
      && /^(?:#{1,6}\s+|第.+[章节]|[A-Z][A-Z\s]{3,}$)/.test(chunkParagraph)
      && chunkParagraph.length < 160
      ? chunkParagraph.replace(/^#+\s*/, "").trim()
      : null;
    if (nextTitle) {
      if (current) push();
      current = "";
      currentTitle = currentFolderPath ? `${currentFolderPath} › ${nextTitle}` : nextTitle;
    }
    if (!chunkParagraph) continue;
    if (chunkParagraph.length > MAX_CHARS) {
      if (current) push();
      for (let offset = 0; offset < chunkParagraph.length; offset += MAX_CHARS - OVERLAP_CHARS) {
        current = chunkParagraph.slice(offset, offset + MAX_CHARS);
        push();
      }
      current = "";
      continue;
    }
    const candidate = current ? `${current}\n\n${chunkParagraph}` : chunkParagraph;
    if (candidate.length > MAX_CHARS && current) push();
    current = current ? `${current}\n\n${chunkParagraph}` : chunkParagraph;
  }
  push();
  return chunks;
}

function parseFolderFileBoundary(paragraph) {
  if (!paragraph.startsWith(FOLDER_FILE_SENTINEL_PREFIX)) return null;
  const lineEnd = paragraph.indexOf("\n");
  const sentinel = lineEnd >= 0 ? paragraph.slice(0, lineEnd) : paragraph;
  const encodedPath = sentinel.slice(FOLDER_FILE_SENTINEL_PREFIX.length).match(/^([A-Za-z0-9_-]+) -->$/)?.[1];
  if (!encodedPath) return null;
  try {
    const path = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(encodedPath, "base64url"));
    if (!path || Buffer.from(path, "utf8").toString("base64url") !== encodedPath) return null;
    return {
      path,
      visibleContent: lineEnd >= 0 ? paragraph.slice(lineEnd + 1).trim() : "",
    };
  } catch {
    return null;
  }
}

function normalizeFormattedNumbers(value) {
  return String(value ?? "").replace(/(\d),(?=\d{3}(?:,\d{3})*(?!\d))/gu, "$1");
}

function tokenize(input) {
  const tokens = normalizeFormattedNumbers(input).normalize("NFKC").toLowerCase().match(/[a-z0-9][a-z0-9_+.#-]{1,}|[\p{Script=Han}]/gu) ?? [];
  const result = [];
  let previousHan = null;
  for (const token of tokens) {
    if (/^\p{Script=Han}$/u.test(token)) {
      result.push(token);
      if (previousHan) result.push(previousHan + token);
      previousHan = token;
    } else {
      result.push(token);
      previousHan = null;
    }
  }
  return result;
}

const STOPWORD_HAN_UNIGRAMS = new Set([
  "的", "了", "是", "在", "有", "哪", "些", "什", "么", "为", "怎", "样", "何",
  "吗", "呢", "啊", "吧", "嘛", "呀", "和", "与", "跟", "对", "把", "被", "你",
  "我", "它", "这", "那", "个", "里", "中", "上", "下", "请", "问", "讲", "说",
]);

const STOPWORD_HAN_BIGRAMS = new Set([
  "什么", "怎么", "如何", "怎样", "为何", "为什么", "哪些", "有哪", "相比",
  "有什么", "区别", "优势", "心优", "核心", "介绍", "讲讲", "说说", "聊聊",
  "一下", "可以", "能否", "能不能", "是不是", "请问", "项目", "里面",
]);

const LEXICAL_ANCHOR_STOPWORDS_RE = /(?:请问|请|麻烦|帮我|我看|简历(?:里|上|中)?|刚才|前面|接下来|想问|问一下|能不能|能否|跟我们|给我们|你们|咱们|我们|那个|这个|一下|项目|怎么(?:样)?|如何|怎样|什么|为什么|为何|介绍(?:一下)?|讲讲|讲一下|说说|说一下|聊聊|聊一下|简单|详细|展开|到底|本质上|有没有|可以|具体|是否|你的|你|我|它|吗|么|呢|啊|吧|的|了|是|在)/gu;

function isCuratedAnswerChunk(chunk, answer) {
  return Boolean(
    chunk
    && chunk.sourceType === "personal-card"
    && typeof answer?.answer === "string"
    && answer.answer.length >= 20
    && chunk.content.includes(answer.answer.slice(0, Math.min(80, answer.answer.length))),
  );
}

export function buildCuratedCardAnchors(metadata) {
  const answer = metadata?.curatedAnswer;
  if (!answer || typeof answer.question !== "string" || !answer.question.trim()) return [];
  const project = String(answer.project ?? metadata?.project ?? "").trim();
  const projectPrefix = project && !project.startsWith("bagu-") ? `${project} ` : "";
  const quick = String(answer.spokenAnswers?.quick || answer.answer || "").trim().slice(0, 240);
  const anchors = [
    {
      kind: "primary",
      weight: 1.0,
      text: `${projectPrefix}${answer.title ?? ""}\n${answer.question}\n${quick}`.trim(),
    },
  ];
  const seen = new Set([answer.question.trim().toLowerCase()]);
  for (const rawAlias of (answer.aliases ?? []).slice(0, 14)) {
    const clean = String(rawAlias ?? "").trim();
    const key = clean.toLowerCase();
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    anchors.push({
      kind: "alias",
      weight: 1.0,
      text: `${projectPrefix}${clean}`.trim(),
    });
    if (anchors.filter((a) => a.kind === "alias").length >= 14) break;
  }
  for (const rawFollowUp of (answer.followUps ?? []).slice(0, 4)) {
    const clean = String(rawFollowUp ?? "").trim();
    const key = clean.toLowerCase();
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    anchors.push({
      kind: "followup",
      weight: 0.82,
      text: `${projectPrefix}${clean}`.trim(),
    });
  }
  return anchors;
}

function applyPrecomputedMultiVectors(answerChunk, multiVectors, model = "precomputed-v1") {
  const valid = [];
  for (const entry of multiVectors) {
    if (!Array.isArray(entry?.vector) || entry.vector.length < 2) continue;
    try {
      valid.push({
        kind: entry.kind === "followup" ? "followup" : entry.kind === "primary" ? "primary" : "alias",
        weight: typeof entry.weight === "number" && Number.isFinite(entry.weight) ? entry.weight : (entry.kind === "followup" ? 0.82 : 1.0),
        vector: normalizeVector(entry.vector),
      });
    } catch {
      // Ignore malformed precomputed vector entries.
    }
  }
  if (!valid.length) return;
  answerChunk.embedding = valid[0].vector;
  answerChunk.embeddingModel = String(model || "precomputed-v1");
  answerChunk.anchorEmbeddings = valid;
}

function scoreChunkMultiVector(queryVector, chunk) {
  let bestDirectScore = dotProduct(queryVector, chunk.embedding);
  let bestAliasScore = chunk.sourceType === "personal-card" ? bestDirectScore : null;
  let bestFollowUpRaw = -Infinity;
  let bestFollowUpWeighted = -Infinity;
  if (Array.isArray(chunk.anchorEmbeddings) && chunk.anchorEmbeddings.length) {
    for (const anchor of chunk.anchorEmbeddings) {
      if (!Array.isArray(anchor?.vector) || anchor.vector.length !== queryVector.length) continue;
      const rawSim = dotProduct(queryVector, anchor.vector);
      const weight = typeof anchor.weight === "number" && Number.isFinite(anchor.weight)
        ? anchor.weight
        : (anchor.kind === "followup" ? 0.82 : 1.0);
      const weighted = rawSim * weight;
      if (anchor.kind === "followup") {
        if (rawSim > bestFollowUpRaw) bestFollowUpRaw = rawSim;
        if (weighted > bestFollowUpWeighted) bestFollowUpWeighted = weighted;
      } else {
        if (weighted > bestDirectScore) bestDirectScore = weighted;
        if (bestAliasScore === null || rawSim > bestAliasScore) {
          bestAliasScore = rawSim;
        }
      }
    }
  }
  const followUpOnlyMatch = bestFollowUpRaw > bestDirectScore + 0.045
    && (bestFollowUpWeighted > bestDirectScore || bestFollowUpRaw >= 0.88);
  const bestScore = followUpOnlyMatch
    ? Math.max(bestDirectScore * 0.88, Math.min(bestFollowUpWeighted, bestDirectScore * 0.45 + bestFollowUpRaw * 0.36))
    : Math.max(bestDirectScore, bestFollowUpWeighted);
  return { chunk, score: bestScore, aliasScore: bestAliasScore, followUpOnlyMatch };
}

const COMPACT_VEC_I16_PREFIX = "i16:";

function packUnitVectorI16(vec) {
  if (!Array.isArray(vec) || vec.length < 2) return vec;
  const i16 = new Int16Array(vec.length);
  for (let i = 0; i < vec.length; i += 1) {
    const v = Number(vec[i]);
    if (!Number.isFinite(v) || v < -1.05 || v > 1.05) return vec;
    i16[i] = Math.max(-32767, Math.min(32767, Math.round(v * 32767)));
  }
  return `${COMPACT_VEC_I16_PREFIX}${Buffer.from(i16.buffer, i16.byteOffset, i16.byteLength).toString("base64")}`;
}

function unpackUnitVectorI16(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== "string" || !raw.startsWith(COMPACT_VEC_I16_PREFIX)) return null;
  const buf = Buffer.from(raw.slice(COMPACT_VEC_I16_PREFIX.length), "base64");
  const len = Math.floor(buf.byteLength / 2);
  if (len < 2) return null;
  const out = new Array(len);
  for (let i = 0; i < len; i += 1) {
    out[i] = buf.readInt16LE(i * 2) / 32767;
  }
  return out;
}

function packDocVectors(doc) {
  if (!doc || typeof doc !== "object") return doc;
  const hasAnyVec = Array.isArray(doc.chunks) && doc.chunks.some((c) => Array.isArray(c?.embedding) || Array.isArray(c?.anchorEmbeddings));
  const hasPrecomputedMeta = Array.isArray(doc.metadata?.precomputedMultiVectors);
  if (!hasAnyVec && !hasPrecomputedMeta) return doc;
  return {
    ...doc,
    ...(hasPrecomputedMeta
      ? {
          metadata: {
            ...doc.metadata,
            precomputedMultiVectors: doc.metadata.precomputedMultiVectors.map((a) =>
              Array.isArray(a?.vector) ? { ...a, vector: packUnitVectorI16(a.vector) } : a,
            ),
          },
        }
      : {}),
    ...(Array.isArray(doc.chunks)
      ? {
          chunks: doc.chunks.map((chunk) => {
            if (!Array.isArray(chunk?.embedding) && !Array.isArray(chunk?.anchorEmbeddings)) return chunk;
            return {
              ...chunk,
              ...(Array.isArray(chunk.embedding) ? { embedding: packUnitVectorI16(chunk.embedding) } : {}),
              ...(Array.isArray(chunk.anchorEmbeddings)
                ? {
                    anchorEmbeddings: chunk.anchorEmbeddings.map((a) =>
                      Array.isArray(a?.vector) ? { ...a, vector: packUnitVectorI16(a.vector) } : a,
                    ),
                  }
                : {}),
            };
          }),
        }
      : {}),
  };
}

function unpackDocVectorsInPlace(doc) {
  if (!doc || typeof doc !== "object") return;
  if (Array.isArray(doc.metadata?.precomputedMultiVectors)) {
    for (const a of doc.metadata.precomputedMultiVectors) {
      if (typeof a?.vector === "string") a.vector = unpackUnitVectorI16(a.vector);
    }
  }
  if (!Array.isArray(doc.chunks)) return;
  for (const chunk of doc.chunks) {
    if (!chunk || typeof chunk !== "object") continue;
    if (typeof chunk.embedding === "string") {
      chunk.embedding = unpackUnitVectorI16(chunk.embedding);
    }
    if (Array.isArray(chunk.anchorEmbeddings)) {
      for (const a of chunk.anchorEmbeddings) {
        if (typeof a?.vector === "string") a.vector = unpackUnitVectorI16(a.vector);
      }
    }
  }
}

function unpackIndexVectorsInPlace(state) {
  if (!state || typeof state !== "object") return;
  for (const doc of Object.values(state.documents ?? {})) {
    unpackDocVectorsInPlace(doc);
  }
  for (const pending of Object.values(state.pendingDocumentReplacements ?? {})) {
    if (pending?.previousDocument) unpackDocVectorsInPlace(pending.previousDocument);
  }
}

function serializeIndexStateCompact(state) {
  const packedDocs = {};
  for (const [docId, doc] of Object.entries(state.documents ?? {})) {
    packedDocs[docId] = packDocVectors(doc);
  }
  const packedPending = {};
  for (const [token, pending] of Object.entries(state.pendingDocumentReplacements ?? {})) {
    packedPending[token] = pending?.previousDocument
      ? { ...pending, previousDocument: packDocVectors(pending.previousDocument) }
      : pending;
  }
  return JSON.stringify({
    ...state,
    documents: packedDocs,
    pendingDocumentReplacements: packedPending,
  });
}

function extractLexicalCoreTerms(value, project = "") {
  let clean = normalizeFormattedNumbers(value).normalize("NFKC").toLowerCase();
  if (project) clean = clean.split(String(project).toLowerCase()).join(" ");
  clean = clean.replace(LEXICAL_ANCHOR_STOPWORDS_RE, " ");
  const out = new Set(clean.match(/[a-z0-9_+.#-]{2,}/gu) ?? []);
  for (const seq of clean.match(/[\p{Script=Han}]{2,}/gu) ?? []) {
    if (seq.length === 2) {
      if (!STOPWORD_HAN_BIGRAMS.has(seq)) out.add(seq);
      continue;
    }
    for (let i = 0; i < seq.length - 1; i += 1) {
      const bg = seq.slice(i, i + 2);
      if (!STOPWORD_HAN_BIGRAMS.has(bg)) out.add(bg);
    }
  }
  return out;
}

function lexicalTermWeight(term) {
  if (/[a-z0-9]/u.test(term)) return 1.85;
  if (term.length === 1) return STOPWORD_HAN_UNIGRAMS.has(term) ? 0.18 : 0.42;
  if (STOPWORD_HAN_BIGRAMS.has(term)) return 0.28;
  return 1.0;
}

function prepareLexicalDocuments(chunks, documentsById = null) {
  return chunks.map((chunk) => {
    const doc = documentsById?.get(chunk.documentId) ?? null;
    const answer = doc?.metadata?.curatedAnswer ?? null;
    const isAnswerChunk = isCuratedAnswerChunk(chunk, answer);
    const extraAnchorText = isAnswerChunk && answer
      ? ` ${answer.title ?? ""} ${answer.question ?? ""} ${(answer.aliases ?? []).join(" ")}`
      : "";
    const tokens = tokenize(`${chunk.title} ${chunk.content}${extraAnchorText}`);
    const frequencies = new Map();
    for (const token of tokens) frequencies.set(token, (frequencies.get(token) ?? 0) + 1);
    const anchorCoreSets = isAnswerChunk && answer
      ? [answer.question, ...(answer.aliases ?? [])]
          .map((phrase) => extractLexicalCoreTerms(phrase, answer.project))
          .filter((set) => set.size >= 2)
      : null;
    const isNonAnswerPersonalChunk = chunk.sourceType === "personal-card" && Boolean(answer) && !isAnswerChunk;
    return {
      chunk,
      length: tokens.length,
      frequencies,
      titleTokens: new Set(tokenize(`${chunk.title}${isAnswerChunk && answer?.title ? ` ${answer.title}` : ""}`)),
      anchorCoreSets,
      project: answer?.project ?? doc?.metadata?.project ?? "",
      isNonAnswerPersonalChunk,
    };
  });
}

function rankPreparedBm25(documents, query) {
  const terms = [...new Set(tokenize(query))];
  if (!terms.length || !documents.length) return [];
  const documentFrequency = new Map();
  for (const term of terms) {
    let df = 0;
    for (let i = 0; i < documents.length; i += 1) {
      if (documents[i].frequencies.has(term)) df += 1;
    }
    if (df > 0) documentFrequency.set(term, df);
  }
  const averageLength = documents.reduce((sum, document) => sum + document.length, 0) / documents.length;
  let queryCoreCache = null;
  const getQueryCore = (project) => {
    const key = String(project || "").toLowerCase();
    queryCoreCache ??= new Map();
    if (!queryCoreCache.has(key)) queryCoreCache.set(key, extractLexicalCoreTerms(query, key));
    return queryCoreCache.get(key);
  };
  return documents.flatMap((document) => {
    let score = 0;
    let matchedSpecificTitle = false;
    for (const term of terms) {
      const frequency = document.frequencies.get(term) ?? 0;
      if (!frequency) continue;
      const df = documentFrequency.get(term) ?? 0;
      const idf = Math.log(1 + (documents.length - df + 0.5) / (df + 0.5));
      const weight = lexicalTermWeight(term);
      score += weight * idf * ((frequency * 2.45) / (frequency + 1.45 * (0.28 + 0.72 * document.length / averageLength)));
      if (weight >= 0.9 && document.titleTokens.has(term)) matchedSpecificTitle = true;
    }
    if (score <= 0) return [];
    let multiplier = matchedSpecificTitle ? 1.22 : (terms.some((term) => document.titleTokens.has(term)) ? 1.08 : 1);
    if (document.anchorCoreSets?.length) {
      const qCore = getQueryCore(document.project);
      if (qCore.size >= 2) {
        let bestAlias = 0;
        for (const anchorSet of document.anchorCoreSets) {
          let hits = 0;
          for (const t of qCore) if (anchorSet.has(t)) hits += 1;
          if (hits >= 2) {
            const qCov = hits / qCore.size;
            const aCov = hits / anchorSet.size;
            const f1 = (2 * qCov * aCov) / Math.max(1e-6, qCov + aCov);
            const cov = Math.max(f1, aCov * 0.92);
            if (cov > bestAlias) bestAlias = cov;
          }
        }
        if (bestAlias > 0) multiplier *= 1 + 0.55 * bestAlias;
      }
    }
    if (document.isNonAnswerPersonalChunk) multiplier *= 0.62;
    return [{ chunk: document.chunk, score: score * multiplier }];
  }).sort((left, right) => right.score - left.score);
}

function normalizeVector(vector) {
  if (!Array.isArray(vector) || vector.length < 2 || vector.some((value) => !Number.isFinite(value))) throw new Error("Embedding 返回了无效向量。");
  const magnitude = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
  if (!Number.isFinite(magnitude) || magnitude <= Number.EPSILON) throw new Error("Embedding 返回了零向量。");
  return vector.map((value) => Number((value / magnitude).toFixed(7)));
}

function dotProduct(left, right) {
  let score = 0;
  for (let index = 0; index < left.length; index += 1) score += left[index] * right[index];
  return score;
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason instanceof Error ? signal.reason : new Error("知识检索已取消。");
}

function reciprocalRankFusion(lexical, semantic, weights = {}) {
  const combined = new Map();
  const add = (items, weight, bonusFn = null) => items.slice(0, 200).forEach((item, index) => {
    const existing = combined.get(item.chunk.id);
    const bonus = bonusFn ? bonusFn(item) : 0;
    combined.set(item.chunk.id, { chunk: item.chunk, score: (existing?.score ?? 0) + weight / (61 + index) + bonus });
  });
  add(lexical, weights.lexical ?? 0.44);
  const allowAliasBonus = weights.semantic === undefined;
  add(
    semantic,
    weights.semantic ?? 0.56,
    allowAliasBonus
      ? (item) => (Number.isFinite(item.aliasScore) && item.aliasScore >= 0.64 ? item.aliasScore * 0.0048 : 0)
      : null,
  );
  return [...combined.values()].sort((left, right) => right.score - left.score);
}

function promoteRankedItem(ranked, item) {
  const index = ranked.findIndex((candidate) => candidate.chunk.id === item.chunk.id);
  if (index === 0) return ranked;
  const promoted = index >= 0 ? ranked[index] : item;
  return [promoted, ...ranked.filter((candidate) => candidate.chunk.id !== promoted.chunk.id)];
}

function normalizeQueryEmbeddingCacheKey(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[？?。！!，,、；;：:\s]+$/gu, "")
    .replace(/(?:啊|呢|吧|嘛|呃|嗯)+$/gu, "")
    .replace(/[？?。！!，,、；;：:\s]+$/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
}
