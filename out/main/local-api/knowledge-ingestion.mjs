import { randomUUID } from "node:crypto";
import { cleanName, isoNow } from "./data-store.mjs";
import { buildCodeEvidenceDocument, fetchGitHubRepository } from "../knowledge/code-source.mjs";
import { buildFolderEvidenceDocument } from "../knowledge/folder-source.mjs";

export async function recoverPendingKnowledgeReplacements(store, knowledgeIndex) {
  const result = await knowledgeIndex.recoverPendingDocumentReplacements(({ replacementToken, documentId }) => {
    const document = store.state.documents.find((item) => item.id === documentId);
    if (!document) return "discard";
    const committedImport = store.state.sourceImports.some((item) =>
      item.documentId === documentId && item.indexReplacementToken === replacementToken);
    return committedImport ? "commit" : "rollback";
  });
  if (result.committed || result.rolledBack || result.discarded) {
    console.info(`[knowledge] Recovered pending replacements: committed=${result.committed}, rolledBack=${result.rolledBack}, discarded=${result.discarded}`);
  }
}

export async function recoverInterruptedKnowledgeDocuments(store, knowledgeIndex) {
  const interrupted = store.state.documents.filter((document) => document.status === "processing");
  if (!interrupted.length) return;
  for (const document of interrupted) await knowledgeIndex.removeDocument(document.id);
  const recoveredAt = isoNow();
  await store.update(() => {
    for (const document of interrupted) {
      document.status = "failed";
      document.metadata = {
        ...document.metadata,
        error: "上次处理因应用退出而中断，请重新导入或删除该文档。",
      };
      document.updatedAt = recoveredAt;
    }
  });
}

export function folderIngestionKey(knowledgeBaseId, body) {
  if (String(body?.type ?? "").toLowerCase() !== "folder") return null;
  const identity = String(body?.folderIdentity ?? "").toLowerCase();
  return `${knowledgeBaseId}:folder:${/^[a-f0-9]{64}$/.test(identity) ? identity : "anonymous"}`;
}

export async function runSerializedSourceIngestion(locks, key, task) {
  if (!key) return task();
  const previous = locks.get(key) ?? Promise.resolve();
  const operation = previous.catch(() => undefined).then(task);
  locks.set(key, operation);
  try {
    return await operation;
  } finally {
    if (locks.get(key) === operation) locks.delete(key);
  }
}

export async function ingestKnowledgeSource({ body, knowledgeBaseId, store, knowledgeIndex }) {
  const sourceType = String(body.type ?? "text").toLowerCase();
  let source;
  if (sourceType === "github") {
    source = await fetchGitHubRepository({ url: body.url, ref: body.ref, token: body.token });
  } else if (sourceType === "code") {
    source = buildCodeEvidenceDocument({
      name: body.name ?? "本地代码仓库",
      files: body.files,
      repositoryUrl: body.repositoryUrl ?? null,
      commit: body.commit ?? null,
    });
  } else if (sourceType === "folder") {
    source = buildFolderEvidenceDocument({
      name: body.name ?? "本地文件夹",
      files: body.files,
      scanSummary: body.scanSummary,
      folderIdentity: body.folderIdentity,
    });
  } else if (sourceType === "text") {
    const text = String(body.content ?? "").trim();
    if (!text) throw new Error("文本知识来源不能为空。");
    source = {
      title: cleanName(body.name, "文本知识来源"),
      text: text.slice(0, 2_500_000),
      sourceType: "text",
      mediaType: "text/plain",
      metadata: { origin: body.origin ?? "manual" },
    };
  } else {
    throw new Error("知识来源 type 仅支持 text、code、folder 或 github。");
  }
  const sourceHash = source.metadata?.sourceHash;
  if (sourceHash) {
    const existing = store.state.documents.find((item) =>
      item.knowledgeBaseId === knowledgeBaseId
      && item.sourceType === source.sourceType
      && item.status === "ready"
      && (source.sourceType !== "folder"
        || !source.metadata?.folderIdentity
        || item.metadata?.folderIdentity === source.metadata.folderIdentity)
      && item.metadata?.sourceHash === sourceHash);
    if (existing) {
      const pendingReplacementImport = [...store.state.sourceImports].reverse().find((item) =>
        item.documentId === existing.id && typeof item.indexReplacementToken === "string");
      if (pendingReplacementImport) {
        await knowledgeIndex.commitDocumentReplacement(pendingReplacementImport.indexReplacementToken);
      }
      return {
        document: existing,
        source: { type: source.sourceType, ...source.metadata },
        index: {
          chunkCount: existing.metadata?.chunkCount ?? 0,
          retrievalMode: existing.metadata?.retrievalMode ?? "lexical",
          sourceType: source.sourceType,
          reused: true,
        },
      };
    }
  }
  const replaceExisting = source.sourceType === "folder" && source.metadata?.folderIdentity
    ? store.state.documents.find((item) =>
      item.knowledgeBaseId === knowledgeBaseId
      && item.sourceType === "folder"
      && item.status === "ready"
      && item.metadata?.folderIdentity === source.metadata.folderIdentity)
    : null;
  const document = replaceExisting ?? store.newDocument({
    knowledgeBaseId,
    filename: source.title,
    contentType: source.mediaType,
    sizeBytes: Buffer.byteLength(source.text),
    sourceType: source.sourceType,
    metadata: source.metadata,
  });
  const indexingDocument = replaceExisting
    ? {
      ...document,
      filename: source.title,
      contentType: source.mediaType,
      sizeBytes: Buffer.byteLength(source.text),
      sourceType: source.sourceType,
      metadata: source.metadata,
    }
    : document;
  if (!replaceExisting) {
    document.status = "processing";
    await store.update((state) => state.documents.push(document));
  }
  const previousStoreDocument = replaceExisting ? structuredClone(replaceExisting) : null;
  const sourceImportId = randomUUID();
  let replacementToken = null;
  let storeCommitted = false;
  try {
    const stagedIndexResult = await (replaceExisting
      ? knowledgeIndex.beginDocumentReplacement({
        document: indexingDocument,
        text: source.text,
        title: source.title,
        mediaType: source.mediaType,
        sourceType: source.sourceType,
        metadata: source.metadata,
      })
      : knowledgeIndex.indexTextDocument({
        document: indexingDocument,
        text: source.text,
        title: source.title,
        mediaType: source.mediaType,
        sourceType: source.sourceType,
        metadata: source.metadata,
      }));
    replacementToken = stagedIndexResult.replacementToken ?? null;
    const { replacementToken: _privateReplacementToken, ...indexResult } = stagedIndexResult;
    const importedAt = isoNow();
    let committedDocument = null;
    await store.update((state) => {
      const currentDocument = state.documents.find((item) => item.id === document.id);
      if (!currentDocument) return;
      Object.assign(currentDocument, {
        filename: source.title,
        contentType: source.mediaType,
        sizeBytes: Buffer.byteLength(source.text),
        sourceType: source.sourceType,
        status: "ready",
        metadata: {
          ...source.metadata,
          ...indexResult,
          indexedAt: importedAt,
        },
        updatedAt: importedAt,
      });
      committedDocument = currentDocument;
      state.sourceImports.push({
        id: sourceImportId,
        knowledgeBaseId,
        documentId: document.id,
        sourceType: source.sourceType,
        origin: source.metadata?.repositoryUrl ?? source.metadata?.origin ?? "manual",
        importedAt,
        ...(replacementToken ? { indexReplacementToken: replacementToken } : {}),
      });
    });
    storeCommitted = true;
    if (!committedDocument) {
      await knowledgeIndex.removeDocument(document.id);
      throw new Error("文件夹更新期间文档已被删除；本次索引结果已丢弃。");
    }
    if (replacementToken) await knowledgeIndex.commitDocumentReplacement(replacementToken);
    return {
      document: committedDocument,
      source: { type: source.sourceType, ...source.metadata },
      index: { ...indexResult, updated: Boolean(replaceExisting) },
    };
  } catch (error) {
    if (replaceExisting && replacementToken && !storeCommitted) {
      const documentStillExists = restoreFailedReplacementStoreMutation({
        store,
        documentId: document.id,
        previousStoreDocument,
        sourceImportId,
      });
      try {
        if (documentStillExists) await knowledgeIndex.rollbackDocumentReplacement(replacementToken);
        else await knowledgeIndex.removeDocument(document.id);
      } catch (rollbackError) {
        throw new Error("知识库元数据提交失败，且旧索引的持久化恢复失败；应用已保留恢复记录，请重启后重试。", {
          cause: new AggregateError([error, rollbackError]),
        });
      }
    }
    if (!replaceExisting) await store.update((state) => {
      const currentDocument = state.documents.find((item) => item.id === document.id);
      if (!currentDocument) return;
      currentDocument.status = "failed";
      currentDocument.metadata = { ...currentDocument.metadata, error: String(error?.message ?? error).slice(0, 500) };
      currentDocument.updatedAt = isoNow();
    });
    throw error;
  }
}

export function restoreFailedReplacementStoreMutation({ store, documentId, previousStoreDocument, sourceImportId }) {
  store.state.sourceImports = store.state.sourceImports.filter((item) => item.id !== sourceImportId);
  const documentIndex = store.state.documents.findIndex((item) => item.id === documentId);
  if (documentIndex < 0) return false;
  store.state.documents[documentIndex] = structuredClone(previousStoreDocument);
  return true;
}
