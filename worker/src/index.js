// Stateless IPO Allotment Checker Worker for IPO Tracker
// Supports MUFG Intime (Link Intime), KFin Technologies (KFintech), and Bigshare Services.
// Never logs or persists PANs or allotment results.

const JWKS_URL = "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
const BROWSER_UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// In-memory isolate caches (non-sensitive public data only: Google JWKS & registrar IPO lists)
let jwksCache = { keys: new Map(), expiresAt: 0 };
const ipoListCache = new Map(); // registrar -> { list, expiresAt }
const IPO_LIST_TTL_MS = 10 * 60 * 1000;

function corsHeaders(request, env) {
  const allowed = env.ALLOWED_ORIGIN || "https://arpitonai.github.io";
  const origin = request.headers.get("Origin");
  const h = { "Vary": "Origin" };
  if (origin === allowed) {
    h["Access-Control-Allow-Origin"] = allowed;
    h["Access-Control-Allow-Methods"] = "POST, OPTIONS";
    h["Access-Control-Allow-Headers"] = "Authorization, Content-Type";
    h["Access-Control-Max-Age"] = "86400";
  }
  return h;
}

function jsonResp(request, env, data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(request, env),
    },
  });
}

// ---- Firebase RS256 ID Token Verification ----
function b64UrlToBytes(str) {
  const pad = "=".repeat((4 - (str.length % 4)) % 4);
  const b64 = (str + pad).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function parseJsonPart(part) {
  return JSON.parse(new TextDecoder().decode(b64UrlToBytes(part)));
}

async function getFirebaseKey(kid) {
  const now = Date.now();
  if (now < jwksCache.expiresAt && jwksCache.keys.has(kid)) {
    return jwksCache.keys.get(kid);
  }
  const resp = await fetchWithTimeout(JWKS_URL);
  if (!resp.ok) throw new Error("Failed to fetch Firebase JWKS");
  const cc = resp.headers.get("Cache-Control") || "";
  const m = cc.match(/max-age=(\d+)/i);
  const maxAgeMs = m ? Math.min(Number(m[1]), 21600) * 1000 : 3600 * 1000;
  const body = await resp.json();
  const keys = new Map();
  for (const jwk of body.keys || []) {
    if (!jwk.kid) continue;
    const key = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"]
    );
    keys.set(jwk.kid, key);
  }
  jwksCache = { keys, expiresAt: now + maxAgeMs };
  return keys.get(kid) || null;
}

async function verifyFirebaseAuth(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const m = auth.match(/^Bearer\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/);
  if (!m) return { ok: false, status: 401, error: "Missing or malformed Authorization token" };

  const token = m[1];
  const [hPart, pPart, sPart] = token.split(".");
  let header, payload;
  try {
    header = parseJsonPart(hPart);
    payload = parseJsonPart(pPart);
  } catch {
    return { ok: false, status: 401, error: "Invalid token encoding" };
  }

  if (header.alg !== "RS256" || !header.kid) {
    return { ok: false, status: 401, error: "Unsupported token algorithm" };
  }

  const projectId = env.FIREBASE_PROJECT_ID || "ipo-tracker-arpit";
  const nowSec = Math.floor(Date.now() / 1000);
  if (
    payload.aud !== projectId ||
    payload.iss !== `https://securetoken.google.com/${projectId}` ||
    !payload.sub ||
    typeof payload.exp !== "number" ||
    payload.exp <= nowSec ||
    typeof payload.iat !== "number" ||
    payload.iat > nowSec + 300
  ) {
    return { ok: false, status: 401, error: "Token claims invalid or expired" };
  }

  const key = await getFirebaseKey(header.kid);
  if (!key) return { ok: false, status: 401, error: "Unknown signing key" };

  const sigValid = await crypto.subtle.verify(
    "RSASSA-PKCS1-v1_5",
    key,
    b64UrlToBytes(sPart),
    new TextEncoder().encode(`${hPart}.${pPart}`)
  );
  if (!sigValid) return { ok: false, status: 401, error: "Invalid token signature" };

  const allowedEmail = (env.ALLOWED_EMAIL || "arpit0491@gmail.com").toLowerCase();
  if (!payload.email_verified || String(payload.email || "").toLowerCase() !== allowedEmail) {
    return { ok: false, status: 403, error: "Account not authorized" };
  }
  return { ok: true, uid: payload.sub };
}

// ---- IPO Name Normalization & Matching ----
const STOP_WORDS = new Set([
  "limited", "ltd", "private", "pvt", "india", "indian", "public", "issue",
  "ipo", "sme", "the", "of", "and", "co", "company", "corp", "corporation",
  "industries", "industry", "enterprises", "enterprise", "solutions",
  "technologies", "technology", "services", "holdings", "holding", "group"
]);

function normTokens(str) {
  return String(str || "")
    .toLowerCase()
    .replace(/&/g, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

function coreTokens(str) {
  const t = normTokens(str);
  const core = t.filter(w => !STOP_WORDS.has(w));
  return core.length ? core : t;
}

function matchCompany(companies, ipoName, symbol) {
  if (!companies.length || (!ipoName && !symbol)) return null;
  const targetAll = normTokens(ipoName);
  const targetCore = coreTokens(ipoName);
  const targetStr = targetCore.join(" ");
  const sym = String(symbol || "").toLowerCase().replace(/[^a-z0-9]/g, "");

  let best = null;
  let bestScore = 0;
  let secondScore = 0;

  for (const c of companies) {
    const cAll = normTokens(c.name);
    const cCore = coreTokens(c.name);
    const cStr = cCore.join(" ");
    const cCompact = cAll.join("");

    let score = 0;
    if (targetStr && cStr === targetStr) {
      score = 100;
    } else if (targetCore.length && cCore.length) {
      const setC = new Set(cCore);
      const setT = new Set(targetCore);
      let overlap = 0;
      for (const w of setT) if (setC.has(w)) overlap++;
      const recall = overlap / setT.size;
      const precision = overlap / setC.size;
      if (overlap > 0) {
        score = Math.round((2 * recall * precision) / (recall + precision) * 90);
        // Bonus if first core token matches exactly
        if (targetCore[0] === cCore[0]) score += 8;
      }
      // Substring check on compact core
      const tComp = targetCore.join("");
      const cComp = cCore.join("");
      if (tComp.length >= 4 && (cComp.includes(tComp) || tComp.includes(cComp))) {
        score = Math.max(score, 80);
      }
    }
    if (sym.length >= 3 && cCompact.includes(sym)) {
      score = Math.max(score, 75);
    }

    if (score > bestScore) {
      secondScore = bestScore;
      bestScore = score;
      best = c;
    } else if (score > secondScore) {
      secondScore = score;
    }
  }

  // Require strong confidence and no close tie
  if (best && bestScore >= 65 && (bestScore >= 95 || bestScore - secondScore >= 10)) {
    return best;
  }
  return null;
}

// ---- XML / HTML Helpers ----
function decodeEntities(s) {
  return String(s || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'")
    .trim();
}

function xmlTag(block, tag) {
  const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
  return m ? decodeEntities(m[1]) : "";
}

// Decimal-safe share parsing: "150.00" -> 150 (never strip "." which would turn it into 15000).
export function parseShareCount(v) {
  // Returns a non-negative integer share count, 0 for blank/unparseable-as-number input (legacy
  // behaviour), or null when the value is a non-zero fractional share count (e.g. "150.25"),
  // which is invalid for IPO allotments and must be reported as an error, never rounded.
  // "150.00" and "150.0" are whole numbers and parse as 150.
  if (v === null || v === undefined) return 0;
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v < 0) return 0;
    return Number.isInteger(v) ? v : null;
  }
  const cleaned = String(v).trim().replace(/,/g, "").replace(/[^0-9.\-]/g, "");
  if (!cleaned || cleaned === "-" || cleaned === ".") return 0;
  if (!/^\d+(?:\.\d+)?$/.test(cleaned)) return 0;
  const [intPart, fracPart] = cleaned.split(".");
  if (fracPart !== undefined && !/^0*$/.test(fracPart)) return null;
  const value = Number.parseInt(intPart, 10);
  if (!Number.isSafeInteger(value) || value < 0) return 0;
  return value;
}

function toInt(v) {
  return parseShareCount(v);
}

const INVALID_SHARES_RESULT = { status: "error", shares: 0, error: "Registrar returned an invalid fractional share count" };

function hasInvalidShareCount(records) {
  return records.some(r => r.appliedShares === null || r.allottedShares === null);
}

const PAN_REDACT = /[A-Z]{5}\d{4}[A-Z]/gi;
export function redactSensitive(text) {
  return String(text ?? "").replace(PAN_REDACT, "[REDACTED-PAN]");
}

const UPSTREAM_TIMEOUT_MS = 18000;
async function fetchWithTimeout(url, init = {}, timeoutMs = UPSTREAM_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } catch (e) {
    if (e && (e.name === "AbortError" || e.name === "TimeoutError")) {
      throw new Error("Upstream request timed out after " + timeoutMs + "ms");
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

function pickRecord(records, expectedApplied) {
  if (!records.length) return null;
  if (records.length === 1) return records[0];
  if (expectedApplied > 0) {
    const exact = records.find(r => r.appliedShares === expectedApplied);
    if (exact) return exact;
  }
  // Prefer an allotted record, otherwise sum or first
  const allotted = records.find(r => r.allottedShares > 0);
  return allotted || records[0];
}

function classifyRecord(rec, allRecords) {
  if (!rec) return { status: "not_found", shares: 0, appliedShares: 0, records: [] };
  if (rec.allottedShares > 0) {
    return { status: "allotted", shares: rec.allottedShares, appliedShares: rec.appliedShares, records: allRecords };
  }
  if (rec.appliedShares > 0) {
    return { status: "not_allotted", shares: 0, appliedShares: rec.appliedShares, records: allRecords };
  }
  return { status: "not_found", shares: 0, appliedShares: 0, records: allRecords };
}

// ---- Adapter 1: MUFG Intime (Link Intime) ----
async function mufgList() {
  const resp = await fetchWithTimeout("https://in.mpms.mufg.com/Initial_Offer/IPO.aspx/GetDetails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "User-Agent": BROWSER_UA,
      "Origin": "https://in.mpms.mufg.com",
      "Referer": "https://in.mpms.mufg.com/Initial_Offer/public-issues.html",
    },
    body: "{}",
  });
  if (!resp.ok) throw new Error(`MUFG list HTTP ${resp.status}`);
  const data = await resp.json();
  const xml = String(data?.d || "");
  const list = [];
  for (const m of xml.matchAll(/<Table\b[^>]*>([\s\S]*?)<\/Table>/gi)) {
    const id = xmlTag(m[1], "company_id");
    const name = xmlTag(m[1], "companyname");
    if (id && name) list.push({ id, name });
  }
  return list;
}

async function mufgCheck(companyId, pan, expectedApplied) {
  const resp = await fetchWithTimeout("https://in.mpms.mufg.com/Initial_Offer/IPO.aspx/SearchOnPan", {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "User-Agent": BROWSER_UA,
      "Origin": "https://in.mpms.mufg.com",
      "Referer": "https://in.mpms.mufg.com/Initial_Offer/public-issues.html",
    },
    body: JSON.stringify({ clientid: String(companyId), PAN: pan, IFSC: "", CHKVAL: "1", token: "" }),
  });
  if (resp.status === 429 || resp.status === 503) {
    return { status: "rate_limited", shares: 0, error: `HTTP ${resp.status}` };
  }
  if (!resp.ok) {
    return { status: "error", shares: 0, error: `HTTP ${resp.status}` };
  }
  const data = await resp.json();
  const xml = String(data?.d || "");
  const tables = [...xml.matchAll(/<Table\b[^>]*>([\s\S]*?)<\/Table>/gi)];
  if (!tables.length) {
    return { status: "not_found", shares: 0, appliedShares: 0, records: [] };
  }
  const records = tables.map(t => ({
    appliedShares: toInt(xmlTag(t[1], "SHARES")),
    allottedShares: toInt(xmlTag(t[1], "ALLOT")),
  }));
  if (hasInvalidShareCount(records)) return INVALID_SHARES_RESULT;
  return classifyRecord(pickRecord(records, expectedApplied), records);
}

// ---- Adapter 2: KFin Technologies (KFintech) ----
async function kfintechList() {
  const htmlResp = await fetchWithTimeout("https://ipostatus.kfintech.com/", {
    headers: { "User-Agent": BROWSER_UA },
  });
  if (!htmlResp.ok) throw new Error(`KFintech page HTTP ${htmlResp.status}`);
  const html = await htmlResp.text();
  const sm = html.match(/<script[^>]+src=["']([^"']*static\/js\/main\.[^"']+\.js)["']/i);
  if (!sm) throw new Error("KFintech main bundle not found");
  const jsUrl = new URL(sm[1], "https://ipostatus.kfintech.com/").toString();
  const jsResp = await fetchWithTimeout(jsUrl, { headers: { "User-Agent": BROWSER_UA } });
  if (!jsResp.ok) throw new Error(`KFintech bundle HTTP ${jsResp.status}`);
  const js = await jsResp.text();

  const jm = js.match(/JSON\.parse\('(\[\{[^']*clientId[^']*\}\])'\)/);
  if (!jm) throw new Error("KFintech IPO list not found in bundle");
  const raw = JSON.parse(jm[1]);
  return raw
    .filter(x => x && x.clientId && x.name)
    .map(x => ({ id: String(x.clientId), name: String(x.name).trim() }));
}

async function kfintechCheck(companyId, pan, expectedApplied) {
  const resp = await fetchWithTimeout("https://0uz601ms56.execute-api.ap-south-1.amazonaws.com/prod/api/query?type=pan", {
    method: "GET",
    headers: {
      "reqparam": pan,
      "client_id": String(companyId),
      "User-Agent": BROWSER_UA,
      "Origin": "https://ipostatus.kfintech.com",
      "Referer": "https://ipostatus.kfintech.com/",
      "Accept": "application/json, text/plain, */*",
    },
  });
  if (resp.status === 404) {
    return { status: "not_found", shares: 0, appliedShares: 0, records: [] };
  }
  if (resp.status === 429 || resp.status === 503) {
    return { status: "rate_limited", shares: 0, error: `HTTP ${resp.status}` };
  }
  const text = await resp.text();
  if (!resp.ok) {
    if (/not\s*found/i.test(text)) {
      return { status: "not_found", shares: 0, appliedShares: 0, records: [] };
    }
    return { status: "error", shares: 0, error: `HTTP ${resp.status}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    if (/not\s*found/i.test(text)) {
      return { status: "not_found", shares: 0, appliedShares: 0, records: [] };
    }
    return { status: "error", shares: 0, error: "Invalid JSON from KFintech" };
  }

  // Handle wrapper objects or arrays
  const rows = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.data)
      ? parsed.data
      : parsed && (parsed.All_Shares !== undefined || parsed.App_Shares !== undefined)
        ? [parsed]
        : [];

  if (!rows.length) {
    return { status: "not_found", shares: 0, appliedShares: 0, records: [] };
  }
  const records = rows.map(r => ({
    appliedShares: toInt(r.App_Shares ?? r.app_shares ?? r.APPLIED),
    allottedShares: toInt(r.All_Shares ?? r.all_shares ?? r.ALLOTED ?? r.ALLOT),
  }));
  if (hasInvalidShareCount(records)) return INVALID_SHARES_RESULT;
  return classifyRecord(pickRecord(records, expectedApplied), records);
}

// ---- Adapter 3: Bigshare Services ----
async function bigshareList() {
  const resp = await fetchWithTimeout("https://ipo.bigshareonline.com/IPO_Status.html", {
    headers: {
      "User-Agent": BROWSER_UA,
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
    },
  });
  if (!resp.ok) throw new Error(`Bigshare page HTTP ${resp.status}`);
  const html = (await resp.text()).replace(/<!--[\s\S]*?-->/g, "");
  const sm = html.match(/<select[^>]*id=["']?ddlCompany["']?[^>]*>([\s\S]*?)<\/select>/i);
  if (!sm) throw new Error("Bigshare company dropdown not found");
  const list = [];
  for (const m of sm[1].matchAll(/<option[^>]*value=["']([^"']+)["'][^>]*>([\s\S]*?)<\/option>/gi)) {
    const id = decodeEntities(m[1]);
    const name = decodeEntities(m[2].replace(/<[^>]+>/g, ""));
    if (id && id !== "0" && name && !/^--/.test(name)) {
      list.push({ id, name });
    }
  }
  return list;
}

async function bigshareCheck(companyId, pan, expectedApplied) {
  const resp = await fetchWithTimeout("https://ipo.bigshareonline.com/Data.aspx/FetchIpodetails", {
    method: "POST",
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "User-Agent": BROWSER_UA,
      "Origin": "https://ipo.bigshareonline.com",
      "Referer": "https://ipo.bigshareonline.com/IPO_Status.html",
      "Accept": "application/json, text/javascript, */*; q=0.01",
      "X-Requested-With": "XMLHttpRequest",
    },
    body: JSON.stringify({
      Applicationno: "",
      Company: String(companyId),
      SelectionType: "PN",
      PanNo: pan,
      txtcsdl: "",
      txtDPID: "",
      txtClId: "",
      ddlType: "",
      lang: "en",
    }),
  });
  if (resp.status === 429 || resp.status === 503) {
    return { status: "rate_limited", shares: 0, error: `HTTP ${resp.status}` };
  }
  if (!resp.ok) {
    return { status: "error", shares: 0, error: `HTTP ${resp.status}` };
  }
  const body = await resp.json();
  const comp = body?.d;
  if (!comp) return { status: "error", shares: 0, error: "Empty response from Bigshare" };

  const st = String(comp.Status || "").toUpperCase();
  if (st === "RATELIMIT" || st === "WARMING") {
    return { status: "rate_limited", shares: 0, error: redactSensitive(comp.Message || st) };
  }
  if (st === "NOTFOUND") {
    return { status: "not_found", shares: 0, appliedShares: 0, records: [] };
  }
  if (st && st !== "OK") {
    return { status: "error", shares: 0, error: redactSensitive(comp.Message || st) };
  }

  let records = [];
  if (Array.isArray(comp.Records) && comp.Records.length) {
    records = comp.Records.map(r => ({
      appliedShares: toInt(r.APPLIED ?? r.Applied),
      allottedShares: toInt(r.ALLOTED ?? r.Alloted ?? r.ALLOTTED),
    }));
  } else if (comp.APPLIED !== undefined || comp.ALLOTED !== undefined) {
    records = [{
      appliedShares: toInt(comp.APPLIED),
      allottedShares: toInt(comp.ALLOTED),
    }];
  }
  if (hasInvalidShareCount(records)) return INVALID_SHARES_RESULT;
  return classifyRecord(pickRecord(records, expectedApplied), records);
}

// ---- Registrar Registry ----
const REGISTRARS = {
  mufg: { list: mufgList, check: mufgCheck, sequential: false },
  kfintech: { list: kfintechList, check: kfintechCheck, sequential: false },
  bigshare: { list: bigshareList, check: bigshareCheck, sequential: true },
};

async function getCompanies(registrar, forceRefresh = false) {
  const now = Date.now();
  const cached = ipoListCache.get(registrar);
  if (!forceRefresh && cached && now < cached.expiresAt) {
    return cached.list;
  }
  const list = await REGISTRARS[registrar].list();
  ipoListCache.set(registrar, { list, expiresAt: now + IPO_LIST_TTL_MS });
  return list;
}

const PAN_RE = /^[A-Z]{5}[0-9]{4}[A-Z]$/;

export default {
  async fetch(request, env) {
    const allowed = env.ALLOWED_ORIGIN || "https://arpitonai.github.io";
    const origin = request.headers.get("Origin");

    if (request.method === "OPTIONS") {
      if (origin && origin !== allowed) {
        return new Response(null, { status: 403, headers: { "Vary": "Origin" } });
      }
      return new Response(null, { status: 204, headers: corsHeaders(request, env) });
    }

    if (origin && origin !== allowed) {
      return new Response(JSON.stringify({ error: "Origin not allowed" }), {
        status: 403,
        headers: { "Content-Type": "application/json", "Vary": "Origin" },
      });
    }

    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") {
      return jsonResp(request, env, { ok: true });
    }

    if (request.method !== "POST") {
      return jsonResp(request, env, { error: "Method not allowed" }, 405);
    }

    const auth = await verifyFirebaseAuth(request, env);
    if (!auth.ok) {
      return jsonResp(request, env, { error: auth.error }, auth.status);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResp(request, env, { error: "Invalid JSON body" }, 400);
    }

    const registrar = String(body?.registrar || "").toLowerCase();
    const adapter = REGISTRARS[registrar];
    if (!adapter) {
      return jsonResp(request, env, { error: "Unsupported registrar. Use mufg, kfintech, or bigshare." }, 400);
    }

    if (url.pathname === "/api/ipos" || url.pathname === "/ipos") {
      try {
        const availableCompanies = await getCompanies(registrar, !!body.refresh);
        const matchedCompany = matchCompany(availableCompanies, body.ipoName, body.symbol);
        return jsonResp(request, env, { registrar, matchedCompany, availableCompanies });
      } catch (e) {
        return jsonResp(request, env, { error: redactSensitive(e?.message || "Failed to fetch registrar IPO list") }, 502);
      }
    }

    if (url.pathname === "/api/check" || url.pathname === "/check") {
      const items = Array.isArray(body.items) ? body.items : [];
      if (items.length > 10) {
        return jsonResp(request, env, { error: "Max 10 items per batch" }, 400);
      }

      let availableCompanies = [];
      let matchedCompany = null;
      let companyId = body.companyId ? String(body.companyId).trim() : "";

      if (companyId) {
        // Still try to label it if cached, otherwise return id as name
        const cached = ipoListCache.get(registrar)?.list || [];
        matchedCompany = cached.find(c => c.id === companyId) || { id: companyId, name: body.companyName || companyId };
      } else {
        try {
          availableCompanies = await getCompanies(registrar, !!body.refresh);
          matchedCompany = matchCompany(availableCompanies, body.ipoName, body.symbol);
          if (!matchedCompany) {
            return jsonResp(request, env, {
              registrar,
              matchedCompany: null,
              availableCompanies,
              results: [],
            });
          }
          companyId = matchedCompany.id;
        } catch (e) {
          return jsonResp(request, env, { error: redactSensitive(e?.message || "Failed to fetch registrar IPO list") }, 502);
        }
      }

      const runOne = async (it) => {
        const acctId = String(it?.acctId || "");
        const appId = it?.appId ? String(it.appId) : undefined;
        const pan = String(it?.pan || "").trim().toUpperCase();
        const expectedApplied = toInt(it?.appliedShares);
        if (!PAN_RE.test(pan)) {
          return { acctId, ...(appId ? { appId } : {}), status: "error", shares: 0, error: "Invalid PAN format" };
        }
        try {
          const res = await adapter.check(companyId, pan, expectedApplied);
          return { acctId, ...(appId ? { appId } : {}), ...res };
        } catch (e) {
          return { acctId, ...(appId ? { appId } : {}), status: "error", shares: 0, error: redactSensitive(e?.message || "Lookup failed") };
        }
      };

      let results;
      if (adapter.sequential) {
        results = [];
        for (const it of items) {
          results.push(await runOne(it));
        }
      } else {
        results = await Promise.all(items.map(runOne));
      }

      return jsonResp(request, env, {
        registrar,
        matchedCompany,
        availableCompanies,
        results,
      });
    }

    return jsonResp(request, env, { error: "Not found" }, 404);
  },
};
