const http = require("http");
const fs = require("fs");
const fsp = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
const pino = require("pino");
const QRCode = require("qrcode");
const NodeCache = require("node-cache");
const AsyncLock = require("async-lock");
const writeFileAtomic = require("write-file-atomic");

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || "127.0.0.1";
const API_KEY = (process.env.WAHA_API_KEY || "").trim();
const BASE_WEBHOOK_URL = (
  process.env.WHATSAPP_HOOK_URL || "https://pokobot.fluxy.id/api/webhook"
).trim();
const DATA_DIR = process.env.DATA_DIR || "/opt/pokobot-waha";
const REGISTRY_FILE = path.join(DATA_DIR, "registry.json");
const SESSIONS_DIR = path.join(DATA_DIR, "sessions");
const PEER_WAHA_URLS = (process.env.PEER_WAHA_URLS || "")
  .split(",")
  .map((u) => u.trim().replace(/\/+$/, ""))
  .filter((u) => u && /^https?:\/\//i.test(u));

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(SESSIONS_DIR, { recursive: true });

const rootLogger = pino({ level: process.env.WAHA_LOG_LEVEL || "warn" });
const fileLock = new AsyncLock({
  timeout: 5000,
  maxPending: Infinity,
  maxExecutionTime: 30000,
});

let baileysPromise = null;
async function getBaileys() {
  if (!baileysPromise) {
    baileysPromise = import("@adiwajshing/baileys");
  }
  return baileysPromise;
}

let cachedWaVersion = null;
let cachedWaVersionAt = 0;
async function getCachedWaVersion() {
  const now = Date.now();
  if (cachedWaVersion && now - cachedWaVersionAt < 6 * 60 * 60 * 1000) {
    return cachedWaVersion;
  }
  const b = await getBaileys();
  try {
    const res = await Promise.race([
      b.fetchLatestBaileysVersion(),
      new Promise((_, reject) => setTimeout(() => reject(new Error("WA version timeout")), 5000)),
    ]);
    if (res && Array.isArray(res.version)) {
      cachedWaVersion = res.version;
      cachedWaVersionAt = now;
      return cachedWaVersion;
    }
  } catch {}
  return cachedWaVersion || [2, 3000, 1058448691];
}

// Keep process alive even if a single tenant's Baileys socket throws an async error
process.on("unhandledRejection", (err) => {
  console.error("[MultiSession unhandledRejection]", err?.message || err);
});
process.on("uncaughtException", (err) => {
  console.error("[MultiSession uncaughtException]", err?.message || err);
});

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
  const tmp = `${REGISTRY_FILE}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(reg, null, 2));
  fs.renameSync(tmp, REGISTRY_FILE);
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
  return String(jid).split("@")[0].split(":")[0].replace(/[^0-9]/g, "");
}

function toBaileysJid(target) {
  const raw = String(target || "").trim();
  if (!raw) return "";
  if (raw.endsWith("@g.us") || raw.endsWith("@lid") || raw.endsWith("@newsletter") || raw.endsWith("@s.whatsapp.net")) {
    return raw;
  }
  const digits = extractPhoneDigits(raw);
  return digits ? `${digits}@s.whatsapp.net` : raw;
}

function toWahaCid(jid) {
  const raw = String(jid || "").trim();
  if (!raw) return "";
  if (raw.endsWith("@g.us") || raw.endsWith("@lid") || raw.endsWith("@c.us")) return raw;
  const digits = extractPhoneDigits(raw);
  return digits ? `${digits}@c.us` : raw;
}

function isDisallowedMediaUrl(rawUrl) {
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return true;
  return /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|169\.254\.\d+\.\d+|172\.(1[6-9]|2\d|3[0-1])\.\d+\.\d+)(:\d+)?/i.test(
    rawUrl
  );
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

function getSessionAuthDir(safeId) {
  // Exact same folder path as WAHA NOWEB so existing creds.json migrate with 0 QR re-scans
  return path.join(SESSIONS_DIR, safeId, "noweb", "default");
}

async function useWahaCompatibleMultiFileAuthState(folder) {
  const b = await getBaileys();
  const fixFileName = (file) =>
    String(file || "")
      .replace(/\//g, "__")
      .replace(/:/g, "-");

  const writeData = (data, file) => {
    const filePath = path.join(folder, fixFileName(file));
    return fileLock.acquire(filePath, () =>
      writeFileAtomic(filePath, JSON.stringify(data, b.BufferJSON.replacer))
    );
  };

  const readData = async (file) => {
    try {
      const filePath = path.join(folder, fixFileName(file));
      const data = await fileLock.acquire(filePath, () => fsp.readFile(filePath, "utf8"));
      return JSON.parse(data, b.BufferJSON.reviver);
    } catch {
      return null;
    }
  };

  const removeData = async (file) => {
    try {
      const filePath = path.join(folder, fixFileName(file));
      await fileLock.acquire(filePath, () => fsp.unlink(filePath));
    } catch {}
  };

  await fsp.mkdir(folder, { recursive: true });
  const creds = (await readData("creds.json")) || b.initAuthCreds();

  return {
    state: {
      creds,
      keys: {
        get: async (type, ids) => {
          const data = {};
          await Promise.all(
            ids.map(async (id) => {
              let value = await readData(`${type}-${id}.json`);
              if (type === "app-state-sync-key" && value) {
                value = b.proto.Message.AppStateSyncKeyData.fromObject(value);
              }
              data[id] = value;
            })
          );
          return data;
        },
        set: async (data) => {
          const tasks = [];
          for (const category of Object.keys(data)) {
            for (const id of Object.keys(data[category])) {
              const value = data[category][id];
              const file = `${category}-${id}.json`;
              tasks.push(value ? writeData(value, file) : removeData(file));
            }
          }
          await Promise.all(tasks);
        },
      },
    },
    saveCreds: () => writeData(creds, "creds.json"),
  };
}

// In-memory runtime map for all active WhatsApp sockets
const sessionsRuntime = new Map();
const startingPromises = new Map();

function getOrCreateRuntime(safeId) {
  let rt = sessionsRuntime.get(safeId);
  if (!rt) {
    rt = {
      name: safeId,
      status: "STOPPED",
      qr: null,
      me: null,
      sock: null,
      socketGen: 0,
      reconnectTimer: null,
      retries: 0,
      stopping: false,
      chats: new Map(),
      msgCache: new NodeCache({ stdTTL: 1800, checkperiod: 300, useClones: false }),
      msgRetryCounterCache: new NodeCache({ stdTTL: 3600, checkperiod: 600, useClones: false }),
      placeholderResendCache: new NodeCache({ stdTTL: 3600, checkperiod: 600, useClones: false }),
      qrWaiters: [],
    };
    sessionsRuntime.set(safeId, rt);
  }
  return rt;
}

function notifyQrWaiters(rt) {
  if (!rt.qrWaiters.length) return;
  const list = rt.qrWaiters.splice(0, rt.qrWaiters.length);
  for (const resolve of list) {
    try {
      resolve(true);
    } catch {}
  }
}

function waitForQrOrOpen(rt, timeoutMs = 3500) {
  if (rt.qr || rt.status === "WORKING" || rt.status === "CONFLICT") {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(done, timeoutMs);
    rt.qrWaiters.push(done);
  });
}

function extractMessageText(msg) {
  const m = msg?.message;
  if (!m) return "";
  return (
    m.conversation ||
    m.extendedTextMessage?.text ||
    m.imageMessage?.caption ||
    m.videoMessage?.caption ||
    m.documentMessage?.caption ||
    ""
  );
}

function emitWebhook(entry, eventName, payload) {
  const baseHook = entry?.webhookUrl || BASE_WEBHOOK_URL;
  if (!baseHook || !/^https?:\/\//i.test(baseHook)) return;
  const sep = baseHook.includes("?") ? "&" : "?";
  const targetUrl = `${baseHook}${sep}device=${encodeURIComponent(entry.name)}&label=${encodeURIComponent(
    entry.label || entry.name
  )}&owner=${encodeURIComponent(entry.owner || "")}`;

  fetch(targetUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ event: eventName, session: entry.name, payload }),
    signal: AbortSignal.timeout(5000),
  }).catch(() => {});
}

async function checkPhoneConflict(currentEntry, phoneDigits, checkPeers = false) {
  if (!phoneDigits) return null;
  const reg = readRegistry();
  const currentOwner = String(currentEntry.owner || "").toLowerCase();

  for (const other of Object.values(reg)) {
    if (!other || other.name === currentEntry.name) continue;
    if ((other.owner || "").toLowerCase() === currentOwner) continue;
    if (other.phone !== phoneDigits) continue;
    const otherRt = sessionsRuntime.get(other.name);
    if (otherRt && otherRt.status === "WORKING") {
      return other;
    }
  }

  if (checkPeers && PEER_WAHA_URLS.length > 0) {
    for (const peerUrl of PEER_WAHA_URLS) {
      try {
        const resp = await fetch(`${peerUrl}/api/system-status`, {
          headers: API_KEY ? { "X-Api-Key": API_KEY } : {},
          signal: AbortSignal.timeout(2500),
        });
        if (resp.ok) {
          const data = await resp.json();
          const devs = Array.isArray(data?.devices) ? data.devices : [];
          for (const d of devs) {
            const otherOwner = String(d?.owner || "").toLowerCase();
            const otherPhone = extractPhoneDigits(d?.phone);
            if (
              otherOwner &&
              otherOwner !== currentOwner &&
              d?.status === "WORKING" &&
              otherPhone === phoneDigits
            ) {
              return d;
            }
          }
        }
      } catch {}
    }
  }

  return null;
}

async function stopSocketOnly(safeId, targetStatus = "STOPPED") {
  const rt = sessionsRuntime.get(safeId);
  if (!rt) return;
  rt.stopping = true;
  rt.socketGen += 1;
  if (rt.reconnectTimer) {
    clearTimeout(rt.reconnectTimer);
    rt.reconnectTimer = null;
  }
  const sock = rt.sock;
  rt.sock = null;
  rt.qr = null;
  rt.status = targetStatus;
  if (sock) {
    try {
      sock.ev.removeAllListeners();
      sock.end(new Error("Session stopped"));
    } catch {}
  }
  notifyQrWaiters(rt);
}

async function destroySessionContainer(safeId) {
  const rt = sessionsRuntime.get(safeId);
  if (rt?.sock) {
    try {
      await Promise.race([
        rt.sock.logout(),
        new Promise((r) => setTimeout(r, 1500)),
      ]).catch(() => {});
    } catch {}
  }
  await stopSocketOnly(safeId, "STOPPED");
  sessionsRuntime.delete(safeId);
  fs.rmSync(path.join(SESSIONS_DIR, safeId), { recursive: true, force: true });
  const reg = readRegistry();
  if (reg[safeId]) {
    delete reg[safeId];
    writeRegistry(reg);
  }
}

async function resetAndStartSession(entry) {
  await stopSocketOnly(entry.name, "STARTING");
  fs.rmSync(getSessionAuthDir(entry.name), { recursive: true, force: true });
  const reg = readRegistry();
  if (reg[entry.name]) {
    reg[entry.name].phone = "";
    writeRegistry(reg);
  }
  entry.phone = "";
  const rt = getOrCreateRuntime(entry.name);
  rt.me = null;
  rt.retries = 0;
  return startSessionSocket(entry);
}

async function startSessionSocket(entry) {
  const safeId = entry.name;
  if (startingPromises.has(safeId)) {
    return startingPromises.get(safeId);
  }

  const promise = (async () => {
    const rt = getOrCreateRuntime(safeId);
    if (rt.sock && (rt.status === "WORKING" || rt.status === "SCAN_QR_CODE")) {
      return rt;
    }

    if (rt.reconnectTimer) {
      clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = null;
    }

    // Close any stale socket cleanly before opening a new one
    if (rt.sock) {
      try {
        rt.sock.ev.removeAllListeners();
        rt.sock.end(new Error("Restarting socket"));
      } catch {}
      rt.sock = null;
    }

    rt.stopping = false;
    rt.status = "STARTING";
    rt.qr = null;
    const gen = ++rt.socketGen;

    const b = await getBaileys();
    const makeWASocket = b.default;
    const waVersion = await getCachedWaVersion();
    const authDir = getSessionAuthDir(safeId);
    const { state, saveCreds } = await useWahaCompatibleMultiFileAuthState(authDir);

    if (state.creds?.me?.id && !rt.me) {
      const d = extractPhoneDigits(state.creds.me.id);
      rt.me = {
        id: d ? `${d}@c.us` : state.creds.me.id,
        pushName: state.creds.me.name || "",
        lid: state.creds.me.lid || null,
      };
    }

    const sessionLogger = rootLogger.child({ session: safeId });
    const sock = makeWASocket({
      version: waVersion,
      auth: {
        creds: state.creds,
        keys: b.makeCacheableSignalKeyStore(state.keys, sessionLogger),
      },
      printQRInTerminal: false,
      browser: ["Ubuntu", "Chrome", "22.0.4"],
      logger: sessionLogger,
      mobile: false,
      defaultQueryTimeoutMs: 120000,
      keepAliveIntervalMs: 30000,
      syncFullHistory: false,
      markOnlineOnConnect: true,
      msgRetryCounterCache: rt.msgRetryCounterCache,
      placeholderResendCache: rt.placeholderResendCache,
      getMessage: async (key) => rt.msgCache.get(`${key.remoteJid}:${key.id}`),
    });

    rt.sock = sock;

    sock.ev.on("creds.update", () => {
      if (gen !== rt.socketGen) return;
      saveCreds().catch((e) => console.error(`[${safeId}] saveCreds error:`, e.message));
    });

    sock.ev.on("connection.update", async (update) => {
      if (gen !== rt.socketGen) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        rt.qr = qr;
        rt.status = "SCAN_QR_CODE";
        notifyQrWaiters(rt);
      }

      if (connection === "open") {
        rt.qr = null;
        rt.retries = 0;
        const rawId = sock.user?.id || state.creds?.me?.id || "";
        const phoneDigits = extractPhoneDigits(rawId);
        rt.me = {
          id: phoneDigits ? `${phoneDigits}@c.us` : rawId,
          pushName: sock.user?.name || state.creds?.me?.name || "",
          lid: sock.user?.lid || state.creds?.me?.lid || null,
        };

        const currentReg = readRegistry();
        const latestEntry = currentReg[safeId] || entry;

        if (phoneDigits) {
          const conflict = await checkPhoneConflict(
            latestEntry,
            phoneDigits,
            latestEntry.phone !== phoneDigits
          );
          if (conflict) {
            rt.status = "CONFLICT";
            notifyQrWaiters(rt);
            await destroySessionContainer(safeId);
            return;
          }
          if (latestEntry.phone !== phoneDigits) {
            if (currentReg[safeId]) {
              currentReg[safeId].phone = phoneDigits;
              writeRegistry(currentReg);
            }
            entry.phone = phoneDigits;
          }
        }

        rt.status = "WORKING";
        notifyQrWaiters(rt);
        emitWebhook(latestEntry, "session.status", { status: "WORKING", me: rt.me });
      }

      if (connection === "close") {
        rt.sock = null;
        rt.qr = null;
        if (rt.stopping) {
          notifyQrWaiters(rt);
          return;
        }

        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === b.DisconnectReason.loggedOut || statusCode === 401;

        if (loggedOut) {
          console.warn(`[${safeId}] Disconnected (loggedOut / device_removed, code ${statusCode})`);
          rt.status = "FAILED";
          notifyQrWaiters(rt);
          return;
        }

        const latestReg = readRegistry();
        const currentEntry = latestReg[safeId] || entry;
        const isRestartRequired = statusCode === b.DisconnectReason.restartRequired || statusCode === 515;

        if (!currentEntry.phone && !isRestartRequired && rt.retries >= 5) {
          rt.status = "STOPPED";
          notifyQrWaiters(rt);
          return;
        }

        rt.retries += 1;
        rt.status = "STARTING";
        const delayMs = isRestartRequired
          ? 600
          : Math.min(30000, 1500 * Math.pow(2, Math.min(rt.retries - 1, 4)));

        rt.reconnectTimer = setTimeout(() => {
          rt.reconnectTimer = null;
          const freshReg = readRegistry();
          if (freshReg[safeId] && !rt.stopping) {
            startSessionSocket(freshReg[safeId]).catch((e) =>
              console.error(`[${safeId}] reconnect error:`, e.message)
            );
          }
        }, delayMs);
      }
    });

    sock.ev.on("messaging-history.set", ({ chats }) => {
      if (gen !== rt.socketGen || !Array.isArray(chats)) return;
      for (const c of chats.slice(0, 40)) {
        if (!c?.id) continue;
        rt.chats.set(c.id, {
          id: toWahaCid(c.id),
          name: c.name || c.id.split("@")[0],
          timestamp: Number(c.conversationTimestamp || 0),
          unreadCount: Number(c.unreadCount || 0),
        });
      }
    });

    sock.ev.on("messages.upsert", ({ messages, type }) => {
      if (gen !== rt.socketGen || !Array.isArray(messages)) return;
      const latestReg = readRegistry();
      const currentEntry = latestReg[safeId] || entry;

      for (const msg of messages) {
        if (!msg?.key?.remoteJid) continue;
        if (msg.message) {
          rt.msgCache.set(`${msg.key.remoteJid}:${msg.key.id}`, msg.message);
        }

        const text = extractMessageText(msg);
        const ts = Number(msg.messageTimestamp || Math.floor(Date.now() / 1000));
        const cid = toWahaCid(msg.key.remoteJid);
        rt.chats.set(msg.key.remoteJid, {
          id: cid,
          name: msg.pushName || cid.split("@")[0],
          lastMessage: text ? { body: text, timestamp: ts } : undefined,
          timestamp: ts,
          unreadCount: msg.key.fromMe ? 0 : 1,
        });
        if (rt.chats.size > 50) {
          const oldestKey = rt.chats.keys().next().value;
          rt.chats.delete(oldestKey);
        }

        if (type === "notify" && !msg.key.fromMe && !b.isJidGroup(msg.key.remoteJid)) {
          emitWebhook(currentEntry, "message", {
            id: msg.key.id,
            _serialized: msg.key.id,
            from: cid,
            fromMe: false,
            body: text,
            timestamp: ts,
          });
        }
      }
    });

    return rt;
  })().finally(() => {
    startingPromises.delete(safeId);
  });

  startingPromises.set(safeId, promise);
  return promise;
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

  // Prevent session sprawl: reuse any existing UNPAIRED (!phone) session for this owner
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
      entry = {
        name: safeId,
        label: label || safeId,
        owner: cleanOwner,
        phone: "",
        webhookUrl: webhookUrl || undefined,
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
    let changed = false;
    if (label && label !== safeId && entry.label !== label) {
      entry.label = label;
      changed = true;
    }
    if (webhookUrl && entry.webhookUrl !== webhookUrl) {
      entry.webhookUrl = webhookUrl;
      changed = true;
    }
    if (changed) {
      reg[safeId] = entry;
      writeRegistry(reg);
    }
  }

  const rt = sessionsRuntime.get(safeId);
  if (!rt || (!rt.sock && rt.status !== "WORKING" && rt.status !== "SCAN_QR_CODE")) {
    await startSessionSocket(entry);
  }

  return entry;
}

const lastAutoHealAt = new Map();

async function getSessionDetails(entry) {
  const rt = sessionsRuntime.get(entry.name);
  if (!rt) {
    return {
      name: entry.name,
      label: entry.label || entry.name,
      owner: entry.owner || null,
      phone: entry.phone || "",
      status: entry.phone ? "STARTING" : "STOPPED",
      me: entry.phone ? { id: `${entry.phone}@c.us`, pushName: "" } : null,
      createdAt: entry.createdAt,
    };
  }

  if ((rt.status === "FAILED" || rt.status === "STOPPED") && entry.phone) {
    const now = Date.now();
    const prev = lastAutoHealAt.get(entry.name) || 0;
    if (now - prev > 5 * 60 * 1000) {
      lastAutoHealAt.set(entry.name, now);
      startSessionSocket(entry).catch(() => {});
    }
  }

  return {
    name: entry.name,
    label: entry.label || entry.name,
    owner: entry.owner || null,
    phone: entry.phone || extractPhoneDigits(rt.me?.id) || "",
    status: rt.status || "STARTING",
    me: rt.me || null,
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

  if (entry && (entry.owner || "").toLowerCase() === ownerFilter) {
    const details = await checkOnce(entry);
    if (details.status === "WORKING") {
      return { entry, details };
    }
  }

  const ownerEntries = Object.values(reg).filter(
    (e) => (e.owner || "").toLowerCase() === ownerFilter
  );

  for (const candidate of ownerEntries) {
    if (candidate.name === sanitized) continue;
    const details = await checkOnce(candidate);
    if (details.status === "WORKING") {
      return { entry: candidate, details };
    }
  }

  if (entry && (entry.owner || "").toLowerCase() === ownerFilter) {
    const details = await checkOnce(entry);
    return { entry, details };
  }

  if (ownerEntries.length > 0) {
    const details = await checkOnce(ownerEntries[0]);
    return { entry: ownerEntries[0], details };
  }

  return { entry: null, details: null };
}

async function loadMediaBuffer(fileObj) {
  if (fileObj.data) {
    return Buffer.from(String(fileObj.data), "base64");
  }
  if (fileObj.url) {
    if (isDisallowedMediaUrl(fileObj.url)) {
      const err = new Error("Disallowed media URL");
      err.statusCode = 400;
      throw err;
    }
    const resp = await fetch(fileObj.url, { signal: AbortSignal.timeout(20000) });
    if (!resp.ok) {
      const err = new Error(`Failed downloading media URL (${resp.status})`);
      err.statusCode = 400;
      throw err;
    }
    const arrayBuf = await resp.arrayBuffer();
    if (arrayBuf.byteLength > 25 * 1024 * 1024) {
      const err = new Error("Media file exceeds 25MB limit");
      err.statusCode = 413;
      throw err;
    }
    return Buffer.from(arrayBuf);
  }
  const err = new Error("Missing file url or base64 data");
  err.statusCode = 422;
  throw err;
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const pathname = parsedUrl.pathname;

  // Health / Version endpoint (public minimal status)
  if (pathname === "/api/version" || pathname === "/health") {
    const mem = process.memoryUsage();
    let workingCount = 0;
    for (const rt of sessionsRuntime.values()) {
      if (rt.status === "WORKING") workingCount += 1;
    }
    return sendJson(res, 200, {
      version: "2026.12-multi-session-baileys",
      engine: "NOWEB_SINGLE_PROCESS",
      multiDevice: true,
      sessionsActive: sessionsRuntime.size,
      workingCount,
      rssMb: Math.round(mem.rss / 1024 / 1024),
      status: "ok",
    });
  }

  // Timing-safe X-Api-Key enforcement
  if (API_KEY) {
    const provided = String(req.headers["x-api-key"] || "");
    if (!timingSafeEqualStr(provided, API_KEY)) {
      return sendJson(res, 401, { error: "Unauthorized: Invalid X-Api-Key" });
    }
  }

  // System status endpoint
  if (pathname === "/api/system-status" && req.method === "GET") {
    const reg = readRegistry();
    const ownerQuery = String(
      req.headers["x-owner-email"] || parsedUrl.searchParams.get("owner") || ""
    )
      .trim()
      .toLowerCase();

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

    const primary = working.find((w) => w.status === "WORKING") || working[0] || null;
    const phoneDigits = primary?.phone || extractPhoneDigits(primary?.me?.id) || null;

    return sendJson(res, 200, {
      status: "ok",
      engine: "NOWEB_SINGLE_PROCESS",
      connected: Boolean(primary),
      session: primary?.name || "default",
      phone: phoneDigits ? `+${phoneDigits}` : null,
      connected_number: phoneDigits || null,
      push_name: primary?.me?.pushName || null,
      working_count: working.filter((w) => w.status === "WORKING").length,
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

  // FAIL-CLOSED TENANT OWNER CHECK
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
    // 1. LIST SESSIONS
    if (pathname === "/api/sessions" && req.method === "GET") {
      const reg = readRegistry();
      const entries = Object.values(reg).filter((entry) => isAllowedOwner(entry));
      const list = await Promise.all(entries.map((entry) => getSessionDetails(entry)));
      return sendJson(
        res,
        200,
        list.filter((item) => item.status !== "CONFLICT")
      );
    }

    // 2. CREATE / START SESSION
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
      const rt = getOrCreateRuntime(entry.name);
      await waitForQrOrOpen(rt, 1200);

      const details = await getSessionDetails(entry);
      if (details.status === "CONFLICT") {
        return sendJson(res, 409, details);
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
      await destroySessionContainer(safeId);
      return sendJson(res, 200, { ok: true, deleted: safeId });
    }

    // 5. START, STOP OR LOGOUT SESSION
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

      if (action === "logout") {
        await destroySessionContainer(safeId);
        return sendJson(res, 200, { ok: true, status: "STOPPED" });
      }

      if (action === "stop") {
        await stopSocketOnly(safeId, "STOPPED");
        return sendJson(res, 200, { ok: true, status: "STOPPED" });
      }

      const rt = getOrCreateRuntime(safeId);
      if (rt.status === "FAILED") {
        await resetAndStartSession(entry);
      } else {
        await ensureContainer(safeId, entry.label, undefined, ownerFilter);
      }
      await waitForQrOrOpen(rt, 1200);
      return sendJson(res, 200, { ok: true, status: rt.status || "STARTING" });
    }

    // 6. FETCH LIVE QR CODE FOR SESSION (instant <1s multi-session QR!)
    const qrMatch = pathname.match(/^\/api\/([^/]+)\/auth\/qr$/);
    if (qrMatch && req.method === "GET") {
      const safeId = sanitizeSessionName(decodeURIComponent(qrMatch[1]));
      const reg = readRegistry();
      if (reg[safeId] && !isAllowedOwner(reg[safeId])) {
        return sendJson(res, 403, { error: "Forbidden" });
      }
      const label = parsedUrl.searchParams.get("label") || safeId;
      const entry = await ensureContainer(safeId, label, undefined, ownerFilter);
      const rt = getOrCreateRuntime(entry.name);

      if (rt.status === "WORKING") {
        return sendJson(res, 200, {
          status: "WORKING",
          me: rt.me,
          message: "WhatsApp is already connected",
        });
      }

      if (rt.status === "FAILED") {
        await resetAndStartSession(entry);
      } else if (!rt.sock && !startingPromises.has(entry.name)) {
        await startSessionSocket(entry);
      }

      await waitForQrOrOpen(rt, 3500);

      if (rt.status === "WORKING") {
        return sendJson(res, 200, {
          status: "WORKING",
          me: rt.me,
          message: "WhatsApp is already connected",
        });
      }

      if (rt.status === "CONFLICT") {
        return sendJson(res, 409, {
          status: "CONFLICT",
          error: "Nomor WhatsApp ini sedang aktif terhubung pada akun PokoBot lain.",
        });
      }

      if (rt.qr) {
        const format = parsedUrl.searchParams.get("format") || "image";
        if (format === "raw" || format === "json") {
          return sendJson(res, 200, { mimetype: "text/plain", value: rt.qr });
        }
        const pngBuffer = await QRCode.toBuffer(rt.qr, {
          type: "png",
          width: 320,
          margin: 2,
          color: { dark: "#171717", light: "#FFFFFF" },
        });
        res.writeHead(200, { "Content-Type": "image/png" });
        return res.end(pngBuffer);
      }

      return sendJson(res, 202, { status: "STARTING", message: "Menyiapkan QR Code WhatsApp..." });
    }

    // 7. READ RECENT CHATS FOR SESSION
    const chatsMatch = pathname.match(/^\/api\/([^/]+)\/chats$/);
    if (chatsMatch && req.method === "GET") {
      const safeId = sanitizeSessionName(decodeURIComponent(chatsMatch[1]));
      const reg = readRegistry();
      const { entry, details } = await resolveSessionEntry(reg, safeId, ownerFilter);
      if (!entry || (details && details.status !== "WORKING")) {
        return sendJson(res, 200, []);
      }
      const limit = Math.min(Number(parsedUrl.searchParams.get("limit")) || 10, 50);
      const rt = sessionsRuntime.get(entry.name);
      const list = rt
        ? Array.from(rt.chats.values())
            .sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
            .slice(0, limit)
        : [];
      return sendJson(res, 200, list);
    }

    // 8. SEND TEXT MESSAGE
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
          error:
            "Perangkat WhatsApp untuk akun Anda belum terhubung. Silakan hubungkan WhatsApp di menu Device terlebih dahulu.",
        });
      }
      if (details && details.status === "CONFLICT") {
        return sendJson(res, 409, { error: details.error });
      }
      const rt = sessionsRuntime.get(entry.name);
      if (!rt || rt.status !== "WORKING" || !rt.sock) {
        return sendJson(res, 400, {
          error: `WhatsApp Anda sedang tidak terhubung (status: ${details?.status || "STOPPED"}). Silakan buka menu Device dan scan QR Code.`,
        });
      }

      const jid = toBaileysJid(body.chatId || body.phone);
      const text = String(body.text || "");
      if (!jid || !text) {
        return sendJson(res, 422, { error: "chatId and text are required" });
      }

      const sent = await rt.sock.sendMessage(jid, { text });
      return sendJson(res, 201, {
        id: sent?.key?.id || `msg_${Date.now()}`,
        key: sent?.key || { remoteJid: jid, fromMe: true },
        message: sent?.message || { conversation: text },
        messageTimestamp: sent?.messageTimestamp || Math.floor(Date.now() / 1000),
        status: "PENDING",
      });
    }

    // 9. SEND FILE / IMAGE / MEDIA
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
          error:
            "Perangkat WhatsApp untuk akun Anda belum terhubung. Silakan hubungkan WhatsApp di menu Device terlebih dahulu.",
        });
      }
      if (details && details.status === "CONFLICT") {
        return sendJson(res, 409, { error: details.error });
      }
      const rt = sessionsRuntime.get(entry.name);
      if (!rt || rt.status !== "WORKING" || !rt.sock) {
        return sendJson(res, 400, {
          error: `WhatsApp Anda sedang tidak terhubung (status: ${details?.status || "STOPPED"}). Silakan buka menu Device dan scan QR Code.`,
        });
      }

      const jid = toBaileysJid(body.chatId || body.phone);
      if (!jid) {
        return sendJson(res, 422, { error: "chatId is required" });
      }

      const normalizedFile = inferMimeAndFilename(body.file || {});
      const buffer = await loadMediaBuffer(normalizedFile);
      const caption = typeof body.caption === "string" ? body.caption : undefined;
      const mime = String(normalizedFile.mimetype || "application/octet-stream");
      const isImageMedia =
        pathname === "/api/sendImage" ||
        body.asImage === true ||
        (body.asDocument !== true && /^image\/(jpeg|jpg|png|webp|gif)$/i.test(mime));

      let messagePayload;
      if (isImageMedia) {
        messagePayload = {
          image: buffer,
          mimetype: /^image\//i.test(mime) ? mime : "image/jpeg",
          ...(caption ? { caption } : {}),
        };
      } else if (/^video\//i.test(mime)) {
        messagePayload = {
          video: buffer,
          mimetype: mime,
          ...(caption ? { caption } : {}),
        };
      } else if (/^audio\//i.test(mime)) {
        messagePayload = {
          audio: buffer,
          mimetype: mime,
        };
      } else {
        messagePayload = {
          document: buffer,
          mimetype: mime,
          fileName: normalizedFile.filename || "file",
          ...(caption ? { caption } : {}),
        };
      }

      const sent = await rt.sock.sendMessage(jid, messagePayload);
      return sendJson(res, 201, {
        id: sent?.key?.id || `file_${Date.now()}`,
        key: sent?.key || { remoteJid: jid, fromMe: true },
        message: sent?.message || {},
        messageTimestamp: sent?.messageTimestamp || Math.floor(Date.now() / 1000),
        status: "PENDING",
      });
    }

    return sendJson(res, 404, {
      error: `Route ${pathname} not found on PokoBot Single-Process Multi-Session Engine`,
    });
  } catch (err) {
    return sendJson(res, err.statusCode || 500, {
      error: err.message || "Internal multi-session engine error",
    });
  }
});

async function pruneAbandonedUnpairedSessions() {
  try {
    const reg = readRegistry();
    const now = Date.now();
    for (const entry of Object.values(reg)) {
      if (!entry || entry.phone) continue;
      const ageMs = now - new Date(entry.createdAt || 0).getTime();
      if (ageMs < 20 * 60 * 1000) continue;
      const rt = sessionsRuntime.get(entry.name);
      if (!rt || (rt.status !== "WORKING" && !rt.me?.id)) {
        console.log(`[Auto-GC] Removing abandoned unpaired session: ${entry.name}`);
        await destroySessionContainer(entry.name);
      }
    }
  } catch {}
}

async function bootRegisteredSessions() {
  try {
    await getCachedWaVersion();
    const reg = readRegistry();
    for (const entry of Object.values(reg)) {
      if (!entry || !entry.owner) continue;
      // Boot paired sessions (and very recent unpaired sessions) cleanly with 250ms stagger
      const hasAuthCreds = fs.existsSync(path.join(getSessionAuthDir(entry.name), "creds.json"));
      if (entry.phone || hasAuthCreds) {
        try {
          console.log(`[Boot] Starting WhatsApp session: ${entry.name} (${entry.owner})`);
          await startSessionSocket(entry);
          await new Promise((r) => setTimeout(r, 250));
        } catch (e) {
          console.error(`[Boot] Failed starting ${entry.name}:`, e.message);
        }
      }
    }
  } catch (e) {
    console.error("[Boot] Error:", e.message);
  }
}

setInterval(pruneAbandonedUnpairedSessions, 5 * 60 * 1000);
setTimeout(pruneAbandonedUnpairedSessions, 15000);

server.listen(PORT, HOST, () => {
  console.log(`[PokoBot Single-Process Multi-Session Engine] listening on ${HOST}:${PORT}`);
  setTimeout(bootRegisteredSessions, 300);
});
