const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { URL } = require("url");

// ============================================================================
// ARX AUTH - CONFIGURATION & CONSTANTS
// ============================================================================
const PORT = Number(process.env.PORT || 3000);
const DATA_FILE_PATH = path.join(__dirname, "arx_auth_state.json");
const LEGACY_STATE_PATH = path.join(__dirname, "sado_protect_state.json");
const DISCORD_BOT_TOKEN = String(process.env.DISCORD_BOT_TOKEN || "").trim();
const DISCORD_CLIENT_ID = String(process.env.DISCORD_CLIENT_ID || "").trim();
const DISCORD_CLIENT_SECRET = String(process.env.DISCORD_CLIENT_SECRET || "").trim();
const SESSION_SECRET = String(
  process.env.SESSION_SECRET ||
    crypto.createHash("sha256").update(__dirname + ":ARX_AUTH_SECRET").digest("hex")
);

const DEFAULT_PLANS = [
  {
    id: "plan-starter",
    name: "Starter",
    price: "$0 / mo",
    maxScripts: 2,
    maxKeys: 25,
    maxWhitelist: 25,
    hwidLock: true,
    keylessAllowed: false,
    description: "Essential protection for small Roblox script projects with first-device HWID lock."
  },
  {
    id: "plan-pro",
    name: "Pro Guard",
    price: "$14.99 / mo",
    maxScripts: 15,
    maxKeys: 500,
    maxWhitelist: 500,
    hwidLock: true,
    keylessAllowed: true,
    description: "Full multi-layer VM loader, Discord ID verification, panel button customization, and HWID reset."
  },
  {
    id: "plan-enterprise",
    name: "Enterprise",
    price: "$39.99 / mo",
    maxScripts: 9999,
    maxKeys: 99999,
    maxWhitelist: 99999,
    hwidLock: true,
    keylessAllowed: true,
    description: "Unlimited scripts, keys, whitelist slots, priority Discord sync, and full admin controls."
  }
];

const DEFAULT_PANEL_DESIGN = {
  title: "ARX AUTH • LICENSE & SCRIPT HUB",
  description:
    "Verify your license key, check your Discord ID, bind your first-device HWID, or fetch your protected ARX AUTH loader.",
  footerText: "ARX AUTH • Purple-Black Security Architecture",
  imageUrl: "",
  accentColor: 0x8b5cf6,
  buttons: {
    redeemKey: { label: "Redeem Key", enabled: true },
    getScript: { label: "Get Script", enabled: true },
    resetHwid: { label: "Reset HWID", enabled: true },
    checkId: { label: "Check ID", enabled: true }
  }
};

// ============================================================================
// UTILITY & SANITIZATION HELPERS
// ============================================================================
const sanitizeText = (value, fallback = "") => {
  if (typeof value !== "string") return fallback;
  const cleaned = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "").trim();
  return cleaned.length > 0 ? cleaned : fallback;
};

const sanitizeSnowflakeId = (value) => {
  const digits = String(value || "").replace(/\D/g, "");
  return /^\d{17,20}$/.test(digits) ? digits : "";
};

const sanitizeHwid = (value) => {
  const raw = String(value || "").replace(/[^a-zA-Z0-9_-]/g, "").trim();
  return raw.slice(0, 128);
};

const escapeHtml = (str) =>
  String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const escapeLuaString = (str) =>
  String(str || "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");

const generateRandomKeyCode = () => {
  const part = () => crypto.randomBytes(2).toString("hex").toUpperCase();
  return `ARX-${part()}-${part()}-${part()}`;
};

const generateId = (prefix = "id") => `${prefix}_${crypto.randomBytes(6).toString("hex")}`;

// ============================================================================
// APPLICATION STATE & PERSISTENCE
// ============================================================================
const createEmptyGuildData = (guildId = "", guildName = "Primary Server") => ({
  guildId,
  guildName,
  ownerId: "",
  authorizedAdminIds: [],
  panelDesign: JSON.parse(JSON.stringify(DEFAULT_PANEL_DESIGN)),
  panelChannelId: "",
  panelMessageId: "",
  buyerRoleId: "",
  scripts: [],
  keys: [],
  whitelist: [],
  logs: []
});

const APP_STATE = {
  guilds: {},
  plans: JSON.parse(JSON.stringify(DEFAULT_PLANS)),
  userPlans: {},
  adminUsers: [],
  sessions: {}
};

const BOT_RUNTIME = {
  connected: false,
  user: null,
  guilds: [],
  channelsByGuild: {},
  rolesByGuild: {},
  lastError: ""
};

const normalizePanelDesign = (rawDesign) => {
  const base = JSON.parse(JSON.stringify(DEFAULT_PANEL_DESIGN));
  if (!rawDesign || typeof rawDesign !== "object") return base;
  base.title = sanitizeText(rawDesign.title, base.title);
  base.description = sanitizeText(rawDesign.description, base.description);
  base.footerText = sanitizeText(rawDesign.footerText, base.footerText);
  base.imageUrl = sanitizeText(rawDesign.imageUrl, "");
  base.accentColor = typeof rawDesign.accentColor === "number" ? rawDesign.accentColor : 0x8b5cf6;
  const btns = rawDesign.buttons && typeof rawDesign.buttons === "object" ? rawDesign.buttons : {};
  base.buttons.redeemKey = {
    label: sanitizeText(btns.redeemKey && btns.redeemKey.label, "Redeem Key"),
    enabled: btns.redeemKey && typeof btns.redeemKey.enabled === "boolean" ? btns.redeemKey.enabled : true
  };
  base.buttons.getScript = {
    label: sanitizeText(btns.getScript && btns.getScript.label, "Get Script"),
    enabled: btns.getScript && typeof btns.getScript.enabled === "boolean" ? btns.getScript.enabled : true
  };
  base.buttons.resetHwid = {
    label: sanitizeText(btns.resetHwid && btns.resetHwid.label, "Reset HWID"),
    enabled: btns.resetHwid && typeof btns.resetHwid.enabled === "boolean" ? btns.resetHwid.enabled : true
  };
  base.buttons.checkId = {
    label: sanitizeText(btns.checkId && btns.checkId.label, "Check ID"),
    enabled: btns.checkId && typeof btns.checkId.enabled === "boolean" ? btns.checkId.enabled : true
  };
  return base;
};

const saveAppState = () => {
  try {
    const payload = JSON.stringify(
      {
        guilds: APP_STATE.guilds,
        plans: APP_STATE.plans,
        userPlans: APP_STATE.userPlans,
        adminUsers: APP_STATE.adminUsers,
        sessions: APP_STATE.sessions
      },
      null,
      2
    );
    fs.writeFileSync(DATA_FILE_PATH, payload, "utf8");
  } catch (err) {
    console.error("[ARX AUTH] Failed to save state:", err.message);
  }
};

const loadAppState = () => {
  try {
    const sourcePath = fs.existsSync(DATA_FILE_PATH)
      ? DATA_FILE_PATH
      : fs.existsSync(LEGACY_STATE_PATH)
        ? LEGACY_STATE_PATH
        : "";
    if (!sourcePath) {
      saveAppState();
      return;
    }
    const raw = JSON.parse(fs.readFileSync(sourcePath, "utf8"));
    if (raw && typeof raw === "object") {
      if (raw.guilds && typeof raw.guilds === "object") {
        APP_STATE.guilds = raw.guilds;
      }
      if (Array.isArray(raw.plans) && raw.plans.length > 0) {
        APP_STATE.plans = raw.plans;
      }
      if (raw.userPlans && typeof raw.userPlans === "object") {
        APP_STATE.userPlans = raw.userPlans;
      }
      if (Array.isArray(raw.adminUsers)) {
        APP_STATE.adminUsers = raw.adminUsers.map(sanitizeSnowflakeId).filter(Boolean);
      }
      if (raw.sessions && typeof raw.sessions === "object") {
        APP_STATE.sessions = raw.sessions;
      }
    }
    if (!fs.existsSync(DATA_FILE_PATH)) {
      saveAppState();
    }
  } catch (err) {
    console.error("[ARX AUTH] Failed to load state:", err.message);
  }
};

const getOrCreateGuildState = (guildId, guildName = "") => {
  const cleanId = sanitizeSnowflakeId(guildId) || "default";
  if (!APP_STATE.guilds[cleanId]) {
    APP_STATE.guilds[cleanId] = createEmptyGuildData(
      cleanId,
      sanitizeText(guildName, cleanId === "default" ? "ARX Main Server" : `Server ${cleanId}`)
    );
    saveAppState();
  } else if (guildName && APP_STATE.guilds[cleanId].guildName !== guildName) {
    APP_STATE.guilds[cleanId].guildName = sanitizeText(guildName, APP_STATE.guilds[cleanId].guildName);
  }
  const g = APP_STATE.guilds[cleanId];
  if (typeof g.ownerId !== "string") g.ownerId = "";
  if (!Array.isArray(g.authorizedAdminIds)) g.authorizedAdminIds = [];
  g.panelDesign = normalizePanelDesign(g.panelDesign);
  if (!Array.isArray(g.scripts)) g.scripts = [];
  if (!Array.isArray(g.keys)) g.keys = [];
  if (!Array.isArray(g.whitelist)) g.whitelist = [];
  if (!Array.isArray(g.logs)) g.logs = [];
  return g;
};

const appendGuildLog = (guildState, eventType, actor, details) => {
  if (!guildState || !Array.isArray(guildState.logs)) return;
  guildState.logs.unshift({
    id: generateId("log"),
    timestamp: new Date().toISOString(),
    event: sanitizeText(eventType, "EVENT"),
    actor: sanitizeText(actor, "System"),
    details: sanitizeText(details, "")
  });
  if (guildState.logs.length > 250) {
    guildState.logs.length = 250;
  }
};

const getUserPlan = (userId) => {
  const cleanUid = sanitizeSnowflakeId(userId);
  const assigned = cleanUid ? APP_STATE.userPlans[cleanUid] : null;
  const planId = assigned && assigned.planId ? assigned.planId : "plan-starter";
  const found = APP_STATE.plans.find((p) => p.id === planId) || APP_STATE.plans[0] || DEFAULT_PLANS[0];
  return {
    plan: found,
    assignedAt: (assigned && assigned.assignedAt) || new Date().toISOString(),
    expiresAt: (assigned && assigned.expiresAt) || "Lifetime / Active"
  };
};

const isUserAuthorizedForGuild = (sessionUser, guildState) => {
  if (!guildState) return false;
  if (sessionUser && sessionUser.id && APP_STATE.adminUsers.includes(sanitizeSnowflakeId(sessionUser.id))) {
    return true;
  }
  const hasRestrictedAdmins =
    Boolean(guildState.ownerId) ||
    (Array.isArray(guildState.authorizedAdminIds) && guildState.authorizedAdminIds.length > 0);
  if (!hasRestrictedAdmins) {
    return true;
  }
  if (!sessionUser || !sessionUser.id) {
    return false;
  }
  const uid = sanitizeSnowflakeId(sessionUser.id);
  if (!uid) return false;
  if (guildState.ownerId === uid) return true;
  if (Array.isArray(guildState.authorizedAdminIds) && guildState.authorizedAdminIds.includes(uid)) {
    return true;
  }
  if (Array.isArray(sessionUser.guilds) && sessionUser.guilds.some((g) => g.id === guildState.guildId)) {
    return true;
  }
  return false;
};

// ============================================================================
// SESSION & COOKIE HELPERS
// ============================================================================
const parseCookies = (req) => {
  const header = req.headers.cookie || "";
  const cookies = {};
  header.split(";").forEach((part) => {
    const idx = part.indexOf("=");
    if (idx > -1) {
      const k = part.slice(0, idx).trim();
      const v = decodeURIComponent(part.slice(idx + 1).trim());
      cookies[k] = v;
    }
  });
  return cookies;
};

const signToken = (token) => {
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(token).digest("hex");
  return `${token}.${sig}`;
};

const verifySignedToken = (signed) => {
  if (!signed || typeof signed !== "string") return "";
  const idx = signed.lastIndexOf(".");
  if (idx <= 0) return "";
  const token = signed.slice(0, idx);
  const sig = signed.slice(idx + 1);
  const expected = crypto.createHmac("sha256", SESSION_SECRET).update(token).digest("hex");
  if (sig.length !== expected.length) return "";
  try {
    return crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected)) ? token : "";
  } catch (_err) {
    return "";
  }
};

const getSessionUser = (req) => {
  const cookies = parseCookies(req);
  const rawCookie = cookies.arx_session || "";
  const token = verifySignedToken(rawCookie);
  if (!token) return null;
  const session = APP_STATE.sessions[token];
  if (!session) return null;
  if (Date.now() > Number(session.expiresAt || 0)) {
    delete APP_STATE.sessions[token];
    saveAppState();
    return null;
  }
  return session.user || null;
};

const createSessionForUser = (userObj) => {
  const token = crypto.randomBytes(24).toString("hex");
  APP_STATE.sessions[token] = {
    createdAt: Date.now(),
    expiresAt: Date.now() + 7 * 24 * 60 * 60 * 1000,
    user: userObj
  };
  saveAppState();
  return signToken(token);
};

// ============================================================================
// HTTP CLIENT FOR DISCORD REST API
// ============================================================================
const httpRequestJson = (method, urlString, headers = {}, bodyObj = null) =>
  new Promise((resolve, reject) => {
    try {
      const parsed = new URL(urlString);
      const payload = bodyObj ? JSON.stringify(bodyObj) : null;
      const reqHeaders = { ...headers };
      if (payload) {
        reqHeaders["Content-Type"] = "application/json";
        reqHeaders["Content-Length"] = Buffer.byteLength(payload);
      }
      const req = https.request(
        {
          hostname: parsed.hostname,
          port: parsed.port || 443,
          path: parsed.pathname + parsed.search,
          method,
          headers: reqHeaders
        },
        (res) => {
          let chunks = "";
          res.on("data", (d) => {
            chunks += d;
          });
          res.on("end", () => {
            let parsedBody = null;
            try {
              parsedBody = chunks ? JSON.parse(chunks) : null;
            } catch (_e) {
              parsedBody = chunks;
            }
            if (res.statusCode >= 200 && res.statusCode < 300) {
              resolve({ status: res.statusCode, data: parsedBody });
            } else {
              const errMsg =
                parsedBody && typeof parsedBody === "object" && parsedBody.message
                  ? parsedBody.message
                  : `Discord API HTTP ${res.statusCode}`;
              reject(new Error(errMsg));
            }
          });
        }
      );
      req.on("error", (err) => reject(err));
      if (payload) req.write(payload);
      req.end();
    } catch (err) {
      reject(err);
    }
  });

const discordApiRequest = (endpoint, method = "GET", bodyObj = null) => {
  if (!DISCORD_BOT_TOKEN) {
    return Promise.reject(new Error("DISCORD_BOT_TOKEN is not configured."));
  }
  const cleanEndpoint = endpoint.startsWith("/") ? endpoint : `/${endpoint}`;
  return httpRequestJson(
    method,
    `https://discord.com/api/v10${cleanEndpoint}`,
    {
      Authorization: `Bot ${DISCORD_BOT_TOKEN}`,
      "User-Agent": "ARX-AUTH-Bot (https://arxauth.local, 1.0)"
    },
    bodyObj
  );
};

// ============================================================================
// LUA LOADER & HWID LOCK GENERATOR
// ============================================================================
const buildUserLoaderSnippet = (guildState, discordId, baseUrl, licenseKey = "", scriptId = "") => {
  const cleanUid = sanitizeSnowflakeId(discordId) || "0";
  const cleanKey = sanitizeText(licenseKey, "");
  const cleanScriptId = sanitizeText(scriptId, "");
  const cleanBase = String(baseUrl || "").replace(/\/+$/, "");
  const endpoint = `${cleanBase}/api/loader/${encodeURIComponent(guildState.guildId || "default")}`;
  const lines = [
    "-- ARX AUTH Protected Loader (First-Device HWID Lock)",
    `local ARX_UID = "${escapeLuaString(cleanUid)}"`,
    `local ARX_KEY = "${escapeLuaString(cleanKey)}"`,
    `local ARX_SCRIPT_ID = "${escapeLuaString(cleanScriptId)}"`,
    `local ARX_ENDPOINT = "${escapeLuaString(endpoint)}"`,
    "local function arxGetHwid()",
    '  local ok, hwid = pcall(function() return game:GetService("RbxAnalyticsService"):GetClientId() end)',
    '  if ok and type(hwid) == "string" and #hwid > 0 then return hwid end',
    '  if type(gethwid) == "function" then local gOk, gVal = pcall(gethwid); if gOk and gVal then return tostring(gVal) end end',
    '  return tostring(game.Players.LocalPlayer and game.Players.LocalPlayer.UserId or "ARX-DEVICE")',
    "end",
    "local function arxFetch(url)",
    '  if type(http_request) == "function" then local r = http_request({ Url = url, Method = "GET" }); return r and r.Body end',
    '  if type(request) == "function" then local r = request({ Url = url, Method = "GET" }); return r and r.Body end',
    '  if syn and type(syn.request) == "function" then local r = syn.request({ Url = url, Method = "GET" }); return r and r.Body end',
    "  return game:HttpGet(url)",
    "end",
    "local hwid = arxGetHwid()",
    'local query = "?uid=" .. ARX_UID .. "&hwid=" .. tostring(hwid) .. (ARX_KEY ~= "" and ("&key=" .. ARX_KEY) or "") .. (ARX_SCRIPT_ID ~= "" and ("&scriptId=" .. ARX_SCRIPT_ID) or "")',
    "local payload = arxFetch(ARX_ENDPOINT .. query)",
    'assert(type(payload) == "string" and #payload > 0, "[ARX AUTH] Failed to reach authentication server.")',
    "local fn, compileErr = loadstring(payload)",
    'assert(type(fn) == "function", "[ARX AUTH] Loader compile error: " .. tostring(compileErr))',
    "return fn()"
  ];
  return lines.join("\n");
};

const wrapProtectedPayloadLua = (scriptRecord, discordId, hwid) => {
  const rawCode = String(scriptRecord.code || 'print("[ARX AUTH] Protected script executed.")');
  const encoded = Buffer.from(rawCode, "utf8").toString("base64");
  const headerComment = `-- ARX AUTH v2.4 | Script: ${escapeLuaString(scriptRecord.name)} (${escapeLuaString(scriptRecord.version || "1.0.0")}) | UID: ${escapeLuaString(discordId || "KEYLESS")} | HWID: ${escapeLuaString(hwid || "UNBOUND")}`;
  const decoder = [
    headerComment,
    `local _B64 = "${escapeLuaString(encoded)}"`,
    'local _CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"',
    "local function _arxDecode(data)",
    '  data = string.gsub(data, "[^" .. _CHARS .. "=]", "")',
    "  return (data:gsub('.', function(x)",
    "    if x == '=' then return '' end",
    "    local r, f = '', (_CHARS:find(x) or 1) - 1",
    "    for i = 6, 1, -1 do r = r .. (f % 2^i - f % 2^(i - 1) > 0 and '1' or '0') end",
    "    return r",
    "  end):gsub('%d%d%d%d%d%d%d%d', function(x)",
    "    if #x ~= 8 then return '' end",
    "    local c = 0",
    "    for i = 1, 8 do c = c + (x:sub(i, i) == '1' and 2^(8 - i) or 0) end",
    "    return string.char(c)",
    "  end))",
    "end",
    "local _source = _arxDecode(_B64)",
    "local _run = loadstring(_source)",
    'if type(_run) ~= "function" then error("[ARX AUTH] Payload integrity check failed.") end',
    "return _run()"
  ];
  return decoder.join("\n");
};

// ============================================================================
// DISCORD PANEL & INTERACTION HANDLER
// ============================================================================
const buildPanelComponents = (guildState, selectedScriptId = "") => {
  const design = normalizePanelDesign(guildState.panelDesign);
  const gid = guildState.guildId || "default";
  const scriptSuffix = selectedScriptId ? `:${encodeURIComponent(selectedScriptId)}` : "";
  const buttons = [];
  if (design.buttons.redeemKey.enabled) {
    buttons.push({
      type: 2,
      style: 3,
      label: design.buttons.redeemKey.label,
      custom_id: `arx:${gid}:redeem_key${scriptSuffix}`
    });
  }
  if (design.buttons.getScript.enabled) {
    buttons.push({
      type: 2,
      style: 1,
      label: design.buttons.getScript.label,
      custom_id: `arx:${gid}:get_script${scriptSuffix}`
    });
  }
  if (design.buttons.resetHwid.enabled) {
    buttons.push({
      type: 2,
      style: 4,
      label: design.buttons.resetHwid.label,
      custom_id: `arx:${gid}:reset_hwid${scriptSuffix}`
    });
  }
  if (design.buttons.checkId.enabled) {
    buttons.push({
      type: 2,
      style: 2,
      label: design.buttons.checkId.label,
      custom_id: `arx:${gid}:check_id${scriptSuffix}`
    });
  }
  return buttons.length > 0 ? [{ type: 1, components: buttons }] : [];
};

const buildPanelEmbed = (guildState, selectedScript = null) => {
  const design = normalizePanelDesign(guildState.panelDesign);
  const planSummary = getUserPlan(guildState.ownerId).plan;
  const fields = [
    { name: "🛡️ Protection", value: "ARX AUTH Loader + First-Device HWID Lock", inline: true },
    { name: "📦 Active Plan", value: `${planSummary.name} (${planSummary.price})`, inline: true }
  ];
  if (selectedScript) {
    fields.push({
      name: "📜 Selected Script",
      value: `${selectedScript.name} (\`v${selectedScript.version || "1.0.0"}\`)`,
      inline: true
    });
  } else if (Array.isArray(guildState.scripts) && guildState.scripts.length > 0) {
    fields.push({
      name: "📜 Available Scripts",
      value: guildState.scripts.slice(0, 5).map((s) => `• ${s.name}`).join("\n"),
      inline: false
    });
  }
  const embed = {
    title: design.title,
    description: design.description,
    color: design.accentColor || 0x8b5cf6,
    fields,
    footer: { text: design.footerText }
  };
  if (design.imageUrl && /^https?:\/\//i.test(design.imageUrl)) {
    embed.image = { url: design.imageUrl };
  }
  return embed;
};

const sendDiscordPanelMessage = async (guildState, channelId, selectedScriptId = "") => {
  const targetChannel = sanitizeSnowflakeId(channelId);
  if (!targetChannel) {
    throw new Error("Please select a valid Discord text channel ID.");
  }
  const selectedScript = selectedScriptId
    ? (guildState.scripts || []).find((s) => s.id === selectedScriptId) || null
    : null;
  const embed = buildPanelEmbed(guildState, selectedScript);
  const components = buildPanelComponents(guildState, selectedScript ? selectedScript.id : "");
  const payload = {
    embeds: [embed],
    components
  };
  if (guildState.panelMessageId && guildState.panelChannelId === targetChannel && !selectedScriptId) {
    try {
      const patched = await discordApiRequest(
        `/channels/${targetChannel}/messages/${guildState.panelMessageId}`,
        "PATCH",
        payload
      );
      guildState.panelChannelId = targetChannel;
      guildState.panelMessageId = patched.data && patched.data.id ? String(patched.data.id) : guildState.panelMessageId;
      return patched.data;
    } catch (_patchErr) {
      // Fallback to sending a new message if old one was deleted
    }
  }
  const created = await discordApiRequest(`/channels/${targetChannel}/messages`, "POST", payload);
  if (!selectedScriptId) {
    guildState.panelChannelId = targetChannel;
    guildState.panelMessageId = created.data && created.data.id ? String(created.data.id) : "";
  }
  return created.data;
};

const handleDiscordInteraction = async (interaction) => {
  const type = interaction.type;
  const guildId = sanitizeSnowflakeId(interaction.guild_id) || "default";
  const guildState = getOrCreateGuildState(guildId);
  const memberUser = (interaction.member && interaction.member.user) || interaction.user || {};
  const userId = sanitizeSnowflakeId(memberUser.id);
  const username = sanitizeText(memberUser.global_name || memberUser.username, userId || "User");
  const baseUrl = (process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`).replace(/\/+$/, "");

  const replyEphemeral = async (content, embeds = null) => {
    const data = { flags: 64 };
    if (content) data.content = content;
    if (embeds) data.embeds = embeds;
    await discordApiRequest(`/interactions/${interaction.id}/${interaction.token}/callback`, "POST", {
      type: 4,
      data
    });
  };

  const replyChannelMessage = async (content, embeds = null) => {
    const data = {};
    if (content) data.content = content;
    if (embeds) data.embeds = embeds;
    await discordApiRequest(`/interactions/${interaction.id}/${interaction.token}/callback`, "POST", {
      type: 4,
      data
    });
  };

  if (type === 1) {
    await discordApiRequest(`/interactions/${interaction.id}/${interaction.token}/callback`, "POST", { type: 1 });
    return;
  }

  // Autocomplete handler for /panel and /arx-panel script option
  if (type === 4 && interaction.data) {
    const options = Array.isArray(interaction.data.options) ? interaction.data.options : [];
    const focusedOpt = options.find((o) => o && o.focused) || options[0] || {};
    const queryText = String(focusedOpt.value || "").toLowerCase().trim();
    const matchingScripts = (guildState.scripts || [])
      .filter(
        (s) =>
          !queryText ||
          String(s.name || "").toLowerCase().includes(queryText) ||
          String(s.id || "").toLowerCase().includes(queryText)
      )
      .slice(0, 25)
      .map((s) => ({
        name: `${s.name} (v${s.version || "1.0.0"}${s.keyless ? " • Keyless" : ""})`.slice(0, 100),
        value: String(s.id).slice(0, 100)
      }));

    await discordApiRequest(`/interactions/${interaction.id}/${interaction.token}/callback`, "POST", {
      type: 8,
      data: {
        choices: matchingScripts
      }
    });
    return;
  }

  // Slash commands: /id [discord_id], /panel [script], and /arx-panel [script]
  if (type === 2 && interaction.data && interaction.data.name) {
    const cmdName = String(interaction.data.name).toLowerCase();
    if (cmdName === "id") {
      const options = Array.isArray(interaction.data.options) ? interaction.data.options : [];
      const queriedOption = options.find((o) => o.name === "discord_id");
      const targetId = sanitizeSnowflakeId(queriedOption && queriedOption.value) || userId || "Unknown";
      const wl = guildState.whitelist.find((w) => w.discordId === targetId);
      const userPlanInfo = getUserPlan(targetId);
      const statusText = wl
        ? wl.banned
          ? "Banned"
          : wl.hwid
            ? `Whitelisted • HWID Bound (\`${wl.hwid}\`)`
            : "Whitelisted • Awaiting First Device HWID"
        : "Not Whitelisted";
      await replyChannelMessage(null, [
        {
          title: "🆔 ARX AUTH • Discord ID Lookup",
          color: 0x8b5cf6,
          fields: [
            { name: "Requested By", value: `<@${userId}> (\`${userId}\`)`, inline: true },
            { name: "Target Discord ID", value: `\`${targetId}\``, inline: true },
            { name: "Active Plan", value: `${userPlanInfo.plan.name} (${userPlanInfo.plan.price})`, inline: true },
            { name: "License & HWID Status", value: statusText, inline: false }
          ],
          footer: { text: `ARX AUTH • Server ID: ${guildId}` }
        }
      ]);
      return;
    }

    if (cmdName === "panel" || cmdName === "arx-panel") {
      const isAuthorized =
        (userId && guildState.ownerId === userId) ||
        (userId && guildState.authorizedAdminIds.includes(userId)) ||
        (userId && APP_STATE.adminUsers.includes(userId)) ||
        !guildState.ownerId;
      if (!isAuthorized) {
        await replyEphemeral(`❌ **ID Check Failed:** Discord ID \`${userId}\` is not authorized to deploy the panel.`);
        return;
      }
      const options = Array.isArray(interaction.data.options) ? interaction.data.options : [];
      const scriptOption = options.find((o) => o.name === "script");
      const chosenScriptRaw = scriptOption && scriptOption.value ? String(scriptOption.value) : "";
      const matchedScript = chosenScriptRaw
        ? (guildState.scripts || []).find(
            (s) => s.id === chosenScriptRaw || String(s.name || "").toLowerCase() === chosenScriptRaw.toLowerCase()
          )
        : null;
      const chosenScriptId = matchedScript ? matchedScript.id : chosenScriptRaw;

      const chId = sanitizeSnowflakeId(interaction.channel_id);
      await sendDiscordPanelMessage(guildState, chId, chosenScriptId);
      saveAppState();
      await replyEphemeral(
        chosenScriptId
          ? `✅ **ARX AUTH Panel** has been posted to this channel with script \`${matchedScript ? matchedScript.name : chosenScriptId}\`.`
          : "✅ **ARX AUTH Panel** has been posted to this channel."
      );
      return;
    }
  }

  if (!userId) {
    await replyEphemeral("❌ **ID Verification Failed:** Unable to verify your Discord User ID.");
    return;
  }

  // Button interactions
  if (type === 3 && interaction.data && typeof interaction.data.custom_id === "string") {
    const customId = interaction.data.custom_id;
    const parts = customId.split(":");
    const targetPanelGuildId = sanitizeSnowflakeId(parts[1]) || guildId;
    if (targetPanelGuildId !== guildId) {
      await replyEphemeral("❌ **Server ID Mismatch:** This panel belongs to a different server.");
      return;
    }
    const action = parts[2] || "";
    const boundScriptId = parts[3] ? decodeURIComponent(parts[3]) : "";

    if (action === "redeem_key") {
      await discordApiRequest(`/interactions/${interaction.id}/${interaction.token}/callback`, "POST", {
        type: 9,
        data: {
          custom_id: `arx_modal:${guildId}:redeem_key`,
          title: "ARX AUTH • Redeem License Key",
          components: [
            {
              type: 1,
              components: [
                {
                  type: 4,
                  custom_id: "license_key_input",
                  label: "Enter your ARX AUTH License Key",
                  style: 1,
                  min_length: 4,
                  max_length: 64,
                  placeholder: "ARX-XXXX-XXXX-XXXX",
                  required: true
                }
              ]
            }
          ]
        }
      });
      return;
    }

    if (action === "get_script") {
      const wlEntry = guildState.whitelist.find((w) => w.discordId === userId && !w.banned);
      const targetScript = boundScriptId
        ? (guildState.scripts || []).find((s) => s.id === boundScriptId)
        : null;
      const hasKeylessScript = targetScript
        ? Boolean(targetScript.keyless)
        : guildState.scripts.some((s) => s.keyless === true);
      if (!wlEntry && !hasKeylessScript) {
        await replyEphemeral(
          `❌ **ID Check Failed:** Discord ID \`${userId}\` is not whitelisted on this server. Click **${guildState.panelDesign.buttons.redeemKey.label}** first.`
        );
        return;
      }
      if (wlEntry && wlEntry.discordId !== userId) {
        await replyEphemeral("❌ **ID Mismatch:** This license is bound to another Discord User ID.");
        return;
      }
      const keyCode = wlEntry && wlEntry.keyCode && wlEntry.keyCode !== "MANUAL-WL" ? wlEntry.keyCode : "";
      const loaderCode = buildUserLoaderSnippet(guildState, userId, baseUrl, keyCode, boundScriptId);
      await replyEphemeral(
        `📜 **Your ARX AUTH Loader (Bound to ID \`${userId}\`):**\n\`\`\`lua\n${loaderCode}\n\`\`\`\n🔒 *First-device HWID lock is active upon execution.*`
      );
      return;
    }

    if (action === "reset_hwid") {
      const wlEntry = guildState.whitelist.find((w) => w.discordId === userId);
      if (!wlEntry) {
        await replyEphemeral(`❌ **ID Not Found:** No license found for Discord ID \`${userId}\`.`);
        return;
      }
      if (wlEntry.banned) {
        await replyEphemeral("🚫 **Banned:** Your license is banned and cannot reset HWID.");
        return;
      }
      wlEntry.hwid = "";
      wlEntry.updatedAt = new Date().toISOString();
      appendGuildLog(
        guildState,
        "HWID_RESET_USER",
        `${username} (${userId})`,
        "Reset HWID; next execution will bind first new device."
      );
      saveAppState();
      await replyEphemeral(
        `♻️ **HWID Reset Complete!** Your bound HWID for Discord ID \`${userId}\` has been cleared. The **next device** that runs your loader will automatically become your locked HWID.`
      );
      return;
    }

    if (action === "check_id") {
      const wlEntry = guildState.whitelist.find((w) => w.discordId === userId);
      const planInfo = getUserPlan(userId);
      await replyEphemeral(null, [
        {
          title: "🆔 ARX AUTH • ID & HWID Status",
          color: 0x8b5cf6,
          fields: [
            { name: "Your Discord ID", value: `\`${userId}\``, inline: true },
            { name: "Account Plan", value: `${planInfo.plan.name} (${planInfo.plan.price})`, inline: true },
            {
              name: "HWID Lock Status",
              value: wlEntry
                ? wlEntry.hwid
                  ? `Locked to \`${wlEntry.hwid}\``
                  : "Unlocked (Will bind to first device on run)"
                : "No active whitelist entry",
              inline: false
            }
          ],
          footer: { text: `ARX AUTH • Guild ${guildId}` }
        }
      ]);
      return;
    }
  }

  // Modal submissions
  if (type === 5 && interaction.data && typeof interaction.data.custom_id === "string") {
    const customId = interaction.data.custom_id;
    if (customId.startsWith("arx_modal:") && customId.endsWith(":redeem_key")) {
      let submittedKey = "";
      const rows = Array.isArray(interaction.data.components) ? interaction.data.components : [];
      for (const row of rows) {
        const comps = Array.isArray(row.components) ? row.components : [];
        for (const c of comps) {
          if (c.custom_id === "license_key_input") {
            submittedKey = sanitizeText(String(c.value || ""), "").toUpperCase();
          }
        }
      }
      const keyObj = guildState.keys.find((k) => k.code.toUpperCase() === submittedKey);
      if (!keyObj) {
        await replyEphemeral(`❌ **Invalid Key:** \`${escapeHtml(submittedKey)}\` does not exist on this server.`);
        return;
      }
      if (keyObj.redeemedBy && keyObj.redeemedBy !== userId) {
        await replyEphemeral(
          `❌ **Key Already Claimed:** Key \`${keyObj.code}\` is already bound to Discord ID \`${keyObj.redeemedBy}\`.`
        );
        return;
      }
      keyObj.redeemedBy = userId;
      keyObj.redeemedName = username;
      keyObj.redeemedAt = new Date().toISOString();

      let wl = guildState.whitelist.find((w) => w.discordId === userId);
      if (!wl) {
        wl = {
          id: generateId("wl"),
          discordId: userId,
          discordName: username,
          keyCode: keyObj.code,
          hwid: "",
          banned: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };
        guildState.whitelist.push(wl);
      } else {
        wl.discordName = username;
        wl.keyCode = keyObj.code;
        wl.updatedAt = new Date().toISOString();
      }

      if (guildState.buyerRoleId) {
        try {
          await discordApiRequest(`/guilds/${guildId}/members/${userId}/roles/${guildState.buyerRoleId}`, "PUT");
        } catch (_roleErr) {}
      }

      appendGuildLog(guildState, "KEY_REDEEMED", `${username} (${userId})`, `Redeemed key ${keyObj.code}`);
      saveAppState();
      await replyEphemeral(
        `✅ **Key Redeemed!** Key \`${keyObj.code}\` is now bound to your Discord ID \`${userId}\`. Click **${guildState.panelDesign.buttons.getScript.label}** to copy your loader.`
      );
    }
  }
};

// ============================================================================
// DISCORD GATEWAY WEBSOCKET CLIENT (REAL-TIME BOT & ID COMMANDS)
// ============================================================================
const syncBotGuildsList = async () => {
  try {
    const res = await discordApiRequest("/users/@me/guilds", "GET");
    if (Array.isArray(res.data)) {
      BOT_RUNTIME.guilds = res.data.map((g) => ({
        id: String(g.id),
        name: sanitizeText(g.name, `Server ${g.id}`),
        icon: g.icon || null,
        owner: Boolean(g.owner)
      }));
      for (const g of BOT_RUNTIME.guilds) {
        const gs = getOrCreateGuildState(g.id, g.name);
        try {
          const fullGuild = await discordApiRequest(`/guilds/${g.id}`, "GET");
          if (fullGuild && fullGuild.data && fullGuild.data.owner_id) {
            gs.ownerId = sanitizeSnowflakeId(fullGuild.data.owner_id);
          }
        } catch (_guildErr) {}
        try {
          const channelsRes = await discordApiRequest(`/guilds/${g.id}/channels`, "GET");
          if (Array.isArray(channelsRes.data)) {
            BOT_RUNTIME.channelsByGuild[g.id] = channelsRes.data
              .filter((c) => c.type === 0 || c.type === 5)
              .map((c) => ({ id: String(c.id), name: String(c.name || c.id) }));
          }
        } catch (_chErr) {}
        try {
          const rolesRes = await discordApiRequest(`/guilds/${g.id}/roles`, "GET");
          if (Array.isArray(rolesRes.data)) {
            BOT_RUNTIME.rolesByGuild[g.id] = rolesRes.data
              .filter((r) => r.name !== "@everyone")
              .map((r) => ({ id: String(r.id), name: String(r.name || r.id) }));
          }
        } catch (_rlErr) {}
      }
      saveAppState();
    }
  } catch (err) {
    BOT_RUNTIME.lastError = err.message;
  }
};

const registerSlashCommands = async (applicationId) => {
  if (!applicationId || !DISCORD_BOT_TOKEN) return;
  try {
    const scriptOptionSpec = {
      name: "script",
      description: "Select a script from your ARX AUTH dashboard",
      type: 3,
      required: false,
      autocomplete: true
    };
    await discordApiRequest(`/applications/${applicationId}/commands`, "PUT", [
      {
        name: "id",
        description: "Show Discord ID, active plan, and HWID status in the server",
        type: 1,
        options: [
          {
            name: "discord_id",
            description: "Optional Discord User ID to inspect (defaults to your own ID)",
            type: 3,
            required: false
          }
        ]
      },
      {
        name: "panel",
        description: "Select a script from your dashboard and post the ARX AUTH panel",
        type: 1,
        options: [scriptOptionSpec]
      },
      {
        name: "arx-panel",
        description: "Post the ARX AUTH license & script control panel in this channel",
        type: 1,
        options: [scriptOptionSpec]
      }
    ]);
  } catch (err) {
    console.warn("[ARX AUTH] Slash command registration warning:", err.message);
  }
};

const startDiscordGateway = () => {
  if (!DISCORD_BOT_TOKEN) {
    BOT_RUNTIME.lastError = "Set DISCORD_BOT_TOKEN environment variable to connect the Discord bot.";
    return;
  }
  let WebSocketImpl = null;
  try {
    WebSocketImpl = require("ws");
  } catch (_e) {
    try {
      WebSocketImpl = global.WebSocket || null;
    } catch (_e2) {
      WebSocketImpl = null;
    }
  }
  if (!WebSocketImpl) {
    BOT_RUNTIME.lastError = "No WebSocket client available (install 'ws' or use Node 22+).";
    return;
  }

  let heartbeatTimer = null;
  let seq = null;
  let ws = null;

  const connectWs = () => {
    try {
      ws = new WebSocketImpl("wss://gateway.discord.gg/?v=10&encoding=json");
      ws.onopen = () => {
        BOT_RUNTIME.lastError = "";
      };
      ws.onmessage = async (event) => {
        try {
          const rawStr = typeof event.data === "string" ? event.data : event.data.toString("utf8");
          const packet = JSON.parse(rawStr);
          if (typeof packet.s === "number") seq = packet.s;

          if (packet.op === 10 && packet.d && packet.d.heartbeat_interval) {
            const interval = Number(packet.d.heartbeat_interval);
            if (heartbeatTimer) clearInterval(heartbeatTimer);
            heartbeatTimer = setInterval(() => {
              if (ws && ws.readyState === 1) {
                ws.send(JSON.stringify({ op: 1, d: seq }));
              }
            }, interval);

            ws.send(
              JSON.stringify({
                op: 2,
                d: {
                  token: DISCORD_BOT_TOKEN,
                  intents: 1 | 512 | 32768,
                  properties: { os: "linux", browser: "arx-auth", device: "arx-auth" }
                }
              })
            );
          } else if (packet.op === 0 && packet.t === "READY" && packet.d) {
            BOT_RUNTIME.connected = true;
            BOT_RUNTIME.user = packet.d.user || null;
            const appId = (packet.d.application && packet.d.application.id) || DISCORD_CLIENT_ID;
            await syncBotGuildsList();
            await registerSlashCommands(appId);
          } else if (packet.op === 0 && packet.t === "INTERACTION_CREATE" && packet.d) {
            await handleDiscordInteraction(packet.d);
          } else if (packet.op === 0 && packet.t === "MESSAGE_CREATE" && packet.d) {
            const msg = packet.d;
            if (msg.author && !msg.author.bot && msg.guild_id && typeof msg.content === "string") {
              const trimmed = msg.content.trim();
              const explicitMatch = trimmed.match(/^(?:!id|\/id|id)\s+(\d{17,20})$/i);
              const bareIdMatch = /^\d{17,20}$/.test(trimmed) ? [trimmed, trimmed] : null;
              const match = explicitMatch || bareIdMatch;
              if (match) {
                const targetId = sanitizeSnowflakeId(match[1]);
                const gId = sanitizeSnowflakeId(msg.guild_id);
                const gs = getOrCreateGuildState(gId);
                const wl = gs.whitelist.find((w) => w.discordId === targetId);
                const planInfo = getUserPlan(targetId);
                const statusStr = wl
                  ? wl.banned
                    ? "Banned"
                    : wl.hwid
                      ? `Bound HWID: \`${wl.hwid}\``
                      : "Whitelisted (No HWID Bound Yet)"
                  : "Not Whitelisted";
                await discordApiRequest(`/channels/${msg.channel_id}/messages`, "POST", {
                  embeds: [
                    {
                      title: "🆔 ARX AUTH • ID Verification",
                      color: 0x8b5cf6,
                      description: `Discord ID: \`${targetId}\`\nPlan: **${planInfo.plan.name}** (${planInfo.plan.price})\nStatus: ${statusStr}`,
                      footer: { text: `ARX AUTH • Checked by ${msg.author.username}` }
                    }
                  ]
                }).catch(() => {});
              }
            }
          }
        } catch (pktErr) {
          console.error("[ARX AUTH] Gateway message error:", pktErr.message);
        }
      };

      ws.onclose = () => {
        BOT_RUNTIME.connected = false;
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        setTimeout(connectWs, 5000);
      };

      ws.onerror = (err) => {
        BOT_RUNTIME.connected = false;
        BOT_RUNTIME.lastError = err && err.message ? err.message : "Discord Gateway error";
      };
    } catch (err) {
      BOT_RUNTIME.lastError = err.message;
      setTimeout(connectWs, 5000);
    }
  };

  connectWs();
};

// ============================================================================
// ARX AUTH WEB DASHBOARD (PURPLE & BLACK UI + ?admin=1 PLAN MANAGER)
// ============================================================================
const renderDashboardHtml = (sessionUser, isAdminMode) => {
  const safeUserJson = JSON.stringify(sessionUser || null).replace(/</g, "\\u003c");
  const safeAdminModeJson = JSON.stringify(Boolean(isAdminMode));
  const oauthEnabled = Boolean(DISCORD_CLIENT_ID && DISCORD_CLIENT_SECRET);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>ARX AUTH • Script Guard & License Control</title>
  <style>
    :root {
      --bg-primary: #07050c;
      --bg-elevated: #110c1d;
      --bg-card: #161026;
      --bg-input: #0d0917;
      --border: #2c1e4a;
      --border-strong: #6d28d9;
      --accent: #8b5cf6;
      --accent-hover: #7c3aed;
      --accent-soft: rgba(139, 92, 246, 0.16);
      --text: #f5f3ff;
      --muted: #a79bc4;
      --danger: #ef4444;
      --success: #22c55e;
      --radius: 12px;
    }

    * {
      box-sizing: border-box;
    }

    body {
      margin: 0;
      font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: radial-gradient(circle at top right, rgba(124, 58, 237, 0.18), transparent 45%),
                  radial-gradient(circle at bottom left, rgba(139, 92, 246, 0.12), transparent 40%),
                  var(--bg-primary);
      color: var(--text);
      min-height: 100vh;
    }

    .topbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 14px;
      padding: 14px 22px;
      background: rgba(13, 9, 23, 0.9);
      border-bottom: 1px solid var(--border);
      position: sticky;
      top: 0;
      z-index: 20;
      backdrop-filter: blur(12px);
    }

    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      font-weight: 800;
      letter-spacing: 0.6px;
      font-size: 18px;
    }

    .brand-badge {
      padding: 4px 10px;
      border-radius: 999px;
      background: linear-gradient(135deg, #7c3aed, #a855f7);
      color: #ffffff;
      font-size: 12px;
    }

    .topbar-right {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
    }

    select, input, textarea {
      background: var(--bg-input);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 9px 12px;
      font-size: 13px;
      outline: none;
      transition: border-color 0.15s ease;
    }

    select:focus, input:focus, textarea:focus {
      border-color: var(--accent);
    }

    textarea {
      width: 100%;
      min-height: 130px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      resize: vertical;
    }

    .btn {
      background: linear-gradient(135deg, var(--accent), var(--accent-hover));
      color: #ffffff;
      border: none;
      border-radius: 9px;
      padding: 9px 14px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: transform 0.12s ease, opacity 0.15s ease;
      text-decoration: none;
    }

    .btn:hover {
      opacity: 0.94;
      transform: translateY(-1px);
    }

    .btn-secondary {
      background: var(--bg-card);
      border: 1px solid var(--border);
      color: var(--text);
    }

    .btn-danger {
      background: rgba(239, 68, 68, 0.16);
      border: 1px solid rgba(239, 68, 68, 0.45);
      color: #fca5a5;
    }

    .btn-sm {
      padding: 6px 10px;
      font-size: 12px;
    }

    .layout {
      max-width: 1260px;
      margin: 0 auto;
      padding: 22px;
      display: grid;
      grid-template-columns: 230px 1fr;
      gap: 20px;
    }

    @media (max-width: 900px) {
      .layout {
        grid-template-columns: 1fr;
      }
    }

    .sidebar {
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .nav-btn {
      width: 100%;
      text-align: left;
      background: var(--bg-elevated);
      border: 1px solid var(--border);
      color: var(--muted);
      padding: 11px 14px;
      border-radius: 10px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      transition: all 0.15s ease;
    }

    .nav-btn:hover, .nav-btn.active {
      background: var(--accent-soft);
      border-color: var(--accent);
      color: var(--text);
    }

    .tab-pane {
      display: none;
    }

    .tab-pane.active {
      display: block;
    }

    .card {
      background: var(--bg-card);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 18px;
      margin-bottom: 18px;
      box-shadow: 0 10px 30px rgba(0, 0, 0, 0.35);
    }

    .card-title {
      font-size: 16px;
      font-weight: 700;
      margin-bottom: 12px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }

    .stats-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(175px, 1fr));
      gap: 14px;
      margin-bottom: 18px;
    }

    .stat-box {
      background: var(--bg-elevated);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 14px;
    }

    .stat-label {
      font-size: 12px;
      color: var(--muted);
      margin-bottom: 6px;
    }

    .stat-value {
      font-size: 22px;
      font-weight: 800;
      color: var(--text);
    }

    .grid-2 {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
      gap: 14px;
    }

    .field-group {
      margin-bottom: 14px;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }

    .field-group label {
      font-size: 12px;
      font-weight: 600;
      color: var(--muted);
    }

    .row-actions {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
    }

    .checkbox-row {
      display: flex;
      flex-wrap: wrap;
      gap: 16px;
      align-items: center;
      font-size: 13px;
      margin-bottom: 14px;
    }

    .checkbox-row label {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      cursor: pointer;
    }

    .table-wrap {
      overflow-x: auto;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }

    th, td {
      padding: 10px 12px;
      border-bottom: 1px solid var(--border);
      text-align: left;
      vertical-align: middle;
    }

    th {
      color: var(--muted);
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.4px;
    }

    .badge {
      display: inline-block;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 700;
      background: var(--accent-soft);
      color: #c4b5fd;
      border: 1px solid rgba(139, 92, 246, 0.35);
    }

    .badge-ok {
      background: rgba(34, 197, 94, 0.14);
      color: #86efac;
      border-color: rgba(34, 197, 94, 0.35);
    }

    .badge-warn {
      background: rgba(239, 68, 68, 0.14);
      color: #fca5a5;
      border-color: rgba(239, 68, 68, 0.35);
    }

    .profile-card {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 16px;
      background: linear-gradient(135deg, rgba(124, 58, 237, 0.2), rgba(17, 12, 29, 0.92));
      border: 1px solid var(--border-strong);
      border-radius: var(--radius);
      padding: 16px;
      margin-bottom: 18px;
    }

    .toast {
      position: fixed;
      bottom: 20px;
      right: 20px;
      background: #1e1436;
      border: 1px solid var(--accent);
      color: var(--text);
      padding: 12px 16px;
      border-radius: 10px;
      font-size: 13px;
      font-weight: 600;
      box-shadow: 0 12px 30px rgba(0, 0, 0, 0.5);
      opacity: 0;
      transform: translateY(10px);
      transition: all 0.2s ease;
      pointer-events: none;
      z-index: 50;
    }

    .toast.show {
      opacity: 1;
      transform: translateY(0);
    }

    code {
      background: var(--bg-input);
      padding: 2px 6px;
      border-radius: 6px;
      font-size: 12px;
      color: #ddd6fe;
    }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="brand">
      <span>ARX AUTH</span>
      <span class="brand-badge">PURPLE GUARD</span>
      <span id="botStatusBadge" class="badge">Bot Offline</span>
    </div>
    <div class="topbar-right">
      <select id="guildSelector" title="Select Discord Server"></select>
      <div id="authHeaderControls"></div>
    </div>
  </header>

  <div class="layout">
    <aside class="sidebar">
      <button class="nav-btn active" data-tab="overview">📊 Overview & Profile</button>
      <button class="nav-btn" data-tab="scripts">📜 Scripts & Update</button>
      <button class="nav-btn" data-tab="keys">🔑 License Keys</button>
      <button class="nav-btn" data-tab="whitelist">🛡️ Whitelist & HWID</button>
      <button class="nav-btn" data-tab="plans">💎 Plans</button>
      <button class="nav-btn" data-tab="panel">🎨 Discord Panel</button>
      <button class="nav-btn" data-tab="security">🔐 ID Access Control</button>
      <button class="nav-btn" data-tab="logs">📋 Execution Logs</button>
    </aside>

    <main>
      <!-- OVERVIEW & PROFILE -->
      <section id="tab-overview" class="tab-pane active">
        <div class="profile-card">
          <div>
            <div style="font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:0.6px;">Account Profile</div>
            <div id="profileNameLine" style="font-size:19px;font-weight:800;margin-top:4px;">Guest Session</div>
            <div id="profileMetaLine" style="font-size:13px;color:#ddd6fe;margin-top:4px;">
              Discord ID: <code>Not Linked</code> • Active Plan: <strong>Starter</strong>
            </div>
          </div>
          <div class="row-actions">
            <button id="copyLoaderBtn" type="button" class="btn">📋 Copy Loader Snippet</button>
            <button id="toggleAdminModeBtn" type="button" class="btn btn-secondary">⚙️ Admin Mode (?admin=1)</button>
          </div>
        </div>

        <div class="stats-grid">
          <div class="stat-box">
            <div class="stat-label">Protected Scripts</div>
            <div id="statScripts" class="stat-value">0</div>
          </div>
          <div class="stat-box">
            <div class="stat-label">Active Keys</div>
            <div id="statKeys" class="stat-value">0</div>
          </div>
          <div class="stat-box">
            <div class="stat-label">Whitelisted Users</div>
            <div id="statWhitelist" class="stat-value">0</div>
          </div>
          <div class="stat-box">
            <div class="stat-label">Bound HWIDs</div>
            <div id="statHwids" class="stat-value">0</div>
          </div>
        </div>

        <div class="card">
          <div class="card-title">⚡ Quick Loader Preview</div>
          <p style="font-size:13px;color:var(--muted);margin-top:0;">
            First-device HWID lock is enforced automatically on execution. Resetting HWID clears the bound device so the next device becomes locked.
          </p>
          <textarea id="quickLoaderPreview" readonly></textarea>
        </div>
      </section>

      <!-- SCRIPTS & UPDATE -->
      <section id="tab-scripts" class="tab-pane">
        <div class="card">
          <div class="card-title">
            <span id="scriptFormTitle">➕ Create or Update Script</span>
            <button id="clearScriptFormBtn" type="button" class="btn btn-secondary btn-sm">New Script</button>
          </div>
          <div class="grid-2">
            <div class="field-group">
              <label for="existingScriptSelect">Select Existing Script to Update</label>
              <select id="existingScriptSelect">
                <option value="">-- Create New Script --</option>
              </select>
            </div>
            <div class="field-group">
              <label for="scriptNameInput">Script Name</label>
              <input id="scriptNameInput" type="text" placeholder="e.g. ARX Combat Hub" />
            </div>
          </div>
          <div class="grid-2">
            <div class="field-group">
              <label for="scriptVersionInput">Version</label>
              <input id="scriptVersionInput" type="text" placeholder="1.0.0" value="1.0.0" />
            </div>
            <div class="field-group">
              <label for="scriptFileUpload">Or Load Lua File (.lua / .txt)</label>
              <input id="scriptFileUpload" type="file" accept=".lua,.txt,text/plain" />
            </div>
          </div>
          <div class="checkbox-row">
            <label><input id="scriptKeylessCheckbox" type="checkbox" /> Keyless Mode (No Key Required)</label>
            <label><input id="scriptHwidLockCheckbox" type="checkbox" checked /> First-Device HWID Lock</label>
          </div>
          <div class="field-group">
            <label for="scriptCodeTextarea">Lua Source Code</label>
            <textarea id="scriptCodeTextarea" placeholder="-- Enter your Lua script code here..."></textarea>
          </div>
          <div class="row-actions">
            <button id="saveScriptBtn" type="button" class="btn">💾 Save / Update Script</button>
          </div>
        </div>

        <div class="card">
          <div class="card-title">📜 Managed Scripts</div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Version</th>
                  <th>Mode</th>
                  <th>HWID Lock</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody id="scriptsTableBody"></tbody>
            </table>
          </div>
        </div>
      </section>

      <!-- LICENSE KEYS -->
      <section id="tab-keys" class="tab-pane">
        <div class="card">
          <div class="card-title">🔑 Generate License Keys</div>
          <div class="grid-2">
            <div class="field-group">
              <label for="keyAmountInput">Amount</label>
              <input id="keyAmountInput" type="number" min="1" max="100" value="1" />
            </div>
            <div class="field-group">
              <label for="keyCustomCodeInput">Custom Key Code (Optional)</label>
              <input id="keyCustomCodeInput" type="text" placeholder="ARX-VIP-2026" />
            </div>
          </div>
          <button id="generateKeysBtn" type="button" class="btn">✨ Generate Keys</button>
        </div>

        <div class="card">
          <div class="card-title">🎟️ Active & Redeemed Keys</div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Key Code</th>
                  <th>Status</th>
                  <th>Bound Discord ID</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody id="keysTableBody"></tbody>
            </table>
          </div>
        </div>
      </section>

      <!-- WHITELIST & HWID -->
      <section id="tab-whitelist" class="tab-pane">
        <div class="card">
          <div class="card-title">🛡️ Whitelist & First-Device HWID Lock</div>
          <div class="grid-2">
            <div class="field-group">
              <label for="wlDiscordIdInput">Discord User ID</label>
              <input id="wlDiscordIdInput" type="text" placeholder="e.g. 123456789012345678" />
            </div>
            <div class="field-group">
              <label for="wlHwidInput">Initial HWID (Leave blank to lock on first execution)</label>
              <input id="wlHwidInput" type="text" placeholder="Optional initial HWID" />
            </div>
          </div>
          <button id="addWhitelistBtn" type="button" class="btn">➕ Add to Whitelist</button>
        </div>

        <div class="card">
          <div class="card-title">👥 Whitelisted Users & Bound HWIDs</div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Discord ID</th>
                  <th>Bound HWID</th>
                  <th>Key</th>
                  <th>State</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody id="whitelistTableBody"></tbody>
            </table>
          </div>
        </div>
      </section>

      <!-- PLANS & ?admin=1 PLAN MANAGER -->
      <section id="tab-plans" class="tab-pane">
        <div class="card">
          <div class="card-title">💎 Available ARX AUTH Plans</div>
          <div id="plansGrid" class="grid-2"></div>
        </div>

        <div id="adminPlanManagerCard" class="card" style="display:none;border-color:var(--accent);">
          <div class="card-title">
            <span>⚙️ Plan Manager (<code>?admin=1</code>)</span>
            <span class="badge badge-ok">Admin Mode Active</span>
          </div>
          <div class="grid-2">
            <div class="field-group">
              <label for="planNameInput">Plan Name</label>
              <input id="planNameInput" type="text" placeholder="e.g. Elite Guard" />
            </div>
            <div class="field-group">
              <label for="planPriceInput">Price Label</label>
              <input id="planPriceInput" type="text" placeholder="e.g. $24.99 / mo" />
            </div>
          </div>
          <div class="grid-2">
            <div class="field-group">
              <label for="planMaxScriptsInput">Max Scripts</label>
              <input id="planMaxScriptsInput" type="number" min="1" value="25" />
            </div>
            <div class="field-group">
              <label for="planMaxKeysInput">Max Keys & Whitelist</label>
              <input id="planMaxKeysInput" type="number" min="1" value="1000" />
            </div>
          </div>
          <div class="field-group">
            <label for="planDescInput">Plan Description</label>
            <input id="planDescInput" type="text" placeholder="Describe plan features..." />
          </div>
          <button id="createPlanBtn" type="button" class="btn">➕ Create Plan</button>

          <hr style="border:0;border-top:1px solid var(--border);margin:18px 0;" />

          <div class="card-title">👤 Assign Plan to Discord User ID</div>
          <div class="grid-2">
            <div class="field-group">
              <label for="assignPlanUserIdInput">Target Discord User ID</label>
              <input id="assignPlanUserIdInput" type="text" placeholder="123456789012345678" />
            </div>
            <div class="field-group">
              <label for="assignPlanSelect">Select Plan</label>
              <select id="assignPlanSelect"></select>
            </div>
          </div>
          <button id="assignPlanBtn" type="button" class="btn">✅ Assign Plan</button>
        </div>
      </section>

      <!-- DISCORD PANEL DESIGN & BUTTONS -->
      <section id="tab-panel" class="tab-pane">
        <div class="card">
          <div class="card-title">🎨 Discord Panel Design & Button Settings</div>
          <div class="grid-2">
            <div class="field-group">
              <label for="panelChannelSelect">Target Discord Channel</label>
              <select id="panelChannelSelect"></select>
            </div>
            <div class="field-group">
              <label for="panelBuyerRoleSelect">Buyer Role (Optional)</label>
              <select id="panelBuyerRoleSelect"></select>
            </div>
          </div>
          <div class="grid-2">
            <div class="field-group">
              <label for="panelTitleInput">Embed Title</label>
              <input id="panelTitleInput" type="text" />
            </div>
            <div class="field-group">
              <label for="panelFooterInput">Embed Footer</label>
              <input id="panelFooterInput" type="text" />
            </div>
          </div>
          <div class="field-group">
            <label for="panelBannerInput">Banner Image URL (Optional)</label>
            <input id="panelBannerInput" type="text" placeholder="https://..." />
          </div>
          <div class="field-group">
            <label for="panelDescInput">Embed Description</label>
            <textarea id="panelDescInput" style="min-height:85px;"></textarea>
          </div>

          <div class="card-title" style="margin-top:14px;">🔘 Configure Panel Buttons</div>
          <div class="grid-2">
            <div class="field-group">
              <label><input id="btnRedeemEnabled" type="checkbox" /> Redeem Key Button Enabled</label>
              <input id="btnRedeemLabel" type="text" placeholder="Redeem Key" />
            </div>
            <div class="field-group">
              <label><input id="btnGetScriptEnabled" type="checkbox" /> Get Script Button Enabled</label>
              <input id="btnGetScriptLabel" type="text" placeholder="Get Script" />
            </div>
          </div>
          <div class="grid-2">
            <div class="field-group">
              <label><input id="btnResetHwidEnabled" type="checkbox" /> Reset HWID Button Enabled</label>
              <input id="btnResetHwidLabel" type="text" placeholder="Reset HWID" />
            </div>
            <div class="field-group">
              <label><input id="btnCheckIdEnabled" type="checkbox" /> Check ID Button Enabled</label>
              <input id="btnCheckIdLabel" type="text" placeholder="Check ID" />
            </div>
          </div>

          <div class="row-actions">
            <button id="savePanelDesignBtn" type="button" class="btn btn-secondary">💾 Save Panel Design</button>
            <button id="sendPanelToDiscordBtn" type="button" class="btn">🚀 Send / Update Panel in Discord</button>
          </div>
        </div>
      </section>

      <!-- ID ACCESS CONTROL -->
      <section id="tab-security" class="tab-pane">
        <div class="card">
          <div class="card-title">🔐 Discord ID Isolation & Bot Access Control</div>
          <p style="font-size:13px;color:var(--muted);margin-top:0;">
            Every guild, user license, and admin action is verified by <strong>Discord ID</strong>.
          </p>
          <div class="grid-2">
            <div class="field-group">
              <label>Server Owner Discord ID</label>
              <input id="serverOwnerIdDisplay" type="text" readonly placeholder="Auto-synced from Discord guild" />
            </div>
            <div class="field-group">
              <label for="newAdminDiscordIdInput">Authorize Admin Discord User ID</label>
              <div class="row-actions">
                <input id="newAdminDiscordIdInput" type="text" placeholder="e.g. 123456789012345678" style="flex:1;" />
                <button id="addAuthorizedAdminBtn" type="button" class="btn">➕ Add ID</button>
              </div>
            </div>
          </div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Authorized Discord User ID</th>
                  <th>Role</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody id="authorizedAdminsTableBody"></tbody>
            </table>
          </div>
        </div>
      </section>

      <!-- LOGS -->
      <section id="tab-logs" class="tab-pane">
        <div class="card">
          <div class="card-title">📋 Execution & Security Logs</div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Event</th>
                  <th>Actor</th>
                  <th>Details</th>
                </tr>
              </thead>
              <tbody id="logsTableBody"></tbody>
            </table>
          </div>
        </div>
      </section>
    </main>
  </div>

  <div id="toast" class="toast"></div>

  <script>
    const SESSION_USER = ${safeUserJson};
    const IS_ADMIN_MODE = ${safeAdminModeJson};
    const OAUTH_ENABLED = ${JSON.stringify(oauthEnabled)};
    let CURRENT_GUILD_ID = "default";
    let CURRENT_STATE = null;
    let EDITING_SCRIPT_ID = "";

    const showToast = (msg) => {
      const el = document.getElementById("toast");
      el.textContent = msg;
      el.classList.add("show");
      clearTimeout(window.__arxToastTimer);
      window.__arxToastTimer = setTimeout(() => el.classList.remove("show"), 2800);
    };

    const apiRequest = async (url, method = "GET", body = null) => {
      const opts = { method, headers: {} };
      if (body !== null) {
        opts.headers["Content-Type"] = "application/json";
        opts.body = JSON.stringify(body);
      }
      const res = await fetch(url, opts);
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.ok === false) {
        throw new Error(data.error || "Request failed");
      }
      return data;
    };

    const buildClientLoaderSnippet = () => {
      const uid = (SESSION_USER && SESSION_USER.id) || "YOUR_DISCORD_ID";
      const origin = window.location.origin;
      return [
        "-- ARX AUTH Protected Loader (First-Device HWID Lock)",
        'local ARX_UID = "' + uid + '"',
        'local ARX_URL = "' + origin + '/api/loader/' + CURRENT_GUILD_ID + '"',
        "local function getHwid()",
        '  local ok, id = pcall(function() return game:GetService("RbxAnalyticsService"):GetClientId() end)',
        '  return (ok and id and #tostring(id) > 0) and tostring(id) or tostring(game.Players.LocalPlayer.UserId)',
        "end",
        'local body = game:HttpGet(ARX_URL .. "?uid=" .. ARX_UID .. "&hwid=" .. getHwid())',
        "return loadstring(body)()"
      ].join("\\n");
    };

    const renderHeaderAndProfile = () => {
      const authBox = document.getElementById("authHeaderControls");
      if (SESSION_USER) {
        authBox.innerHTML =
          '<span style="font-size:13px;color:#ddd6fe;">@' +
          SESSION_USER.username +
          "</span> " +
          '<a class="btn btn-secondary btn-sm" href="/auth/logout">Logout</a>';
      } else if (OAUTH_ENABLED) {
        authBox.innerHTML = '<a class="btn btn-sm" href="/auth/discord">Login with Discord</a>';
      } else {
        authBox.innerHTML = '<span class="badge">Local Session</span>';
      }

      const plan = (CURRENT_STATE && CURRENT_STATE.userPlan && CURRENT_STATE.userPlan.plan) || {
        name: "Starter",
        price: "$0 / mo"
      };
      const uidDisplay = SESSION_USER && SESSION_USER.id ? SESSION_USER.id : "Guest (Set ID in Access Control)";
      const displayName = SESSION_USER
        ? (SESSION_USER.global_name || SESSION_USER.username) + " (" + SESSION_USER.username + ")"
        : "ARX AUTH Workspace User";
      document.getElementById("profileNameLine").textContent = displayName;
      document.getElementById("profileMetaLine").innerHTML =
        "Discord ID: <code>" + uidDisplay + "</code> • Active Plan: <strong>" + plan.name + " (" + plan.price + ")</strong>";

      document.getElementById("adminPlanManagerCard").style.display = IS_ADMIN_MODE ? "block" : "none";
      document.getElementById("quickLoaderPreview").value = buildClientLoaderSnippet();
    };

    const populateScriptForm = (scriptObj) => {
      if (!scriptObj) {
        EDITING_SCRIPT_ID = "";
        document.getElementById("scriptFormTitle").textContent = "➕ Create Script";
        document.getElementById("existingScriptSelect").value = "";
        document.getElementById("scriptNameInput").value = "";
        document.getElementById("scriptVersionInput").value = "1.0.0";
        document.getElementById("scriptKeylessCheckbox").checked = false;
        document.getElementById("scriptHwidLockCheckbox").checked = true;
        document.getElementById("scriptCodeTextarea").value = "";
        return;
      }
      EDITING_SCRIPT_ID = scriptObj.id;
      document.getElementById("scriptFormTitle").textContent = "✏️ Update Script: " + scriptObj.name;
      document.getElementById("existingScriptSelect").value = scriptObj.id;
      document.getElementById("scriptNameInput").value = scriptObj.name || "";
      document.getElementById("scriptVersionInput").value = scriptObj.version || "1.0.0";
      document.getElementById("scriptKeylessCheckbox").checked = Boolean(scriptObj.keyless);
      document.getElementById("scriptHwidLockCheckbox").checked = scriptObj.hwidLock !== false;
      document.getElementById("scriptCodeTextarea").value = scriptObj.code || "";
    };

    const renderAll = (state) => {
      CURRENT_STATE = state;
      const g = state.guild;
      const bot = state.bot;

      const botBadge = document.getElementById("botStatusBadge");
      if (bot && bot.connected) {
        botBadge.textContent = "Bot Online";
        botBadge.className = "badge badge-ok";
      } else {
        botBadge.textContent = "Bot Offline";
        botBadge.className = "badge badge-warn";
      }

      const guildSel = document.getElementById("guildSelector");
      guildSel.innerHTML = "";
      (state.guilds || []).forEach((item) => {
        const opt = document.createElement("option");
        opt.value = item.id;
        opt.textContent = item.name;
        if (item.id === g.guildId) opt.selected = true;
        guildSel.appendChild(opt);
      });

      document.getElementById("statScripts").textContent = String((g.scripts || []).length);
      document.getElementById("statKeys").textContent = String((g.keys || []).length);
      document.getElementById("statWhitelist").textContent = String((g.whitelist || []).length);
      document.getElementById("statHwids").textContent = String(
        (g.whitelist || []).filter((w) => Boolean(w.hwid)).length
      );

      // Existing script selector
      const existingSel = document.getElementById("existingScriptSelect");
      existingSel.innerHTML = '<option value="">-- Create New Script --</option>';
      (g.scripts || []).forEach((s) => {
        const opt = document.createElement("option");
        opt.value = s.id;
        opt.textContent = `${s.name} (v${s.version || "1.0.0"})`;
        if (s.id === EDITING_SCRIPT_ID) opt.selected = true;
        existingSel.appendChild(opt);
      });

      // Scripts table
      const scriptsBody = document.getElementById("scriptsTableBody");
      scriptsBody.innerHTML = "";
      (g.scripts || []).forEach((s) => {
        const tr = document.createElement("tr");
        tr.innerHTML =
          `<td><strong>${s.name}</strong></td>` +
          `<td><code>${s.version || "1.0.0"}</code></td>` +
          `<td><span class="badge">${s.keyless ? "Keyless" : "Key Guard"}</span></td>` +
          `<td>${s.hwidLock !== false ? '<span class="badge badge-ok">HWID Lock</span>' : '<span class="badge">Off</span>'}</td>` +
          `<td><div class="row-actions">` +
          `<button class="btn btn-secondary btn-sm edit-s-btn">Update</button>` +
          `<button class="btn btn-danger btn-sm del-s-btn">Delete</button>` +
          `</div></td>`;
        tr.querySelector(".edit-s-btn").onclick = () => {
          populateScriptForm(s);
          document.querySelector('.nav-btn[data-tab="scripts"]').click();
        };
        tr.querySelector(".del-s-btn").onclick = async () => {
          await apiRequest(`/api/scripts/${encodeURIComponent(s.id)}?guildId=${encodeURIComponent(g.guildId)}`, "DELETE");
          if (EDITING_SCRIPT_ID === s.id) populateScriptForm(null);
          showToast("Script deleted");
          await loadDashboard();
        };
        scriptsBody.appendChild(tr);
      });

      // Keys table
      const keysBody = document.getElementById("keysTableBody");
      keysBody.innerHTML = "";
      (g.keys || []).forEach((k) => {
        const tr = document.createElement("tr");
        tr.innerHTML =
          `<td><code>${k.code}</code></td>` +
          `<td>${k.redeemedBy ? '<span class="badge badge-ok">Redeemed</span>' : '<span class="badge">Unused</span>'}</td>` +
          `<td>${k.redeemedBy ? `<code>${k.redeemedBy}</code>` : "-"}</td>` +
          `<td><button class="btn btn-danger btn-sm del-k-btn">Delete</button></td>`;
        tr.querySelector(".del-k-btn").onclick = async () => {
          await apiRequest(`/api/keys/${encodeURIComponent(k.code)}?guildId=${encodeURIComponent(g.guildId)}`, "DELETE");
          showToast("Key deleted");
          await loadDashboard();
        };
        keysBody.appendChild(tr);
      });

      // Whitelist table
      const wlBody = document.getElementById("whitelistTableBody");
      wlBody.innerHTML = "";
      (g.whitelist || []).forEach((w) => {
        const tr = document.createElement("tr");
        tr.innerHTML =
          `<td><code>${w.discordId}</code></td>` +
          `<td>${w.hwid ? `<code>${w.hwid}</code>` : '<span style="color:var(--muted);">Awaiting First Run</span>'}</td>` +
          `<td><code>${w.keyCode || "MANUAL"}</code></td>` +
          `<td>${w.banned ? '<span class="badge badge-warn">Banned</span>' : '<span class="badge badge-ok">Active</span>'}</td>` +
          `<td><div class="row-actions">` +
          `<button class="btn btn-secondary btn-sm reset-hwid-btn">Reset HWID</button>` +
          `<button class="btn btn-secondary btn-sm ban-btn">${w.banned ? "Unban" : "Ban"}</button>` +
          `<button class="btn btn-danger btn-sm del-wl-btn">Remove</button>` +
          `</div></td>`;
        tr.querySelector(".reset-hwid-btn").onclick = async () => {
          await apiRequest(`/api/whitelist/${encodeURIComponent(w.discordId)}/reset-hwid`, "POST", {
            guildId: g.guildId
          });
          showToast("HWID reset; next device will bind");
          await loadDashboard();
        };
        tr.querySelector(".ban-btn").onclick = async () => {
          await apiRequest(`/api/whitelist/${encodeURIComponent(w.discordId)}/toggle-ban`, "POST", {
            guildId: g.guildId
          });
          showToast("Updated ban status");
          await loadDashboard();
        };
        tr.querySelector(".del-wl-btn").onclick = async () => {
          await apiRequest(`/api/whitelist/${encodeURIComponent(w.discordId)}?guildId=${encodeURIComponent(g.guildId)}`, "DELETE");
          showToast("Removed from whitelist");
          await loadDashboard();
        };
        wlBody.appendChild(tr);
      });

      // Plans grid & admin selector
      const plansGrid = document.getElementById("plansGrid");
      const assignPlanSelect = document.getElementById("assignPlanSelect");
      plansGrid.innerHTML = "";
      assignPlanSelect.innerHTML = "";
      const activePlanId = state.userPlan && state.userPlan.plan ? state.userPlan.plan.id : "";
      (state.plans || []).forEach((p) => {
        const card = document.createElement("div");
        card.className = "stat-box";
        card.innerHTML =
          `<div style="display:flex;justify-content:space-between;align-items:center;">` +
          `<strong>${p.name}</strong>` +
          `<span class="badge ${p.id === activePlanId ? "badge-ok" : ""}">${p.id === activePlanId ? "Current" : p.price}</span>` +
          `</div>` +
          `<p style="font-size:12px;color:var(--muted);margin:8px 0;">${p.description || ""}</p>` +
          `<div style="font-size:12px;color:#ddd6fe;">Scripts: <strong>${p.maxScripts}</strong> • Keys/WL: <strong>${p.maxKeys}</strong></div>`;
        if (IS_ADMIN_MODE && !["plan-starter", "plan-pro", "plan-enterprise"].includes(p.id)) {
          const delBtn = document.createElement("button");
          delBtn.className = "btn btn-danger btn-sm";
          delBtn.style.marginTop = "10px";
          delBtn.textContent = "Delete Plan";
          delBtn.onclick = async () => {
            await apiRequest(`/api/plans/${encodeURIComponent(p.id)}`, "DELETE");
            showToast("Plan removed");
            await loadDashboard();
          };
          card.appendChild(delBtn);
        }
        plansGrid.appendChild(card);

        const opt = document.createElement("option");
        opt.value = p.id;
        opt.textContent = `${p.name} (${p.price})`;
        assignPlanSelect.appendChild(opt);
      });

      // Channels & roles for Discord panel
      const chSel = document.getElementById("panelChannelSelect");
      const roleSel = document.getElementById("panelBuyerRoleSelect");
      const channels = (bot && bot.channelsByGuild && bot.channelsByGuild[g.guildId]) || [];
      const roles = (bot && bot.rolesByGuild && bot.rolesByGuild[g.guildId]) || [];
      chSel.innerHTML = channels.length
        ? channels.map((c) => `<option value="${c.id}" ${c.id === g.panelChannelId ? "selected" : ""}>#${c.name}</option>`).join("")
        : `<option value="${g.panelChannelId || ""}">${g.panelChannelId ? `Channel ${g.panelChannelId}` : "Enter Channel ID via Bot"}</option>`;
      roleSel.innerHTML =
        '<option value="">None</option>' +
        roles.map((r) => `<option value="${r.id}" ${r.id === g.buyerRoleId ? "selected" : ""}>@${r.name}</option>`).join("");

      const pd = g.panelDesign || {};
      document.getElementById("panelTitleInput").value = pd.title || "";
      document.getElementById("panelFooterInput").value = pd.footerText || "";
      document.getElementById("panelBannerInput").value = pd.imageUrl || "";
      document.getElementById("panelDescInput").value = pd.description || "";
      document.getElementById("btnRedeemEnabled").checked = Boolean(pd.buttons && pd.buttons.redeemKey && pd.buttons.redeemKey.enabled);
      document.getElementById("btnRedeemLabel").value = (pd.buttons && pd.buttons.redeemKey && pd.buttons.redeemKey.label) || "Redeem Key";
      document.getElementById("btnGetScriptEnabled").checked = Boolean(pd.buttons && pd.buttons.getScript && pd.buttons.getScript.enabled);
      document.getElementById("btnGetScriptLabel").value = (pd.buttons && pd.buttons.getScript && pd.buttons.getScript.label) || "Get Script";
      document.getElementById("btnResetHwidEnabled").checked = Boolean(pd.buttons && pd.buttons.resetHwid && pd.buttons.resetHwid.enabled);
      document.getElementById("btnResetHwidLabel").value = (pd.buttons && pd.buttons.resetHwid && pd.buttons.resetHwid.label) || "Reset HWID";
      document.getElementById("btnCheckIdEnabled").checked = Boolean(pd.buttons && pd.buttons.checkId && pd.buttons.checkId.enabled);
      document.getElementById("btnCheckIdLabel").value = (pd.buttons && pd.buttons.checkId && pd.buttons.checkId.label) || "Check ID";

      // ID access control
      document.getElementById("serverOwnerIdDisplay").value = g.ownerId || "Not set yet";
      const adminsBody = document.getElementById("authorizedAdminsTableBody");
      adminsBody.innerHTML = "";
      if (g.ownerId) {
        const ownerTr = document.createElement("tr");
        ownerTr.innerHTML = `<td><code>${g.ownerId}</code></td><td><span class="badge badge-ok">Server Owner</span></td><td>-</td>`;
        adminsBody.appendChild(ownerTr);
      }
      (g.authorizedAdminIds || []).forEach((aid) => {
        const tr = document.createElement("tr");
        tr.innerHTML =
          `<td><code>${aid}</code></td>` +
          `<td><span class="badge">Authorized Admin</span></td>` +
          `<td><button class="btn btn-danger btn-sm del-aid-btn">Remove</button></td>`;
        tr.querySelector(".del-aid-btn").onclick = async () => {
          await apiRequest(`/api/security/admins/${encodeURIComponent(aid)}?guildId=${encodeURIComponent(g.guildId)}`, "DELETE");
          showToast("Removed authorized Discord ID");
          await loadDashboard();
        };
        adminsBody.appendChild(tr);
      });

      // Logs table
      const logsBody = document.getElementById("logsTableBody");
      logsBody.innerHTML = "";
      (g.logs || []).slice(0, 60).forEach((l) => {
        const tr = document.createElement("tr");
        tr.innerHTML =
          `<td><code>${new Date(l.timestamp).toLocaleTimeString()}</code></td>` +
          `<td><span class="badge">${l.event}</span></td>` +
          `<td>${l.actor}</td>` +
          `<td>${l.details}</td>`;
        logsBody.appendChild(tr);
      });

      renderHeaderAndProfile();
    };

    const loadDashboard = async () => {
      const q = CURRENT_GUILD_ID ? `?guildId=${encodeURIComponent(CURRENT_GUILD_ID)}` : "";
      const data = await apiRequest(`/api/state${q}`);
      CURRENT_GUILD_ID = data.guild.guildId;
      renderAll(data);
    };

    document.addEventListener("DOMContentLoaded", async () => {
      document.querySelectorAll(".nav-btn").forEach((btn) => {
        btn.onclick = () => {
          document.querySelectorAll(".nav-btn").forEach((b) => b.classList.remove("active"));
          document.querySelectorAll(".tab-pane").forEach((p) => p.classList.remove("active"));
          btn.classList.add("active");
          document.getElementById("tab-" + btn.dataset.tab).classList.add("active");
        };
      });

      document.getElementById("toggleAdminModeBtn").onclick = () => {
        const url = new URL(window.location.href);
        if (url.searchParams.get("admin") === "1") {
          url.searchParams.delete("admin");
        } else {
          url.searchParams.set("admin", "1");
        }
        window.location.href = url.toString();
      };

      document.getElementById("copyLoaderBtn").onclick = async () => {
        const text = buildClientLoaderSnippet();
        try {
          await navigator.clipboard.writeText(text);
        } catch (_e) {
          document.getElementById("quickLoaderPreview").select();
          document.execCommand("copy");
        }
        showToast("ARX AUTH loader copied!");
      };

      document.getElementById("guildSelector").onchange = async (e) => {
        CURRENT_GUILD_ID = e.target.value;
        populateScriptForm(null);
        await loadDashboard();
      };

      document.getElementById("existingScriptSelect").onchange = (e) => {
        const found = ((CURRENT_STATE && CURRENT_STATE.guild && CURRENT_STATE.guild.scripts) || []).find(
          (x) => x.id === e.target.value
        );
        populateScriptForm(found || null);
      };

      document.getElementById("clearScriptFormBtn").onclick = () => populateScriptForm(null);

      document.getElementById("scriptFileUpload").onchange = (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = () => {
          document.getElementById("scriptCodeTextarea").value = String(reader.result || "");
          if (!document.getElementById("scriptNameInput").value) {
            document.getElementById("scriptNameInput").value = file.name.replace(/\.(lua|txt)$/i, "");
          }
          showToast("Loaded script file");
        };
        reader.readAsText(file);
      };

      document.getElementById("saveScriptBtn").onclick = async () => {
        try {
          const res = await apiRequest("/api/scripts", "POST", {
            guildId: CURRENT_GUILD_ID,
            id: EDITING_SCRIPT_ID || undefined,
            name: document.getElementById("scriptNameInput").value,
            version: document.getElementById("scriptVersionInput").value,
            keyless: document.getElementById("scriptKeylessCheckbox").checked,
            hwidLock: document.getElementById("scriptHwidLockCheckbox").checked,
            code: document.getElementById("scriptCodeTextarea").value
          });
          EDITING_SCRIPT_ID = (res.script && res.script.id) || "";
          showToast(EDITING_SCRIPT_ID ? "Script saved & updated!" : "Script saved!");
          await loadDashboard();
        } catch (err) {
          showToast(err.message);
        }
      };

      document.getElementById("generateKeysBtn").onclick = async () => {
        try {
          await apiRequest("/api/keys", "POST", {
            guildId: CURRENT_GUILD_ID,
            amount: Number(document.getElementById("keyAmountInput").value || 1),
            code: document.getElementById("keyCustomCodeInput").value
          });
          document.getElementById("keyCustomCodeInput").value = "";
          showToast("License keys generated!");
          await loadDashboard();
        } catch (err) {
          showToast(err.message);
        }
      };

      document.getElementById("addWhitelistBtn").onclick = async () => {
        try {
          await apiRequest("/api/whitelist", "POST", {
            guildId: CURRENT_GUILD_ID,
            discordId: document.getElementById("wlDiscordIdInput").value,
            hwid: document.getElementById("wlHwidInput").value
          });
          document.getElementById("wlDiscordIdInput").value = "";
          document.getElementById("wlHwidInput").value = "";
          showToast("Added to whitelist!");
          await loadDashboard();
        } catch (err) {
          showToast(err.message);
        }
      };

      document.getElementById("createPlanBtn").onclick = async () => {
        try {
          await apiRequest("/api/plans", "POST", {
            admin: IS_ADMIN_MODE,
            name: document.getElementById("planNameInput").value,
            price: document.getElementById("planPriceInput").value,
            maxScripts: Number(document.getElementById("planMaxScriptsInput").value || 5),
            maxKeys: Number(document.getElementById("planMaxKeysInput").value || 100),
            description: document.getElementById("planDescInput").value
          });
          document.getElementById("planNameInput").value = "";
          document.getElementById("planPriceInput").value = "";
          document.getElementById("planDescInput").value = "";
          showToast("Plan created!");
          await loadDashboard();
        } catch (err) {
          showToast(err.message);
        }
      };

      document.getElementById("assignPlanBtn").onclick = async () => {
        try {
          await apiRequest("/api/plans/assign", "POST", {
            admin: IS_ADMIN_MODE,
            userId: document.getElementById("assignPlanUserIdInput").value,
            planId: document.getElementById("assignPlanSelect").value
          });
          showToast("Assigned plan to user ID!");
          await loadDashboard();
        } catch (err) {
          showToast(err.message);
        }
      };

      const collectPanelPayload = () => ({
        guildId: CURRENT_GUILD_ID,
        channelId: document.getElementById("panelChannelSelect").value,
        buyerRoleId: document.getElementById("panelBuyerRoleSelect").value,
        panelDesign: {
          title: document.getElementById("panelTitleInput").value,
          footerText: document.getElementById("panelFooterInput").value,
          imageUrl: document.getElementById("panelBannerInput").value,
          description: document.getElementById("panelDescInput").value,
          buttons: {
            redeemKey: {
              label: document.getElementById("btnRedeemLabel").value,
              enabled: document.getElementById("btnRedeemEnabled").checked
            },
            getScript: {
              label: document.getElementById("btnGetScriptLabel").value,
              enabled: document.getElementById("btnGetScriptEnabled").checked
            },
            resetHwid: {
              label: document.getElementById("btnResetHwidLabel").value,
              enabled: document.getElementById("btnResetHwidEnabled").checked
            },
            checkId: {
              label: document.getElementById("btnCheckIdLabel").value,
              enabled: document.getElementById("btnCheckIdEnabled").checked
            }
          }
        }
      });

      document.getElementById("savePanelDesignBtn").onclick = async () => {
        try {
          await apiRequest("/api/panel/design", "POST", collectPanelPayload());
          showToast("Panel design saved!");
          await loadDashboard();
        } catch (err) {
          showToast(err.message);
        }
      };

      document.getElementById("sendPanelToDiscordBtn").onclick = async () => {
        try {
          await apiRequest("/api/panel/send", "POST", collectPanelPayload());
          showToast("Discord panel published!");
          await loadDashboard();
        } catch (err) {
          showToast(err.message);
        }
      };

      document.getElementById("addAuthorizedAdminBtn").onclick = async () => {
        try {
          await apiRequest("/api/security/admins", "POST", {
            guildId: CURRENT_GUILD_ID,
            adminId: document.getElementById("newAdminDiscordIdInput").value
          });
          document.getElementById("newAdminDiscordIdInput").value = "";
          showToast("Authorized Discord ID added!");
          await loadDashboard();
        } catch (err) {
          showToast(err.message);
        }
      };

      try {
        await loadDashboard();
      } catch (err) {
        showToast(err.message);
      }
    });
  </script>
</body>
</html>`;
};

// ============================================================================
// HTTP SERVER & REST API ROUTES
// ============================================================================
const sendJson = (res, statusCode, payload) => {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body)
  });
  res.end(body);
};

const sendHtml = (res, statusCode, html) => {
  res.writeHead(statusCode, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html)
  });
  res.end(html);
};

const sendLuaText = (res, statusCode, luaCode) => {
  const body = String(luaCode || "");
  res.writeHead(statusCode, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": Buffer.byteLength(body)
  });
  res.end(body);
};

const readJsonBody = (req) =>
  new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 5 * 1024 * 1024) {
        reject(new Error("Payload too large"));
        req.destroy();
      }
    });
    req.on("end", () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (_err) {
        reject(new Error("Invalid JSON payload"));
      }
    });
    req.on("error", (err) => reject(err));
  });

const resolveRequestGuildId = (req, reqUrl, body = {}, sessionUser = null) => {
  const fromQuery = sanitizeSnowflakeId(reqUrl.searchParams.get("guildId"));
  if (fromQuery) return fromQuery;
  const fromBody = sanitizeSnowflakeId(body && body.guildId);
  if (fromBody) return fromBody;
  const fromHeader = sanitizeSnowflakeId(req.headers["x-guild-id"]);
  if (fromHeader) return fromHeader;
  if (BOT_RUNTIME.guilds.length > 0) {
    const firstAllowed = BOT_RUNTIME.guilds.find((g) =>
      isUserAuthorizedForGuild(sessionUser, getOrCreateGuildState(g.id, g.name))
    );
    if (firstAllowed) return firstAllowed.id;
  }
  const existingKeys = Object.keys(APP_STATE.guilds);
  if (existingKeys.length > 0) return existingKeys[0];
  return "default";
};

const server = http.createServer(async (req, res) => {
  try {
    const method = req.method || "GET";
    const reqUrl = new URL(req.url || "/", `http://${req.headers.host || `localhost:${PORT}`}`);
    const pathname = reqUrl.pathname;
    const sessionUser = getSessionUser(req);
    const isAdminMode =
      reqUrl.searchParams.get("admin") === "1" ||
      Boolean(sessionUser && APP_STATE.adminUsers.includes(sanitizeSnowflakeId(sessionUser.id)));

    // Discord OAuth2 Login & Callback
    if (method === "GET" && pathname === "/auth/discord") {
      if (!DISCORD_CLIENT_ID) {
        return sendHtml(res, 400, "<h3>DISCORD_CLIENT_ID is not set.</h3>");
      }
      const redirectUri = encodeURIComponent(`${reqUrl.origin}/auth/discord/callback`);
      const authUrl = `https://discord.com/api/oauth2/authorize?client_id=${encodeURIComponent(
        DISCORD_CLIENT_ID
      )}&redirect_uri=${redirectUri}&response_type=code&scope=identify%20guilds`;
      res.writeHead(302, { Location: authUrl });
      return res.end();
    }

    if (method === "GET" && pathname === "/auth/discord/callback") {
      const code = reqUrl.searchParams.get("code");
      if (!code || !DISCORD_CLIENT_ID || !DISCORD_CLIENT_SECRET) {
        return sendHtml(res, 400, "<h3>OAuth configuration or code missing.</h3>");
      }
      const params = new URLSearchParams({
        client_id: DISCORD_CLIENT_ID,
        client_secret: DISCORD_CLIENT_SECRET,
        grant_type: "authorization_code",
        code,
        redirect_uri: `${reqUrl.origin}/auth/discord/callback`
      });
      const tokenRes = await new Promise((resolve, reject) => {
        const bodyStr = params.toString();
        const r = https.request(
          {
            hostname: "discord.com",
            path: "/api/v10/oauth2/token",
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              "Content-Length": Buffer.byteLength(bodyStr)
            }
          },
          (resp) => {
            let txt = "";
            resp.on("data", (d) => (txt += d));
            resp.on("end", () => {
              try {
                resolve(JSON.parse(txt));
              } catch (_e) {
                reject(new Error("Invalid OAuth token response"));
              }
            });
          }
        );
        r.on("error", reject);
        r.write(bodyStr);
        r.end();
      });

      if (!tokenRes || !tokenRes.access_token) {
        return sendHtml(res, 401, "<h3>Discord OAuth token exchange failed.</h3>");
      }

      const meRes = await httpRequestJson("GET", "https://discord.com/api/v10/users/@me", {
        Authorization: `Bearer ${tokenRes.access_token}`
      });
      let userGuilds = [];
      try {
        const gRes = await httpRequestJson("GET", "https://discord.com/api/v10/users/@me/guilds", {
          Authorization: `Bearer ${tokenRes.access_token}`
        });
        if (Array.isArray(gRes.data)) {
          userGuilds = gRes.data.map((g) => ({ id: String(g.id), name: String(g.name || g.id) }));
        }
      } catch (_gErr) {}

      const signedCookie = createSessionForUser({
        id: sanitizeSnowflakeId(meRes.data && meRes.data.id),
        username: sanitizeText(meRes.data && meRes.data.username, "User"),
        global_name: sanitizeText(meRes.data && meRes.data.global_name, ""),
        guilds: userGuilds
      });
      res.writeHead(302, {
        "Set-Cookie": `arx_session=${encodeURIComponent(signedCookie)}; HttpOnly; Path=/; SameSite=Lax`,
        Location: "/"
      });
      return res.end();
    }

    if (method === "GET" && pathname === "/auth/logout") {
      const cookies = parseCookies(req);
      const tok = verifySignedToken(cookies.arx_session || "");
      if (tok && APP_STATE.sessions[tok]) {
        delete APP_STATE.sessions[tok];
        saveAppState();
      }
      res.writeHead(302, {
        "Set-Cookie": "arx_session=; HttpOnly; Path=/; Max-Age=0",
        Location: "/"
      });
      return res.end();
    }

    // Main Dashboard HTML
    if (method === "GET" && pathname === "/") {
      return sendHtml(res, 200, renderDashboardHtml(sessionUser, isAdminMode));
    }

    // Roblox Loader Endpoint with Strict Discord ID & First-Device HWID Lock
    if (method === "GET" && pathname.startsWith("/api/loader/")) {
      const guildIdParam = sanitizeSnowflakeId(pathname.slice("/api/loader/".length)) || "default";
      const guildState = getOrCreateGuildState(guildIdParam);
      const uid = sanitizeSnowflakeId(reqUrl.searchParams.get("uid"));
      const incomingHwid = sanitizeHwid(reqUrl.searchParams.get("hwid"));
      const keyParam = sanitizeText(reqUrl.searchParams.get("key") || "", "").toUpperCase();
      const requestedScriptId = sanitizeText(reqUrl.searchParams.get("scriptId") || "", "");

      const luaReject = (msg) =>
        sendLuaText(
          res,
          200,
          `game.Players.LocalPlayer:Kick("[ARX AUTH] ${escapeLuaString(msg)}")`
        );

      const matchedKey = keyParam
        ? guildState.keys.find((k) => k.code.toUpperCase() === keyParam)
        : null;
      const wlEntry = uid
        ? guildState.whitelist.find((w) => w.discordId === uid)
        : matchedKey && matchedKey.redeemedBy
          ? guildState.whitelist.find((w) => w.discordId === matchedKey.redeemedBy)
          : null;

      const targetScript =
        (requestedScriptId && guildState.scripts.find((s) => s.id === requestedScriptId)) ||
        guildState.scripts.find((s) => !s.keyless) ||
        guildState.scripts[0] ||
        null;
      if (!targetScript) {
        return luaReject("No script configured on this ARX AUTH server.");
      }

      if (!targetScript.keyless) {
        if (!uid && !matchedKey) {
          return luaReject("Discord ID or license key is required.");
        }
        if (uid && wlEntry && wlEntry.discordId !== uid) {
          return luaReject("Discord ID mismatch.");
        }
        if (matchedKey && matchedKey.redeemedBy && uid && matchedKey.redeemedBy !== uid) {
          return luaReject("Key is bound to another Discord ID.");
        }
        if (!wlEntry && !matchedKey) {
          return luaReject("License not whitelisted.");
        }
        if (wlEntry && wlEntry.banned) {
          return luaReject("License is banned.");
        }

        // First-device HWID lock enforcement
        if (targetScript.hwidLock !== false && wlEntry && incomingHwid) {
          if (!wlEntry.hwid) {
            wlEntry.hwid = incomingHwid;
            wlEntry.updatedAt = new Date().toISOString();
            appendGuildLog(
              guildState,
              "HWID_BOUND_FIRST_DEVICE",
              wlEntry.discordName || wlEntry.discordId,
              `Locked first device HWID: ${incomingHwid}`
            );
            saveAppState();
          } else if (wlEntry.hwid !== incomingHwid) {
            appendGuildLog(
              guildState,
              "HWID_BLOCKED",
              wlEntry.discordName || wlEntry.discordId,
              `Blocked device ${incomingHwid} (bound to ${wlEntry.hwid})`
            );
            saveAppState();
            return luaReject("HWID locked to first device. Reset HWID in Discord to switch devices.");
          }
        }
      }

      const wrapped = wrapProtectedPayloadLua(
        targetScript,
        uid || (wlEntry && wlEntry.discordId) || "",
        incomingHwid
      );
      appendGuildLog(
        guildState,
        "SCRIPT_EXECUTED",
        uid || "KEYLESS_USER",
        `Loaded ${targetScript.name} (HWID: ${incomingHwid || "N/A"})`
      );
      saveAppState();
      return sendLuaText(res, 200, wrapped);
    }

    // Dashboard State API
    if (method === "GET" && pathname === "/api/state") {
      const targetGuildId = resolveRequestGuildId(req, reqUrl, {}, sessionUser);
      const guildState = getOrCreateGuildState(targetGuildId);

      const guildMap = new Map();
      BOT_RUNTIME.guilds.forEach((g) => {
        const gs = getOrCreateGuildState(g.id, g.name);
        if (!sessionUser || isUserAuthorizedForGuild(sessionUser, gs)) {
          guildMap.set(g.id, { id: g.id, name: g.name });
        }
      });
      Object.values(APP_STATE.guilds).forEach((g) => {
        if (!guildMap.has(g.guildId) && (!sessionUser || isUserAuthorizedForGuild(sessionUser, g))) {
          guildMap.set(g.guildId, { id: g.guildId, name: g.guildName || g.guildId });
        }
      });
      if (guildMap.size === 0) {
        guildMap.set("default", { id: "default", name: "ARX Main Server" });
      }

      const activeUid = (sessionUser && sessionUser.id) || guildState.ownerId || "";
      return sendJson(res, 200, {
        ok: true,
        guild: guildState,
        guilds: Array.from(guildMap.values()),
        plans: APP_STATE.plans,
        userPlan: getUserPlan(activeUid),
        bot: {
          connected: BOT_RUNTIME.connected,
          user: BOT_RUNTIME.user,
          channelsByGuild: BOT_RUNTIME.channelsByGuild,
          rolesByGuild: BOT_RUNTIME.rolesByGuild,
          lastError: BOT_RUNTIME.lastError
        }
      });
    }

    // Create / Update Script
    if (method === "POST" && pathname === "/api/scripts") {
      const body = await readJsonBody(req);
      const targetGuildId = resolveRequestGuildId(req, reqUrl, body, sessionUser);
      const guildState = getOrCreateGuildState(targetGuildId);
      if (!isUserAuthorizedForGuild(sessionUser, guildState)) {
        return sendJson(res, 403, { ok: false, error: "ID Check Failed: Unauthorized for this server." });
      }

      const name = sanitizeText(body.name, "");
      const version = sanitizeText(body.version, "1.0.0");
      const code = String(body.code || "");
      const keyless = Boolean(body.keyless);
      const hwidLock = body.hwidLock !== false;
      if (!name || !code.trim()) {
        return sendJson(res, 400, { ok: false, error: "Script name and Lua code are required." });
      }

      const existingId = sanitizeText(body.id || "", "");
      const existingIdx = existingId ? guildState.scripts.findIndex((s) => s.id === existingId) : -1;

      if (existingIdx > -1) {
        const updated = {
          ...guildState.scripts[existingIdx],
          name,
          version,
          code,
          keyless,
          hwidLock,
          updatedAt: new Date().toISOString()
        };
        guildState.scripts[existingIdx] = updated;
        appendGuildLog(
          guildState,
          "SCRIPT_UPDATED",
          (sessionUser && sessionUser.username) || "Admin",
          `Updated ${name} (v${version})`
        );
        saveAppState();
        return sendJson(res, 200, { ok: true, script: updated });
      }

      const created = {
        id: generateId("scr"),
        name,
        version,
        code,
        keyless,
        hwidLock,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
      };
      guildState.scripts.unshift(created);
      appendGuildLog(
        guildState,
        "SCRIPT_CREATED",
        (sessionUser && sessionUser.username) || "Admin",
        `Created ${name} (v${version})`
      );
      saveAppState();
      return sendJson(res, 200, { ok: true, script: created });
    }

    if (method === "DELETE" && pathname.startsWith("/api/scripts/")) {
      const scriptId = decodeURIComponent(pathname.slice("/api/scripts/".length));
      const targetGuildId = resolveRequestGuildId(req, reqUrl, {}, sessionUser);
      const guildState = getOrCreateGuildState(targetGuildId);
      if (!isUserAuthorizedForGuild(sessionUser, guildState)) {
        return sendJson(res, 403, { ok: false, error: "ID Check Failed: Unauthorized for this server." });
      }
      guildState.scripts = guildState.scripts.filter((s) => s.id !== scriptId);
      appendGuildLog(
        guildState,
        "SCRIPT_DELETED",
        (sessionUser && sessionUser.username) || "Admin",
        `Deleted script ${scriptId}`
      );
      saveAppState();
      return sendJson(res, 200, { ok: true });
    }

    // License Keys API
    if (method === "POST" && pathname === "/api/keys") {
      const body = await readJsonBody(req);
      const targetGuildId = resolveRequestGuildId(req, reqUrl, body, sessionUser);
      const guildState = getOrCreateGuildState(targetGuildId);
      if (!isUserAuthorizedForGuild(sessionUser, guildState)) {
        return sendJson(res, 403, { ok: false, error: "ID Check Failed: Unauthorized for this server." });
      }
      const amount = Math.min(100, Math.max(1, Number(body.amount || 1)));
      const customCode = sanitizeText(String(body.code || ""), "").toUpperCase();
      const createdKeys = [];
      for (let i = 0; i < amount; i++) {
        const code = i === 0 && customCode ? customCode : generateRandomKeyCode();
        const keyEntry = {
          code,
          redeemedBy: "",
          redeemedName: "",
          redeemedAt: "",
          createdAt: new Date().toISOString()
        };
        guildState.keys.unshift(keyEntry);
        createdKeys.push(keyEntry);
      }
      appendGuildLog(
        guildState,
        "KEYS_GENERATED",
        (sessionUser && sessionUser.username) || "Admin",
        `Generated ${createdKeys.length} key(s)`
      );
      saveAppState();
      return sendJson(res, 200, { ok: true, keys: createdKeys });
    }

    if (method === "DELETE" && pathname.startsWith("/api/keys/")) {
      const keyCode = decodeURIComponent(pathname.slice("/api/keys/".length)).toUpperCase();
      const targetGuildId = resolveRequestGuildId(req, reqUrl, {}, sessionUser);
      const guildState = getOrCreateGuildState(targetGuildId);
      if (!isUserAuthorizedForGuild(sessionUser, guildState)) {
        return sendJson(res, 403, { ok: false, error: "ID Check Failed: Unauthorized for this server." });
      }
      guildState.keys = guildState.keys.filter((k) => k.code.toUpperCase() !== keyCode);
      appendGuildLog(guildState, "KEY_DELETED", (sessionUser && sessionUser.username) || "Admin", `Deleted key ${keyCode}`);
      saveAppState();
      return sendJson(res, 200, { ok: true });
    }

    // Whitelist & HWID API
    if (method === "POST" && pathname === "/api/whitelist") {
      const body = await readJsonBody(req);
      const targetGuildId = resolveRequestGuildId(req, reqUrl, body, sessionUser);
      const guildState = getOrCreateGuildState(targetGuildId);
      if (!isUserAuthorizedForGuild(sessionUser, guildState)) {
        return sendJson(res, 403, { ok: false, error: "ID Check Failed: Unauthorized for this server." });
      }
      const discordId = sanitizeSnowflakeId(body.discordId);
      if (!discordId) {
        return sendJson(res, 400, { ok: false, error: "Valid 17-20 digit Discord User ID is required." });
      }
      const hwid = sanitizeHwid(body.hwid || "");
      let entry = guildState.whitelist.find((w) => w.discordId === discordId);
      if (!entry) {
        entry = {
          id: generateId("wl"),
          discordId,
          discordName: discordId,
          keyCode: "MANUAL-WL",
          hwid,
          banned: false,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };
        guildState.whitelist.unshift(entry);
      } else {
        if (hwid) entry.hwid = hwid;
        entry.updatedAt = new Date().toISOString();
      }
      appendGuildLog(
        guildState,
        "WHITELIST_ADDED",
        (sessionUser && sessionUser.username) || "Admin",
        `Whitelisted ID ${discordId}`
      );
      saveAppState();
      return sendJson(res, 200, { ok: true, entry });
    }

    if (method === "POST" && pathname.startsWith("/api/whitelist/") && pathname.endsWith("/reset-hwid")) {
      const userId = sanitizeSnowflakeId(
        decodeURIComponent(pathname.slice("/api/whitelist/".length, -"/reset-hwid".length))
      );
      const body = await readJsonBody(req);
      const targetGuildId = resolveRequestGuildId(req, reqUrl, body, sessionUser);
      const guildState = getOrCreateGuildState(targetGuildId);
      if (!isUserAuthorizedForGuild(sessionUser, guildState)) {
        return sendJson(res, 403, { ok: false, error: "ID Check Failed: Unauthorized for this server." });
      }
      const entry = guildState.whitelist.find((w) => w.discordId === userId);
      if (!entry) {
        return sendJson(res, 404, { ok: false, error: "Whitelist entry not found." });
      }
      entry.hwid = "";
      entry.updatedAt = new Date().toISOString();
      appendGuildLog(guildState, "HWID_RESET_ADMIN", (sessionUser && sessionUser.username) || "Admin", `Reset HWID for ${userId}`);
      saveAppState();
      return sendJson(res, 200, { ok: true });
    }

    if (method === "POST" && pathname.startsWith("/api/whitelist/") && pathname.endsWith("/toggle-ban")) {
      const userId = sanitizeSnowflakeId(
        decodeURIComponent(pathname.slice("/api/whitelist/".length, -"/toggle-ban".length))
      );
      const body = await readJsonBody(req);
      const targetGuildId = resolveRequestGuildId(req, reqUrl, body, sessionUser);
      const guildState = getOrCreateGuildState(targetGuildId);
      if (!isUserAuthorizedForGuild(sessionUser, guildState)) {
        return sendJson(res, 403, { ok: false, error: "ID Check Failed: Unauthorized for this server." });
      }
      const entry = guildState.whitelist.find((w) => w.discordId === userId);
      if (!entry) {
        return sendJson(res, 404, { ok: false, error: "Whitelist entry not found." });
      }
      entry.banned = !entry.banned;
      entry.updatedAt = new Date().toISOString();
      appendGuildLog(
        guildState,
        entry.banned ? "USER_BANNED" : "USER_UNBANNED",
        (sessionUser && sessionUser.username) || "Admin",
        `ID ${userId}`
      );
      saveAppState();
      return sendJson(res, 200, { ok: true });
    }

    if (method === "DELETE" && pathname.startsWith("/api/whitelist/")) {
      const userId = sanitizeSnowflakeId(decodeURIComponent(pathname.slice("/api/whitelist/".length)));
      const targetGuildId = resolveRequestGuildId(req, reqUrl, {}, sessionUser);
      const guildState = getOrCreateGuildState(targetGuildId);
      if (!isUserAuthorizedForGuild(sessionUser, guildState)) {
        return sendJson(res, 403, { ok: false, error: "ID Check Failed: Unauthorized for this server." });
      }
      guildState.whitelist = guildState.whitelist.filter((w) => w.discordId !== userId);
      appendGuildLog(
        guildState,
        "WHITELIST_REMOVED",
        (sessionUser && sessionUser.username) || "Admin",
        `Removed ID ${userId}`
      );
      saveAppState();
      return sendJson(res, 200, { ok: true });
    }

    // Plans & Admin Plan Manager (?admin=1)
    if (method === "POST" && pathname === "/api/plans") {
      const body = await readJsonBody(req);
      if (!isAdminMode && body.admin !== true) {
        return sendJson(res, 403, { ok: false, error: "Enable ?admin=1 to manage plans." });
      }
      const name = sanitizeText(body.name, "");
      const price = sanitizeText(body.price, "$9.99 / mo");
      if (!name) {
        return sendJson(res, 400, { ok: false, error: "Plan name is required." });
      }
      const newPlan = {
        id: generateId("plan"),
        name,
        price,
        maxScripts: Math.max(1, Number(body.maxScripts || 10)),
        maxKeys: Math.max(1, Number(body.maxKeys || 250)),
        maxWhitelist: Math.max(1, Number(body.maxKeys || 250)),
        hwidLock: true,
        keylessAllowed: true,
        description: sanitizeText(body.description, "Custom ARX AUTH license plan.")
      };
      APP_STATE.plans.push(newPlan);
      saveAppState();
      return sendJson(res, 200, { ok: true, plan: newPlan });
    }

    if (method === "DELETE" && pathname.startsWith("/api/plans/")) {
      if (!isAdminMode) {
        return sendJson(res, 403, { ok: false, error: "Enable ?admin=1 to delete plans." });
      }
      const planId = decodeURIComponent(pathname.slice("/api/plans/".length));
      APP_STATE.plans = APP_STATE.plans.filter((p) => p.id !== planId);
      saveAppState();
      return sendJson(res, 200, { ok: true });
    }

    if (method === "POST" && pathname === "/api/plans/assign") {
      const body = await readJsonBody(req);
      if (!isAdminMode && body.admin !== true) {
        return sendJson(res, 403, { ok: false, error: "Enable ?admin=1 to assign plans." });
      }
      const uid = sanitizeSnowflakeId(body.userId);
      const planId = sanitizeText(body.planId, "");
      if (!uid || !APP_STATE.plans.some((p) => p.id === planId)) {
        return sendJson(res, 400, { ok: false, error: "Valid Discord User ID and Plan ID are required." });
      }
      APP_STATE.userPlans[uid] = {
        planId,
        assignedAt: new Date().toISOString(),
        expiresAt: "Lifetime / Active"
      };
      saveAppState();
      return sendJson(res, 200, { ok: true });
    }

    // Discord Panel Design & Send
    if (method === "POST" && pathname === "/api/panel/design") {
      const body = await readJsonBody(req);
      const targetGuildId = resolveRequestGuildId(req, reqUrl, body, sessionUser);
      const guildState = getOrCreateGuildState(targetGuildId);
      if (!isUserAuthorizedForGuild(sessionUser, guildState)) {
        return sendJson(res, 403, { ok: false, error: "ID Check Failed: Unauthorized for this server." });
      }
      guildState.panelDesign = normalizePanelDesign(body.panelDesign || body);
      if (body.channelId) guildState.panelChannelId = sanitizeSnowflakeId(body.channelId);
      if (body.buyerRoleId !== undefined) guildState.buyerRoleId = sanitizeSnowflakeId(body.buyerRoleId);
      appendGuildLog(
        guildState,
        "PANEL_DESIGN_SAVED",
        (sessionUser && sessionUser.username) || "Admin",
        "Updated panel embed & buttons"
      );
      saveAppState();
      return sendJson(res, 200, { ok: true });
    }

    if (method === "POST" && pathname === "/api/panel/send") {
      const body = await readJsonBody(req);
      const targetGuildId = resolveRequestGuildId(req, reqUrl, body, sessionUser);
      const guildState = getOrCreateGuildState(targetGuildId);
      if (!isUserAuthorizedForGuild(sessionUser, guildState)) {
        return sendJson(res, 403, { ok: false, error: "ID Check Failed: Unauthorized for this server." });
      }
      guildState.panelDesign = normalizePanelDesign(body.panelDesign || body);
      if (body.buyerRoleId !== undefined) guildState.buyerRoleId = sanitizeSnowflakeId(body.buyerRoleId);
      const chId = sanitizeSnowflakeId(body.channelId || guildState.panelChannelId);
      await sendDiscordPanelMessage(guildState, chId);
      appendGuildLog(
        guildState,
        "PANEL_PUBLISHED",
        (sessionUser && sessionUser.username) || "Admin",
        `Published panel to #${chId}`
      );
      saveAppState();
      return sendJson(res, 200, { ok: true });
    }

    // ID Access Control API
    if (method === "POST" && pathname === "/api/security/admins") {
      const body = await readJsonBody(req);
      const targetGuildId = resolveRequestGuildId(req, reqUrl, body, sessionUser);
      const guildState = getOrCreateGuildState(targetGuildId);
      if (!isUserAuthorizedForGuild(sessionUser, guildState)) {
        return sendJson(res, 403, { ok: false, error: "ID Check Failed: Unauthorized for this server." });
      }
      const adminId = sanitizeSnowflakeId(body.adminId);
      if (!adminId) {
        return sendJson(res, 400, { ok: false, error: "Valid 17-20 digit Discord User ID is required." });
      }
      if (!guildState.ownerId && sessionUser && sessionUser.id) {
        guildState.ownerId = sanitizeSnowflakeId(sessionUser.id);
      }
      if (!guildState.authorizedAdminIds.includes(adminId)) {
        guildState.authorizedAdminIds.push(adminId);
      }
      appendGuildLog(
        guildState,
        "ADMIN_ID_ADDED",
        (sessionUser && sessionUser.username) || "Admin",
        `Authorized ID ${adminId}`
      );
      saveAppState();
      return sendJson(res, 200, { ok: true });
    }

    if (method === "DELETE" && pathname.startsWith("/api/security/admins/")) {
      const adminId = sanitizeSnowflakeId(decodeURIComponent(pathname.slice("/api/security/admins/".length)));
      const targetGuildId = resolveRequestGuildId(req, reqUrl, {}, sessionUser);
      const guildState = getOrCreateGuildState(targetGuildId);
      if (!isUserAuthorizedForGuild(sessionUser, guildState)) {
        return sendJson(res, 403, { ok: false, error: "ID Check Failed: Unauthorized for this server." });
      }
      guildState.authorizedAdminIds = guildState.authorizedAdminIds.filter((id) => id !== adminId);
      appendGuildLog(
        guildState,
        "ADMIN_ID_REMOVED",
        (sessionUser && sessionUser.username) || "Admin",
        `Removed ID ${adminId}`
      );
      saveAppState();
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { ok: false, error: "Not found" });
  } catch (err) {
    console.error("[ARX AUTH] Request error:", err.message);
    return sendJson(res, 500, { ok: false, error: err.message || "Internal server error" });
  }
});

// ============================================================================
// STARTUP
// ============================================================================
loadAppState();
server.listen(PORT, () => {
  console.log(`[ARX AUTH] Running on port ${PORT}`);
  startDiscordGateway();
});
