import { timingSafeEqual } from "node:crypto";
import { isAbsolute, relative, resolve } from "node:path";

export const DEFAULT_JSON_LIMIT_BYTES = 34 * 1024 * 1024;

const FORBIDDEN_OBJECT_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
]);

export class HttpRequestError extends Error {
  constructor(status, message, options = {}) {
    super(message, options.cause ? { cause: options.cause } : undefined);
    this.name = "HttpRequestError";
    this.status = status;
    this.publicMessage = message;
  }
}

export function isSafeResourceId(value) {
  if (typeof value !== "string" || !value || value.length > 160) return false;
  if (FORBIDDEN_OBJECT_KEYS.has(value)) return false;
  if (value === "." || value === ".." || value.includes("..")) return false;
  return /^[A-Za-z0-9._:-]+$/.test(value);
}

export function resolveContainedPath(rootDirectory, childName) {
  if (!isSafeResourceId(childName)) {
    throw new HttpRequestError(400, "本地资源标识符格式无效。");
  }
  const canonicalRoot = resolve(rootDirectory);
  const resolvedTarget = resolve(canonicalRoot, childName);
  const rel = relative(canonicalRoot, resolvedTarget);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new HttpRequestError(400, "非法的本地资源路径。");
  }
  return resolvedTarget;
}

export function sanitizePlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpRequestError(400, "请求体必须是 JSON 对象。");
  }
  const clean = {};
  for (const [key, entry] of Object.entries(value)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) continue;
    clean[key] = entry;
  }
  return clean;
}

export function sanitizeSensitiveErrorText(error) {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? "");
  return raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\b(?:sk-[A-Za-z0-9._-]{8,}|gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{12,})\b/gi, "[REDACTED_KEY]")
    .replace(/([?&](?:access_token|ticket|token|api_key)=)[^&\s]+/gi, "$1[REDACTED]")
    .slice(0, 600);
}

export function compactMaterialText(value, limit = 240) {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  return text ? text.slice(0, limit) : "已上传材料";
}

export function isTextLikeContentType(value) {
  const contentType = String(value ?? "").toLowerCase();
  return contentType.startsWith("text/")
    || contentType.includes("json")
    || contentType.includes("xml")
    || contentType.includes("markdown")
    || contentType.includes("javascript");
}

export function splitAnswer(text) {
  const chunks = [];
  for (let offset = 0; offset < text.length; offset += 32) chunks.push(text.slice(offset, offset + 32));
  return chunks;
}

export function sameIdentity(left, right) {
  return left?.interviewId === right.interviewId
    && left?.clientSessionId === right.clientSessionId
    && left?.connectionId === right.connectionId
    && left?.leaseGeneration === right.leaseGeneration;
}

export function isActivitySequence(value) {
  return Number.isInteger(value) && value >= 0 && value <= 2147483647;
}

export function applyCors(request, response) {
  const origin = request.headers.origin;
  const allowedOrigins = new Set(["cheater://localhost"]);
  if (origin && !allowedOrigins.has(origin)) return false;
  if (origin) {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Vary", "Origin");
  }
  response.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Idempotency-Key");
  response.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, PUT, DELETE, OPTIONS");
  response.setHeader("Cache-Control", "no-store");
  return true;
}

export function isAllowedLocalHost(hostHeader) {
  if (!hostHeader) return false;
  const hostname = hostHeader.startsWith("[")
    ? hostHeader.slice(1, hostHeader.indexOf("]"))
    : hostHeader.split(":", 1)[0];
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
}

export function isAuthorizedLocalRequest(request, url, expectedToken) {
  const authorization = String(request.headers.authorization ?? "");
  const bearerToken = authorization.startsWith("Bearer ") ? authorization.slice(7).trim() : "";
  const queryToken = url.searchParams.get("access_token") ?? "";
  return constantTimeTextEqual(bearerToken || queryToken, expectedToken);
}

export function constantTimeTextEqual(left, right) {
  const leftBytes = Buffer.from(String(left ?? ""));
  const rightBytes = Buffer.from(String(right ?? ""));
  if (!leftBytes.length || leftBytes.length !== rightBytes.length) return false;
  return timingSafeEqual(leftBytes, rightBytes);
}

export function sendJson(response, status, value) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

export function sendNotFound(response, message) {
  sendJson(response, 404, { message });
}

export async function readJson(request, limit = DEFAULT_JSON_LIMIT_BYTES) {
  const raw = await readRaw(request, limit);
  if (raw.length === 0) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch (error) {
    throw new HttpRequestError(400, "请求 JSON 格式无效。", { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpRequestError(400, "请求体必须是 JSON 对象。");
  }
  return sanitizePlainObject(parsed);
}

export async function readRaw(request, limit) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > limit) {
      throw new HttpRequestError(413, `请求体超过 ${limit} 字节限制。`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function clampInteger(value, fallback, minimum, maximum) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) ? Math.min(maximum, Math.max(minimum, parsed)) : fallback;
}

export function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}
