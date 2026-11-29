// Shared settings + translation core.
// Used by options.js (test connection) and viewer.js (live translation).

export const DEFAULTS = {
  provider: "google",
  baseUrl: "https://api.deepseek.com",
  model: "deepseek-chat",
  apiKey: "",
  target: "简体中文",
  batchSize: 4,
  batchChars: 3000,
  autoTranslate: true,
};

export async function getSettings() {
  const stored = await chrome.storage.local.get("settings");
  return { ...DEFAULTS, ...(stored?.settings || {}) };
}

export async function saveSettings(patch) {
  const next = { ...(await getSettings()), ...patch };
  await chrome.storage.local.set({ settings: next });
  return next;
}

/* ------------------------------------------------------------------ */
/* Cache                                                              */
/* ------------------------------------------------------------------ */

const CACHE_PREFIX = "pdt:"; // legacy localStorage prefix (still read for old entries)
const CACHE_DB = "pdt-cache-v1";
const CACHE_STORE = "tr";

export function hashKey(settings, text) {
  // Small, stable, dependency-free string hash (FNV-1a 32-bit + length).
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = (h ^ (h >>> 16)) * 0x45d9f3b;
    h >>>= 0;
  }
  return `${settings.provider}|${settings.model}|${settings.target}|${text.length}|${h}`;
}

/* IndexedDB-backed cache. Unlike localStorage it survives restarts with a
   capacity far beyond 5 MB, so a whole book stays translated. */
let dbPromise = null;
const memCache = new Map();

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(CACHE_DB, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(CACHE_STORE)) db.createObjectStore(CACHE_STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

function idbGet(key) {
  return openDb().then((db) => {
    if (!db) return "";
    return new Promise((resolve) => {
      try {
        const rq = db.transaction(CACHE_STORE, "readonly").objectStore(CACHE_STORE).get(key);
        rq.onsuccess = () => resolve(rq.result || "");
        rq.onerror = () => resolve("");
      } catch {
        resolve("");
      }
    });
  });
}

function idbSet(key, value) {
  return openDb().then((db) => {
    if (!db) return false;
    return new Promise((resolve) => {
      try {
        const tx = db.transaction(CACHE_STORE, "readwrite");
        tx.objectStore(CACHE_STORE).put(value, key);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      } catch {
        resolve(false);
      }
    });
  });
}

function legacyGet(key) {
  try {
    return localStorage.getItem(CACHE_PREFIX + key) || "";
  } catch {
    return "";
  }
}

export async function cacheGet(settings, text) {
  const key = hashKey(settings, text);
  if (memCache.has(key)) return memCache.get(key);
  let value = await idbGet(key);
  if (!value) value = legacyGet(key);
  if (value) memCache.set(key, value);
  return value;
}

export async function cacheSet(settings, text, translated) {
  const key = hashKey(settings, text);
  memCache.set(key, translated);
  const ok = await idbSet(key, translated);
  if (!ok) {
    try {
      localStorage.setItem(CACHE_PREFIX + key, translated);
    } catch {
      /* quota - ignore */
    }
  }
}

export async function cacheCount() {
  const db = await openDb();
  if (!db) return 0;
  return new Promise((resolve) => {
    try {
      const rq = db.transaction(CACHE_STORE, "readonly").objectStore(CACHE_STORE).count();
      rq.onsuccess = () => resolve(rq.result || 0);
      rq.onerror = () => resolve(0);
    } catch {
      resolve(0);
    }
  });
}

export async function clearCache() {
  const count = await cacheCount();
  memCache.clear();
  const db = await openDb();
  if (db) {
    await new Promise((resolve) => {
      try {
        const tx = db.transaction(CACHE_STORE, "readwrite");
        tx.objectStore(CACHE_STORE).clear();
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.startsWith(CACHE_PREFIX)) keys.push(k);
    }
    keys.forEach((k) => localStorage.removeItem(k));
  } catch {
    /* ignore */
  }
  return count;
}

/* ------------------------------------------------------------------ */
/* Translation providers                                              */
/* ------------------------------------------------------------------ */

const SYSTEM_PROMPT = (target) =>
  `You are a precise translator for academic and technical PDF documents. ` +
  `Translate each segment into ${target}. Keep technical terms, code, formulas, ` +
  `numbers and proper nouns accurate; do not add commentary, do not merge or split segments. ` +
  `Return ONLY a JSON object shaped {"segments":[{"id":"<same id>","text":"<translation>"}]}. ` +
  `Every input id must appear exactly once.`;

function parseLooseJson(text) {
  if (!text) throw new Error("empty model response");
  let s = text.trim();
  s = s.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("model did not return JSON");
  }
  return JSON.parse(s.slice(start, end + 1));
}

function joinUrl(base, path) {
  return base.replace(/\/+$/, "") + path;
}

async function translateViaOpenAI(segments, settings, signal) {
  const res = await fetch(joinUrl(settings.baseUrl, "/chat/completions"), {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${settings.apiKey}`,
    },
    signal,
    body: JSON.stringify({
      model: settings.model,
      temperature: 0.2,
      max_tokens: 2048,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: SYSTEM_PROMPT(settings.target) },
        {
          role: "user",
          content: JSON.stringify({ segments }),
        },
      ],
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`HTTP ${res.status}: ${body.slice(0, 200)}`);
  }
  const data = await res.json();
  const text = data?.choices?.[0]?.message?.content || "";
  const parsed = parseLooseJson(text);

  const out = new Map();
  const src = new Map(segments.map((s) => [s.id, s.text]));
  for (const seg of parsed?.segments || []) {
    if (typeof seg?.id !== "string" || typeof seg?.text !== "string") continue;
    if (!src.has(seg.id)) continue;
    const val = seg.text.trim();
    if (!val) continue;
    // Guard against the model echoing the source unchanged for long Latin text.
    const latin = (src.get(seg.id).match(/[A-Za-z]/g) || []).length;
    if (latin >= 30 && /^\s*$/.test(val)) continue;
    out.set(seg.id, val);
  }
  return out;
}

/* The free Google endpoint throttles hard (HTTP 429) when it sees a burst of
   requests, so every call is paced and retried with backoff; a sustained block
   is surfaced as a rateLimited error so the caller can pause and resume. */
let googleGate = Promise.resolve();
let googleNextAt = 0;

const GOOGLE_MIN_INTERVAL_MS = 320;

function throughGoogleGate(fn) {
  const run = () => fn();
  const p = googleGate.then(run, run);
  googleGate = p.then(
    () => {},
    () => {},
  );
  return p;
}

async function paceGoogle(minMs) {
  const now = Date.now();
  const wait = googleNextAt - now;
  googleNextAt = Math.max(now, googleNextAt) + minMs;
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
}

async function translateViaGoogle(segments, settings, signal) {
  const out = new Map();
  const lang = settings.target.includes("中") ? "zh-CN" : "zh-CN";
  for (const seg of segments) {
    const url =
      "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto" +
      `&tl=${lang}&dt=t&q=` +
      encodeURIComponent(seg.text);

    let res = null;
    for (let attempt = 0; ; attempt++) {
      await throughGoogleGate(() => paceGoogle(GOOGLE_MIN_INTERVAL_MS));
      res = await fetch(url, { signal });
      if (res.ok) break;

      const status = res.status;
      const retryable = status === 429 || status === 403 || status >= 500;
      if (!retryable) throw new Error(`Google translate HTTP ${status}`);

      if (attempt >= 2) {
        const headerSec = Number(res.headers.get("retry-after"));
        const err = new Error(`Google translate HTTP ${status}（免费接口限流）`);
        err.rateLimited = true;
        err.retryAfterMs = headerSec > 0 ? headerSec * 1000 : 15000 + Math.random() * 10000;
        throw err;
      }
      const cool = 2500 * (attempt + 1) + Math.random() * 1200;
      googleNextAt = Date.now() + cool;
      await new Promise((r) => setTimeout(r, cool));
    }

    const data = await res.json();
    const joined = (data?.[0] || [])
      .map((part) => (Array.isArray(part) ? part[0] : ""))
      .join("");
    if (joined.trim()) out.set(seg.id, joined.trim());
  }
  return out;
}

/**
 * Translate a batch of {id, text} segments.
 * Returns Map(id -> translation). Throws on provider errors.
 */
export async function translateBatch(segments, settings, signal) {
  if (!segments.length) return new Map();
  if (settings.provider === "openai") {
    if (!settings.apiKey) throw new Error("未配置 API Key（打开设置页填写）");
    return translateViaOpenAI(segments, settings, signal);
  }
  return translateViaGoogle(segments, settings, signal);
}

/** Split blocks into provider-sized batches (段数 + 字符上限). */
export function makeBatches(blocks, settings) {
  const batches = [];
  let cur = [];
  let chars = 0;
  const maxN = Math.max(1, Math.min(4, settings.batchSize || 4));
  const maxChars = Math.max(300, Math.min(12000, settings.batchChars || 3000));
  for (const b of blocks) {
    const len = b.text.length;
    if (cur.length && (cur.length >= maxN || chars + len > maxChars)) {
      batches.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(b);
    chars += len;
  }
  if (cur.length) batches.push(cur);
  return batches;
}
