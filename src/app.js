import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { mkdirSync, readFileSync, statSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { authzMetrics, identityFromRequest, recordDenied, userList } from "./identity.js";

// The roadmap itself is an HTML file outside the image (ROADMAP_FILE; in the cluster a ConfigMap
// from the private homelab-gitops repo), re-read when it changes; without ROADMAP_FILE the example
// public/roadmap.example.html is served. The server only stores which items are ticked. An item's key is its text plus an occurrence number ("<text>#1"), computed in the
// browser exactly like the old localStorage version, so progress survives reordering and edits
// elsewhere on the page, and the old browser progress can be imported.
const MAX_BODY_BYTES = 256 * 1024;
const MAX_KEY_LENGTH = 1000;
const MAX_IMPORT_KEYS = 2000;
const PUBLIC_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../public");
function staticFiles(roadmapFile) {
  return new Map([
    ["/", [roadmapFile ?? join(PUBLIC_DIR, "roadmap.example.html"), "text/html; charset=utf-8"]],
    ["/app.js", [join(PUBLIC_DIR, "app.js"), "text/javascript; charset=utf-8"]],
    ["/styles.css", [join(PUBLIC_DIR, "styles.css"), "text/css; charset=utf-8"]]
  ]);
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function log(level, event, fields = {}) {
  const line = JSON.stringify({ level, event, ...fields });
  if (level === "error") console.error(line);
  else console.log(line);
}

function sendJson(response, status, value) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(JSON.stringify(value));
}

// Static files: in memory with a gzip copy and a content ETag, re-read when the file's size or
// modification time changes (a ConfigMap update swaps the file in place).
const staticCache = new Map();

function loadStatic(path) {
  const { mtimeMs, size } = statSync(path);
  const version = `${mtimeMs}:${size}`;
  let entry = staticCache.get(path);
  if (!entry || entry.version !== version) {
    const body = readFileSync(path);
    entry = {
      version,
      body,
      gzip: gzipSync(body),
      etag: `"${createHash("sha256").update(body).digest("base64url").slice(0, 27)}"`
    };
    staticCache.set(path, entry);
  }
  return entry;
}

function sendStatic(response, files, pathname, request) {
  const file = files.get(pathname);
  if (!file) return false;
  const [path, contentType] = file;
  const { body, gzip, etag } = loadStatic(path);
  const headers = {
    "Content-Type": contentType,
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    "ETag": etag,
    "Vary": "Accept-Encoding"
  };
  if (request.headers["if-none-match"] === etag) {
    response.writeHead(304, headers);
    response.end();
    return true;
  }
  const useGzip = /\bgzip\b/.test(request.headers["accept-encoding"] ?? "");
  if (useGzip) headers["Content-Encoding"] = "gzip";
  headers["Content-Length"] = (useGzip ? gzip : body).length;
  response.writeHead(200, headers);
  response.end(useGzip ? gzip : body);
  return true;
}

export function createDatabase(dbPath) {
  if (dbPath !== ":memory:") {
    mkdirSync(dirname(resolve(dbPath)), { recursive: true });
  }
  const database = new DatabaseSync(dbPath);
  database.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS progress (
      key TEXT PRIMARY KEY CHECK(length(key) BETWEEN 1 AND ${MAX_KEY_LENGTH}),
      checked_by TEXT NOT NULL,
      checked_at TEXT NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS users (
      name TEXT PRIMARY KEY,
      role TEXT NOT NULL CHECK(role IN ('admin', 'member')),
      first_seen TEXT NOT NULL,
      last_seen TEXT NOT NULL
    ) STRICT;
  `);
  return database;
}

async function readJson(request) {
  const contentType = request.headers["content-type"] ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    request.resume();
    throw new HttpError(415, "Content-Type must be application/json.");
  }
  if (Number(request.headers["content-length"] ?? 0) > MAX_BODY_BYTES) {
    request.resume();
    throw new HttpError(413, "Request body is too large.");
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > MAX_BODY_BYTES) {
      request.resume();
      throw new HttpError(413, "Request body is too large.");
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "Request body must contain valid JSON.");
  }
}

function validKey(key) {
  return typeof key === "string" && key.length >= 1 && key.length <= MAX_KEY_LENGTH;
}

function fileSizeOrZero(path) {
  try {
    return statSync(path).size;
  } catch (error) {
    if (error.code === "ENOENT") return 0;
    throw error;
  }
}

export function metricsText(database, dbPath) {
  const start = performance.now();
  database.prepare("SELECT 1").get();
  const queryDuration = (performance.now() - start) / 1000;
  const checked = database.prepare("SELECT COUNT(*) AS count FROM progress").get().count;
  const users = database.prepare("SELECT role, COUNT(*) AS count FROM users GROUP BY role").all();
  const byRole = Object.fromEntries(users.map((row) => [row.role, row.count]));
  const file = dbPath === ":memory:" ? null : resolve(dbPath);
  return [
    "# HELP homelab_career_items_checked Roadmap items ticked.",
    "# TYPE homelab_career_items_checked gauge",
    `homelab_career_items_checked ${checked}`,
    "# HELP homelab_career_users People who have signed in, by certificate role.",
    "# TYPE homelab_career_users gauge",
    `homelab_career_users{role="admin"} ${byRole.admin ?? 0}`,
    `homelab_career_users{role="member"} ${byRole.member ?? 0}`,
    "# HELP homelab_career_db_up Whether the career database is responding.",
    "# TYPE homelab_career_db_up gauge",
    "homelab_career_db_up 1",
    "# HELP homelab_career_db_size_bytes Size of the SQLite database file.",
    "# TYPE homelab_career_db_size_bytes gauge",
    `homelab_career_db_size_bytes ${file ? fileSizeOrZero(file) : 0}`,
    "# HELP homelab_career_db_wal_size_bytes Size of the SQLite write-ahead log.",
    "# TYPE homelab_career_db_wal_size_bytes gauge",
    `homelab_career_db_wal_size_bytes ${file ? fileSizeOrZero(`${file}-wal`) : 0}`,
    "# HELP homelab_career_db_query_duration_seconds Duration of a simple SQLite health query.",
    "# TYPE homelab_career_db_query_duration_seconds gauge",
    `homelab_career_db_query_duration_seconds ${queryDuration}`,
    ""
  ].join("\n") + authzMetrics();
}

function sendMetrics(response, database, dbPath) {
  response.writeHead(200, {
    "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  response.end(metricsText(database, dbPath));
}

// Only Prometheus metrics, on their own port (METRICS_PORT) so the user port can stay reachable
// from Traefik only.
export function createMetricsServer(app) {
  return createServer((request, response) => {
    const { pathname } = new URL(request.url, "http://localhost");
    try {
      if (request.method === "GET" && pathname === "/metrics") {
        return sendMetrics(response, app.database, app.dbPath);
      }
      return sendJson(response, 404, { error: "Not found." });
    } catch (error) {
      log("error", "metrics_failed", { message: error.message });
      return sendJson(response, 500, { error: "Internal server error." });
    }
  });
}

export function createApp({
  dbPath = process.env.DB_PATH ?? join(process.cwd(), "data", "career.sqlite"),
  env = process.env,
  clock = () => new Date()
} = {}) {
  const database = createDatabase(dbPath);
  // Who may tick: certificate role admin, plus anyone listed in WRITERS (comma-separated names).
  const writers = userList(env.WRITERS);
  const separateMetrics = Boolean(env.METRICS_PORT);
  const files = staticFiles(env.ROADMAP_FILE);

  const canWrite = (identity) => identity.role === "admin" || writers.has(identity.user);

  const touchUser = (identity) => {
    const now = clock().toISOString();
    database.prepare(`
      INSERT INTO users(name, role, first_seen, last_seen) VALUES (?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET role = excluded.role, last_seen = excluded.last_seen
    `).run(identity.user, identity.role, now, now);
  };

  const pathOf = (request) => new URL(request.url, "http://localhost").pathname;

  // action: a fixed route name for the authz metric ("progress.write", ...).
  const requireIdentity = (request, action) => {
    const identity = identityFromRequest(request, env);
    if (!identity) {
      recordDenied({ reason: "unauthenticated", action, path: pathOf(request) });
      throw new HttpError(401, "Open this page with your personal lab certificate.");
    }
    touchUser(identity);
    return identity;
  };

  const requireWriter = (request, action) => {
    const identity = requireIdentity(request, action);
    if (!canWrite(identity)) {
      recordDenied({ reason: "forbidden", action, identity, path: pathOf(request) });
      throw new HttpError(403, "Your certificate can read the roadmap but not change it.");
    }
    return identity;
  };

  const progress = () => Object.fromEntries(
    database.prepare("SELECT key, checked_by, checked_at FROM progress").all()
      .map((row) => [row.key, { by: row.checked_by, at: row.checked_at }])
  );

  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url, "http://localhost");
      const { pathname } = url;

      if (request.method === "GET" && pathname === "/healthz") {
        database.prepare("SELECT 1").get();
        return sendJson(response, 200, { status: "ok" });
      }
      if (request.method === "GET" && pathname === "/metrics" && !separateMetrics) {
        return sendMetrics(response, database, dbPath);
      }
      if (request.method === "GET" && pathname === "/api/me") {
        const identity = requireIdentity(request, "me.read");
        return sendJson(response, 200, { ...identity, canWrite: canWrite(identity) });
      }
      if (request.method === "GET" && pathname === "/api/progress") {
        requireIdentity(request, "progress.read");
        return sendJson(response, 200, { checked: progress() });
      }
      if (request.method === "PUT" && pathname === "/api/progress") {
        const identity = requireWriter(request, "progress.write");
        const payload = await readJson(request);
        if (!validKey(payload?.key) || typeof payload?.checked !== "boolean") {
          throw new HttpError(400, "Send { key, checked }.");
        }
        if (payload.checked) {
          database.prepare(`
            INSERT INTO progress(key, checked_by, checked_at) VALUES (?, ?, ?)
            ON CONFLICT(key) DO NOTHING
          `).run(payload.key, identity.user, clock().toISOString());
        } else {
          database.prepare("DELETE FROM progress WHERE key = ?").run(payload.key);
        }
        log("info", "progress_changed", { user: identity.user, checked: payload.checked });
        return sendJson(response, 200, { checked: progress() });
      }
      // One-time import of the old per-browser progress (localStorage JSON { "<key>": true }).
      // Only adds ticks, never removes any.
      if (request.method === "POST" && pathname === "/api/progress/import") {
        const identity = requireWriter(request, "progress.import");
        const payload = await readJson(request);
        const state = payload?.state;
        if (!state || typeof state !== "object" || Array.isArray(state)) {
          throw new HttpError(400, "Send { state: { \"<item key>\": true } }.");
        }
        const keys = Object.entries(state).filter(([, value]) => value === true).map(([key]) => key);
        if (keys.length > MAX_IMPORT_KEYS || !keys.every(validKey)) {
          throw new HttpError(400, "The progress to import is not valid.");
        }
        const insert = database.prepare(`
          INSERT INTO progress(key, checked_by, checked_at) VALUES (?, ?, ?)
          ON CONFLICT(key) DO NOTHING
        `);
        const now = clock().toISOString();
        let added = 0;
        database.exec("BEGIN");
        try {
          for (const key of keys) added += insert.run(key, identity.user, now).changes;
          database.exec("COMMIT");
        } catch (error) {
          database.exec("ROLLBACK");
          throw error;
        }
        log("info", "progress_imported", { user: identity.user, added });
        return sendJson(response, 200, { added, checked: progress() });
      }

      // The page itself needs no identity (the uptime probe's certificate has none); the API does.
      if (request.method === "GET" && sendStatic(response, files, pathname, request)) {
        return;
      }
      return sendJson(response, 404, { error: "Not found." });
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      if (status >= 500) {
        log("error", "request_failed", { method: request.method, message: error.message });
      }
      sendJson(response, status, { error: status === 500 ? "Internal server error." : error.message });
    }
  });

  server.database = database;
  server.dbPath = dbPath;
  server.on("close", () => database.close());
  return server;
}
