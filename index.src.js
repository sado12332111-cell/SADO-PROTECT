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
const UPSTASH_STATE_KEY = "sado_protect_state_v1";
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

const buildProtectedVmLuaPayload = (
  sourceLuaText,
  safeKeyEsc,
  reportBaseUrl = "",
  uid = "",
  gid = "",
  obfuscationOptions = {}
) => {
  const enableObfuscation =
    obfuscationOptions && obfuscationOptions.enabled !== undefined
      ? Boolean(obfuscationOptions.enabled)
      : true;
  const presetLevel = sanitizeText(
    (obfuscationOptions && obfuscationOptions.preset) || "Strong",
    "Strong"
  );

  if (!enableObfuscation) {
    return [
      "do",
      `  script_key = "${safeKeyEsc}"`,
      `  if getgenv then getgenv().script_key = "${safeKeyEsc}" end`,
      sourceLuaText,
      "end"
    ].join("\n");
  }

  const v = () => `_S${crypto.randomBytes(4).toString("hex")}`;
  const vK1 = v(), vK2 = v(), vK3 = v();
  const vSbox = v();
  const vByteStream = v();
  const vBitXor = v();
  const vMod256 = v();
  const vDecode = v();
  const vEnvGuard = v();
  const vLoadFn = v();
  const vSrcBuf = v();
  const vCompiled = v();
  const vCompileErr = v();
  const vRunOk = v();
  const vRunErr = v();
  const vScore = v();
  const vCanaryExp = v();

  // Watermark: ties the integrity canary to uid+gid so stripping/altering
  // the canary check (or the uid/gid strings) breaks execution instead of
  // silently removing the trace. If a build leaks, re-hash each customer's
  // uid:gid and compare against the embedded canary to find the source.
  const wmSource = `${uid}:${gid}:SADO_WM_v4`;
  const wmHash = crypto.createHash("sha256").update(wmSource).digest("hex");
  const wmA = parseInt(wmHash.slice(0, 4), 16);
  const wmB = parseInt(wmHash.slice(4, 8), 16);
  const wmC = parseInt(wmHash.slice(8, 12), 16);

  const sbox = Array.from({ length: 256 }, (_, idx) => idx);
  for (let i = 255; i > 0; i--) {
    const j = crypto.randomBytes(2).readUInt16BE(0) % (i + 1);
    const tmp = sbox[i];
    sbox[i] = sbox[j];
    sbox[j] = tmp;
  }

  const keyLen = presetLevel === "Light" ? 20 : presetLevel === "Maximum" ? 48 : 32;
  const genKeyTable = () => Array.from({ length: keyLen }, () => crypto.randomBytes(1)[0]);
  const K1 = genKeyTable();
  const K2 = genKeyTable();
  const K3 = genKeyTable();
  const combinedKeyByte = (i) =>
    (((K1[i % keyLen] + K2[i % keyLen]) % 256) ^ K3[i % keyLen]) & 255;

  const saltA = (crypto.randomBytes(1)[0] % 211) + 17;
  const saltB = (crypto.randomBytes(1)[0] % 29) + 5;
  const saltC = (crypto.randomBytes(1)[0] % 47) + 11;

  const rawBuf = Buffer.from(sourceLuaText, "utf8");
  const encBytes = new Array(rawBuf.length);
  let checksum = 0;

  for (let i = 0; i < rawBuf.length; i++) {
    const kByte = combinedKeyByte(i);
    const rolling = (i * saltB + saltA) & 255;
    const salt = presetLevel === "Light" ? 0 : ((i ^ saltC) * 13) & 255;
    const branch = i % 4;
    let mixed;
    if (branch === 0) {
      mixed = rawBuf[i] ^ kByte ^ rolling ^ salt;
    } else if (branch === 1) {
      mixed = ((rawBuf[i] + kByte) % 256) ^ rolling ^ salt;
    } else if (branch === 2) {
      mixed = (((rawBuf[i] ^ kByte) + rolling) % 256) ^ salt;
    } else {
      mixed = rawBuf[i] ^ ((kByte + rolling + salt) % 256);
    }
    mixed &= 255;
    const finalByte = sbox[mixed];
    encBytes[i] = finalByte;
    checksum = (checksum + finalByte * (i + 1)) % 1000000007;
  }

  const canary = (checksum ^ wmA ^ wmB ^ wmC) % 2147483647;

  const safeReportUrl = String(reportBaseUrl || "").replace(/"/g, '\\"');
  const safeUid = String(uid || "").replace(/"/g, '\\"');
  const safeGid = String(gid || "").replace(/"/g, '\\"');
  const report = (reason) =>
    safeReportUrl && safeUid
      ? `pcall(function() game:HttpGet("${safeReportUrl}/loader-report?uid=${safeUid}&gid=${safeGid}&reason=${reason}") end)`
      : `-- ${reason}`;

  const lines = [
    "-- Protected by SADO PROTECT VM v4 (" + presetLevel + ")",
    "do",
    `  script_key = "${safeKeyEsc}"`,
    `  if getgenv then getgenv().script_key = "${safeKeyEsc}" end`,
    `  local function ${vBitXor}(a, b)`,
    "    if bit32 and bit32.bxor then return bit32.bxor(a, b) end",
    "    local r, p = 0, 1",
    "    while a > 0 or b > 0 do",
    "      local aa, bb = a % 2, b % 2",
    "      if aa ~= bb then r = r + p end",
    "      a = (a - aa) / 2",
    "      b = (b - bb) / 2",
    "      p = p * 2",
    "    end",
    "    return r",
    "  end",
    `  local function ${vMod256}(x)`,
    "    return ((x % 256) + 256) % 256",
    "  end",
    "",
    `  local function ${vEnvGuard}()`,
    "    local score = 0",
    "    local _ls = loadstring or (getgenv and getgenv().loadstring)",
    "    if type(_ls) ~= 'function' then return nil, 99 end",
    "    if debug and debug.info then",
    "      local ok, what = pcall(debug.info, _ls, 's')",
    "      if ok and type(what) == 'string' and what ~= '' and what ~= '[C]' then",
    "        local low = string.lower(what)",
    "        if string.find(low, 'writefile', 1, true) or string.find(low, 'hook', 1, true) or string.find(low, 'dump', 1, true) or string.find(low, 'spy', 1, true) or string.find(low, 'decompile', 1, true) then",
    "          score = score + 2",
    "        end",
    "      end",
    "      if debug.getupvalue and debug.getconstants then",
    "        local okUp = pcall(debug.getupvalue, _ls, 1)",
    "        if okUp then score = score + 2 end",
    "      end",
    "    end",
    "    if getgenv then",
    "      local genv = getgenv()",
    "      if rawget(genv, 'loadstring') and rawget(genv, 'loadstring') ~= loadstring then",
    "        if debug and debug.info then",
    "          local ok2, src2 = pcall(debug.info, rawget(genv, 'loadstring'), 's')",
    "          if ok2 and type(src2) == 'string' and src2 ~= '' and src2 ~= '[C]' then score = score + 2 end",
    "        end",
    "      end",
    "    end",
    "    local t0 = os.clock()",
    "    for i = 1, 40 do pcall(_ls, 'return 1') end",
    "    local perCall = (os.clock() - t0) / 40",
    "    if perCall > 0.0015 then score = score + 1 end",
    "    return _ls, score",
    "  end",
    "",
    `  local ${vLoadFn}, ${vScore} = ${vEnvGuard}()`,
    `  if not ${vLoadFn} or ${vScore} >= 2 then`,
    `    ${report("HOOK_DETECTED")}`,
    "    local _lp = game:GetService('Players').LocalPlayer",
    "    if _lp then pcall(function() _lp:Kick('[SADO PROTECT] Anti-Dump / Hook Tampering Detected') end) end",
    "    return",
    "  end",
    "",
    `  local ${vK1} = {${K1.join(",")}}`,
    `  local ${vK2} = {${K2.join(",")}}`,
    `  local ${vK3} = {${K3.join(",")}}`,
    `  local ${vSbox} = {${sbox.join(",")}}`,
    `  local ${vByteStream} = {${encBytes.join(",")}}`,
    "  local _invSbox = {}",
    `  for idx = 1, #${vSbox} do _invSbox[${vSbox}[idx]] = idx - 1 end`,
    "",
    `  local ${vSrcBuf} = {}`,
    "  local cs = 0",
    `  local keyLen = ${keyLen}`,
    `  for i = 1, #${vByteStream} do`,
    `    cs = (cs + ${vByteStream}[i] * i) % 1000000007`,
    `    local _unbox = _invSbox[${vByteStream}[i]] or 0`,
    `    local _n = i - 1`,
    `    local _kb = ${vBitXor}((${vK1}[(_n % keyLen) + 1] + ${vK2}[(_n % keyLen) + 1]) % 256, ${vK3}[(_n % keyLen) + 1])`,
    `    local _rl = (_n * ${saltB} + ${saltA}) % 256`,
    presetLevel === "Light" ? "    local _sc = 0" : `    local _sc = (${vBitXor}(_n, ${saltC}) * 13) % 256`,
    "    local _branch = _n % 4",
    "    local _raw",
    "    if _branch == 0 then",
    `      _raw = ${vBitXor}(${vBitXor}(${vBitXor}(_unbox, _kb), _rl), _sc)`,
    "    elseif _branch == 1 then",
    `      local _tmp = ${vBitXor}(${vBitXor}(_unbox, _rl), _sc)`,
    `      _raw = ${vMod256}(_tmp - _kb)`,
    "    elseif _branch == 2 then",
    `      local _tmp = ${vBitXor}(_unbox, _sc)`,
    `      local _tmp2 = ${vMod256}(_tmp - _rl)`,
    `      _raw = ${vBitXor}(_tmp2, _kb)`,
    "    else",
    `      local _combo = (_kb + _rl + _sc) % 256`,
    `      _raw = ${vBitXor}(_unbox, _combo)`,
    "    end",
    `    ${vSrcBuf}[i] = string.char(_raw)`,
    "  end",
    "",
    `  local _wmA, _wmB, _wmC = ${wmA}, ${wmB}, ${wmC}`,
    `  local ${vCanaryExp} = ${canary}`,
    `  local _computedCanary = ${vBitXor}(${vBitXor}(${vBitXor}(cs, _wmA), _wmB), _wmC) % 2147483647`,
    `  if _computedCanary ~= ${vCanaryExp} then`,
    `    ${report("INTEGRITY_FAIL")}`,
    "    return",
    "  end",
    "",
    `  local ${vDecode} = table.concat(${vSrcBuf})`,
    `  for i = 1, #${vSrcBuf} do ${vSrcBuf}[i] = nil end`,
    `  ${vSrcBuf} = nil`,
    "  _invSbox = nil",
    `  local ${vCompiled}, ${vCompileErr} = ${vLoadFn}(${vDecode}, "@SADO_PROTECT_VM_V4")`,
    `  ${vDecode} = nil`,
    "  if collectgarbage then pcall(collectgarbage, 'collect') end",
    `  if not ${vCompiled} then return end`,
    "",
    "  if task and task.spawn then",
    `    task.spawn(function()`,
    "      task.wait(math.random(3, 9))",
    `      local _, lateScore = ${vEnvGuard}()`,
    "      if lateScore >= 2 then",
    `        ${report("LATE_HOOK_DETECTED")}`,
    "        local _lp2 = game:GetService('Players').LocalPlayer",
    "        if _lp2 then pcall(function() _lp2:Kick('[SADO PROTECT] Late Tamper Detected') end) end",
    "      end",
    "    end)",
    "  end",
    "",
    `  local ${vRunOk}, ${vRunErr} = pcall(${vCompiled})`,
    `  if not ${vRunOk} then`,
    `    warn("[SADO PROTECT] Execution Error: " .. tostring(${vRunErr}))`,
    "  end",
    "end"
  ];
  return lines.join("\n");
};

const obfuscateStandaloneLuaScript = (sourceLuaText, preset = "Strong") => {
  const cleanPreset = ["Light", "Strong", "Maximum"].includes(preset) ? preset : "Strong";
  if (cleanPreset === "Light") {
    return {
      engine: "SADO VM v3 (S-Box + Anti-Hook)",
      code: buildProtectedVmLuaPayload(
        sourceLuaText,
        "SADO_STANDALONE",
        "",
        "",
        "",
        { enabled: true, preset: "Light" }
      )
    };
  }
  return {
    engine: "SADO VM v3 (Polymorphic S-Box + Anti-Dump)",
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
    panelDesign: normalizePanelDesign(DEFAULT_PANEL_DESIGN),
    auditLogs: []
  };

  const parsed = readStateFileSafe(STATE_FILE) || readStateFileSafe(BACKUP_STATE_FILE);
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
  botUserId: "",
  botUsername: "SADO PROTECT",
  sessionId: "",
  resumeGatewayUrl: "",
  seq: null,
  heartbeatTimer: null,
  reconnectTimer: null,
  lastHeartbeatAt: 0,
  lastError: "",
  ws: null,
  commandsSynced: false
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
  return envUrl || "https://arx-auth.onrender.com";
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
        "User-Agent": "SADO-PROTECT-Bot (https://sado-protect.onrender.com, 2.0.0)"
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
      "User-Agent": "SADO-PROTECT (https://sado-protect.onrender.com, 2.0.0)",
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

  const brandedLoaderCode = `script_key="${safeKey}";\nloadstring(game:HttpGet("${safeStubUrl}"))()`;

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
    const rowIdx = Math.min(4, Math.floor(index / 5));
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
  if (design.imageUrl) {
    embed.image = { url: design.imageUrl };
  }

  const res = await discordApiRequest(`/channels/${targetChannelId}/messages`, "POST", {
    embeds: [embed],
    components
  });
  return res && res.data ? res.data : null;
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
          await respondToDiscordInteraction(interactionId, interactionToken, {
            type: 4,
            data: {
              content: missingMsg,
              flags: 64
            }
          });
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

        await respondToDiscordInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            content:
              `📜 **${built.scriptName}** (ID: \`${actorId}\`${fmBadge})\n` +
              `\`\`\`lua\n${built.code}\n\`\`\`\n` +
              `Click **Copy Script** below to get the raw copyable loader.`,
            components: [
              {
                type: 1,
                components: [
                  {
                    type: 2,
                    custom_id: copyCustomId,
                    label: "Copy Script",
                    style: 1,
                    emoji: { name: "📋" }
                  }
                ]
              }
            ],
            flags: 64
          }
        });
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
          await respondToDiscordInteraction(interactionId, interactionToken, {
            type: 4,
            data: {
              content: "❌ No active key or whitelist found for this script to reset HWID.",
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
        appendAuditLog(
          "BTN_RESET_HWID",
          `ID=${actorId} Script=${boundScriptId || "All"}`,
          guildId,
          effectiveOwnerId
        );

        await respondToDiscordInteraction(interactionId, interactionToken, {
          type: 4,
          data: {
            content: `⚙️ **HWID has been reset!** (ID: \`${actorId}\`)`,
            flags: 64
          }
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

  BOT_RUNTIME.connected = true;

  let WebSocketCtor = null;
  try {
    WebSocketCtor = require("ws");
  } catch (_err) {
    BOT_RUNTIME.connected = false;
    BOT_RUNTIME.lastError = 'Package "ws" is not installed. Add it to package.json dependencies.';
    console.error('[gateway] FATAL: package "ws" is not installed -> bot can NEVER receive commands. Run: npm install ws');
    return;
  }

  if (BOT_RUNTIME.ws) {
    try {
      BOT_RUNTIME.ws.terminate();
    } catch (_err) {}
    BOT_RUNTIME.ws = null;
  }

  const gatewayEndpoint = BOT_RUNTIME.resumeGatewayUrl || DISCORD_GATEWAY_URL;
  const socket = new WebSocketCtor(gatewayEndpoint);
  BOT_RUNTIME.ws = socket;

  const clearHeartbeat = () => {
    if (BOT_RUNTIME.heartbeatTimer) {
      clearInterval(BOT_RUNTIME.heartbeatTimer);
      BOT_RUNTIME.heartbeatTimer = null;
    }
  };

  socket.on("open", () => {
    console.log("[gateway] socket open");
    BOT_RUNTIME.connected = true;
    BOT_RUNTIME.lastError = "";
  });

  socket.on("message", async (rawData) => {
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
    if (op === 10) {
      const intervalMs = Number(payload.d && payload.d.heartbeat_interval) || 41250;
      clearHeartbeat();
      BOT_RUNTIME.heartbeatTimer = setInterval(() => {
        if (socket.readyState === 1) {
          BOT_RUNTIME.lastHeartbeatAt = Date.now();
          socket.send(JSON.stringify({ op: 1, d: BOT_RUNTIME.seq }));
        }
      }, intervalMs);

      if (BOT_RUNTIME.sessionId && BOT_RUNTIME.resumeGatewayUrl && BOT_RUNTIME.seq !== null) {
        socket.send(
          JSON.stringify({
            op: 6,
            d: {
              token,
              session_id: BOT_RUNTIME.sessionId,
              seq: BOT_RUNTIME.seq
            }
          })
        );
      } else {
        socket.send(
          JSON.stringify({
            op: 2,
            d: {
              token,
              intents: 1,
              properties: {
                os: "linux",
                browser: "arx-auth",
                device: "arx-auth"
              }
            }
          })
        );
      }
      return;
    }

    if (op === 11) {
      BOT_RUNTIME.lastHeartbeatAt = Date.now();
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

      if (eventName === "READY") {
        console.log("[gateway] READY - bot is connected and will receive commands");
        BOT_RUNTIME.reconnectAttempts = 0;
        BOT_RUNTIME.connected = true;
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
    console.error(`[gateway] closed, code=${code}` + (code === 4014 ? " (privileged intent not enabled in Developer Portal)" : ""));
    clearHeartbeat();
    BOT_RUNTIME.connected = Boolean(resolveDiscordBotToken());
    if (BOT_RUNTIME.reconnectTimer) {
      clearTimeout(BOT_RUNTIME.reconnectTimer);
    }
    BOT_RUNTIME.reconnectAttempts = (BOT_RUNTIME.reconnectAttempts || 0) + 1;
    const backoffMs = Math.min(60000, 3000 * Math.pow(2, Math.min(BOT_RUNTIME.reconnectAttempts - 1, 5)));
    console.error(`[gateway] reconnecting in ${Math.round(backoffMs / 1000)}s (attempt ${BOT_RUNTIME.reconnectAttempts})`);
    BOT_RUNTIME.reconnectTimer = setTimeout(() => {
      startDiscordGatewayListener();
    }, backoffMs);
  });

  socket.on("error", (err) => {
    BOT_RUNTIME.lastError = err ? err.message : "Gateway error";
  });
};

const getBaseUrlFromRequest = (req) => {
  const proto = sanitizeText(req.headers["x-forwarded-proto"], "https");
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
      --bg: #040914;
      --surface: #0b1326;
      --surface-2: #111d3a;
      --border: rgba(59, 130, 246, 0.25);
      --text: #f8fafc;
      --muted: #93b4d8;
      --primary: #2563eb;
      --primary-2: #1d4ed8;
      --success: #10b981;
      --danger: #ef4444;
      --warning: #f59e0b;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: radial-gradient(circle at top right, rgba(37, 99, 235, 0.24), transparent 45%), radial-gradient(circle at bottom left, rgba(14, 165, 233, 0.2), transparent 50%), var(--bg);
      color: var(--text);
      min-height: 100vh;
      display: flex;
    }
    .sidebar {
      width: 260px;
      background: linear-gradient(180deg, rgba(8, 16, 36, 0.97) 0%, rgba(4, 9, 20, 0.99) 100%);
      border-right: 1px solid rgba(59, 130, 246, 0.28);
      padding: 18px 14px;
      display: flex;
      flex-direction: column;
      gap: 18px;
      position: sticky;
      top: 0;
      height: 100vh;
    }
    .sidebar-top-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .corner-profile-btn {
      width: 38px;
      height: 38px;
      border-radius: 50%;
      border: 1px solid rgba(59, 130, 246, 0.55);
      background: rgba(15, 28, 58, 0.95);
      color: #f8fafc;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      font-size: 15px;
      font-weight: 700;
      overflow: hidden;
      flex-shrink: 0;
      padding: 0;
    }
    .corner-profile-btn img {
      width: 100%;
      height: 100%;
      object-fit: cover;
    }
    .account-popover {
      position: fixed;
      top: 64px;
      right: 18px;
      width: 265px;
      background: #0c1730;
      border: 1px solid rgba(59, 130, 246, 0.38);
      border-radius: 14px;
      padding: 14px;
      box-shadow: 0 16px 36px rgba(0, 0, 0, 0.65);
      z-index: 9500;
      display: none;
    }
    .account-popover.open {
      display: block;
    }
    .brand-box {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 8px 10px;
      border-radius: 14px;
      background: rgba(37, 99, 235, 0.18);
      border: 1px solid rgba(59, 130, 246, 0.38);
      flex: 1;
    }
    .brand-icon {
      width: 38px;
      height: 38px;
      border-radius: 11px;
      background: linear-gradient(135deg, #2563eb, #0284c7);
      display: grid;
      place-items: center;
      font-weight: 800;
      font-size: 15px;
      flex-shrink: 0;
    }
    .brand-title { font-weight: 700; font-size: 14px; }
    .brand-sub { font-size: 11px; color: var(--muted); }
    .nav-list { display: flex; flex-direction: column; gap: 6px; }
    .nav-btn {
      width: 100%;
      text-align: left;
      background: transparent;
      border: 1px solid transparent;
      color: var(--muted);
      padding: 10px 12px;
      border-radius: 11px;
      font-size: 13.5px;
      font-weight: 500;
      cursor: pointer;
      display: flex;
      align-items: center;
      gap: 10px;
      transition: 0.15s ease;
    }
    .nav-btn:hover { background: rgba(37, 99, 235, 0.14); color: var(--text); }
    .nav-btn.active {
      background: linear-gradient(90deg, rgba(37, 99, 235, 0.32), rgba(2, 132, 199, 0.16));
      border-color: rgba(59, 130, 246, 0.5);
      color: #fff;
    }
    .main-area {
      flex: 1;
      display: flex;
      flex-direction: column;
      min-width: 0;
    }
    .topbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 14px 22px;
      border-bottom: 1px solid var(--border);
      background: rgba(7, 14, 32, 0.85);
      backdrop-filter: blur(10px);
    }
    .topbar-left { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
    .topbar-right { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
    .pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 11px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      background: var(--surface-2);
      border: 1px solid var(--border);
    }
    .pill-ok { background: rgba(16, 185, 129, 0.15); border-color: rgba(16, 185, 129, 0.35); color: #6ee7b7; }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      padding: 9px 14px;
      border-radius: 10px;
      border: 1px solid transparent;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      text-decoration: none;
      transition: 0.15s ease;
    }
    .btn-sm { padding: 6px 11px; font-size: 12px; border-radius: 8px; }
    .btn-primary { background: var(--primary); color: #fff; }
    .btn-primary:hover { background: var(--primary-2); }
    .btn-success { background: var(--success); color: #04130d; }
    .btn-danger { background: rgba(239, 68, 68, 0.16); color: #fca5a5; border-color: rgba(239, 68, 68, 0.35); }
    .btn-ghost { background: var(--surface-2); color: var(--text); border-color: var(--border); }
    .content { padding: 22px; display: flex; flex-direction: column; gap: 18px; max-width: 1280px; width: 100%; margin: 0 auto; }
    .stats-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 14px; }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 18px;
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .card-title { font-size: 15px; font-weight: 700; }
    .stat-label { font-size: 12px; color: var(--muted); }
    .stat-value { font-size: 24px; font-weight: 800; }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 16px; }
    .grid-3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 14px; }
    .field-group { display: flex; flex-direction: column; gap: 6px; }
    label { font-size: 12px; color: var(--muted); font-weight: 600; }
    input, select, textarea {
      width: 100%;
      background: var(--bg);
      border: 1px solid var(--border);
      color: var(--text);
      border-radius: 10px;
      padding: 9px 11px;
      font-size: 13px;
      font-family: inherit;
    }
    textarea { min-height: 92px; resize: vertical; }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--border); }
    th { color: var(--muted); font-size: 12px; font-weight: 600; }
    .tab-pane { display: none; flex-direction: column; gap: 16px; }
    .tab-pane.active { display: flex; }
    .design-btn-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      padding: 10px;
      border-radius: 12px;
      background: var(--surface-2);
      border: 1px solid var(--border);
    }
    .preview-box {
      background: #0d1833;
      border-left: 4px solid #3b82f6;
      border-radius: 10px;
      padding: 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .preview-btns { display: flex; flex-wrap: wrap; gap: 8px; }
    .preview-btn-item {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 6px 12px;
      border-radius: 8px;
      font-size: 12px;
      font-weight: 600;
      color: #ffffff;
      border: 1px solid rgba(255, 255, 255, 0.14);
    }
    .toast {
      position: fixed;
      bottom: 20px;
      right: 20px;
      background: #0f1d3d;
      color: #fff;
      border: 1px solid rgba(59, 130, 246, 0.55);
      padding: 11px 16px;
      border-radius: 12px;
      font-size: 13px;
      font-weight: 600;
      box-shadow: 0 12px 28px rgba(0, 0, 0, 0.55);
      opacity: 0;
      transform: translateY(10px);
      transition: 0.2s ease;
      z-index: 9999;
      pointer-events: none;
    }
    .toast.show { opacity: 1; transform: translateY(0); }
    @media (max-width: 820px) {
      body { flex-direction: column; }
      .sidebar { width: 100%; height: auto; position: static; }
    }
  </style>
</head>
<body>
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
                <option value="Light">Light (Fast)</option>
                <option value="Strong" selected>Strong (Recommended)</option>
                <option value="Maximum">Maximum (Heavy VM)</option>
              </select>
            </div>
          </div>
          <div>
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
                  <option value="Light">Light (Fast)</option>
                  <option value="Strong" selected>Strong (Recommended)</option>
                  <option value="Maximum">Maximum (Heavy VM)</option>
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
          <div class="card-title">🛡️ Lua Script Obfuscator</div>
          <div class="stat-label">Protect any Lua script with multi-layer bytecode encryption, variable randomization, and anti-loadstring hook guards.</div>
          <div class="grid-2">
            <div class="field-group">
              <label for="obfPresetSelect">Protection Preset</label>
              <select id="obfPresetSelect">
                <option value="Light">Light (Fast Execution)</option>
                <option value="Strong" selected>Strong (VM + Rolling XOR + Anti-Hook)</option>
                <option value="Maximum">Maximum (Polymorphic VM + Heavy Layers)</option>
              </select>
            </div>
            <div class="field-group">
              <label for="obfFileInput">Upload Lua File (.lua / .txt)</label>
              <input id="obfFileInput" type="file" accept=".lua,.txt,text/*" />
            </div>
          </div>
          <div class="field-group">
            <label for="obfSourceInput">Raw Lua Source Code</label>
            <textarea id="obfSourceInput" style="min-height:150px;" placeholder="print('Hello from SADO PROTECT!')"></textarea>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button id="runObfuscateBtn" type="button" class="btn btn-primary">⚡ Obfuscate Script</button>
            <button id="copyObfuscatedBtn" type="button" class="btn btn-success">📋 Copy Result</button>
            <button id="downloadObfuscatedBtn" type="button" class="btn btn-ghost">⬇️ Download .lua</button>
          </div>
          <div class="field-group">
            <label for="obfOutputCode">Obfuscated Output <span id="obfEngineBadge" style="color:#6ee7b7;"></span></label>
            <textarea id="obfOutputCode" readonly style="min-height:160px;font-family:monospace;" placeholder="Obfuscated Lua output will appear here..."></textarea>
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
        botPill.className = "pill pill-ok";
        botPill.textContent = "● Bot: Online";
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
          const obfLabel = obfEnabled ? "ON (" + (s.obfuscationPreset || "Strong") + ")" : "OFF";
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
              editObfPreset.value = foundScript.obfuscationPreset || "Strong";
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
            const obfuscationPreset = document.getElementById("scriptObfPresetSelect")
              ? document.getElementById("scriptObfPresetSelect").value
              : "Strong";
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
            const obfuscationPreset = document.getElementById("editScriptObfPresetSelect")
              ? document.getElementById("editScriptObfPresetSelect").value
              : "Strong";
            const fileName =
              editScriptFileInput && editScriptFileInput.files && editScriptFileInput.files[0]
                ? editScriptFileInput.files[0].name
                : "";
            await apiRequest("/api/scripts/" + encodeURIComponent(scriptId), "PUT", {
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
            showToast("Script updated");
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
            showToast("Script obfuscated successfully!");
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
            await apiRequest("/api/panel-design", "POST", {
              panelDesign: clientState.draftDesign
            });
            showToast("Panel design saved");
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

    document.addEventListener("DOMContentLoaded", () => {
      bindDashboardEvents();
      refreshDashboardSnapshot();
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
        const stubIsBrowserRequest =
          stubAcceptHeader.includes("text/html") &&
          !stubUaHeader.includes("roblox") &&
          /mozilla|chrome|safari|firefox|edge|opera/.test(stubUaHeader);
        if (stubIsBrowserRequest) {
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

        const baseUrl = getPublicServiceBaseUrl();
        const runUrl = `${baseUrl}/loader/${encodeURIComponent(foundScriptId)}`.replace(
          /"/g,
          '\\"'
        );
        // Shortened: dropped the isfolder/makefolder step entirely -- a bare
        // filename (no "/") doesn't need a folder, so this needs one fewer
        // executor API (isfolder/makefolder), which is also one less thing
        // that can be missing on a given executor. Same client-id behavior.
        const stubCode = [
          'local k=(getgenv and getgenv().script_key)or script_key or""',
          'local c="" pcall(function() if isfile("sp_id.txt")then c=readfile("sp_id.txt")else ' +
            'c=game:GetService("HttpService"):GenerateGUID(false) writefile("sp_id.txt",c)end end)',
          `loadstring(game:HttpGet("${runUrl}?key="..k.."&clientid="..c))()`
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
        const isBrowserRequest =
          acceptHeader.includes("text/html") &&
          !uaHeader.includes("roblox") &&
          /mozilla|chrome|safari|firefox|edge|opera/.test(uaHeader);

        if (isBrowserRequest) {
          res.writeHead(403, {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store, no-cache, must-revalidate, private"
          });
          res.end(buildBrowserBlockPageHtml());
          return;
        }

        const sendLuaError = (reasonText) => {
          const safeReason = String(reasonText || "Access Denied").replace(/"/g, '\\"');
          res.writeHead(200, {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "no-store"
          });
          res.end(`warn("[SADO PROTECT] ${safeReason}")`);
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

        const protectedPayload = buildProtectedVmLuaPayload(
          bodyText,
          safeKeyEsc,
          baseUrl,
          effectiveUid,
          matchedGuildId,
          {
            enabled: targetScript.obfuscationEnabled !== false,
            preset: targetScript.obfuscationPreset || "Strong"
          }
        );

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

      if (method === "GET" && pathname === "/health") {
        sendJsonResponse(res, 200, { ok: true, botConnected: BOT_RUNTIME.connected });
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
        const preset = ["Light", "Strong", "Maximum"].includes(body.preset)
          ? body.preset
          : "Strong";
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
          engine: result.engine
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
        const obfuscationPreset = ["Light", "Strong", "Maximum"].includes(body.obfuscationPreset)
          ? body.obfuscationPreset
          : "Strong";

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
        const nextObfPreset = ["Light", "Strong", "Maximum"].includes(body.obfuscationPreset)
          ? body.obfuscationPreset
          : current.obfuscationPreset || "Strong";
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
        sendJsonResponse(res, 200, { ok: true, script: updatedScript });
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
        sendJsonResponse(res, 200, { ok: true, panelDesign: normalized });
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

const startKeepAlivePing = () => {
  const selfUrl = sanitizeText(process.env.RENDER_EXTERNAL_URL || "", "");
  if (!selfUrl) return;
  setInterval(() => {
    httpsJsonRequest(`${selfUrl.replace(/\/$/, "")}/health`, "GET").catch(() => {});
  }, 4 * 60 * 1000);
};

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
      if (remote) {
        Object.assign(APP_STATE, remote);
        console.log("[data-dir] hydrated state from Upstash (local disk was empty, likely a fresh redeploy)");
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
