var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// src/rs/live.ts
var TAKEN = 4009;
async function liveRoute(request, env, code) {
  if (!/^\d{4}$/.test(code)) return new Response("expected /live/<four digits>", { status: 400 });
  if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
    return new Response("expected a WebSocket", { status: 426 });
  const room = env.LIVE.get(env.LIVE.idFromName(code));
  return room.fetch(request);
}
__name(liveRoute, "liveRoute");
var LiveRoom = class {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }
  ctx;
  env;
  static {
    __name(this, "LiveRoom");
  }
  async fetch(request) {
    const url = new URL(request.url);
    const role = url.searchParams.get("role") === "host" ? "host" : "listen";
    const id = url.searchParams.get("id") ?? "";
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    if (role === "host") {
      for (const old of this.ctx.getWebSockets("host")) {
        const was = old.deserializeAttachment();
        if (was?.id && was.id !== id) {
          server.accept();
          server.close(TAKEN, "code in use");
          return new Response(null, { status: 101, webSocket: client });
        }
        old.close(1e3, "replaced");
      }
      this.ctx.acceptWebSocket(server, ["host"]);
      server.serializeAttachment({ id, last: null });
    } else {
      this.ctx.acceptWebSocket(server, ["listen"]);
      const last = this.lastState();
      if (last) server.send(last);
    }
    return new Response(null, { status: 101, webSocket: client });
  }
  lastState() {
    for (const h of this.ctx.getWebSockets("host")) {
      const a = h.deserializeAttachment();
      if (a?.last) return a.last;
    }
    return null;
  }
  async webSocketMessage(ws, message) {
    if (typeof message !== "string" || message.length > 4096) return;
    const tags = this.ctx.getTags(ws);
    if (tags.includes("host")) {
      const a = ws.deserializeAttachment() ?? {};
      ws.serializeAttachment({ ...a, last: message });
      for (const l of this.ctx.getWebSockets("listen")) {
        try {
          l.send(message);
        } catch {
        }
      }
      return;
    }
    if (!tags.includes("listen")) return;
    let t = "";
    let at = 0;
    try {
      const o = JSON.parse(message);
      t = o.t;
      at = Number(o.at) || 0;
    } catch {
      return;
    }
    if (t === "ping") {
      ws.send(JSON.stringify({ t: "pong", at }));
      return;
    }
    if (t === "hello")
      for (const h of this.ctx.getWebSockets("host")) {
        try {
          h.send(message);
        } catch {
        }
      }
  }
  async webSocketClose(ws, code, reason) {
    try {
      ws.close(code, reason);
    } catch {
    }
  }
  async webSocketError(ws) {
    try {
      ws.close(1011, "error");
    } catch {
    }
  }
};

// src/rs/index.ts
var JSON_HEADERS = { "content-type": "application/json" };
var CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,HEAD,PUT,DELETE,POST,OPTIONS",
  "access-control-allow-headers": "authorization,content-type,if-none-match,range,x-source-meta"
};
function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...CORS_HEADERS }
  });
}
__name(json, "json");
function notFound() {
  return json({ error: "not found" }, 404);
}
__name(notFound, "notFound");
function unauthorized() {
  return json({ error: "unauthorized" }, 401);
}
__name(unauthorized, "unauthorized");
function requireAuth(request, env) {
  if (!env.ADMIN_TOKEN)
    return json({ error: "server misconfigured: ADMIN_TOKEN not set" }, 500);
  const auth = request.headers.get("authorization") ?? "";
  if (auth !== `Bearer ${env.ADMIN_TOKEN}`) return unauthorized();
  return null;
}
__name(requireAuth, "requireAuth");
function fileMeta(obj) {
  return {
    key: obj.key,
    size: obj.size,
    etag: obj.httpEtag,
    uploaded: obj.uploaded.toISOString(),
    contentType: obj.httpMetadata?.contentType ?? null
  };
}
__name(fileMeta, "fileMeta");
function metaHeaders(obj) {
  const headers = new Headers(CORS_HEADERS);
  headers.set("etag", obj.httpEtag);
  headers.set("last-modified", obj.uploaded.toUTCString());
  headers.set("content-length", String(obj.size));
  headers.set("accept-ranges", "bytes");
  if (obj.httpMetadata?.contentType)
    headers.set("content-type", obj.httpMetadata.contentType);
  return headers;
}
__name(metaHeaders, "metaHeaders");
async function putFile(request, env, key) {
  const authErr = requireAuth(request, env);
  if (authErr) return authErr;
  if (!request.body) return json({ error: "empty body" }, 400);
  const contentType = request.headers.get("content-type") ?? "application/octet-stream";
  const obj = await env.BUCKET.put(key, request.body, {
    httpMetadata: { contentType }
  });
  if (!obj) return json({ error: "upload failed" }, 500);
  return json(fileMeta(obj));
}
__name(putFile, "putFile");
async function getFile(request, env, key) {
  const wantsRange = request.headers.has("range");
  const obj = await env.BUCKET.get(key, wantsRange ? { range: request.headers } : void 0);
  if (!obj) return notFound();
  const ifNoneMatch = request.headers.get("if-none-match");
  if (ifNoneMatch && ifNoneMatch === obj.httpEtag) {
    return new Response(null, { status: 304, headers: metaHeaders(obj) });
  }
  const headers = metaHeaders(obj);
  const range = obj.range;
  if (wantsRange && range?.offset !== void 0 && range.length !== void 0) {
    headers.set("content-range", `bytes ${range.offset}-${range.offset + range.length - 1}/${obj.size}`);
    headers.set("content-length", String(range.length));
    return new Response(obj.body, { status: 206, headers });
  }
  return new Response(obj.body, { headers });
}
__name(getFile, "getFile");
async function headFile(env, key) {
  const obj = await env.BUCKET.head(key);
  if (!obj) return notFound();
  return new Response(null, { headers: metaHeaders(obj) });
}
__name(headFile, "headFile");
async function deleteFile(request, env, key) {
  const authErr = requireAuth(request, env);
  if (authErr) return authErr;
  await env.BUCKET.delete(key);
  return json({ deleted: key });
}
__name(deleteFile, "deleteFile");
function normalizePrefix(prefix) {
  return prefix && !prefix.endsWith("/") ? `${prefix}/` : prefix;
}
__name(normalizePrefix, "normalizePrefix");
async function listFolder(env, prefix) {
  const normalized = normalizePrefix(prefix);
  const files = [];
  const folders = /* @__PURE__ */ new Set();
  let cursor;
  do {
    const page = await env.BUCKET.list({
      prefix: normalized,
      delimiter: "/",
      cursor
    });
    for (const obj of page.objects) files.push(fileMeta(obj));
    for (const p of page.delimitedPrefixes) folders.add(p);
    cursor = page.truncated ? page.cursor : void 0;
  } while (cursor);
  return json({ prefix: normalized, folders: [...folders], files });
}
__name(listFolder, "listFolder");
async function deleteFolder(request, env, prefix) {
  const authErr = requireAuth(request, env);
  if (authErr) return authErr;
  const normalized = prefix.endsWith("/") ? prefix : `${prefix}/`;
  let deleted = 0;
  let cursor;
  do {
    const page = await env.BUCKET.list({ prefix: normalized, cursor });
    const keys = page.objects.map((o) => o.key);
    if (keys.length) {
      await env.BUCKET.delete(keys);
      deleted += keys.length;
    }
    cursor = page.truncated ? page.cursor : void 0;
  } while (cursor);
  return json({ deletedPrefix: normalized, deletedCount: deleted });
}
__name(deleteFolder, "deleteFolder");
var MANIFEST_FILENAME = "manifest.json";
async function folderLatest(env, prefix) {
  const normalized = normalizePrefix(prefix);
  const manifestKey = `${normalized}${MANIFEST_FILENAME}`;
  const obj = await env.BUCKET.get(manifestKey);
  if (!obj) return notFound();
  const manifest = JSON.parse(await obj.text());
  return json(manifest);
}
__name(folderLatest, "folderLatest");
var VALID_SEGMENT = /^[a-zA-Z0-9_-]+$/;
function dbKeyFor(kind, id) {
  return `db/${kind}/${id}.db`;
}
__name(dbKeyFor, "dbKeyFor");
function pointerKeyFor(kind, id) {
  return `db/${kind}/${id}.latest.json`;
}
__name(pointerKeyFor, "pointerKeyFor");
var SOURCE_INFO_FIELDS = [
  "language",
  "version",
  "luceneVersion",
  "downloadSize",
  "downloadSizeUnpacked",
  "downloadUrl",
  "hash"
];
function parseSourceInfo(request) {
  const raw = request.headers.get("x-source-meta");
  if (!raw) return void 0;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("invalid X-Source-Meta header: not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("invalid X-Source-Meta header: expected a JSON object");
  }
  const p = parsed;
  for (const field of SOURCE_INFO_FIELDS) {
    if (p[field] === void 0 || p[field] === null) {
      throw new Error(`invalid X-Source-Meta header: missing "${field}"`);
    }
  }
  return {
    language: String(p.language),
    version: Number(p.version),
    luceneVersion: String(p.luceneVersion),
    downloadSize: Number(p.downloadSize),
    downloadSizeUnpacked: Number(p.downloadSizeUnpacked),
    downloadUrl: String(p.downloadUrl),
    hash: String(p.hash)
  };
}
__name(parseSourceInfo, "parseSourceInfo");
async function publishDb(request, env, kind, id) {
  const authErr = requireAuth(request, env);
  if (authErr) return authErr;
  if (!VALID_SEGMENT.test(kind) || !VALID_SEGMENT.test(id))
    return json({ error: "invalid kind or id" }, 400);
  if (!request.body) return json({ error: "empty body" }, 400);
  let source;
  try {
    source = parseSourceInfo(request);
  } catch (err) {
    return json({ error: err.message }, 400);
  }
  const contentType = request.headers.get("content-type") ?? "application/x-sqlite3";
  const key = dbKeyFor(kind, id);
  const obj = await env.BUCKET.put(key, request.body, {
    httpMetadata: { contentType }
  });
  if (!obj) return json({ error: "upload failed" }, 500);
  const pointer = {
    key,
    etag: obj.httpEtag,
    size: obj.size,
    uploadedAt: obj.uploaded.toISOString(),
    ...source ? { source } : {}
  };
  await env.BUCKET.put(pointerKeyFor(kind, id), JSON.stringify(pointer), {
    httpMetadata: { contentType: "application/json" }
  });
  return json(pointer);
}
__name(publishDb, "publishDb");
async function getLatestPointer(env, kind, id) {
  const obj = await env.BUCKET.get(pointerKeyFor(kind, id));
  if (!obj) return null;
  return JSON.parse(await obj.text());
}
__name(getLatestPointer, "getLatestPointer");
async function dbLatest(env, kind, id) {
  if (!VALID_SEGMENT.test(kind) || !VALID_SEGMENT.test(id))
    return json({ error: "invalid kind or id" }, 400);
  const pointer = await getLatestPointer(env, kind, id);
  if (!pointer) return notFound();
  return json(pointer);
}
__name(dbLatest, "dbLatest");
async function dbDownload(request, env, kind, id) {
  if (!VALID_SEGMENT.test(kind) || !VALID_SEGMENT.test(id))
    return json({ error: "invalid kind or id" }, 400);
  const pointer = await getLatestPointer(env, kind, id);
  if (!pointer) return notFound();
  return request.method === "HEAD" ? headFile(env, pointer.key) : getFile(request, env, pointer.key);
}
__name(dbDownload, "dbDownload");
async function dbKinds(env) {
  const kinds = /* @__PURE__ */ new Set();
  let cursor;
  do {
    const page = await env.BUCKET.list({
      prefix: "db/",
      delimiter: "/",
      cursor
    });
    for (const p of page.delimitedPrefixes) {
      const kind = p.slice("db/".length, -1);
      if (kind) kinds.add(kind);
    }
    cursor = page.truncated ? page.cursor : void 0;
  } while (cursor);
  return json({ kinds: [...kinds].sort() });
}
__name(dbKinds, "dbKinds");
async function dbList(env, kind) {
  if (!VALID_SEGMENT.test(kind)) return json({ error: "invalid kind" }, 400);
  const prefix = `db/${kind}/`;
  const ids = /* @__PURE__ */ new Set();
  let cursor;
  do {
    const page = await env.BUCKET.list({ prefix, cursor });
    for (const obj of page.objects) {
      const rest = obj.key.slice(prefix.length);
      let id = null;
      if (rest.endsWith(".db.gz")) id = rest.slice(0, -".db.gz".length);
      else if (rest.endsWith(".db")) id = rest.slice(0, -".db".length);
      if (id) ids.add(id);
    }
    cursor = page.truncated ? page.cursor : void 0;
  } while (cursor);
  return json({ kind, ids: [...ids].sort() });
}
__name(dbList, "dbList");
var rs_default = {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    const method = request.method.toUpperCase();
    if (method === "OPTIONS")
      return new Response(null, { headers: CORS_HEADERS });
    try {
      if (pathname.startsWith("/live/") && method === "GET")
        return await liveRoute(request, env, pathname.slice("/live/".length));
      if (pathname === "/table/db/kinds" && method === "GET")
        return await dbKinds(env);
      if (pathname.startsWith("/table/db/list/") && method === "GET") {
        const kind = decodeURIComponent(
          pathname.slice("/table/db/list/".length)
        );
        return await dbList(env, kind);
      }
      if (pathname.startsWith("/table/db/publish/") && method === "POST") {
        const [kind, id] = decodeURIComponent(
          pathname.slice("/table/db/publish/".length)
        ).split("/");
        if (!kind || !id)
          return json(
            { error: "expected /table/db/publish/<kind>/<id>" },
            400
          );
        return await publishDb(request, env, kind, id);
      }
      if (pathname.startsWith("/table/db/latest/") && method === "GET") {
        const [kind, id] = decodeURIComponent(
          pathname.slice("/table/db/latest/".length)
        ).split("/");
        if (!kind || !id)
          return json(
            { error: "expected /table/db/latest/<kind>/<id>" },
            400
          );
        return await dbLatest(env, kind, id);
      }
      if (pathname.startsWith("/table/db/download/") && (method === "GET" || method === "HEAD")) {
        const [kind, id] = decodeURIComponent(
          pathname.slice("/table/db/download/".length)
        ).split("/");
        if (!kind || !id)
          return json(
            { error: "expected /table/db/download/<kind>/<id>" },
            400
          );
        return await dbDownload(request, env, kind, id);
      }
      if (pathname.startsWith("/folders/")) {
        const rest = decodeURIComponent(
          pathname.slice("/folders/".length)
        );
        if (rest.endsWith("/latest") && method === "GET") {
          const prefix = rest.slice(0, -"/latest".length);
          return await folderLatest(env, prefix);
        }
        if (method === "GET") return await listFolder(env, rest);
        if (method === "DELETE")
          return await deleteFolder(request, env, rest);
      }
      if (pathname.startsWith("/files/")) {
        const key = decodeURIComponent(pathname.slice("/files/".length));
        if (!key) return notFound();
        if (method === "PUT") return await putFile(request, env, key);
        if (method === "GET") return await getFile(request, env, key);
        if (method === "HEAD") return await headFile(env, key);
        if (method === "DELETE")
          return await deleteFile(request, env, key);
      }
      return notFound();
    } catch (err) {
      return json({ error: String(err) }, 500);
    }
  }
};

// node_modules/wrangler/templates/middleware/middleware-ensure-req-body-drained.ts
var drainBody = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  try {
    return await middlewareCtx.next(request, env);
  } finally {
    try {
      if (request.body !== null && !request.bodyUsed) {
        const reader = request.body.getReader();
        while (!(await reader.read()).done) {
        }
      }
    } catch (e) {
      console.error("Failed to drain the unused request body.", e);
    }
  }
}, "drainBody");
var middleware_ensure_req_body_drained_default = drainBody;

// node_modules/wrangler/templates/middleware/middleware-miniflare3-json-error.ts
function reduceError(e) {
  return {
    name: e?.name,
    message: e?.message ?? String(e),
    stack: e?.stack,
    cause: e?.cause === void 0 ? void 0 : reduceError(e.cause)
  };
}
__name(reduceError, "reduceError");
var jsonError = /* @__PURE__ */ __name(async (request, env, _ctx, middlewareCtx) => {
  try {
    return await middlewareCtx.next(request, env);
  } catch (e) {
    const error = reduceError(e);
    const body = JSON.stringify(error);
    const headers = {
      "Content-Type": "application/json",
      "MF-Experimental-Error-Stack": "true"
    };
    const encoded = encodeURIComponent(body);
    if (encoded.length <= 8192) {
      headers["MF-Experimental-Error-Stack-Payload"] = encoded;
    }
    return new Response(body, { status: 500, headers });
  }
}, "jsonError");
var middleware_miniflare3_json_error_default = jsonError;

// .wrangler/tmp/bundle-MKKKAE/middleware-insertion-facade.js
var __INTERNAL_WRANGLER_MIDDLEWARE__ = [
  middleware_ensure_req_body_drained_default,
  middleware_miniflare3_json_error_default
];
var middleware_insertion_facade_default = rs_default;

// node_modules/wrangler/templates/middleware/common.ts
var __facade_middleware__ = [];
function __facade_register__(...args) {
  __facade_middleware__.push(...args.flat());
}
__name(__facade_register__, "__facade_register__");
function __facade_invokeChain__(request, env, ctx, dispatch, middlewareChain) {
  const [head, ...tail] = middlewareChain;
  const middlewareCtx = {
    dispatch,
    next(newRequest, newEnv) {
      return __facade_invokeChain__(newRequest, newEnv, ctx, dispatch, tail);
    }
  };
  return head(request, env, ctx, middlewareCtx);
}
__name(__facade_invokeChain__, "__facade_invokeChain__");
function __facade_invoke__(request, env, ctx, dispatch, finalMiddleware) {
  return __facade_invokeChain__(request, env, ctx, dispatch, [
    ...__facade_middleware__,
    finalMiddleware
  ]);
}
__name(__facade_invoke__, "__facade_invoke__");

// .wrangler/tmp/bundle-MKKKAE/middleware-loader.entry.ts
var __Facade_ScheduledController__ = class ___Facade_ScheduledController__ {
  constructor(scheduledTime, cron, noRetry) {
    this.scheduledTime = scheduledTime;
    this.cron = cron;
    this.#noRetry = noRetry;
  }
  scheduledTime;
  cron;
  static {
    __name(this, "__Facade_ScheduledController__");
  }
  #noRetry;
  noRetry() {
    if (!(this instanceof ___Facade_ScheduledController__)) {
      throw new TypeError("Illegal invocation");
    }
    this.#noRetry();
  }
};
function wrapExportedHandler(worker) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return worker;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  const fetchDispatcher = /* @__PURE__ */ __name(function(request, env, ctx) {
    if (worker.fetch === void 0) {
      throw new Error("Handler does not export a fetch() function.");
    }
    return worker.fetch(request, env, ctx);
  }, "fetchDispatcher");
  return {
    ...worker,
    fetch(request, env, ctx) {
      const dispatcher = /* @__PURE__ */ __name(function(type, init) {
        if (type === "scheduled" && worker.scheduled !== void 0) {
          const controller = new __Facade_ScheduledController__(
            Date.now(),
            init.cron ?? "",
            () => {
            }
          );
          return worker.scheduled(controller, env, ctx);
        }
      }, "dispatcher");
      return __facade_invoke__(request, env, ctx, dispatcher, fetchDispatcher);
    }
  };
}
__name(wrapExportedHandler, "wrapExportedHandler");
function wrapWorkerEntrypoint(klass) {
  if (__INTERNAL_WRANGLER_MIDDLEWARE__ === void 0 || __INTERNAL_WRANGLER_MIDDLEWARE__.length === 0) {
    return klass;
  }
  for (const middleware of __INTERNAL_WRANGLER_MIDDLEWARE__) {
    __facade_register__(middleware);
  }
  return class extends klass {
    #fetchDispatcher = /* @__PURE__ */ __name((request, env, ctx) => {
      this.env = env;
      this.ctx = ctx;
      if (super.fetch === void 0) {
        throw new Error("Entrypoint class does not define a fetch() function.");
      }
      return super.fetch(request);
    }, "#fetchDispatcher");
    #dispatcher = /* @__PURE__ */ __name((type, init) => {
      if (type === "scheduled" && super.scheduled !== void 0) {
        const controller = new __Facade_ScheduledController__(
          Date.now(),
          init.cron ?? "",
          () => {
          }
        );
        return super.scheduled(controller);
      }
    }, "#dispatcher");
    fetch(request) {
      return __facade_invoke__(
        request,
        this.env,
        this.ctx,
        this.#dispatcher,
        this.#fetchDispatcher
      );
    }
  };
}
__name(wrapWorkerEntrypoint, "wrapWorkerEntrypoint");
var WRAPPED_ENTRY;
if (typeof middleware_insertion_facade_default === "object") {
  WRAPPED_ENTRY = wrapExportedHandler(middleware_insertion_facade_default);
} else if (typeof middleware_insertion_facade_default === "function") {
  WRAPPED_ENTRY = wrapWorkerEntrypoint(middleware_insertion_facade_default);
}
var middleware_loader_entry_default = WRAPPED_ENTRY;
export {
  LiveRoom,
  __INTERNAL_WRANGLER_MIDDLEWARE__,
  middleware_loader_entry_default as default
};
//# sourceMappingURL=index.js.map
