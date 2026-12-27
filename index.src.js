const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { URL, URLSearchParams } = require("url");

const PORT = Number(process.env.PORT || 3000);
const DISCORD_API_BASE = "https://discord.com/api/v10";
const DISCORD_GATEWAY_URL = "wss://gateway.discord.gg/?v=10&encoding=json";
const DEFAULT_CLIENT_ID = "1562080654282199121";
const DISCORD_INVITE_URL = `https://discord.com/oauth2/authorize?client_id=${DEFAULT_CLIENT_ID}&permissions=8&scope=bot%20applications.commands`;

// IMPORTANT (deployment, not a code bug): DATA_DIR used to always be
// __dirname + "/data" -- a folder INSIDE the deployed app directory. On
// Render (and most container hosts) that directory is part of the build and
// is thrown away and rebuilt fresh on every deploy/restart UNLESS a
// persistent Disk is explicitly attached and mounted there. Every redeploy
// during this session likely wiped scripts/keys/whitelist/plan/HWID locks
// back to empty, which looks exactly like a dozen unrelated bugs (plan
// reverting to Free, script count going to 0, HWID "resetting" itself,
// autocomplete suddenly empty) but was actually just data loss on deploy.
// DATA_DIR is now overridable via env so it can point at a Render Disk
// mount path (e.g. DATA_DIR=/var/data) that survives deploys; see the
// startup log below for whether persistence is actually durable right now.
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, "data");
const STATE_FILE = path.join(DATA_DIR, "arx_auth_state.json");
const BACKUP_STATE_FILE = path.join(DATA_DIR, "arx_auth_state.backup.json");

// Free alternative to a paid Render Disk: Upstash Redis free tier (REST API,
// no SDK needed since this runs on Node's built-in fetch). Set these two env
// vars on Render (from your Upstash database's REST API section) and state
// survives redeploys even with zero Disk. If they are unset, this is fully
// inert: no network calls, behavior is identical to before.
const UPSTASH_URL = String(process.env.UPSTASH_REDIS_REST_URL || "").trim().replace(/\/$/, "");
const UPSTASH_TOKEN = String(process.env.UPSTASH_REDIS_REST_TOKEN || "").trim();
const STATE_SCHEMA_VERSION = "v12-clean-1";
const UPSTASH_STATE_KEY = "sado_protect_state_v2";
const remoteStateConfigured = () => Boolean(UPSTASH_URL && UPSTASH_TOKEN);

const fetchRemoteState = async () => {
  if (!remoteStateConfigured()) return null;
  try {
    const res = await fetch(`${UPSTASH_URL}/get/${UPSTASH_STATE_KEY}`, {
      headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` }
    });
    if (!res.ok) return null;
    const json = await res.json();
    if (!json || typeof json.result !== "string") return null;
    const parsed = JSON.parse(json.result);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (_err) {
    return null;
  }
};

let _remotePushTimer = null;
const pushRemoteStateAsync = (stateSnapshot) => {
  if (!remoteStateConfigured()) return;
  clearTimeout(_remotePushTimer);
  _remotePushTimer = setTimeout(() => {
    const serialized = JSON.stringify(stateSnapshot);
    fetch(`${UPSTASH_URL}/set/${UPSTASH_STATE_KEY}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${UPSTASH_TOKEN}`,
        "Content-Type": "text/plain"
      },
      body: serialized
    }).catch((_err) => {});
  }, 1500);
};

const logDataDirPersistenceWarning = () => {
  const usingDefault = !process.env.DATA_DIR;
  console.log(`[data-dir] using: ${DATA_DIR}`);
  if (usingDefault) {
    console.error(
      "[data-dir] WARNING: DATA_DIR env var is not set, so data is stored inside the " +
        "app's own build folder. On Render this folder is WIPED on every deploy/restart " +
        "unless a persistent Disk is mounted there. To fix permanently: Render dashboard -> " +
        "this service -> Disks -> Add Disk -> Mount Path e.g. /var/data -> then add an " +
        "Environment Variable DATA_DIR=/var/data and redeploy. Until that is done, every " +
        "deploy will reset scripts, keys, whitelist, plan and HWID locks back to empty."
    );
  }
};

const sanitizeText = (val, fallback = "") => {
  if (val === undefined || val === null) return fallback;
  const s = String(val).trim();
  return s.length > 0 ? s : fallback;
};

const sanitizeSnowflakeId = (val) => {
  const s = String(val || "").trim();
  return /^\d{15,22}$/.test(s) ? s : "";
};

const PLAN_CONFIGS = {
  free: {
    id: "free",
    name: "Free",
    priceLabel: "Free",
    scriptLimit: 1
  },
  premium_1: {
    id: "premium_1",
    name: "Pro (1$)",
    priceLabel: "1$",
    scriptLimit: 5
  },
  premium_2: {
    id: "premium_2",
    name: "Premium (2$)",
    priceLabel: "2$",
    scriptLimit: null
  }
};

const normalizePlanId = (rawPlanId) => {
  const k = String(rawPlanId || "").trim().toLowerCase();
  if (k === "premium_1" || k === "pro") return "premium_1";
  if (k === "premium_2" || k === "premium") return "premium_2";
  return "free";
};

const getPlanMeta = (planId) => {
  return PLAN_CONFIGS[normalizePlanId(planId)] || PLAN_CONFIGS.free;
};

const normalizeButtonStyle = (rawStyle) => {
  const n = Number(rawStyle);
  return [1, 2, 3, 4].includes(n) ? n : 1;
};

const DEFAULT_PANEL_DESIGN = {
  title: "SADO PROTECT • License & Script Panel",
  description:
    "Use the buttons below to redeem your license key, reset your HWID, or retrieve your protected script.",
  color: 3899382,
  footerText: "SADO PROTECT • Premium Security System",
  imageUrl: "",
  buttons: [
    { id: "btn_redeem_key", label: "Redeem Key", style: 1, emoji: "🔑" },
    { id: "btn_get_script", label: "Get Script", style: 3, emoji: "📜" },
    { id: "btn_reset_hwid", label: "Reset HWID", style: 4, emoji: "⚙️" },
    { id: "btn_stats", label: "My Stats", style: 2, emoji: "📊" }
  ]
};

const normalizePanelDesign = (rawDesign) => {
  const src = rawDesign && typeof rawDesign === "object" ? rawDesign : {};
  const rawButtons =
    Array.isArray(src.buttons) && src.buttons.length > 0
      ? src.buttons
      : DEFAULT_PANEL_DESIGN.buttons;
  const buttons = rawButtons.slice(0, 10).map((b, idx) => ({
    id: sanitizeText(b && b.id, `btn_${idx + 1}`),
    label: sanitizeText(b && b.label, `Button ${idx + 1}`).slice(0, 80),
    style: normalizeButtonStyle(b && b.style),
    emoji: sanitizeText(b && b.emoji, "").slice(0, 16)
  }));
  const parsedColor = Number(src.color);
  return {
    title: sanitizeText(src.title, DEFAULT_PANEL_DESIGN.title).slice(0, 256),
    description: sanitizeText(src.description, DEFAULT_PANEL_DESIGN.description).slice(0, 4000),
    color:
      Number.isFinite(parsedColor) && parsedColor >= 0 && parsedColor <= 0xffffff
        ? Math.floor(parsedColor)
        : DEFAULT_PANEL_DESIGN.color,
    footerText: sanitizeText(src.footerText, DEFAULT_PANEL_DESIGN.footerText).slice(0, 2048),
    imageUrl: sanitizeText(src.imageUrl, ""),
    buttons
  };
};

const DEFAULT_FREE_MODE = {
  enabled: false,
  scriptId: "",
  durationPreset: "1h",
  durationLabel: "1 Hour",
  expiresAt: "",
  enabledBy: "",
  updatedAt: ""
};

const normalizeFreeModeState = (rawFm) => {
  const src = rawFm && typeof rawFm === "object" ? rawFm : {};
  let enabled = Boolean(src.enabled);
  const expiresAt = sanitizeText(src.expiresAt, "");
  if (enabled && expiresAt) {
    const expMs = Date.parse(expiresAt);
    if (Number.isFinite(expMs) && expMs <= Date.now()) {
      enabled = false;
    }
  }
  return {
    enabled,
    scriptId: sanitizeText(src.scriptId, ""),
    durationPreset: sanitizeText(src.durationPreset, "1h"),
    durationLabel: sanitizeText(src.durationLabel, "1 Hour"),
    expiresAt: enabled ? expiresAt : "",
    enabledBy: sanitizeText(src.enabledBy, ""),
    updatedAt: sanitizeText(src.updatedAt, "")
  };
};

const isFreeModeActiveForScript = (fmObj, targetScriptId = "") => {
  const fm = normalizeFreeModeState(fmObj);
  if (!fm.enabled) return false;
  if (!fm.scriptId || !targetScriptId) return true;
  return String(fm.scriptId) === String(targetScriptId);
};

const formatFreeModeRemaining = (fmObj) => {
  const fm = normalizeFreeModeState(fmObj);
  if (!fm.enabled) return "Inactive";
  if (!fm.expiresAt) return "Active";
  const expMs = Date.parse(fm.expiresAt);
  if (!Number.isFinite(expMs)) return fm.durationLabel || "Active";
  const diff = expMs - Date.now();
  if (diff <= 0) return "Expired";
  const mins = Math.ceil(diff / 60000);
  if (mins < 60) return `${mins} min(s) left`;
  const hrs = Math.ceil(diff / 3600000);
  if (hrs < 48) return `${hrs} hour(s) left`;
  const days = Math.ceil(diff / 86400000);
  return `${days} day(s) left`;
};

// SADO PROTECT Metatable + Base85 + bit32/buffer Obfuscation Engine (Speed Protect style)
const BASE85_BASE_ALPHABET =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+,-./:;<=>?@^_~";
if (BASE85_BASE_ALPHABET.length !== 85) {
  throw new Error("BASE85 alphabet length mismatch: " + BASE85_BASE_ALPHABET.length);
}
if (new Set(BASE85_BASE_ALPHABET).size !== 85) {
  throw new Error("BASE85 alphabet has duplicate chars");
}
if (/[\[\]\\'"\s]/.test(BASE85_BASE_ALPHABET)) {
  throw new Error("BASE85 alphabet contains unsafe char");
}

const VALID_OBF_PRESETS = ["Low", "Medium", "Maximum"];

const normalizeObfPreset = (raw) => {
  const s = String(raw || "").trim();
  if (s === "Low" || s === "Light") return "Low";
  if (s === "Medium" || s === "Strong") return "Medium";
  if (s === "Maximum" || s === "Extreme" || s === "Ultra") return "Maximum";
  return "Maximum";
};

const buildSadoProtectLayer = (
  sourceLuaText,
  safeKeyEsc,
  reportBaseUrl = "",
  uid = "",
  gid = "",
  presetLevel = "Maximum",
  isOuterLayer = false,
  compactEnvelope = false
) => {
  const usedNames = new Set([
    "a", "u", "z", "n", "i", "k", "t", "o", "r", "p", "x", "y", "s", "b", "d", "q",
    "st", "ok", "fn", "_G",
    "_i", "_j", "_p", "_v", "_c0", "_c1", "_c2", "_c3", "_c4",
    "_b0", "_b1", "_b2", "_b3", "_rl", "_ol", "_bf", "_r8",
    "_kl", "_bl", "_o", "_cs", "_pv", "_pg", "_e", "_n", "_sh",
    "_m2", "_c", "_m", "_pk", "_kb", "_br", "_r", "_cc", "_og",
    "_up", "_q", "_bx", "_okb", "_okd", "_tj", "_tp",
    "if", "in", "or", "do", "to", "by", "of"
  ]);
  const reserved = new Set([
    "and", "break", "do", "else", "elseif", "end", "false", "for", "function",
    "goto", "if", "in", "local", "nil", "not", "or", "repeat", "return",
    "then", "true", "until", "while", "self"
  ]);
  const genId = (minLen = 2, maxLen = 3) => {
    const first = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
    const rest = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_";
    for (let attempt = 0; attempt < 200; attempt++) {
      const len = minLen + (crypto.randomBytes(1)[0] % (maxLen - minLen + 1));
      let s = first[crypto.randomBytes(1)[0] % first.length];
      for (let i = 1; i < len; i++) {
        s += rest[crypto.randomBytes(1)[0] % rest.length];
      }
      if (!usedNames.has(s) && !reserved.has(s) && s !== "_") {
        usedNames.add(s);
        return s;
      }
    }
    const fb = `_s${crypto.randomBytes(4).toString("hex")}`;
    usedNames.add(fb);
    return fb;
  };

  const usedKeys = new Set();
  const genKey = (max = 250) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const k = (crypto.randomBytes(2).readUInt16BE(0) % max) + 1;
      if (!usedKeys.has(k)) {
        usedKeys.add(k);
        return k;
      }
    }
    let k = 1;
    while (usedKeys.has(k)) k++;
    usedKeys.add(k);
    return k;
  };

  const obfNum = (n) => {
    if (compactEnvelope) return String(n);
    const r = (crypto.randomBytes(2).readUInt16BE(0) % 700) + 53;
    const mode = crypto.randomBytes(1)[0] % 4;
    if (mode === 0) return `(${n + r}-${r})`;
    if (mode === 1) return `(${n - r}+${r})`;
    if (mode === 2) {
      const q = Math.floor(n / 2);
      return `(${q}*2+${n - q * 2})`;
    }
    return `((${n + r}+${r})-${r * 2})`;
  };

  // Per-build shuffled 85-char alphabet for z=[[...]]
  const alphaArr = BASE85_BASE_ALPHABET.split("");
  for (let i = alphaArr.length - 1; i > 0; i--) {
    const j = crypto.randomBytes(2).readUInt16BE(0) % (i + 1);
    const t = alphaArr[i];
    alphaArr[i] = alphaArr[j];
    alphaArr[j] = t;
  }
  const b85Alphabet = alphaArr.join("");

  const encodeBase85 = (bytes) => {
    let out = "";
    const len = bytes.length;
    for (let i = 0; i < len; i += 4) {
      const b0 = bytes[i] || 0;
      const b1 = i + 1 < len ? bytes[i + 1] : 0;
      const b2 = i + 2 < len ? bytes[i + 2] : 0;
      const b3 = i + 3 < len ? bytes[i + 3] : 0;
      let val = b0 * 16777216 + b1 * 65536 + b2 * 256 + b3;
      const d4 = val % 85; val = Math.floor(val / 85);
      const d3 = val % 85; val = Math.floor(val / 85);
      const d2 = val % 85; val = Math.floor(val / 85);
      const d1 = val % 85; val = Math.floor(val / 85);
      const d0 = val % 85;
      out += alphaArr[d0] + alphaArr[d1] + alphaArr[d2] + alphaArr[d3] + alphaArr[d4];
    }
    return out;
  };

  const genDecoyChars = (count) => {
    let s = "";
    for (let i = 0; i < count; i++) {
      s += alphaArr[crypto.randomBytes(1)[0] % 85];
    }
    return s;
  };

  // Watermark tied to uid+gid
  const wmSource = `${uid}:${gid}:SADO_PROTECT_SP`;
  const wmHash = crypto.createHash("sha256").update(wmSource).digest("hex");
  const wmA = parseInt(wmHash.slice(0, 4), 16);
  const wmB = parseInt(wmHash.slice(4, 8), 16);
  const wmC = parseInt(wmHash.slice(8, 12), 16);

  // Dual independent polymorphic 256-byte S-Boxes
  const genSbox = () => {
    const box = Array.from({ length: 256 }, (_, idx) => idx);
    for (let i = 255; i > 0; i--) {
      const j = crypto.randomBytes(2).readUInt16BE(0) % (i + 1);
      const tmp = box[i];
      box[i] = box[j];
      box[j] = tmp;
    }
    return box;
  };
  const sbox1 = genSbox();
  const sbox2 = genSbox();

  const keyLen = presetLevel === "Low" ? 16 : presetLevel === "Maximum" ? 64 : 32;
  const genKeyTable = () => Array.from({ length: keyLen }, () => crypto.randomBytes(1)[0]);
  const K1 = genKeyTable();
  const K2 = genKeyTable();
  const K3 = genKeyTable();
  const combinedKeyByte = (i) =>
    (((K1[i % keyLen] + K2[i % keyLen]) % 256) ^ K3[i % keyLen]) & 255;

  const saltA = (crypto.randomBytes(1)[0] % 211) + 17;
  const saltB = (crypto.randomBytes(1)[0] % 29) + 5;
  const saltC = (crypto.randomBytes(1)[0] % 37) + 11;
  const saltD = (crypto.randomBytes(1)[0] % 199) + 23;
  const rotSeed = (crypto.randomBytes(1)[0] % 7) + 1;
  const prngSeed = (crypto.randomBytes(4).readUInt32BE(0) % 2147483000) + 123;
  const iv = crypto.randomBytes(1)[0];
  const rol8 = (x, s) => (((x << s) | (x >>> (8 - s))) & 255);

  const cleanSourceText = String(sourceLuaText || "").replace(/^\uFEFF/, "");
  const rawBuf = Buffer.from(cleanSourceText, "utf8");
  const origLen = rawBuf.length;
  const encBytes = new Array(origLen);
  let checksum = 0;
  let prng = prngSeed;
  let prev = iv;

  for (let i = 0; i < origLen; i++) {
    prng = (prng * 48271) % 2147483647;
    const pk = prng % 256;
    const kByte = combinedKeyByte(i);
    const rolling = (i * saltB + saltA) & 255;
    const branch = i % 4;
    let mixed;
    if (branch === 0) {
      mixed = rawBuf[i] ^ kByte ^ rolling ^ pk;
    } else if (branch === 1) {
      mixed = ((rawBuf[i] + kByte) % 256) ^ rolling ^ pk;
    } else if (branch === 2) {
      mixed = (((rawBuf[i] ^ kByte) + rolling) % 256) ^ pk;
    } else {
      mixed = rawBuf[i] ^ ((kByte + rolling + pk) % 256);
    }
    mixed = (mixed ^ prev) & 255;
    const p1 = sbox1[mixed];
    prev = p1;
    const sh = ((i + rotSeed) % 7) + 1;
    const m2 = (i * saltC + saltD) & 255;
    const finalByte = sbox2[(rol8(p1, sh) ^ m2) & 255];
    encBytes[i] = finalByte;
    checksum = (checksum + finalByte * ((i % 251) + 1)) % 1000000007;
  }

  const canary = (checksum ^ wmA ^ wmB ^ wmC) % 2147483647;

  // Encode with Base85 + optional random decoy prefix & suffix noise
  const realB85 = encodeBase85(encBytes);
  const decoyPrefixLen = presetLevel === "Low" ? 0 : presetLevel === "Medium" ? 32 : (compactEnvelope ? 24 : 80);
  const decoySuffixLen = presetLevel === "Low" ? 0 : presetLevel === "Medium" ? 28 : (compactEnvelope ? 20 : 72);
  const payloadBlob = genDecoyChars(decoyPrefixLen) + realB85 + genDecoyChars(decoySuffixLen);
  const sliceStart = decoyPrefixLen + 1; // 1-based Lua index
  const sliceEnd = decoyPrefixLen + realB85.length;

  // Randomize numeric keys for Speed Protect–style metatable dispatch table
  const kBxor = genKey(250);
  const kBand = genKey(250);
  const kBor = genKey(250);
  const kBnot = genKey(250);
  const kLsh = genKey(250);
  const kRsh = genKey(250);
  const kLrot = genKey(250);
  const kRrot = genKey(250);
  const kExt = genKey(250);
  const kRep = genKey(250);
  const kBtest = genKey(250);
  const kBswap = genKey(250);
  const kClz = genKey(250);
  const kCrz = genKey(250);
  const kArsh = genKey(250);
  const kPack = genKey(250);
  const kCreate = genKey(250);
  const kType = genKey(250);
  const kSub = genKey(250);
  const kTostr = genKey(250);
  const kAssert = genKey(250);
  const kBufFrom = genKey(250);
  const kBufRead8 = genKey(250);
  const kBufWrite8 = genKey(250);
  const kBufRead32 = genKey(250);
  const kBufCreate = genKey(250);
  const kBufLen = genKey(250);

  // Encrypted string decoder helpers (eu & Oe style)
  const fnStr = genId(2, 2);
  const fnStr2 = genId(2, 2);
  const vSelf = genId(2, 2);
  const vXor = genId(2, 2);
  const vRor = genId(2, 2);
  const vMod = genId(2, 2);
  const vSb = genId(2, 2);
  const vSc = genId(2, 2);
  const vMf = genId(2, 2);
  const vTc = genId(2, 2);
  const vTcr = genId(2, 2);
  const vAlp = genId(2, 2);
  const vMap = genId(2, 2);
  const vRaw = genId(2, 2);
  const vBuf = genId(2, 2);
  const vHasBuf = genId(2, 2);
  const vS1 = genId(2, 2);
  const vS2 = genId(2, 2);
  const vI1 = genId(2, 2);
  const vI2 = genId(2, 2);
  const vK1 = genId(2, 2);
  const vK2 = genId(2, 2);
  const vK3 = genId(2, 2);
  const vCs = genId(2, 2);
  const vPv = genId(2, 2);
  const vPg = genId(2, 2);
  const vOut = genId(2, 2);
  const vLs = genId(2, 2);
  const vFn = genId(2, 2);
  const vErr = genId(2, 2);
  const vGenv = genId(2, 2);
  const vArgs = genId(2, 2);
  const vOk = genId(2, 2);
  const vRes = genId(2, 2);
  const vW = genId(2, 2);
  const vSt = genId(2, 2);
  const vOp = genId(2, 2);

  const encStr = (str) => {
    const k = (crypto.randomBytes(1)[0] % 187) + 33;
    const st = (crypto.randomBytes(1)[0] % 29) + 7;
    const buf = Buffer.from(String(str), "utf8");
    const arr = new Array(buf.length);
    for (let i = 0; i < buf.length; i++) {
      arr[i] = (buf[i] ^ ((k + i * st) & 255)) & 255;
    }
    const helper = (crypto.randomBytes(1)[0] & 1) === 0 ? fnStr : fnStr2;
    return `${helper}(${k},${st},${arr.join(",")})`;
  };

  const pow2Table = Array.from({ length: 33 }, (_, i) => Math.pow(2, i)).join(",");
  const safeReportUrl = String(reportBaseUrl || "");
  const safeUid = String(uid || "");
  const safeGid = String(gid || "");
  const reportExpr =
    safeReportUrl && safeUid && !isOuterLayer
      ? `pcall(function() game:HttpGet(${encStr(`${safeReportUrl}/loader-report?uid=${safeUid}&gid=${safeGid}&reason=TAMPER`)}) end)`
      : "";

  const keySyncLua =
    safeKeyEsc && !isOuterLayer
      ? `script_key=${encStr(safeKeyEsc)};` +
        `local ${vGenv};pcall(function() if type(getgenv)==${encStr("function")} then ${vGenv}=getgenv() end end);` +
        `if type(${vGenv})==${encStr("table")} then pcall(function() ${vGenv}[${encStr("script_key")}]=${encStr(safeKeyEsc)} end) end;` +
        `if type(_G)==${encStr("table")} then pcall(function() _G[${encStr("script_key")}]=${encStr(safeKeyEsc)} end) end;`
      : "";

  // Control-flow-flattened state IDs
  const opSeed = (crypto.randomBytes(1)[0] % 47) + 11;
  const stIds = new Set();
  const nextSt = () => {
    while (true) {
      const id = (crypto.randomBytes(2).readUInt16BE(0) % 70000) + 1000;
      if (!stIds.has(id)) {
        stIds.add(id);
        return id;
      }
    }
  };
  const ST_MAP = nextSt();
  const ST_DEC85 = nextSt();
  const ST_CIPH = nextSt();
  const ST_CHK = nextSt();
  const ST_EXEC = nextSt();
  const ST_DEAD = nextSt();

  const buildTagHex = crypto.randomBytes(4).toString("hex");
  const buildIdNum = (crypto.randomBytes(1)[0] % 89) + 10;
  const footerChars = `SADO-BUILD:${buildIdNum}`
    .split("")
    .map((c) => c.charCodeAt(0))
    .join(",");

  const stateCode = [
    [
      ST_MAP,
      `${vMap}={};for _i=1,#${vAlp} do ${vMap}[${vSb}(${vAlp},_i)]=_i-1 end;` +
        `${vRaw}=${vSelf}[${kSub}](${vSelf}.z,${obfNum(sliceStart)},${obfNum(sliceEnd)});` +
        `${vSelf}.z=nil;${vAlp}=nil;` +
        `${vSt}=${obfNum(ST_DEC85)}`
    ],
    [
      ST_DEC85,
      `local _ol=${obfNum(origLen)};` +
        `${vBuf}=(${vTcr} and ${vTcr}(_ol)) or {};` +
        `local ${vHasBuf}=false;` +
        `local _rl=#${vRaw};local _j=1;local _p=1;` +
        `if type(${vSelf}[${kBufFrom}])==${encStr("function")} and type(${vSelf}[${kBufRead8}])==${encStr("function")} and type(${vSelf}[${kBufLen}])==${encStr("function")} then ` +
        `local _okb,_bf=pcall(${vSelf}[${kBufFrom}],${vRaw});` +
        `if _okb and _bf~=nil then ` +
        `local _okd=pcall(function() local _r8=${vSelf}[${kBufRead8}];local _tj=1;local _tp=1;` +
        `while _tp+4<=_rl and _tj<=_ol do ` +
        `local _c0=${vMap}[_r8(_bf,_tp-1)] or 0;local _c1=${vMap}[_r8(_bf,_tp)] or 0;` +
        `local _c2=${vMap}[_r8(_bf,_tp+1)] or 0;local _c3=${vMap}[_r8(_bf,_tp+2)] or 0;local _c4=${vMap}[_r8(_bf,_tp+3)] or 0;` +
        `local _v=((((_c0*85+_c1)*85+_c2)*85+_c3)*85+_c4);` +
        `local _b3=_v%256;_v=${vMf}(_v/256);local _b2=_v%256;_v=${vMf}(_v/256);local _b1=_v%256;_v=${vMf}(_v/256);local _b0=_v%256;` +
        `if _tj<=_ol then ${vBuf}[_tj]=_b0;_tj=_tj+1 end;` +
        `if _tj<=_ol then ${vBuf}[_tj]=_b1;_tj=_tj+1 end;` +
        `if _tj<=_ol then ${vBuf}[_tj]=_b2;_tj=_tj+1 end;` +
        `if _tj<=_ol then ${vBuf}[_tj]=_b3;_tj=_tj+1 end;` +
        `_tp=_tp+5 end end);` +
        `if _okd then ${vHasBuf}=true end;_bf=nil end end;` +
        `if not ${vHasBuf} then ` +
        `while _p+4<=_rl and _j<=_ol do ` +
        `local _c0=${vMap}[${vSb}(${vRaw},_p)] or 0;local _c1=${vMap}[${vSb}(${vRaw},_p+1)] or 0;` +
        `local _c2=${vMap}[${vSb}(${vRaw},_p+2)] or 0;local _c3=${vMap}[${vSb}(${vRaw},_p+3)] or 0;local _c4=${vMap}[${vSb}(${vRaw},_p+4)] or 0;` +
        `local _v=((((_c0*85+_c1)*85+_c2)*85+_c3)*85+_c4);` +
        `local _b3=_v%256;_v=${vMf}(_v/256);local _b2=_v%256;_v=${vMf}(_v/256);local _b1=_v%256;_v=${vMf}(_v/256);local _b0=_v%256;` +
        `if _j<=_ol then ${vBuf}[_j]=_b0;_j=_j+1 end;` +
        `if _j<=_ol then ${vBuf}[_j]=_b1;_j=_j+1 end;` +
        `if _j<=_ol then ${vBuf}[_j]=_b2;_j=_j+1 end;` +
        `if _j<=_ol then ${vBuf}[_j]=_b3;_j=_j+1 end;` +
        `_p=_p+5 end end;` +
        `${vRaw}=nil;${vMap}=nil;` +
        `${vSt}=${obfNum(ST_CIPH)}`
    ],
    [
      ST_CIPH,
      `${vI1}={};for _i=1,256 do ${vI1}[${vS1}[_i]]=_i-1 end;${vS1}=nil;` +
        `${vI2}={};for _i=1,256 do ${vI2}[${vS2}[_i]]=_i-1 end;${vS2}=nil;` +
        `local _kl=${obfNum(keyLen)};local _bl=${obfNum(origLen)};local _o=(${vTcr} and ${vTcr}(_bl)) or {};` +
        `local _cs=0;local _pv=${obfNum(iv)};local _pg=${obfNum(prngSeed)};` +
        `for _i=1,_bl do local _e=${vBuf}[_i];` +
        `_cs=(_cs+_e*(((_i-1)%251)+1))%1000000007;` +
        `local _n=_i-1;` +
        `local _sh=((_n+${obfNum(rotSeed)})%7)+1;` +
        `local _m2=(_n*${obfNum(saltC)}+${obfNum(saltD)})%256;` +
        `local _c=${vRor}(${vXor}(${vI2}[_e] or 0,_m2),_sh);` +
        `local _m=${vXor}(${vI1}[_c] or 0,_pv);_pv=_c;` +
        `_pg=(_pg*48271)%2147483647;local _pk=_pg%256;` +
        `local _kb=${vXor}((${vK1}[(_n%_kl)+1]+${vK2}[(_n%_kl)+1])%256,${vK3}[(_n%_kl)+1]);` +
        `local _rl=(_n*${obfNum(saltB)}+${obfNum(saltA)})%256;` +
        `local _br=_n%4;local _r;` +
        `if _br==0 then _r=${vXor}(${vXor}(${vXor}(_m,_kb),_rl),_pk) ` +
        `elseif _br==1 then _r=${vMod}(${vXor}(${vXor}(_m,_rl),_pk)-_kb) ` +
        `elseif _br==2 then _r=${vXor}(${vMod}(${vXor}(_m,_pk)-_rl),_kb) ` +
        `else _r=${vXor}(_m,(_kb+_rl+_pk)%256) end;` +
        `_o[_i]=${vSc}(_r) end;` +
        `${vCs}=_cs;${vOut}=${vTc}(_o);_o=nil;${vBuf}=nil;${vI1}=nil;${vI2}=nil;${vK1}=nil;${vK2}=nil;${vK3}=nil;` +
        `${vSt}=${obfNum(ST_CHK)}`
    ],
    [
      ST_CHK,
      `local _cc=${vXor}(${vXor}(${vXor}(${vCs},${obfNum(wmA)}),${obfNum(wmB)}),${obfNum(wmC)})%2147483647;` +
        `if _cc~=${obfNum(canary)} then ${vOut}=nil;${reportExpr ? `${reportExpr};` : ""}` +
        `local ${vW}=warn or print;if ${vW} then pcall(${vW},${encStr("[SADO PROTECT v15] Payload integrity check failed.")}) end;` +
        `${vSt}=0 else ${vSt}=${obfNum(ST_EXEC)} end`
    ],
    [
      ST_EXEC,
      `if ((${vOp}*${vOp}+${vOp})%2)==0 then ` +
        `local _og;pcall(function() if type(getgenv)==${encStr("function")} then _og=getgenv() end end);` +
        `local ${vLs}=(type(loadstring)==${encStr("function")} and loadstring)` +
        ` or (type(_og)==${encStr("table")} and type(_og[${encStr("loadstring")}])==${encStr("function")} and _og[${encStr("loadstring")}])` +
        ` or (type(_G)==${encStr("table")} and type(_G[${encStr("loadstring")}])==${encStr("function")} and _G[${encStr("loadstring")}])` +
        ` or (type(load)==${encStr("function")} and load);` +
        `if type(${vLs})~=${encStr("function")} then ${vOut}=nil;local ${vW}=warn or print;if ${vW} then pcall(${vW},${encStr("[SADO PROTECT v15] Executor loadstring unavailable.")}) end;${vSt}=0 ` +
        `else ` +
        `local ${vFn},${vErr}=${vLs}(${vOut});${vOut}=nil;` +
        `if type(${vFn})==${encStr("function")} then ` +
        `local _up=unpack or (table and table.unpack);local ${vOk},${vRes};if _up and ${vArgs}.n>0 then ${vOk},${vRes}=pcall(${vFn},_up(${vArgs},1,${vArgs}.n)) else ${vOk},${vRes}=pcall(${vFn}) end;${vFn}=nil;` +
        `if not ${vOk} then local ${vW}=warn or print;if ${vW} then pcall(${vW},${encStr("[SADO PROTECT v15] Runtime error: ")}..tostring(${vRes})) end ` +
        `else return ${vRes} end ` +
        `else local ${vW}=warn or print;if ${vW} then pcall(${vW},${encStr("[SADO PROTECT v15] Load error: ")}..tostring(${vErr})) end end;` +
        `${vSt}=0 end ` +
        `else ${vSt}=${obfNum(ST_DEAD)} end`
    ],
    [
      ST_DEAD,
      `local _q=${obfNum((crypto.randomBytes(2).readUInt16BE(0) % 4000) + 100)};if _q<0 then ${vSt}=${obfNum(ST_MAP)} else ${vSt}=0 end`
    ]
  ];

  // Shuffle dispatch branch order
  for (let i = stateCode.length - 1; i > 0; i--) {
    const j = crypto.randomBytes(2).readUInt16BE(0) % (i + 1);
    const t = stateCode[i];
    stateCode[i] = stateCode[j];
    stateCode[j] = t;
  }

  const dispatchLua = stateCode
    .map(([id, body], idx) => `${idx === 0 ? "if" : "elseif"} ${vSt}==${id} then ${body}`)
    .join(" ");

  const mtHeader =
    `{a={[0]=${pow2Table}},` +
    `[${kPack}]=table and table.pack,` +
    `[${kBand}]=bit32 and bit32.band,` +
    `[${kBufWrite8}]=buffer and buffer.writeu8,` +
    `[${kBufRead8}]=buffer and buffer.readu8,` +
    `[${kType}]=type,` +
    `[${kBnot}]=bit32 and bit32.bnot,` +
    `[${kSub}]=string.sub,` +
    `[${kCreate}]=table and table.create,` +
    `[${kTostr}]=tostring,` +
    `[${kBxor}]=bit32 and bit32.bxor,` +
    `[${kAssert}]=assert,` +
    `[${kBufRead32}]=buffer and buffer.readu32,` +
    `[${kBufFrom}]=buffer and buffer.fromstring,` +
    `[${kBufCreate}]=buffer and buffer.create,` +
    `[${kBtest}]=bit32 and bit32.btest,` +
    `[${kExt}]=bit32 and bit32.extract,` +
    `[${kLsh}]=bit32 and bit32.lshift,` +
    `[${kRsh}]=bit32 and bit32.rshift,` +
    `[${kArsh}]=bit32 and bit32.arshift,` +
    `[${kBor}]=bit32 and bit32.bor,` +
    `[${kBswap}]=bit32 and bit32.byteswap,` +
    `[${kClz}]=bit32 and bit32.countlz,` +
    `[${kCrz}]=bit32 and bit32.countrz,` +
    `[${kLrot}]=bit32 and bit32.lrotate,` +
    `[${kRrot}]=bit32 and bit32.rrotate,` +
    `[${kRep}]=bit32 and bit32.replace,` +
    `[${kBufLen}]=buffer and (buffer.len or buffer.length),` +
    `z=[[${payloadBlob}]],` +
    `u=function(${vSelf},...) ` +
    `local ${vArgs}={n=select("#",...),...};` +
    `local _bx=${vSelf}[${kBxor}];local ${vSb}=string.byte;local ${vSc}=string.char;local ${vMf}=math.floor;local ${vTc}=table.concat;local ${vTcr}=${vSelf}[${kCreate}];` +
    `local function ${vXor}(x,y) if _bx then return _bx(x,y) end;local r,p=0,1;while x>0 or y>0 do local a,b=x%2,y%2;if a~=b then r=r+p end;x=(x-a)/2;y=(y-b)/2;p=p*2 end;return r end;` +
    `local function ${vRor}(x,s) local p=2^s;local q=2^(8-s);return ((x%p)*q+${vMf}(x/p))%256 end;` +
    `local function ${vMod}(x) return ((x%256)+256)%256 end;` +
    `local function ${fnStr}(k,st,...) local t={...};local o={};for i=1,#t do o[i]=${vSc}(${vXor}(t[i],(k+(i-1)*st)%256)) end;return ${vTc}(o) end;` +
    `local function ${fnStr2}(k,st,...) local t={...};local o={};for i=1,#t do o[i]=${vSc}(${vXor}(t[i],(k+(i-1)*st)%256)) end;return ${vTc}(o) end;` +
    keySyncLua +
    `local ${vAlp}="${b85Alphabet}";` +
    `local ${vS1}={${sbox1.join(",")}};local ${vS2}={${sbox2.join(",")}};` +
    `local ${vK1}={${K1.join(",")}};local ${vK2}={${K2.join(",")}};local ${vK3}={${K3.join(",")}};` +
    `local ${vMap}=nil;local ${vRaw}=nil;local ${vBuf}=nil;local ${vI1}=nil;local ${vI2}=nil;local ${vCs}=0;local ${vOut}=nil;` +
    `local ${vOp}=${obfNum(opSeed)};local ${vSt}=${obfNum(ST_MAP)};` +
    `while ${vSt}~=0 do ${dispatchLua} end end;` +
    `end}`;

  const header = isOuterLayer ? "" : `--[[ This Script Obfuscated By SADO PROTECT ]]\n`;
  return `${header}return setmetatable(${mtHeader},{}):u(...);`;
};

const buildProtectedVmLuaPayload = (sourceLuaText, safeKeyEsc, reportBaseUrl = "", uid = "", gid = "", obfuscationOptions = {}) => {
  const enableObfuscation = obfuscationOptions && obfuscationOptions.enabled !== undefined ? Boolean(obfuscationOptions.enabled) : true;
  const presetLevel = normalizeObfPreset((obfuscationOptions && obfuscationOptions.preset) || "Maximum");
  if (!enableObfuscation) {
    return ["do", `  script_key = "${safeKeyEsc}"`, `  if getgenv then getgenv().script_key = "${safeKeyEsc}" end`, sourceLuaText, "end"].join("\n");
  }
  const layer1 = buildSadoProtectLayer(sourceLuaText, safeKeyEsc, reportBaseUrl, uid, gid, presetLevel, false, false);
  if (presetLevel === "Low" || presetLevel === "Medium") return layer1;
  return buildSadoProtectLayer(layer1, "", "", uid, gid, "Medium", false, true);
};

const obfuscateStandaloneLuaScript = (sourceLuaText, preset = "Maximum") => {
  const cleanPreset = normalizeObfPreset(preset);
  const engineMap = {
    Low: "SADO PROTECT Low (1-Layer • Metatable + Base85 + S-Box)",
    Medium: "SADO PROTECT Medium (1-Layer • Dual S-Box + ARX/CBC + Decoy + Base85)",
    Maximum: "SADO PROTECT Maximum (2-Layer Nested • Dual Base85 + 64B Keys + Anti-Tamper)"
  };
  const layerMap = { Low: 1, Medium: 1, Maximum: 2 };
  return {
    engine: engineMap[cleanPreset] || engineMap.Maximum,
    layers: layerMap[cleanPreset] || 2,
    preset: cleanPreset,
    code: buildProtectedVmLuaPayload(
      sourceLuaText,
      "SADO_STANDALONE",
      "",
      "",
      "",
      { enabled: true, preset: cleanPreset }
    )
  };
};

const ensureStorageDirectory = () => {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
  } catch (_err) {}
};

// Built-payload cache: building the protected VM payload is CPU- and memory-
// heavy for large scripts, and /loader/ used to rebuild it from scratch on
// EVERY request. On small Render workers (512 MB) a large script could push
// the worker over its memory limit mid-build, the request would 503 and the
// kid's executor would report a dead loadstring. The cache keeps the last
// built payload per (script content + key + user + guild + obf config) in
// memory and on disk, so repeat runs and repeat visits serve instantly and
// the build cost is paid at most once per change.
const PROTECTED_PAYLOAD_MEM_CACHE = new Map();
const trimProtectedPayloadMemCache = () => {
  try {
    while (PROTECTED_PAYLOAD_MEM_CACHE.size > 6) {
      const oldestKey = PROTECTED_PAYLOAD_MEM_CACHE.keys().next().value;
      PROTECTED_PAYLOAD_MEM_CACHE.delete(oldestKey);
    }
  } catch (_err) {}
};
const getProtectedPayloadCacheDir = () => {
  try {
    const dir = path.join(DATA_DIR, "sp_payload_cache");
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    return dir;
  } catch (_err) {
    return "";
  }
};
const buildProtectedVmLuaPayloadCached = (bodyText, safeKeyEsc, baseUrl, uid, gid, options, cacheTag) => {
  let memKey = "";
  let diskKey = "";
  try {
    const tag = [
      cacheTag || "",
      crypto.createHash("sha256").update(String(bodyText || "")).digest("hex").slice(0, 24),
      safeKeyEsc,
      uid,
      gid,
      String(!options || options.enabled !== false),
      String((options && options.preset) || "Maximum")
    ].join("|");
    diskKey = crypto.createHash("sha256").update(tag).digest("hex").slice(0, 32) + ".lua";
    memKey = diskKey.replace(".lua", "");
  } catch (_err) {}
  if (memKey && PROTECTED_PAYLOAD_MEM_CACHE.has(memKey)) {
    return PROTECTED_PAYLOAD_MEM_CACHE.get(memKey);
  }
  if (diskKey) {
    try {
      const dir = getProtectedPayloadCacheDir();
      const filePath = dir ? path.join(dir, diskKey) : "";
      if (filePath && fs.existsSync(filePath)) {
        const cached = fs.readFileSync(filePath, "utf8");
        if (cached && cached.includes("SADO PROTECT")) {
          PROTECTED_PAYLOAD_MEM_CACHE.set(memKey, cached);
          trimProtectedPayloadMemCache();
          return cached;
        }
      }
    } catch (_err) {}
  }
  const built = buildProtectedVmLuaPayload(bodyText, safeKeyEsc, baseUrl, uid, gid, options);
  try {
    if (memKey && built && built.length < 6 * 1024 * 1024) {
      PROTECTED_PAYLOAD_MEM_CACHE.set(memKey, built);
      trimProtectedPayloadMemCache();
    }
    if (diskKey && built && built.length < 8 * 1024 * 1024) {
      const dir = getProtectedPayloadCacheDir();
      if (dir) fs.writeFileSync(path.join(dir, diskKey), built, "utf8");
    }
  } catch (_err) {}
  return built;
};

const createEmptyAccountWorkspace = (discordId = "", guildId = "") => {
  const uid = sanitizeSnowflakeId(discordId);
  const gid = sanitizeSnowflakeId(guildId);
  return {
    ownerDiscordId: uid,
    guildId: gid,
    guildName: "",
    panelChannelId: "",
    activePlan: "free",
    activeApiKeyCode: "",
    freeMode: normalizeFreeModeState(DEFAULT_FREE_MODE),
    scripts: [],
    keys: [],
    whitelist: [],
    blacklist: [],
    panelDesign: normalizePanelDesign(DEFAULT_PANEL_DESIGN),
    activePanels: [],
    auditLogs: []
  };
};

const readStateFileSafe = (filePath) => {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw || !raw.trim()) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (_err) {
    return null;
  }
};

const loadInitialAppState = () => {
  ensureStorageDirectory();
  const baseState = {
    detectedBaseUrl: "",
    guildId: sanitizeSnowflakeId(process.env.DEFAULT_GUILD_ID || ""),
    guildName: "",
    panelChannelId: sanitizeSnowflakeId(process.env.DEFAULT_PANEL_CHANNEL_ID || ""),
    latestJoinedGuildId: "",
    connectedDiscordUser: null,
    accounts: {},
    scripts: [],
    keys: [],
    whitelist: [],
    blacklist: [],
    tenants: {},
    apiKeys: [],
    stateSchemaVersion: STATE_SCHEMA_VERSION,
    panelDesign: normalizePanelDesign(DEFAULT_PANEL_DESIGN),
    auditLogs: []
  };

  const parsed = readStateFileSafe(STATE_FILE) || readStateFileSafe(BACKUP_STATE_FILE);
  if (parsed && parsed.stateSchemaVersion !== STATE_SCHEMA_VERSION) {
    console.log(`[state-reset] stale disk state schema (${parsed.stateSchemaVersion || "none"}) != ${STATE_SCHEMA_VERSION}; starting fresh`);
    try {
      const clean = JSON.stringify(baseState, null, 2);
      fs.writeFileSync(STATE_FILE, clean, "utf8");
      fs.writeFileSync(BACKUP_STATE_FILE, clean, "utf8");
    } catch (_e) {}
    return baseState;
  }
  if (parsed) {
    const merged = {
      ...baseState,
      ...parsed,
      detectedBaseUrl: sanitizeText(parsed.detectedBaseUrl, ""),
      guildId: sanitizeSnowflakeId(parsed.guildId || baseState.guildId),
      guildName: sanitizeText(parsed.guildName, ""),
      panelChannelId: sanitizeSnowflakeId(parsed.panelChannelId || baseState.panelChannelId),
      latestJoinedGuildId: sanitizeSnowflakeId(parsed.latestJoinedGuildId || ""),
      connectedDiscordUser:
        parsed.connectedDiscordUser && typeof parsed.connectedDiscordUser === "object"
          ? parsed.connectedDiscordUser
          : null,
      accounts: parsed.accounts && typeof parsed.accounts === "object" ? parsed.accounts : {},
      scripts: Array.isArray(parsed.scripts) ? parsed.scripts : [],
      keys: Array.isArray(parsed.keys) ? parsed.keys : [],
      whitelist: Array.isArray(parsed.whitelist) ? parsed.whitelist : [],
      blacklist: Array.isArray(parsed.blacklist) ? parsed.blacklist : [],
      tenants: parsed.tenants && typeof parsed.tenants === "object" ? parsed.tenants : {},
      apiKeys: Array.isArray(parsed.apiKeys) ? parsed.apiKeys : [],
      panelDesign: normalizePanelDesign(parsed.panelDesign),
      auditLogs: Array.isArray(parsed.auditLogs) ? parsed.auditLogs : []
    };

    for (const [gid, tRec] of Object.entries(merged.tenants)) {
      if (!tRec || typeof tRec !== "object") continue;
      const ownerId = sanitizeSnowflakeId(
        tRec.ownerDiscordId || (tRec.botAddedBy && tRec.botAddedBy.userId) || ""
      );
      if (ownerId) {
        if (!merged.accounts[ownerId]) {
          merged.accounts[ownerId] = createEmptyAccountWorkspace(ownerId, gid);
        }
        const acc = merged.accounts[ownerId];
        if (!acc.guildId) acc.guildId = sanitizeSnowflakeId(gid);
        if (
          Array.isArray(tRec.scripts) &&
          tRec.scripts.length > 0 &&
          (!Array.isArray(acc.scripts) || acc.scripts.length === 0)
        ) {
          acc.scripts = tRec.scripts;
        }
        if (
          Array.isArray(tRec.keys) &&
          tRec.keys.length > 0 &&
          (!Array.isArray(acc.keys) || acc.keys.length === 0)
        ) {
          acc.keys = tRec.keys;
        }
        if (
          Array.isArray(tRec.whitelist) &&
          tRec.whitelist.length > 0 &&
          (!Array.isArray(acc.whitelist) || acc.whitelist.length === 0)
        ) {
          acc.whitelist = tRec.whitelist;
        }
        if (
          Array.isArray(tRec.blacklist) &&
          tRec.blacklist.length > 0 &&
          (!Array.isArray(acc.blacklist) || acc.blacklist.length === 0)
        ) {
          acc.blacklist = tRec.blacklist;
        }
      }
    }

    return merged;
  }

  return baseState;
};

const APP_STATE = loadInitialAppState();

const saveAppStateToDisk = () => {
  try {
    ensureStorageDirectory();
    const serialized = JSON.stringify(APP_STATE, null, 2);
    const tmpFile = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmpFile, serialized, "utf8");
    fs.renameSync(tmpFile, STATE_FILE);
    fs.writeFileSync(BACKUP_STATE_FILE, serialized, "utf8");
    pushRemoteStateAsync(APP_STATE);
  } catch (_err) {}
};

const getAccountWorkspace = (discordId = "", guildId = "", createIfMissing = true) => {
  const uid = sanitizeSnowflakeId(discordId || "");
  if (!uid) return null;
  if (!APP_STATE.accounts || typeof APP_STATE.accounts !== "object") {
    APP_STATE.accounts = {};
  }
  if (!APP_STATE.accounts[uid]) {
    if (!createIfMissing) return null;
    APP_STATE.accounts[uid] = createEmptyAccountWorkspace(uid, guildId);
    saveAppStateToDisk();
  }
  const acc = APP_STATE.accounts[uid];
  acc.ownerDiscordId = uid;
  if (guildId) {
    acc.guildId = sanitizeSnowflakeId(guildId);
  }
  acc.guildName = sanitizeText(acc.guildName, "");
  acc.panelChannelId = sanitizeSnowflakeId(acc.panelChannelId || "");
  acc.activePlan = normalizePlanId(acc.activePlan || "free");
  acc.activeApiKeyCode = sanitizeText(acc.activeApiKeyCode, "");
  acc.freeMode = normalizeFreeModeState(acc.freeMode);
  acc.scripts = Array.isArray(acc.scripts) ? acc.scripts : [];
  acc.keys = Array.isArray(acc.keys) ? acc.keys : [];
  acc.whitelist = Array.isArray(acc.whitelist) ? acc.whitelist : [];
  acc.blacklist = Array.isArray(acc.blacklist) ? acc.blacklist : [];
  acc.panelDesign = normalizePanelDesign(acc.panelDesign);
  acc.auditLogs = Array.isArray(acc.auditLogs) ? acc.auditLogs : [];
  return acc;
};

const resolveOwnerDiscordIdForGuild = (guildId = "") => {
  const gid = sanitizeSnowflakeId(guildId || APP_STATE.guildId || "");
  if (!gid) return "";
  const t = APP_STATE.tenants && APP_STATE.tenants[gid] ? APP_STATE.tenants[gid] : null;
  const fromTenant = sanitizeSnowflakeId(
    (t && (t.ownerDiscordId || (t.botAddedBy && t.botAddedBy.userId))) || ""
  );
  if (fromTenant) return fromTenant;

  if (APP_STATE.accounts && typeof APP_STATE.accounts === "object") {
    for (const [uid, acc] of Object.entries(APP_STATE.accounts)) {
      if (acc && sanitizeSnowflakeId(acc.guildId) === gid) {
        return sanitizeSnowflakeId(uid);
      }
    }
  }
  return "";
};

const appendAuditLog = (action, details = "", guildId = "", ownerDiscordId = "") => {
  try {
    const cleanGid = sanitizeSnowflakeId(guildId || APP_STATE.guildId || "");
    const cleanUid = sanitizeSnowflakeId(
      ownerDiscordId || resolveOwnerDiscordIdForGuild(cleanGid) || ""
    );
    const entry = {
      id: `log_${crypto.randomBytes(6).toString("hex")}`,
      action: sanitizeText(action, "ACTION"),
      details: sanitizeText(details, ""),
      guildId: cleanGid,
      ownerDiscordId: cleanUid,
      timestamp: new Date().toISOString()
    };

    if (cleanUid) {
      const acc = getAccountWorkspace(cleanUid, cleanGid, true);
      if (acc) {
        acc.auditLogs.unshift(entry);
        if (acc.auditLogs.length > 150) {
          acc.auditLogs = acc.auditLogs.slice(0, 150);
        }
      }
    } else {
      APP_STATE.auditLogs.unshift(entry);
      if (APP_STATE.auditLogs.length > 250) {
        APP_STATE.auditLogs = APP_STATE.auditLogs.slice(0, 250);
      }
    }
    saveAppStateToDisk();
  } catch (_err) {}
};

const getTenantRecordByGuildId = (guildId, createIfMissing = true, ownerDiscordId = "") => {
  const cleanId = sanitizeSnowflakeId(guildId);
  if (!cleanId) return null;
  if (!APP_STATE.tenants || typeof APP_STATE.tenants !== "object") {
    APP_STATE.tenants = {};
  }
  const explicitOwner = sanitizeSnowflakeId(ownerDiscordId || "");
  if (!APP_STATE.tenants[cleanId]) {
    if (!createIfMissing) return null;
    const ownerId = explicitOwner || "";
    const ownerAcc = ownerId ? getAccountWorkspace(ownerId, cleanId, true) : null;
    APP_STATE.tenants[cleanId] = {
      guildId: cleanId,
      guildName: ownerAcc ? sanitizeText(ownerAcc.guildName, "") : "",
      panelChannelId: ownerAcc ? sanitizeSnowflakeId(ownerAcc.panelChannelId) : "",
      ownerDiscordId: ownerId,
      botAddedBy: null,
      activePlan: ownerAcc ? normalizePlanId(ownerAcc.activePlan) : "free",
      activeApiKeyCode: ownerAcc ? sanitizeText(ownerAcc.activeApiKeyCode, "") : "",
      freeMode: normalizeFreeModeState(ownerAcc ? ownerAcc.freeMode : DEFAULT_FREE_MODE),
      scripts: ownerAcc ? ownerAcc.scripts : [],
      keys: ownerAcc ? ownerAcc.keys : [],
      whitelist: ownerAcc ? ownerAcc.whitelist : [],
      blacklist: ownerAcc ? ownerAcc.blacklist : [],
      panelDesign: normalizePanelDesign(ownerAcc ? ownerAcc.panelDesign : DEFAULT_PANEL_DESIGN)
    };
    saveAppStateToDisk();
  } else {
    const rec = APP_STATE.tenants[cleanId];
    rec.guildId = cleanId;
    rec.guildName = sanitizeText(rec.guildName, "");
    rec.panelChannelId = sanitizeSnowflakeId(rec.panelChannelId || "");
    if (explicitOwner && !rec.ownerDiscordId) {
      rec.ownerDiscordId = explicitOwner;
    }
    rec.ownerDiscordId = sanitizeSnowflakeId(
      rec.ownerDiscordId || (rec.botAddedBy && rec.botAddedBy.userId) || ""
    );
    rec.botAddedBy =
      rec.botAddedBy && typeof rec.botAddedBy === "object" ? rec.botAddedBy : null;
    rec.activePlan = normalizePlanId(rec.activePlan || "free");
    rec.activeApiKeyCode = sanitizeText(rec.activeApiKeyCode, "");
    rec.freeMode = normalizeFreeModeState(rec.freeMode);
    rec.scripts = Array.isArray(rec.scripts) ? rec.scripts : [];
    rec.keys = Array.isArray(rec.keys) ? rec.keys : [];
    rec.whitelist = Array.isArray(rec.whitelist) ? rec.whitelist : [];
    rec.blacklist = Array.isArray(rec.blacklist) ? rec.blacklist : [];
    rec.panelDesign = normalizePanelDesign(rec.panelDesign);
  }
  return APP_STATE.tenants[cleanId];
};

const mergeUniqueRecordsByKey = (primaryArr = [], secondaryArr = [], keySelector) => {
  const out = [];
  const seen = new Set();
  for (const item of [
    ...(Array.isArray(primaryArr) ? primaryArr : []),
    ...(Array.isArray(secondaryArr) ? secondaryArr : [])
  ]) {
    if (!item || typeof item !== "object") continue;
    const k = keySelector(item);
    if (!k || seen.has(k)) continue;
    seen.add(k);
    out.push(item);
  }
  return out;
};

const syncAccountAndTenant = (ownerDiscordId = "", guildId = "") => {
  const uid = sanitizeSnowflakeId(ownerDiscordId || "");
  const gid = sanitizeSnowflakeId(guildId || "");
  if (uid) {
    const acc = getAccountWorkspace(uid, gid, true);
    if (gid && acc) {
      acc.guildId = gid;
      const tenant = getTenantRecordByGuildId(gid, true, uid);
      if (tenant && (!tenant.ownerDiscordId || tenant.ownerDiscordId === uid)) {
        tenant.ownerDiscordId = uid;
        if (acc.guildName && !tenant.guildName) tenant.guildName = acc.guildName;
        if (tenant.guildName && !acc.guildName) acc.guildName = tenant.guildName;
        if (acc.panelChannelId && !tenant.panelChannelId) {
          tenant.panelChannelId = acc.panelChannelId;
        }
        if (tenant.panelChannelId && !acc.panelChannelId) {
          acc.panelChannelId = tenant.panelChannelId;
        }
        if (acc.activePlan && acc.activePlan !== "free") {
          tenant.activePlan = acc.activePlan;
        } else if (tenant.activePlan && tenant.activePlan !== "free") {
          acc.activePlan = tenant.activePlan;
        }
        if (acc.activeApiKeyCode && !tenant.activeApiKeyCode) {
          tenant.activeApiKeyCode = acc.activeApiKeyCode;
        } else if (tenant.activeApiKeyCode && !acc.activeApiKeyCode) {
          acc.activeApiKeyCode = tenant.activeApiKeyCode;
        }
        const accFm = normalizeFreeModeState(acc.freeMode);
        const tenFm = normalizeFreeModeState(tenant.freeMode);
        const activeFm = accFm.enabled ? accFm : tenFm.enabled ? tenFm : accFm;
        acc.freeMode = activeFm;
        tenant.freeMode = activeFm;

        acc.scripts = mergeUniqueRecordsByKey(
          acc.scripts,
          tenant.scripts,
          (s) => sanitizeText(s && s.id, "")
        );
        tenant.scripts = acc.scripts;

        acc.keys = mergeUniqueRecordsByKey(
          acc.keys,
          tenant.keys,
          (k) => sanitizeText((k && k.code) || (k && k.id), "").toUpperCase()
        );
        tenant.keys = acc.keys;

        acc.whitelist = mergeUniqueRecordsByKey(
          acc.whitelist,
          tenant.whitelist,
          (w) => `${sanitizeSnowflakeId(w && w.discordId)}::${sanitizeText(w && w.scriptId, "default")}`
        );
        tenant.whitelist = acc.whitelist;

        acc.blacklist = mergeUniqueRecordsByKey(
          acc.blacklist,
          tenant.blacklist,
          (b) => sanitizeSnowflakeId(b && b.discordId)
        );
        tenant.blacklist = acc.blacklist;

        acc.activePanels = mergeUniqueRecordsByKey(
          Array.isArray(acc.activePanels) ? acc.activePanels : [],
          Array.isArray(tenant.activePanels) ? tenant.activePanels : [],
          (p) => `${sanitizeSnowflakeId(p && p.channelId)}:${sanitizeSnowflakeId(p && p.messageId)}`
        ).slice(-25);
        tenant.activePanels = acc.activePanels;
      }
    }
  }
};

const getFreeModeForWorkspace = (guildId = "", ownerDiscordId = "") => {
  const cleanUid = sanitizeSnowflakeId(ownerDiscordId || "");
  const cleanGid = sanitizeSnowflakeId(guildId || "");
  const acc = cleanUid ? getAccountWorkspace(cleanUid, cleanGid, false) : null;
  const tenant = cleanGid ? getTenantRecordByGuildId(cleanGid, false, cleanUid) : null;
  if (acc && acc.freeMode) {
    const norm = normalizeFreeModeState(acc.freeMode);
    if (acc.freeMode.enabled && !norm.enabled) {
      acc.freeMode = norm;
      if (tenant) tenant.freeMode = norm;
      saveAppStateToDisk();
    }
    return norm;
  }
  if (tenant && tenant.freeMode) {
    const norm = normalizeFreeModeState(tenant.freeMode);
    if (tenant.freeMode.enabled && !norm.enabled) {
      tenant.freeMode = norm;
      saveAppStateToDisk();
    }
    return norm;
  }
  return normalizeFreeModeState(DEFAULT_FREE_MODE);
};

const setFreeModeForWorkspace = (guildId = "", ownerDiscordId = "", nextFreeMode = {}) => {
  const cleanUid = sanitizeSnowflakeId(ownerDiscordId || "");
  const cleanGid = sanitizeSnowflakeId(guildId || "");
  const norm = normalizeFreeModeState(nextFreeMode);
  const acc = cleanUid ? getAccountWorkspace(cleanUid, cleanGid, true) : null;
  const tenant = cleanGid ? getTenantRecordByGuildId(cleanGid, true, cleanUid) : null;
  if (acc) acc.freeMode = norm;
  if (tenant) tenant.freeMode = norm;
  saveAppStateToDisk();
  return norm;
};

const fetchDiscordUserProfile = async (userId) => {
  const cleanId = sanitizeSnowflakeId(userId);
  if (!cleanId) {
    return {
      discordId: "",
      displayName: "",
      username: "",
      fullLabel: "",
      avatarUrl: ""
    };
  }
  try {
    const res = await discordApiRequest(`/users/${cleanId}`, "GET");
    const u = res && res.data ? res.data : null;
    if (u && u.id) {
      const uname = sanitizeText(u.username, "");
      const disp = sanitizeText(u.global_name || u.username, uname || `User_${cleanId}`);
      const fullLabel = uname && disp && uname !== disp ? `${disp} (@${uname})` : disp || `@${uname}` || `User_${cleanId}`;
      const avatarUrl = u.avatar
        ? `https://cdn.discordapp.com/avatars/${cleanId}/${u.avatar}.png?size=128`
        : "";
      return {
        discordId: cleanId,
        displayName: disp,
        username: uname,
        fullLabel,
        avatarUrl
      };
    }
  } catch (_err) {}
  return {
    discordId: cleanId,
    displayName: `User_${cleanId}`,
    username: "",
    fullLabel: `User_${cleanId}`,
    avatarUrl: ""
  };
};

const getGuildOwnerId = (guildId = "") => {
  const gid = sanitizeSnowflakeId(guildId || APP_STATE.guildId || "");
  if (!gid) return "";
  return resolveOwnerDiscordIdForGuild(gid);
};

const isGuildIdValidAndAuthorized = (guildId = "", userId = "") => {
  const gid = sanitizeSnowflakeId(guildId || "");
  return Boolean(gid);
};

const isAdminOrOwnerUser = (guildId = "", userId = "") => {
  const uid = sanitizeSnowflakeId(userId || "");
  if (!uid) return false;
  const ownerId = getGuildOwnerId(guildId);
  if (ownerId && ownerId === uid) return true;
  const envAdmins = String(process.env.ADMIN_DISCORD_IDS || process.env.ADMIN_USER_ID || "")
    .split(",")
    .map((x) => sanitizeSnowflakeId(x))
    .filter(Boolean);
  if (envAdmins.includes(uid)) return true;
  return !ownerId;
};

const formatDurationStatusText = (recordObj = null) => {
  if (!recordObj || typeof recordObj !== "object") return "None";
  if (recordObj.revoked) return "Deactivated ⛔";
  const rawExpires = recordObj.expiresAt || recordObj.expireAt || recordObj.expires_at || "";
  const rawDays = Number(recordObj.durationDays || recordObj.days || 0);
  const rawHours = Number(recordObj.durationHours || 0);

  if (rawExpires) {
    const expMs = Date.parse(String(rawExpires));
    if (Number.isFinite(expMs)) {
      const diffMs = expMs - Date.now();
      if (diffMs <= 0) return "Expired ❌";
      const totalMins = Math.ceil(diffMs / (1000 * 60));
      if (totalMins < 60) return `${totalMins} min(s) left`;
      const totalHours = Math.ceil(diffMs / (1000 * 60 * 60));
      if (totalHours < 48) return `${totalHours} hour(s) left`;
      const daysLeft = Math.ceil(diffMs / (1000 * 60 * 60 * 24));
      if (daysLeft >= 36500) return "Lifetime ♾️";
      return `${daysLeft} day(s) left`;
    }
  }

  if (Number.isFinite(rawHours) && rawHours > 0) {
    return rawHours < 24 ? `${rawHours} hour(s)` : `${Math.ceil(rawHours / 24)} day(s)`;
  }

  if (Number.isFinite(rawDays) && rawDays > 0) {
    if (rawDays >= 36500) return "Lifetime ♾️";
    return `${Math.ceil(rawDays)} day(s)`;
  }

  return sanitizeText(recordObj.durationLabel, "") || "Lifetime ♾️";
};

const isKeyOrWlRecordExpired = (recordObj = null) => {
  if (!recordObj || typeof recordObj !== "object") return false;
  if (recordObj.revoked) return true;
  const rawExpires = recordObj.expiresAt || recordObj.expireAt || recordObj.expires_at || "";
  if (!rawExpires) return false;
  const expMs = Date.parse(String(rawExpires));
  return Number.isFinite(expMs) && expMs <= Date.now();
};

const resolveDurationPresetMeta = (rawPreset = "lifetime") => {
  const k = String(rawPreset || "lifetime").trim().toLowerCase();
  const map = {
    "1h": { id: "1h", label: "1 Hour", hours: 1, ms: 1 * 3600 * 1000 },
    "3h": { id: "3h", label: "3 Hours", hours: 3, ms: 3 * 3600 * 1000 },
    "5h": { id: "5h", label: "5 Hours", hours: 5, ms: 5 * 3600 * 1000 },
    "12h": { id: "12h", label: "12 Hours", hours: 12, ms: 12 * 3600 * 1000 },
    "1d": { id: "1d", label: "1 Day", hours: 24, ms: 24 * 3600 * 1000 },
    "3d": { id: "3d", label: "3 Days", hours: 72, ms: 72 * 3600 * 1000 },
    "5d": { id: "5d", label: "5 Days", hours: 120, ms: 120 * 3600 * 1000 },
    "7d": { id: "7d", label: "7 Days", hours: 168, ms: 168 * 3600 * 1000 },
    "1m": { id: "1m", label: "1 Month", hours: 720, ms: 30 * 24 * 3600 * 1000 },
    lifetime: { id: "lifetime", label: "Lifetime", hours: 0, ms: 0 }
  };
  return map[k] || map.lifetime;
};

const doesRecordMatchTargetScript = (recScriptId = "", targetScriptId = "") => {
  const cleanRec = sanitizeText(recScriptId, "");
  const cleanTarget = sanitizeText(targetScriptId, "");
  if (!cleanTarget) return true;
  if (!cleanRec) return false;
  return cleanRec === cleanTarget;
};

const getUserAccessSummary = (
  guildId = "",
  userId = "",
  ownerDiscordId = "",
  targetScriptId = ""
) => {
  const uid = sanitizeSnowflakeId(userId || "");
  const cleanOwner = sanitizeSnowflakeId(ownerDiscordId || "");
  let wl = getWhitelistForGuild(guildId, cleanOwner);
  let keys = getKeysForGuild(guildId, cleanOwner);

  if (wl.length === 0 && keys.length === 0) {
    if (cleanOwner && APP_STATE.accounts && APP_STATE.accounts[cleanOwner]) {
      wl = Array.isArray(APP_STATE.accounts[cleanOwner].whitelist)
        ? APP_STATE.accounts[cleanOwner].whitelist
        : [];
      keys = Array.isArray(APP_STATE.accounts[cleanOwner].keys)
        ? APP_STATE.accounts[cleanOwner].keys
        : [];
    }
    if (wl.length === 0 && keys.length === 0 && APP_STATE.tenants) {
      for (const tRec of Object.values(APP_STATE.tenants)) {
        if (!tRec || typeof tRec !== "object") continue;
        if (cleanOwner && tRec.ownerDiscordId && String(tRec.ownerDiscordId) !== cleanOwner) {
          continue;
        }
        if (Array.isArray(tRec.whitelist) && tRec.whitelist.length > 0) {
          wl = wl.concat(tRec.whitelist);
        }
        if (Array.isArray(tRec.keys) && tRec.keys.length > 0) {
          keys = keys.concat(tRec.keys);
        }
      }
    }
  }

  const cleanTargetScript = sanitizeText(targetScriptId, "");

  const userWlList = wl.filter((w) => String(w.discordId) === uid && !isKeyOrWlRecordExpired(w));
  const userKeyList = keys.filter(
    (k) => !k.revoked && !isKeyOrWlRecordExpired(k) && String(k.claimedBy || "") === uid
  );

  let userWl = null;
  let userKeyObj = null;

  if (cleanTargetScript) {
    userWl =
      userWlList.find((w) => doesRecordMatchTargetScript(w.scriptId, cleanTargetScript)) || null;
    userKeyObj =
      userKeyList.find((k) => doesRecordMatchTargetScript(k.scriptId, cleanTargetScript)) ||
      (userWl && userWl.keyCode && userWl.keyCode !== "MANUAL-WL"
        ? keys.find(
            (k) =>
              !k.revoked &&
              !isKeyOrWlRecordExpired(k) &&
              String(k.code || "").toUpperCase() === String(userWl.keyCode || "").toUpperCase() &&
              doesRecordMatchTargetScript(k.scriptId, cleanTargetScript)
          )
        : null);
  } else {
    userWl = userWlList[0] || null;
    userKeyObj =
      userKeyList[0] ||
      (userWl && userWl.keyCode && userWl.keyCode !== "MANUAL-WL"
        ? keys.find(
            (k) =>
              !k.revoked &&
              !isKeyOrWlRecordExpired(k) &&
              String(k.code || "").toUpperCase() === String(userWl.keyCode || "").toUpperCase()
          )
        : null);
  }

  if (userWl && userWl.keyCode && userWl.keyCode !== "MANUAL-WL") {
    const linkedKey = keys.find(
      (k) => String(k.code || "").toUpperCase() === String(userWl.keyCode || "").toUpperCase()
    );
    if (linkedKey && (linkedKey.revoked || isKeyOrWlRecordExpired(linkedKey))) {
      userWl = null;
      userKeyObj = null;
    }
  }

  const hasValidWl = Boolean(
    userWl &&
      !isKeyOrWlRecordExpired(userWl) &&
      (userWl.keyCode === "MANUAL-WL" ||
        userKeyObj ||
        (userWl.keyCode && String(userWl.keyCode).trim().length > 0))
  );
  const hasAccess = Boolean((userKeyObj && !isKeyOrWlRecordExpired(userKeyObj)) || hasValidWl);
  const activeKeyCode =
    (userKeyObj && userKeyObj.code) ||
    (userWl && userWl.keyCode && userWl.keyCode !== "MANUAL-WL" ? userWl.keyCode : "");
  const resetCount = Number(
    (userWl && userWl.resetCount) || (userKeyObj && userKeyObj.resetCount) || 0
  );
  const durationLabel = formatDurationStatusText(userKeyObj || userWl);

  return {
    hasAccess,
    userWl,
    userKeyObj,
    userWlList,
    userKeyList,
    activeKeyCode,
    resetCount: Number.isFinite(resetCount) && resetCount >= 0 ? Math.floor(resetCount) : 0,
    durationLabel
  };
};

const BOT_RUNTIME = {
  connected: false,
  gatewayReady: false,
  botUserId: "",
  botUsername: "SADO PROTECT",
  sessionId: "",
  resumeGatewayUrl: "",
  seq: null,
  heartbeatTimer: null,
  heartbeatAcked: true,
  lastHeartbeatAckAt: 0,
  watchdogTimer: null,
  reconnectTimer: null,
  reconnectAttempts: 0,
  lastHeartbeatAt: 0,
  lastKeepAliveAt: 0,
  lastKeepAliveOk: null,
  lastError: "",
  ws: null,
  commandsSynced: false,
  startedAt: Date.now()
};

const resolveDiscordBotToken = () => {
  return sanitizeText(process.env.DISCORD_BOT_TOKEN || process.env.BOT_TOKEN || "", "");
};

const parseRequestCookies = (req) => {
  const header = String((req && req.headers && req.headers.cookie) || "");
  const out = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const k = part.slice(0, eqIdx).trim();
    const v = part.slice(eqIdx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch (_e) {
        out[k] = v;
      }
    }
  }
  return out;
};

const DISCORD_SESSION_COOKIE = "arx_discord_user";

const getSessionDiscordUserFromRequest = (req) => {
  // Optional local-only testing override: when SADO_DEBUG_SESSION_JSON is set
  // (never set on production), it is used as the dashboard session so the UI
  // can be rendered and screenshotted without a real Discord sign-in.
  if (process.env.SADO_DEBUG_SESSION_JSON) {
    try {
      const parsed = JSON.parse(process.env.SADO_DEBUG_SESSION_JSON);
      const cleanUid = sanitizeSnowflakeId(parsed && parsed.userId);
      if (parsed && typeof parsed === "object" && cleanUid) {
        return {
          userId: cleanUid,
          username: sanitizeText(parsed.username, cleanUid),
          displayName: sanitizeText(parsed.displayName || parsed.username, cleanUid),
          avatarUrl: sanitizeText(parsed.avatarUrl, ""),
          connectedAt: sanitizeText(parsed.connectedAt, new Date().toISOString())
        };
      }
    } catch (_err) {}
  }
  const cookies = parseRequestCookies(req);
  const raw = cookies[DISCORD_SESSION_COOKIE];
  if (!raw) return null;
  try {
    const decoded = Buffer.from(raw, "base64url").toString("utf8");
    const parsed = JSON.parse(decoded);
    const cleanUid = sanitizeSnowflakeId(parsed && parsed.userId);
    if (parsed && typeof parsed === "object" && cleanUid) {
      return {
        userId: cleanUid,
        username: sanitizeText(parsed.username, cleanUid),
        displayName: sanitizeText(parsed.displayName || parsed.username, cleanUid),
        avatarUrl: sanitizeText(parsed.avatarUrl, ""),
        connectedAt: sanitizeText(parsed.connectedAt, new Date().toISOString())
      };
    }
  } catch (_err) {}
  return null;
};

const buildSessionCookieHeader = (userObj, baseUrl = "") => {
  const isSecure = String(baseUrl || "").startsWith("https://");
  const secureFlag = isSecure ? "; Secure" : "";
  if (!userObj) {
    return `${DISCORD_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`;
  }
  const encoded = Buffer.from(JSON.stringify(userObj), "utf8").toString("base64url");
  return `${DISCORD_SESSION_COOKIE}=${encoded}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${secureFlag}`;
};

const getPublicServiceBaseUrl = () => {
  const envUrl = sanitizeText(
    process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL || APP_STATE.detectedBaseUrl || "",
    ""
  ).replace(/\/$/, "");
  return envUrl || "https://sado-protect-escs.onrender.com";
};

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let DISCORD_REST_BLOCKED_UNTIL = 0;

const discordApiRequest = (endpointPath, method = "GET", bodyPayload = null, overrideToken = "") => {
  return new Promise((resolve, reject) => {
    if (
      Date.now() < DISCORD_REST_BLOCKED_UNTIL &&
      !String(endpointPath).startsWith("/interactions/")
    ) {
      const e = new Error("Discord REST temporarily paused (IP rate-limit block). Waiting before retry.");
      e.statusCode = 429;
      reject(e);
      return;
    }
    const botToken = overrideToken || resolveDiscordBotToken();
    if (!botToken) {
      reject(new Error("DISCORD_BOT_TOKEN is not configured."));
      return;
    }

    const fullUrl = new URL(`${DISCORD_API_BASE}${endpointPath}`);
    const payloadString = bodyPayload ? JSON.stringify(bodyPayload) : null;

    const options = {
      hostname: fullUrl.hostname,
      port: 443,
      path: `${fullUrl.pathname}${fullUrl.search}`,
      method,
      headers: {
        Authorization: `Bot ${botToken}`,
        "User-Agent": "SADO-PROTECT-Bot (https://sado-protect-escs.onrender.com, 2.0.0)"
      }
    };

    if (payloadString) {
      options.headers["Content-Type"] = "application/json";
      options.headers["Content-Length"] = Buffer.byteLength(payloadString);
    }

    const req = https.request(options, (res) => {
      let rawData = "";
      res.on("data", (chunk) => {
        rawData += chunk;
      });
      res.on("end", () => {
        let parsed = null;
        try {
          parsed = rawData ? JSON.parse(rawData) : null;
        } catch (_err) {
          parsed = rawData;
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve({ status: res.statusCode, data: parsed });
        } else {
          const retryAfterSec =
            parsed && typeof parsed === "object" && Number(parsed.retry_after)
              ? Number(parsed.retry_after)
              : 0;
          const errMsg =
            parsed && typeof parsed === "object" && parsed.message
              ? `Discord API (${res.statusCode}): ${parsed.message}`
              : `Discord API error (${res.statusCode})`;
          const err = new Error(errMsg);
          err.statusCode = res.statusCode;
          err.retryAfterSec = retryAfterSec;
          if (res.statusCode === 429) {
            const globalBlock =
              typeof parsed === "string" ||
              (parsed && typeof parsed === "object" && (parsed.global || /blocked|global/i.test(String(parsed.message || ""))));
            const waitSec = Math.max(retryAfterSec || 0, globalBlock ? 300 : 5);
            DISCORD_REST_BLOCKED_UNTIL = Date.now() + waitSec * 1000;
            console.error(`[discord-rest] 429 on ${method} ${endpointPath} -> pausing REST calls for ${waitSec}s`);
          }
          reject(err);
        }
      });
    });

    req.on("error", (err) => {
      reject(new Error(`Discord network error: ${err.message}`));
    });

    req.setTimeout(12000, () => {
      req.destroy(new Error("Discord API request timed out."));
    });

    if (payloadString) {
      req.write(payloadString);
    }
    req.end();
  });
};

const respondToDiscordInteraction = async (interactionId, interactionToken, responseBody) => {
  return await discordApiRequest(
    `/interactions/${encodeURIComponent(interactionId)}/${encodeURIComponent(interactionToken)}/callback`,
    "POST",
    responseBody
  );
};

const httpsJsonRequest = (urlStr, method = "GET", bodyObj = null, extraHeaders = {}) => {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(urlStr);
    const bodyText = bodyObj ? JSON.stringify(bodyObj) : null;
    const headers = {
      "User-Agent": "SADO-PROTECT (https://sado-protect-escs.onrender.com, 2.0.0)",
      ...extraHeaders
    };
    if (bodyText && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(bodyText);
    }

    const req = https.request(
      {
        hostname: parsedUrl.hostname,
        port: 443,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method,
        headers
      },
      (res) => {
        let raw = "";
        res.on("data", (chunk) => {
          raw += chunk;
        });
        res.on("end", () => {
          let parsed = null;
          try {
            parsed = raw ? JSON.parse(raw) : null;
          } catch (_err) {
            parsed = raw;
          }
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(parsed);
          } else {
            reject(new Error(`HTTP ${res.statusCode}`));
          }
        });
      }
    );

    req.on("error", (err) => reject(err));
    req.setTimeout(10000, () => req.destroy(new Error("Timeout")));
    if (bodyText) req.write(bodyText);
    req.end();
  });
};

const fetchBotUserIdentity = async () => {
  try {
    const res = await discordApiRequest("/users/@me", "GET");
    if (res && res.data && res.data.id) {
      BOT_RUNTIME.botUserId = String(res.data.id);
      BOT_RUNTIME.botUsername = sanitizeText(
        res.data.global_name || res.data.username,
        "SADO PROTECT"
      );
      BOT_RUNTIME.connected = true;
    }
  } catch (_err) {
    if (resolveDiscordBotToken()) {
      BOT_RUNTIME.connected = true;
    }
  }
};

const resolveScopedWorkspace = (guildId = "", ownerDiscordId = "") => {
  const cleanUid = sanitizeSnowflakeId(ownerDiscordId || "");
  const cleanGid = sanitizeSnowflakeId(guildId || "");
  if (!cleanUid) {
    return { ownerId: "", guildId: "", acc: null, tenant: null };
  }

  const acc = getAccountWorkspace(cleanUid, cleanGid, true);
  const tenant = cleanGid ? getTenantRecordByGuildId(cleanGid, true, cleanUid) : null;
  if (acc && tenant) {
    if (!tenant.ownerDiscordId || tenant.ownerDiscordId === cleanUid) {
      syncAccountAndTenant(cleanUid, cleanGid);
    }
  }
  return { ownerId: cleanUid, guildId: cleanGid || (acc ? acc.guildId : ""), acc, tenant };
};

const getScriptsForGuild = (guildId = "", ownerDiscordId = "") => {
  const cleanUid = sanitizeSnowflakeId(ownerDiscordId || "");
  if (!cleanUid) return [];

  const { acc, tenant } = resolveScopedWorkspace(guildId, cleanUid);
  const collected = [];
  const seenIds = new Set();

  const addScriptsFrom = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const sid = sanitizeText(item.id, "");
      const sname = sanitizeText(item.name, "");
      if (!sid || !sname || seenIds.has(sid)) continue;
      seenIds.add(sid);
      collected.push(item);
    }
  };

  if (acc) addScriptsFrom(acc.scripts);
  if (tenant && (!tenant.ownerDiscordId || tenant.ownerDiscordId === cleanUid)) {
    addScriptsFrom(tenant.scripts);
  }

  return collected;
};

const getAllKnownScriptsAcrossState = (guildId = "", ownerDiscordId = "") => {
  const combined = [];
  const seenIds = new Set();

  const pushUnique = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const sid = sanitizeText(item.id, "");
      const sname = sanitizeText(item.name, "");
      if (!sid || !sname || seenIds.has(sid)) continue;
      seenIds.add(sid);
      combined.push(item);
    }
  };

  pushUnique(getScriptsForGuild(guildId, ownerDiscordId));
  if (APP_STATE.accounts && typeof APP_STATE.accounts === "object") {
    for (const accRec of Object.values(APP_STATE.accounts)) {
      if (accRec) pushUnique(accRec.scripts);
    }
  }
  if (APP_STATE.tenants && typeof APP_STATE.tenants === "object") {
    for (const tRec of Object.values(APP_STATE.tenants)) {
      if (tRec) pushUnique(tRec.scripts);
    }
  }
  if (Array.isArray(APP_STATE.scripts)) {
    pushUnique(APP_STATE.scripts);
  }
  return combined;
};

const getKeysForGuild = (guildId = "", ownerDiscordId = "") => {
  const cleanUid = sanitizeSnowflakeId(ownerDiscordId || "");
  const cleanGid = sanitizeSnowflakeId(guildId || "");
  if (!cleanUid && !cleanGid) return [];

  const { acc, tenant } = cleanUid
    ? resolveScopedWorkspace(cleanGid, cleanUid)
    : { acc: null, tenant: getTenantRecordByGuildId(cleanGid, false, "") };
  const collected = [];
  const seenKeys = new Set();

  const addKeysFrom = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const uniqueKey = sanitizeText(item.code || item.id, "").toUpperCase();
      if (!uniqueKey || seenKeys.has(uniqueKey)) continue;
      seenKeys.add(uniqueKey);
      collected.push(item);
    }
  };

  if (acc) addKeysFrom(acc.keys);
  if (tenant && (!cleanUid || !tenant.ownerDiscordId || tenant.ownerDiscordId === cleanUid)) {
    addKeysFrom(tenant.keys);
  }

  return collected;
};

const getWhitelistForGuild = (guildId = "", ownerDiscordId = "") => {
  const cleanUid = sanitizeSnowflakeId(ownerDiscordId || "");
  const cleanGid = sanitizeSnowflakeId(guildId || "");
  if (!cleanUid && !cleanGid) return [];

  const { acc, tenant } = cleanUid
    ? resolveScopedWorkspace(cleanGid, cleanUid)
    : { acc: null, tenant: getTenantRecordByGuildId(cleanGid, false, "") };
  const collected = [];
  const seen = new Set();

  const addWlFrom = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item || typeof item !== "object" || !item.discordId) continue;
      const k = `${item.discordId}::${item.scriptId || "default"}`;
      if (seen.has(k)) continue;
      seen.add(k);
      collected.push(item);
    }
  };

  if (acc) addWlFrom(acc.whitelist);
  if (tenant && (!cleanUid || !tenant.ownerDiscordId || tenant.ownerDiscordId === cleanUid)) {
    addWlFrom(tenant.whitelist);
  }
  return collected;
};

const getBlacklistForGuild = (guildId = "", ownerDiscordId = "") => {
  const { acc, tenant } = resolveScopedWorkspace(guildId, ownerDiscordId);
  if (acc) return acc.blacklist;
  if (tenant && Array.isArray(tenant.blacklist)) return tenant.blacklist;
  return [];
};

const getPanelDesignForGuild = (guildId = "", ownerDiscordId = "") => {
  const { acc, tenant } = resolveScopedWorkspace(guildId, ownerDiscordId);
  if (acc && acc.panelDesign) return normalizePanelDesign(acc.panelDesign);
  if (tenant && tenant.panelDesign) return normalizePanelDesign(tenant.panelDesign);
  return normalizePanelDesign(DEFAULT_PANEL_DESIGN);
};

const getEffectivePlanForGuild = (guildId = "", ownerDiscordId = "") => {
  const { acc, tenant } = resolveScopedWorkspace(guildId, ownerDiscordId);
  const source = acc || tenant;
  if (source) {
    const boundApiKey = sanitizeText(source.activeApiKeyCode, "");
    if (boundApiKey) {
      const keyRec = (APP_STATE.apiKeys || []).find(
        (k) => String(k.code || "").toUpperCase() === boundApiKey.toUpperCase()
      );
      if (keyRec && !keyRec.revoked) {
        const normalized = normalizePlanId(keyRec.planId);
        source.activePlan = normalized;
        return normalized;
      }
    }
    return normalizePlanId(source.activePlan || "free");
  }
  return "free";
};

const exchangeOAuthCodeForDiscordAccount = async (code, redirectUri) => {
  const clientId = sanitizeText(process.env.DISCORD_CLIENT_ID || DEFAULT_CLIENT_ID, "");
  const clientSecret = sanitizeText(process.env.DISCORD_CLIENT_SECRET || "", "");
  if (!code || !clientId || !clientSecret || !redirectUri) {
    return null;
  }

  try {
    const formParams = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri
    }).toString();

    const tokenData = await new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: "discord.com",
          port: 443,
          path: "/api/v10/oauth2/token",
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "Content-Length": Buffer.byteLength(formParams),
            "User-Agent": "SADO-PROTECT-OAuth2"
          }
        },
        (res) => {
          let buf = "";
          res.on("data", (c) => (buf += c));
          res.on("end", () => {
            if (res.statusCode >= 200 && res.statusCode < 300) {
              try {
                resolve(JSON.parse(buf));
              } catch (e) {
                reject(e);
              }
            } else {
              reject(new Error(`Token exchange ${res.statusCode}`));
            }
          });
        }
      );
      req.on("error", reject);
      req.write(formParams);
      req.end();
    });

    if (tokenData && tokenData.access_token) {
      const userData = await httpsJsonRequest("https://discord.com/api/v10/users/@me", "GET", null, {
        Authorization: `Bearer ${tokenData.access_token}`
      });

      if (userData && userData.id) {
        const userId = String(userData.id);
        const username = sanitizeText(userData.username, "Discord User");
        const displayName = sanitizeText(userData.global_name || userData.username, username);
        const avatarUrl = userData.avatar
          ? `https://cdn.discordapp.com/avatars/${userId}/${userData.avatar}.png?size=128`
          : "";

        return {
          userId,
          username,
          displayName,
          avatarUrl,
          connectedAt: new Date().toISOString()
        };
      }
    }
  } catch (_err) {}

  return null;
};

const GUILD_INFO_CACHE = new Map();

const fetchGuildInfoFromDiscord = async (guildId) => {
  const cleanId = sanitizeSnowflakeId(guildId);
  if (!cleanId) return null;

  const cached = GUILD_INFO_CACHE.get(cleanId);
  if (cached && cached.until > Date.now()) return cached.value;

  try {
    const res = await discordApiRequest(`/guilds/${cleanId}`, "GET");
    if (res && res.data && res.data.id) {
      const realName = sanitizeText(res.data.name, "");
      if (realName) {
        const value = {
          id: String(res.data.id),
          name: realName,
          icon: res.data.icon || ""
        };
        GUILD_INFO_CACHE.set(cleanId, { value, until: Date.now() + 10 * 60 * 1000 });
        return value;
      }
    }
  } catch (err) {
    // Previously swallowed silently, which made a permanently-wrong guild ID
    // (bot not actually a member, wrong ID pasted, bad token) indistinguishable
    // from a transient rate-limit -- both just showed "Server (xxxx)" forever
    // with nothing in the logs to tell them apart.
    const code = err && err.statusCode;
    const reason =
      code === 403
        ? "bot bu serverin üzvü deyil (403 Missing Access) -- botu bu serverə invite et"
        : code === 404
        ? "bu ID ilə server tapılmadı (404) -- Server ID-ni yoxla"
        : code === 401
        ? "bot token etibarsızdır (401)"
        : code === 429
        ? "Discord rate-limit (429), bir az sonra özü düzələcək"
        : `${code || "?"} ${(err && err.message) || "naməlum xəta"}`;
    console.error(`[guild-name] guildId=${cleanId} fetch FAILED: ${reason}`);
    GUILD_INFO_CACHE.set(cleanId, {
      value: null,
      until: Date.now() + (code === 429 ? 2 : 10) * 60 * 1000,
      lastErrorReason: reason
    });
    return null;
  }
  console.error(`[guild-name] guildId=${cleanId} fetch returned no usable data`);
  GUILD_INFO_CACHE.set(cleanId, { value: null, until: Date.now() + 2 * 60 * 1000 });
  return null;
};

const getLastGuildNameFetchError = (guildId) => {
  const cleanId = sanitizeSnowflakeId(guildId);
  const cached = cleanId ? GUILD_INFO_CACHE.get(cleanId) : null;
  return (cached && cached.lastErrorReason) || "";
};

// Stable per-script hash used only for the cosmetic "branded loader file" URL
// (/files/v4/loaders/<hash>.lua), styled after Luarmor's loader links. It is
// NOT a secret and carries no access rights by itself -- the stub it serves
// is identical for every holder of that script; the actual per-user key is
// the "script_key" global the user's own 2-line snippet sets beforehand.
// Shown to a browser/bot that opens a loader link directly instead of a
// Roblox executor. Blocks nothing it didn't already block (the real
// executor-only check is the User-Agent/Accept sniff at each call site) --
// this only replaces the old bare "-- Protected by SADO PROTECT" plaintext
// with a branded page, the same idea as Luarmor/Opium-style loader links.
const buildBrowserBlockPageHtml = () => `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>SADO PROTECT</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; height: 100%;
    background: radial-gradient(circle at 50% 20%, #0c1324 0%, #05070f 70%);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
  }
  body { display: flex; align-items: center; justify-content: center; padding: 24px; }
  .card {
    max-width: 420px; width: 100%;
    background: #10162a;
    border: 1px solid #1f2b4d;
    border-radius: 20px;
    padding: 40px 28px;
    text-align: center;
    box-shadow: 0 20px 60px rgba(0,0,0,0.5);
  }
  .icon-wrap {
    width: 68px; height: 68px;
    margin: 0 auto 24px;
    border-radius: 18px;
    background: linear-gradient(145deg, #1a2550, #101a38);
    border: 1px solid #2d3f7a;
    display: flex; align-items: center; justify-content: center;
    box-shadow: 0 0 24px rgba(59,130,246,0.35);
  }
  .icon-wrap svg { width: 30px; height: 30px; }
  h1 { color: #eef2ff; font-size: 26px; margin: 0 0 14px; font-weight: 700; }
  p { color: #9aa5c7; font-size: 15px; line-height: 1.6; margin: 0; }
  p b { color: #7eb0ff; }
</style>
</head>
<body>
  <div class="card">
    <div class="icon-wrap">
      <svg viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M6 10V8a6 6 0 1 1 12 0v2" stroke="#7eb0ff" stroke-width="1.8" stroke-linecap="round"/>
        <rect x="4.5" y="10" width="15" height="11" rx="2.5" fill="#3b82f6" fill-opacity="0.18" stroke="#3b82f6" stroke-width="1.8"/>
        <circle cx="12" cy="15" r="1.8" fill="#7eb0ff"/>
        <path d="M12 16.8v1.7" stroke="#7eb0ff" stroke-width="1.8" stroke-linecap="round"/>
      </svg>
    </div>
    <h1>Not Available</h1>
    <p>This link only runs inside a <b>Roblox executor</b>. Browsers, bots and automated tools cannot read SADO PROTECT scripts.</p>
  </div>
</body>
</html>`;

const getLoaderStubHashForScript = (scriptId) =>
  crypto.createHash("md5").update(`SADO_LOADER_V1_${scriptId}`).digest("hex");

const getScriptContentForUser = (
  guildId = "",
  userId = "",
  preferredScriptId = "",
  activeKeyCode = "",
  baseUrlOverride = "",
  ownerDiscordId = ""
) => {
  const scripts = getScriptsForGuild(guildId, ownerDiscordId);
  const chosen =
    (preferredScriptId &&
      scripts.find(
        (s) =>
          s.id === preferredScriptId ||
          sanitizeText(s.name, "").toLowerCase() === sanitizeText(preferredScriptId, "").toLowerCase()
      )) ||
    scripts[0] ||
    null;

  const scriptName = chosen ? sanitizeText(chosen.name, "SADO Script") : "SADO Script";
  const scriptIdForUrl = chosen ? chosen.id : "default";
  const baseUrl = sanitizeText(baseUrlOverride, "") || getPublicServiceBaseUrl();

  const qParams = new URLSearchParams();
  if (activeKeyCode) qParams.set("key", String(activeKeyCode));
  if (userId) qParams.set("uid", String(userId));
  if (guildId) qParams.set("gid", String(guildId));

  // Kept for backward compatibility (admin tools / stats may still read this),
  // but the user-facing snippet below no longer needs uid/gid in its URL: the
  // /loader/ endpoint already resolves the owning guild/account from the key
  // code alone when they're absent (global scan fallback, already in place).
  const loaderUrl = `${baseUrl}/loader/${encodeURIComponent(scriptIdForUrl)}?${qParams.toString()}`;
  const safeKey = sanitizeText(activeKeyCode, "").replace(/"/g, '\\"');

  // Branded, Luarmor-style 2-line loader: a static per-script file URL
  // (same for every holder of this script, carries no secret) that returns a
  // generic stub. That stub reads the "script_key" global set on line 1,
  // builds/reads the persisted client-id file (unchanged HWID logic, see the
  // /files/v4/loaders/ route), and calls the existing /loader/:scriptId
  // endpoint with key+clientid only -- same validation, same HWID bind/kick,
  // same migration-from-legacy-IP-lock behavior as before, nothing removed.
  const stubHash = getLoaderStubHashForScript(scriptIdForUrl);
  const stubUrl = `${baseUrl}/files/v4/loaders/${stubHash}.lua`;
  const safeStubUrl = stubUrl.replace(/"/g, '\\"');

  const brandedLoaderCode = `script_key="${safeKey}";\npcall(function() getgenv().script_key="${safeKey}" end);\nloadstring(game:HttpGet("${safeStubUrl}"))()`;

  return {
    scriptId: scriptIdForUrl,
    scriptName,
    code: brandedLoaderCode,
    loaderUrl
  };
};

const fetchRemoteLuaText = (targetUrlStr, redirectDepth = 0) => {
  return new Promise((resolve, reject) => {
    if (redirectDepth > 4) {
      reject(new Error("Too many redirects."));
      return;
    }
    let parsed;
    try {
      parsed = new URL(targetUrlStr);
    } catch (_e) {
      reject(new Error("Invalid script URL."));
      return;
    }
    const clientMod = parsed.protocol === "http:" ? http : https;
    const req = clientMod.get(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "http:" ? 80 : 443),
        path: `${parsed.pathname}${parsed.search}`,
        headers: {
          "User-Agent": "SADO-PROTECT-Loader/2.0"
        }
      },
      (res) => {
        if (
          res.statusCode >= 300 &&
          res.statusCode < 400 &&
          res.headers &&
          res.headers.location
        ) {
          const nextUrl = new URL(res.headers.location, parsed).toString();
          resolve(fetchRemoteLuaText(nextUrl, redirectDepth + 1));
          return;
        }
        let data = "";
        res.on("data", (chunk) => {
          data += chunk;
        });
        res.on("end", () => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve(data);
          } else {
            reject(new Error(`Remote server error (${res.statusCode})`));
          }
        });
      }
    );
    req.on("error", reject);
    req.setTimeout(10000, () => req.destroy(new Error("Remote script request timed out.")));
  });
};

const generateUniqueLicenseKeyCode = () => {
  return `SADO-HUB-${crypto.randomBytes(2).toString("hex").toUpperCase()}-${crypto
    .randomBytes(2)
    .toString("hex")
    .toUpperCase()}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
};

const buildSafeCustomId = (baseId, scriptId = "") => {
  const cleanBase = sanitizeText(baseId, "btn").slice(0, 60);
  const cleanScript = sanitizeText(scriptId, "").slice(0, 32);
  if (!cleanScript) return cleanBase;
  const combined = `${cleanBase}::${cleanScript}`;
  return combined.length <= 100 ? combined : cleanBase;
};

// ================= SADO UI (Discord Components V2) =================
// Set PANEL_STYLE=classic env to go back to the old embed panel.
const SADO_V2_FLAG = 1 << 15; // IS_COMPONENTS_V2
const SADO_EPHEMERAL = 64;
const SADO_COLORS = {
  brand: 0x8b5cf6,
  success: 0x22c55e,
  danger: 0xef4444,
  warning: 0xf59e0b,
  info: 0x3b82f6
};
const sadoUseV2 = () => String(process.env.PANEL_STYLE || "").toLowerCase() !== "classic";
const sadoText = (content) => ({ type: 10, content: String(content || "").slice(0, 3900) });
const sadoSep = (big = false) => ({ type: 14, divider: true, spacing: big ? 2 : 1 });
const sadoGap = () => ({ type: 14, divider: false, spacing: 1 });
const sadoBox = (accent, children) => ({
  type: 17,
  accent_color: accent,
  components: children.filter(Boolean)
});
const sadoBtn = (customId, label, style, emoji) => {
  const b = { type: 2, custom_id: customId, label: String(label).slice(0, 80), style };
  if (emoji) b.emoji = { name: emoji };
  return b;
};
// Ephemeral reply card: title, body lines, accent colour, optional button rows
const sadoReply = (accent, title, body, rows = []) => {
  if (!sadoUseV2()) {
    const plain = `${title}\n${body}`.slice(0, 1990);
    const data = { content: plain, flags: SADO_EPHEMERAL };
    if (rows.length) data.components = rows;
    return { type: 4, data };
  }
  return {
    type: 4,
    data: {
      flags: SADO_EPHEMERAL | SADO_V2_FLAG,
      components: [
        sadoBox(accent, [
          sadoText(`### ${title}`),
          sadoSep(),
          sadoText(body),
          ...rows,
          sadoText(`-# 🛡️ SADO PROTECT • <t:${Math.floor(Date.now() / 1000)}:R>`)
        ])
      ]
    }
  };
};
const sadoCountLicensed = (guildId, ownerDiscordId, scriptId) => {
  try {
    const ids = new Set();
    for (const w of getWhitelistForGuild(guildId, ownerDiscordId) || []) {
      if (w && w.discordId && !isKeyOrWlRecordExpired(w) && doesRecordMatchTargetScript(w.scriptId, scriptId)) ids.add(String(w.discordId));
    }
    for (const k of getKeysForGuild(guildId, ownerDiscordId) || []) {
      if (k && k.claimedBy && !k.revoked && !isKeyOrWlRecordExpired(k) && doesRecordMatchTargetScript(k.scriptId, scriptId)) ids.add(String(k.claimedBy));
    }
    return ids.size;
  } catch (_e) {
    return 0;
  }
};

const sadoGetButtonMeta = (design, btnId, fallbackLabel, fallbackEmoji = "", fallbackStyle = 2) => {
  const buttons = design && Array.isArray(design.buttons) ? design.buttons : [];
  const found = buttons.find((b) => b && b.id === btnId);
  if (!found) {
    return {
      label: sanitizeText(fallbackLabel, "Button").slice(0, 80),
      emoji: sanitizeText(fallbackEmoji, "").slice(0, 16),
      style: normalizeButtonStyle(fallbackStyle)
    };
  }
  return {
    label: sanitizeText(found.label, fallbackLabel).slice(0, 80),
    emoji: sanitizeText(found.emoji, "").slice(0, 16),
    style: normalizeButtonStyle(found.style)
  };
};

const normalizeActivePanels = (rawList) => {
  const arr = Array.isArray(rawList) ? rawList : [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const channelId = sanitizeSnowflakeId(item && item.channelId);
    const messageId = sanitizeSnowflakeId(item && item.messageId);
    if (!channelId || !messageId) continue;
    const key = `${channelId}:${messageId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      channelId,
      messageId,
      scriptId: sanitizeText(item && item.scriptId, ""),
      updatedAt: sanitizeText(item && item.updatedAt, new Date().toISOString())
    });
  }
  return out.slice(-25);
};

const recordActivePanelMessage = (
  guildId = "",
  ownerDiscordId = "",
  channelId = "",
  messageId = "",
  scriptId = ""
) => {
  const cleanChannelId = sanitizeSnowflakeId(channelId);
  const cleanMessageId = sanitizeSnowflakeId(messageId);
  if (!cleanChannelId || !cleanMessageId) return;
  const entry = {
    channelId: cleanChannelId,
    messageId: cleanMessageId,
    scriptId: sanitizeText(scriptId, ""),
    updatedAt: new Date().toISOString()
  };
  const { acc, tenant } = resolveScopedWorkspace(guildId, ownerDiscordId);
  const existing = [
    ...((acc && Array.isArray(acc.activePanels) ? acc.activePanels : [])),
    ...((tenant && Array.isArray(tenant.activePanels) ? tenant.activePanels : []))
  ].filter((p) => !(p && p.channelId === cleanChannelId && p.messageId === cleanMessageId));
  existing.push(entry);
  const nextList = normalizeActivePanels(existing);
  if (acc) acc.activePanels = nextList;
  if (tenant) tenant.activePanels = nextList;
  syncAccountAndTenant(ownerDiscordId, guildId);
  saveAppStateToDisk();
};

const buildPanelMessagePayload = (guildId = "", scriptId = "", ownerDiscordId = "") => {
  const design = getPanelDesignForGuild(guildId, ownerDiscordId);
  const scripts = getScriptsForGuild(guildId, ownerDiscordId);
  const selectedScript = scriptId
    ? scripts.find(
        (s) =>
          s.id === scriptId ||
          sanitizeText(s.name, "").toLowerCase() === sanitizeText(scriptId, "").toLowerCase()
      )
    : null;

  const rowsMap = new Map();
  (design.buttons || []).forEach((btn, index) => {
    const perRow = sadoUseV2() ? 2 : 5;
    const rowIdx = Math.min(4, Math.floor(index / perRow));
    if (!rowsMap.has(rowIdx)) rowsMap.set(rowIdx, []);
    const btnObj = {
      type: 2,
      custom_id: buildSafeCustomId(btn.id, selectedScript ? selectedScript.id : ""),
      label: sanitizeText(btn.label, "Button").slice(0, 80),
      style: normalizeButtonStyle(btn.style)
    };
    if (btn.emoji) {
      btnObj.emoji = { name: btn.emoji };
    }
    rowsMap.get(rowIdx).push(btnObj);
  });

  const components = Array.from(rowsMap.values()).map((comps) => ({
    type: 1,
    components: comps
  }));

  if (!sadoUseV2()) {
    const embed = {
      title: selectedScript
        ? `${design.title} • ${selectedScript.name}`.slice(0, 256)
        : design.title.slice(0, 256),
      description: (selectedScript
        ? `**Selected Script:** \`${selectedScript.name}\`\n\n${design.description}`
        : design.description
      ).slice(0, 4000),
      color: design.color,
      footer: { text: design.footerText.slice(0, 2048) }
    };
    if (design.imageUrl) embed.image = { url: design.imageUrl };
    return {
      embeds: [embed],
      components
    };
  }

  const now = Math.floor(Date.now() / 1000);
  const accent = design.color && design.color !== 3899382 ? design.color : SADO_COLORS.brand;

  const redeemMeta = sadoGetButtonMeta(design, "btn_redeem_key", "Redeem Key", "🔑", 1);
  const getScriptMeta = sadoGetButtonMeta(design, "btn_get_script", "Get Script", "📜", 3);
  const resetMeta = sadoGetButtonMeta(design, "btn_reset_hwid", "Reset HWID", "⚙️", 4);
  const statsMeta = sadoGetButtonMeta(design, "btn_stats", "My Stats", "📊", 2);

  const fmtStep = (num, meta, desc) =>
    `\`${num}\` ${meta.emoji ? `${meta.emoji} ` : ""}**${meta.label}** — ${desc}`;

  const children = [];
  if (design.imageUrl) {
    children.push({ type: 12, items: [{ media: { url: design.imageUrl } }] });
  }
  const subtitleText = selectedScript
    ? `-# ${selectedScript.name} • Key system • HWID lock`
    : `-# Premium script protection • Key system • HWID lock`;

  children.push(
    sadoText(`# 🛡️ ${design.title}\n${subtitleText}`),
    sadoSep(),
    sadoText(design.description),
    sadoGap(),
    sadoText(
      "**How it works**\n" +
        fmtStep(1, redeemMeta, "activate your license") + "\n" +
        fmtStep(2, getScriptMeta, "receive your personal loader") + "\n" +
        fmtStep(3, resetMeta, "moved to a new device? reset here") + "\n" +
        fmtStep(4, statsMeta, "check your key, time left & HWID")
    ),
    sadoSep(true),
    ...components,
    sadoSep(),
    sadoText(`-# ${design.footerText} • Updated <t:${now}:R>`)
  );

  return {
    flags: SADO_V2_FLAG,
    components: [sadoBox(accent, children)]
  };
};

const sendPanelMessageToChannel = async (
  channelId,
  guildId = "",
  scriptId = "",
  ownerDiscordId = ""
) => {
  const targetChannelId = sanitizeSnowflakeId(channelId);
  if (!targetChannelId) {
    throw new Error("Invalid target channel ID.");
  }

  const payload = buildPanelMessagePayload(guildId, scriptId, ownerDiscordId);
  const res = await discordApiRequest(`/channels/${targetChannelId}/messages`, "POST", payload);
  const msgData = res && res.data ? res.data : null;
  if (msgData && msgData.id) {
    recordActivePanelMessage(guildId, ownerDiscordId, targetChannelId, msgData.id, scriptId);
  }
  return msgData;
};

const refreshActivePanelsForWorkspace = async (
  guildId = "",
  ownerDiscordId = "",
  changedScriptId = ""
) => {
  const { acc, tenant } = resolveScopedWorkspace(guildId, ownerDiscordId);
  const combined = normalizeActivePanels([
    ...((acc && Array.isArray(acc.activePanels) ? acc.activePanels : [])),
    ...((tenant && Array.isArray(tenant.activePanels) ? tenant.activePanels : []))
  ]);
  if (combined.length === 0) {
    return { updated: 0, removed: 0, failed: 0, total: 0 };
  }

  const filterScriptId = sanitizeText(changedScriptId, "");
  let updated = 0;
  let removed = 0;
  let failed = 0;
  const kept = [];

  for (const panel of combined) {
    const shouldUpdate =
      !filterScriptId || !panel.scriptId || panel.scriptId === filterScriptId;
    if (!shouldUpdate) {
      kept.push(panel);
      continue;
    }
    try {
      const payload = buildPanelMessagePayload(guildId, panel.scriptId, ownerDiscordId);
      await discordApiRequest(
        `/channels/${panel.channelId}/messages/${panel.messageId}`,
        "PATCH",
        payload
      );
      kept.push({ ...panel, updatedAt: new Date().toISOString() });
      updated += 1;
    } catch (err) {
      const status = Number((err && err.statusCode) || 0);
      const errMsg = String((err && err.message) || "");
      const isGone =
        status === 404 ||
        errMsg.includes("10008") ||
        errMsg.includes("10003") ||
        /Unknown (Message|Channel)/i.test(errMsg);
      if (isGone) {
        removed += 1;
      } else {
        failed += 1;
        kept.push(panel);
      }
    }
  }

  const nextPanels = normalizeActivePanels(kept);
  if (acc) acc.activePanels = nextPanels;
  if (tenant) tenant.activePanels = nextPanels;
  if (removed > 0 || updated > 0) {
    syncAccountAndTenant(ownerDiscordId, guildId);
    saveAppStateToDisk();
  }
  return { updated, removed, failed, total: combined.length };
};

const parseCustomIdAndScript = (rawCustomId = "") => {
  const parts = String(rawCustomId || "").split("::");
  return {
    baseId: sanitizeText(parts[0], ""),
    boundScriptId: sanitizeText(parts[1] || "", "")
  };
};

const collectRoleMemberIdsSafe = async (guildId, roleId) => {
  const cleanGid = sanitizeSnowflakeId(guildId);
  const cleanRoleId = sanitizeSnowflakeId(roleId);
  const foundIds = new Set();
  if (!cleanGid || !cleanRoleId) return foundIds;

  try {
    const listRes = await Promise.race([
      discordApiRequest(`/guilds/${cleanGid}/members?limit=1000`, "GET"),
      sleepMs(2500).then(() => null)
    ]);
    const listArr = Array.isArray(listRes && listRes.data) ? listRes.data : [];
    for (const m of listArr) {
      const mUid = sanitizeSnowflakeId(m && m.user && m.user.id);
      const rolesArr = Array.isArray(m && m.roles) ? m.roles : [];
      if (mUid && rolesArr.includes(cleanRoleId)) {
        foundIds.add(mUid);
      }
    }
  } catch (_err) {}

  if (foundIds.size === 0) {
    try {
      const searchRes = await Promise.race([
        discordApiRequest(
          `/guilds/${cleanGid}/members/search?query=${encodeURIComponent("a")}&limit=1000`,
          "GET"
        ),
        sleepMs(2000).then(() => null)
      ]);
      const searchArr = Array.isArray(searchRes && searchRes.data) ? searchRes.data : [];
      for (const m of searchArr) {
        const mUid = sanitizeSnowflakeId(m && m.user && m.user.id);
        const rolesArr = Array.isArray(m && m.roles) ? m.roles : [];
        if (mUid && rolesArr.includes(cleanRoleId)) {
          foundIds.add(mUid);
        }
      }
    } catch (_err2) {}
  }

  return foundIds;
};

const NO_SCRIPT_CHOICE_VALUE = "__no_script__";

const handleDiscordInteraction = async (interaction) => {
  if (!interaction || !interaction.id || !interaction.token) return;
  const interactionId = String(interaction.id);
  const interactionToken = String(interaction.token);
  const interactionType = Number(interaction.type);
  const guildId = sanitizeSnowflakeId(interaction.guild_id || "");
  const memberUser = (interaction.member && interaction.member.user) || interaction.user || {};
  const actorId = sanitizeSnowflakeId(memberUser.id || "");
  const actorTag = sanitizeText(
    memberUser.global_name || memberUser.username || `User_${actorId}`,
    `User_${actorId}`
  );

  if (interactionType === 4) {
    try {
      const focusedOption = Array.isArray(interaction.data && interaction.data.options)
        ? interaction.data.options.find((o) => o && o.focused)
        : null;
      const typedQuery = focusedOption
        ? String(focusedOption.value || "").trim().toLowerCase()
        : "";

      const candidateScripts = [];
      const seenScriptIds = new Set();
      const pushUniqueScripts = (list) => {
        if (!Array.isArray(list)) return;
        for (const s of list) {
          if (!s || typeof s !== "object") continue;
          const sid = sanitizeText(s.id, "");
          const sname = sanitizeText(s.name, "");
          if (!sid || !sname || seenScriptIds.has(sid)) continue;
          seenScriptIds.add(sid);
          candidateScripts.push(s);
        }
      };

      const rawGuildOwnerId = guildId ? resolveOwnerDiscordIdForGuild(guildId) : "";
      if (rawGuildOwnerId && APP_STATE.accounts && APP_STATE.accounts[rawGuildOwnerId]) {
        pushUniqueScripts(APP_STATE.accounts[rawGuildOwnerId].scripts);
      }
      if (actorId && APP_STATE.accounts && APP_STATE.accounts[actorId]) {
        pushUniqueScripts(APP_STATE.accounts[actorId].scripts);
      }
      if (guildId && APP_STATE.tenants && APP_STATE.tenants[guildId]) {
        pushUniqueScripts(APP_STATE.tenants[guildId].scripts);
      }
      if (candidateScripts.length === 0) {
        if (APP_STATE.accounts && typeof APP_STATE.accounts === "object") {
          for (const accRec of Object.values(APP_STATE.accounts)) {
            if (accRec) pushUniqueScripts(accRec.scripts);
          }
        }
        if (APP_STATE.tenants && typeof APP_STATE.tenants === "object") {
          for (const tRec of Object.values(APP_STATE.tenants)) {
            if (tRec) pushUniqueScripts(tRec.scripts);
          }
        }
        pushUniqueScripts(APP_STATE.scripts);
      }

      // Discord rules: name 1-100 chars, value 1-100 chars, max 25 choices.
      // value = script ID (unique), name = script name (what the user sees).
      let filteredChoices = candidateScripts
        .filter((s) => {
          if (!typedQuery) return true;
          const n = sanitizeText(s.name, "").toLowerCase();
          return n.includes(typedQuery) || String(s.id).toLowerCase().includes(typedQuery);
        })
        .slice(0, 25)
        .map((s) => ({
          name: sanitizeText(s.name, "Script").slice(0, 100),
          value: sanitizeText(s.id, "").slice(0, 100)
        }))
        .filter((c) => c.name.length > 0 && c.value.length > 0);

      if (filteredChoices.length === 0) {
        filteredChoices = [
          {
            name: candidateScripts.length === 0
              ? "No scripts found - add one in the dashboard first"
              : "No script matches your search",
            value: NO_SCRIPT_CHOICE_VALUE
          }
        ];
      }

      console.log(
        `[autocomplete] guild=${guildId || "-"} user=${actorId || "-"} ` +
          `known=${candidateScripts.length} returned=${filteredChoices.length}`
      );

      await respondToDiscordInteraction(interactionId, interactionToken, {
        type: 8,
        data: {
          choices: filteredChoices
        }
      });
    } catch (acErr) {
      console.error(
        "[autocomplete] FAILED:",
        acErr && acErr.message ? acErr.message : acErr
      );
    }
    return;
  }

  const guildOwnerId = guildId ? resolveOwnerDiscordIdForGuild(guildId) : "";
  const effectiveOwnerId = guildOwnerId || actorId || "";

  if (guildId && actorId && !guildOwnerId) {
    const tRec = getTenantRecordByGuildId(guildId, true, actorId);
    if (tRec && !tRec.ownerDiscordId) {
      tRec.ownerDiscordId = actorId;
      syncAccountAndTenant(actorId, guildId);
      saveAppStateToDisk();
    }
  }

  try {
    if (interactionType === 2) {
      const cmdName = sanitizeText(interaction.data && interaction.data.name, "").toLowerCase();
      const optionsArr = Array.isArray(interaction.data && interaction.data.options)
        ? interaction.data.options
        : [];
      const getOpt = (optName) => {
        const found = optionsArr.find((o) => o && o.name === optName);
        if (!found || found.value === NO_SCRIPT_CHOICE_VALUE) return undefined;
        return found.value;
      };

      if (!actorId) {
        await respondToDiscordInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            content: "❌ Could not determine your Discord User ID.",
            flags: 64
          }
        });
        return;
      }

      if (guildId && !isGuildIdValidAndAuthorized(guildId, actorId)) {
        await respondToDiscordInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            content: `❌ This Server ID (\`${guildId}\`) belongs to a different owner account. Action denied.`,
            flags: 64
          }
        });
        return;
      }

      const blList = getBlacklistForGuild(guildId, effectiveOwnerId);
      if (blList.some((b) => String(b.discordId) === actorId)) {
        await respondToDiscordInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            content: "⛔ You are blacklisted and cannot use this system.",
            flags: 64
          }
        });
        return;
      }

      if (cmdName === "panel") {
        const chosenScriptRaw = sanitizeText(String(getOpt("script") || ""), "");
        const scopedScripts = getScriptsForGuild(guildId, effectiveOwnerId);
        const matchedScript = chosenScriptRaw
          ? scopedScripts.find(
              (s) =>
                String(s.id || "") === chosenScriptRaw ||
                sanitizeText(s.name, "").toLowerCase() === chosenScriptRaw.toLowerCase()
            ) || null
          : null;

        if (chosenScriptRaw && !matchedScript) {
          await respondToDiscordInteraction(interactionId, interactionToken, {
            type: 4,
            data: {
              content: `❌ Script \`${chosenScriptRaw}\` was not found in your account/server (ID check).`,
              flags: 64
            }
          });
          return;
        }

        const targetChannelId = sanitizeSnowflakeId(interaction.channel_id || "");
        if (!targetChannelId) {
          await respondToDiscordInteraction(interactionId, interactionToken, {
            type: 4,
            data: {
              content: "❌ Could not determine target channel ID.",
              flags: 64
            }
          });
          return;
        }

        await respondToDiscordInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            content: `⏳ Sending panel (<@${actorId}> / ID: \`${actorId}\`) to <#${targetChannelId}>...`,
            flags: 64
          }
        });

        await sendPanelMessageToChannel(
          targetChannelId,
          guildId,
          matchedScript ? matchedScript.id : "",
          effectiveOwnerId
        );
        appendAuditLog(
          "SLASH_PANEL",
          `By=${actorId} Channel=${targetChannelId} Script=${matchedScript ? matchedScript.name : "Default"}`,
          guildId,
          effectiveOwnerId
        );
        return;
      }

      if (cmdName === "freemode") {
        if (!isAdminOrOwnerUser(guildId, actorId)) {
          await respondToDiscordInteraction(interactionId, interactionToken, {
            type: 4,
            data: {
              content: `❌ You do not have permission to manage Free Mode (ID: \`${actorId}\`).`,
              flags: 64
            }
          });
          return;
        }

        const modeAction = sanitizeText(String(getOpt("mode") || "on"), "on").toLowerCase();
        const durationChoice = sanitizeText(String(getOpt("duration") || "1h"), "1h").toLowerCase();
        const chosenScriptRaw = sanitizeText(String(getOpt("script") || ""), "");
        const scopedScripts = getScriptsForGuild(guildId, effectiveOwnerId);
        const matchedScript = chosenScriptRaw
          ? scopedScripts.find(
              (s) =>
                String(s.id || "") === chosenScriptRaw ||
                sanitizeText(s.name, "").toLowerCase() === chosenScriptRaw.toLowerCase()
            ) || null
          : null;

        if (chosenScriptRaw && !matchedScript) {
          await respondToDiscordInteraction(interactionId, interactionToken, {
            type: 4,
            data: {
              content: `❌ Script \`${chosenScriptRaw}\` was not found in your dashboard.`,
              flags: 64
            }
          });
          return;
        }

        if (modeAction === "off" || modeAction === "disable") {
          setFreeModeForWorkspace(guildId, effectiveOwnerId, {
            enabled: false,
            scriptId: "",
            durationPreset: "1h",
            durationLabel: "1 Hour",
            expiresAt: "",
            enabledBy: actorId,
            updatedAt: new Date().toISOString()
          });
          appendAuditLog("FREEMODE_OFF", `By=${actorId}`, guildId, effectiveOwnerId);
          await respondToDiscordInteraction(interactionId, interactionToken, {
            type: 4,
            data: {
              content: `🔒 **Free Mode Disabled!**\nOnly whitelisted users or valid license key holders can access the script now.`,
              flags: 64
            }
          });
          return;
        }

        const durMeta = resolveDurationPresetMeta(
          durationChoice === "lifetime" ? "1h" : durationChoice
        );
        const expiresAt =
          durMeta.ms > 0 ? new Date(Date.now() + durMeta.ms).toISOString() : "";
        const enabledFm = setFreeModeForWorkspace(guildId, effectiveOwnerId, {
          enabled: true,
          scriptId: matchedScript ? String(matchedScript.id) : "",
          durationPreset: durMeta.id,
          durationLabel: durMeta.label,
          expiresAt,
          enabledBy: actorId,
          updatedAt: new Date().toISOString()
        });

        appendAuditLog(
          "FREEMODE_ON",
          `Duration=${durMeta.label} Script=${matchedScript ? matchedScript.name : "All"} By=${actorId}`,
          guildId,
          effectiveOwnerId
        );

        await respondToDiscordInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            content:
              `🎉 **Free Mode Enabled!**\n` +
              `• **Duration:** \`${durMeta.label}\` (${formatFreeModeRemaining(enabledFm)})\n` +
              `• **Target Script:** \`${matchedScript ? matchedScript.name : "All Scripts"}\`\n` +
              `Everyone can now click **Get Script** on the panel and use the script without a key!`,
            flags: 64
          }
        });
        return;
      }

      if (cmdName === "key") {
        const inputKey = sanitizeText(String(getOpt("key") || ""), "").toUpperCase();
        if (!inputKey) {
          await respondToDiscordInteraction(interactionId, interactionToken, {
            type: 4,
            data: {
              content: "❌ Please enter a valid license key.",
              flags: 64
            }
          });
          return;
        }

        let targetOwnerForKey = effectiveOwnerId;
        let targetGuildForKey = guildId;
        let foundKey = getKeysForGuild(guildId, effectiveOwnerId).find(
          (k) => String(k.code || "").toUpperCase() === inputKey && !k.revoked
        );

        if (!foundKey && APP_STATE.accounts && typeof APP_STATE.accounts === "object") {
          for (const [accUid, accRec] of Object.entries(APP_STATE.accounts)) {
            const match = (Array.isArray(accRec && accRec.keys) ? accRec.keys : []).find(
              (k) => String(k.code || "").toUpperCase() === inputKey && !k.revoked
            );
            if (match) {
              foundKey = match;
              targetOwnerForKey = accUid;
              targetGuildForKey = sanitizeSnowflakeId((accRec && accRec.guildId) || guildId);
              break;
            }
          }
        }

        if (!foundKey && APP_STATE.tenants && typeof APP_STATE.tenants === "object") {
          for (const [tGid, tRec] of Object.entries(APP_STATE.tenants)) {
            const match = (Array.isArray(tRec && tRec.keys) ? tRec.keys : []).find(
              (k) => String(k.code || "").toUpperCase() === inputKey && !k.revoked
            );
            if (match) {
              foundKey = match;
              targetGuildForKey = sanitizeSnowflakeId(tGid);
              targetOwnerForKey = sanitizeSnowflakeId(
                (tRec && tRec.ownerDiscordId) || targetOwnerForKey
              );
              break;
            }
          }
        }

        if (!foundKey) {
          await respondToDiscordInteraction(interactionId, interactionToken, {
            type: 4,
            data: {
              content: "❌ This license key is invalid or has been deactivated.",
              flags: 64
            }
          });
          return;
        }

        if (isKeyOrWlRecordExpired(foundKey)) {
          await respondToDiscordInteraction(interactionId, interactionToken, {
            type: 4,
            data: {
              content: "⏰ This license key has already expired.",
              flags: 64
            }
          });
          return;
        }

        if (foundKey.claimedBy && String(foundKey.claimedBy) !== actorId) {
          await respondToDiscordInteraction(interactionId, interactionToken, {
            type: 4,
            data: {
              content: `❌ This key is already bound to another Discord ID (\`${foundKey.claimedBy}\`).`,
              flags: 64
            }
          });
          return;
        }

        const scopedScripts = getAllKnownScriptsAcrossState(targetGuildForKey, targetOwnerForKey);
        const keyTargetScriptId =
          sanitizeText(foundKey.scriptId, "") ||
          (scopedScripts[0] ? sanitizeText(scopedScripts[0].id, "") : "");
        foundKey.scriptId = keyTargetScriptId;
        foundKey.claimedBy = actorId;
        foundKey.claimedByTag = actorTag;
        foundKey.claimedAt = new Date().toISOString();
        if (!foundKey.expiresAt && Number(foundKey.durationMs || 0) > 0) {
          foundKey.expiresAt = new Date(Date.now() + Number(foundKey.durationMs)).toISOString();
        }

        const { acc: keyAcc, tenant: keyTenant } = resolveScopedWorkspace(
          targetGuildForKey,
          targetOwnerForKey
        );
        const wl = getWhitelistForGuild(targetGuildForKey, targetOwnerForKey);
        const existingWlIdx = wl.findIndex(
          (w) =>
            String(w.discordId) === actorId &&
            sanitizeText(w.scriptId, "") === keyTargetScriptId
        );
        const wlRecord = {
          discordId: actorId,
          tag: actorTag,
          keyCode: foundKey.code,
          scriptId: keyTargetScriptId,
          durationPreset: foundKey.durationPreset || "lifetime",
          durationLabel: foundKey.durationLabel || "Lifetime",
          durationMs: Number(foundKey.durationMs || 0),
          expiresAt: foundKey.expiresAt || "",
          hwid: existingWlIdx >= 0 ? wl[existingWlIdx].hwid || "" : "",
          lockedHwid: existingWlIdx >= 0 ? wl[existingWlIdx].lockedHwid || "" : "",
          resetCount: existingWlIdx >= 0 ? Number(wl[existingWlIdx].resetCount || 0) : 0,
          addedAt: new Date().toISOString()
        };
        if (existingWlIdx >= 0) wl[existingWlIdx] = wlRecord;
        else wl.push(wlRecord);

        if (keyAcc) keyAcc.whitelist = wl;
        if (keyTenant) keyTenant.whitelist = wl;

        syncAccountAndTenant(targetOwnerForKey, targetGuildForKey);
        saveAppStateToDisk();
        appendAuditLog(
          "SLASH_KEY_REDEEM",
          `ID=${actorId} Key=${foundKey.code}`,
          targetGuildForKey,
          targetOwnerForKey
        );

        const targetScriptObj = scopedScripts.find((s) => s.id === keyTargetScriptId) || null;
        await respondToDiscordInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            content:
              `✅ **License Key Activated!**\n` +
              `• **Discord ID:** \`${actorId}\`\n` +
              `• **Key:** \`${foundKey.code}\`\n` +
              `• **Script:** \`${targetScriptObj ? targetScriptObj.name : keyTargetScriptId || "-"}\``,
            flags: 64
          }
        });
        return;
      }

      if (cmdName === "whitelist") {
        if (!isAdminOrOwnerUser(guildId, actorId)) {
          await respondToDiscordInteraction(interactionId, interactionToken, {
            type: 4,
            data: {
              content: `❌ You do not have permission to manage whitelist (ID: \`${actorId}\`).`,
              flags: 64
            }
          });
          return;
        }

        const chosenScriptRaw = sanitizeText(String(getOpt("script") || ""), "");
        let targetOwnerForWl = effectiveOwnerId;
        let scopedScripts = getScriptsForGuild(guildId, targetOwnerForWl);
        let matchedScript = chosenScriptRaw
          ? scopedScripts.find(
              (s) =>
                String(s.id || "") === chosenScriptRaw ||
                sanitizeText(s.name, "").toLowerCase() === chosenScriptRaw.toLowerCase()
            ) || null
          : null;

        if (!matchedScript && chosenScriptRaw && APP_STATE.accounts) {
          for (const [accUid, accRec] of Object.entries(APP_STATE.accounts)) {
            const found = (Array.isArray(accRec && accRec.scripts) ? accRec.scripts : []).find(
              (s) =>
                String(s.id || "") === chosenScriptRaw ||
                sanitizeText(s.name, "").toLowerCase() === chosenScriptRaw.toLowerCase()
            );
            if (found) {
              matchedScript = found;
              targetOwnerForWl = accUid;
              break;
            }
          }
        }

        if (!matchedScript) {
          await respondToDiscordInteraction(interactionId, interactionToken, {
            type: 4,
            data: {
              content: `❌ Script (\`${chosenScriptRaw || "-"}\`) was not found in your account/server (ID check).`,
              flags: 64
            }
          });
          return;
        }

        const rawTargetUser = sanitizeSnowflakeId(getOpt("user") || "");
        const rawTargetRole = sanitizeSnowflakeId(getOpt("role") || "");

        if (!rawTargetUser && !rawTargetRole) {
          await respondToDiscordInteraction(interactionId, interactionToken, {
            type: 4,
            data: {
              content: "❌ Please select at least one `user` or `role`.",
              flags: 64
            }
          });
          return;
        }

        const memberIdsToAdd = new Set();
        if (rawTargetUser) {
          memberIdsToAdd.add(rawTargetUser);
        }

        if (rawTargetRole && guildId) {
          const roleMemberIds = await collectRoleMemberIdsSafe(guildId, rawTargetRole);
          for (const rUid of roleMemberIds) {
            memberIdsToAdd.add(rUid);
          }
        }

        if (memberIdsToAdd.size === 0 && !rawTargetRole) {
          await respondToDiscordInteraction(interactionId, interactionToken, {
            type: 4,
            data: {
              content: "❌ No valid user IDs found for the selected user.",
              flags: 64
            }
          });
          return;
        }

        const { acc: wlAcc, tenant: wlTenant } = resolveScopedWorkspace(guildId, targetOwnerForWl);
        const wl = getWhitelistForGuild(guildId, targetOwnerForWl);
        const keys = getKeysForGuild(guildId, targetOwnerForWl);
        const addedEntries = [];
        const cleanMatchedScriptId = String(matchedScript.id || "");

        const profilesMap = new Map();
        for (const uid of memberIdsToAdd) {
          let profile = {
            discordId: uid,
            displayName: `User_${uid}`,
            username: "",
            fullLabel: `User_${uid}`,
            avatarUrl: ""
          };
          try {
            profile = await Promise.race([
              fetchDiscordUserProfile(uid),
              sleepMs(600).then(() => profile)
            ]);
          } catch (_profErr) {}
          profilesMap.set(uid, profile);
        }

        for (const uid of memberIdsToAdd) {
          const existingIdx = wl.findIndex(
            (w) =>
              String(w.discordId) === uid &&
              sanitizeText(w.scriptId, "") === cleanMatchedScriptId
          );
          const existingRec = existingIdx >= 0 ? wl[existingIdx] : null;
          const profile = profilesMap.get(uid) || {
            discordId: uid,
            displayName: `User_${uid}`,
            username: "",
            fullLabel: `User_${uid}`,
            avatarUrl: ""
          };

          let generatedKey =
            existingRec && existingRec.keyCode && existingRec.keyCode !== "MANUAL-WL"
              ? String(existingRec.keyCode)
              : "";
          if (!generatedKey) {
            generatedKey = generateUniqueLicenseKeyCode();
            while (
              keys.some(
                (k) =>
                  String(k.code || "").toUpperCase() === generatedKey.toUpperCase()
              )
            ) {
              generatedKey = generateUniqueLicenseKeyCode();
            }
          }

          const existingKeyObj = keys.find(
            (k) =>
              String(k.code || "").toUpperCase() === generatedKey.toUpperCase()
          );

          if (!existingKeyObj) {
            keys.push({
              id: `key_${crypto.randomBytes(5).toString("hex")}`,
              code: generatedKey,
              scriptId: cleanMatchedScriptId,
              claimedBy: uid,
              claimedByTag: profile.fullLabel || `User_${uid}`,
              claimedByAvatar: profile.avatarUrl || "",
              claimedAt: new Date().toISOString(),
              resetCount: 0,
              revoked: false,
              ownerDiscordId: targetOwnerForWl,
              createdAt: new Date().toISOString()
            });
          } else {
            existingKeyObj.scriptId = cleanMatchedScriptId;
            existingKeyObj.claimedBy = uid;
            existingKeyObj.claimedByTag =
              profile.fullLabel || existingKeyObj.claimedByTag || `User_${uid}`;
            existingKeyObj.claimedByAvatar =
              profile.avatarUrl || existingKeyObj.claimedByAvatar || "";
            existingKeyObj.revoked = false;
          }

          const newWlEntry = {
            discordId: uid,
            tag: profile.fullLabel || (existingRec && existingRec.tag) || `User_${uid}`,
            discordName:
              profile.fullLabel || (existingRec && existingRec.discordName) || `User_${uid}`,
            avatarUrl: profile.avatarUrl || (existingRec && existingRec.avatarUrl) || "",
            keyCode: generatedKey,
            scriptId: cleanMatchedScriptId,
            roleId: rawTargetRole || "",
            hwid: existingRec ? existingRec.hwid || "" : "",
            lockedHwid: existingRec ? existingRec.lockedHwid || "" : "",
            resetCount: existingRec ? Number(existingRec.resetCount || 0) : 0,
            addedAt: new Date().toISOString()
          };

          if (existingIdx >= 0) wl[existingIdx] = newWlEntry;
          else wl.push(newWlEntry);
          addedEntries.push({ uid, keyCode: generatedKey, label: profile.fullLabel || uid });
        }

        if (rawTargetRole && memberIdsToAdd.size === 0) {
          const existingRoleIdx = wl.findIndex(
            (w) =>
              String(w.roleId || "") === rawTargetRole &&
              sanitizeText(w.scriptId, "") === cleanMatchedScriptId
          );
          let roleKeyCode =
            existingRoleIdx >= 0 && wl[existingRoleIdx].keyCode
              ? String(wl[existingRoleIdx].keyCode)
              : generateUniqueLicenseKeyCode();
          while (
            keys.some(
              (k) => String(k.code || "").toUpperCase() === roleKeyCode.toUpperCase()
            )
          ) {
            roleKeyCode = generateUniqueLicenseKeyCode();
          }
          if (!keys.some((k) => String(k.code || "").toUpperCase() === roleKeyCode.toUpperCase())) {
            keys.push({
              id: `key_${crypto.randomBytes(5).toString("hex")}`,
              code: roleKeyCode,
              scriptId: cleanMatchedScriptId,
              claimedBy: "",
              claimedByTag: `Role @${rawTargetRole}`,
              claimedByAvatar: "",
              claimedAt: new Date().toISOString(),
              resetCount: 0,
              revoked: false,
              ownerDiscordId: targetOwnerForWl,
              createdAt: new Date().toISOString()
            });
          }
          const roleWlRec = {
            discordId: rawTargetRole,
            tag: `Role (${rawTargetRole})`,
            discordName: `Role (${rawTargetRole})`,
            avatarUrl: "",
            keyCode: roleKeyCode,
            scriptId: cleanMatchedScriptId,
            roleId: rawTargetRole,
            hwid: "",
            lockedHwid: "",
            resetCount: 0,
            addedAt: new Date().toISOString()
          };
          if (existingRoleIdx >= 0) wl[existingRoleIdx] = roleWlRec;
          else wl.push(roleWlRec);
          addedEntries.push({ uid: rawTargetRole, keyCode: roleKeyCode, label: `Role (${rawTargetRole})` });
        }

        if (wlAcc) {
          wlAcc.whitelist = wl;
          wlAcc.keys = keys;
        }
        if (wlTenant) {
          wlTenant.whitelist = wl;
          wlTenant.keys = keys;
        }

        syncAccountAndTenant(targetOwnerForWl, guildId);
        saveAppStateToDisk();
        appendAuditLog(
          "SLASH_WHITELIST_ADD",
          `Script=${matchedScript.name} Count=${addedEntries.length} Role=${rawTargetRole || "-"} User=${rawTargetUser || "-"}`,
          guildId,
          targetOwnerForWl
        );

        const summaryLines = addedEntries
          .slice(0, 10)
          .map((item) => `• <@${item.uid}> (\`${item.uid}\`) — Key: \`${item.keyCode}\``)
          .join("\n");

        await respondToDiscordInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            content: `✅ **Added to Whitelist!**\n• **Script:** \`${matchedScript.name}\`\n• **Role:** ${rawTargetRole ? `<@&${rawTargetRole}>` : "None"}\n• **Added Count:** \`${addedEntries.length}\`\n${summaryLines}`,
            flags: 64
          }
        });
        return;
      }

      if (cmdName === "unwhitelist") {
        if (!isAdminOrOwnerUser(guildId, actorId)) {
          await respondToDiscordInteraction(interactionId, interactionToken, {
            type: 4,
            data: {
              content: `❌ You do not have permission to remove whitelist entries (ID: \`${actorId}\`).`,
              flags: 64
            }
          });
          return;
        }

        const chosenScriptRaw = sanitizeText(String(getOpt("script") || ""), "");
        let targetOwnerForUnwl = effectiveOwnerId;
        let scopedScripts = getScriptsForGuild(guildId, targetOwnerForUnwl);
        let matchedScript = chosenScriptRaw
          ? scopedScripts.find(
              (s) =>
                String(s.id || "") === chosenScriptRaw ||
                sanitizeText(s.name, "").toLowerCase() === chosenScriptRaw.toLowerCase()
            ) || null
          : null;

        if (!matchedScript && chosenScriptRaw && APP_STATE.accounts) {
          for (const [accUid, accRec] of Object.entries(APP_STATE.accounts)) {
            const found = (Array.isArray(accRec && accRec.scripts) ? accRec.scripts : []).find(
              (s) =>
                String(s.id || "") === chosenScriptRaw ||
                sanitizeText(s.name, "").toLowerCase() === chosenScriptRaw.toLowerCase()
            );
            if (found) {
              matchedScript = found;
              targetOwnerForUnwl = accUid;
              break;
            }
          }
        }

        if (chosenScriptRaw && !matchedScript) {
          await respondToDiscordInteraction(interactionId, interactionToken, {
            type: 4,
            data: {
              content: `❌ Script (\`${chosenScriptRaw}\`) was not found in your account/server (ID check).`,
              flags: 64
            }
          });
          return;
        }

        const rawTargetUser = sanitizeSnowflakeId(getOpt("user") || "");
        const rawTargetRole = sanitizeSnowflakeId(getOpt("role") || "");

        if (!rawTargetUser && !rawTargetRole) {
          await respondToDiscordInteraction(interactionId, interactionToken, {
            type: 4,
            data: {
              content: "❌ Please select a `user` or `role` to remove.",
              flags: 64
            }
          });
          return;
        }

        const memberIdsToRemove = new Set();
        if (rawTargetUser) {
          memberIdsToRemove.add(rawTargetUser);
        }

        if (rawTargetRole && guildId) {
          const roleMemberIds = await collectRoleMemberIdsSafe(guildId, rawTargetRole);
          for (const rUid of roleMemberIds) {
            memberIdsToRemove.add(rUid);
          }
          memberIdsToRemove.add(rawTargetRole);
        }

        const { acc: unwlAcc, tenant: unwlTenant } = resolveScopedWorkspace(
          guildId,
          targetOwnerForUnwl
        );
        const wl = getWhitelistForGuild(guildId, targetOwnerForUnwl);
        const keys = getKeysForGuild(guildId, targetOwnerForUnwl);
        const removedKeyCodes = new Set();

        const shouldRemoveWlEntry = (w) => {
          if (!w || typeof w !== "object") return false;
          const idMatch = memberIdsToRemove.has(String(w.discordId || ""));
          const roleMatch = Boolean(rawTargetRole && String(w.roleId || "") === rawTargetRole);
          if (!idMatch && !roleMatch) return false;
          if (matchedScript) {
            const recSid = sanitizeText(w.scriptId, "");
            return !recSid || recSid === String(matchedScript.id || "");
          }
          return true;
        };

        for (const w of wl) {
          if (shouldRemoveWlEntry(w) && w.keyCode && w.keyCode !== "MANUAL-WL") {
            removedKeyCodes.add(String(w.keyCode).toUpperCase());
          }
        }

        const nextWl = wl.filter((w) => !shouldRemoveWlEntry(w));

        let keysUpdatedCount = 0;
        for (const k of keys) {
          if (!k || typeof k !== "object") continue;
          const codeUp = String(k.code || "").toUpperCase();
          const claimedMatch = memberIdsToRemove.has(String(k.claimedBy || ""));
          const recSid = sanitizeText(k.scriptId, "");
          const scriptMatch = !matchedScript || !recSid || recSid === String(matchedScript.id || "");
          if (removedKeyCodes.has(codeUp) || (claimedMatch && scriptMatch)) {
            keysUpdatedCount++;
          }
        }

        let removedCount = Math.max(wl.length - nextWl.length, keysUpdatedCount);

        if (unwlAcc) {
          unwlAcc.whitelist = (Array.isArray(unwlAcc.whitelist) ? unwlAcc.whitelist : []).filter(
            (w) => !shouldRemoveWlEntry(w)
          );
          unwlAcc.keys = (Array.isArray(unwlAcc.keys) ? unwlAcc.keys : []).filter((k) => {
            const codeUp = String((k && k.code) || "").toUpperCase();
            const claimedMatch = memberIdsToRemove.has(String((k && k.claimedBy) || ""));
            const recSid = sanitizeText(k && k.scriptId, "");
            const scriptMatch = !matchedScript || !recSid || recSid === String(matchedScript.id || "");
            return !(removedKeyCodes.has(codeUp) || (claimedMatch && scriptMatch));
          });
        }

        if (unwlTenant) {
          unwlTenant.whitelist = (
            Array.isArray(unwlTenant.whitelist) ? unwlTenant.whitelist : []
          ).filter((w) => !shouldRemoveWlEntry(w));
          unwlTenant.keys = (Array.isArray(unwlTenant.keys) ? unwlTenant.keys : []).filter((k) => {
            const codeUp = String((k && k.code) || "").toUpperCase();
            const claimedMatch = memberIdsToRemove.has(String((k && k.claimedBy) || ""));
            const recSid = sanitizeText(k && k.scriptId, "");
            const scriptMatch = !matchedScript || !recSid || recSid === String(matchedScript.id || "");
            return !(removedKeyCodes.has(codeUp) || (claimedMatch && scriptMatch));
          });
        }

        if (Array.isArray(APP_STATE.whitelist)) {
          APP_STATE.whitelist = APP_STATE.whitelist.filter((w) => !shouldRemoveWlEntry(w));
        }
        if (Array.isArray(APP_STATE.keys)) {
          APP_STATE.keys = APP_STATE.keys.filter((k) => {
            const codeUp = String((k && k.code) || "").toUpperCase();
            const claimedMatch = memberIdsToRemove.has(String((k && k.claimedBy) || ""));
            const recSid = sanitizeText(k && k.scriptId, "");
            const scriptMatch = !matchedScript || !recSid || recSid === String(matchedScript.id || "");
            return !(removedKeyCodes.has(codeUp) || (claimedMatch && scriptMatch));
          });
        }

        // The "Get Script" button (btn_get_script) does NOT only check the
        // scope resolved above when deciding access -- if it finds nothing
        // there, it falls back to scanning EVERY account and EVERY tenant in
        // the whole app for a matching record for this Discord ID + script,
        // and grants access from whichever one it finds first. That fallback
        // exists so a legitimate user isn't blocked just because the bot
        // can't tell which server/owner scope they're in -- but it also means
        // a stray duplicate record anywhere else (from an earlier account
        // merge, a prior Render data reset, etc.) silently un-does this
        // removal. So the removal has to be exhaustive too: sweep every
        // account and every tenant, not just the one scope resolved above.
        let strayRemovedCount = 0;
        const sweepRemove = (list) => {
          if (!Array.isArray(list)) return list;
          const before = list.length;
          const kept = list.filter((w) => !shouldRemoveWlEntry(w));
          strayRemovedCount += before - kept.length;
          return kept;
        };
        const sweepRemoveKeys = (list) => {
          if (!Array.isArray(list)) return list;
          const before = list.length;
          const kept = list.filter((k) => {
            const codeUp = String((k && k.code) || "").toUpperCase();
            const claimedMatch = memberIdsToRemove.has(String((k && k.claimedBy) || ""));
            const recSid = sanitizeText(k && k.scriptId, "");
            const scriptMatch = !matchedScript || !recSid || recSid === String(matchedScript.id || "");
            return !(removedKeyCodes.has(codeUp) || (claimedMatch && scriptMatch));
          });
          strayRemovedCount += before - kept.length;
          return kept;
        };
        if (APP_STATE.accounts && typeof APP_STATE.accounts === "object") {
          for (const accRec of Object.values(APP_STATE.accounts)) {
            if (!accRec || accRec === unwlAcc) continue;
            if (Array.isArray(accRec.whitelist)) accRec.whitelist = sweepRemove(accRec.whitelist);
            if (Array.isArray(accRec.keys)) accRec.keys = sweepRemoveKeys(accRec.keys);
          }
        }
        if (APP_STATE.tenants && typeof APP_STATE.tenants === "object") {
          for (const tRec of Object.values(APP_STATE.tenants)) {
            if (!tRec || tRec === unwlTenant) continue;
            if (Array.isArray(tRec.whitelist)) tRec.whitelist = sweepRemove(tRec.whitelist);
            if (Array.isArray(tRec.keys)) tRec.keys = sweepRemoveKeys(tRec.keys);
          }
        }
        if (strayRemovedCount > 0) {
          console.log(
            `[unwhitelist] swept ${strayRemovedCount} stray duplicate record(s) from other accounts/tenants ` +
              `for the same Discord ID(s) -- this is what was letting "Get Script" keep working after unwhitelist`
          );
          removedCount += strayRemovedCount;
        }

        // /whitelist (the add path, a few hundred lines up) calls
        // syncAccountAndTenant right after writing, so the account-view and
        // tenant-view copies of keys/whitelist get reconciled immediately.
        // /unwhitelist never did -- so a removal could land only on one of
        // the two copies and the other (stale) copy would still grant access
        // the next time something read from it, making the removal look like
        // it "didn't work". mergeUniqueRecordsByKey is a union, but calling it
        // here AFTER the filters above is safe: both copies have already had
        // the entry deleted, so there is nothing left for the union to bring
        // back from either side.
        syncAccountAndTenant(targetOwnerForUnwl, guildId);
        saveAppStateToDisk();

        console.log(
          `[unwhitelist] owner=${targetOwnerForUnwl || "-"} guild=${guildId || "-"} ` +
            `script=${matchedScript ? matchedScript.id : "ALL"} removedCount=${removedCount} ` +
            `accKeysAfter=${(unwlAcc && unwlAcc.keys && unwlAcc.keys.length) || 0} ` +
            `accWlAfter=${(unwlAcc && unwlAcc.whitelist && unwlAcc.whitelist.length) || 0} ` +
            `tenantKeysAfter=${(unwlTenant && unwlTenant.keys && unwlTenant.keys.length) || 0} ` +
            `tenantWlAfter=${(unwlTenant && unwlTenant.whitelist && unwlTenant.whitelist.length) || 0}`
        );

        appendAuditLog(
          "SLASH_UNWHITELIST",
          `Removed=${removedCount} Script=${matchedScript ? matchedScript.name : "All"}`,
          guildId,
          targetOwnerForUnwl
        );

        await respondToDiscordInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            content:
              `🗑️ **Unwhitelist Complete!**\n• **Removed Count:** \`${removedCount}\`\n` +
              `• **Script:** \`${matchedScript ? matchedScript.name : "All scripts"}\`\n` +
              `• Their next \`/panel\` **Get Script** will be refused, and if they are already running the script, ` +
              `the next time it calls the loader URL it will be kicked (HWID/key is re-checked on every load, ` +
              `not just once) -- it is not an instant push-kick to a session already running in memory.`,
            flags: 64
          }
        });
        return;
      }

      if (cmdName === "resethwid") {
        const wl = getWhitelistForGuild(guildId, effectiveOwnerId);
        const keys = getKeysForGuild(guildId, effectiveOwnerId);
        const userWlEntries = wl.filter((w) => String(w.discordId) === actorId);
        const userKeyEntries = keys.filter((k) => !k.revoked && String(k.claimedBy || "") === actorId);

        if (userWlEntries.length === 0 && userKeyEntries.length === 0) {
          await respondToDiscordInteraction(interactionId, interactionToken, {
            type: 4,
            data: {
              content: `❌ No active key or whitelist record found to reset HWID (ID: \`${actorId}\`).`,
              flags: 64
            }
          });
          return;
        }

        for (const item of userWlEntries) {
          item.hwid = "";
          item.lockedHwid = "";
          item.resetCount = Number(item.resetCount || 0) + 1;
        }
        for (const item of userKeyEntries) {
          item.hwid = "";
          item.lockedHwid = "";
          item.resetCount = Number(item.resetCount || 0) + 1;
        }

        syncAccountAndTenant(effectiveOwnerId, guildId);
        saveAppStateToDisk();
        appendAuditLog("SLASH_RESET_HWID", `ID=${actorId}`, guildId, effectiveOwnerId);

        await respondToDiscordInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            content: `⚙️ **HWID Reset Successful!**\n• **Discord ID:** \`${actorId}\`\nYour next execution will bind to your new device.`,
            flags: 64
          }
        });
        return;
      }

      await respondToDiscordInteraction(interactionId, interactionToken, {
        type: 4,
        data: {
          content: "ℹ️ Unknown command.",
          flags: 64
        }
      });
      return;
    }

    if (interactionType === 3) {
      const rawCustomId = sanitizeText(interaction.data && interaction.data.custom_id, "");
      const { baseId, boundScriptId } = parseCustomIdAndScript(rawCustomId);

      if (!actorId) {
        await respondToDiscordInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            content: "❌ Could not determine your User ID.",
            flags: 64
          }
        });
        return;
      }

      const blList = getBlacklistForGuild(guildId, effectiveOwnerId);
      if (blList.some((b) => String(b.discordId) === actorId)) {
        await respondToDiscordInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            content: "⛔ You are blacklisted.",
            flags: 64
          }
        });
        return;
      }

      if (baseId === "btn_redeem_key") {
        const modalCustomId = boundScriptId
          ? `modal_redeem_key::${boundScriptId}`
          : "modal_redeem_key";
        await respondToDiscordInteraction(interactionId, interactionToken, {
          type: 9,
          data: {
            custom_id: modalCustomId,
            title: "Redeem License Key",
            components: [
              {
                type: 1,
                components: [
                  {
                    type: 4,
                    custom_id: "input_license_key",
                    label: "Your License Key",
                    style: 1,
                    min_length: 4,
                    max_length: 80,
                    required: true,
                    placeholder: "SADO-HUB-XXXX-XXXX-XXXX"
                  }
                ]
              }
            ]
          }
        });
        return;
      }

      if (baseId === "btn_get_script") {
        let resolvedOwnerForScript = effectiveOwnerId;
        let resolvedGuildForScript = guildId;
        const workspaceFm = getFreeModeForWorkspace(guildId, effectiveOwnerId);
        const freeModeGranted = isFreeModeActiveForScript(workspaceFm, boundScriptId);

        let accessInfo = getUserAccessSummary(
          guildId,
          actorId,
          effectiveOwnerId,
          boundScriptId
        );

        if (!freeModeGranted && !accessInfo.hasAccess && APP_STATE.accounts && typeof APP_STATE.accounts === "object") {
          for (const [accUid, accRec] of Object.entries(APP_STATE.accounts)) {
            if (!accRec) continue;
            const tryInfo = getUserAccessSummary(
              accRec.guildId || guildId,
              actorId,
              accUid,
              boundScriptId
            );
            if (tryInfo.hasAccess) {
              accessInfo = tryInfo;
              resolvedOwnerForScript = accUid;
              resolvedGuildForScript = sanitizeSnowflakeId(accRec.guildId || guildId);
              break;
            }
          }
        }

        if (!freeModeGranted && !accessInfo.hasAccess && APP_STATE.tenants && typeof APP_STATE.tenants === "object") {
          for (const [tGid, tRec] of Object.entries(APP_STATE.tenants)) {
            if (!tRec) continue;
            const tOwner = sanitizeSnowflakeId(tRec.ownerDiscordId || effectiveOwnerId);
            const tryInfo = getUserAccessSummary(tGid, actorId, tOwner, boundScriptId);
            if (tryInfo.hasAccess) {
              accessInfo = tryInfo;
              resolvedOwnerForScript = tOwner;
              resolvedGuildForScript = sanitizeSnowflakeId(tGid);
              break;
            }
          }
        }

        const scopedScripts = getAllKnownScriptsAcrossState(
          resolvedGuildForScript,
          resolvedOwnerForScript
        );

        const activeWlEntry = accessInfo.userWl || null;
        const activeKeyEntry =
          accessInfo.userKeyObj ||
          (activeWlEntry && activeWlEntry.keyCode
            ? getKeysForGuild(resolvedGuildForScript, resolvedOwnerForScript).find(
                (k) =>
                  !k.revoked &&
                  !isKeyOrWlRecordExpired(k) &&
                  String(k.claimedBy || "") === actorId &&
                  String(k.code || "").toUpperCase() ===
                    String(activeWlEntry.keyCode || "").toUpperCase() &&
                  doesRecordMatchTargetScript(k.scriptId, boundScriptId)
              ) || null
            : null);

        const isExplicitlyWhitelisted = Boolean(
          freeModeGranted ||
            (activeWlEntry &&
              !isKeyOrWlRecordExpired(activeWlEntry) &&
              String(activeWlEntry.discordId || "") === actorId &&
              doesRecordMatchTargetScript(activeWlEntry.scriptId, boundScriptId)) ||
            (activeKeyEntry &&
              !activeKeyEntry.revoked &&
              !isKeyOrWlRecordExpired(activeKeyEntry) &&
              String(activeKeyEntry.claimedBy || "") === actorId &&
              doesRecordMatchTargetScript(activeKeyEntry.scriptId, boundScriptId))
        );

        if ((!accessInfo.hasAccess && !freeModeGranted) || !isExplicitlyWhitelisted) {
          const boundScriptObj = boundScriptId
            ? scopedScripts.find((s) => s.id === boundScriptId)
            : null;
          const missingMsg = boundScriptObj
            ? `❌ You do not have Whitelist or an active Key for **${boundScriptObj.name}**!\n• Redeem a valid key for this script or ask an admin to whitelist you for it.`
            : "❌ You are not whitelisted or do not have an active key! Ask an admin to `/whitelist` you or click **Redeem Key** first.";
          await respondToDiscordInteraction(
            interactionId,
            interactionToken,
            sadoReply(
              SADO_COLORS.danger,
              "⛔ Access denied",
              missingMsg.replace(/^❌\s*/, "") +
                "\n\n-# Tip: press **🔑 Redeem Key** on the panel to activate your license."
            )
          );
          return;
        }

        const chosenScriptId =
          boundScriptId ||
          (freeModeGranted && workspaceFm.scriptId) ||
          (activeWlEntry && accessInfo.userWl.scriptId) ||
          (activeKeyEntry && activeKeyEntry.scriptId) ||
          "";

        const keyToPass =
          accessInfo.activeKeyCode || (freeModeGranted ? "FREEMODE" : "");

        const built = getScriptContentForUser(
          resolvedGuildForScript,
          actorId,
          chosenScriptId,
          keyToPass,
          getPublicServiceBaseUrl(),
          resolvedOwnerForScript
        );

        const copyCustomId = buildSafeCustomId("btn_copy_script", chosenScriptId);
        const fmBadge = freeModeGranted && !accessInfo.hasAccess ? " • 🎉 Free Mode" : "";
        const designForReply = getPanelDesignForGuild(resolvedGuildForScript, resolvedOwnerForScript);
        const statsBtnMeta = sadoGetButtonMeta(designForReply, "btn_stats", "My Stats", "📊", 2);

        await respondToDiscordInteraction(
          interactionId,
          interactionToken,
          sadoReply(
            SADO_COLORS.success,
            `📜 ${built.scriptName}${fmBadge}`,
            `> 👤 <@${actorId}> \u2003🔑 \`${keyToPass ? keyToPass.slice(0, 9) + "•••" : "Whitelist"}\`\n\n` +
              `\`\`\`lua\n${String(built.code).slice(0, 3200)}\n\`\`\`\n` +
              `-# ⚠️ This loader is personal and HWID-locked. Do not share it.`,
            [
              {
                type: 1,
                components: [
                  sadoBtn(copyCustomId, "Copy Script", 1, "📋"),
                  sadoBtn(buildSafeCustomId("btn_stats", chosenScriptId), statsBtnMeta.label, statsBtnMeta.style, statsBtnMeta.emoji)
                ]
              }
            ]
          )
        );
        return;
      }

      if (baseId === "btn_copy_script") {
        const workspaceFm = getFreeModeForWorkspace(guildId, effectiveOwnerId);
        const freeModeGranted = isFreeModeActiveForScript(workspaceFm, boundScriptId);
        const accessInfo = getUserAccessSummary(
          guildId,
          actorId,
          effectiveOwnerId,
          boundScriptId
        );
        if (!accessInfo.hasAccess && !freeModeGranted) {
          await respondToDiscordInteraction(interactionId, interactionToken, {
            type: 4,
            data: {
              content: "❌ No active key or whitelist found for this script.",
              flags: 64
            }
          });
          return;
        }

        const chosenScriptId =
          boundScriptId ||
          (freeModeGranted && workspaceFm.scriptId) ||
          (accessInfo.userWl && accessInfo.userWl.scriptId) ||
          (accessInfo.userKeyObj && accessInfo.userKeyObj.scriptId) ||
          "";

        const keyToPass =
          accessInfo.activeKeyCode || (freeModeGranted ? "FREEMODE" : "");

        const built = getScriptContentForUser(
          guildId,
          actorId,
          chosenScriptId,
          keyToPass,
          getPublicServiceBaseUrl(),
          effectiveOwnerId
        );

        await respondToDiscordInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            content: built.code,
            flags: 64
          }
        });
        return;
      }

      if (baseId === "btn_reset_hwid") {
        const wl = getWhitelistForGuild(guildId, effectiveOwnerId);
        const keys = getKeysForGuild(guildId, effectiveOwnerId);
        const userWlEntries = wl.filter(
          (w) =>
            String(w.discordId) === actorId &&
            doesRecordMatchTargetScript(w.scriptId, boundScriptId)
        );
        const userKeyEntries = keys.filter(
          (k) =>
            !k.revoked &&
            String(k.claimedBy || "") === actorId &&
            doesRecordMatchTargetScript(k.scriptId, boundScriptId)
        );

        if (userWlEntries.length === 0 && userKeyEntries.length === 0) {
          await respondToDiscordInteraction(
            interactionId,
            interactionToken,
            sadoReply(
              SADO_COLORS.danger,
              "⛔ Nothing to reset",
              "No active key or whitelist was found for this script.\n-# Redeem a key first, then try again."
            )
          );
          return;
        }

        for (const item of userWlEntries) {
          item.hwid = "";
          item.lockedHwid = "";
          item.resetCount = Number(item.resetCount || 0) + 1;
        }
        for (const item of userKeyEntries) {
          item.hwid = "";
          item.lockedHwid = "";
          item.resetCount = Number(item.resetCount || 0) + 1;
        }

        syncAccountAndTenant(effectiveOwnerId, guildId);
        saveAppStateToDisk();
        appendAuditLog(
          "BTN_RESET_HWID",
          `ID=${actorId} Script=${boundScriptId || "All"}`,
          guildId,
          effectiveOwnerId
        );

        await respondToDiscordInteraction(interactionId, interactionToken, {
          ...sadoReply(
            SADO_COLORS.info,
            "⚙️ HWID reset successful",
            `> 👤 <@${actorId}>\n> 🔁 **Total resets:** \`${Math.max(
              0,
              ...userWlEntries.map((x) => Number(x.resetCount || 0)),
              ...userKeyEntries.map((x) => Number(x.resetCount || 0))
            )}\`\n\nYour device lock was cleared. The next device that runs the script will be locked to your key.`
          )
        });
        return;
      }

      if (baseId === "btn_stats") {
        const workspaceFm = getFreeModeForWorkspace(guildId, effectiveOwnerId);
        const freeModeGranted = isFreeModeActiveForScript(workspaceFm, boundScriptId);
        const accessInfo = getUserAccessSummary(
          guildId,
          actorId,
          effectiveOwnerId,
          boundScriptId
        );
        const boundHwid = sanitizeText(
          (accessInfo.userWl && (accessInfo.userWl.lockedHwid || accessInfo.userWl.hwid)) ||
            (accessInfo.userKeyObj && (accessInfo.userKeyObj.lockedHwid || accessInfo.userKeyObj.hwid)) ||
            "",
          ""
        );
        const statusText = accessInfo.hasAccess
          ? "Active ✅"
          : freeModeGranted
            ? `Free Mode 🎉 (${formatFreeModeRemaining(workspaceFm)})`
            : "Inactive ❌";
        const designForStats = getPanelDesignForGuild(guildId, effectiveOwnerId);
        const statsTitleMeta = sadoGetButtonMeta(designForStats, "btn_stats", "My Stats", "📊", 2);
        const statsHeading = `${statsTitleMeta.emoji ? statsTitleMeta.emoji + " " : ""}${statsTitleMeta.label}`;
        await respondToDiscordInteraction(interactionId, interactionToken, sadoReply(
          accessInfo.hasAccess ? SADO_COLORS.success : freeModeGranted ? SADO_COLORS.warning : SADO_COLORS.danger,
          statsHeading,
          `> 👤 **User** \u2003<@${actorId}>\n` +
            `> 📡 **Status** \u2003${statusText}\n` +
            `> 🔑 **Key** \u2003\`${accessInfo.activeKeyCode || (freeModeGranted ? "FREEMODE" : "None")}\`\n` +
            `> ⏳ **Time left** \u2003${accessInfo.hasAccess ? accessInfo.durationLabel : freeModeGranted ? formatFreeModeRemaining(workspaceFm) : "None"}\n` +
            `> 💻 **HWID** \u2003\`${boundHwid ? `${boundHwid.slice(0, 14)}...` : "Unbound"}\`\n` +
            `> 🔁 **Resets** \u2003\`${accessInfo.resetCount}\``
        ));
        return;
        // ---- old text kept below for reference (unreachable) ----
        await respondToDiscordInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            content:
              `📊 **Your Statistics**\n` +
              `• **Discord ID:** \`${actorId}\`\n` +
              `• **Status:** ${statusText}\n` +
              `• **Key:** \`${accessInfo.activeKeyCode || (freeModeGranted ? "FREEMODE" : "None")}\`\n` +
              `• **Duration:** ${accessInfo.hasAccess ? accessInfo.durationLabel : freeModeGranted ? formatFreeModeRemaining(workspaceFm) : "None"}\n` +
              `• **HWID:** \`${boundHwid ? `${boundHwid.slice(0, 14)}...` : "Unbound"}\`\n` +
              `• **Reset Count:** \`${accessInfo.resetCount}\``,
            flags: 64
          }
        });
        return;
      }
    }

    if (interactionType === 5) {
      const rawModalId = sanitizeText(interaction.data && interaction.data.custom_id, "");
      const { baseId, boundScriptId } = parseCustomIdAndScript(rawModalId);

      if (baseId === "modal_redeem_key") {
        let enteredKey = "";
        const rows = Array.isArray(interaction.data && interaction.data.components)
          ? interaction.data.components
          : [];
        for (const r of rows) {
          const comps = Array.isArray(r && r.components) ? r.components : [];
          for (const c of comps) {
            if (c && c.custom_id === "input_license_key") {
              enteredKey = sanitizeText(String(c.value || ""), "").toUpperCase();
            }
          }
        }

        let targetOwnerForModal = effectiveOwnerId;
        let targetGuildForModal = guildId;
        let foundKey = getKeysForGuild(guildId, effectiveOwnerId).find(
          (k) => String(k.code || "").toUpperCase() === enteredKey && !k.revoked
        );

        if (!foundKey && APP_STATE.accounts && typeof APP_STATE.accounts === "object") {
          for (const [accUid, accRec] of Object.entries(APP_STATE.accounts)) {
            const match = (Array.isArray(accRec && accRec.keys) ? accRec.keys : []).find(
              (k) => String(k.code || "").toUpperCase() === enteredKey && !k.revoked
            );
            if (match) {
              foundKey = match;
              targetOwnerForModal = accUid;
              targetGuildForModal = sanitizeSnowflakeId((accRec && accRec.guildId) || guildId);
              break;
            }
          }
        }

        if (!foundKey && APP_STATE.tenants && typeof APP_STATE.tenants === "object") {
          for (const [tGid, tRec] of Object.entries(APP_STATE.tenants)) {
            const match = (Array.isArray(tRec && tRec.keys) ? tRec.keys : []).find(
              (k) => String(k.code || "").toUpperCase() === enteredKey && !k.revoked
            );
            if (match) {
              foundKey = match;
              targetGuildForModal = sanitizeSnowflakeId(tGid);
              targetOwnerForModal = sanitizeSnowflakeId(
                (tRec && tRec.ownerDiscordId) || targetOwnerForModal
              );
              break;
            }
          }
        }

        if (!foundKey) {
          await respondToDiscordInteraction(interactionId, interactionToken, {
            type: 4,
            data: {
              content: "❌ The entered key is invalid or has been deactivated.",
              flags: 64
            }
          });
          return;
        }

        if (isKeyOrWlRecordExpired(foundKey)) {
          await respondToDiscordInteraction(interactionId, interactionToken, {
            type: 4,
            data: {
              content: "⏰ This license key has already expired.",
              flags: 64
            }
          });
          return;
        }

        if (
          boundScriptId &&
          foundKey.scriptId &&
          String(foundKey.scriptId) !== String(boundScriptId)
        ) {
          await respondToDiscordInteraction(interactionId, interactionToken, {
            type: 4,
            data: {
              content:
                "❌ This key belongs to a different script. Please enter a key for this panel's script.",
              flags: 64
            }
          });
          return;
        }

        if (foundKey.claimedBy && String(foundKey.claimedBy) !== actorId) {
          await respondToDiscordInteraction(interactionId, interactionToken, {
            type: 4,
            data: {
              content: `❌ This key is already bound to another Discord ID (\`${foundKey.claimedBy}\`).`,
              flags: 64
            }
          });
          return;
        }

        const scopedScripts = getAllKnownScriptsAcrossState(
          targetGuildForModal,
          targetOwnerForModal
        );
        const resolvedTargetScriptId =
          sanitizeText(foundKey.scriptId, "") ||
          sanitizeText(boundScriptId, "") ||
          (scopedScripts[0] ? sanitizeText(scopedScripts[0].id, "") : "");

        foundKey.scriptId = resolvedTargetScriptId;
        foundKey.claimedBy = actorId;
        foundKey.claimedByTag = actorTag;
        foundKey.claimedAt = new Date().toISOString();
        if (!foundKey.expiresAt && Number(foundKey.durationMs || 0) > 0) {
          foundKey.expiresAt = new Date(Date.now() + Number(foundKey.durationMs)).toISOString();
        }

        const { acc: modalAcc, tenant: modalTenant } = resolveScopedWorkspace(
          targetGuildForModal,
          targetOwnerForModal
        );
        const wl = getWhitelistForGuild(targetGuildForModal, targetOwnerForModal);
        const idx = wl.findIndex(
          (w) =>
            String(w.discordId) === actorId &&
            sanitizeText(w.scriptId, "") === resolvedTargetScriptId
        );
        const wlEntry = {
          discordId: actorId,
          tag: actorTag,
          keyCode: foundKey.code,
          scriptId: resolvedTargetScriptId,
          durationPreset: foundKey.durationPreset || "lifetime",
          durationLabel: foundKey.durationLabel || "Lifetime",
          durationMs: Number(foundKey.durationMs || 0),
          expiresAt: foundKey.expiresAt || "",
          hwid: idx >= 0 ? wl[idx].hwid || "" : "",
          lockedHwid: idx >= 0 ? wl[idx].lockedHwid || "" : "",
          resetCount: idx >= 0 ? Number(wl[idx].resetCount || 0) : 0,
          addedAt: new Date().toISOString()
        };
        if (idx >= 0) wl[idx] = wlEntry;
        else wl.push(wlEntry);

        if (modalAcc) modalAcc.whitelist = wl;
        if (modalTenant) modalTenant.whitelist = wl;

        syncAccountAndTenant(targetOwnerForModal, targetGuildForModal);
        saveAppStateToDisk();
        appendAuditLog(
          "MODAL_KEY_REDEEM",
          `ID=${actorId} Key=${foundKey.code}`,
          targetGuildForModal,
          targetOwnerForModal
        );

        const targetScriptObj = scopedScripts.find((s) => s.id === resolvedTargetScriptId) || null;
        await respondToDiscordInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            content:
              `✅ **Key Successfully Activated!**\n` +
              `• **Discord ID:** \`${actorId}\`\n` +
              `• **Key:** \`${foundKey.code}\`\n` +
              `• **Script:** \`${targetScriptObj ? targetScriptObj.name : resolvedTargetScriptId || "-"}\`\n` +
              `You can now click **Get Script** to retrieve your protected script.`,
            flags: 64
          }
        });
        return;
      }
    }
  } catch (err) {
    try {
      await respondToDiscordInteraction(interactionId, interactionToken, {
        type: 4,
        data: {
          content: `❌ Error: ${err.message}`,
          flags: 64
        }
      });
    } catch (_e) {}
  }
};

const buildSlashCommandsPayload = () => {
  const scriptOption = (required) => ({
    name: "script",
    description: "Select a script from your dashboard",
    type: 3,
    required,
    autocomplete: true
  });

  return [
    {
      name: "panel",
      description: "Send the license and script panel to the current channel",
      type: 1,
      options: [scriptOption(false)]
    },
    {
      name: "freemode",
      description: "Enable or disable Free Mode for everyone for a set duration",
      type: 1,
      options: [
        {
          name: "mode",
          description: "Enable or disable Free Mode",
          type: 3,
          required: true,
          choices: [
            { name: "Enable (ON)", value: "on" },
            { name: "Disable (OFF)", value: "off" }
          ]
        },
        {
          name: "duration",
          description: "How long Free Mode stays active",
          type: 3,
          required: false,
          choices: [
            { name: "1 Hour", value: "1h" },
            { name: "3 Hours", value: "3h" },
            { name: "5 Hours", value: "5h" },
            { name: "12 Hours", value: "12h" },
            { name: "1 Day", value: "1d" },
            { name: "3 Days", value: "3d" },
            { name: "5 Days", value: "5d" },
            { name: "7 Days", value: "7d" },
            { name: "1 Month", value: "1m" }
          ]
        },
        scriptOption(false)
      ]
    },
    {
      name: "key",
      description: "Redeem and activate a license key",
      type: 1,
      options: [
        {
          name: "key",
          description: "License key code to activate",
          type: 3,
          required: true
        }
      ]
    },
    {
      name: "whitelist",
      description: "Whitelist a user or role members for a specific script",
      type: 1,
      options: [
        scriptOption(true),
        { name: "user", description: "Select user (optional)", type: 6, required: false },
        { name: "role", description: "Select role (optional)", type: 8, required: false }
      ]
    },
    {
      name: "unwhitelist",
      description: "Remove a user or role members from whitelist",
      type: 1,
      options: [
        { name: "user", description: "User to remove (optional)", type: 6, required: false },
        { name: "role", description: "Role to remove (optional)", type: 8, required: false },
        scriptOption(false)
      ]
    },
    {
      name: "resethwid",
      description: "Reset your bound HWID",
      type: 1,
      options: []
    }
  ];
};

const syncSlashCommandsWithDiscord = async () => {
  const token = resolveDiscordBotToken();
  if (!token) return;
  if (!BOT_RUNTIME.botUserId) await fetchBotUserIdentity();
  if (!BOT_RUNTIME.botUserId) {
    console.error("[slash-sync] bot user id unknown, cannot register commands");
    return;
  }
  if (BOT_RUNTIME.commandsSynced) return;

  const commands = buildSlashCommandsPayload();
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await discordApiRequest(`/applications/${BOT_RUNTIME.botUserId}/commands`, "PUT", commands);
      BOT_RUNTIME.commandsSynced = true;
      BOT_RUNTIME.lastError = "";
      console.log(`[slash-sync] OK: ${commands.length} commands registered (autocomplete enabled)`);
      return;
    } catch (err) {
      console.error(`[slash-sync] attempt ${attempt} failed:`, err && err.message);
      if (err && err.statusCode === 429) {
        const waitMs = Math.min(20000, Math.max(2500, (err.retryAfterSec || 5) * 1000));
        await sleepMs(waitMs);
      } else {
        BOT_RUNTIME.lastError = err ? err.message : "Slash sync failed";
        await sleepMs(2000);
      }
    }
  }
};

const startDiscordGatewayListener = () => {
  const token = resolveDiscordBotToken();
  if (!token) {
    BOT_RUNTIME.connected = false;
    return;
  }

  if (BOT_RUNTIME.reconnectTimer) {
    clearTimeout(BOT_RUNTIME.reconnectTimer);
    BOT_RUNTIME.reconnectTimer = null;
  }

  let WebSocketCtor = null;
  try {
    WebSocketCtor = require("ws");
  } catch (_err) {
    BOT_RUNTIME.connected = false;
    BOT_RUNTIME.gatewayReady = false;
    BOT_RUNTIME.lastError = 'Package "ws" is not installed. Add it to package.json dependencies.';
    console.error('[gateway] FATAL: package "ws" is not installed -> bot can NEVER receive commands. Run: npm install ws');
    return;
  }

  if (BOT_RUNTIME.heartbeatTimer) {
    clearInterval(BOT_RUNTIME.heartbeatTimer);
    BOT_RUNTIME.heartbeatTimer = null;
  }
  if (BOT_RUNTIME.ws) {
    const oldWs = BOT_RUNTIME.ws;
    BOT_RUNTIME.ws = null;
    try {
      oldWs.terminate();
    } catch (_err) {}
  }

  const gatewayEndpoint = BOT_RUNTIME.resumeGatewayUrl || DISCORD_GATEWAY_URL;
  let socket;
  try {
    socket = new WebSocketCtor(gatewayEndpoint);
  } catch (err) {
    BOT_RUNTIME.connected = false;
    BOT_RUNTIME.gatewayReady = false;
    BOT_RUNTIME.lastError = err ? err.message : "WebSocket create failed";
    console.error("[gateway] WebSocket create failed:", BOT_RUNTIME.lastError);
    BOT_RUNTIME.reconnectAttempts = (BOT_RUNTIME.reconnectAttempts || 0) + 1;
    const retryMs = Math.min(30000, 3000 * Math.pow(2, Math.min(BOT_RUNTIME.reconnectAttempts - 1, 4)));
    BOT_RUNTIME.reconnectTimer = setTimeout(() => startDiscordGatewayListener(), retryMs);
    return;
  }
  BOT_RUNTIME.ws = socket;
  BOT_RUNTIME.heartbeatAcked = true;

  const clearHeartbeat = () => {
    if (BOT_RUNTIME.heartbeatTimer) {
      clearInterval(BOT_RUNTIME.heartbeatTimer);
      BOT_RUNTIME.heartbeatTimer = null;
    }
  };

  const safeSend = (obj) => {
    if (socket.readyState !== 1) return false;
    try {
      socket.send(JSON.stringify(obj));
      return true;
    } catch (_err) {
      return false;
    }
  };

  socket.on("open", () => {
    if (BOT_RUNTIME.ws !== socket) return;
    console.log("[gateway] socket open");
    BOT_RUNTIME.connected = true;
    BOT_RUNTIME.heartbeatAcked = true;
    BOT_RUNTIME.lastError = "";
  });

  socket.on("message", async (rawData) => {
    if (BOT_RUNTIME.ws !== socket) return;
    let payload = null;
    try {
      payload = JSON.parse(String(rawData));
    } catch (_err) {
      return;
    }

    if (!payload || typeof payload !== "object") return;
    if (typeof payload.s === "number") {
      BOT_RUNTIME.seq = payload.s;
    }

    const op = Number(payload.op);
    if (op === 1) {
      // Discord explicitly requested an immediate heartbeat
      BOT_RUNTIME.lastHeartbeatAt = Date.now();
      safeSend({ op: 1, d: BOT_RUNTIME.seq });
      return;
    }

    if (op === 10) {
      const intervalMs = Number(payload.d && payload.d.heartbeat_interval) || 41250;
      clearHeartbeat();
      BOT_RUNTIME.heartbeatAcked = true;
      BOT_RUNTIME.heartbeatTimer = setInterval(() => {
        if (BOT_RUNTIME.ws !== socket || socket.readyState !== 1) return;
        if (!BOT_RUNTIME.heartbeatAcked) {
          console.error("[gateway] missed heartbeat ACK (zombie socket) -> terminating to reconnect");
          clearHeartbeat();
          try {
            socket.terminate();
          } catch (_err) {}
          return;
        }
        BOT_RUNTIME.heartbeatAcked = false;
        BOT_RUNTIME.lastHeartbeatAt = Date.now();
        safeSend({ op: 1, d: BOT_RUNTIME.seq });
      }, intervalMs);

      if (BOT_RUNTIME.sessionId && BOT_RUNTIME.resumeGatewayUrl && BOT_RUNTIME.seq !== null) {
        safeSend({
          op: 6,
          d: {
            token,
            session_id: BOT_RUNTIME.sessionId,
            seq: BOT_RUNTIME.seq
          }
        });
      } else {
        safeSend({
          op: 2,
          d: {
            token,
            intents: 1,
            properties: {
              os: "linux",
              browser: "sado-protect",
              device: "sado-protect"
            }
          }
        });
      }
      return;
    }

    if (op === 11) {
      BOT_RUNTIME.heartbeatAcked = true;
      BOT_RUNTIME.lastHeartbeatAckAt = Date.now();
      return;
    }

    if (op === 7 || op === 9) {
      if (op === 9) {
        BOT_RUNTIME.sessionId = "";
        BOT_RUNTIME.resumeGatewayUrl = "";
      }
      try {
        socket.close(4000);
      } catch (_err) {}
      return;
    }

    if (op === 0) {
      const eventName = String(payload.t || "");
      const eventData = payload.d || {};

      if (eventName === "RESUMED") {
        console.log("[gateway] RESUMED - bot session restored");
        BOT_RUNTIME.reconnectAttempts = 0;
        BOT_RUNTIME.connected = true;
        BOT_RUNTIME.gatewayReady = true;
        BOT_RUNTIME.heartbeatAcked = true;
        BOT_RUNTIME.lastError = "";
        return;
      }

      if (eventName === "READY") {
        console.log("[gateway] READY - bot is connected and will receive commands");
        BOT_RUNTIME.reconnectAttempts = 0;
        BOT_RUNTIME.connected = true;
        BOT_RUNTIME.gatewayReady = true;
        BOT_RUNTIME.heartbeatAcked = true;
        BOT_RUNTIME.sessionId = String(eventData.session_id || "");
        BOT_RUNTIME.resumeGatewayUrl = eventData.resume_gateway_url
          ? `${eventData.resume_gateway_url}?v=10&encoding=json`
          : "";
        if (eventData.user && eventData.user.id) {
          BOT_RUNTIME.botUserId = String(eventData.user.id);
          BOT_RUNTIME.botUsername = sanitizeText(
            eventData.user.global_name || eventData.user.username,
            "SADO PROTECT"
          );
        }

        const guildsArr = Array.isArray(eventData.guilds) ? eventData.guilds : [];
        if (guildsArr.length > 0) {
          for (const g of guildsArr) {
            const gid = sanitizeSnowflakeId(g && g.id);
            if (gid) {
              const tRec = getTenantRecordByGuildId(gid, true, "");
              const gInfo = await fetchGuildInfoFromDiscord(gid);
              if (tRec && gInfo && gInfo.name) {
                tRec.guildName = gInfo.name;
                if (tRec.ownerDiscordId) {
                  const acc = getAccountWorkspace(tRec.ownerDiscordId, gid, false);
                  if (acc) acc.guildName = gInfo.name;
                }
              }
            }
          }
          saveAppStateToDisk();
        }

        await syncSlashCommandsWithDiscord();
        return;
      }

      if (eventName === "INTERACTION_CREATE") {
        // Discord's ACK deadline is 3s from when IT sent the interaction, not
        // from when we start processing it -- a Discord snowflake ID encodes
        // its own creation timestamp, so we can measure the REAL delay
        // (gateway delivery + our processing + our outbound POST) instead of
        // only our own processing time. This is what tells us whether a
        // "did not respond in time" is a cold start / gateway lag issue
        // (large delay before we even start) or a slow handler (large delay
        // between us starting and us finishing).
        const _interactionId = eventData && eventData.id;
        const _snowflakeMs = _interactionId
          ? Number((BigInt(_interactionId) >> 22n) + 1420070400000n)
          : 0;
        const _recvAt = Date.now();
        const _delayBeforeWeStarted = _snowflakeMs ? _recvAt - _snowflakeMs : -1;
        console.log(
          `[gateway] INTERACTION_CREATE type=${eventData && eventData.type} ` +
            `delayBeforeHandler=${_delayBeforeWeStarted}ms`
        );
        try {
          await handleDiscordInteraction(eventData);
        } finally {
          const _totalMs = Date.now() - _recvAt;
          console.log(
            `[gateway] INTERACTION_CREATE DONE id=${_interactionId || "-"} ` +
              `ourProcessingMs=${_totalMs} totalSinceDiscordMs=${_delayBeforeWeStarted >= 0 ? _delayBeforeWeStarted + _totalMs : "?"}`
          );
        }
      }
    }
  });

  socket.on("close", (code) => {
    if (BOT_RUNTIME.ws !== socket) return;
    BOT_RUNTIME.ws = null;
    clearHeartbeat();
    BOT_RUNTIME.connected = false;
    BOT_RUNTIME.gatewayReady = false;
    const reasonHint =
      code === 4004
        ? " (invalid bot token)"
        : code === 4014
          ? " (privileged intent not enabled in Developer Portal)"
          : code === 4007 || code === 4009
            ? " (session invalidated, resetting session)"
            : "";
    console.error(`[gateway] closed, code=${code}${reasonHint}`);
    if (code === 4007 || code === 4009) {
      BOT_RUNTIME.sessionId = "";
      BOT_RUNTIME.resumeGatewayUrl = "";
      BOT_RUNTIME.seq = null;
    }
    if (BOT_RUNTIME.reconnectTimer) {
      clearTimeout(BOT_RUNTIME.reconnectTimer);
      BOT_RUNTIME.reconnectTimer = null;
    }
    if (!resolveDiscordBotToken()) return;
    if (code === 4004) {
      BOT_RUNTIME.lastError = "Discord bot token invalid (close 4004)";
      return;
    }
    BOT_RUNTIME.reconnectAttempts = (BOT_RUNTIME.reconnectAttempts || 0) + 1;
    const backoffMs = Math.min(30000, 2000 * Math.pow(2, Math.min(BOT_RUNTIME.reconnectAttempts - 1, 4)));
    console.error(`[gateway] reconnecting in ${Math.round(backoffMs / 1000)}s (attempt ${BOT_RUNTIME.reconnectAttempts})`);
    BOT_RUNTIME.reconnectTimer = setTimeout(() => {
      BOT_RUNTIME.reconnectTimer = null;
      startDiscordGatewayListener();
    }, backoffMs);
  });

  socket.on("error", (err) => {
    if (BOT_RUNTIME.ws !== socket) return;
    BOT_RUNTIME.lastError = err ? err.message : "Gateway error";
    console.error("[gateway] socket error:", BOT_RUNTIME.lastError);
  });
};

const getBaseUrlFromRequest = (req) => {
  const proto = sanitizeText(req.headers["x-forwarded-proto"], "https").split(",")[0].trim() || "https";
  const host = sanitizeText(
    req.headers["x-forwarded-host"] || req.headers.host,
    `localhost:${PORT}`
  );
  const computed = `${proto}://${host}`;
  if (
    host &&
    !host.startsWith("localhost") &&
    !host.startsWith("127.0.0.1") &&
    APP_STATE.detectedBaseUrl !== computed
  ) {
    APP_STATE.detectedBaseUrl = computed;
    saveAppStateToDisk();
  }
  return computed;
};

const buildDiscordLoginUrl = (redirectUri = "") => {
  const clientId = sanitizeText(process.env.DISCORD_CLIENT_ID || DEFAULT_CLIENT_ID, "");
  if (!clientId) return "";
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: "code",
    scope: "identify",
    prompt: "consent"
  });
  if (redirectUri) {
    params.set("redirect_uri", redirectUri);
  }
  return `https://discord.com/oauth2/authorize?${params.toString()}`;
};

const buildDiscordAuthorizeUrl = () => {
  return DISCORD_INVITE_URL;
};

const resolveRequestGuildId = (req, reqUrl, bodyObj = null, sessionUser = null) => {
  const uid = sanitizeSnowflakeId(sessionUser && sessionUser.userId);
  const rawCandidate =
    (bodyObj && bodyObj.guildId ? String(bodyObj.guildId).trim() : "") ||
    (reqUrl && reqUrl.searchParams
      ? String(reqUrl.searchParams.get("guildId") || "").trim()
      : "") ||
    (req && req.headers ? String(req.headers["x-guild-id"] || "").trim() : "");

  const cleanCandidate = sanitizeSnowflakeId(rawCandidate);
  if (cleanCandidate) {
    return cleanCandidate;
  }

  if (uid && APP_STATE.accounts && APP_STATE.accounts[uid]) {
    const accGid = sanitizeSnowflakeId(APP_STATE.accounts[uid].guildId || "");
    if (accGid) return accGid;
  }

  return "";
};

const buildPublicSnapshotPayload = async (
  requestedGuildId = "",
  isAdminView = false,
  baseUrl = "",
  sessionUser = null
) => {
  const tokenPresent = Boolean(resolveDiscordBotToken());
  const sessionUid = sanitizeSnowflakeId(sessionUser && sessionUser.userId);

  const apiKeysSanitized = (APP_STATE.apiKeys || []).map((k) => ({
    id: k.id,
    code: k.code,
    planId: normalizePlanId(k.planId),
    planName: getPlanMeta(k.planId).name,
    label: sanitizeText(k.label, ""),
    revoked: Boolean(k.revoked),
    createdAt: k.createdAt || "",
    usedByUser: k.usedByUser || null,
    usedByGuildId: k.usedByGuildId || "",
    usedAt: k.usedAt || ""
  }));

  if (!sessionUid) {
    return {
      bot: {
        connected: Boolean(BOT_RUNTIME.connected || tokenPresent),
        tokenConfigured: tokenPresent,
        botUserId: BOT_RUNTIME.botUserId,
        botUsername: BOT_RUNTIME.botUsername,
        lastError: BOT_RUNTIME.lastError || ""
      },
      guild: {
        guildId: "",
        guildName: "",
        displayName: "Not Signed In",
        ownerDiscordId: "",
        panelChannelId: ""
      },
      discordAccount: {
        connected: false,
        user: null,
        loginUrl: buildDiscordLoginUrl(baseUrl ? `${baseUrl}/auth/discord/callback` : "")
      },
      oauth: {
        authorizeUrl: buildDiscordAuthorizeUrl()
      },
      plan: {
        id: "free",
        name: "Free",
        priceLabel: "Free",
        scriptLimit: 1,
        scriptCount: 0,
        activeApiKeyCode: ""
      },
      freeMode: normalizeFreeModeState(DEFAULT_FREE_MODE),
      plansCatalog: Object.values(PLAN_CONFIGS),
      scripts: [],
      keys: [],
      whitelist: [],
      blacklist: [],
      panelDesign: normalizePanelDesign(DEFAULT_PANEL_DESIGN),
      isAdminView: Boolean(isAdminView),
      apiKeys: isAdminView ? apiKeysSanitized : [],
      auditLogs: []
    };
  }

  const acc = getAccountWorkspace(sessionUid, requestedGuildId, true);

  const cleanGuildId = sanitizeSnowflakeId(
    requestedGuildId || (acc ? acc.guildId : "") || ""
  );
  const tenant = cleanGuildId ? getTenantRecordByGuildId(cleanGuildId, true, sessionUid) : null;

  if (cleanGuildId && acc) {
    acc.guildId = cleanGuildId;
    if (tenant && !tenant.ownerDiscordId) {
      tenant.ownerDiscordId = sessionUid;
    }
    syncAccountAndTenant(sessionUid, cleanGuildId);
  }

  let resolvedGuildName =
    (acc && sanitizeText(acc.guildName, "")) ||
    (tenant && sanitizeText(tenant.guildName, "")) ||
    "";
  if (
    resolvedGuildName &&
    (/^Server\s*\(/i.test(resolvedGuildName) ||
      /^Sunucu\s*\(/i.test(resolvedGuildName) ||
      /^Sunucu\s*#/i.test(resolvedGuildName) ||
      /^Sunucu$/i.test(resolvedGuildName) ||
      /^Discord Sunucusu/i.test(resolvedGuildName))
  ) {
    resolvedGuildName = "";
  }
  let guildNameFetchError = "";
  if (cleanGuildId) {
    const info = await fetchGuildInfoFromDiscord(cleanGuildId);
    if (info && info.name) {
      resolvedGuildName = info.name;
      if (tenant) tenant.guildName = info.name;
      if (acc) acc.guildName = info.name;
      saveAppStateToDisk();
    } else {
      guildNameFetchError = getLastGuildNameFetchError(cleanGuildId);
    }
  }

  const planId = getEffectivePlanForGuild(cleanGuildId, sessionUid);
  const planMeta = getPlanMeta(planId);
  const scriptsList = getScriptsForGuild(cleanGuildId, sessionUid);
  const keysList = getKeysForGuild(cleanGuildId, sessionUid);
  const wlList = getWhitelistForGuild(cleanGuildId, sessionUid);
  const blList = getBlacklistForGuild(cleanGuildId, sessionUid);
  const panelDesign = getPanelDesignForGuild(cleanGuildId, sessionUid);
  const freeModeObj = getFreeModeForWorkspace(cleanGuildId, sessionUid);

  const logsList = acc ? acc.auditLogs || [] : [];

  const resolvedChannelId = sanitizeSnowflakeId(
    (acc && acc.panelChannelId) || (tenant && tenant.panelChannelId) || ""
  );

  return {
    bot: {
      connected: Boolean(BOT_RUNTIME.connected || tokenPresent),
      tokenConfigured: tokenPresent,
      botUserId: BOT_RUNTIME.botUserId,
      botUsername: BOT_RUNTIME.botUsername,
      lastError: BOT_RUNTIME.lastError || ""
    },
    guild: {
      guildId: cleanGuildId,
      guildName: resolvedGuildName,
      displayName: resolvedGuildName || "No Server Linked",
      nameFetchError: guildNameFetchError,
      ownerDiscordId: sessionUid,
      panelChannelId: resolvedChannelId
    },
    discordAccount: {
      connected: true,
      user: sessionUser,
      loginUrl: buildDiscordLoginUrl(baseUrl ? `${baseUrl}/auth/discord/callback` : "")
    },
    oauth: {
      authorizeUrl: buildDiscordAuthorizeUrl()
    },
    plan: {
      id: planMeta.id,
      name: planMeta.name,
      priceLabel: planMeta.priceLabel,
      scriptLimit: planMeta.scriptLimit,
      scriptCount: scriptsList.length,
      activeApiKeyCode:
        (acc && acc.activeApiKeyCode) || (tenant && tenant.activeApiKeyCode) || ""
    },
    freeMode: {
      ...freeModeObj,
      remainingText: formatFreeModeRemaining(freeModeObj)
    },
    plansCatalog: Object.values(PLAN_CONFIGS),
    scripts: scriptsList,
    keys: keysList,
    whitelist: wlList,
    blacklist: blList,
    panelDesign,
    isAdminView: Boolean(isAdminView),
    apiKeys: isAdminView ? apiKeysSanitized : [],
    auditLogs: logsList.slice(0, 40)
  };
};

const sendJsonResponse = (res, statusCode, payload) => {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store"
  });
  res.end(body);
};

const readJsonBody = (req) => {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 2 * 1024 * 1024) {
        reject(new Error("Request payload too large."));
      }
    });
    req.on("end", () => {
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (_err) {
        reject(new Error("Invalid JSON format."));
      }
    });
    req.on("error", reject);
  });
};

const renderDashboardHtml = () => {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>SADO PROTECT • License & Script Guard</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #05070f;
      --surface: rgba(17, 24, 44, 0.72);
      --surface-2: rgba(28, 38, 66, 0.65);
      --border: rgba(125, 211, 252, 0.16);
      --border-strong: rgba(125, 211, 252, 0.34);
      --text: #eef4ff;
      --muted: #8ea3c8;
      --primary: #3b82f6;
      --primary-2: #0ea5e9;
      --success: #34d399;
      --danger: #f87171;
      --warning: #fbbf24;
      --glow: rgba(56, 189, 248, 0.35);
      --radius-lg: 20px;
      --radius-md: 14px;
      --radius-sm: 10px;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html { scroll-behavior: smooth; }
    body {
      font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background:
        radial-gradient(1100px 520px at 85% -10%, rgba(56, 189, 248, 0.16), transparent 60%),
        radial-gradient(900px 500px at -10% 30%, rgba(99, 102, 241, 0.14), transparent 55%),
        radial-gradient(700px 420px at 60% 110%, rgba(14, 165, 233, 0.1), transparent 60%),
        var(--bg);
      background-attachment: fixed;
      color: var(--text);
      min-height: 100vh;
      display: flex;
      -webkit-font-smoothing: antialiased;
    }
    body::before {
      content: "";
      position: fixed;
      inset: 0;
      background-image:
        linear-gradient(rgba(148, 197, 255, 0.035) 1px, transparent 1px),
        linear-gradient(90deg, rgba(148, 197, 255, 0.035) 1px, transparent 1px);
      background-size: 44px 44px;
      mask-image: radial-gradient(circle at 50% 20%, #000 0%, transparent 78%);
      -webkit-mask-image: radial-gradient(circle at 50% 20%, #000 0%, transparent 78%);
      pointer-events: none;
      z-index: 0;
    }
    .sidebar {
      width: 264px;
      background: linear-gradient(180deg, rgba(13, 20, 40, 0.92) 0%, rgba(6, 10, 22, 0.96) 100%);
      border-right: 1px solid var(--border);
      padding: 20px 14px;
      display: flex;
      flex-direction: column;
      gap: 20px;
      position: sticky;
      top: 0;
      height: 100vh;
      backdrop-filter: blur(14px);
      -webkit-backdrop-filter: blur(14px);
      z-index: 2;
    }
    .sidebar-top-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .corner-profile-btn {
      width: 40px;
      height: 40px;
      border-radius: 50%;
      border: 1px solid var(--border-strong);
      background: radial-gradient(circle at 30% 25%, rgba(56, 189, 248, 0.25), rgba(15, 28, 58, 0.95));
      color: var(--text);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      font-size: 15px;
      font-weight: 700;
      overflow: hidden;
      flex-shrink: 0;
      padding: 0;
      transition: 0.18s ease;
      box-shadow: 0 0 0 0 transparent;
    }
    .corner-profile-btn:hover { border-color: var(--primary-2); box-shadow: 0 0 18px var(--glow); transform: translateY(-1px); }
    .corner-profile-btn img { width: 100%; height: 100%; object-fit: cover; }
    .account-popover {
      position: fixed;
      top: 66px;
      right: 18px;
      width: 272px;
      background: linear-gradient(165deg, rgba(17, 26, 50, 0.97), rgba(8, 13, 28, 0.97));
      border: 1px solid var(--border-strong);
      border-radius: var(--radius-lg);
      padding: 16px;
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.6), 0 0 40px rgba(56, 189, 248, 0.08);
      z-index: 9500;
      display: none;
      backdrop-filter: blur(18px);
      -webkit-backdrop-filter: blur(18px);
    }
    .account-popover.open { display: block; animation: popFade 0.18s ease; }
    @keyframes popFade { from { opacity: 0; transform: translateY(-6px); } to { opacity: 1; transform: none; } }
    .brand-box {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 10px 11px;
      border-radius: var(--radius-lg);
      background: linear-gradient(150deg, rgba(56, 189, 248, 0.16), rgba(99, 102, 241, 0.1));
      border: 1px solid var(--border-strong);
      flex: 1;
      box-shadow: inset 0 1px 0 rgba(186, 230, 253, 0.12);
    }
    .brand-icon {
      width: 42px;
      height: 42px;
      border-radius: 13px;
      background: linear-gradient(135deg, #22d3ee 0%, #3b82f6 55%, #6366f1 100%);
      display: grid;
      place-items: center;
      font-weight: 800;
      font-size: 15px;
      flex-shrink: 0;
      box-shadow: 0 8px 22px rgba(34, 211, 238, 0.35), inset 0 1px 1px rgba(255, 255, 255, 0.35);
      color: #fff;
    }
    .brand-title {
      font-weight: 800;
      font-size: 14.5px;
      letter-spacing: 0.04em;
      background: linear-gradient(90deg, #f8fafc, #a5d8ff);
      -webkit-background-clip: text;
      background-clip: text;
      color: transparent;
    }
    .brand-sub { font-size: 11px; color: var(--muted); letter-spacing: 0.02em; }
    .nav-list { display: flex; flex-direction: column; gap: 5px; }
    .nav-btn {
      width: 100%;
      text-align: left;
      background: transparent;
      border: 1px solid transparent;
      color: var(--muted);
      padding: 11px 13px;
      border-radius: var(--radius-md);
      font-size: 13.5px;
      font-weight: 600;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 10px;
      transition: 0.16s ease;
      position: relative;
    }
    .nav-btn:hover { background: rgba(56, 189, 248, 0.08); color: var(--text); transform: translateX(2px); }
    .nav-btn.active {
      background: linear-gradient(90deg, rgba(56, 189, 248, 0.22), rgba(99, 102, 241, 0.12));
      border-color: var(--border-strong);
      color: #fff;
      box-shadow: inset 0 1px 0 rgba(186, 230, 253, 0.14), 0 6px 18px rgba(14, 165, 233, 0.12);
    }
    .nav-btn.active::before {
      content: "";
      position: absolute;
      left: 0;
      top: 22%;
      height: 56%;
      width: 3px;
      border-radius: 4px;
      background: linear-gradient(180deg, #22d3ee, #3b82f6);
      box-shadow: 0 0 12px var(--glow);
    }
    .main-area { flex: 1; display: flex; flex-direction: column; min-width: 0; position: relative; z-index: 1; }
    .topbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 14px 24px;
      border-bottom: 1px solid var(--border);
      background: rgba(6, 11, 24, 0.72);
      backdrop-filter: blur(14px);
      -webkit-backdrop-filter: blur(14px);
      position: sticky;
      top: 0;
      z-index: 10;
    }
    .topbar-left { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
    .topbar-right { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 12px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      background: var(--surface-2);
      border: 1px solid var(--border);
      color: var(--text);
    }
    .pill-ok {
      background: linear-gradient(120deg, rgba(52, 211, 153, 0.16), rgba(16, 185, 129, 0.1));
      border-color: rgba(52, 211, 153, 0.4);
      color: #6ee7b7;
      box-shadow: 0 0 16px rgba(52, 211, 153, 0.12);
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 7px;
      padding: 10px 16px;
      border-radius: var(--radius-sm);
      border: 1px solid transparent;
      font-size: 13px;
      font-weight: 650;
      cursor: pointer;
      text-decoration: none;
      transition: 0.16s ease;
      letter-spacing: 0.01em;
    }
    .btn-sm { padding: 7px 12px; font-size: 12px; border-radius: 9px; }
    .btn-primary {
      background: linear-gradient(135deg, #3b82f6 0%, #0ea5e9 100%);
      color: #fff;
      box-shadow: 0 8px 20px rgba(59, 130, 246, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.25);
    }
    .btn-primary:hover { background: linear-gradient(135deg, #2563eb 0%, #0284c7 100%); transform: translateY(-1px); box-shadow: 0 10px 26px rgba(56, 189, 248, 0.45); }
    .btn-success {
      background: linear-gradient(135deg, #10b981, #34d399);
      color: #04130d;
      box-shadow: 0 8px 20px rgba(16, 185, 129, 0.3), inset 0 1px 0 rgba(255, 255, 255, 0.3);
    }
    .btn-success:hover { transform: translateY(-1px); box-shadow: 0 10px 24px rgba(52, 211, 153, 0.4); }
    .btn-danger {
      background: rgba(248, 113, 113, 0.12);
      color: #fca5a5;
      border-color: rgba(248, 113, 113, 0.35);
    }
    .btn-danger:hover { background: rgba(248, 113, 113, 0.22); border-color: rgba(248, 113, 113, 0.6); }
    .btn-ghost {
      background: var(--surface-2);
      color: var(--text);
      border-color: var(--border);
    }
    .btn-ghost:hover { border-color: var(--border-strong); background: rgba(56, 189, 248, 0.1); transform: translateY(-1px); }
    .content { padding: 24px; display: flex; flex-direction: column; gap: 18px; max-width: 1300px; width: 100%; margin: 0 auto; }
    .stats-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 14px; }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius-lg);
      padding: 20px;
      display: flex;
      flex-direction: column;
      gap: 12px;
      box-shadow: 0 18px 40px rgba(2, 6, 18, 0.45), inset 0 1px 0 rgba(186, 230, 253, 0.07);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      transition: border-color 0.18s ease, box-shadow 0.18s ease;
    }
    .card:hover { border-color: var(--border-strong); box-shadow: 0 20px 48px rgba(2, 6, 18, 0.55), 0 0 30px rgba(56, 189, 248, 0.07); }
    .card-title { font-size: 15px; font-weight: 750; letter-spacing: 0.01em; }
    .stat-label { font-size: 12px; color: var(--muted); font-weight: 600; text-transform: uppercase; letter-spacing: 0.08em; }
    .stat-value {
      font-size: 26px;
      font-weight: 800;
      background: linear-gradient(90deg, #f8fafc, #7dd3fc);
      -webkit-background-clip: text;
      background-clip: text;
      color: transparent;
    }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(330px, 1fr)); gap: 16px; }
    .grid-3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 14px; }
    .field-group { display: flex; flex-direction: column; gap: 6px; }
    label { font-size: 12px; color: var(--muted); font-weight: 650; letter-spacing: 0.02em; }
    input, select, textarea {
      width: 100%;
      background: rgba(5, 9, 20, 0.7);
      border: 1px solid var(--border);
      color: var(--text);
      border-radius: var(--radius-sm);
      padding: 10px 12px;
      font-size: 13px;
      font-family: inherit;
      transition: 0.16s ease;
      outline: none;
    }
    input:focus, select:focus, textarea:focus {
      border-color: rgba(56, 189, 248, 0.55);
      box-shadow: 0 0 0 3px rgba(56, 189, 248, 0.14);
      background: rgba(7, 12, 26, 0.85);
    }
    textarea { min-height: 92px; resize: vertical; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 11px 10px; border-bottom: 1px solid rgba(125, 211, 252, 0.09); }
    th { color: var(--muted); font-size: 11.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.07em; }
    tbody tr { transition: background 0.14s ease; }
    tbody tr:hover { background: rgba(56, 189, 248, 0.05); }
    .tab-pane { display: none; flex-direction: column; gap: 16px; }
    .tab-pane.active { display: flex; animation: paneIn 0.22s ease; }
    @keyframes paneIn { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
    .design-btn-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      padding: 11px;
      border-radius: var(--radius-md);
      background: var(--surface-2);
      border: 1px solid var(--border);
    }
    .preview-box {
      background: linear-gradient(160deg, rgba(13, 26, 52, 0.85), rgba(7, 13, 30, 0.9));
      border-left: 4px solid #22d3ee;
      border-radius: var(--radius-md);
      padding: 15px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      box-shadow: inset 0 1px 0 rgba(186, 230, 253, 0.08);
    }
    .preview-btns { display: flex; flex-wrap: wrap; gap: 8px; }
    .preview-btn-item {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 7px 13px;
      border-radius: 9px;
      font-size: 12px;
      font-weight: 650;
      color: #ffffff;
      border: 1px solid rgba(255, 255, 255, 0.14);
      background: rgba(56, 189, 248, 0.14);
    }
    .toast {
      position: fixed;
      bottom: 22px;
      right: 22px;
      background: linear-gradient(150deg, rgba(17, 28, 56, 0.97), rgba(9, 15, 32, 0.97));
      color: #fff;
      border: 1px solid var(--border-strong);
      padding: 12px 18px;
      border-radius: var(--radius-md);
      font-size: 13px;
      font-weight: 600;
      box-shadow: 0 16px 36px rgba(0, 0, 0, 0.6), 0 0 30px rgba(56, 189, 248, 0.12);
      opacity: 0;
      transform: translateY(10px);
      transition: 0.2s ease;
      z-index: 9999;
      pointer-events: none;
      backdrop-filter: blur(10px);
      -webkit-backdrop-filter: blur(10px);
    }
    .toast.show { opacity: 1; transform: translateY(0); }
    @media (max-width: 820px) {
      body { flex-direction: column; }
      .sidebar { width: 100%; height: auto; position: static; }
    }

    /* ====== SADO PROTECT Opening / Splash Screen ====== */
    #sadoSplashScreen {
      position: fixed;
      inset: 0;
      z-index: 99999;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
      background:
        radial-gradient(circle at 18% 22%, rgba(34, 211, 238, 0.26) 0%, transparent 45%),
        radial-gradient(circle at 82% 78%, rgba(99, 102, 241, 0.34) 0%, transparent 48%),
        radial-gradient(circle at 50% 50%, rgba(30, 64, 175, 0.24) 0%, transparent 65%),
        #04060e;
      transition: opacity 0.6s cubic-bezier(.4,0,.2,1), transform 0.6s cubic-bezier(.4,0,.2,1), visibility 0.6s;
    }
    #sadoSplashScreen.splash-hide {
      opacity: 0;
      transform: scale(1.03);
      visibility: hidden;
      pointer-events: none;
    }
    .splash-grid {
      position: absolute;
      inset: -40%;
      background-image:
        linear-gradient(rgba(125, 211, 252, 0.08) 1px, transparent 1px),
        linear-gradient(90deg, rgba(125, 211, 252, 0.08) 1px, transparent 1px);
      background-size: 46px 46px;
      transform: perspective(600px) rotateX(55deg);
      transform-origin: center 70%;
      animation: splashGridMove 14s linear infinite;
      mask-image: radial-gradient(circle at 50% 50%, #000 15%, transparent 72%);
      -webkit-mask-image: radial-gradient(circle at 50% 50%, #000 15%, transparent 72%);
    }
    @keyframes splashGridMove { from { background-position: 0 0; } to { background-position: 0 46px; } }
    .splash-orb {
      position: absolute;
      border-radius: 50%;
      filter: blur(70px);
      opacity: 0.45;
      pointer-events: none;
      animation: splashOrbFloat 7s ease-in-out infinite alternate;
    }
    .splash-orb-1 { width: 340px; height: 340px; background: #22d3ee; top: -80px; left: -60px; }
    .splash-orb-2 { width: 400px; height: 400px; background: #6366f1; bottom: -110px; right: -80px; animation-delay: -3s; }
    @keyframes splashOrbFloat {
      from { transform: translate(0, 0) scale(1); }
      to { transform: translate(28px, 20px) scale(1.08); }
    }
    .splash-card {
      position: relative;
      z-index: 2;
      width: min(470px, 92vw);
      padding: 40px 36px 32px;
      border-radius: 28px;
      background: linear-gradient(160deg, rgba(13, 23, 50, 0.82) 0%, rgba(5, 10, 24, 0.9) 100%);
      border: 1px solid rgba(125, 211, 252, 0.3);
      box-shadow:
        0 30px 90px rgba(2, 6, 23, 0.85),
        0 0 60px rgba(56, 189, 248, 0.2),
        inset 0 1px 0 rgba(186, 230, 253, 0.22);
      backdrop-filter: blur(18px);
      -webkit-backdrop-filter: blur(18px);
      display: flex;
      flex-direction: column;
      align-items: center;
      text-align: center;
      gap: 16px;
    }
    .splash-emblem-wrap {
      position: relative;
      width: 118px;
      height: 118px;
      display: flex;
      align-items: center;
      justify-content: center;
      margin-bottom: 2px;
    }
    .splash-ring { position: absolute; inset: 0; border-radius: 50%; border: 2px solid transparent; }
    .splash-ring-outer {
      border-top-color: #22d3ee;
      border-right-color: rgba(59, 130, 246, 0.45);
      animation: splashSpin 3.4s linear infinite;
      box-shadow: 0 0 24px rgba(34, 211, 238, 0.35);
    }
    .splash-ring-inner {
      inset: 12px;
      border-bottom-color: #a5b4fc;
      border-left-color: rgba(34, 211, 238, 0.6);
      animation: splashSpinReverse 2.4s linear infinite;
    }
    @keyframes splashSpin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }
    @keyframes splashSpinReverse { from { transform: rotate(360deg); } to { transform: rotate(0deg); } }
    .splash-shield {
      width: 72px;
      height: 72px;
      border-radius: 22px;
      background: linear-gradient(145deg, #22d3ee 0%, #3b82f6 52%, #6366f1 100%);
      display: flex;
      align-items: center;
      justify-content: center;
      box-shadow:
        0 14px 36px rgba(59, 130, 246, 0.55),
        0 0 28px rgba(34, 211, 238, 0.45),
        inset 0 1px 1px rgba(255, 255, 255, 0.45);
      animation: splashPulse 2.2s ease-in-out infinite;
    }
    @keyframes splashPulse { 0%, 100% { transform: scale(1); } 50% { transform: scale(1.06); } }
    .splash-badge {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 12px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: #a5f3fc;
      background: rgba(34, 211, 238, 0.12);
      border: 1px solid rgba(34, 211, 238, 0.3);
    }
    .splash-badge-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: #22d3ee;
      box-shadow: 0 0 10px #22d3ee;
    }
    .splash-title {
      font-size: 30px;
      font-weight: 800;
      letter-spacing: 0.06em;
      background: linear-gradient(90deg, #f8fafc 0%, #a5f3fc 48%, #a5b4fc 100%);
      -webkit-background-clip: text;
      background-clip: text;
      color: transparent;
      line-height: 1.1;
    }
    .splash-subtitle { font-size: 13px; color: var(--muted); max-width: 340px; line-height: 1.5; margin-top: -6px; }
    .splash-progress-wrap { width: 100%; display: flex; flex-direction: column; gap: 8px; margin-top: 6px; }
    .splash-progress-meta { display: flex; align-items: center; justify-content: space-between; font-size: 12px; color: #a5d8ff; font-weight: 600; }
    .splash-progress-track {
      width: 100%;
      height: 9px;
      border-radius: 999px;
      background: rgba(8, 13, 30, 0.9);
      border: 1px solid rgba(59, 130, 246, 0.3);
      overflow: hidden;
      position: relative;
    }
    .splash-progress-bar {
      height: 100%;
      width: 0%;
      border-radius: 999px;
      background: linear-gradient(90deg, #6366f1 0%, #3b82f6 45%, #22d3ee 100%);
      box-shadow: 0 0 18px rgba(34, 211, 238, 0.75);
      transition: width 0.25s ease;
    }
    .splash-chips { display: flex; flex-wrap: wrap; justify-content: center; gap: 6px; margin-top: 2px; }
    .splash-chip {
      font-size: 10.5px;
      font-weight: 600;
      color: #a5d8ff;
      padding: 4px 10px;
      border-radius: 999px;
      background: rgba(30, 64, 175, 0.26);
      border: 1px solid rgba(96, 165, 250, 0.25);
    }
    .splash-skip-btn {
      margin-top: 4px;
      background: rgba(56, 189, 248, 0.12);
      border: 1px solid rgba(125, 211, 252, 0.32);
      color: #dbeafe;
      font-size: 12px;
      font-weight: 600;
      padding: 8px 18px;
      border-radius: 10px;
      cursor: pointer;
      transition: all 0.2s ease;
    }
    .splash-skip-btn:hover { background: rgba(59, 130, 246, 0.4); border-color: #22d3ee; color: #fff; }
    /* ====== VM v6 Protection Matrix and Strength Meter ====== */
    .obf-matrix { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
    @media (max-width: 720px) { .obf-matrix { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    .obf-feature-chip {
      padding: 9px 11px;
      border-radius: var(--radius-sm);
      background: linear-gradient(160deg, rgba(34, 211, 238, 0.09), rgba(99, 102, 241, 0.07));
      border: 1px solid rgba(125, 211, 252, 0.22);
      display: flex;
      flex-direction: column;
      gap: 2px;
      transition: 0.16s ease;
    }
    .obf-feature-chip:hover { border-color: var(--border-strong); transform: translateY(-1px); }
    .obf-feature-chip strong { font-size: 12px; color: #cffafe; }
    .obf-feature-chip span { font-size: 11px; color: var(--muted); }
    .obf-strength-bar-wrap {
      padding: 11px 13px;
      border-radius: var(--radius-md);
      background: rgba(15, 29, 58, 0.6);
      border: 1px solid rgba(125, 211, 252, 0.24);
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .obf-strength-track { width: 100%; height: 7px; border-radius: 999px; background: rgba(4, 8, 20, 0.85); overflow: hidden; }
    .obf-strength-fill {
      height: 100%;
      border-radius: 999px;
      background: linear-gradient(90deg, #6366f1, #22d3ee);
      transition: width 0.25s ease, background 0.25s ease;
    }
    .obf-stats-row { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 2px; }
    .obf-stat-pill {
      padding: 5px 11px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 600;
      color: #a5d8ff;
      background: rgba(34, 211, 238, 0.1);
      border: 1px solid rgba(125, 211, 252, 0.26);
    }
</style>
</head>
<body>
  <div id="sadoSplashScreen" role="dialog" aria-label="SADO PROTECT Loading Screen">
    <div class="splash-grid"></div>
    <div class="splash-orb splash-orb-1"></div>
    <div class="splash-orb splash-orb-2"></div>
    <div class="splash-card">
      <div class="splash-emblem-wrap">
        <div class="splash-ring splash-ring-outer"></div>
        <div class="splash-ring splash-ring-inner"></div>
        <div class="splash-shield">
          <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 2L4 5v6.09c0 5.05 3.41 9.76 8 10.91 4.59-1.15 8-5.86 8-10.91V5l-8-3z" fill="rgba(255,255,255,0.16)"/>
            <path d="M9 12l2 2 4-4"/>
          </svg>
        </div>
      </div>
      <div class="splash-badge"><span class="splash-badge-dot"></span> SADO PROTECT • MAXIMUM SHIELD</div>
      <div class="splash-title">SADO PROTECT</div>
      <div class="splash-subtitle">Next-gen Roblox script licensing, anti-hook guard &amp; Speed-style SADO PROTECT Base85 metatable obfuscation.</div>
      <div class="splash-chips">
        <span class="splash-chip">Dual S-Box</span>
        <span class="splash-chip">2-Pass ARX/CBC</span>
        <span class="splash-chip">Per-String Salt</span>
        <span class="splash-chip">3-Layer VM</span>
      </div>
      <div class="splash-progress-wrap">
        <div class="splash-progress-meta">
          <span id="splashStatusText">Initializing SADO PROTECT Engine...</span>
          <span id="splashPercentText">0%</span>
        </div>
        <div class="splash-progress-track">
          <div id="splashProgressBar" class="splash-progress-bar"></div>
        </div>
      </div>
      <button id="splashSkipBtn" type="button" class="splash-skip-btn">Open Dashboard →</button>
    </div>
  </div>
  <aside class="sidebar">
    <div class="sidebar-top-row">
      <div class="brand-box">
        <div class="brand-icon">SP</div>
        <div>
          <div class="brand-title">SADO PROTECT</div>
          <div class="brand-sub">License & Script Guard</div>
        </div>
      </div>
      <button id="cornerProfileBtn" type="button" class="corner-profile-btn" title="Discord Profile" aria-label="Discord Profile">
        👤
      </button>
    </div>

    <div id="discordAccountPopover" class="account-popover">
      <div id="accountPopoverConnected" style="display:none;">
        <div style="display:flex;align-items:center;gap:10px;margin-bottom:10px;">
          <img id="popoverUserAvatar" src="" alt="" style="width:38px;height:38px;border-radius:50%;display:none;object-fit:cover;" />
          <div>
            <div id="popoverUserName" style="font-size:14px;font-weight:700;color:#f8fafc;"></div>
            <div id="popoverUserId" style="font-size:11px;color:#94a3b8;"></div>
          </div>
        </div>
        <button id="disconnectDiscordBtn" type="button" class="btn btn-ghost btn-sm" style="width:100%;">Disconnect Account</button>
      </div>
      <div id="accountPopoverGuest">
        <div style="font-size:13px;font-weight:700;color:#f8fafc;margin-bottom:4px;">Discord to continue</div>
        <div style="font-size:12px;color:#94a3b8;margin-bottom:10px;">Sign in with Discord to manage your scripts and keys.</div>
        <a id="discordLoginContinueBtn" href="/auth/discord" class="btn btn-primary btn-sm" style="width:100%;">Continue with Discord</a>
      </div>
    </div>

    <nav class="nav-list">
      <button class="nav-btn active" data-tab="overview">📊 Dashboard</button>
      <button class="nav-btn" data-tab="plans">💎 Plans & API</button>
      <button class="nav-btn" data-tab="scripts">📜 Scripts</button>
      <button class="nav-btn" data-tab="obfuscation">🛡️ Obfuscation</button>
      <button class="nav-btn" data-tab="keys">🔑 Keys</button>
      <button class="nav-btn" data-tab="design">🎨 Panel Design</button>
      <button class="nav-btn" data-tab="access">🔒 Whitelist / Blacklist</button>
    </nav>
  </aside>

  <div class="main-area">
    <header class="topbar">
      <div class="topbar-left">
        <span id="botStatusPill" class="pill pill-ok">● Bot: Online</span>
        <span class="pill">🏰 Server: <strong id="headerGuildName">No Server Linked</strong></span>
        <span class="pill">💎 Plan: <strong id="headerPlanName">Free</strong></span>
      </div>
      <div class="topbar-right">
        <a id="topJoinDiscordLink" class="btn btn-primary btn-sm" href="https://discord.com/oauth2/authorize?client_id=1562080654282199121&permissions=8&scope=bot%20applications.commands" target="_blank" rel="noopener noreferrer">
          ➕ Invite Bot
        </a>
        <button id="refreshSnapshotBtn" class="btn btn-ghost btn-sm">🔄 Refresh</button>
      </div>
    </header>

    <main class="content">
      <div id="loginRequiredBanner" class="card" style="display:none;border-color:rgba(245,158,11,0.5);background:rgba(245,158,11,0.1);flex-direction:row;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;">
        <div>
          <div style="font-weight:700;font-size:14px;color:#fbbf24;">🔒 Please log in with Discord first!</div>
          <div style="font-size:12.5px;color:#e2e8f0;margin-top:3px;">Scripts, keys, plans, and whitelist records are hidden and locked until you sign in with Discord (ID verification active).</div>
        </div>
        <a href="/auth/discord" class="btn btn-primary btn-sm">Log in with Discord</a>
      </div>

      <section id="tab-overview" class="tab-pane active">
        <div class="stats-grid">
          <div class="card">
            <div class="stat-label">Scripts</div>
            <div class="stat-value" id="statScriptsCount">0</div>
          </div>
          <div class="card">
            <div class="stat-label">License Keys</div>
            <div class="stat-value" id="statKeysCount">0</div>
          </div>
          <div class="card">
            <div class="stat-label">Whitelist</div>
            <div class="stat-value" id="statWlCount">0</div>
          </div>
          <div class="card">
            <div class="stat-label">Blacklist</div>
            <div class="stat-value" id="statBlCount">0</div>
          </div>
        </div>

        <div class="grid-2">
          <div class="card">
            <div class="card-title">🏰 Server & Channel Configuration</div>
            <div class="field-group">
              <label for="guildIdInput">Server ID (Guild ID)</label>
              <input id="guildIdInput" type="text" placeholder="e.g. 123456789012345678" />
            </div>
            <div class="field-group">
              <label for="panelChannelInput">Panel Channel ID</label>
              <input id="panelChannelInput" type="text" placeholder="e.g. 123456789012345679" />
            </div>
            <div class="field-group">
              <label for="panelScriptSelect">Panel Script (Optional)</label>
              <select id="panelScriptSelect">
                <option value="">Default Panel (All / Unbound)</option>
              </select>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button id="saveGuildSettingsBtn" class="btn btn-primary">Save Settings</button>
              <button id="sendPanelQuickBtn" class="btn btn-success">📤 Send Panel to Channel</button>
            </div>
            <div id="guildNameFetchErrorBox" style="display:none;margin-top:8px;color:#ff8080;font-size:13px;"></div>
          </div>

          <div class="card">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
              <div class="card-title">🎉 Free Mode (Public Access)</div>
              <span id="freeModeStatusPill" class="pill">Inactive</span>
            </div>
            <div class="stat-label">Allow everyone on your panel to use the script without a key or whitelist for a limited time (also works via <code>/freemode</code> in Discord).</div>
            <div class="field-group">
              <label for="freeModeDurationSelect">Free Mode Duration</label>
              <select id="freeModeDurationSelect">
                <option value="1h">1 Hour</option>
                <option value="3h">3 Hours</option>
                <option value="5h">5 Hours</option>
                <option value="12h">12 Hours</option>
                <option value="1d">1 Day</option>
                <option value="3d">3 Days</option>
                <option value="5d">5 Days</option>
                <option value="7d">7 Days</option>
                <option value="1m">1 Month</option>
              </select>
            </div>
            <div class="field-group">
              <label for="freeModeScriptSelect">Target Script</label>
              <select id="freeModeScriptSelect">
                <option value="">All Scripts</option>
              </select>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button id="enableFreeModeBtn" type="button" class="btn btn-success">🎉 Enable Free Mode</button>
              <button id="disableFreeModeBtn" type="button" class="btn btn-danger">🔒 Disable Free Mode</button>
            </div>
          </div>
        </div>

        <div class="card">
          <div class="card-title">📋 Recent Activity Logs</div>
          <div style="max-height:220px;overflow:auto;">
            <table>
              <thead>
                <tr><th>Action</th><th>Details</th><th>Time</th></tr>
              </thead>
              <tbody id="auditLogsBody"></tbody>
            </table>
          </div>
        </div>
      </section>

      <section id="tab-plans" class="tab-pane">
        <div class="grid-3">
          <div class="card">
            <div class="stat-label">Free</div>
            <div class="stat-value">1 Script</div>
            <div class="stat-label">Starter plan</div>
          </div>
          <div class="card">
            <div class="stat-label">Pro (1$)</div>
            <div class="stat-value">5 Scripts</div>
            <div class="stat-label">Activated via API key</div>
          </div>
          <div class="card">
            <div class="stat-label">Premium (2$)</div>
            <div class="stat-value">Unlimited Scripts</div>
            <div class="stat-label">Activated via API key</div>
          </div>
        </div>

        <div class="card">
          <div class="card-title">🔑 Activate Plan via API Key</div>
          <div class="field-group">
            <label for="userApiKeyInput">Your API Key</label>
            <input id="userApiKeyInput" type="text" placeholder="SADO-API-XXXX-XXXX-XXXX" />
          </div>
          <div class="field-group">
            <label for="apiUserDiscordNameInput">Discord Username / ID (optional)</label>
            <input id="apiUserDiscordNameInput" type="text" placeholder="e.g. sado / ID" />
          </div>
          <div>
            <button id="activateUserApiKeyBtn" class="btn btn-primary">Activate Plan</button>
          </div>
        </div>

        <div id="adminApiKeySection" class="card" style="display:none;">
          <div class="card-title">👑 Admin API Key Generator</div>
          <div class="grid-2">
            <div class="field-group">
              <label for="adminApiPlanSelect">Select Plan</label>
              <select id="adminApiPlanSelect">
                <option value="free">Free (1 Script)</option>
                <option value="premium_1" selected>Pro (1$) (5 Scripts)</option>
                <option value="premium_2">Premium (2$) (Unlimited Scripts)</option>
              </select>
            </div>
            <div class="field-group">
              <label for="adminApiLabelInput">Label / Note</label>
              <input id="adminApiLabelInput" type="text" placeholder="e.g. Customer 1" />
            </div>
          </div>
          <div>
            <button id="createAdminApiKeyBtn" class="btn btn-success">➕ Generate New API Key</button>
          </div>
          <div style="overflow:auto;">
            <table>
              <thead>
                <tr>
                  <th>API Key</th>
                  <th>Plan</th>
                  <th>Label</th>
                  <th>Redeemed By</th>
                  <th>Status</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody id="adminApiKeysBody"></tbody>
            </table>
          </div>
        </div>
      </section>

      <section id="tab-scripts" class="tab-pane">
        <div class="card">
          <div class="card-title">📜 Add New Protected Script</div>
          <div class="grid-2">
            <div class="field-group">
              <label for="scriptNameInput">Script Name</label>
              <input id="scriptNameInput" type="text" placeholder="Enter script name" />
            </div>
            <div class="field-group">
              <label for="scriptModeSelect">Source Type</label>
              <select id="scriptModeSelect">
                <option value="code">Lua Code</option>
                <option value="url">Raw URL</option>
                <option value="file">Upload File (.lua / .txt)</option>
              </select>
            </div>
          </div>
          <div id="scriptFileRow" class="field-group" style="display:none;">
            <label for="scriptFileInput">Select File</label>
            <input id="scriptFileInput" type="file" accept=".lua,.txt,.js,.json,text/*" />
          </div>
          <div class="field-group">
            <label for="scriptUrlInput">Raw URL (if URL selected)</label>
            <input id="scriptUrlInput" type="text" placeholder="https://..." />
          </div>
          <div class="field-group">
            <label for="scriptCodeInput">Lua Script Source / File Content</label>
            <textarea id="scriptCodeInput" placeholder="-- Paste your Lua script here or upload a file"></textarea>
          </div>
          <div class="grid-2" style="align-items:center;">
            <div class="field-group">
              <label for="scriptObfuscationToggle" style="display:flex;align-items:center;gap:8px;cursor:pointer;color:var(--text);">
                <input id="scriptObfuscationToggle" type="checkbox" checked style="width:16px;height:16px;accent-color:var(--primary);" />
                <span>Enable Obfuscation (VM & Anti-Hook Protection)</span>
              </label>
            </div>
            <div class="field-group" id="scriptObfPresetRow">
              <label for="scriptObfPresetSelect">Obfuscation Level</label>
              <select id="scriptObfPresetSelect">
                <option value="Low">Low (1-Layer SADO PROTECT • Base85 Fast)</option>
                <option value="Medium">Medium (1-Layer SADO PROTECT • Dual S-Box + Decoy)</option>
                <option value="Maximum" selected>Maximum (2-Layer SADO PROTECT • Nested Base85)</option>
              </select>
            </div>
          </div>
          <div id="scriptObfStrengthBox" class="obf-strength-bar-wrap">
            <div style="display:flex;justify-content:space-between;align-items:center;font-size:12px;">
              <strong id="scriptObfStrengthTitle" style="color:#7dd3fc;">🛡️ SADO PROTECT Maximum — 2-Layer Nested Base85</strong>
              <span id="scriptObfStrengthScore" style="color:#38bdf8;font-weight:700;">100%</span>
            </div>
            <div class="obf-strength-track">
              <div id="scriptObfStrengthFill" class="obf-strength-fill" style="width:100%;background:linear-gradient(90deg,#0284c7,#2563eb,#38bdf8);"></div>
            </div>
            <div id="scriptObfStrengthDesc" style="font-size:11.5px;color:#93b4d8;">Dual S-Box • 2-Pass ARX/CBC • Per-String Unique Salts • Heavy CFF + Dead States • Multi-API Anti-Hook • Memory Wipe</div>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button id="createScriptBtn" class="btn btn-primary">Create Script</button>
          </div>
        </div>

        <div class="card">
          <div class="card-title">Existing Scripts</div>
          <div id="editScriptModalBox" style="display:none;padding:12px;border:1px solid rgba(99,102,241,0.4);border-radius:12px;background:rgba(22,32,51,0.85);flex-direction:column;gap:10px;">
            <div style="font-size:13px;font-weight:700;">✏️ Update Script</div>
            <input id="editScriptIdInput" type="hidden" />
            <div class="grid-2">
              <div class="field-group">
                <label for="editScriptNameInput">Script Name</label>
                <input id="editScriptNameInput" type="text" />
              </div>
              <div class="field-group">
                <label for="editScriptModeSelect">Source Type</label>
                <select id="editScriptModeSelect">
                  <option value="code">Lua Code</option>
                  <option value="url">Raw URL</option>
                  <option value="file">File (.lua / .txt)</option>
                </select>
              </div>
            </div>
            <div class="field-group">
              <label for="editScriptFileInput">Load from File (.lua / .txt)</label>
              <input id="editScriptFileInput" type="file" accept=".lua,.txt,.js,.json,text/*" />
            </div>
            <div class="field-group">
              <label for="editScriptUrlInput">Raw URL</label>
              <input id="editScriptUrlInput" type="text" placeholder="https://..." />
            </div>
            <div class="field-group">
              <label for="editScriptCodeInput">Lua Script Source</label>
              <textarea id="editScriptCodeInput"></textarea>
            </div>
            <div class="grid-2" style="align-items:center;">
              <div class="field-group">
                <label for="editScriptObfToggle" style="display:flex;align-items:center;gap:8px;cursor:pointer;color:var(--text);">
                  <input id="editScriptObfToggle" type="checkbox" checked style="width:16px;height:16px;accent-color:var(--primary);" />
                  <span>Obfuscation Enabled</span>
                </label>
              </div>
              <div class="field-group" id="editScriptObfPresetRow">
                <label for="editScriptObfPresetSelect">Obfuscation Level</label>
                <select id="editScriptObfPresetSelect">
                  <option value="Low">Low (1-Layer SADO PROTECT • Base85 Fast)</option>
                  <option value="Medium">Medium (1-Layer SADO PROTECT • Dual S-Box + Decoy)</option>
                  <option value="Maximum" selected>Maximum (2-Layer SADO PROTECT • Nested Base85)</option>
                </select>
              </div>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button id="saveUpdatedScriptBtn" type="button" class="btn btn-success btn-sm">💾 Save Update</button>
              <button id="cancelEditScriptBtn" type="button" class="btn btn-ghost btn-sm">Cancel</button>
            </div>
          </div>
          <div style="overflow:auto;">
            <table>
              <thead>
                <tr><th>Name</th><th>Type</th><th>Obfuscation</th><th>Actions</th></tr>
              </thead>
              <tbody id="scriptsTableBody"></tbody>
            </table>
          </div>
        </div>
      </section>

      <section id="tab-obfuscation" class="tab-pane">
        <div class="card">
          <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;">
            <div>
              <div class="card-title">🛡️ SADO PROTECT Lua Obfuscator</div>
              <div class="stat-label">Multi-layer virtualized protection with dual polymorphic S-boxes, 2-pass ARX/CBC chaining, per-string unique salts, shuffled decoy pools, and anti-hook guards.</div>
            </div>
            <span class="pill pill-ok">⚡ Engine: SADO PROTECT</span>
          </div>
          <div class="obf-matrix">
            <div class="obf-feature-chip"><strong>Dual Polymorphic S-Box</strong><span>2 independent 256-byte boxes</span></div>
            <div class="obf-feature-chip"><strong>2-Pass ARX + CBC</strong><span>PRNG stream + bit-rotation</span></div>
            <div class="obf-feature-chip"><strong>Per-String Unique Salts</strong><span>No shared decryption key</span></div>
            <div class="obf-feature-chip"><strong>CFF + Dead States</strong><span>Flattened shuffled dispatcher</span></div>
            <div class="obf-feature-chip"><strong>Multi-API Anti-Hook</strong><span>iscclosure + debug.info guards</span></div>
            <div class="obf-feature-chip"><strong>Wipe-After-Load</strong><span>Clears tables + GC before run</span></div>
          </div>
          <div class="grid-2">
            <div class="field-group">
              <label for="obfPresetSelect">Protection Preset</label>
              <select id="obfPresetSelect">
                <option value="Low">Low (1-Layer SADO PROTECT • Base85 Fast)</option>
                <option value="Medium">Medium (1-Layer SADO PROTECT • Dual S-Box + Decoy)</option>
                <option value="Maximum" selected>Maximum (2-Layer SADO PROTECT • Nested Base85)</option>
              </select>
            </div>
            <div class="field-group">
              <label for="obfFileInput">Upload Lua File (.lua / .txt)</label>
              <input id="obfFileInput" type="file" accept=".lua,.txt,text/*" />
            </div>
          </div>
          <div class="field-group">
            <label for="obfSourceInput">Raw Lua Source Code</label>
            <textarea id="obfSourceInput" style="min-height:145px;font-family:monospace;" placeholder="-- Paste Lua source here or click ⚡ Obfuscate on any script in Scripts tab"></textarea>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button id="runObfuscateBtn" type="button" class="btn btn-primary">⚡ Obfuscate with SADO PROTECT</button>
            <button id="copyObfuscatedBtn" type="button" class="btn btn-success">📋 Copy Result</button>
            <button id="downloadObfuscatedBtn" type="button" class="btn btn-ghost">⬇️ Download .lua</button>
            <button id="clearObfuscatedBtn" type="button" class="btn btn-danger">🗑️ Clear</button>
          </div>
          <div id="obfStatsRow" class="obf-stats-row" style="display:none;">
            <span class="obf-stat-pill" id="obfStatLayers">Layers: 3</span>
            <span class="obf-stat-pill" id="obfStatInput">Input: 0 B</span>
            <span class="obf-stat-pill" id="obfStatOutput">Output: 0 B</span>
            <span class="obf-stat-pill" id="obfStatRatio">Expansion: 0x</span>
          </div>
          <div class="field-group">
            <label for="obfOutputCode">Obfuscated Output <span id="obfEngineBadge" style="color:#38bdf8;font-weight:700;"></span></label>
            <textarea id="obfOutputCode" readonly style="min-height:165px;font-family:monospace;" placeholder="Obfuscated SADO PROTECT Lua output will appear here..."></textarea>
          </div>
        </div>
      </section>

      <section id="tab-keys" class="tab-pane">
        <div class="card">
          <div class="card-title">🔑 Generate New License Key</div>
          <div class="grid-3">
            <div class="field-group">
              <label for="keyCustomCodeInput">Custom Key (leave empty to auto-generate)</label>
              <input id="keyCustomCodeInput" type="text" placeholder="SADO-HUB-XXXX-XXXX-XXXX" />
            </div>
            <div class="field-group">
              <label for="keyScriptSelect">Assigned Script</label>
              <select id="keyScriptSelect"></select>
            </div>
            <div class="field-group">
              <label for="keyDurationSelect">Duration</label>
              <select id="keyDurationSelect">
                <option value="1h">1 Hour</option>
                <option value="3h">3 Hours</option>
                <option value="5h">5 Hours</option>
                <option value="12h">12 Hours</option>
                <option value="1d">1 Day</option>
                <option value="3d">3 Days</option>
                <option value="5d">5 Days</option>
                <option value="7d">7 Days</option>
                <option value="1m">1 Month</option>
                <option value="lifetime" selected>Lifetime</option>
              </select>
            </div>
          </div>
          <div>
            <button id="createLicenseKeyBtn" type="button" class="btn btn-success">Generate Key</button>
          </div>
        </div>

        <div class="card">
          <div class="card-title">License Keys</div>
          <div style="overflow:auto;">
            <table>
              <thead>
                <tr><th>Key</th><th>Script</th><th>Duration / Status</th><th>Claimed By</th><th>Action</th></tr>
              </thead>
              <tbody id="keysTableBody"></tbody>
            </table>
          </div>
        </div>
      </section>

      <section id="tab-design" class="tab-pane">
        <div class="grid-2">
          <div class="card">
            <div class="card-title">🎨 Panel Design & Button Order</div>
            <div class="field-group">
              <label for="designTitleInput">Embed Title</label>
              <input id="designTitleInput" type="text" />
            </div>
            <div class="field-group">
              <label for="designDescInput">Description</label>
              <textarea id="designDescInput"></textarea>
            </div>
            <div class="field-group">
              <label for="designFooterInput">Footer Text</label>
              <input id="designFooterInput" type="text" />
            </div>
            <div id="designButtonsEditor" style="display:flex;flex-direction:column;gap:8px;"></div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button id="savePanelDesignBtn" class="btn btn-primary">Save Design</button>
              <button id="sendDesignedPanelBtn" class="btn btn-success">📤 Send Panel</button>
            </div>
          </div>

          <div class="card">
            <div class="card-title">👁️ Live Preview</div>
            <div id="panelLivePreview" class="preview-box"></div>
          </div>
        </div>
      </section>

      <section id="tab-access" class="tab-pane">
        <div class="grid-2">
          <div class="card">
            <div class="card-title">🛡️ Add to Whitelist</div>
            <div class="field-group">
              <label for="wlDiscordIdInput">Discord User ID</label>
              <input id="wlDiscordIdInput" type="text" placeholder="123456789012345678" />
            </div>
            <div class="field-group">
              <label for="wlScriptSelect">Select Script</label>
              <select id="wlScriptSelect"></select>
            </div>
            <div>
              <button id="addWhitelistBtn" class="btn btn-success">Add to Whitelist</button>
            </div>
            <div style="overflow:auto;">
              <table>
                <thead><tr><th>Discord ID</th><th>Script</th><th>Action</th></tr></thead>
                <tbody id="whitelistTableBody"></tbody>
              </table>
            </div>
          </div>

          <div class="card">
            <div class="card-title">⛔ Add to Blacklist</div>
            <div class="field-group">
              <label for="blDiscordIdInput">Discord User ID</label>
              <input id="blDiscordIdInput" type="text" placeholder="123456789012345678" />
            </div>
            <div>
              <button id="addBlacklistBtn" class="btn btn-danger">Add to Blacklist</button>
            </div>
            <div style="overflow:auto;">
              <table>
                <thead><tr><th>Discord ID</th><th>Action</th></tr></thead>
                <tbody id="blacklistTableBody"></tbody>
              </table>
            </div>
          </div>
        </div>

        <div class="card" style="margin-top:16px;border-color:rgba(239,68,68,0.35);">
          <div class="card-title">🧹 Reset / Wipe Data</div>
          <p style="color:var(--muted);font-size:13px;margin:0 0 12px 0;">Clear stuck whitelist, keys, and HWID locks immediately (saves to disk and Upstash), or wipe everything and start fresh.</p>
          <div style="display:flex;gap:10px;flex-wrap:wrap;">
            <button id="clearAccessStateBtn" type="button" class="btn btn-secondary">Clear Whitelist, Keys &amp; HWID</button>
            <button id="resetAllStateBtn" type="button" class="btn btn-danger">Reset All Data</button>
          </div>
        </div>
      </section>
    </main>
  </div>

  <div id="toastEl" class="toast"></div>

  <script>
    const CLIENT_GUILD_STORAGE_KEY = "arx_auth_active_guild_id";
    const urlParams = new URLSearchParams(window.location.search);
    const isAdminQuery = urlParams.get("admin") === "1";

    const clientState = {
      deviceGuildId: localStorage.getItem(CLIENT_GUILD_STORAGE_KEY) || "",
      snapshot: null,
      draftDesign: null
    };

    const escapeHtmlClient = (str) => {
      return String(str || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
    };

    const showToast = (msg) => {
      const el = document.getElementById("toastEl");
      if (!el) return;
      el.textContent = msg;
      el.classList.add("show");
      setTimeout(() => el.classList.remove("show"), 2600);
    };

    const apiRequest = async (endpoint, method = "GET", payload = null) => {
      const headers = { "Content-Type": "application/json" };
      if (clientState.deviceGuildId) {
        headers["x-guild-id"] = clientState.deviceGuildId;
      }
      const opts = { method, headers };
      if (payload !== null) {
        opts.body = JSON.stringify(payload);
      }
      const res = await fetch(endpoint, opts);
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || "Request failed (" + res.status + ")");
      }
      return data;
    };

    const styleLabelMap = {
      1: "Primary (Blue)",
      2: "Secondary (Gray)",
      3: "Success (Green)",
      4: "Danger (Red)"
    };

    const renderDesignEditor = () => {
      const editorEl = document.getElementById("designButtonsEditor");
      const previewEl = document.getElementById("panelLivePreview");
      if (!editorEl || !previewEl || !clientState.draftDesign) return;

      const d = clientState.draftDesign;
      document.getElementById("designTitleInput").value = d.title || "";
      document.getElementById("designDescInput").value = d.description || "";
      document.getElementById("designFooterInput").value = d.footerText || "";

      editorEl.innerHTML = "";
      (d.buttons || []).forEach((btn, idx) => {
        const row = document.createElement("div");
        row.className = "design-btn-row";
        row.innerHTML =
          "<span style='font-size:12px;color:#94a3b8;min-width:22px;'>#" +
          (idx + 1) +
          "</span>" +
          "<input type='text' data-btn-idx='" +
          idx +
          "' data-field='emoji' value='" +
          escapeHtmlClient(btn.emoji || "") +
          "' placeholder='Emoji' style='width:62px;text-align:center;' />" +
          "<input type='text' data-btn-idx='" +
          idx +
          "' data-field='label' value='" +
          escapeHtmlClient(btn.label) +
          "' placeholder='Button label' style='flex:1;min-width:120px;' />" +
          "<select data-btn-idx='" +
          idx +
          "' data-field='style' style='width:155px;'>" +
          "<option value='1' " +
          (btn.style === 1 ? "selected" : "") +
          ">" +
          styleLabelMap[1] +
          "</option>" +
          "<option value='2' " +
          (btn.style === 2 ? "selected" : "") +
          ">" +
          styleLabelMap[2] +
          "</option>" +
          "<option value='3' " +
          (btn.style === 3 ? "selected" : "") +
          ">" +
          styleLabelMap[3] +
          "</option>" +
          "<option value='4' " +
          (btn.style === 4 ? "selected" : "") +
          ">" +
          styleLabelMap[4] +
          "</option>" +
          "</select>" +
          "<button type='button' class='btn btn-ghost btn-sm' data-move-up='" +
          idx +
          "' " +
          (idx === 0 ? "disabled" : "") +
          ">▲</button>" +
          "<button type='button' class='btn btn-ghost btn-sm' data-move-down='" +
          idx +
          "' " +
          (idx === d.buttons.length - 1 ? "disabled" : "") +
          ">▼</button>";
        editorEl.appendChild(row);
      });

      editorEl.querySelectorAll("input, select").forEach((el) => {
        el.addEventListener("input", () => {
          const i = Number(el.getAttribute("data-btn-idx"));
          const f = el.getAttribute("data-field");
          if (clientState.draftDesign.buttons[i]) {
            clientState.draftDesign.buttons[i][f] = f === "style" ? Number(el.value) : el.value;
            renderLivePreview();
          }
        });
      });

      editorEl.querySelectorAll("[data-move-up]").forEach((el) => {
        el.addEventListener("click", () => {
          const i = Number(el.getAttribute("data-move-up"));
          if (i > 0) {
            const arr = clientState.draftDesign.buttons;
            const tmp = arr[i - 1];
            arr[i - 1] = arr[i];
            arr[i] = tmp;
            renderDesignEditor();
          }
        });
      });

      editorEl.querySelectorAll("[data-move-down]").forEach((el) => {
        el.addEventListener("click", () => {
          const i = Number(el.getAttribute("data-move-down"));
          const arr = clientState.draftDesign && clientState.draftDesign.buttons ? clientState.draftDesign.buttons : [];
          if (i < arr.length - 1) {
            const tmp = arr[i + 1];
            arr[i + 1] = arr[i];
            arr[i] = tmp;
            renderDesignEditor();
          }
        });
      });

      renderLivePreview();
    };

    const styleColorMap = {
      1: "#5865f2",
      2: "#4f545c",
      3: "#2d7d46",
      4: "#d83c3e"
    };

    const renderLivePreview = () => {
      const previewEl = document.getElementById("panelLivePreview");
      if (!previewEl || !clientState.draftDesign) return;
      const d = clientState.draftDesign;
      const btnsHtml = (d.buttons || [])
        .map((b) => {
          const stNum = Number(b.style || 1);
          const bgVal = styleColorMap[stNum] || styleColorMap[1];
          return (
            "<span class='preview-btn-item' style='background:" +
            bgVal +
            ";'>" +
            escapeHtmlClient(b.emoji || "") +
            " " +
            escapeHtmlClient(b.label) +
            "</span>"
          );
        })
        .join("");

      previewEl.innerHTML =
        "<div style='font-weight:700;font-size:15px;'>" +
        escapeHtmlClient(d.title) +
        "</div>" +
        "<div style='font-size:13px;color:#cbd5e1;'>" +
        escapeHtmlClient(d.description) +
        "</div>" +
        "<div class='preview-btns'>" +
        btnsHtml +
        "</div>" +
        "<div style='font-size:11px;color:#94a3b8;'>" +
        escapeHtmlClient(d.footerText) +
        "</div>";
    };

    const applySnapshotToUi = (snap) => {
      const prevOwnerId =
        clientState.snapshot &&
        clientState.snapshot.discordAccount &&
        clientState.snapshot.discordAccount.user
          ? clientState.snapshot.discordAccount.user.userId
          : "";
      const nextOwnerId =
        snap && snap.discordAccount && snap.discordAccount.user
          ? snap.discordAccount.user.userId
          : "";

      clientState.snapshot = snap;
      const guild = snap.guild || {};
      const plan = snap.plan || {};

      if (guild.guildId) {
        clientState.deviceGuildId = guild.guildId;
        localStorage.setItem(CLIENT_GUILD_STORAGE_KEY, guild.guildId);
      } else if (prevOwnerId !== nextOwnerId) {
        clientState.deviceGuildId = "";
        localStorage.removeItem(CLIENT_GUILD_STORAGE_KEY);
      }

      const botPill = document.getElementById("botStatusPill");
      if (botPill) {
        fetch("/health", { cache: "no-store" })
          .then((r) => r.json())
          .then((h) => {
            if (h && h.gatewayReady) {
              botPill.className = "pill pill-ok";
              botPill.textContent = "● Bot: Online";
            } else if (h && h.botConnected) {
              botPill.className = "pill";
              botPill.textContent = "● Bot: Connecting";
            } else {
              botPill.className = "pill pill-err";
              botPill.textContent = "● Bot: Offline";
            }
          })
          .catch(() => {
            botPill.className = "pill pill-err";
            botPill.textContent = "● Bot: Offline";
          });
      }

      if (document.getElementById("headerGuildName")) {
        const gText =
          guild.guildName &&
          !/^Discord Sunucusu/i.test(guild.guildName) &&
          !/^Sunucu\\s*#/i.test(guild.guildName) &&
          !/^Sunucu$/i.test(guild.guildName)
            ? guild.guildName
            : guild.guildId
              ? "Server (" + String(guild.guildId).slice(-4) + ")"
              : "No Server Linked";
        document.getElementById("headerGuildName").textContent = gText;
      }
      const guildErrBox = document.getElementById("guildNameFetchErrorBox");
      if (guildErrBox) {
        if (guild.nameFetchError) {
          guildErrBox.style.display = "block";
          guildErrBox.textContent = "⚠️ Server adı alınmadı: " + guild.nameFetchError;
        } else {
          guildErrBox.style.display = "none";
          guildErrBox.textContent = "";
        }
      }
      if (document.getElementById("headerPlanName")) {
        document.getElementById("headerPlanName").textContent = plan.name || "Free";
      }

      const accInfo = snap.discordAccount || {};
      const loginBanner = document.getElementById("loginRequiredBanner");
      if (loginBanner) {
        loginBanner.style.display = accInfo.connected && accInfo.user ? "none" : "flex";
      }
      const cornerBtn = document.getElementById("cornerProfileBtn");
      const connBox = document.getElementById("accountPopoverConnected");
      const guestBox = document.getElementById("accountPopoverGuest");
      const loginLink = document.getElementById("discordLoginContinueBtn");
      if (loginLink) {
        loginLink.href = "/auth/discord";
      }

      if (accInfo.connected && accInfo.user) {
        if (cornerBtn) {
          if (accInfo.user.avatarUrl) {
            cornerBtn.innerHTML = "<img src='" + escapeHtmlClient(accInfo.user.avatarUrl) + "' alt='Avatar' />";
          } else {
            const ch = (accInfo.user.displayName || accInfo.user.username || "D")
              .charAt(0)
              .toUpperCase();
            cornerBtn.textContent = ch;
          }
        }
        if (connBox) connBox.style.display = "block";
        if (guestBox) guestBox.style.display = "none";
        const displayAcctName =
          accInfo.user.displayName ||
          accInfo.user.username ||
          accInfo.user.userId ||
          "Discord User";
        if (document.getElementById("popoverUserName")) {
          document.getElementById("popoverUserName").textContent = displayAcctName;
        }
        if (document.getElementById("popoverUserId")) {
          document.getElementById("popoverUserId").textContent =
            "ID: " +
            accInfo.user.userId +
            (accInfo.user.username ? " (@" + accInfo.user.username + ")" : "");
        }
        const avImg = document.getElementById("popoverUserAvatar");
        if (avImg) {
          if (accInfo.user.avatarUrl) {
            avImg.src = accInfo.user.avatarUrl;
            avImg.style.display = "block";
          } else {
            avImg.style.display = "none";
          }
        }
      } else {
        if (cornerBtn) cornerBtn.innerHTML = "👤";
        if (connBox) connBox.style.display = "none";
        if (guestBox) guestBox.style.display = "block";
      }

      const guildInp = document.getElementById("guildIdInput");
      if (guildInp && document.activeElement !== guildInp) {
        guildInp.value = guild.guildId || "";
      }
      const chInp = document.getElementById("panelChannelInput");
      if (chInp && document.activeElement !== chInp) {
        chInp.value = guild.panelChannelId || "";
      }

      const scripts = snap.scripts || [];
      const keys = snap.keys || [];
      const wl = snap.whitelist || [];
      const bl = snap.blacklist || [];
      const fm = snap.freeMode || {};

      const fmPill = document.getElementById("freeModeStatusPill");
      if (fmPill) {
        if (fm.enabled) {
          fmPill.className = "pill pill-ok";
          fmPill.textContent = "ON • " + (fm.remainingText || fm.durationLabel || "Active");
        } else {
          fmPill.className = "pill";
          fmPill.textContent = "Inactive";
        }
      }
      const fmDurSel = document.getElementById("freeModeDurationSelect");
      if (fmDurSel && fm.durationPreset && document.activeElement !== fmDurSel) {
        fmDurSel.value = fm.durationPreset;
      }

      const scriptsEl = document.getElementById("statScriptsCount");
      const keysEl = document.getElementById("statKeysCount");
      const wlEl = document.getElementById("statWlCount");
      const blEl = document.getElementById("statBlCount");
      if (scriptsEl) scriptsEl.textContent = String(scripts.length);
      if (keysEl) keysEl.textContent = String(keys.length);
      if (wlEl) wlEl.textContent = String(wl.length);
      if (blEl) blEl.textContent = String(bl.length);

      const scriptOptionsHtml =
        scripts.length > 0
          ? scripts
              .map(
                (s) =>
                  "<option value='" +
                  escapeHtmlClient(s.id) +
                  "'>" +
                  escapeHtmlClient(s.name) +
                  "</option>"
              )
              .join("")
          : "<option value=''>Create a script first</option>";
      const keyScriptSelectEl = document.getElementById("keyScriptSelect");
      const prevKeyScriptVal = keyScriptSelectEl ? keyScriptSelectEl.value : "";
      if (keyScriptSelectEl) {
        keyScriptSelectEl.innerHTML = scriptOptionsHtml;
        if (prevKeyScriptVal && scripts.some((s) => s.id === prevKeyScriptVal)) {
          keyScriptSelectEl.value = prevKeyScriptVal;
        }
      }

      const wlScriptSelectEl = document.getElementById("wlScriptSelect");
      const prevWlScriptVal = wlScriptSelectEl ? wlScriptSelectEl.value : "";
      if (wlScriptSelectEl) {
        wlScriptSelectEl.innerHTML = scriptOptionsHtml;
        if (prevWlScriptVal && scripts.some((s) => s.id === prevWlScriptVal)) {
          wlScriptSelectEl.value = prevWlScriptVal;
        }
      }

      const panelScriptSelectEl = document.getElementById("panelScriptSelect");
      if (panelScriptSelectEl) {
        const prevSelectedPanelScript = panelScriptSelectEl.value || "";
        const panelScriptOptionsHtml =
          "<option value=''>Default Panel (All / Unbound)</option>" +
          scripts
            .map(
              (s) =>
                "<option value='" +
                escapeHtmlClient(s.id) +
                "'>" +
                escapeHtmlClient(s.name) +
                "</option>"
            )
            .join("");
        panelScriptSelectEl.innerHTML = panelScriptOptionsHtml;
        if (prevSelectedPanelScript && scripts.some((s) => s.id === prevSelectedPanelScript)) {
          panelScriptSelectEl.value = prevSelectedPanelScript;
        }
      }

      const freeModeScriptSelectEl = document.getElementById("freeModeScriptSelect");
      if (freeModeScriptSelectEl) {
        const prevFmScript = fm.scriptId || freeModeScriptSelectEl.value || "";
        freeModeScriptSelectEl.innerHTML =
          "<option value=''>All Scripts</option>" +
          scripts
            .map(
              (s) =>
                "<option value='" +
                escapeHtmlClient(s.id) +
                "'>" +
                escapeHtmlClient(s.name) +
                "</option>"
            )
            .join("");
        if (prevFmScript && scripts.some((s) => s.id === prevFmScript)) {
          freeModeScriptSelectEl.value = prevFmScript;
        }
      }

      document.getElementById("scriptsTableBody").innerHTML = scripts
        .map(function (s) {
          const modeLabel = s.mode === "url" ? "URL" : s.mode === "file" ? "File" : "Code";
          const obfEnabled = s.obfuscationEnabled !== false;
          const _normP = (v) => (v === "Light" || v === "Low") ? "Low" : (v === "Strong" || v === "Medium") ? "Medium" : "Maximum";
          const obfLabel = obfEnabled ? "ON (" + _normP(s.obfuscationPreset) + ")" : "OFF";
          return (
            "<tr>" +
            "<td>" +
            escapeHtmlClient(s.name) +
            "</td>" +
            "<td>" +
            escapeHtmlClient(modeLabel) +
            "</td>" +
            "<td><span class='pill " +
            (obfEnabled ? "pill-ok" : "") +
            "'>" +
            escapeHtmlClient(obfLabel) +
            "</span></td>" +
            "<td style='display:flex;gap:6px;flex-wrap:wrap;'>" +
            "<button type='button' class='btn btn-primary btn-sm' data-edit-script='" +
            escapeHtmlClient(s.id) +
            "'>Update</button>" +
            "<button type='button' class='btn btn-danger btn-sm' data-del-script='" +
            escapeHtmlClient(s.id) +
            "'>Delete</button>" +
            "</td>" +
            "</tr>"
          );
        })
        .join("");

      document.querySelectorAll("[data-edit-script]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const targetId = btn.getAttribute("data-edit-script");
          const foundScript = ((clientState.snapshot && clientState.snapshot.scripts) || []).find(
            (item) => item.id === targetId
          );
          const box = document.getElementById("editScriptModalBox");
          if (foundScript && box) {
            document.getElementById("editScriptIdInput").value = foundScript.id;
            document.getElementById("editScriptNameInput").value = foundScript.name || "";
            document.getElementById("editScriptModeSelect").value = foundScript.mode || "code";
            document.getElementById("editScriptUrlInput").value = foundScript.url || "";
            document.getElementById("editScriptCodeInput").value = foundScript.code || "";
            const editObfChk = document.getElementById("editScriptObfToggle");
            const editObfPreset = document.getElementById("editScriptObfPresetSelect");
            const editObfRow = document.getElementById("editScriptObfPresetRow");
            if (editObfChk) {
              editObfChk.checked = foundScript.obfuscationEnabled !== false;
              if (editObfRow) editObfRow.style.display = editObfChk.checked ? "flex" : "none";
            }
            if (editObfPreset) {
              editObfPreset.value = (foundScript.obfuscationPreset === "Light" || foundScript.obfuscationPreset === "Low") ? "Low" : (foundScript.obfuscationPreset === "Strong" || foundScript.obfuscationPreset === "Medium") ? "Medium" : "Maximum";
            }
            const editFileInp = document.getElementById("editScriptFileInput");
            if (editFileInp) editFileInp.value = "";
            box.style.display = "flex";
            box.scrollIntoView({ behavior: "smooth", block: "nearest" });
          }
        });
      });

            document.querySelectorAll("[data-del-script]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          try {
            await apiRequest(
              "/api/scripts/" + encodeURIComponent(btn.getAttribute("data-del-script")),
              "DELETE"
            );
            showToast("Script deleted");
            await refreshDashboardSnapshot();
          } catch (err) {
            showToast(err.message);
          }
        });
      });

      document.getElementById("keysTableBody").innerHTML = keys
        .map(function (k) {
          const matchedSc = scripts.find((sc) => sc.id === k.scriptId);
          const scName = matchedSc ? matchedSc.name : k.scriptId || "-";
          const isRevoked = Boolean(k.revoked);
          let durText = k.durationLabel || "Lifetime";
          if (k.expiresAt) {
            const expMs = Date.parse(String(k.expiresAt));
            if (Number.isFinite(expMs)) {
              const diff = expMs - Date.now();
              if (diff <= 0) {
                durText = "Expired ❌";
              } else {
                const minsLeft = Math.ceil(diff / 60000);
                const hrsLeft = Math.ceil(diff / 3600000);
                const daysLeft = Math.ceil(diff / 86400000);
                durText =
                  minsLeft < 60
                    ? minsLeft + "m left"
                    : hrsLeft < 48
                      ? hrsLeft + "h left"
                      : daysLeft + "d left";
              }
            }
          }
          const statusBadge = isRevoked
            ? "<span class='pill' style='background:rgba(239,68,68,0.16);border-color:rgba(239,68,68,0.4);color:#fca5a5;'>Deactivated</span>"
            : "<span class='pill pill-ok'>" + escapeHtmlClient(durText) + "</span>";
          const toggleLabel = isRevoked ? "Activate" : "Deactivate";
          const toggleClass = isRevoked ? "btn btn-success btn-sm" : "btn btn-ghost btn-sm";
          const claimedLabel = k.claimedByTag || k.claimedBy || "Unclaimed";
          const claimedAvatarHtml = k.claimedByAvatar
            ? "<img src='" +
              escapeHtmlClient(k.claimedByAvatar) +
              "' alt='' style='width:22px;height:22px;border-radius:50%;object-fit:cover;vertical-align:middle;margin-right:6px;' />"
            : "";
          return (
            "<tr>" +
            "<td><code>" +
            escapeHtmlClient(k.code) +
            "</code></td>" +
            "<td>" +
            escapeHtmlClient(scName) +
            "</td>" +
            "<td>" +
            statusBadge +
            "</td>" +
            "<td>" +
            claimedAvatarHtml +
            escapeHtmlClient(claimedLabel) +
            "</td>" +
            "<td style='display:flex;gap:6px;flex-wrap:wrap;'>" +
            "<button class='" +
            toggleClass +
            "' data-toggle-key='" +
            escapeHtmlClient(k.id) +
            "'>" +
            toggleLabel +
            "</button>" +
            "<button class='btn btn-danger btn-sm' data-del-key='" +
            escapeHtmlClient(k.id) +
            "'>Delete</button>" +
            "</td>" +
            "</tr>"
          );
        })
        .join("");

      document.querySelectorAll("[data-toggle-key]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          try {
            const res = await apiRequest(
              "/api/keys/" + encodeURIComponent(btn.getAttribute("data-toggle-key")) + "/toggle",
              "POST",
              {}
            );
            showToast(res && res.revoked ? "Key deactivated" : "Key activated");
            await refreshDashboardSnapshot();
          } catch (err) {
            showToast(err.message);
          }
        });
      });

      document.querySelectorAll("[data-del-key]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          try {
            await apiRequest(
              "/api/keys/" + encodeURIComponent(btn.getAttribute("data-del-key")),
              "DELETE"
            );
            showToast("Key deleted");
            await refreshDashboardSnapshot();
          } catch (err) {
            showToast(err.message);
          }
        });
      });

      document.getElementById("whitelistTableBody").innerHTML = wl
        .map(function (w) {
          const matchedScript = scripts.find((sc) => sc.id === w.scriptId);
          const scriptLabel = matchedScript ? matchedScript.name : w.scriptId || "-";
          const userLabel = w.discordName || w.tag || w.discordId;
          const avatarHtml = w.avatarUrl
            ? "<img src='" +
              escapeHtmlClient(w.avatarUrl) +
              "' alt='' style='width:24px;height:24px;border-radius:50%;object-fit:cover;vertical-align:middle;margin-right:8px;' />"
            : "";
          return (
            "<tr>" +
            "<td>" +
            avatarHtml +
            "<span>" +
            escapeHtmlClient(userLabel) +
            "</span> <code style='font-size:11px;opacity:0.75;'>" +
            escapeHtmlClient(w.discordId) +
            "</code></td>" +
            "<td>" +
            escapeHtmlClient(scriptLabel) +
            "</td>" +
            "<td><button class='btn btn-danger btn-sm' data-del-wl='" +
            escapeHtmlClient(w.discordId) +
            "' data-del-wl-script='" +
            escapeHtmlClient(w.scriptId || "") +
            "'>Remove</button></td>" +
            "</tr>"
          );
        })
        .join("");

      document.querySelectorAll("[data-del-wl]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          try {
            const uidVal = encodeURIComponent(btn.getAttribute("data-del-wl"));
            const sidVal = btn.getAttribute("data-del-wl-script") || "";
            const q = sidVal ? "?scriptId=" + encodeURIComponent(sidVal) : "";
            await apiRequest("/api/whitelist/" + uidVal + q, "DELETE");
            showToast("Removed from whitelist");
            await refreshDashboardSnapshot();
          } catch (err) {
            showToast(err.message);
          }
        });
      });

      document.getElementById("blacklistTableBody").innerHTML = bl
        .map(function (b) {
          return (
            "<tr>" +
            "<td>" +
            escapeHtmlClient(b.discordId) +
            "</td>" +
            "<td><button class='btn btn-danger btn-sm' data-del-bl='" +
            escapeHtmlClient(b.discordId) +
            "'>Remove</button></td>" +
            "</tr>"
          );
        })
        .join("");

      document.querySelectorAll("[data-del-bl]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          try {
            await apiRequest(
              "/api/blacklist/" + encodeURIComponent(btn.getAttribute("data-del-bl")),
              "DELETE"
            );
            showToast("Removed from blacklist");
            await refreshDashboardSnapshot();
          } catch (err) {
            showToast(err.message);
          }
        });
      });

      document.getElementById("auditLogsBody").innerHTML = (snap.auditLogs || [])
        .slice(0, 12)
        .map(function (l) {
          return (
            "<tr>" +
            "<td>" +
            escapeHtmlClient(l.action) +
            "</td>" +
            "<td>" +
            escapeHtmlClient(l.details) +
            "</td>" +
            "<td>" +
            escapeHtmlClient(l.timestamp ? new Date(l.timestamp).toLocaleTimeString() : "") +
            "</td>" +
            "</tr>"
          );
        })
        .join("");

      const adminSection = document.getElementById("adminApiKeySection");
      if (adminSection) {
        adminSection.style.display = snap.isAdminView ? "flex" : "none";
      }
      if (snap.isAdminView) {
        document.getElementById("adminApiKeysBody").innerHTML = (snap.apiKeys || [])
          .map(function (ak) {
            const whoUsed = ak.usedByUser
              ? ak.usedByUser.displayName || ak.usedByUser.username || ak.usedByUser.userId || ""
              : "Unused";
            return (
              "<tr>" +
              "<td><code>" +
              escapeHtmlClient(ak.code) +
              "</code></td>" +
              "<td>" +
              escapeHtmlClient(ak.planName) +
              "</td>" +
              "<td>" +
              escapeHtmlClient(ak.label || "-") +
              "</td>" +
              "<td>" +
              escapeHtmlClient(whoUsed) +
              "</td>" +
              "<td>" +
              (ak.revoked ? "Revoked" : "Active") +
              "</td>" +
              "<td><button class='btn btn-danger btn-sm' data-revoke-api='" +
              escapeHtmlClient(ak.id) +
              "'>Delete</button></td>" +
              "</tr>"
            );
          })
          .join("");

        document.querySelectorAll("[data-revoke-api]").forEach((btn) => {
          btn.addEventListener("click", async () => {
            try {
              await apiRequest(
                "/api/admin/api-keys/" + encodeURIComponent(btn.getAttribute("data-revoke-api")),
                "DELETE"
              );
              showToast("API key deleted");
              await refreshDashboardSnapshot();
            } catch (err) {
              showToast(err.message);
            }
          });
        });
      }

      const defaultDesignFallback = {
        title: "SADO PROTECT • License & Script Panel",
        description:
          "Use the buttons below to redeem your license key, reset your HWID, or retrieve your protected script.",
        color: 3899382,
        footerText: "SADO PROTECT • Premium Security System",
        imageUrl: "",
        buttons: [
          { id: "btn_redeem_key", label: "Redeem Key", style: 1, emoji: "🔑" },
          { id: "btn_get_script", label: "Get Script", style: 3, emoji: "📜" },
          { id: "btn_reset_hwid", label: "Reset HWID", style: 4, emoji: "⚙️" },
          { id: "btn_stats", label: "My Stats", style: 2, emoji: "📊" }
        ]
      };

      const incomingDesign =
        snap.panelDesign &&
        typeof snap.panelDesign === "object" &&
        Array.isArray(snap.panelDesign.buttons) &&
        snap.panelDesign.buttons.length > 0
          ? snap.panelDesign
          : defaultDesignFallback;

      if (
        prevOwnerId !== nextOwnerId ||
        !clientState.draftDesign ||
        !Array.isArray(clientState.draftDesign.buttons) ||
        clientState.draftDesign.buttons.length === 0
      ) {
        clientState.draftDesign = JSON.parse(JSON.stringify(incomingDesign));
        renderDesignEditor();
      }
    };

    const refreshDashboardSnapshot = async () => {
      try {
        const queryStr = isAdminQuery ? "?admin=1" : "";
        const snap = await apiRequest("/api/snapshot" + queryStr, "GET");
        applySnapshotToUi(snap);
      } catch (err) {
        showToast(err.message);
      }
    };

    const bindDashboardEvents = () => {
      document.querySelectorAll(".nav-btn").forEach((btn) => {
        btn.onclick = () => {
          document.querySelectorAll(".nav-btn").forEach((b) => b.classList.remove("active"));
          btn.classList.add("active");
          const tabName = btn.getAttribute("data-tab");
          document.querySelectorAll(".tab-pane").forEach((p) => p.classList.remove("active"));
          const pane = document.getElementById("tab-" + tabName);
          if (pane) pane.classList.add("active");
          if (pane && window.innerWidth <= 820) pane.scrollIntoView({ behavior: "smooth" });
        };
      });

      const cornerProfileBtn = document.getElementById("cornerProfileBtn");
      const accountPopover = document.getElementById("discordAccountPopover");
      if (cornerProfileBtn && accountPopover) {
        cornerProfileBtn.onclick = (ev) => {
          ev.stopPropagation();
          accountPopover.classList.toggle("open");
        };
        document.addEventListener("click", (ev) => {
          if (!accountPopover.contains(ev.target) && ev.target !== cornerProfileBtn) {
            accountPopover.classList.remove("open");
          }
        });
      }

      const disconnectBtn = document.getElementById("disconnectDiscordBtn");
      if (disconnectBtn) {
        disconnectBtn.onclick = async () => {
          try {
            await apiRequest("/api/auth/discord/logout", "POST", {});
            clientState.deviceGuildId = "";
            localStorage.removeItem(CLIENT_GUILD_STORAGE_KEY);
            showToast("Discord account disconnected");
            await refreshDashboardSnapshot();
          } catch (err) {
            showToast(err.message);
          }
        };
      }

      const refreshBtn = document.getElementById("refreshSnapshotBtn");
      if (refreshBtn) refreshBtn.onclick = refreshDashboardSnapshot;

      const saveGuildBtn = document.getElementById("saveGuildSettingsBtn");
      if (saveGuildBtn) {
        saveGuildBtn.onclick = async () => {
          try {
            const guildId = document.getElementById("guildIdInput").value.trim();
            const panelChannelId = document.getElementById("panelChannelInput").value.trim();
            if (guildId) {
              clientState.deviceGuildId = guildId;
              localStorage.setItem(CLIENT_GUILD_STORAGE_KEY, guildId);
            }
            const saveRes = await apiRequest("/api/guild/settings", "POST", {
              guildId,
              panelChannelId
            });
            if (saveRes && saveRes.guildName && document.getElementById("headerGuildName")) {
              document.getElementById("headerGuildName").textContent = saveRes.guildName;
            }
            const guildErrBox2 = document.getElementById("guildNameFetchErrorBox");
            if (guildErrBox2) {
              if (saveRes && saveRes.nameFetchError) {
                guildErrBox2.style.display = "block";
                guildErrBox2.textContent = "⚠️ Server adı alınmadı: " + saveRes.nameFetchError;
              } else {
                guildErrBox2.style.display = "none";
                guildErrBox2.textContent = "";
              }
            }
            showToast("Server and channel settings saved");
            await refreshDashboardSnapshot();
          } catch (err) {
            showToast(err.message);
          }
        };
      }

      const enableFreeModeBtn = document.getElementById("enableFreeModeBtn");
      if (enableFreeModeBtn) {
        enableFreeModeBtn.onclick = async () => {
          try {
            const durationPreset = document.getElementById("freeModeDurationSelect").value;
            const scriptId = document.getElementById("freeModeScriptSelect").value;
            const res = await apiRequest("/api/freemode", "POST", {
              enabled: true,
              durationPreset,
              scriptId
            });
            showToast("Free Mode enabled (" + (res && res.freeMode ? res.freeMode.durationLabel : durationPreset) + ")");
            await refreshDashboardSnapshot();
          } catch (err) {
            showToast(err.message);
          }
        };
      }

      const disableFreeModeBtn = document.getElementById("disableFreeModeBtn");
      if (disableFreeModeBtn) {
        disableFreeModeBtn.onclick = async () => {
          try {
            await apiRequest("/api/freemode", "POST", { enabled: false });
            showToast("Free Mode disabled");
            await refreshDashboardSnapshot();
          } catch (err) {
            showToast(err.message);
          }
        };
      }

      const triggerSendPanel = async () => {
        try {
          const guildId = document.getElementById("guildIdInput").value.trim();
          const channelId = document.getElementById("panelChannelInput").value.trim();
          const panelScriptSel = document.getElementById("panelScriptSelect");
          const scriptId = panelScriptSel ? panelScriptSel.value.trim() : "";
          await apiRequest("/api/panel/send", "POST", { guildId, channelId, scriptId });
          showToast(scriptId ? "Script-specific panel sent to channel" : "Panel sent to channel");
          await refreshDashboardSnapshot();
        } catch (err) {
          showToast(err.message);
        }
      };

      const sendQuickBtn = document.getElementById("sendPanelQuickBtn");
      if (sendQuickBtn) sendQuickBtn.onclick = triggerSendPanel;
      const sendDesignedBtn = document.getElementById("sendDesignedPanelBtn");
      if (sendDesignedBtn) sendDesignedBtn.onclick = triggerSendPanel;

      const scriptObfToggle = document.getElementById("scriptObfuscationToggle");
      const scriptObfPresetRow = document.getElementById("scriptObfPresetRow");
      if (scriptObfToggle && scriptObfPresetRow) {
        scriptObfToggle.onchange = () => {
          scriptObfPresetRow.style.display = scriptObfToggle.checked ? "flex" : "none";
        };
      }

      const scriptModeSelect = document.getElementById("scriptModeSelect");
      const scriptFileRow = document.getElementById("scriptFileRow");
      const scriptFileInput = document.getElementById("scriptFileInput");
      if (scriptModeSelect && scriptFileRow) {
        const syncCreateScriptModeUi = () => {
          const isFileMode = scriptModeSelect.value === "file";
          scriptFileRow.style.display = isFileMode ? "flex" : "none";
          if (isFileMode && scriptFileInput) {
            scriptFileInput.click();
          }
        };
        scriptModeSelect.onchange = syncCreateScriptModeUi;
      }

      if (scriptFileInput) {
        scriptFileInput.onchange = async () => {
          const file = scriptFileInput.files && scriptFileInput.files[0];
          if (!file) return;
          const text = await file.text();
          document.getElementById("scriptCodeInput").value = text;
          const nameInp = document.getElementById("scriptNameInput");
          if (nameInp && !nameInp.value.trim()) {
            nameInp.value = file.name.replace(/\.[^/.]+$/, "");
          }
          showToast("File loaded: " + file.name);
        };
      }

      const editScriptObfToggle = document.getElementById("editScriptObfToggle");
      const editScriptObfPresetRow = document.getElementById("editScriptObfPresetRow");
      if (editScriptObfToggle && editScriptObfPresetRow) {
        editScriptObfToggle.onchange = () => {
          editScriptObfPresetRow.style.display = editScriptObfToggle.checked ? "flex" : "none";
        };
      }

      const createScriptBtn = document.getElementById("createScriptBtn");
      if (createScriptBtn) {
        createScriptBtn.onclick = async () => {
          try {
            const name = document.getElementById("scriptNameInput").value.trim();
            const mode = document.getElementById("scriptModeSelect").value;
            const url = document.getElementById("scriptUrlInput").value.trim();
            const code = document.getElementById("scriptCodeInput").value;
            const obfuscationEnabled = scriptObfToggle ? scriptObfToggle.checked : true;
            const obfuscationPreset = document.getElementById("scriptObfPresetSelect") ? document.getElementById("scriptObfPresetSelect").value : "Maximum";
            const fileName =
              scriptFileInput && scriptFileInput.files && scriptFileInput.files[0]
                ? scriptFileInput.files[0].name
                : "";
            await apiRequest("/api/scripts", "POST", {
              name,
              mode,
              url,
              code,
              fileName,
              obfuscationEnabled,
              obfuscationPreset
            });
            document.getElementById("scriptNameInput").value = "";
            document.getElementById("scriptUrlInput").value = "";
            document.getElementById("scriptCodeInput").value = "";
            if (scriptFileInput) scriptFileInput.value = "";
            showToast("Script created");
            await refreshDashboardSnapshot();
          } catch (err) {
            showToast(err.message);
          }
        };
      }

      const editScriptFileInput = document.getElementById("editScriptFileInput");
      if (editScriptFileInput) {
        editScriptFileInput.onchange = async () => {
          const file = editScriptFileInput.files && editScriptFileInput.files[0];
          if (!file) return;
          const text = await file.text();
          document.getElementById("editScriptCodeInput").value = text;
          document.getElementById("editScriptModeSelect").value = "file";
          const editNameInp = document.getElementById("editScriptNameInput");
          if (editNameInp && !editNameInp.value.trim()) {
            editNameInp.value = file.name.replace(/\.[^/.]+$/, "");
          }
          showToast("File loaded: " + file.name);
        };
      }

      const saveUpdatedScriptBtn = document.getElementById("saveUpdatedScriptBtn");
      const cancelEditScriptBtn = document.getElementById("cancelEditScriptBtn");
      if (cancelEditScriptBtn) {
        cancelEditScriptBtn.onclick = () => {
          const box = document.getElementById("editScriptModalBox");
          if (box) box.style.display = "none";
        };
      }
      if (saveUpdatedScriptBtn) {
        saveUpdatedScriptBtn.onclick = async () => {
          try {
            const scriptId = document.getElementById("editScriptIdInput").value.trim();
            const name = document.getElementById("editScriptNameInput").value.trim();
            const mode = document.getElementById("editScriptModeSelect").value;
            const url = document.getElementById("editScriptUrlInput").value.trim();
            const code = document.getElementById("editScriptCodeInput").value;
            const obfuscationEnabled = editScriptObfToggle ? editScriptObfToggle.checked : true;
            const obfuscationPreset = document.getElementById("editScriptObfPresetSelect") ? document.getElementById("editScriptObfPresetSelect").value : "Maximum";
            const fileName =
              editScriptFileInput && editScriptFileInput.files && editScriptFileInput.files[0]
                ? editScriptFileInput.files[0].name
                : "";
            const updateRes = await apiRequest("/api/scripts/" + encodeURIComponent(scriptId), "PUT", {
              name,
              mode,
              url,
              code,
              fileName,
              obfuscationEnabled,
              obfuscationPreset
            });
            const box = document.getElementById("editScriptModalBox");
            if (box) box.style.display = "none";
            const updCount = updateRes && updateRes.panelSync ? Number(updateRes.panelSync.updated || 0) : 0;
            showToast(updCount > 0 ? "Script updated & " + updCount + " active panel(s) refreshed" : "Script updated");
            await refreshDashboardSnapshot();
          } catch (err) {
            showToast(err.message);
          }
        };
      }

      const obfFileInput = document.getElementById("obfFileInput");
      if (obfFileInput) {
        obfFileInput.onchange = async () => {
          const file = obfFileInput.files && obfFileInput.files[0];
          if (!file) return;
          const text = await file.text();
          document.getElementById("obfSourceInput").value = text;
          showToast("Loaded: " + file.name);
        };
      }

      const runObfuscateBtn = document.getElementById("runObfuscateBtn");
      if (runObfuscateBtn) {
        runObfuscateBtn.onclick = async () => {
          try {
            const code = document.getElementById("obfSourceInput").value;
            const preset = document.getElementById("obfPresetSelect").value;
            if (!code.trim()) {
              showToast("Enter Lua source code first");
              return;
            }
            const res = await apiRequest("/api/obfuscate", "POST", { code, preset });
            document.getElementById("obfOutputCode").value = res.obfuscatedCode || "";
            const badge = document.getElementById("obfEngineBadge");
            if (badge && res.engine) badge.textContent = "(" + res.engine + ")";
            const statsRow = document.getElementById("obfStatsRow");
            if (statsRow) {
              const inB = res.inputBytes || code.length;
              const outB = res.outputBytes || (res.obfuscatedCode || "").length;
              const ratio = inB > 0 ? (outB / inB).toFixed(1) : "0";
              document.getElementById("obfStatLayers").textContent = "Layers: " + (res.layers || 1);
              document.getElementById("obfStatInput").textContent = "Input: " + inB.toLocaleString() + " B";
              document.getElementById("obfStatOutput").textContent = "Output: " + outB.toLocaleString() + " B";
              document.getElementById("obfStatRatio").textContent = "Ratio: " + ratio + "x";
              statsRow.style.display = "flex";
            }
            showToast("Script obfuscated with " + (res.engine || "VM v6") + "!");
          } catch (err) {
            showToast(err.message);
          }
        };
      }

      const copyObfuscatedBtn = document.getElementById("copyObfuscatedBtn");
      if (copyObfuscatedBtn) {
        copyObfuscatedBtn.onclick = async () => {
          const out = document.getElementById("obfOutputCode").value;
          if (!out.trim()) {
            showToast("Nothing to copy yet");
            return;
          }
          try {
            await navigator.clipboard.writeText(out);
            showToast("Obfuscated code copied!");
          } catch (_e) {
            document.getElementById("obfOutputCode").select();
            document.execCommand("copy");
            showToast("Obfuscated code copied!");
          }
        };
      }

      const downloadObfuscatedBtn = document.getElementById("downloadObfuscatedBtn");
      if (downloadObfuscatedBtn) {
        downloadObfuscatedBtn.onclick = () => {
          const out = document.getElementById("obfOutputCode").value;
          if (!out.trim()) {
            showToast("Obfuscate a script first");
            return;
          }
          const blob = new Blob([out], { type: "text/plain;charset=utf-8" });
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = "sado_protect_obfuscated.lua";
          document.body.appendChild(a);
          a.click();
          a.remove();
          URL.revokeObjectURL(url);
          showToast("Downloaded sado_protect_obfuscated.lua");
        };
      }

      const createLicenseKeyBtn = document.getElementById("createLicenseKeyBtn");
      if (createLicenseKeyBtn) {
        createLicenseKeyBtn.onclick = async () => {
          const codeInput = document.getElementById("keyCustomCodeInput");
          const scriptSelect = document.getElementById("keyScriptSelect");
          const durationSelect = document.getElementById("keyDurationSelect");
          const code = codeInput ? codeInput.value.trim() : "";
          const scriptId = scriptSelect ? scriptSelect.value : "";
          const durationPreset = durationSelect ? durationSelect.value : "lifetime";

          createLicenseKeyBtn.disabled = true;
          try {
            const res = await apiRequest("/api/keys", "POST", { code, scriptId, durationPreset });
            if (codeInput) codeInput.value = "";
            showToast("License key generated: " + (res && res.key && res.key.code ? res.key.code : ""));
            await refreshDashboardSnapshot();
          } catch (err) {
            showToast(err.message);
          } finally {
            createLicenseKeyBtn.disabled = false;
          }
        };
      }

      const savePanelDesignBtn = document.getElementById("savePanelDesignBtn");
      if (savePanelDesignBtn) {
        savePanelDesignBtn.onclick = async () => {
          try {
            if (clientState.draftDesign) {
              clientState.draftDesign.title = document.getElementById("designTitleInput").value;
              clientState.draftDesign.description = document.getElementById("designDescInput").value;
              clientState.draftDesign.footerText = document.getElementById("designFooterInput").value;
            }
            const saveRes = await apiRequest("/api/panel-design", "POST", {
              panelDesign: clientState.draftDesign
            });
            const updCount = saveRes && saveRes.panelSync ? Number(saveRes.panelSync.updated || 0) : 0;
            showToast(updCount > 0 ? "Panel design saved & " + updCount + " active panel(s) refreshed" : "Panel design saved");
            await refreshDashboardSnapshot();
          } catch (err) {
            showToast(err.message);
          }
        };
      }

      const addWhitelistBtn = document.getElementById("addWhitelistBtn");
      if (addWhitelistBtn) {
        addWhitelistBtn.onclick = async () => {
          try {
            const discordId = document.getElementById("wlDiscordIdInput").value.trim();
            const scriptId = document.getElementById("wlScriptSelect").value;
            await apiRequest("/api/whitelist", "POST", { discordId, scriptId });
            document.getElementById("wlDiscordIdInput").value = "";
            showToast("Added to whitelist");
            await refreshDashboardSnapshot();
          } catch (err) {
            showToast(err.message);
          }
        };
      }

      const addBlacklistBtn = document.getElementById("addBlacklistBtn");
      if (addBlacklistBtn) {
        addBlacklistBtn.onclick = async () => {
          try {
            const discordId = document.getElementById("blDiscordIdInput").value.trim();
            await apiRequest("/api/blacklist", "POST", { discordId });
            document.getElementById("blDiscordIdInput").value = "";
            showToast("Added to blacklist");
            await refreshDashboardSnapshot();
          } catch (err) {
            showToast(err.message);
          }
        };
      }

      const activateUserApiKeyBtn = document.getElementById("activateUserApiKeyBtn");
      if (activateUserApiKeyBtn) {
        activateUserApiKeyBtn.onclick = async () => {
          try {
            const apiKey = document.getElementById("userApiKeyInput").value.trim();
            const discordUserInput = document.getElementById("apiUserDiscordNameInput").value.trim();
            await apiRequest("/api/plan/activate-api", "POST", { apiKey, discordUserInput });
            document.getElementById("userApiKeyInput").value = "";
            showToast("Plan activated via API key");
            await refreshDashboardSnapshot();
          } catch (err) {
            showToast(err.message);
          }
        };
      }

      const createAdminApiBtn = document.getElementById("createAdminApiKeyBtn");
      if (createAdminApiBtn) {
        createAdminApiBtn.onclick = async () => {
          try {
            const planId = document.getElementById("adminApiPlanSelect").value;
            const label = document.getElementById("adminApiLabelInput").value.trim();
            await apiRequest("/api/admin/api-keys", "POST", { planId, label });
            document.getElementById("adminApiLabelInput").value = "";
            showToast("New API key generated");
            await refreshDashboardSnapshot();
          } catch (err) {
            showToast(err.message);
          }
        };
      }
    };

    const updateScriptStrengthUi = () => {
      const sel = document.getElementById("scriptObfPresetSelect");
      const toggle = document.getElementById("scriptObfuscationToggle");
      const box = document.getElementById("scriptObfStrengthBox");
      const title = document.getElementById("scriptObfStrengthTitle");
      const score = document.getElementById("scriptObfStrengthScore");
      const fill = document.getElementById("scriptObfStrengthFill");
      const desc = document.getElementById("scriptObfStrengthDesc");
      if (!sel || !box || !title || !score || !fill || !desc) return;
      if (toggle && !toggle.checked) {
        title.textContent = "⚠️ Obfuscation Disabled";
        score.textContent = "0%";
        fill.style.width = "4%";
        fill.style.background = "#ef4444";
        desc.textContent = "Raw Lua code will be served without SADO PROTECT obfuscation.";
        return;
      }
      const meta = {
        Low: { p: "40%", w: "40%", t: "SADO PROTECT Low — 1-Layer Base85 Shield", d: "Dual S-Box • Per-String Unique Salts • Fast Startup", c: "linear-gradient(90deg,#0369a1,#38bdf8)" },
        Medium: { p: "75%", w: "75%", t: "SADO PROTECT Medium — Dual S-Box + Decoy", d: "2-Pass ARX/CBC • Shuffled Chunks • iscclosure & debug.info Guard", c: "linear-gradient(90deg,#1d4ed8,#38bdf8)" },
        Maximum: { p: "100%", w: "100%", t: "🛡️ SADO PROTECT Maximum — 2-Layer Nested Base85", d: "2 Nested Metatable Layers • Shuffled Base85 • bit32/buffer Fast Path • 64-Byte Keys • Dual S-Box • ARX/CBC • Decoy Padding • Integrity Check", c: "linear-gradient(90deg,#0284c7,#2563eb,#38bdf8)" }
      };
      const m = meta[sel.value] || meta.Maximum;
      title.textContent = m.t;
      score.textContent = m.p;
      fill.style.width = m.w;
      fill.style.background = m.c;
      desc.textContent = m.d;
    };

    let splashTimerId = null;
    const runSadoSplash = (forceReplay = false) => {
      const splash = document.getElementById("sadoSplashScreen");
      const bar = document.getElementById("splashProgressBar");
      const pct = document.getElementById("splashPercentText");
      const status = document.getElementById("splashStatusText");
      if (!splash || !bar || !pct || !status) return;
      if (splashTimerId) {
        clearInterval(splashTimerId);
        splashTimerId = null;
      }
      if (forceReplay) splash.classList.remove("splash-hide");
      const steps = [
        { at: 0, text: "Initializing SADO PROTECT Engine..." },
        { at: 28, text: "Generating Dual Polymorphic S-Boxes..." },
        { at: 58, text: "Verifying Anti-Hook & iscclosure Guards..." },
        { at: 84, text: "Loading License & Scripts Dashboard..." },
        { at: 100, text: "Ready • Protected by SADO PROTECT" }
      ];
      let progress = 0;
      bar.style.width = "0%";
      pct.textContent = "0%";
      status.textContent = steps[0].text;
      const closeSplash = () => {
        if (splashTimerId) { clearInterval(splashTimerId); splashTimerId = null; }
        bar.style.width = "100%";
        pct.textContent = "100%";
        status.textContent = steps[steps.length - 1].text;
        splash.classList.add("splash-hide");
      };
      const skipBtn = document.getElementById("splashSkipBtn");
      if (skipBtn) skipBtn.onclick = closeSplash;
      splashTimerId = setInterval(() => {
        progress += Math.floor(Math.random() * 9) + 6;
        if (progress >= 100) {
          progress = 100;
          bar.style.width = "100%";
          pct.textContent = "100%";
          status.textContent = steps[steps.length - 1].text;
          clearInterval(splashTimerId);
          splashTimerId = null;
          setTimeout(() => splash.classList.add("splash-hide"), 320);
          return;
        }
        bar.style.width = progress + "%";
        pct.textContent = progress + "%";
        for (let i = steps.length - 1; i >= 0; i--) {
          if (progress >= steps[i].at) {
            status.textContent = steps[i].text;
            break;
          }
        }
      }, 95);
    };

    document.addEventListener("DOMContentLoaded", () => {
      bindDashboardEvents();
      refreshDashboardSnapshot();
      updateScriptStrengthUi();
      runSadoSplash(false);

      const sel = document.getElementById("scriptObfPresetSelect");
      if (sel) sel.addEventListener("change", updateScriptStrengthUi);
      const tog = document.getElementById("scriptObfuscationToggle");
      if (tog) tog.addEventListener("change", updateScriptStrengthUi);

      const clearObfBtn = document.getElementById("clearObfuscatedBtn");
      if (clearObfBtn) {
        clearObfBtn.onclick = () => {
          const oIn = document.getElementById("obfSourceInput");
          const oOut = document.getElementById("obfOutputCode");
          const badge = document.getElementById("obfEngineBadge");
          const sr = document.getElementById("obfStatsRow");
          if (oIn) oIn.value = "";
          if (oOut) oOut.value = "";
          if (badge) badge.textContent = "";
          if (sr) sr.style.display = "none";
          showToast("Cleared obfuscator");
        };
      }

      const clearAccessStateBtn = document.getElementById("clearAccessStateBtn");
      if (clearAccessStateBtn) {
        clearAccessStateBtn.onclick = async () => {
          if (!confirm("Clear all whitelist entries, keys, blacklist, and HWID locks? Scripts will be kept.")) return;
          try {
            await apiRequest("/api/admin/reset-state", "POST", { mode: "access" });
            showToast("Whitelist, keys & HWID cleared!");
            await refreshSnapshot();
          } catch (err) {
            showToast(err.message || "Failed to clear access data");
          }
        };
      }
      const resetAllStateBtn = document.getElementById("resetAllStateBtn");
      if (resetAllStateBtn) {
        resetAllStateBtn.onclick = async () => {
          if (!confirm("Reset EVERYTHING (whitelist, keys, blacklist, scripts, HWID locks)?")) return;
          try {
            await apiRequest("/api/admin/reset-state", "POST", { mode: "all" });
            showToast("All data reset to clean state!");
            await refreshSnapshot();
          } catch (err) {
            showToast(err.message || "Failed to reset data");
          }
        };
      }
    });
  </script>
</body>
</html>`;
};

const createHttpServer = () => {
  return http.createServer(async (req, res) => {
    try {
      const baseUrl = getBaseUrlFromRequest(req);
      const reqUrl = new URL(req.url || "/", baseUrl);
      const pathname = reqUrl.pathname;
      const method = String(req.method || "GET").toUpperCase();
      const sessionUser = getSessionDiscordUserFromRequest(req);
      const sessionUid = sanitizeSnowflakeId(sessionUser && sessionUser.userId);

      if (method === "GET" && pathname === "/loader-report") {
        const repUid = sanitizeSnowflakeId(reqUrl.searchParams.get("uid") || "");
        const repGid = sanitizeSnowflakeId(reqUrl.searchParams.get("gid") || "");
        const repReason = sanitizeText(
          reqUrl.searchParams.get("reason") || "ANTI_LEAK",
          "ANTI_LEAK"
        ).slice(0, 80);
        const ownerId = repGid ? resolveOwnerDiscordIdForGuild(repGid) : "";
        if (repUid) {
          const bl = getBlacklistForGuild(repGid, ownerId);
          if (!bl.some((b) => String(b.discordId) === repUid)) {
            bl.push({
              discordId: repUid,
              reason: `Auto-Blacklist (${repReason})`,
              addedAt: new Date().toISOString()
            });
            syncAccountAndTenant(ownerId, repGid);
            saveAppStateToDisk();
            appendAuditLog(
              "AUTO_BLACKLIST_LEAK",
              `${repUid} -> ${repReason}`,
              repGid,
              ownerId
            );
          }
        }
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("-- blocked");
        return;
      }

      if (method === "GET" && pathname.startsWith("/bootstrap/")) {
        // Tiny client-side shim: generates/reads a per-device GUID file on the
        // executor's own filesystem (stable across IP/network changes, unlike
        // an IP-based guess) and forwards to the real /loader/ URL with it
        // attached as clientid. Kept as a SEPARATE endpoint so the snippet the
        // user copies from Discord stays a short two-liner (script_key + one
        // loadstring); all of this logic is fetched, not inlined.
        const bsScriptId = decodeURIComponent(pathname.replace("/bootstrap/", "")).trim();
        const bsKey = sanitizeText(reqUrl.searchParams.get("key") || "", "").toUpperCase();
        const bsUid = sanitizeSnowflakeId(reqUrl.searchParams.get("uid") || "");
        const bsGid = sanitizeSnowflakeId(reqUrl.searchParams.get("gid") || "");

        const bsUaHeader = String(req.headers["user-agent"] || "").toLowerCase();
        const bsAcceptHeader = String(req.headers["accept"] || "").toLowerCase();
        const bsIsBrowserRequest =
          bsAcceptHeader.includes("text/html") &&
          !bsUaHeader.includes("roblox") &&
          /mozilla|chrome|safari|firefox|edge|opera/.test(bsUaHeader);
        if (bsIsBrowserRequest) {
          res.writeHead(403, {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store, no-cache, must-revalidate, private"
          });
          res.end("-- Protected by SADO PROTECT");
          return;
        }

        const bsQParams = new URLSearchParams();
        if (bsKey) bsQParams.set("key", bsKey);
        if (bsUid) bsQParams.set("uid", bsUid);
        if (bsGid) bsQParams.set("gid", bsGid);
        const bsLoaderUrl = `${getPublicServiceBaseUrl()}/loader/${encodeURIComponent(
          bsScriptId
        )}?${bsQParams.toString()}`;
        const bsSafeUrl = bsLoaderUrl.replace(/"/g, '\\"');

        const bootstrapLua = [
          'local _cid = ""',
          "pcall(function()",
          '  local _folder = "SADO_PROTECT"',
          '  local _file = _folder .. "/client_id.txt"',
          "  if not isfolder(_folder) then makefolder(_folder) end",
          "  if isfile(_file) then",
          "    _cid = readfile(_file)",
          "  else",
          '    _cid = game:GetService("HttpService"):GenerateGUID(false)',
          "    writefile(_file, _cid)",
          "  end",
          "end)",
          `local _url = "${bsSafeUrl}"`,
          'if _cid ~= "" and _cid ~= nil then',
          '  local _sep = string.find(_url, "?") and "&" or "?"',
          '  _url = _url .. _sep .. "clientid=" .. _cid',
          "end",
          "return game:HttpGet(_url)"
        ].join("\n");

        res.writeHead(200, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store, no-cache, must-revalidate, private"
        });
        res.end(bootstrapLua);
        return;
      }

      // Branded stage-1 loader (Luarmor-style static file URL). Carries no
      // secret: it is the SAME response for every holder of a given script.
      // It reads the "script_key" global the user's own 2-line snippet set,
      // builds/reads the persisted client-id file (same HWID source as
      // before), and hands off to the existing /loader/:scriptId endpoint
      // below -- which still does every check it already did (key validity,
      // whitelist/key Discord-ID match, HWID bind/kick/migration).
      if (
        method === "GET" &&
        pathname.startsWith("/files/v4/loaders/") &&
        pathname.endsWith(".lua")
      ) {
        const stubUaHeader = String(req.headers["user-agent"] || "").toLowerCase();
        const stubAcceptHeader = String(req.headers["accept"] || "").toLowerCase();
        const stubSecFetchMode = String(req.headers["sec-fetch-mode"] || "").toLowerCase();
        const stubSecFetchDest = String(req.headers["sec-fetch-dest"] || "").toLowerCase();
        const stubUpgradeHdr = String(req.headers["upgrade-insecure-requests"] || "");
        const stubIsBrowserRequest =
          !stubUaHeader.includes("roblox") &&
          (stubSecFetchMode === "navigate" ||
            stubSecFetchDest === "document" ||
            (stubAcceptHeader.includes("text/html") &&
              stubUpgradeHdr === "1" &&
              /mozilla|chrome|safari|firefox|edge|opera/.test(stubUaHeader)));
        if (stubIsBrowserRequest) {
          console.log(`[stub-blocked] browser request blocked ua="${stubUaHeader.slice(0, 80)}"`);
          res.writeHead(403, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store, no-cache, must-revalidate, private"
          });
          res.end(buildBrowserBlockPageHtml());
          return;
        }

        const hashPart = pathname
          .slice("/files/v4/loaders/".length, -".lua".length)
          .toLowerCase();

        let foundScriptId = "";
        const scanForHash = (list) => {
          if (foundScriptId || !Array.isArray(list)) return;
          for (const s of list) {
            if (s && s.id && getLoaderStubHashForScript(s.id) === hashPart) {
              foundScriptId = s.id;
              return;
            }
          }
        };
        if (!foundScriptId && APP_STATE.accounts && typeof APP_STATE.accounts === "object") {
          for (const accRec of Object.values(APP_STATE.accounts)) {
            scanForHash(accRec && accRec.scripts);
            if (foundScriptId) break;
          }
        }
        if (!foundScriptId && APP_STATE.tenants && typeof APP_STATE.tenants === "object") {
          for (const tRec of Object.values(APP_STATE.tenants)) {
            scanForHash(tRec && tRec.scripts);
            if (foundScriptId) break;
          }
        }

        res.writeHead(200, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store"
        });

        if (!foundScriptId) {
          res.end('warn("[SADO PROTECT] Invalid loader.")');
          return;
        }

        const stubBaseUrl = baseUrl || getPublicServiceBaseUrl();
        console.log(`[stub-hit] script=${foundScriptId} baseUrl=${stubBaseUrl} ua="${stubUaHeader.slice(0, 80)}"`);
        const runUrl = `${stubBaseUrl}/loader/${encodeURIComponent(foundScriptId)}`.replace(
          /"/g,
          '\\"'
        );
        // Shortened: dropped the isfolder/makefolder step entirely -- a bare
        // filename (no "/") doesn't need a folder, so this needs one fewer
        // executor API (isfolder/makefolder), which is also one less thing
        // that can be missing on a given executor. Same client-id behavior.
        const stubCode = [
          'local _w=warn or print',
          'local function _log(m) if _w then pcall(_w,"[SADO PROTECT v12] "..tostring(m)) end end',
          'local function _tr(s) return tostring(s or ""):gsub("^%s+",""):gsub("%s+$","") end',
          'local function _ue(s) return _tr(s):gsub("([^%w%-_%.~])",function(ch) return string.format("%%%02X",string.byte(ch)) end) end',
          'local _okg,_genv=pcall(function() return type(getgenv)=="function" and getgenv() or nil end)',
          'if not _okg or type(_genv)~="table" then _genv=nil end',
          'local _sk=(type(script_key)=="string" and script_key~="" and script_key) or nil',
          'local _gk=(_genv and type(_genv.script_key)=="string" and _genv.script_key~="" and _genv.script_key) or nil',
          'local _rk=(_G and type(_G.script_key)=="string" and _G.script_key~="" and _G.script_key) or nil',
          'local k=_tr(_sk or _gk or _rk or "")',
          'if k~="" then script_key=k if _genv then pcall(function() _genv.script_key=k end) end if _G then pcall(function() _G.script_key=k end) end end',
          'local c="" pcall(function() if type(isfile)=="function" and isfile("sp_id.txt") then c=_tr(readfile("sp_id.txt")) end end)',
          'if c=="" then pcall(function() c=game:GetService("HttpService"):GenerateGUID(false) if type(writefile)=="function" then writefile("sp_id.txt",c) end end) end',
          'local _ts=tostring(math.floor((os and os.time and os.time()) or tick() or 0))',
          `local _url="${runUrl}?key=".._ue(k).."&clientid=".._ue(c).."&_t=".._ts`,
          'local function _fetch(u)',
          '  local ok,res=pcall(function() return game:HttpGet(u,true) end)',
          '  if ok and type(res)=="string" and #res>0 then return true,res end',
          '  ok,res=pcall(function() return game:HttpGet(u) end)',
          '  if ok and type(res)=="string" and #res>0 then return true,res end',
          '  local _req=(type(request)=="function" and request) or (type(http_request)=="function" and http_request) or (syn and type(syn.request)=="function" and syn.request) or (http and type(http.request)=="function" and http.request) or nil',
          '  if _req then',
          '    local okr,resp=pcall(_req,{Url=u,Method="GET",Headers={["Cache-Control"]="no-cache"}})',
          '    if okr and type(resp)=="table" and type(resp.Body)=="string" and #resp.Body>0 then return true,resp.Body end',
          '    return false,tostring(resp)',
          '  end',
          '  return false,tostring(res)',
          'end',
          'local _slp=(type(task)=="table" and type(task.wait)=="function" and task.wait) or (type(wait)=="function" and wait) or function(_d) local _t0=os.clock() while os.clock()-_t0<(_d or 0) do end end',
          'local _ok,_body=false,nil',
          'local _last=""',
          'for _att=1,3 do',
          '  _ok,_body=_fetch(_url)',
          '  if _ok and type(_body)=="string" and #_body>0 then break end',
          '  _last=tostring(_body)',
          '  if _att<3 then pcall(_slp,0.5) end',
          'end',
          'if not _ok or type(_body)~="string" or #_body==0 then _log("Failed to fetch script (3 tries, site may be waking up): ".._last) return end',
          'if _body:sub(1,3)==string.char(239,187,191) then _body=_body:sub(4) end',
          'local _head=_body:sub(1,40):lower()',
          'if _head:find("<!doctype",1,true) or _head:find("<html",1,true) then _log("Server returned HTML instead of script (is Render waking up or blocking?).") return end',
          'local _ls=(type(loadstring)=="function" and loadstring) or (_genv and type(_genv.loadstring)=="function" and _genv.loadstring) or (_G and type(_G.loadstring)=="function" and _G.loadstring) or (type(load)=="function" and load)',
          'if type(_ls)~="function" then _log("Executor loadstring unavailable.") return end',
          'local _fn,_err=_ls(_body)',
          'if type(_fn)~="function" then _log("Compile error: "..tostring(_err)) return end',
          'local _rok,_rerr=pcall(_fn)',
          'if not _rok then _log("Runtime error: "..tostring(_rerr)) end'
        ].join("\n");
        res.end(stubCode);
        return;
      }

      if (method === "GET" && pathname.startsWith("/loader/")) {
        const requestedScriptId = decodeURIComponent(pathname.replace("/loader/", "")).trim();
        const providedKey = sanitizeText(reqUrl.searchParams.get("key") || "", "").toUpperCase();
        const providedUid = sanitizeSnowflakeId(reqUrl.searchParams.get("uid") || "");
        const providedGid = sanitizeSnowflakeId(reqUrl.searchParams.get("gid") || "");

        const uaHeader = String(req.headers["user-agent"] || "").toLowerCase();
        const acceptHeader = String(req.headers["accept"] || "").toLowerCase();
        const secFetchMode = String(req.headers["sec-fetch-mode"] || "").toLowerCase();
        const secFetchDest = String(req.headers["sec-fetch-dest"] || "").toLowerCase();
        const upgradeHdr = String(req.headers["upgrade-insecure-requests"] || "");
        const isBrowserRequest =
          !uaHeader.includes("roblox") &&
          (secFetchMode === "navigate" ||
            secFetchDest === "document" ||
            (acceptHeader.includes("text/html") &&
              upgradeHdr === "1" &&
              /mozilla|chrome|safari|firefox|edge|opera/.test(uaHeader)));

        if (isBrowserRequest) {
          console.log(`[loader-blocked] browser request blocked script=${requestedScriptId || "-"} ua="${uaHeader.slice(0, 80)}"`);
          res.writeHead(403, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store, no-cache, must-revalidate, private"
          });
          res.end(buildBrowserBlockPageHtml());
          return;
        }
        console.log(`[loader-hit] script=${requestedScriptId || "-"} key=${providedKey ? providedKey.slice(0, 8) + "..." : "-"} uid=${providedUid || "-"} ua="${uaHeader.slice(0, 80)}"`);

        const sendLuaError = (reasonText) => {
          console.error(`[loader-error] script=${requestedScriptId || "-"} reason="${reasonText}"`);
          const safeReason = String(reasonText || "Access Denied").replace(/"/g, '\\"');
          res.writeHead(200, {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store"
          });
          res.end(`warn("[SADO PROTECT v12] ${safeReason}")`);
        };

        const logLoaderKick = (reason) => {
          try {
            console.error(
              `[loader-kick] reason="${reason}" ` +
                `script=${cleanRequestedScript || "-"} ` +
                `providedKey=${providedKey || "-"} providedUid=${providedUid || "-"} providedGid=${providedGid || "-"} ` +
                `matchedGuildId=${matchedGuildId || "-"} matchedOwnerId=${matchedOwnerId || "-"} ` +
                `matchedKey.code=${(matchedKey && matchedKey.code) || "-"} matchedKey.claimedBy=${(matchedKey && matchedKey.claimedBy) || "-"} ` +
                `matchedKey.revoked=${Boolean(matchedKey && matchedKey.revoked)} matchedKey.scriptId=${(matchedKey && matchedKey.scriptId) || "-"} ` +
                `wlEntry.discordId=${(wlEntry && wlEntry.discordId) || "-"} wlEntry.keyCode=${(wlEntry && wlEntry.keyCode) || "-"} wlEntry.scriptId=${(wlEntry && wlEntry.scriptId) || "-"} ` +
                `freeMode=${activeFreeModeForLoader} ip=${clientIpRaw || "-"} hwidSource=${hwidSource} effectiveHwid=${effectiveHwid ? effectiveHwid.slice(0, 20) : "-"}`
            );
          } catch (_e) {}
        };

        const sendLuaKick = (kickReason) => {
          const safeKick = String(kickReason || "HWID is bound to another device!")
            .replace(/\\/g, "\\\\")
            .replace(/"/g, '\\"');
          const luaKickCode = [
            "(function()",
            "  local Players = game:GetService('Players')",
            "  local lp = Players.LocalPlayer",
            `  local msg = "[SADO PROTECT] ${safeKick}"`,
            "  local function _doKick(p)",
            "    if p then pcall(function() p:Kick(msg) end) end",
            "  end",
            "  if lp then _doKick(lp) end",
            "  Players.PlayerAdded:Connect(function(p)",
            "    if p == Players.LocalPlayer then _doKick(p) end",
            "  end)",
            "  task.spawn(function()",
            "    for _ = 1, 20 do",
            "      lp = Players.LocalPlayer",
            "      if lp then _doKick(lp) end",
            "      task.wait(0.25)",
            "    end",
            "  end)",
            "end)()"
          ].join("\n");
          res.writeHead(200, {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store"
          });
          res.end(luaKickCode);
        };

        // Priority 1: the persisted-file client GUID the loader snippet writes
        // to the executor's own filesystem (see getScriptContentForUser). This
        // is the most reliable signal: it does not change when the player's
        // IP/network changes, unlike everything below it.
        const providedClientId = sanitizeText(
          String(reqUrl.searchParams.get("clientid") || ""),
          ""
        ).slice(0, 100);

        // Priority 2: a real fingerprint header some executors attach
        // automatically to request()/http_request() calls (NOT to plain
        // game:HttpGet, which is why this was usually empty before).
        const rawHeaderHwid = sanitizeText(
          String(
            req.headers["syn-fingerprint"] ||
              req.headers["sw-fingerprint"] ||
              req.headers["exploit-guid"] ||
              req.headers["flux-fingerprint"] ||
              req.headers["krnl-hwid"] ||
              req.headers["x-hwid"] ||
              req.headers["fingerprint"] ||
              reqUrl.searchParams.get("hwid") ||
              ""
          ),
          ""
        ).slice(0, 180);

        // Normalizes an IP string so the SAME physical device always hashes to the
        // SAME value. Two raw forms of an IPv4 address are not equal as strings
        // ("1.2.3.4" vs "::ffff:1.2.3.4" for a dual-stack socket, or " 1.2.3.4"
        // with a stray space from an XFF chain) even though they are the same
        // address -- this was the cause of the first-device getting falsely kicked.
        const normalizeIpForFingerprint = (raw) => {
          let ip = String(raw || "").trim();
          if (ip.toLowerCase().startsWith("::ffff:")) ip = ip.slice(7);
          return ip;
        };

        const rawXff = req.headers["x-forwarded-for"]
          ? String(req.headers["x-forwarded-for"]).split(",")[0]
          : "";
        const clientIpRaw = normalizeIpForFingerprint(
          req.headers["cf-connecting-ip"] || rawXff || (req.socket && req.socket.remoteAddress) || ""
        );
        // Deliberately IP-only (no User-Agent): Roblox executors can send a
        // slightly different User-Agent string between launches/updates for the
        // exact same physical device, which also caused false mismatches.
        // Trade-off (documented, not hidden): two different people behind the
        // same public IP (same WiFi/same mobile carrier NAT) will now be treated
        // as one "device" when no real exploit HWID header is present.
        const fallbackDeviceSig = clientIpRaw
          ? `DEV-${crypto
              .createHash("sha256")
              .update(clientIpRaw)
              .digest("hex")
              .slice(0, 28)
              .toUpperCase()}`
          : "";

        const effectiveHwid = providedClientId || rawHeaderHwid || fallbackDeviceSig;
        const hasDeviceFingerprint = Boolean(effectiveHwid);
        const hwidSource = providedClientId ? "clientid-file" : rawHeaderHwid ? "exploit-header" : effectiveHwid ? "ip-fallback" : "none";
        const cleanRequestedScript =
          requestedScriptId && requestedScriptId !== "default" ? requestedScriptId : "";

        let matchedGuildId = providedGid;
        let matchedOwnerId = providedGid ? resolveOwnerDiscordIdForGuild(providedGid) : "";
        let matchedKey = null;

        const searchKeyInList = (list = []) => {
          if (!Array.isArray(list)) return null;
          if (providedKey) {
            return list.find(
              (k) =>
                String(k.code || "").toUpperCase() === providedKey &&
                doesRecordMatchTargetScript(k.scriptId, cleanRequestedScript)
            );
          }
          if (providedUid) {
            return list.find(
              (k) =>
                String(k.claimedBy || "") === providedUid &&
                doesRecordMatchTargetScript(k.scriptId, cleanRequestedScript)
            );
          }
          return null;
        };

        if (matchedGuildId || matchedOwnerId) {
          matchedKey = searchKeyInList(getKeysForGuild(matchedGuildId, matchedOwnerId));
        }

        if (!matchedKey && APP_STATE.accounts && typeof APP_STATE.accounts === "object") {
          for (const [accUid, accRec] of Object.entries(APP_STATE.accounts)) {
            const found = searchKeyInList((accRec && accRec.keys) || []);
            if (found) {
              matchedOwnerId = accUid;
              matchedGuildId = matchedGuildId || sanitizeSnowflakeId(accRec && accRec.guildId);
              matchedKey = found;
              break;
            }
          }
        }

        if (!matchedKey && APP_STATE.tenants && typeof APP_STATE.tenants === "object") {
          for (const [gid, tRec] of Object.entries(APP_STATE.tenants)) {
            const found = searchKeyInList((tRec && tRec.keys) || []);
            if (found) {
              matchedGuildId = gid;
              matchedOwnerId = matchedOwnerId || sanitizeSnowflakeId(tRec && tRec.ownerDiscordId);
              matchedKey = found;
              break;
            }
          }
        }

        const wlList = getWhitelistForGuild(matchedGuildId, matchedOwnerId);
        let wlEntry = wlList.find(
          (w) =>
            doesRecordMatchTargetScript(w.scriptId, cleanRequestedScript) &&
            ((providedUid && String(w.discordId) === providedUid) ||
              (providedKey && String(w.keyCode || "").toUpperCase() === providedKey) ||
              (matchedKey &&
                String(w.keyCode || "").toUpperCase() === String(matchedKey.code || "").toUpperCase()))
        );

        let activeFreeModeForLoader = isFreeModeActiveForScript(
          getFreeModeForWorkspace(matchedGuildId, matchedOwnerId),
          cleanRequestedScript
        );

        if (!activeFreeModeForLoader && cleanRequestedScript) {
          if (APP_STATE.accounts && typeof APP_STATE.accounts === "object") {
            for (const [accUid, accRec] of Object.entries(APP_STATE.accounts)) {
              if (!accRec || !Array.isArray(accRec.scripts)) continue;
              if (accRec.scripts.some((s) => s && s.id === cleanRequestedScript)) {
                if (isFreeModeActiveForScript(accRec.freeMode, cleanRequestedScript)) {
                  activeFreeModeForLoader = true;
                  matchedOwnerId = accUid;
                  matchedGuildId = matchedGuildId || sanitizeSnowflakeId(accRec.guildId);
                  break;
                }
              }
            }
          }
        }

        if (matchedKey && matchedKey.revoked && !activeFreeModeForLoader) {
          logLoaderKick("Your license key has been deactivated by the owner!");
          sendLuaKick("Your license key has been deactivated by the owner!");
          return;
        }

        if (
          !activeFreeModeForLoader &&
          ((matchedKey && isKeyOrWlRecordExpired(matchedKey)) || (wlEntry && isKeyOrWlRecordExpired(wlEntry)))
        ) {
          logLoaderKick("Your license key has expired! Please renew your key.");
          sendLuaKick("Your license key has expired! Please renew your key.");
          return;
        }

        if (!matchedKey && !wlEntry && !activeFreeModeForLoader) {
          logLoaderKick("No active whitelist or valid key found for this script!");
          sendLuaKick("No active whitelist or valid key found for this script!");
          return;
        }

        const effectiveKey =
          providedKey ||
          (matchedKey && matchedKey.code) ||
          (wlEntry && wlEntry.keyCode && wlEntry.keyCode !== "MANUAL-WL"
            ? wlEntry.keyCode
            : activeFreeModeForLoader
              ? "FREEMODE"
              : "SADO-ACTIVE-KEY");
        const effectiveUid =
          providedUid ||
          sanitizeSnowflakeId(
            (matchedKey && matchedKey.claimedBy) || (wlEntry && wlEntry.discordId) || ""
          );

        const blList = getBlacklistForGuild(matchedGuildId, matchedOwnerId);
        if (effectiveUid && blList.some((b) => String(b.discordId) === effectiveUid)) {
          sendLuaError("You are blacklisted!");
          return;
        }

        if (
          !activeFreeModeForLoader &&
          matchedKey &&
          matchedKey.claimedBy &&
          effectiveUid &&
          String(matchedKey.claimedBy) !== effectiveUid
        ) {
          logLoaderKick("This key is bound to another Discord ID!");
          sendLuaKick("This key is bound to another Discord ID!");
          return;
        }

        if (
          !activeFreeModeForLoader &&
          wlEntry &&
          wlEntry.discordId &&
          effectiveUid &&
          String(wlEntry.discordId) !== effectiveUid
        ) {
          logLoaderKick("This whitelist entry belongs to another Discord ID!");
          sendLuaKick("This whitelist entry belongs to another Discord ID!");
          return;
        }

        if (!activeFreeModeForLoader) {
          if (!wlEntry && effectiveUid) {
            wlEntry = {
              discordId: effectiveUid,
              tag: (matchedKey && matchedKey.claimedByTag) || `User_${effectiveUid}`,
              keyCode: effectiveKey,
              scriptId: cleanRequestedScript || (matchedKey && matchedKey.scriptId) || "",
              hwid: "",
              lockedHwid: "",
              resetCount: 0,
              addedAt: new Date().toISOString()
            };
            wlList.push(wlEntry);
          }

          const boundHwid = sanitizeText(
            (wlEntry && (wlEntry.lockedHwid || wlEntry.hwid)) ||
              (matchedKey && (matchedKey.lockedHwid || matchedKey.hwid)) ||
              "",
            ""
          );

          if (!boundHwid && hasDeviceFingerprint) {
            const lockIdToSave = effectiveHwid;
            if (wlEntry) {
              wlEntry.hwid = lockIdToSave;
              wlEntry.lockedHwid = lockIdToSave;
              wlEntry.lastBoundAt = new Date().toISOString();
            }
            if (matchedKey) {
              matchedKey.hwid = lockIdToSave;
              matchedKey.lockedHwid = lockIdToSave;
              matchedKey.lastBoundAt = new Date().toISOString();
            }
            console.log(
              `[loader-bind] FIRST BIND uid=${effectiveUid || "-"} key=${effectiveKey} ip=${clientIpRaw || "-"} hwidSource=${hwidSource} ` +
                `hwid=${lockIdToSave.slice(0, 20)} script=${cleanRequestedScript || "-"} wlEntry=${Boolean(wlEntry)} matchedKey=${Boolean(matchedKey)}`
            );
            appendAuditLog(
              "HWID_BOUND_FIRST_RUN",
              `UserID=${effectiveUid || "-"} Key=${effectiveKey} -> ${lockIdToSave.slice(0, 14)}`,
              matchedGuildId,
              matchedOwnerId
            );
          } else if (boundHwid && hasDeviceFingerprint && boundHwid !== effectiveHwid) {
            // One-time migration: a lock saved with the OLD IP-only fallback
            // (always prefixed "DEV-" by us) is not trustworthy -- it is what
            // caused a legitimate first run to get kicked. If the new request
            // now carries a real identifier (persisted client-id file or a
            // real exploit header, i.e. NOT another "DEV-" value), replace the
            // stale lock instead of kicking. A lock that is already a non-"DEV-"
            // real identifier is still enforced normally below.
            const boundHwidIsLegacyIpFallback = boundHwid.startsWith("DEV-");
            const currentIsRealIdentifier = !effectiveHwid.startsWith("DEV-");
            if (boundHwidIsLegacyIpFallback && currentIsRealIdentifier) {
              const lockIdToSave = effectiveHwid;
              if (wlEntry) {
                wlEntry.hwid = lockIdToSave;
                wlEntry.lockedHwid = lockIdToSave;
                wlEntry.lastBoundAt = new Date().toISOString();
              }
              if (matchedKey) {
                matchedKey.hwid = lockIdToSave;
                matchedKey.lockedHwid = lockIdToSave;
                matchedKey.lastBoundAt = new Date().toISOString();
              }
              console.log(
                `[loader-bind] MIGRATED legacy IP lock -> ${hwidSource} uid=${effectiveUid || "-"} key=${effectiveKey} ` +
                  `old=${boundHwid.slice(0, 20)} new=${lockIdToSave.slice(0, 20)}`
              );
              appendAuditLog(
                "HWID_MIGRATED_FROM_LEGACY_IP",
                `UserID=${effectiveUid || "-"} Key=${effectiveKey} old=${boundHwid.slice(0, 14)} new=${lockIdToSave.slice(0, 14)}`,
                matchedGuildId,
                matchedOwnerId
              );
            } else {
              appendAuditLog(
                "HWID_MISMATCH_KICK",
                `UserID=${effectiveUid || "-"} Key=${effectiveKey} blocked on another device`,
                matchedGuildId,
                matchedOwnerId
              );
              logLoaderKick("HWID is locked to another device! Please Reset HWID to re-bind.");
              sendLuaKick("HWID is locked to another device! Please Reset HWID to re-bind.");
              return;
            }
          }

          syncAccountAndTenant(matchedOwnerId, matchedGuildId);
          saveAppStateToDisk();
        }

        const scripts = getAllKnownScriptsAcrossState(matchedGuildId, matchedOwnerId);
        const targetScript =
          (cleanRequestedScript && scripts.find((s) => s.id === cleanRequestedScript)) ||
          (matchedKey &&
            matchedKey.scriptId &&
            scripts.find((s) => s.id === matchedKey.scriptId)) ||
          (wlEntry && wlEntry.scriptId && scripts.find((s) => s.id === wlEntry.scriptId)) ||
          scripts[0] ||
          null;

        if (!targetScript) {
          sendLuaError("No script found for this key!");
          return;
        }

        const safeKeyEsc = String(effectiveKey).replace(/"/g, '\\"');
        let bodyText = "";
        if (targetScript.mode === "url" && targetScript.url) {
          try {
            bodyText = await fetchRemoteLuaText(targetScript.url);
          } catch (remoteErr) {
            sendLuaError(remoteErr.message || "Failed to fetch remote script!");
            return;
          }
        } else {
          bodyText =
            typeof targetScript.code === "string" && targetScript.code.trim()
              ? targetScript.code.trim()
              : `print("${sanitizeText(targetScript.name, "SADO Script").replace(/"/g, '\\"')} Loaded")`;
        }

        const protectedPayload = buildProtectedVmLuaPayloadCached(
          bodyText,
          safeKeyEsc,
          baseUrl,
          effectiveUid,
          matchedGuildId,
          {
            enabled: targetScript.obfuscationEnabled !== false,
            preset: normalizeObfPreset(targetScript.obfuscationPreset)
          },
          targetScript.id
        );

        console.log(`[loader-serve] script="${sanitizeText(targetScript.name, targetScript.id)}" obf=${targetScript.obfuscationEnabled !== false} preset=${normalizeObfPreset(targetScript.obfuscationPreset)} bytes=${Buffer.byteLength(protectedPayload, "utf8")} freeMode=${activeFreeModeForLoader}`);
        res.writeHead(200, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store, no-cache, must-revalidate, private",
          "X-Content-Type-Options": "nosniff"
        });
        res.end(protectedPayload);
        return;
      }

      if (method === "GET" && (pathname === "/" || pathname === "/index.html")) {
        const html = renderDashboardHtml();
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store"
        });
        res.end(html);
        return;
      }

      if (method === "GET" && pathname === "/auth/discord") {
        const callbackUrl = `${baseUrl}/auth/discord/callback`;
        const clientId = sanitizeText(process.env.DISCORD_CLIENT_ID || DEFAULT_CLIENT_ID, "");
        const directOauthUrl = `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(
          clientId
        )}&response_type=code&scope=identify&prompt=consent&redirect_uri=${encodeURIComponent(
          callbackUrl
        )}`;
        res.writeHead(302, { Location: directOauthUrl });
        res.end();
        return;
      }

      if (method === "GET" && pathname === "/auth/discord/callback") {
        const oauthCode = sanitizeText(reqUrl.searchParams.get("code") || "", "");
        const callbackUrl = `${baseUrl}/auth/discord/callback`;
        let oauthAccount = null;
        if (oauthCode) {
          oauthAccount = await exchangeOAuthCodeForDiscordAccount(oauthCode, callbackUrl);
        }
        if (!oauthAccount) {
          res.writeHead(302, { Location: "/?oauth_error=1" });
          res.end();
          return;
        }
        const oauthUid = sanitizeSnowflakeId(oauthAccount.userId);
        if (oauthUid) {
          const acc = getAccountWorkspace(oauthUid, "", true);
          if (acc && acc.guildId) {
            const tRec = getTenantRecordByGuildId(acc.guildId, true, oauthUid);
            if (tRec && !tRec.ownerDiscordId) {
              tRec.ownerDiscordId = oauthUid;
            }
            syncAccountAndTenant(oauthUid, acc.guildId);
          }
        }
        saveAppStateToDisk();
        res.writeHead(302, {
          Location: "/",
          "Set-Cookie": buildSessionCookieHeader(oauthAccount, baseUrl)
        });
        res.end();
        return;
      }

      if (method === "POST" && pathname === "/api/auth/discord/logout") {
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          "Set-Cookie": buildSessionCookieHeader(null, baseUrl)
        });
        res.end(JSON.stringify({ ok: true }));
        return;
      }

      if ((method === "GET" || method === "HEAD") && (pathname === "/health" || pathname === "/ping")) {
        const wsReadyState = BOT_RUNTIME.ws ? BOT_RUNTIME.ws.readyState : -1;
        const lastAckAgoSec = BOT_RUNTIME.lastHeartbeatAckAt
          ? Math.round((Date.now() - BOT_RUNTIME.lastHeartbeatAckAt) / 1000)
          : null;
        if (method === "HEAD") {
          res.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store"
          });
          res.end();
          return;
        }
        sendJsonResponse(res, 200, {
          ok: true,
          version: "v15-sado-protect",
          stateSchemaVersion: STATE_SCHEMA_VERSION,
          status: BOT_RUNTIME.gatewayReady ? "online" : BOT_RUNTIME.connected ? "connecting" : "reconnecting",
          botConnected: BOT_RUNTIME.connected,
          gatewayReady: BOT_RUNTIME.gatewayReady,
          wsReadyState,
          lastHeartbeatAckAgoSec: lastAckAgoSec,
          reconnectAttempts: BOT_RUNTIME.reconnectAttempts || 0,
          uptimeSec: Math.round((Date.now() - BOT_RUNTIME.startedAt) / 1000),
          lastKeepAliveAt: BOT_RUNTIME.lastKeepAliveAt ? new Date(BOT_RUNTIME.lastKeepAliveAt).toISOString() : null,
          lastKeepAliveOk: BOT_RUNTIME.lastKeepAliveOk,
          lastError: BOT_RUNTIME.lastError || null
        });
        return;
      }

      if (method === "GET" && pathname === "/api/snapshot") {
        const targetGuildId = sessionUid
          ? resolveRequestGuildId(req, reqUrl, null, sessionUser)
          : "";
        const isAdminReq = reqUrl.searchParams.get("admin") === "1";
        const snapshot = await buildPublicSnapshotPayload(
          targetGuildId,
          isAdminReq,
          baseUrl,
          sessionUser
        );
        sendJsonResponse(res, 200, snapshot);
        return;
      }

      if (method === "POST" && pathname === "/api/freemode") {
        if (!sessionUid) {
          sendJsonResponse(res, 401, {
            error: "Please log in with Discord first!"
          });
          return;
        }
        const body = await readJsonBody(req);
        const targetGuildId = resolveRequestGuildId(req, reqUrl, body, sessionUser);
        const enabled = Boolean(body.enabled);
        if (!enabled) {
          const updatedFm = setFreeModeForWorkspace(targetGuildId, sessionUid, {
            enabled: false,
            scriptId: "",
            durationPreset: "1h",
            durationLabel: "1 Hour",
            expiresAt: "",
            enabledBy: sessionUid,
            updatedAt: new Date().toISOString()
          });
          appendAuditLog("FREEMODE_OFF_WEB", `By=${sessionUid}`, targetGuildId, sessionUid);
          sendJsonResponse(res, 200, { ok: true, freeMode: updatedFm });
          return;
        }

        const durChoice = sanitizeText(String(body.durationPreset || "1h"), "1h").toLowerCase();
        const durMeta = resolveDurationPresetMeta(durChoice === "lifetime" ? "1h" : durChoice);
        const scriptId = sanitizeText(body.scriptId || "", "");
        const expiresAt =
          durMeta.ms > 0 ? new Date(Date.now() + durMeta.ms).toISOString() : "";

        const updatedFm = setFreeModeForWorkspace(targetGuildId, sessionUid, {
          enabled: true,
          scriptId,
          durationPreset: durMeta.id,
          durationLabel: durMeta.label,
          expiresAt,
          enabledBy: sessionUid,
          updatedAt: new Date().toISOString()
        });
        appendAuditLog(
          "FREEMODE_ON_WEB",
          `Duration=${durMeta.label} Script=${scriptId || "All"}`,
          targetGuildId,
          sessionUid
        );
        sendJsonResponse(res, 200, { ok: true, freeMode: updatedFm });
        return;
      }

      if (method === "POST" && pathname === "/api/guild/settings") {
        if (!sessionUid) {
          sendJsonResponse(res, 401, {
            error: "Please log in with Discord first!"
          });
          return;
        }
        const body = await readJsonBody(req);
        const rawGuildInput = String(body.guildId || "").trim();
        const guildId = sanitizeSnowflakeId(rawGuildInput);
        const panelChannelId = sanitizeSnowflakeId(body.panelChannelId || "");

        if (rawGuildInput && !guildId) {
          sendJsonResponse(res, 400, {
            error: "Invalid Server ID (Guild ID)! Enter a valid 15-22 digit Discord Server ID."
          });
          return;
        }

        let resolvedName = "";
        let resolvedFromRealFetch = false;
        let nameFetchError = "";
        const acc = sessionUid ? getAccountWorkspace(sessionUid, guildId, true) : null;

        if (guildId) {
          const tenant = getTenantRecordByGuildId(guildId, true, sessionUid);
          if (tenant) {
            if (panelChannelId) tenant.panelChannelId = panelChannelId;
            const info = await fetchGuildInfoFromDiscord(guildId);
            if (info && info.name) {
              resolvedName = info.name;
              resolvedFromRealFetch = true;
              tenant.guildName = resolvedName;
            } else {
              // Do NOT write the placeholder into tenant.guildName: that
              // permanently "poisoned" the record so no later dashboard load
              // would ever retry the real fetch, even after the real cause
              // (bot not in the server yet, a transient 429, ...) cleared.
              // Keep whatever name (if any) was already stored, and only use
              // the placeholder for THIS response, so the next refresh tries
              // fetchGuildInfoFromDiscord again instead of being stuck.
              nameFetchError = getLastGuildNameFetchError(guildId);
              resolvedName = sanitizeText(tenant.guildName, "") || `Server (${guildId.slice(-4)})`;
            }
          }
          if (acc) {
            acc.guildId = guildId;
            if (panelChannelId) acc.panelChannelId = panelChannelId;
            if (resolvedFromRealFetch) acc.guildName = resolvedName;
          }
        } else if (acc && panelChannelId) {
          acc.panelChannelId = panelChannelId;
        }
        saveAppStateToDisk();
        appendAuditLog(
          "GUILD_SETTINGS",
          `Guild=${resolvedName || guildId || "-"} Channel=${panelChannelId || "-"}`,
          guildId,
          sessionUid
        );
        sendJsonResponse(res, 200, {
          ok: true,
          guildId,
          guildName: resolvedName,
          nameFetchError
        });
        return;
      }

      if (method === "POST" && pathname === "/api/panel/send") {
        if (!sessionUid) {
          sendJsonResponse(res, 401, {
            error: "Please log in with Discord first!"
          });
          return;
        }
        const body = await readJsonBody(req);
        const targetGuildId = resolveRequestGuildId(req, reqUrl, body, sessionUser);
        const acc = getAccountWorkspace(sessionUid, targetGuildId, true);
        const tenant = targetGuildId
          ? getTenantRecordByGuildId(targetGuildId, true, sessionUid)
          : null;
        const channelId = sanitizeSnowflakeId(
          body.channelId ||
            (acc && acc.panelChannelId) ||
            (tenant && tenant.panelChannelId) ||
            ""
        );
        if (!channelId) {
          sendJsonResponse(res, 400, { error: "Please enter a valid Panel Channel ID first." });
          return;
        }
        const scriptId = sanitizeText(body.scriptId || "", "");
        await sendPanelMessageToChannel(channelId, targetGuildId, scriptId, sessionUid);
        appendAuditLog("SEND_PANEL_WEB", `Channel=${channelId}`, targetGuildId, sessionUid);
        sendJsonResponse(res, 200, { ok: true });
        return;
      }

      if (method === "POST" && pathname === "/api/obfuscate") {
        if (!sessionUid) {
          sendJsonResponse(res, 401, {
            error: "Please log in with Discord first!"
          });
          return;
        }
        const body = await readJsonBody(req);
        const sourceCode = typeof body.code === "string" ? body.code : "";
        if (!sourceCode.trim()) {
          sendJsonResponse(res, 400, { error: "Please enter Lua code to obfuscate." });
          return;
        }
        const preset = normalizeObfPreset(body.preset);
        const result = obfuscateStandaloneLuaScript(sourceCode, preset);
        appendAuditLog(
          "OBFUSCATE_SCRIPT",
          `Preset=${preset} Engine=${result.engine}`,
          "",
          sessionUid
        );
        sendJsonResponse(res, 200, {
          ok: true,
          obfuscatedCode: result.code,
          engine: result.engine,
          layers: result.layers || 1,
          preset: result.preset || preset,
          inputBytes: Buffer.byteLength(sourceCode, "utf8"),
          outputBytes: Buffer.byteLength(result.code || "", "utf8")
        });
        return;
      }

      if (method === "POST" && pathname === "/api/scripts") {
        if (!sessionUid) {
          sendJsonResponse(res, 401, {
            error: "Please log in with Discord first! You cannot create scripts without logging in."
          });
          return;
        }
        const body = await readJsonBody(req);
        const targetGuildId = resolveRequestGuildId(req, reqUrl, body, sessionUser);
        const planMeta = getPlanMeta(getEffectivePlanForGuild(targetGuildId, sessionUid));
        const scripts = getScriptsForGuild(targetGuildId, sessionUid);

        if (planMeta.scriptLimit !== null && scripts.length >= planMeta.scriptLimit) {
          sendJsonResponse(res, 400, {
            error: `${planMeta.name} plan allows a maximum of ${planMeta.scriptLimit} script(s).`
          });
          return;
        }

        const name = sanitizeText(body.name, "");
        if (!name) {
          sendJsonResponse(res, 400, { error: "Please enter a script name." });
          return;
        }
        const mode = body.mode === "url" ? "url" : body.mode === "file" ? "file" : "code";
        const url = sanitizeText(body.url, "");
        const code = typeof body.code === "string" ? body.code : "";
        const fileName = sanitizeText(body.fileName, "");
        const obfuscationEnabled = body.obfuscationEnabled !== false;
        const obfuscationPreset = normalizeObfPreset(body.obfuscationPreset);

        const newScript = {
          id: `scr_${crypto.randomBytes(5).toString("hex")}`,
          name,
          mode,
          url,
          code,
          fileName,
          obfuscationEnabled,
          obfuscationPreset,
          ownerDiscordId: sessionUid,
          createdAt: new Date().toISOString()
        };

        const { acc, tenant } = resolveScopedWorkspace(targetGuildId, sessionUid);
        if (acc) {
          acc.scripts = Array.isArray(acc.scripts) ? acc.scripts : [];
          if (!acc.scripts.some((item) => item && item.id === newScript.id)) {
            acc.scripts.push(newScript);
          }
        }
        if (tenant) {
          tenant.scripts = Array.isArray(tenant.scripts) ? tenant.scripts : [];
          if (!tenant.scripts.some((item) => item && item.id === newScript.id)) {
            tenant.scripts.push(newScript);
          }
        }
        if (!acc && !tenant) {
          APP_STATE.scripts = Array.isArray(APP_STATE.scripts) ? APP_STATE.scripts : [];
          APP_STATE.scripts.push(newScript);
        }

        syncAccountAndTenant(sessionUid, targetGuildId);
        saveAppStateToDisk();
        appendAuditLog("CREATE_SCRIPT", name, targetGuildId, sessionUid);
        sendJsonResponse(res, 201, { ok: true, script: newScript });
        return;
      }

      if (method === "PUT" && pathname.startsWith("/api/scripts/")) {
        if (!sessionUid) {
          sendJsonResponse(res, 401, {
            error: "Please log in with Discord first!"
          });
          return;
        }
        const scriptId = decodeURIComponent(pathname.replace("/api/scripts/", ""));
        const body = await readJsonBody(req);
        const targetGuildId = resolveRequestGuildId(req, reqUrl, body, sessionUser);
        const scripts = getScriptsForGuild(targetGuildId, sessionUid);
        const idx = scripts.findIndex((s) => s.id === scriptId);
        if (idx === -1) {
          sendJsonResponse(res, 404, { error: "Script not found." });
          return;
        }
        const current = scripts[idx];
        const nextName = sanitizeText(body.name, current.name);
        if (!nextName) {
          sendJsonResponse(res, 400, { error: "Script name cannot be empty." });
          return;
        }
        const nextMode =
          body.mode === "url" || body.mode === "file" || body.mode === "code"
            ? body.mode
            : current.mode || "code";
        const nextObfEnabled =
          body.obfuscationEnabled !== undefined
            ? Boolean(body.obfuscationEnabled)
            : current.obfuscationEnabled !== false;
        const nextObfPreset = body.obfuscationPreset !== undefined
          ? normalizeObfPreset(body.obfuscationPreset)
          : normalizeObfPreset(current.obfuscationPreset);
        const updatedScript = {
          ...current,
          name: nextName,
          mode: nextMode,
          url: typeof body.url === "string" ? sanitizeText(body.url, "") : current.url || "",
          code: typeof body.code === "string" ? body.code : current.code || "",
          fileName:
            typeof body.fileName === "string" && body.fileName.trim()
              ? sanitizeText(body.fileName, "")
              : current.fileName || "",
          obfuscationEnabled: nextObfEnabled,
          obfuscationPreset: nextObfPreset,
          updatedAt: new Date().toISOString()
        };
        scripts[idx] = updatedScript;

        const { acc, tenant } = resolveScopedWorkspace(targetGuildId, sessionUid);
        if (acc && Array.isArray(acc.scripts)) {
          const aIdx = acc.scripts.findIndex((s) => s && s.id === scriptId);
          if (aIdx >= 0) acc.scripts[aIdx] = updatedScript;
        }
        if (tenant && Array.isArray(tenant.scripts)) {
          const tIdx = tenant.scripts.findIndex((s) => s && s.id === scriptId);
          if (tIdx >= 0) tenant.scripts[tIdx] = updatedScript;
        }

        syncAccountAndTenant(sessionUid, targetGuildId);
        saveAppStateToDisk();
        appendAuditLog("UPDATE_SCRIPT", updatedScript.name, targetGuildId, sessionUid);
        const panelSync = await refreshActivePanelsForWorkspace(targetGuildId, sessionUid, scriptId);
        sendJsonResponse(res, 200, { ok: true, script: updatedScript, panelSync });
        return;
      }

      if (method === "DELETE" && pathname.startsWith("/api/scripts/")) {
        if (!sessionUid) {
          sendJsonResponse(res, 401, {
            error: "Please log in with Discord first!"
          });
          return;
        }
        const scriptId = decodeURIComponent(pathname.replace("/api/scripts/", ""));
        const targetGuildId = resolveRequestGuildId(req, reqUrl, null, sessionUser);
        const nextScripts = getScriptsForGuild(targetGuildId, sessionUid).filter(
          (s) => s.id !== scriptId
        );
        const { acc, tenant } = resolveScopedWorkspace(targetGuildId, sessionUid);
        if (acc) acc.scripts = nextScripts;
        if (tenant) tenant.scripts = nextScripts;
        if (Array.isArray(APP_STATE.scripts)) {
          APP_STATE.scripts = APP_STATE.scripts.filter((s) => s && s.id !== scriptId);
        }
        syncAccountAndTenant(sessionUid, targetGuildId);
        saveAppStateToDisk();
        appendAuditLog("DELETE_SCRIPT", scriptId, targetGuildId, sessionUid);
        sendJsonResponse(res, 200, { ok: true });
        return;
      }

      if (method === "POST" && pathname === "/api/keys") {
        if (!sessionUid) {
          sendJsonResponse(res, 401, {
            error: "Please log in with Discord first! You cannot generate keys without logging in."
          });
          return;
        }
        const body = await readJsonBody(req);
        const targetGuildId = resolveRequestGuildId(req, reqUrl, body, sessionUser);
        const scripts = getScriptsForGuild(targetGuildId, sessionUid);
        const requestedScriptId = sanitizeText(body.scriptId, "");
        const matchedScript =
          (requestedScriptId &&
            scripts.find(
              (s) =>
                s.id === requestedScriptId ||
                sanitizeText(s.name, "").toLowerCase() === requestedScriptId.toLowerCase()
            )) ||
          scripts[0] ||
          null;

        if (!matchedScript) {
          sendJsonResponse(res, 400, { error: "Please create or select a script first." });
          return;
        }
        const chosenScriptId = sanitizeText(matchedScript.id, "");

        const existingKeys = getKeysForGuild(targetGuildId, sessionUid);
        const customCode = sanitizeText(String(body.code || ""), "").toUpperCase();
        if (
          customCode &&
          existingKeys.some((k) => String(k.code || "").toUpperCase() === customCode && !k.revoked)
        ) {
          sendJsonResponse(res, 400, { error: "This license key code already exists." });
          return;
        }

        const code = customCode || generateUniqueLicenseKeyCode();
        const durationMeta = resolveDurationPresetMeta(body.durationPreset || "lifetime");
        const expiresAt =
          durationMeta.ms > 0 ? new Date(Date.now() + durationMeta.ms).toISOString() : "";

        const newKey = {
          id: `key_${crypto.randomBytes(5).toString("hex")}`,
          code,
          scriptId: chosenScriptId,
          durationPreset: durationMeta.id,
          durationLabel: durationMeta.label,
          durationHours: durationMeta.hours,
          durationMs: durationMeta.ms,
          expiresAt,
          claimedBy: "",
          claimedByTag: "",
          resetCount: 0,
          revoked: false,
          ownerDiscordId: sessionUid,
          createdAt: new Date().toISOString()
        };

        const { acc, tenant } = resolveScopedWorkspace(targetGuildId, sessionUid);
        if (acc) {
          acc.keys = Array.isArray(acc.keys) ? acc.keys : [];
          if (!acc.keys.some((k) => k && k.id === newKey.id)) {
            acc.keys.push(newKey);
          }
        }
        if (tenant) {
          tenant.keys = Array.isArray(tenant.keys) ? tenant.keys : [];
          if (!tenant.keys.some((k) => k && k.id === newKey.id)) {
            tenant.keys.push(newKey);
          }
        }
        if (!acc && !tenant) {
          APP_STATE.keys = Array.isArray(APP_STATE.keys) ? APP_STATE.keys : [];
          APP_STATE.keys.push(newKey);
        }

        syncAccountAndTenant(sessionUid, targetGuildId);
        saveAppStateToDisk();
        appendAuditLog(
          "CREATE_KEY",
          `${code} (${chosenScriptId} • ${durationMeta.label})`,
          targetGuildId,
          sessionUid
        );
        sendJsonResponse(res, 201, { ok: true, key: newKey });
        return;
      }

      if (method === "POST" && pathname.startsWith("/api/keys/") && pathname.endsWith("/toggle")) {
        if (!sessionUid) {
          sendJsonResponse(res, 401, {
            error: "Please log in with Discord first!"
          });
          return;
        }
        const rawSub = pathname.replace("/api/keys/", "").replace(/\/toggle$/, "");
        const keyId = decodeURIComponent(rawSub);
        const targetGuildId = resolveRequestGuildId(req, reqUrl, null, sessionUser);
        const keys = getKeysForGuild(targetGuildId, sessionUid);
        const targetKey = keys.find((k) => k.id === keyId);
        if (!targetKey) {
          sendJsonResponse(res, 404, { error: "License key not found." });
          return;
        }

        targetKey.revoked = !Boolean(targetKey.revoked);
        const wl = getWhitelistForGuild(targetGuildId, sessionUid);
        for (const w of wl) {
          if (
            String(w.keyCode || "").toUpperCase() === String(targetKey.code || "").toUpperCase()
          ) {
            w.revoked = targetKey.revoked;
          }
        }

        const { acc, tenant } = resolveScopedWorkspace(targetGuildId, sessionUid);
        if (acc) {
          acc.keys = keys;
          acc.whitelist = wl;
        }
        if (tenant) {
          tenant.keys = keys;
          tenant.whitelist = wl;
        }
        saveAppStateToDisk();
        appendAuditLog(
          targetKey.revoked ? "DEACTIVATE_KEY" : "ACTIVATE_KEY",
          `${targetKey.code}`,
          targetGuildId,
          sessionUid
        );
        sendJsonResponse(res, 200, { ok: true, revoked: targetKey.revoked });
        return;
      }

      if (method === "DELETE" && pathname.startsWith("/api/keys/")) {
        if (!sessionUid) {
          sendJsonResponse(res, 401, {
            error: "Please log in with Discord first!"
          });
          return;
        }
        const keyId = decodeURIComponent(pathname.replace("/api/keys/", ""));
        const targetGuildId = resolveRequestGuildId(req, reqUrl, null, sessionUser);
        const keys = getKeysForGuild(targetGuildId, sessionUid);
        const removedKey = keys.find((k) => k.id === keyId);
        const nextKeys = keys.filter((k) => k.id !== keyId);

        let wl = getWhitelistForGuild(targetGuildId, sessionUid);
        if (removedKey && removedKey.code) {
          wl = wl.filter(
            (w) =>
              String(w.keyCode || "").toUpperCase() !==
              String(removedKey.code || "").toUpperCase()
          );
        }

        const { acc, tenant } = resolveScopedWorkspace(targetGuildId, sessionUid);
        if (acc) {
          acc.keys = nextKeys;
          acc.whitelist = wl;
        }
        if (tenant) {
          tenant.keys = nextKeys;
          tenant.whitelist = wl;
        }
        saveAppStateToDisk();
        appendAuditLog(
          "DELETE_KEY",
          removedKey ? removedKey.code : keyId,
          targetGuildId,
          sessionUid
        );
        sendJsonResponse(res, 200, { ok: true });
        return;
      }

      if (method === "POST" && pathname === "/api/panel-design") {
        if (!sessionUid) {
          sendJsonResponse(res, 401, {
            error: "Please log in with Discord first!"
          });
          return;
        }
        const body = await readJsonBody(req);
        const targetGuildId = resolveRequestGuildId(req, reqUrl, body, sessionUser);
        const normalized = normalizePanelDesign(body.panelDesign || body);
        const { acc, tenant } = resolveScopedWorkspace(targetGuildId, sessionUid);
        if (acc) acc.panelDesign = normalized;
        if (tenant) tenant.panelDesign = normalized;
        syncAccountAndTenant(sessionUid, targetGuildId);
        saveAppStateToDisk();
        appendAuditLog("SAVE_PANEL_DESIGN", normalized.title, targetGuildId, sessionUid);
        const panelSync = await refreshActivePanelsForWorkspace(targetGuildId, sessionUid, "");
        sendJsonResponse(res, 200, { ok: true, panelDesign: normalized, panelSync });
        return;
      }

      if (method === "POST" && pathname === "/api/whitelist") {
        if (!sessionUid) {
          sendJsonResponse(res, 401, {
            error: "Please log in with Discord first!"
          });
          return;
        }
        const body = await readJsonBody(req);
        const targetGuildId = resolveRequestGuildId(req, reqUrl, body, sessionUser);
        const discordId = sanitizeSnowflakeId(body.discordId || "");
        if (!discordId) {
          sendJsonResponse(res, 400, { error: "Please enter a valid Discord ID." });
          return;
        }
        const scripts = getScriptsForGuild(targetGuildId, sessionUid);
        const chosenScriptId =
          sanitizeText(body.scriptId, "") || (scripts[0] ? sanitizeText(scripts[0].id, "") : "");
        if (!chosenScriptId) {
          sendJsonResponse(res, 400, { error: "Please create or select a script first." });
          return;
        }

        const profile = await fetchDiscordUserProfile(discordId);
        const { acc, tenant } = resolveScopedWorkspace(targetGuildId, sessionUid);
        const wl = getWhitelistForGuild(targetGuildId, sessionUid);
        const keys = getKeysForGuild(targetGuildId, sessionUid);
        const idx = wl.findIndex(
          (w) =>
            String(w.discordId) === discordId &&
            sanitizeText(w.scriptId, "") === chosenScriptId
        );

        let keyRec =
          idx >= 0 && wl[idx].keyCode && wl[idx].keyCode !== "MANUAL-WL"
            ? keys.find(
                (k) =>
                  String(k.code || "").toUpperCase() ===
                  String(wl[idx].keyCode || "").toUpperCase()
              )
            : null;

        if (!keyRec) {
          let newCode = generateUniqueLicenseKeyCode();
          while (
            keys.some((k) => String(k.code || "").toUpperCase() === newCode.toUpperCase())
          ) {
            newCode = generateUniqueLicenseKeyCode();
          }
          keyRec = {
            id: `key_${crypto.randomBytes(5).toString("hex")}`,
            code: newCode,
            scriptId: chosenScriptId,
            claimedBy: discordId,
            claimedByTag: profile.fullLabel || `User_${discordId}`,
            claimedByAvatar: profile.avatarUrl || "",
            claimedAt: new Date().toISOString(),
            resetCount: 0,
            revoked: false,
            ownerDiscordId: sessionUid,
            createdAt: new Date().toISOString()
          };
          keys.push(keyRec);
        } else {
          keyRec.scriptId = chosenScriptId;
          keyRec.claimedBy = discordId;
          keyRec.claimedByTag = profile.fullLabel || keyRec.claimedByTag || `User_${discordId}`;
          keyRec.claimedByAvatar = profile.avatarUrl || keyRec.claimedByAvatar || "";
          keyRec.revoked = false;
        }

        const entry = {
          discordId,
          tag: profile.fullLabel || `User_${discordId}`,
          discordName: profile.fullLabel || `User_${discordId}`,
          avatarUrl: profile.avatarUrl || "",
          keyCode: keyRec.code,
          scriptId: chosenScriptId,
          hwid: idx >= 0 ? wl[idx].hwid || "" : "",
          lockedHwid: idx >= 0 ? wl[idx].lockedHwid || "" : "",
          resetCount: idx >= 0 ? Number(wl[idx].resetCount || 0) : 0,
          addedAt: new Date().toISOString()
        };
        if (idx >= 0) wl[idx] = entry;
        else wl.push(entry);

        if (acc) {
          acc.whitelist = wl;
          acc.keys = keys;
        }
        if (tenant) {
          tenant.whitelist = wl;
          tenant.keys = keys;
        }

        syncAccountAndTenant(sessionUid, targetGuildId);
        saveAppStateToDisk();
        appendAuditLog(
          "ADD_WHITELIST",
          `${profile.fullLabel || discordId} -> ${chosenScriptId} (Key: ${keyRec.code})`,
          targetGuildId,
          sessionUid
        );
        sendJsonResponse(res, 200, { ok: true, keyCode: keyRec.code });
        return;
      }

      if (method === "DELETE" && pathname.startsWith("/api/whitelist/")) {
        if (!sessionUid) {
          sendJsonResponse(res, 401, {
            error: "Please log in with Discord first!"
          });
          return;
        }
        const targetUserId = sanitizeSnowflakeId(
          decodeURIComponent(pathname.replace("/api/whitelist/", ""))
        );
        const targetScriptFilter = sanitizeText(reqUrl.searchParams.get("scriptId") || "", "");
        const targetGuildId = resolveRequestGuildId(req, reqUrl, null, sessionUser);
        const wl = getWhitelistForGuild(targetGuildId, sessionUid);
        const keys = getKeysForGuild(targetGuildId, sessionUid);
        const removedCodes = new Set();

        const nextWl = wl.filter((w) => {
          if (String(w.discordId) !== targetUserId) return true;
          if (targetScriptFilter) {
            const match = String(w.scriptId || "") === targetScriptFilter;
            if (match && w.keyCode && w.keyCode !== "MANUAL-WL") {
              removedCodes.add(String(w.keyCode).toUpperCase());
            }
            return !match;
          }
          if (w.keyCode && w.keyCode !== "MANUAL-WL") {
            removedCodes.add(String(w.keyCode).toUpperCase());
          }
          return false;
        });

        const nextKeys = keys.filter((k) => {
          const codeUp = String(k.code || "").toUpperCase();
          const claimedMatch = String(k.claimedBy || "") === targetUserId;
          const scriptMatch = !targetScriptFilter || String(k.scriptId || "") === targetScriptFilter;
          if (removedCodes.has(codeUp) || (claimedMatch && scriptMatch)) {
            return false;
          }
          return true;
        });

        const { acc, tenant } = resolveScopedWorkspace(targetGuildId, sessionUid);
        if (acc) {
          acc.whitelist = nextWl;
          acc.keys = nextKeys;
        }
        if (tenant) {
          tenant.whitelist = nextWl;
          tenant.keys = nextKeys;
        }
        saveAppStateToDisk();
        appendAuditLog(
          "REMOVE_WHITELIST",
          `${targetUserId} (${targetScriptFilter || "All"})`,
          targetGuildId,
          sessionUid
        );
        sendJsonResponse(res, 200, { ok: true });
        return;
      }

      if (method === "POST" && pathname === "/api/blacklist") {
        if (!sessionUid) {
          sendJsonResponse(res, 401, {
            error: "Please log in with Discord first!"
          });
          return;
        }
        const body = await readJsonBody(req);
        const targetGuildId = resolveRequestGuildId(req, reqUrl, body, sessionUser);
        const discordId = sanitizeSnowflakeId(body.discordId || "");
        if (!discordId) {
          sendJsonResponse(res, 400, { error: "Please enter a valid Discord ID." });
          return;
        }
        const bl = getBlacklistForGuild(targetGuildId, sessionUid);
        if (!bl.some((b) => String(b.discordId) === discordId)) {
          bl.push({ discordId, addedAt: new Date().toISOString() });
        }
        syncAccountAndTenant(sessionUid, targetGuildId);
        saveAppStateToDisk();
        appendAuditLog("ADD_BLACKLIST", discordId, targetGuildId, sessionUid);
        sendJsonResponse(res, 200, { ok: true });
        return;
      }

      if (method === "DELETE" && pathname.startsWith("/api/blacklist/")) {
        if (!sessionUid) {
          sendJsonResponse(res, 401, {
            error: "Please log in with Discord first!"
          });
          return;
        }
        const targetUserId = sanitizeSnowflakeId(
          decodeURIComponent(pathname.replace("/api/blacklist/", ""))
        );
        const targetGuildId = resolveRequestGuildId(req, reqUrl, null, sessionUser);
        const nextBl = getBlacklistForGuild(targetGuildId, sessionUid).filter(
          (b) => String(b.discordId) !== targetUserId
        );
        const { acc, tenant } = resolveScopedWorkspace(targetGuildId, sessionUid);
        if (acc) acc.blacklist = nextBl;
        if (tenant) tenant.blacklist = nextBl;
        saveAppStateToDisk();
        appendAuditLog("REMOVE_BLACKLIST", targetUserId, targetGuildId, sessionUid);
        sendJsonResponse(res, 200, { ok: true });
        return;
      }

      if (method === "POST" && pathname === "/api/admin/reset-state") {
        const body = await readJsonBody(req);
        const mode = String((body && body.mode) || "access").toLowerCase();
        const resetAll = mode === "all";
        APP_STATE.whitelist = [];
        APP_STATE.keys = [];
        APP_STATE.blacklist = [];
        if (resetAll) {
          APP_STATE.scripts = [];
          APP_STATE.auditLogs = [];
        }
        if (APP_STATE.accounts && typeof APP_STATE.accounts === "object") {
          for (const accRec of Object.values(APP_STATE.accounts)) {
            if (!accRec || typeof accRec !== "object") continue;
            accRec.whitelist = [];
            accRec.keys = [];
            accRec.blacklist = [];
            if (resetAll) accRec.scripts = [];
          }
        }
        if (APP_STATE.tenants && typeof APP_STATE.tenants === "object") {
          for (const tRec of Object.values(APP_STATE.tenants)) {
            if (!tRec || typeof tRec !== "object") continue;
            tRec.whitelist = [];
            tRec.keys = [];
            tRec.blacklist = [];
            if (resetAll) tRec.scripts = [];
          }
        }
        APP_STATE.stateSchemaVersion = STATE_SCHEMA_VERSION;
        saveAppStateToDisk();
        console.log(`[state-reset] cleared mode=${resetAll ? "all" : "access"}`);
        sendJsonResponse(res, 200, { ok: true, mode: resetAll ? "all" : "access", stateSchemaVersion: STATE_SCHEMA_VERSION });
        return;
      }

      if (method === "POST" && pathname === "/api/admin/api-keys") {
        const body = await readJsonBody(req);
        const targetGuildId = resolveRequestGuildId(req, reqUrl, body, sessionUser);
        const planId = normalizePlanId(body.planId || "premium_1");
        const label = sanitizeText(body.label, "");
        const code = `SADO-API-${crypto.randomBytes(2).toString("hex").toUpperCase()}-${crypto
          .randomBytes(2)
          .toString("hex")
          .toUpperCase()}`;

        const record = {
          id: `ak_${crypto.randomBytes(5).toString("hex")}`,
          code,
          planId,
          label,
          revoked: false,
          createdAt: new Date().toISOString(),
          usedByUser: null,
          usedByGuildId: "",
          usedAt: ""
        };

        APP_STATE.apiKeys.unshift(record);
        saveAppStateToDisk();
        appendAuditLog("CREATE_API_KEY", `${code} (${planId})`, targetGuildId || "", sessionUid);
        sendJsonResponse(res, 201, { ok: true, apiKey: record });
        return;
      }

      if (method === "DELETE" && pathname.startsWith("/api/admin/api-keys/")) {
        const id = decodeURIComponent(pathname.replace("/api/admin/api-keys/", ""));
        const removedApiKey = (APP_STATE.apiKeys || []).find((k) => k.id === id) || null;
        APP_STATE.apiKeys = (APP_STATE.apiKeys || []).filter((k) => k.id !== id);

        if (removedApiKey && removedApiKey.code) {
          const targetCodeUpper = String(removedApiKey.code).toUpperCase();
          if (APP_STATE.accounts && typeof APP_STATE.accounts === "object") {
            for (const acc of Object.values(APP_STATE.accounts)) {
              if (acc && String(acc.activeApiKeyCode || "").toUpperCase() === targetCodeUpper) {
                acc.activeApiKeyCode = "";
                acc.activePlan = "free";
              }
            }
          }
          if (APP_STATE.tenants && typeof APP_STATE.tenants === "object") {
            for (const tenant of Object.values(APP_STATE.tenants)) {
              if (tenant && String(tenant.activeApiKeyCode || "").toUpperCase() === targetCodeUpper) {
                tenant.activeApiKeyCode = "";
                tenant.activePlan = "free";
              }
            }
          }
        }

        saveAppStateToDisk();
        appendAuditLog(
          "DELETE_API_KEY",
          removedApiKey ? `${removedApiKey.code} (Plan -> free)` : id,
          removedApiKey && removedApiKey.usedByGuildId ? removedApiKey.usedByGuildId : "",
          sessionUid
        );
        sendJsonResponse(res, 200, { ok: true });
        return;
      }

      if (method === "POST" && pathname === "/api/plan/activate-api") {
        if (!sessionUid) {
          sendJsonResponse(res, 401, {
            error: "Please log in with Discord first! You cannot activate a plan without logging in."
          });
          return;
        }
        const body = await readJsonBody(req);
        const apiKeyCode = sanitizeText(String(body.apiKey || ""), "").toUpperCase();
        const targetGuildId = resolveRequestGuildId(req, reqUrl, body, sessionUser);
        const foundApi = (APP_STATE.apiKeys || []).find(
          (k) => String(k.code || "").toUpperCase() === apiKeyCode && !k.revoked
        );

        if (!foundApi) {
          sendJsonResponse(res, 400, { error: "API key not found or invalid." });
          return;
        }

        const normPlan = normalizePlanId(foundApi.planId);
        const customUserText = sanitizeText(String(body.discordUserInput || ""), "");
        const actorInfo = customUserText
          ? { userId: customUserText, username: customUserText, displayName: customUserText }
          : sessionUser || null;
        foundApi.usedByUser = actorInfo;
        foundApi.usedByGuildId = targetGuildId || "";
        foundApi.usedAt = new Date().toISOString();

        const { acc, tenant } = resolveScopedWorkspace(targetGuildId, sessionUid);
        if (acc) {
          acc.activePlan = normPlan;
          acc.activeApiKeyCode = foundApi.code;
        }
        if (tenant) {
          tenant.activePlan = normPlan;
          tenant.activeApiKeyCode = foundApi.code;
        }
        syncAccountAndTenant(sessionUid, targetGuildId);

        saveAppStateToDisk();
        appendAuditLog(
          "ACTIVATE_API_PLAN",
          `${foundApi.code} -> ${normPlan}`,
          targetGuildId,
          sessionUid
        );
        sendJsonResponse(res, 200, { ok: true, plan: getPlanMeta(normPlan) });
        return;
      }

      sendJsonResponse(res, 404, { error: "Not found" });
    } catch (err) {
      sendJsonResponse(res, 500, { error: err.message || "Internal server error" });
    }
  });
};

const httpOrHttpsPing = (rawUrl) => {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(rawUrl);
    } catch (err) {
      reject(err);
      return;
    }
    const client = parsed.protocol === "http:" ? http : https;
    const req = client.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "http:" ? 80 : 443),
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        headers: {
          "User-Agent": "SADO-PROTECT-KeepAlive/2.1"
        }
      },
      (res) => {
        res.resume();
        res.on("end", () => {
          if (res.statusCode >= 200 && res.statusCode < 400) {
            resolve(res.statusCode);
          } else {
            reject(new Error(`HTTP ${res.statusCode}`));
          }
        });
      }
    );
    req.on("error", (err) => reject(err));
    req.setTimeout(10000, () => req.destroy(new Error("Keep-alive timeout")));
    req.end();
  });
};

const resolveKeepAliveTarget = () => {
  const raw = sanitizeText(
    process.env.RENDER_EXTERNAL_URL ||
      process.env.KEEP_ALIVE_URL ||
      process.env.PUBLIC_URL ||
      APP_STATE.detectedBaseUrl ||
      "",
    ""
  );
  if (!raw) return "";
  const cleaned = raw.replace(/\/+$/, "");
  if (cleaned.includes("localhost") || cleaned.includes("127.0.0.1")) return "";
  return `${cleaned}/health`;
};

const startKeepAlivePing = () => {
  const initialTarget = resolveKeepAliveTarget();
  if (initialTarget) {
    console.log(`[keep-alive] active (every 4m) -> ${initialTarget}`);
  } else {
    console.log(
      "[keep-alive] waiting for RENDER_EXTERNAL_URL / KEEP_ALIVE_URL / PUBLIC_URL (or first external request). " +
        "Note: On Render Free Tier, also add an external monitor (e.g. UptimeRobot) hitting /health every 5 minutes."
    );
  }

  const runPing = () => {
    const target = resolveKeepAliveTarget();
    if (!target) return;
    httpOrHttpsPing(target)
      .then((code) => {
        BOT_RUNTIME.lastKeepAliveAt = Date.now();
        BOT_RUNTIME.lastKeepAliveOk = true;
        console.log(`[keep-alive] OK ${code} -> ${target}`);
      })
      .catch((err) => {
        BOT_RUNTIME.lastKeepAliveAt = Date.now();
        BOT_RUNTIME.lastKeepAliveOk = false;
        console.error(`[keep-alive] failed (${err && err.message}) -> ${target}`);
      });
  };

  // First ping shortly after startup, then every 4 minutes
  setTimeout(runPing, 20 * 1000);
  setInterval(runPing, 4 * 60 * 1000);

  // Gateway watchdog: ensure bot never stays silently disconnected
  if (BOT_RUNTIME.watchdogTimer) clearInterval(BOT_RUNTIME.watchdogTimer);
  BOT_RUNTIME.watchdogTimer = setInterval(() => {
    if (!resolveDiscordBotToken()) return;
    const ws = BOT_RUNTIME.ws;
    const alive = ws && (ws.readyState === 0 || ws.readyState === 1);
    if (!alive && !BOT_RUNTIME.reconnectTimer) {
      console.error("[watchdog] gateway socket missing/closed with no reconnect scheduled -> reconnecting");
      startDiscordGatewayListener();
    } else if (
      ws &&
      ws.readyState === 1 &&
      BOT_RUNTIME.lastHeartbeatAckAt > 0 &&
      Date.now() - BOT_RUNTIME.lastHeartbeatAckAt > 3 * 60 * 1000
    ) {
      console.error("[watchdog] no Discord heartbeat ACK for >3m -> terminating stale socket to reconnect");
      try {
        ws.terminate();
      } catch (_err) {}
    }
  }, 60 * 1000);
};

process.on("unhandledRejection", (reason) => {
  console.error("[process] unhandledRejection (kept alive):", reason && reason.message ? reason.message : reason);
});

process.on("uncaughtException", (err) => {
  console.error("[process] uncaughtException (kept alive):", err && err.message ? err.message : err);
});

logDataDirPersistenceWarning();
if (remoteStateConfigured()) {
  console.log("[data-dir] Upstash remote backup is configured (state will survive redeploys without a Disk)");
} else {
  console.log("[data-dir] Upstash remote backup is NOT configured (UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN unset)");
}

const bootstrap = async () => {
  if (remoteStateConfigured()) {
    const localLooksEmpty =
      (!Array.isArray(APP_STATE.scripts) || APP_STATE.scripts.length === 0) &&
      (!Array.isArray(APP_STATE.keys) || APP_STATE.keys.length === 0) &&
      (!APP_STATE.accounts || Object.keys(APP_STATE.accounts).length === 0);
    if (localLooksEmpty) {
      const remote = await fetchRemoteState();
      if (remote && remote.stateSchemaVersion === STATE_SCHEMA_VERSION) {
        Object.assign(APP_STATE, remote);
        console.log("[data-dir] hydrated state from Upstash (schema match)");
        saveAppStateToDisk();
      } else if (remote) {
        console.log(`[state-reset] ignoring stale Upstash state schema (${remote.stateSchemaVersion || "none"}) != ${STATE_SCHEMA_VERSION}`);
        APP_STATE.stateSchemaVersion = STATE_SCHEMA_VERSION;
        saveAppStateToDisk();
      } else {
        console.log("[data-dir] no usable state found in Upstash yet (first run, or key not set)");
      }
    }
  }

  const httpServer = createHttpServer();
  httpServer.listen(PORT, "0.0.0.0", () => {
    fetchBotUserIdentity();
    startDiscordGatewayListener();
    startKeepAlivePing();
  });
};

bootstrap();
