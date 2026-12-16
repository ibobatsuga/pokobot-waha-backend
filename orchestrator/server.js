const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile } = require("child_process");

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";
const API_KEY = (process.env.WAHA_API_KEY || "").trim();
const INTERNAL_KEY = API_KEY || "pokobot_internal_waha";
const BASE_WEBHOOK_URL = (
  process.env.WHATSAPP_HOOK_URL || "https://pokobot.fluxy.id/api/webhook"
).trim();
const DATA_DIR = process.env.DATA_DIR || "/opt/pokobot-waha";
const REGISTRY_FILE = path.join(DATA_DIR, "registry.json");
const SESSIONS_DIR = path.join(DATA_DIR, "sessions");
const WAHA_IMAGE = process.env.WAHA_IMAGE || "devlikeapro/waha:latest";

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(SESSIONS_DIR, { recursive: true });

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function readRegistry() {
  try {
    if (!fs.existsSync(REGISTRY_FILE)) return {};
    return JSON.parse(fs.readFileSync(REGISTRY_FILE, "utf8")) || {};
  } catch {
    return {};
  }
}

function writeRegistry(reg) {
  fs.writeFileSync(REGISTRY_FILE, JSON.stringify(reg, null, 2));
}

function sanitizeSessionName(raw) {
  const cleaned = String(raw || "default")
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64);
  return cleaned || `wa-${Date.now()}`;
}

function extractPhoneDigits(jid) {
  if (!jid) return "";
  return String(jid).split("@")[0].replace(/[^0-9]/g, "");
}

function inferMimeAndFilename(fileObj = {}) {
  let { url, data, mimetype, filename } = fileObj;
  const cleanUrlPath = typeof url === "string" ? url.split("?")[0].split("#")[0] : "";

  if (!filename && cleanUrlPath) {
    const base = cleanUrlPath.split("/").pop();
    if (base && base.includes(".")) {
      filename = decodeURIComponent(base);
    }
  }

  const extSource = (filename || cleanUrlPath || "").toLowerCase();
  if (!mimetype) {
    if (extSource.endsWith(".jpg") || extSource.endsWith(".jpeg")) mimetype = "image/jpeg";
    else if (extSource.endsWith(".png")) mimetype = "image/png";
    else if (extSource.endsWith(".webp")) mimetype = "image/webp";
    else if (extSource.endsWith(".gif")) mimetype = "image/gif";
    else if (extSource.endsWith(".pdf")) mimetype = "application/pdf";
    else if (extSource.endsWith(".doc")) mimetype = "application/msword";
    else if (extSource.endsWith(".docx"))
      mimetype = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    else if (extSource.endsWith(".xls")) mimetype = "application/vnd.ms-excel";
    else if (extSource.endsWith(".xlsx"))
      mimetype = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    else if (extSource.endsWith(".csv")) mimetype = "text/csv";
    else if (extSource.endsWith(".txt")) mimetype = "text/plain";
    else if (extSource.endsWith(".zip")) mimetype = "application/zip";
    else if (extSource.endsWith(".mp4")) mimetype = "video/mp4";
    else if (extSource.endsWith(".mp3")) mimetype = "audio/mpeg";
  }

  if (!filename) {
    if (mimetype && mimetype.startsWith("image/")) {
      const sub = mimetype.split("/")[1]?.split(";")[0] || "jpg";
      filename = `image.${sub === "jpeg" ? "jpg" : sub}`;
    } else if (mimetype === "application/pdf") {
      filename = "document.pdf";
    } else {
      filename = "file";
    }
  }

  return {
    ...(url ? { url } : {}),
    ...(data ? { data } : {}),
    ...(mimetype ? { mimetype } : {}),
    ...(filename ? { filename } : {}),
  };
}

function allocatePort(registry) {
  const used = new Set(Object.values(registry).map((item) => item.port));
  for (let p = 3101; p <= 3999; p++) {
    if (!used.has(p)) return p;
  }
  throw new Error("Maximum session port capacity reached");
}

function runDocker(args) {
  return new Promise((resolve, reject) => {
    execFile("docker", args, { timeout: 30000 }, (err, stdout, stderr) => {
      if (err) {
        return reject(new Error(stderr || err.message));
      }
      resolve(stdout.trim());
    });
  });
}

async function destroySessionContainer(safeId) {
  const containerName = `pokobot_waha_${safeId}`;
  await runDocker(["rm", "-f", containerName]).catch(() => {});
  fs.rmSync(path.join(SESSIONS_DIR, safeId), { recursive: true, force: true });
  const reg = readRegistry();
  if (reg[safeId]) {
    delete reg[safeId];
    writeRegistry(reg);
  }
}

async function resetAndStartSession(entry) {
  try {
    await proxyRequest(entry.port, "/api/sessions/default/stop", "POST").catch(() => {});
    await new Promise((r) => setTimeout(r, 400));
    await proxyRequest(entry.port, "/api/sessions/default/start", "POST").catch(() => {});
    await new Promise((r) => setTimeout(r, 600));
  } catch {}
}

async function isPortResponsive(port) {
  try {
    const res = await proxyRequest(port, "/api/sessions/default", "GET", null, {}, 1200);
    return res.status > 0;
  } catch {
    return false;
  }
}

async function ensureContainer(sessionId, label, webhookUrl, owner) {
  const cleanOwner = String(owner || "").trim().toLowerCase();
  if (!cleanOwner || !cleanOwner.includes("@")) {
    const err = new Error("Owner email is required");
    err.statusCode = 401;
    throw err;
  }

  const reg = readRegistry();
  let safeId = sanitizeSessionName(sessionId);
  let entry = reg[safeId];

  // Prevent container sprawl: if requested session doesn't exist yet, reuse any existing UNPAIRED (!phone) session for this owner
  if (!entry) {
    const existingUnpaired = Object.values(reg).find(
      (e) => (e.owner || "").trim().toLowerCase() === cleanOwner && !e.phone
    );
    if (existingUnpaired) {
      entry = existingUnpaired;
      safeId = existingUnpaired.name;
      if (label && label !== safeId && entry.label !== label) {
        entry.label = label;
        reg[safeId] = entry;
        writeRegistry(reg);
      }
    } else {
      const port = allocatePort(reg);
      entry = {
        name: safeId,
        label: label || safeId,
        owner: cleanOwner,
        phone: "",
        port,
        createdAt: new Date().toISOString(),
        plan: "UNLIMITED",
        quota: "UNLIMITED",
      };
      reg[safeId] = entry;
      writeRegistry(reg);
    }
  } else {
    const existingOwner = String(entry.owner || "").trim().toLowerCase();
    if (!existingOwner || existingOwner !== cleanOwner) {
      const err = new Error("Session belongs to another user");
      err.statusCode = 403;
      throw err;
    }
    if (label && label !== safeId && entry.label !== label) {
      entry.label = label;
      reg[safeId] = entry;
      writeRegistry(reg);
    }
  }

  // Fast path: if container port is already responding over HTTP, skip expensive `docker inspect` CLI call
  if (await isPortResponsive(entry.port)) {
    return entry;
  }

  const containerName = `pokobot_waha_${safeId}`;
  const sessionVol = path.join(SESSIONS_DIR, safeId);
  fs.mkdirSync(sessionVol, { recursive: true });

  let exists = false;
  let running = false;
  try {
    const inspect = await runDocker(["inspect", "-f", "{{.State.Running}}", containerName]);
    exists = true;
    running = inspect === "true";
  } catch {
    exists = false;
  }

  if (!exists) {
    const hookTarget = webhookUrl || BASE_WEBHOOK_URL;
    const sep = hookTarget.includes("?") ? "&" : "?";
    const scopedHook = `${hookTarget}${sep}device=${encodeURIComponent(safeId)}&label=${encodeURIComponent(entry.label)}&owner=${encodeURIComponent(entry.owner)}`;

    await runDocker([
      "run",
      "-d",
      "--name",
      containerName,
      "--restart",
      "unless-stopped",
      "--memory",
      "256m",
      "--memory-swap",
      "384m",
      "-p",
      `127.0.0.1:${entry.port}:3000`,
      "-v",
      `${sessionVol}:/app/.sessions`,
      "-e",
      "NODE_OPTIONS=--max-old-space-size=192",
      "-e",
      "OTEL_SDK_DISABLED=true",
      "-e",
      "WAHA_TELEMETRY_DISABLED=true",
      "-e",
      "WHATSAPP_SWAGGER_ENABLED=false",
      "-e",
      "WAHA_DASHBOARD_ENABLED=false",
      "-e",
      "WAHA_LOG_LEVEL=warn",
      "-e",
      "WHATSAPP_API_HOSTNAME=0.0.0.0",
      "-e",
      "WHATSAPP_API_PORT=3000",
      "-e",
      "WHATSAPP_DEFAULT_ENGINE=NOWEB",
      "-e",
      `WAHA_API_KEY=${INTERNAL_KEY}`,
      "-e",
      "WAHA_PRINT_QR=false",
      "-e",
      "WHATSAPP_START_SESSION=default",
      "-e",
      "WHATSAPP_RESTART_ALL_SESSIONS=True",
      "-e",
      `WHATSAPP_HOOK_URL=${scopedHook}`,
      "-e",
      "WHATSAPP_HOOK_EVENTS=message,session.status",
      WAHA_IMAGE,
    ]);
  } else if (!running) {
    await runDocker(["start", containerName]);
  }

  return entry;
}

function proxyRequest(port, targetPath, method = "GET", bodyBuffer = null, extraHeaders = {}, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: targetPath,
        method,
        timeout: timeoutMs,
        headers: {
          "X-Api-Key": INTERNAL_KEY,
          ...extraHeaders,
          ...(bodyBuffer ? { "Content-Length": bodyBuffer.length } : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode || 200,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error("Container timeout"));
    });
    req.on("error", reject);
    if (bodyBuffer) req.write(bodyBuffer);
    req.end();
  });
}

const PEER_WAHA_URLS = (process.env.PEER_WAHA_URLS || "")
  .split(",")
  .map((u) => u.trim().replace(/\/+$/, ""))
  .filter((u) => u && /^https?:\/\//i.test(u));

async function checkPhoneConflict(currentEntry, phoneDigits, checkPeers = false) {
  if (!phoneDigits) return null;
  const reg = readRegistry();
  const currentOwner = String(currentEntry.owner || "").toLowerCase();

  for (const other of Object.values(reg)) {
    if (!other || other.name === currentEntry.name) continue;
    if ((other.owner || "").toLowerCase() === currentOwner) continue;
    if (other.phone !== phoneDigits) continue;

    // Verify if the other owner's container is STILL actively WORKING with that phone
    try {
      const otherRes = await proxyRequest(other.port, "/api/sessions/default", "GET", null, {}, 1500);
      if (otherRes.status >= 200 && otherRes.status < 300) {
        const parsed = JSON.parse(otherRes.body.toString("utf8"));
        const otherDigits = extractPhoneDigits(parsed?.me?.id);
        if (parsed?.status === "WORKING" && otherDigits === phoneDigits) {
          return other;
        }
      }
    } catch {
      // Other container offline
    }
  }

  if (checkPeers && PEER_WAHA_URLS.length > 0) {
    for (const peerUrl of PEER_WAHA_URLS) {
      try {
        const resp = await fetch(`${peerUrl}/api/system-status`, {
          headers: INTERNAL_KEY ? { "X-Api-Key": INTERNAL_KEY } : {},
          signal: AbortSignal.timeout(2500),
        });
        if (resp.ok) {
          const data = await resp.json();
          const devs = Array.isArray(data?.devices) ? data.devices : [];
          for (const d of devs) {
            const otherOwner = String(d?.owner || "").toLowerCase();
            const otherPhone = extractPhoneDigits(d?.phone);
            if (otherOwner && otherOwner !== currentOwner && d?.status === "WORKING" && otherPhone === phoneDigits) {
              return d;
            }
          }
        }
      } catch {
        // Ignore peer lookup failures
      }
    }
  }

  return null;
}

const lastAutoHealAt = new Map();

async function getSessionDetails(entry) {
  try {
    const res = await proxyRequest(entry.port, "/api/sessions/default", "GET", null, {}, 2000);
    if (res.status >= 200 && res.status < 300) {
      const parsed = JSON.parse(res.body.toString("utf8"));
      const liveStatus = parsed.status || "STARTING";
      const me = parsed.me || null;
      const phoneDigits = extractPhoneDigits(me?.id);

      // Non-blocking background auto-heal with 5-minute cooldown so requests never hang on dead/unlinked sessions
      if ((liveStatus === "FAILED" || liveStatus === "STOPPED") && entry.phone) {
        const now = Date.now();
        const prev = lastAutoHealAt.get(entry.name) || 0;
        if (now - prev > 5 * 60 * 1000) {
          lastAutoHealAt.set(entry.name, now);
          resetAndStartSession(entry).catch(() => {});
        }
      }

      if (liveStatus === "WORKING" && phoneDigits) {
        const conflict = await checkPhoneConflict(entry, phoneDigits, entry.phone !== phoneDigits);
        if (conflict) {
          // Immediately disconnect and purge duplicate phone session on the newer/conflicting tenant
          await proxyRequest(entry.port, "/api/sessions/default/logout", "POST").catch(() => {});
          await destroySessionContainer(entry.name);
          return {
            name: entry.name,
            label: entry.label || entry.name,
            owner: entry.owner || null,
            status: "CONFLICT",
            me: null,
            error: "Nomor WhatsApp ini sedang aktif terhubung pada akun PokoBot lain.",
            createdAt: entry.createdAt,
          };
        }

        if (entry.phone !== phoneDigits) {
          const reg = readRegistry();
          if (reg[entry.name]) {
            reg[entry.name].phone = phoneDigits;
            writeRegistry(reg);
          }
          entry.phone = phoneDigits;
        }
      }

      return {
        name: entry.name,
        label: entry.label || entry.name,
        owner: entry.owner || null,
        status: liveStatus,
        me,
        createdAt: entry.createdAt,
      };
    }
  } catch {
    // Container might still be booting
  }
  return {
    name: entry.name,
    label: entry.label || entry.name,
    owner: entry.owner || null,
    status: "STARTING",
    me: null,
    createdAt: entry.createdAt,
  };
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    "Content-Type": "application/json",
  });
  res.end(payload);
}

async function resolveSessionEntry(reg, requestedSession, ownerFilter) {
  const sanitized = sanitizeSessionName(requestedSession || "default");
  const checked = new Map();
  const checkOnce = async (e) => {
    if (checked.has(e.name)) return checked.get(e.name);
    const d = await getSessionDetails(e);
    checked.set(e.name, d);
    return d;
  };

  let entry = reg[sanitized];

  // 1. If explicit entry found and belongs to owner, check if it is WORKING
  if (entry && (entry.owner || "").toLowerCase() === ownerFilter) {
    try {
      const details = await checkOnce(entry);
      if (details.status === "WORKING") {
        return { entry, details };
      }
    } catch {}
  }

  // 2. If requested is default or not found/not working, search for ANY working session owned by this user
  const ownerEntries = Object.values(reg).filter(
    (e) => (e.owner || "").toLowerCase() === ownerFilter
  );

  for (const candidate of ownerEntries) {
    if (candidate.name === sanitized) continue;
    try {
      const details = await checkOnce(candidate);
      if (details.status === "WORKING") {
        return { entry: candidate, details };
      }
    } catch {}
  }

  // 3. Fallback to requested entry if owned by user
  if (entry && (entry.owner || "").toLowerCase() === ownerFilter) {
    const details = await checkOnce(entry);
    return { entry, details };
  }

  // 4. Fallback to first entry owned by user
  if (ownerEntries.length > 0) {
    const details = await checkOnce(ownerEntries[0]);
    return { entry: ownerEntries[0], details };
  }

  return { entry: null, details: null };
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const pathname = parsedUrl.pathname;

  // Health / Version endpoint (public minimal status)
  if (pathname === "/api/version" || pathname === "/health") {
    return sendJson(res, 200, {
      version: "2026.11-multi-waha-hardened",
      engine: "NOWEB",
      multiDevice: true,
      status: "ok",
    });
  }

  // Timing-safe X-Api-Key enforcement on all operational endpoints
  if (API_KEY) {
    const provided = String(req.headers["x-api-key"] || "");
    if (!timingSafeEqualStr(provided, API_KEY)) {
      return sendJson(res, 401, { error: "Unauthorized: Invalid X-Api-Key" });
    }
  }

  // System status endpoint for gateway health and connected phone number check
  if (pathname === "/api/system-status" && req.method === "GET") {
    const reg = readRegistry();
    const ownerQuery = String(
      req.headers["x-owner-email"] || parsedUrl.searchParams.get("owner") || ""
    ).trim().toLowerCase();

    let targetEntries = Object.values(reg);
    if (ownerQuery && ownerQuery.includes("@")) {
      targetEntries = targetEntries.filter((e) => (e.owner || "").toLowerCase() === ownerQuery);
    }

    const working = [];
    for (const entry of targetEntries) {
      try {
        const details = await getSessionDetails(entry);
        if (details.status === "WORKING" || details.phone || details.me?.id) {
          working.push(details);
        }
      } catch {}
    }

    const primary = working[0] || null;
    const phoneDigits = primary?.phone || extractPhoneDigits(primary?.me?.id) || null;

    return sendJson(res, 200, {
      status: "ok",
      connected: Boolean(primary),
      session: primary?.name || "default",
      phone: phoneDigits ? `+${phoneDigits}` : null,
      connected_number: phoneDigits || null,
      push_name: primary?.me?.pushName || null,
      working_count: working.length,
      devices: working.map((w) => {
        const digits = w.phone || extractPhoneDigits(w.me?.id);
        return {
          name: w.name,
          label: w.label,
          phone: digits ? `+${digits}` : null,
          owner: w.owner,
          status: w.status,
        };
      }),
    });
  }

  // FAIL-CLOSED TENANT OWNER CHECK: require valid owner email on every session operation
  const ownerFilter = String(
    req.headers["x-owner-email"] || parsedUrl.searchParams.get("owner") || ""
  )
    .trim()
    .toLowerCase();

  if (!ownerFilter || !ownerFilter.includes("@")) {
    return sendJson(res, 401, {
      error: "Unauthorized: X-Owner-Email header is required for multi-tenant isolation",
    });
  }

  const isAllowedOwner = (entry) => {
    const entryOwner = String(entry?.owner || "").trim().toLowerCase();
    return Boolean(entryOwner && entryOwner === ownerFilter);
  };

  try {
    // 1. LIST SESSIONS (Strictly scoped by verified ownerFilter)
    if (pathname === "/api/sessions" && req.method === "GET") {
      const reg = readRegistry();
      const entries = Object.values(reg).filter((entry) => isAllowedOwner(entry));
      const list = await Promise.all(entries.map((entry) => getSessionDetails(entry)));
      return sendJson(res, 200, list.filter((item) => item.status !== "CONFLICT"));
    }

    // 2. CREATE / START SESSION WITH LABEL & OWNER
    if (pathname === "/api/sessions" && req.method === "POST") {
      const rawBody = await readBody(req);
      let body = {};
      try {
        body = JSON.parse(rawBody.toString("utf8") || "{}");
      } catch {
        return sendJson(res, 400, { error: "Invalid JSON" });
      }

      const safeId = sanitizeSessionName(body.name || `wa-${Date.now()}`);
      const label = String(body.label || body.name || "WhatsApp Baru").trim();
      const bodyOwner = String(body.owner || ownerFilter).trim().toLowerCase();
      if (bodyOwner !== ownerFilter) {
        return sendJson(res, 403, { error: "Owner mismatch" });
      }

      const webhookUrl = body?.config?.webhooks?.[0]?.url || BASE_WEBHOOK_URL;

      const reg = readRegistry();
      if (reg[safeId] && !isAllowedOwner(reg[safeId])) {
        return sendJson(res, 403, { error: "Session belongs to another user" });
      }

      const entry = await ensureContainer(safeId, label, webhookUrl, ownerFilter);

      let details = await getSessionDetails(entry);
      if (details.status === "CONFLICT") {
        return sendJson(res, 409, details);
      }
      if (details.status === "STOPPED") {
        await proxyRequest(entry.port, "/api/sessions/default/start", "POST").catch(() => {});
        details = await getSessionDetails(entry);
      }
      return sendJson(res, 201, details);
    }

    // 3. SINGLE SESSION DETAILS
    const sessionDetailMatch = pathname.match(/^\/api\/sessions\/([^/]+)$/);
    if (sessionDetailMatch && req.method === "GET") {
      const safeId = sanitizeSessionName(decodeURIComponent(sessionDetailMatch[1]));
      const reg = readRegistry();
      const entry = reg[safeId];
      if (!entry) {
        return sendJson(res, 404, { error: "Session not found" });
      }
      if (!isAllowedOwner(entry)) {
        return sendJson(res, 403, { error: "Forbidden" });
      }
      const details = await getSessionDetails(entry);
      if (details.status === "CONFLICT") {
        return sendJson(res, 409, details);
      }
      return sendJson(res, 200, details);
    }

    // 4. DELETE / REMOVE SESSION PERMANENTLY
    if (sessionDetailMatch && req.method === "DELETE") {
      const safeId = sanitizeSessionName(decodeURIComponent(sessionDetailMatch[1]));
      const reg = readRegistry();
      const entry = reg[safeId];
      if (!entry) {
        return sendJson(res, 200, { ok: true, deleted: safeId });
      }
      if (!isAllowedOwner(entry)) {
        return sendJson(res, 403, { error: "Forbidden" });
      }
      await proxyRequest(entry.port, "/api/sessions/default/logout", "POST").catch(() => {});
      await destroySessionContainer(safeId);
      return sendJson(res, 200, { ok: true, deleted: safeId });
    }

    // 5. START OR LOGOUT SESSION
    const sessionActionMatch = pathname.match(/^\/api\/sessions\/([^/]+)\/(start|stop|logout)$/);
    if (sessionActionMatch && req.method === "POST") {
      const safeId = sanitizeSessionName(decodeURIComponent(sessionActionMatch[1]));
      const action = sessionActionMatch[2];
      const reg = readRegistry();
      const entry = reg[safeId];

      if (!entry) {
        return sendJson(res, 404, { error: "Session not found" });
      }
      if (!isAllowedOwner(entry)) {
        return sendJson(res, 403, { error: "Forbidden" });
      }

      if (action === "logout" || action === "stop") {
        await proxyRequest(entry.port, `/api/sessions/default/${action}`, "POST").catch(() => {});
        if (action === "logout") {
          await destroySessionContainer(safeId);
        }
        return sendJson(res, 200, { ok: true, status: "STOPPED" });
      }

      await ensureContainer(safeId, entry.label, undefined, ownerFilter);
      try {
        const checkRes = await proxyRequest(entry.port, "/api/sessions/default", "GET");
        const parsed = JSON.parse(checkRes.body.toString("utf8"));
        if (parsed.status === "FAILED" || parsed.status === "STOPPED") {
          await resetAndStartSession(entry);
          return sendJson(res, 200, { ok: true, status: "STARTING" });
        }
      } catch {}
      const startRes = await proxyRequest(entry.port, "/api/sessions/default/start", "POST").catch(() => null);
      return sendJson(res, 200, { ok: true, upstream: startRes ? startRes.status : 202 });
    }

    // 6. FETCH LIVE QR CODE FOR SESSION
    const qrMatch = pathname.match(/^\/api\/([^/]+)\/auth\/qr$/);
    if (qrMatch && req.method === "GET") {
      const safeId = sanitizeSessionName(decodeURIComponent(qrMatch[1]));
      const reg = readRegistry();
      if (reg[safeId] && !isAllowedOwner(reg[safeId])) {
        return sendJson(res, 403, { error: "Forbidden" });
      }
      const label = parsedUrl.searchParams.get("label") || safeId;
      const entry = await ensureContainer(safeId, label, undefined, ownerFilter);

      // Fast check session state (2000ms max)
      try {
        const checkRes = await proxyRequest(entry.port, "/api/sessions/default", "GET", null, {}, 2000);
        if (checkRes.status >= 200 && checkRes.status < 300) {
          const parsed = JSON.parse(checkRes.body.toString("utf8"));
          if (parsed.status === "WORKING") {
            // Already connected! Return immediately so we don't hang on /auth/qr
            return sendJson(res, 200, {
              status: "WORKING",
              me: parsed.me,
              message: "WhatsApp is already connected",
            });
          }
          if (parsed.status === "FAILED" || parsed.status === "STOPPED") {
            await resetAndStartSession(entry);
            try {
              const afterStart = await proxyRequest(entry.port, "/api/sessions/default", "GET", null, {}, 1500);
              const afterParsed = JSON.parse(afterStart.body.toString("utf8"));
              if (afterParsed.status === "FAILED") {
                await proxyRequest(entry.port, "/api/sessions/default/logout", "POST", null, {}, 3000).catch(() => {});
                await new Promise((r) => setTimeout(r, 300));
                await proxyRequest(entry.port, "/api/sessions/default/start", "POST", null, {}, 3000).catch(() => {});
                await new Promise((r) => setTimeout(r, 500));
              }
            } catch {}
          }
        }
      } catch {}

      try {
        const format = parsedUrl.searchParams.get("format") || "image";
        // WAHA's QR endpoint long-polls. Cap wait to 3500ms so we respond promptly without timing out Vercel
        const qrRes = await proxyRequest(
          entry.port,
          `/api/default/auth/qr?format=${encodeURIComponent(format)}`,
          "GET",
          null,
          {},
          3500
        );
        if (qrRes.status >= 200 && qrRes.status < 300) {
          res.writeHead(qrRes.status, {
            "Content-Type": qrRes.headers["content-type"] || "application/json",
          });
          return res.end(qrRes.body);
        }
        return sendJson(res, 202, { status: "STARTING", message: "Menyiapkan QR Code WhatsApp..." });
      } catch {
        // Do NOT call resetAndStartSession here; WAHA is busy generating QR or starting up
        return sendJson(res, 202, { status: "STARTING", message: "Menyiapkan QR Code WhatsApp..." });
      }
    }

    // 7. READ CHATS FOR SPECIFIC OWNER SESSION (Scoped)
    const chatsMatch = pathname.match(/^\/api\/([^/]+)\/chats$/);
    if (chatsMatch && req.method === "GET") {
      const safeId = sanitizeSessionName(decodeURIComponent(chatsMatch[1]));
      const reg = readRegistry();
      const { entry, details } = await resolveSessionEntry(reg, safeId, ownerFilter);
      if (!entry || (details && details.status !== "WORKING")) {
        return sendJson(res, 200, []);
      }
      const limit = Math.min(Number(parsedUrl.searchParams.get("limit")) || 10, 50);
      try {
        const chatsRes = await proxyRequest(entry.port, `/api/default/chats?limit=${limit}`, "GET", null, {}, 3500);
        if (chatsRes.status >= 200 && chatsRes.status < 300) {
          res.writeHead(chatsRes.status, {
            "Content-Type": chatsRes.headers["content-type"] || "application/json",
          });
          return res.end(chatsRes.body);
        }
        return sendJson(res, 200, []);
      } catch {
        return sendJson(res, 200, []);
      }
    }

    // 8. SEND TEXT MESSAGE THROUGH SPECIFIC OWNED SESSION (Smart Auto-Routing to Working Device)
    if (pathname === "/api/sendText" && req.method === "POST") {
      const rawBody = await readBody(req);
      let body = {};
      try {
        body = JSON.parse(rawBody.toString("utf8") || "{}");
      } catch {
        return sendJson(res, 400, { error: "Invalid JSON" });
      }

      const reg = readRegistry();
      const requested = sanitizeSessionName(body.session || "default");
      const { entry, details } = await resolveSessionEntry(reg, requested, ownerFilter);

      if (!entry) {
        return sendJson(res, 404, {
          error: "Perangkat WhatsApp untuk akun Anda belum terhubung. Silakan hubungkan WhatsApp di menu Device terlebih dahulu.",
        });
      }

      if (details && details.status === "CONFLICT") {
        return sendJson(res, 409, { error: details.error });
      }

      if (details && details.status !== "WORKING") {
        return sendJson(res, 400, {
          error: `WhatsApp Anda sedang tidak terhubung (status: ${details.status}). Silakan buka menu Device dan scan QR Code.`,
        });
      }

      const forwardBody = Buffer.from(
        JSON.stringify({
          ...body,
          session: "default",
        })
      );

      const upstream = await proxyRequest(entry.port, "/api/sendText", "POST", forwardBody, {
        "Content-Type": "application/json",
      });
      res.writeHead(upstream.status, {
        "Content-Type": upstream.headers["content-type"] || "application/json",
      });
      return res.end(upstream.body);
    }

    // 9. SEND FILE / IMAGE / MEDIA THROUGH SPECIFIC OWNED SESSION (Smart Auto-Routing to Working Device)
    if ((pathname === "/api/sendFile" || pathname === "/api/sendImage") && req.method === "POST") {
      const rawBody = await readBody(req);
      let body = {};
      try {
        body = JSON.parse(rawBody.toString("utf8") || "{}");
      } catch {
        return sendJson(res, 400, { error: "Invalid JSON" });
      }

      const reg = readRegistry();
      const requested = sanitizeSessionName(body.session || "default");
      const { entry, details } = await resolveSessionEntry(reg, requested, ownerFilter);

      if (!entry) {
        return sendJson(res, 404, {
          error: "Perangkat WhatsApp untuk akun Anda belum terhubung. Silakan hubungkan WhatsApp di menu Device terlebih dahulu.",
        });
      }

      if (details && details.status === "CONFLICT") {
        return sendJson(res, 409, { error: details.error });
      }

      if (details && details.status !== "WORKING") {
        return sendJson(res, 400, {
          error: `WhatsApp Anda sedang tidak terhubung (status: ${details.status}). Silakan buka menu Device dan scan QR Code.`,
        });
      }

      const normalizedFile = inferMimeAndFilename(body.file || {});
      const isImageMedia =
        pathname === "/api/sendImage" ||
        body.asImage === true ||
        (body.asDocument !== true &&
          /^image\/(jpeg|jpg|png|webp|gif)$/i.test(String(normalizedFile.mimetype || "")));

      const forwardBody = Buffer.from(
        JSON.stringify({
          ...body,
          file: normalizedFile,
          session: "default",
        })
      );

      const primaryPath = isImageMedia ? "/api/sendImage" : "/api/sendFile";
      let upstream = await proxyRequest(
        entry.port,
        primaryPath,
        "POST",
        forwardBody,
        { "Content-Type": "application/json" },
        25000
      );

      // Automatic fallback to /api/sendFile if /api/sendImage fails on exotic image formats
      if (isImageMedia && upstream.status >= 400 && pathname === "/api/sendFile") {
        upstream = await proxyRequest(
          entry.port,
          "/api/sendFile",
          "POST",
          forwardBody,
          { "Content-Type": "application/json" },
          25000
        );
      }

      res.writeHead(upstream.status, {
        "Content-Type": upstream.headers["content-type"] || "application/json",
      });
      return res.end(upstream.body);
    }

    return sendJson(res, 404, { error: `Route ${pathname} not found on PokoBot Multi-WAHA Orchestrator` });
  } catch (err) {
    return sendJson(res, err.statusCode || 500, { error: err.message || "Internal orchestrator error" });
  }
});

async function pruneAbandonedUnpairedSessions() {
  try {
    const reg = readRegistry();
    const now = Date.now();
    for (const entry of Object.values(reg)) {
      if (!entry || entry.phone) continue;
      const ageMs = now - new Date(entry.createdAt || 0).getTime();
      if (ageMs < 20 * 60 * 1000) continue; // give 20 mins for active QR scan
      const details = await getSessionDetails(entry);
      if (details.status !== "WORKING" && !details.me?.id) {
        console.log(`[Auto-GC] Removing abandoned unpaired container: ${entry.name}`);
        await destroySessionContainer(entry.name);
      }
    }
  } catch {}
}

async function bootRegisteredSessions() {
  try {
    const reg = readRegistry();
    for (const entry of Object.values(reg)) {
      if (!entry || !entry.owner || !entry.phone) continue;
      try {
        await ensureContainer(entry.name, entry.label, undefined, entry.owner);
        await new Promise((r) => setTimeout(r, 3000));
      } catch (e) {
        console.error(`[Boot] Failed starting ${entry.name}:`, e.message);
      }
    }
  } catch {}
}

setInterval(pruneAbandonedUnpairedSessions, 5 * 60 * 1000);
setTimeout(pruneAbandonedUnpairedSessions, 15000);

server.listen(PORT, HOST, () => {
  console.log(`[PokoBot Multi-WAHA Orchestrator] listening on ${HOST}:${PORT}`);
  setTimeout(bootRegisteredSessions, 1000);
});
