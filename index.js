const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFileSync } = require("child_process");

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.join(__dirname, "data");
const STATE_FILE = path.join(DATA_DIR, "arx_auth_state.json");
const BACKUP_STATE_FILE = path.join(DATA_DIR, "arx_auth_state.backup.json");

const sanitizeText = (val, fallback = "") => {
  if (typeof val !== "string") return fallback;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : fallback;
};

const sanitizeSnowflakeId = (val) => {
  const s = String(val || "").trim();
  return /^\d{16,22}$/.test(s) ? s : "";
};

const PLAN_CONFIGS = {
  free: { id: "free", name: "Free", maxKeys: 15, maxScripts: 1, maxGuilds: 1 },
  starter: { id: "starter", name: "Starter", maxKeys: 100, maxScripts: 3, maxGuilds: 2 },
  premium_1: { id: "premium_1", name: "Pro", maxKeys: 500, maxScripts: 10, maxGuilds: 5 },
  enterprise: { id: "enterprise", name: "Enterprise", maxKeys: 99999, maxScripts: 999, maxGuilds: 99 }
};

const normalizePlanId = (planId) => {
  const clean = String(planId || "").trim().toLowerCase();
  return PLAN_CONFIGS[clean] ? clean : "free";
};

const DEFAULT_PANEL_DESIGN = {
  title: "ARX AUTH • License & Script Panel",
  description:
    "Use the buttons below to redeem your license key, reset your HWID, or retrieve your protected script.",
  color: 9109759,
  footerText: "ARX AUTH • Premium Security System",
  imageUrl: "",
  buttons: [
    { id: "redeem", label: "Redeem Key", emoji: "🔑", style: 3 },
    { id: "reset_hwid", label: "Reset HWID", emoji: "🔄", style: 1 },
    { id: "get_script", label: "Get Script", emoji: "📜", style: 2 },
    { id: "status", label: "My License", emoji: "📊", style: 2 }
  ]
};

const createEmptyGuildData = (guildId = "", guildName = "Primary Server") => ({
  guildId,
  guildName,
  panelDesign: JSON.parse(JSON.stringify(DEFAULT_PANEL_DESIGN)),
  panelChannelId: "",
  panelMessageId: "",
  buyerRoleId: "",
  scripts: [],
  keys: [],
  whitelist: [],
  logs: []
});

const ensureDataDir = () => {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
};

const loadInitialAppState = () => {
  ensureDataDir();
  const defaultGuildId = sanitizeSnowflakeId(process.env.DEFAULT_GUILD_ID || "");
  const fallbackState = {
    guilds: {},
    apiKeys: [],
    userPlans: {},
    adminUsers: (process.env.ADMIN_DISCORD_IDS || "")
      .split(",")
      .map((s) => sanitizeSnowflakeId(s))
      .filter(Boolean)
  };
  if (defaultGuildId) {
    fallbackState.guilds[defaultGuildId] = createEmptyGuildData(defaultGuildId, "Default Guild");
  }
  for (const filePath of [STATE_FILE, BACKUP_STATE_FILE]) {
    try {
      if (fs.existsSync(filePath)) {
        const raw = fs.readFileSync(filePath, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          return {
            guilds: parsed.guilds && typeof parsed.guilds === "object" ? parsed.guilds : fallbackState.guilds,
            apiKeys: Array.isArray(parsed.apiKeys) ? parsed.apiKeys : [],
            userPlans: parsed.userPlans && typeof parsed.userPlans === "object" ? parsed.userPlans : {},
            adminUsers: Array.isArray(parsed.adminUsers) ? parsed.adminUsers : fallbackState.adminUsers
          };
        }
      }
    } catch (_err) {
      // Ignore corrupt file and check backup
    }
  }
  return fallbackState;
};

let APP_STATE = loadInitialAppState();

const saveAppState = () => {
  try {
    ensureDataDir();
    const serialized = JSON.stringify(APP_STATE, null, 2);
    fs.writeFileSync(STATE_FILE, serialized, "utf8");
    fs.writeFileSync(BACKUP_STATE_FILE, serialized, "utf8");
  } catch (err) {
    console.error("[ARX AUTH] State save error:", err.message);
  }
};

const getOrCreateGuildState = (guildId, guildName = "") => {
  const cleanId = sanitizeSnowflakeId(guildId) || "default";
  if (!APP_STATE.guilds[cleanId]) {
    APP_STATE.guilds[cleanId] = createEmptyGuildData(
      cleanId,
      sanitizeText(guildName, cleanId === "default" ? "Global Workspace" : `Server ${cleanId}`)
    );
    saveAppState();
  } else if (guildName && APP_STATE.guilds[cleanId].guildName !== guildName) {
    APP_STATE.guilds[cleanId].guildName = sanitizeText(guildName, APP_STATE.guilds[cleanId].guildName);
  }
  const g = APP_STATE.guilds[cleanId];
  if (!g.panelDesign) g.panelDesign = JSON.parse(JSON.stringify(DEFAULT_PANEL_DESIGN));
  if (!Array.isArray(g.scripts)) g.scripts = [];
  if (!Array.isArray(g.keys)) g.keys = [];
  if (!Array.isArray(g.whitelist)) g.whitelist = [];
  if (!Array.isArray(g.logs)) g.logs = [];
  return g;
};

const appendGuildLog = (guildState, action, actor, detail) => {
  if (!guildState) return;
  guildState.logs.unshift({
    id: crypto.randomBytes(6).toString("hex"),
    timestamp: new Date().toISOString(),
    action: sanitizeText(action, "EVENT"),
    actor: sanitizeText(actor, "System"),
    detail: sanitizeText(detail, "")
  });
  if (guildState.logs.length > 200) {
    guildState.logs.length = 200;
  }
};

const generateUniqueLicenseKeyCode = () => {
  return `ARX-${crypto.randomBytes(2).toString("hex").toUpperCase()}-${crypto
    .randomBytes(2)
    .toString("hex")
    .toUpperCase()}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
};

const randLuaIdent = (len = 10) => {
  const firstChars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_";
  const allChars = firstChars + "0123456789";
  let out = firstChars[crypto.randomInt(0, firstChars.length)];
  for (let i = 1; i < len; i++) {
    out += allChars[crypto.randomInt(0, allChars.length)];
  }
  return out;
};

const tryPrometheusCliObfuscate = (sourceLuaText, preset = "Strong") => {
  const cliCandidates = [
    path.join(__dirname, "cli.lua"),
    path.join(__dirname, "prometheus", "cli.lua")
  ];
  const cliPath = cliCandidates.find((p) => fs.existsSync(p));
  if (!cliPath) return null;

  const tmpIn = path.join(DATA_DIR, `tmp_in_${crypto.randomBytes(6).toString("hex")}.lua`);
  const tmpOut = path.join(DATA_DIR, `tmp_out_${crypto.randomBytes(6).toString("hex")}.lua`);
  try {
    ensureDataDir();
    fs.writeFileSync(tmpIn, sourceLuaText, "utf8");
    const safePreset = ["Minify", "Weak", "Medium", "Strong"].includes(preset) ? preset : "Strong";
    for (const luaBin of ["luajit", "lua5.1", "lua"]) {
      try {
        execFileSync(luaBin, [cliPath, "--preset", safePreset, "--out", tmpOut, tmpIn], {
          cwd: path.dirname(cliPath),
          timeout: 8000,
          stdio: "ignore"
        });
        if (fs.existsSync(tmpOut)) {
          const result = fs.readFileSync(tmpOut, "utf8");
          if (result && result.trim().length > 0) {
            return result;
          }
        }
      } catch (_binErr) {
        // Try next lua binary
      }
    }
  } catch (_err) {
    // Fallback to built-in ARX VM engine
  } finally {
    try { if (fs.existsSync(tmpIn)) fs.unlinkSync(tmpIn); } catch (_e) {}
    try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch (_e) {}
  }
  return null;
};

const buildProtectedVmLuaPayload = (
  sourceLuaText,
  safeKeyEsc = "",
  reportBaseUrl = "",
  uid = "",
  gid = "",
  options = {}
) => {
  const presetLevel = sanitizeText(options.preset, "Strong");
  const promResult = options.enabled !== false ? tryPrometheusCliObfuscate(sourceLuaText, presetLevel) : null;
  const payloadToWrap = promResult || sourceLuaText;

  const keyBytes = Array.from(crypto.randomBytes(presetLevel === "Maximum" ? 32 : 16));
  const rawBuf = Buffer.from(String(payloadToWrap || ""), "utf8");
  const encodedNums = [];
  const salt = crypto.randomInt(17, 241);

  for (let i = 0; i < rawBuf.length; i++) {
    const k = keyBytes[i % keyBytes.length];
    const xored = rawBuf[i] ^ k ^ ((i + salt) & 0xff);
    encodedNums.push(xored);
  }

  const vEnvGuard = randLuaIdent(11);
  const vLoadFn = randLuaIdent(11);
  const vKeyTbl = randLuaIdent(10);
  const vDataTbl = randLuaIdent(10);
  const vOutTbl = randLuaIdent(10);
  const vIdx = randLuaIdent(9);
  const vByte = randLuaIdent(9);
  const vKByte = randLuaIdent(9);
  const vDecode = randLuaIdent(11);
  const vCompiled = randLuaIdent(11);
  const vCompileErr = randLuaIdent(11);
  const vRunOk = randLuaIdent(10);
  const vRunErr = randLuaIdent(10);
  const vBitXor = randLuaIdent(10);

  const lines = [
    "-- Protected by ARX AUTH Obfuscator (" + presetLevel + ")",
    "do",
    `  local ${vEnvGuard} = function()`,
    "    if type(hookfunction) == 'function' and type(loadstring) == 'function' then",
    "      local okInfo, info = pcall(debug.getinfo, loadstring)",
    "      if okInfo and info and info.what ~= 'C' then return nil end",
    "    end",
    "    return loadstring or load",
    "  end",
    `  local ${vLoadFn} = ${vEnvGuard}()`,
    `  if not ${vLoadFn} then`,
    "    local _lp = game:GetService('Players').LocalPlayer",
    "    if _lp then pcall(function() _lp:Kick('[ARX AUTH] Environment Tampering Detected') end) end",
    "    return",
    "  end",
    `  local function ${vBitXor}(a, b)`,
    "    local res, bitVal = 0, 1",
    "    while a > 0 or b > 0 do",
    "      local aBit, bBit = a % 2, b % 2",
    "      if aBit ~= bBit then res = res + bitVal end",
    "      a = (a - aBit) / 2",
    "      b = (b - bBit) / 2",
    "      bitVal = bitVal * 2",
    "    end",
    "    return res",
    "  end",
    `  local ${vKeyTbl} = {${keyBytes.join(",")}}`,
    `  local ${vDataTbl} = {${encodedNums.join(",")}}`,
    `  local ${vOutTbl} = {}`,
    `  for ${vIdx} = 1, #${vDataTbl} do`,
    `    local ${vKByte} = ${vKeyTbl}[((${vIdx} - 1) % #${vKeyTbl}) + 1]`,
    `    local ${vByte} = ${vBitXor}(${vBitXor}(${vDataTbl}[${vIdx}], ${vKByte}), ((${vIdx} - 1 + ${salt}) % 256))`,
    `    ${vOutTbl}[${vIdx}] = string.char(${vByte})`,
    "  end",
    `  local ${vDecode} = table.concat(${vOutTbl})`,
    `  ${vDataTbl} = nil`,
    `  ${vOutTbl} = nil`,
    `  local ${vCompiled}, ${vCompileErr} = ${vLoadFn}(${vDecode}, "@ARX_AUTH_VM")`,
    `  ${vDecode} = nil`,
    "  if collectgarbage then pcall(collectgarbage, 'collect') end",
    `  if not ${vCompiled} then`,
    `    warn("[ARX AUTH] VM Compile Error: " .. tostring(${vCompileErr}))`,
    "    return",
    "  end",
    `  local ${vRunOk}, ${vRunErr} = pcall(${vCompiled})`,
    `  ${vCompiled} = nil`,
    `  if not ${vRunOk} then`,
    `    warn("[ARX AUTH] Runtime Error: " .. tostring(${vRunErr}))`,
    "  end",
    "end"
  ];

  if (reportBaseUrl && uid && gid) {
    lines.splice(
      2,
      0,
      `  pcall(function() game:HttpGet("${reportBaseUrl}/api/ping?uid=${encodeURIComponent(uid)}&gid=${encodeURIComponent(gid)}&k=${encodeURIComponent(safeKeyEsc)}") end)`
    );
  }

  return lines.join("\n");
};

const runStandaloneObfuscation = (sourceLuaText, preset = "Strong") => {
  const cleanPreset = ["Light", "Strong", "Maximum"].includes(preset) ? preset : "Strong";
  const promPreset = cleanPreset === "Light" ? "Medium" : "Strong";
  const promDirect = tryPrometheusCliObfuscate(sourceLuaText, promPreset);
  if (promDirect) {
    return {
      engine: `Prometheus Lua VM (${promPreset})`,
      code: promDirect
    };
  }
  return {
    engine: `ARX VM Guard (${cleanPreset})`,
    code: buildProtectedVmLuaPayload(
      sourceLuaText,
      "ARX_STANDALONE",
      "",
      "",
      "",
      { enabled: true, preset: cleanPreset }
    )
  };
};

const BOT_RUNTIME = {
  connected: false,
  botUserId: "",
  botUsername: "ARX AUTH",
  sessionId: "",
  sequence: null,
  heartbeatTimer: null,
  ws: null,
  guilds: []
};

const DISCORD_SESSION_COOKIE = "arx_auth_discord_user";

const parseCookies = (cookieHeader = "") => {
  const out = {};
  String(cookieHeader || "")
    .split(";")
    .forEach((part) => {
      const idx = part.indexOf("=");
      if (idx > 0) {
        const k = part.slice(0, idx).trim();
        const v = part.slice(idx + 1).trim();
        out[k] = v;
      }
    });
  return out;
};

const getSessionSecret = () =>
  process.env.SESSION_SECRET || process.env.DISCORD_BOT_TOKEN || "arx-auth-local-session-secret-key";

const encodeSignedSession = (payloadObj) => {
  const json = JSON.stringify(payloadObj);
  const b64 = Buffer.from(json, "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", getSessionSecret()).update(b64).digest("base64url");
  return `${b64}.${sig}`;
};

const decodeSignedSession = (token) => {
  if (!token || typeof token !== "string" || !token.includes(".")) return null;
  const [b64, sig] = token.split(".");
  const expected = crypto.createHmac("sha256", getSessionSecret()).update(b64).digest("base64url");
  if (sig !== expected) return null;
  try {
    return JSON.parse(Buffer.from(b64, "base64url").toString("utf8"));
  } catch (_err) {
    return null;
  }
};

const getSessionDiscordUserFromRequest = (req) => {
  const cookies = parseCookies(req.headers.cookie || "");
  const rawToken = cookies[DISCORD_SESSION_COOKIE];
  const session = decodeSignedSession(rawToken);
  if (!session || !session.id) return null;
  return session;
};

const getPublicBaseUrl = (req) => {
  if (process.env.PUBLIC_BASE_URL) {
    return process.env.PUBLIC_BASE_URL.replace(/\/+$/, "");
  }
  const proto = (req.headers["x-forwarded-proto"] || "https").split(",")[0].trim();
  const host = req.headers["x-forwarded-host"] || req.headers.host || `localhost:${PORT}`;
  return `${proto}://${host}`;
};

const discordApiRequest = (endpointPath, method = "GET", bodyObj = null) => {
  return new Promise((resolve, reject) => {
    const botToken = (process.env.DISCORD_BOT_TOKEN || "").trim();
    if (!botToken) {
      return reject(new Error("DISCORD_BOT_TOKEN is not configured on the server."));
    }
    const fullUrl = new URL(`https://discord.com/api/v10${endpointPath}`);
    const payload = bodyObj ? JSON.stringify(bodyObj) : null;
    const options = {
      hostname: fullUrl.hostname,
      port: 443,
      path: `${fullUrl.pathname}${fullUrl.search}`,
      method,
      headers: {
        Authorization: `Bot ${botToken}`,
        "User-Agent": "ARX-AUTH-Bot (https://arx-auth.onrender.com, 2.0.0)"
      }
    };
    if (payload) {
      options.headers["Content-Type"] = "application/json";
      options.headers["Content-Length"] = Buffer.byteLength(payload);
    }
    const req = https.request(options, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        let parsed = null;
        try {
          parsed = data ? JSON.parse(data) : null;
        } catch (_e) {
          parsed = { raw: data };
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve({ status: res.statusCode, data: parsed });
        } else {
          const msg =
            (parsed && (parsed.message || JSON.stringify(parsed))) ||
            `Discord API HTTP ${res.statusCode}`;
          reject(new Error(msg));
        }
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
};

const discordUserBearerRequest = (endpointPath, accessToken) => {
  return new Promise((resolve, reject) => {
    const fullUrl = new URL(`https://discord.com/api/v10${endpointPath}`);
    const req = https.request(
      {
        hostname: fullUrl.hostname,
        port: 443,
        path: `${fullUrl.pathname}${fullUrl.search}`,
        method: "GET",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "User-Agent": "ARX-AUTH (https://arx-auth.onrender.com, 2.0.0)"
        }
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          try {
            const parsed = JSON.parse(data);
            if (res.statusCode >= 200 && res.statusCode < 300) resolve(parsed);
            else reject(new Error(parsed.message || `Discord OAuth HTTP ${res.statusCode}`));
          } catch (err) {
            reject(err);
          }
        });
      }
    );
    req.on("error", reject);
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
        "ARX AUTH"
      );
      BOT_RUNTIME.connected = true;
    }
  } catch (_err) {
    // Token might not be set yet
  }
};

const syncBotGuildsList = async () => {
  try {
    const res = await discordApiRequest("/users/@me/guilds", "GET");
    if (Array.isArray(res.data)) {
      BOT_RUNTIME.guilds = res.data.map((g) => ({
        id: String(g.id),
        name: sanitizeText(g.name, `Server ${g.id}`),
        icon: g.icon || null
      }));
      for (const g of BOT_RUNTIME.guilds) {
        getOrCreateGuildState(g.id, g.name);
      }
      saveAppState();
    }
  } catch (_err) {
    // Ignore when offline
  }
};

const buildDiscordPanelPayload = (guildState, baseUrl = "") => {
  const design = guildState.panelDesign || DEFAULT_PANEL_DESIGN;
  const buttons = Array.isArray(design.buttons) && design.buttons.length
    ? design.buttons
    : DEFAULT_PANEL_DESIGN.buttons;

  const embed = {
    title: sanitizeText(design.title, DEFAULT_PANEL_DESIGN.title),
    description: sanitizeText(design.description, DEFAULT_PANEL_DESIGN.description),
    color: Number(design.color) || 9109759,
    footer: {
      text: sanitizeText(design.footerText, DEFAULT_PANEL_DESIGN.footerText)
    },
    timestamp: new Date().toISOString()
  };
  if (design.imageUrl && /^https?:\/\//i.test(design.imageUrl)) {
    embed.image = { url: design.imageUrl.trim() };
  }

  const actionButtons = buttons.slice(0, 5).map((btn) => {
    const item = {
      type: 2,
      style: [1, 2, 3, 4].includes(Number(btn.style)) ? Number(btn.style) : 2,
      label: sanitizeText(btn.label, "Action").slice(0, 80),
      custom_id: `arx_panel:${guildState.guildId}:${sanitizeText(btn.id, "status")}`
    };
    if (btn.emoji && String(btn.emoji).trim()) {
      item.emoji = { name: String(btn.emoji).trim() };
    }
    return item;
  });

  if (baseUrl && /^https?:\/\//i.test(baseUrl) && actionButtons.length < 5) {
    actionButtons.push({
      type: 2,
      style: 5,
      label: "Dashboard",
      url: baseUrl
    });
  }

  return {
    embeds: [embed],
    components: [
      {
        type: 1,
        components: actionButtons
      }
    ]
  };
};

const buildUserLoaderSnippet = (guildState, discordUserId, baseUrl, keyCode = "") => {
  const chosen = guildState.scripts[0] || null;
  const scriptName = chosen ? sanitizeText(chosen.name, "ARX Script") : "ARX Script";
  const scriptIdForUrl = chosen ? chosen.id : "default";
  const queryParts = [`uid=${encodeURIComponent(discordUserId)}`, `gid=${encodeURIComponent(guildState.guildId)}`];
  if (keyCode) queryParts.push(`key=${encodeURIComponent(keyCode)}`);
  const loaderUrl = `${baseUrl}/loader/${encodeURIComponent(scriptIdForUrl)}?${queryParts.join("&")}`;

  return [
    `-- ${scriptName} | Protected by ARX AUTH`,
    keyCode ? `getgenv().script_key = "${keyCode}"` : `-- Keyless / Whitelist Mode`,
    `loadstring(game:HttpGet("${loaderUrl}"))()`
  ].join("\n");
};

const assignBuyerRoleIfConfigured = async (guildState, userId) => {
  const roleId = sanitizeSnowflakeId(guildState.buyerRoleId);
  const guildId = sanitizeSnowflakeId(guildState.guildId);
  const uid = sanitizeSnowflakeId(userId);
  if (!roleId || !guildId || !uid) return;
  try {
    await discordApiRequest(`/guilds/${guildId}/members/${uid}/roles/${roleId}`, "PUT");
  } catch (_err) {
    // Ignore missing Manage Roles permission
  }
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

  if (type === 3 && interaction.data && typeof interaction.data.custom_id === "string") {
    const customId = interaction.data.custom_id;
    const parts = customId.split(":");
    const action = parts[2] || parts[1] || "";

    if (action === "redeem") {
      await discordApiRequest(`/interactions/${interaction.id}/${interaction.token}/callback`, "POST", {
        type: 9,
        data: {
          custom_id: `arx_modal_redeem:${guildId}`,
          title: "ARX AUTH • Redeem License Key",
          components: [
            {
              type: 1,
              components: [
                {
                  type: 4,
                  custom_id: "license_key_input",
                  label: "Enter Your License Key",
                  style: 1,
                  min_length: 4,
                  max_length: 80,
                  required: true,
                  placeholder: "ARX-XXXX-XXXX-XXXX"
                }
              ]
            }
          ]
        }
      });
      return;
    }

    if (action === "reset_hwid") {
      const wlEntry = guildState.whitelist.find((w) => w.discordId === userId);
      if (!wlEntry) {
        await replyEphemeral("❌ You do not have an active license in this server. Redeem a key first.");
        return;
      }
      wlEntry.hwid = "";
      wlEntry.hwidResetCount = (Number(wlEntry.hwidResetCount) || 0) + 1;
      wlEntry.lastResetAt = new Date().toISOString();
      appendGuildLog(guildState, "HWID_RESET", username, `User ${userId} reset their HWID via Discord panel.`);
      saveAppState();
      await replyEphemeral("✅ Your **HWID** has been reset! Your next execution will bind your new device automatically.");
      return;
    }

    if (action === "get_script") {
      const wlEntry = guildState.whitelist.find((w) => w.discordId === userId && !w.banned);
      const hasKeylessScript = guildState.scripts.some((s) => s.keyless === true);
      if (!wlEntry && !hasKeylessScript) {
        await replyEphemeral("❌ You are not whitelisted yet. Click **Redeem Key** to activate your access.");
        return;
      }
      const keyCode = wlEntry && wlEntry.keyCode && wlEntry.keyCode !== "MANUAL-WL" ? wlEntry.keyCode : "";
      const loaderCode = buildUserLoaderSnippet(guildState, userId || "guest", baseUrl, keyCode);
      await replyEphemeral(
        `📜 **Your Protected Loader Script:**\n\`\`\`lua\n${loaderCode}\n\`\`\`\n⚠️ *Never share your personal loader URL or key with anyone.*`
      );
      return;
    }

    if (action === "status") {
      const wlEntry = guildState.whitelist.find((w) => w.discordId === userId);
      if (!wlEntry) {
        await replyEphemeral("ℹ️ **Status:** Not Whitelisted. Click **Redeem Key** to activate a license.");
        return;
      }
      const embed = {
        title: "ARX AUTH • License Status",
        color: wlEntry.banned ? 15548997 : 9109759,
        fields: [
          { name: "User", value: `<@${userId}> (${username})`, inline: true },
          { name: "Status", value: wlEntry.banned ? "🚫 Banned" : "✅ Active", inline: true },
          { name: "Key", value: `\`${wlEntry.keyCode || "MANUAL-WL"}\``, inline: true },
          {
            name: "HWID Binding",
            value: wlEntry.hwid ? `🔒 Bound (\`${wlEntry.hwid.slice(0, 12)}...\`)` : "🔓 Unbound (Ready)",
            inline: true
          },
          { name: "Executions", value: String(wlEntry.executions || 0), inline: true }
        ],
        footer: { text: "ARX AUTH • Security Engine" }
      };
      await replyEphemeral(null, [embed]);
      return;
    }
  }

  if (type === 5 && interaction.data && String(interaction.data.custom_id || "").startsWith("arx_modal_redeem")) {
    let submittedKey = "";
    const rows = interaction.data.components || [];
    for (const r of rows) {
      for (const comp of r.components || []) {
        if (comp.custom_id === "license_key_input") {
          submittedKey = sanitizeText(comp.value, "").toUpperCase();
        }
      }
    }

    const keyRecord = guildState.keys.find((k) => k.code.toUpperCase() === submittedKey);
    if (!keyRecord) {
      await replyEphemeral("❌ Invalid license key. Please double-check your code and try again.");
      return;
    }
    if (keyRecord.redeemedBy && keyRecord.redeemedBy !== userId) {
      await replyEphemeral("❌ This license key has already been redeemed by another user.");
      return;
    }

    keyRecord.redeemedBy = userId;
    keyRecord.redeemedByName = username;
    keyRecord.redeemedAt = new Date().toISOString();

    let wlEntry = guildState.whitelist.find((w) => w.discordId === userId);
    if (!wlEntry) {
      wlEntry = {
        id: crypto.randomBytes(6).toString("hex"),
        discordId: userId,
        discordName: username,
        keyCode: keyRecord.code,
        scriptId: keyRecord.scriptId || "",
        hwid: "",
        banned: false,
        executions: 0,
        createdAt: new Date().toISOString()
      };
      guildState.whitelist.push(wlEntry);
    } else {
      wlEntry.keyCode = keyRecord.code;
      wlEntry.discordName = username;
      wlEntry.banned = false;
    }

    await assignBuyerRoleIfConfigured(guildState, userId);
    appendGuildLog(guildState, "KEY_REDEEMED", username, `Redeemed key ${keyRecord.code}`);
    saveAppState();

    const loaderCode = buildUserLoaderSnippet(guildState, userId, baseUrl, keyRecord.code);
    await replyEphemeral(
      `✅ **License Activated!** Welcome to **ARX AUTH**.\n\`\`\`lua\n${loaderCode}\n\`\`\``
    );
  }
};

const connectDiscordGateway = () => {
  const botToken = (process.env.DISCORD_BOT_TOKEN || "").trim();
  if (!botToken) return;

  const WebSocketImpl = global.WebSocket;
  if (!WebSocketImpl) {
    console.warn("[ARX AUTH] Global WebSocket unavailable; using REST-only Discord mode.");
    return;
  }

  try {
    if (BOT_RUNTIME.ws) {
      try { BOT_RUNTIME.ws.close(); } catch (_e) {}
    }
    const ws = new WebSocketImpl("wss://gateway.discord.gg/?v=10&encoding=json");
    BOT_RUNTIME.ws = ws;

    ws.onmessage = async (event) => {
      let packet = null;
      try {
        packet = JSON.parse(typeof event.data === "string" ? event.data : event.data.toString());
      } catch (_e) {
        return;
      }
      if (!packet) return;
      if (packet.s !== null && packet.s !== undefined) {
        BOT_RUNTIME.sequence = packet.s;
      }

      if (packet.op === 10 && packet.d && packet.d.heartbeat_interval) {
        const intervalMs = Number(packet.d.heartbeat_interval);
        if (BOT_RUNTIME.heartbeatTimer) clearInterval(BOT_RUNTIME.heartbeatTimer);
        BOT_RUNTIME.heartbeatTimer = setInterval(() => {
          try {
            ws.send(JSON.stringify({ op: 1, d: BOT_RUNTIME.sequence }));
          } catch (_e) {}
        }, intervalMs);

        ws.send(
          JSON.stringify({
            op: 2,
            d: {
              token: botToken,
              intents: 513,
              properties: {
                os: "linux",
                browser: "arx-auth",
                device: "arx-auth"
              }
            }
          })
        );
      } else if (packet.op === 0) {
        const eventName = packet.t;
        const eventData = packet.d || {};
        if (eventName === "READY") {
          BOT_RUNTIME.connected = true;
          BOT_RUNTIME.sessionId = eventData.session_id || "";
          if (eventData.user && eventData.user.id) {
            BOT_RUNTIME.botUserId = String(eventData.user.id);
            BOT_RUNTIME.botUsername = sanitizeText(
              eventData.user.global_name || eventData.user.username,
              "ARX AUTH"
            );
          }
          await syncBotGuildsList();
        } else if (eventName === "GUILD_CREATE" && eventData.id) {
          getOrCreateGuildState(String(eventData.id), sanitizeText(eventData.name, ""));
          await syncBotGuildsList();
        } else if (eventName === "INTERACTION_CREATE") {
          try {
            await handleDiscordInteraction(eventData);
          } catch (err) {
            console.error("[ARX AUTH] Interaction error:", err.message);
          }
        }
      }
    };

    ws.onclose = () => {
      BOT_RUNTIME.connected = false;
      if (BOT_RUNTIME.heartbeatTimer) clearInterval(BOT_RUNTIME.heartbeatTimer);
      setTimeout(connectDiscordGateway, 8000);
    };

    ws.onerror = () => {
      // Handled by onclose reconnect
    };
  } catch (err) {
    console.error("[ARX AUTH] Gateway init error:", err.message);
  }
};

const readJsonBody = (req) => {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 5 * 1024 * 1024) {
        reject(new Error("Payload too large"));
      }
    });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (_err) {
        reject(new Error("Invalid JSON request body"));
      }
    });
    req.on("error", reject);
  });
};

const sendJson = (res, statusCode, payload, extraHeaders = {}) => {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    ...extraHeaders
  });
  res.end(body);
};

const resolveRequestGuildId = (req, reqUrl, body = {}, sessionUser = null) => {
  const fromQuery = sanitizeSnowflakeId(reqUrl.searchParams.get("guildId") || "");
  if (fromQuery) return fromQuery;
  const fromBody = sanitizeSnowflakeId(body && body.guildId ? body.guildId : "");
  if (fromBody) return fromBody;
  if (sessionUser && Array.isArray(sessionUser.guilds) && sessionUser.guilds.length > 0) {
    const first = sanitizeSnowflakeId(sessionUser.guilds[0].id);
    if (first) return first;
  }
  const existingIds = Object.keys(APP_STATE.guilds || {});
  if (existingIds.length > 0) return existingIds[0];
  return "default";
};

const getUserPlanSummary = (sessionUser) => {
  if (!sessionUser || !sessionUser.id) return PLAN_CONFIGS.enterprise;
  if (APP_STATE.adminUsers.includes(sessionUser.id)) return PLAN_CONFIGS.enterprise;
  const assignedPlanId = APP_STATE.userPlans[sessionUser.id] || "enterprise";
  return PLAN_CONFIGS[normalizePlanId(assignedPlanId)] || PLAN_CONFIGS.enterprise;
};

const renderDashboardHtml = () => {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>ARX AUTH • License & Script Guard</title>
  <style>
    :root {
      --bg: #05030a;
      --surface: #0c0816;
      --surface-2: #140e24;
      --border: rgba(168, 85, 247, 0.24);
      --text: #faf5ff;
      --muted: #b794f4;
      --primary: #9333ea;
      --primary-2: #6b21a8;
      --success: #10b981;
      --danger: #ef4444;
      --warning: #f59e0b;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background:
        radial-gradient(circle at top right, rgba(147, 51, 234, 0.2), transparent 48%),
        radial-gradient(circle at bottom left, rgba(88, 28, 135, 0.16), transparent 52%),
        var(--bg);
      color: var(--text);
      min-height: 100vh;
      display: flex;
    }
    .sidebar {
      width: 265px;
      background: rgba(9, 5, 17, 0.96);
      border-right: 1px solid var(--border);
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
    .brand-box {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 9px 11px;
      border-radius: 14px;
      background: rgba(147, 51, 234, 0.14);
      border: 1px solid rgba(168, 85, 247, 0.36);
      flex: 1;
    }
    .brand-icon {
      width: 38px;
      height: 38px;
      border-radius: 11px;
      background: linear-gradient(135deg, #9333ea, #4c1d95);
      box-shadow: 0 4px 16px rgba(147, 51, 234, 0.45);
      display: grid;
      place-items: center;
      font-weight: 800;
      font-size: 13px;
      letter-spacing: 0.5px;
      flex-shrink: 0;
      color: #fff;
    }
    .brand-title { font-weight: 800; font-size: 14px; letter-spacing: 0.4px; color: #fff; }
    .brand-sub { font-size: 11px; color: var(--muted); }
    .corner-profile-btn {
      width: 38px;
      height: 38px;
      border-radius: 50%;
      border: 1px solid rgba(168, 85, 247, 0.5);
      background: rgba(20, 14, 36, 0.95);
      color: #faf5ff;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      font-size: 14px;
      font-weight: 700;
      overflow: hidden;
      flex-shrink: 0;
    }
    .corner-profile-btn img { width: 100%; height: 100%; object-fit: cover; }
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
    .nav-btn:hover { background: rgba(147, 51, 234, 0.12); color: #fff; }
    .nav-btn.active {
      background: rgba(147, 51, 234, 0.24);
      border-color: rgba(168, 85, 247, 0.48);
      color: #fff;
      box-shadow: 0 2px 14px rgba(147, 51, 234, 0.2);
    }
    .main-area { flex: 1; display: flex; flex-direction: column; min-width: 0; }
    .topbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 14px 22px;
      border-bottom: 1px solid var(--border);
      background: rgba(9, 5, 17, 0.86);
      backdrop-filter: blur(12px);
    }
    .topbar-left { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .topbar-right { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .status-pill {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 6px 12px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      background: rgba(147, 51, 234, 0.14);
      border: 1px solid rgba(168, 85, 247, 0.34);
      color: #e9d5ff;
    }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--success); }
    .dot.offline { background: var(--warning); }
    .content { padding: 22px; max-width: 1260px; width: 100%; margin: 0 auto; display: flex; flex-direction: column; gap: 18px; }
    .tab-pane { display: none; flex-direction: column; gap: 18px; }
    .tab-pane.active { display: flex; }
    .stats-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 14px; }
    .stat-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 16px;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
    }
    .stat-label { font-size: 12px; color: var(--muted); margin-bottom: 6px; }
    .stat-val { font-size: 24px; font-weight: 800; color: #fff; }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 18px;
      display: flex;
      flex-direction: column;
      gap: 14px;
      box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
    }
    .card-title { font-size: 15px; font-weight: 700; color: #f3e8ff; display: flex; align-items: center; justify-content: space-between; gap: 10px; }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px; }
    .field-group { display: flex; flex-direction: column; gap: 6px; }
    label { font-size: 12px; font-weight: 600; color: #d8b4fe; }
    input, select, textarea {
      width: 100%;
      background: var(--surface-2);
      border: 1px solid rgba(168, 85, 247, 0.28);
      color: #faf5ff;
      border-radius: 10px;
      padding: 10px 12px;
      font-size: 13.5px;
      outline: none;
      font-family: inherit;
    }
    input:focus, select:focus, textarea:focus {
      border-color: #a855f7;
      box-shadow: 0 0 0 3px rgba(147, 51, 234, 0.22);
    }
    textarea { min-height: 110px; font-family: "JetBrains Mono", Consolas, monospace; font-size: 12.5px; resize: vertical; }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 8px;
      padding: 10px 16px;
      border-radius: 10px;
      border: 1px solid rgba(168, 85, 247, 0.45);
      background: linear-gradient(135deg, #9333ea, #6b21a8);
      color: #fff;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      transition: 0.15s ease;
      text-decoration: none;
    }
    .btn:hover { filter: brightness(1.12); transform: translateY(-1px); }
    .btn-secondary {
      background: rgba(147, 51, 234, 0.14);
      border-color: rgba(168, 85, 247, 0.34);
      color: #e9d5ff;
    }
    .btn-danger {
      background: rgba(239, 68, 68, 0.16);
      border-color: rgba(239, 68, 68, 0.45);
      color: #fca5a5;
    }
    .btn-sm { padding: 6px 10px; font-size: 12px; border-radius: 8px; }
    .row-actions { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
    .table-wrap { overflow-x: auto; border-radius: 12px; border: 1px solid var(--border); }
    table { width: 100%; border-collapse: collapse; font-size: 13px; }
    th, td { padding: 11px 12px; text-align: left; border-bottom: 1px solid rgba(168, 85, 247, 0.14); }
    th { background: rgba(147, 51, 234, 0.14); color: #e9d5ff; font-weight: 700; font-size: 12px; text-transform: uppercase; letter-spacing: 0.4px; }
    tr:hover td { background: rgba(147, 51, 234, 0.06); }
    .badge {
      display: inline-block;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 700;
      background: rgba(147, 51, 234, 0.22);
      color: #e9d5ff;
      border: 1px solid rgba(168, 85, 247, 0.35);
    }
    .badge.ok { background: rgba(16, 185, 129, 0.18); color: #6ee7b7; border-color: rgba(16, 185, 129, 0.35); }
    .badge.bad { background: rgba(239, 68, 68, 0.18); color: #fca5a5; border-color: rgba(239, 68, 68, 0.35); }
    .preview-box {
      background: #110a1f;
      border-left: 4px solid #9333ea;
      border-radius: 10px;
      padding: 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .switch-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      background: var(--surface-2);
      border: 1px solid rgba(168, 85, 247, 0.25);
      padding: 10px 14px;
      border-radius: 10px;
    }
    .switch-row input[type="checkbox"] { width: 18px; height: 18px; accent-color: #9333ea; cursor: pointer; }
    .account-popover {
      position: fixed;
      top: 64px;
      left: 18px;
      width: 265px;
      background: #0e091a;
      border: 1px solid rgba(168, 85, 247, 0.38);
      border-radius: 14px;
      padding: 14px;
      box-shadow: 0 16px 36px rgba(0, 0, 0, 0.78);
      z-index: 9500;
      display: none;
    }
    .account-popover.open { display: block; }
    .toast {
      position: fixed;
      bottom: 20px;
      right: 20px;
      background: #140e24;
      color: #fff;
      border: 1px solid rgba(168, 85, 247, 0.55);
      padding: 11px 16px;
      border-radius: 12px;
      font-size: 13px;
      font-weight: 600;
      box-shadow: 0 12px 28px rgba(0, 0, 0, 0.7);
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
      .nav-list { flex-direction: row; flex-wrap: wrap; }
      .nav-btn { width: auto; }
    }
  </style>
</head>
<body>
  <aside class="sidebar">
    <div class="sidebar-top-row">
      <div class="brand-box">
        <div class="brand-icon">ARX</div>
        <div>
          <div class="brand-title">ARX AUTH</div>
          <div class="brand-sub">License & Script Guard</div>
        </div>
      </div>
      <button id="cornerProfileBtn" type="button" class="corner-profile-btn" title="Account Profile">ARX</button>
    </div>

    <nav class="nav-list">
      <button class="nav-btn active" data-tab="overview">📊 Overview</button>
      <button class="nav-btn" data-tab="scripts">📜 Scripts</button>
      <button class="nav-btn" data-tab="obfuscator">🛡️ Obfuscation</button>
      <button class="nav-btn" data-tab="keys">🔑 License Keys</button>
      <button class="nav-btn" data-tab="whitelist">🛡️ Whitelist & HWID</button>
      <button class="nav-btn" data-tab="panel">🎨 Discord Panel</button>
      <button class="nav-btn" data-tab="logs">📋 Execution Logs</button>
    </nav>
  </aside>

  <div id="accountPopover" class="account-popover">
    <div style="font-weight:700;font-size:14px;margin-bottom:4px;" id="popoverUserName">Admin Workspace</div>
    <div style="font-size:12px;color:var(--muted);margin-bottom:12px;" id="popoverPlanText">Plan: Enterprise</div>
    <div class="row-actions">
      <a href="/auth/discord" class="btn btn-sm" style="flex:1;">Login with Discord</a>
      <a href="/auth/logout" class="btn btn-secondary btn-sm">Logout</a>
    </div>
  </div>

  <main class="main-area">
    <header class="topbar">
      <div class="topbar-left">
        <select id="guildSelector" style="min-width:210px;"></select>
        <div class="status-pill">
          <span id="botStatusDot" class="dot offline"></span>
          <span id="botStatusText">Connecting Bot...</span>
        </div>
      </div>
      <div class="topbar-right">
        <a id="inviteBotBtn" href="#" target="_blank" class="btn btn-secondary btn-sm">➕ Invite Bot</a>
        <button id="refreshAllBtn" type="button" class="btn btn-sm">🔄 Refresh</button>
      </div>
    </header>

    <div class="content">
      <!-- OVERVIEW -->
      <section id="tab-overview" class="tab-pane active">
        <div class="stats-grid">
          <div class="stat-card">
            <div class="stat-label">Protected Scripts</div>
            <div class="stat-val" id="statScriptsCount">0</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Total License Keys</div>
            <div class="stat-val" id="statKeysCount">0</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Active Whitelisted Users</div>
            <div class="stat-val" id="statWhitelistCount">0</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">Total Script Executions</div>
            <div class="stat-val" id="statExecutionsCount">0</div>
          </div>
        </div>

        <div class="card">
          <div class="card-title">⚡ Quick Loader Integration</div>
          <p style="font-size:13px;color:var(--muted);">
            Copy the generated loader snippet for any script in the <strong>Scripts</strong> tab or let your buyers claim their personal loader automatically via the <strong>Discord Panel</strong>.
          </p>
          <div class="field-group">
            <label>Public Loader Endpoint Base</label>
            <input id="publicLoaderBaseInput" type="text" readonly />
          </div>
        </div>
      </section>

      <!-- SCRIPTS -->
      <section id="tab-scripts" class="tab-pane">
        <div class="card">
          <div class="card-title">📜 Create / Update Protected Script</div>
          <div class="grid-2">
            <div class="field-group">
              <label for="scriptNameInput">Script Name</label>
              <input id="scriptNameInput" type="text" placeholder="e.g. ARX HUB" />
            </div>
            <div class="field-group">
              <label for="scriptSourceTypeSelect">Source Type</label>
              <select id="scriptSourceTypeSelect">
                <option value="code">Direct Lua Code</option>
                <option value="file">Upload File (.lua / .txt)</option>
                <option value="url">Remote Raw URL</option>
              </select>
            </div>
          </div>

          <div id="scriptFileUploadWrap" class="field-group" style="display:none;">
            <label for="scriptFileInput">Select Lua Script File (.lua / .txt)</label>
            <input id="scriptFileInput" type="file" accept=".lua,.txt,text/plain" />
          </div>

          <div id="scriptUrlWrap" class="field-group" style="display:none;">
            <label for="scriptRemoteUrlInput">Remote Raw Script URL</label>
            <input id="scriptRemoteUrlInput" type="text" placeholder="https://raw.githubusercontent.com/..." />
          </div>

          <div id="scriptCodeWrap" class="field-group">
            <label for="scriptCodeInput">Lua Source Code</label>
            <textarea id="scriptCodeInput" placeholder="print('Loaded via ARX AUTH!')"></textarea>
          </div>

          <div class="grid-2">
            <div class="switch-row">
              <div>
                <div style="font-size:13px;font-weight:700;">Enable Obfuscation Protection</div>
                <div style="font-size:11.5px;color:var(--muted);">Wraps script in ARX VM / Prometheus bytecode layer on load</div>
              </div>
              <input id="scriptObfuscateToggle" type="checkbox" checked />
            </div>
            <div class="field-group">
              <label for="scriptObfuscatePreset">Obfuscation Strength</label>
              <select id="scriptObfuscatePreset">
                <option value="Strong" selected>Strong (VM + Anti-Tamper)</option>
                <option value="Light">Light (Fast Load)</option>
                <option value="Maximum">Maximum (32-Byte Multi-Layer)</option>
              </select>
            </div>
          </div>

          <div class="switch-row">
            <div>
              <div style="font-size:13px;font-weight:700;">Keyless Mode (Public Access)</div>
              <div style="font-size:11.5px;color:var(--muted);">Allow anyone to execute this script without a license key</div>
            </div>
            <input id="scriptKeylessToggle" type="checkbox" />
          </div>

          <div class="row-actions">
            <button id="saveScriptBtn" type="button" class="btn">💾 Save Script</button>
          </div>
        </div>

        <div class="card">
          <div class="card-title">📦 Hosted Scripts</div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Protection</th>
                  <th>Access Mode</th>
                  <th>Loader Snippet</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody id="scriptsTableBody"></tbody>
            </table>
          </div>
        </div>
      </section>

      <!-- OBFUSCATION -->
      <section id="tab-obfuscator" class="tab-pane">
        <div class="card">
          <div class="card-title">🛡️ Standalone Lua Obfuscator</div>
          <div class="grid-2">
            <div class="field-group">
              <label for="obfPresetSelect">Protection Level</label>
              <select id="obfPresetSelect">
                <option value="Light">Light (Fast Execution)</option>
                <option value="Strong" selected>Strong (ARX VM + Anti-Tamper)</option>
                <option value="Maximum">Maximum (Heavy Bytecode Encryption)</option>
              </select>
            </div>
            <div class="field-group">
              <label for="obfFileUpload">Upload Lua File (.lua / .txt)</label>
              <input id="obfFileUpload" type="file" accept=".lua,.txt,text/plain" />
            </div>
          </div>

          <div class="field-group">
            <label for="obfSourceInput">Raw Lua Source Code</label>
            <textarea id="obfSourceInput" style="min-height:160px;" placeholder="print('Hello from ARX AUTH!')"></textarea>
          </div>

          <div class="row-actions">
            <button id="runObfuscateBtn" type="button" class="btn">⚡ Obfuscate Lua Code</button>
            <button id="copyObfOutputBtn" type="button" class="btn btn-secondary">📋 Copy Output</button>
            <button id="downloadObfOutputBtn" type="button" class="btn btn-secondary">⬇️ Download .lua</button>
          </div>

          <div class="field-group">
            <label id="obfEngineLabel" for="obfOutputText">Obfuscated Output</label>
            <textarea id="obfOutputText" style="min-height:170px;" readonly placeholder="Obfuscated Lua code will appear here..."></textarea>
          </div>
        </div>
      </section>

      <!-- LICENSE KEYS -->
      <section id="tab-keys" class="tab-pane">
        <div class="card">
          <div class="card-title">🔑 Generate New License Key</div>
          <div class="grid-2">
            <div class="field-group">
              <label for="keyCustomCodeInput">Custom Key (leave empty to auto-generate)</label>
              <input id="keyCustomCodeInput" type="text" placeholder="ARX-XXXX-XXXX-XXXX" />
            </div>
            <div class="field-group">
              <label for="keyScriptSelect">Assigned Script</label>
              <select id="keyScriptSelect"></select>
            </div>
          </div>
          <div class="row-actions">
            <button id="createLicenseKeyBtn" type="button" class="btn">➕ Generate License Key</button>
          </div>
        </div>

        <div class="card">
          <div class="card-title">🗂️ Active & Redeemed Keys</div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>License Key</th>
                  <th>Script</th>
                  <th>Status</th>
                  <th>Redeemed By</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody id="keysTableBody"></tbody>
            </table>
          </div>
        </div>
      </section>

      <!-- WHITELIST -->
      <section id="tab-whitelist" class="tab-pane">
        <div class="card">
          <div class="card-title">➕ Manual Discord Whitelist</div>
          <div class="grid-2">
            <div class="field-group">
              <label for="wlDiscordIdInput">Discord User ID</label>
              <input id="wlDiscordIdInput" type="text" placeholder="e.g. 123456789012345678" />
            </div>
            <div class="field-group">
              <label for="wlDiscordNameInput">Display Name / Note</label>
              <input id="wlDiscordNameInput" type="text" placeholder="e.g. Buyer#0001" />
            </div>
          </div>
          <div class="row-actions">
            <button id="addWhitelistBtn" type="button" class="btn">✅ Add to Whitelist</button>
          </div>
        </div>

        <div class="card">
          <div class="card-title">🛡️ Whitelisted Users & HWID Lock</div>
          <div class="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Discord User</th>
                  <th>Key</th>
                  <th>HWID Status</th>
                  <th>Executions</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody id="whitelistTableBody"></tbody>
            </table>
          </div>
        </div>
      </section>

      <!-- DISCORD PANEL -->
      <section id="tab-panel" class="tab-pane">
        <div class="card">
          <div class="card-title">🎨 Discord Embed & Panel Builder</div>
          <div class="grid-2">
            <div class="field-group">
              <label for="panelTitleInput">Embed Title</label>
              <input id="panelTitleInput" type="text" />
            </div>
            <div class="field-group">
              <label for="panelChannelSelect">Target Discord Channel</label>
              <select id="panelChannelSelect"></select>
            </div>
          </div>

          <div class="field-group">
            <label for="panelDescInput">Embed Description</label>
            <textarea id="panelDescInput" style="min-height:85px;"></textarea>
          </div>

          <div class="grid-2">
            <div class="field-group">
              <label for="panelFooterInput">Footer Text</label>
              <input id="panelFooterInput" type="text" />
            </div>
            <div class="field-group">
              <label for="panelBannerInput">Banner Image URL (optional)</label>
              <input id="panelBannerInput" type="text" placeholder="https://..." />
            </div>
          </div>

          <div class="field-group">
            <label for="panelBuyerRoleSelect">Buyer Role (assigned automatically upon key redeem)</label>
            <select id="panelBuyerRoleSelect"></select>
          </div>

          <div class="preview-box">
            <div style="font-weight:700;font-size:14px;color:#fff;" id="previewPanelTitle">ARX AUTH • License & Script Panel</div>
            <div style="font-size:13px;color:#d8b4fe;" id="previewPanelDesc"></div>
            <div style="font-size:11px;color:var(--muted);" id="previewPanelFooter">ARX AUTH • Premium Security System</div>
          </div>

          <div class="row-actions">
            <button id="savePanelDesignBtn" type="button" class="btn btn-secondary">💾 Save Design</button>
            <button id="sendPanelToDiscordBtn" type="button" class="btn">🚀 Send Panel to Discord</button>
          </div>
        </div>
      </section>

      <!-- LOGS -->
      <section id="tab-logs" class="tab-pane">
        <div class="card">
          <div class="card-title">📋 Recent Security & Execution Events</div>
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
    </div>
  </main>

  <div id="toast" class="toast"></div>

  <script>
    let CURRENT_STATE = null;
    let CURRENT_GUILD_ID = "";

    const showToast = (msg) => {
      const el = document.getElementById("toast");
      el.textContent = String(msg || "Done");
      el.classList.add("show");
      clearTimeout(window.__toastTimer);
      window.__toastTimer = setTimeout(() => el.classList.remove("show"), 3200);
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
        throw new Error(data.error || "Request failed (" + res.status + ")");
      }
      return data;
    };

    const escapeHtml = (str) =>
      String(str || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");

    const renderDashboardData = (snap) => {
      CURRENT_STATE = snap;
      CURRENT_GUILD_ID = snap.activeGuildId || "default";

      const dot = document.getElementById("botStatusDot");
      const statusTxt = document.getElementById("botStatusText");
      if (snap.bot && snap.bot.connected) {
        dot.classList.remove("offline");
        statusTxt.textContent = snap.bot.botUsername + " • Online";
      } else {
        dot.classList.add("offline");
        statusTxt.textContent = "Bot Offline (Check Token)";
      }

      const inviteBtn = document.getElementById("inviteBotBtn");
      if (snap.bot && snap.bot.inviteUrl) {
        inviteBtn.href = snap.bot.inviteUrl;
        inviteBtn.style.display = "inline-flex";
      } else {
        inviteBtn.style.display = "none";
      }

      if (snap.user) {
        document.getElementById("popoverUserName").textContent = snap.user.username || "Discord User";
        document.getElementById("cornerProfileBtn").textContent = (snap.user.username || "ARX").slice(0, 2).toUpperCase();
      }
      if (snap.plan) {
        document.getElementById("popoverPlanText").textContent = "Plan: " + snap.plan.name;
      }

      const guildSel = document.getElementById("guildSelector");
      guildSel.innerHTML = "";
      (snap.guilds || []).forEach((g) => {
        const opt = document.createElement("option");
        opt.value = g.id;
        opt.textContent = g.name + " (" + g.id + ")";
        if (g.id === CURRENT_GUILD_ID) opt.selected = true;
        guildSel.appendChild(opt);
      });

      const gData = snap.guildData || {};
      const scripts = gData.scripts || [];
      const keys = gData.keys || [];
      const whitelist = gData.whitelist || [];
      const logs = gData.logs || [];

      document.getElementById("statScriptsCount").textContent = scripts.length;
      document.getElementById("statKeysCount").textContent = keys.length;
      document.getElementById("statWhitelistCount").textContent = whitelist.filter((w) => !w.banned).length;
      const totalExec = whitelist.reduce((sum, w) => sum + (Number(w.executions) || 0), 0);
      document.getElementById("statExecutionsCount").textContent = totalExec;
      document.getElementById("publicLoaderBaseInput").value = window.location.origin + "/loader/<scriptId>?gid=" + CURRENT_GUILD_ID;

      // Scripts table
      const scriptsBody = document.getElementById("scriptsTableBody");
      scriptsBody.innerHTML = scripts.length
        ? ""
        : '<tr><td colspan="5" style="color:var(--muted);">No scripts created yet.</td></tr>';
      scripts.forEach((sc) => {
        const loaderUrl = window.location.origin + "/loader/" + sc.id + "?gid=" + CURRENT_GUILD_ID;
        const loaderCode = sc.keyless
          ? 'loadstring(game:HttpGet("' + loaderUrl + '"))()'
          : 'getgenv().script_key = "YOUR_KEY"; loadstring(game:HttpGet("' + loaderUrl + '&key=" .. getgenv().script_key))()';
        const tr = document.createElement("tr");
        tr.innerHTML =
          "<td><strong>" + escapeHtml(sc.name) + "</strong></td>" +
          '<td><span class="badge">' + (sc.obfuscate !== false ? "Obfuscated (" + escapeHtml(sc.obfuscatePreset || "Strong") + ")" : "Raw") + "</span></td>" +
          '<td><span class="badge ' + (sc.keyless ? "ok" : "") + '">' + (sc.keyless ? "Keyless" : "Key / Whitelist") + "</span></td>" +
          '<td><button class="btn btn-secondary btn-sm copy-loader-btn">📋 Copy Loader</button></td>' +
          '<td><button class="btn btn-danger btn-sm del-script-btn">🗑️ Delete</button></td>';
        tr.querySelector(".copy-loader-btn").onclick = async () => {
          await navigator.clipboard.writeText(loaderCode);
          showToast("Loader snippet copied!");
        };
        tr.querySelector(".del-script-btn").onclick = async () => {
          try {
            await apiRequest("/api/scripts/" + encodeURIComponent(sc.id) + "?guildId=" + encodeURIComponent(CURRENT_GUILD_ID), "DELETE");
            showToast("Script deleted");
            await refreshDashboardSnapshot();
          } catch (err) {
            showToast(err.message);
          }
        };
        scriptsBody.appendChild(tr);
      });

      // Key script dropdown
      const keyScriptSel = document.getElementById("keyScriptSelect");
      keyScriptSel.innerHTML = '<option value="">All Server Scripts</option>';
      scripts.forEach((sc) => {
        const opt = document.createElement("option");
        opt.value = sc.id;
        opt.textContent = sc.name;
        keyScriptSel.appendChild(opt);
      });

      // Keys table
      const keysBody = document.getElementById("keysTableBody");
      keysBody.innerHTML = keys.length
        ? ""
        : '<tr><td colspan="5" style="color:var(--muted);">No license keys generated yet.</td></tr>';
      keys.forEach((k) => {
        const linkedScript = scripts.find((s) => s.id === k.scriptId);
        const tr = document.createElement("tr");
        tr.innerHTML =
          "<td><code>" + escapeHtml(k.code) + "</code></td>" +
          "<td>" + escapeHtml(linkedScript ? linkedScript.name : "All Scripts") + "</td>" +
          '<td><span class="badge ' + (k.redeemedBy ? "ok" : "") + '">' + (k.redeemedBy ? "Redeemed" : "Unused") + "</span></td>" +
          "<td>" + escapeHtml(k.redeemedByName || k.redeemedBy || "-") + "</td>" +
          '<td class="row-actions"><button class="btn btn-secondary btn-sm copy-key-btn">Copy</button><button class="btn btn-danger btn-sm del-key-btn">Revoke</button></td>';
        tr.querySelector(".copy-key-btn").onclick = async () => {
          await navigator.clipboard.writeText(k.code);
          showToast("Key copied: " + k.code);
        };
        tr.querySelector(".del-key-btn").onclick = async () => {
          try {
            await apiRequest("/api/keys/" + encodeURIComponent(k.code) + "?guildId=" + encodeURIComponent(CURRENT_GUILD_ID), "DELETE");
            showToast("Key revoked");
            await refreshDashboardSnapshot();
          } catch (err) {
            showToast(err.message);
          }
        };
        keysBody.appendChild(tr);
      });

      // Whitelist table
      const wlBody = document.getElementById("whitelistTableBody");
      wlBody.innerHTML = whitelist.length
        ? ""
        : '<tr><td colspan="5" style="color:var(--muted);">No whitelisted users yet.</td></tr>';
      whitelist.forEach((w) => {
        const tr = document.createElement("tr");
        tr.innerHTML =
          "<td><strong>" + escapeHtml(w.discordName || w.discordId) + "</strong><br><small style='color:var(--muted)'>" + escapeHtml(w.discordId) + "</small></td>" +
          "<td><code>" + escapeHtml(w.keyCode || "MANUAL-WL") + "</code></td>" +
          '<td><span class="badge ' + (w.banned ? "bad" : w.hwid ? "ok" : "") + '">' + (w.banned ? "Banned" : w.hwid ? "HWID Locked" : "Unbound") + "</span></td>" +
          "<td>" + (Number(w.executions) || 0) + "</td>" +
          '<td class="row-actions">' +
            '<button class="btn btn-secondary btn-sm reset-hwid-btn">Reset HWID</button>' +
            '<button class="btn btn-secondary btn-sm ban-wl-btn">' + (w.banned ? "Unban" : "Ban") + "</button>" +
            '<button class="btn btn-danger btn-sm del-wl-btn">Remove</button>' +
          "</td>";
        tr.querySelector(".reset-hwid-btn").onclick = async () => {
          try {
            await apiRequest("/api/whitelist/" + encodeURIComponent(w.discordId) + "/reset-hwid", "POST", { guildId: CURRENT_GUILD_ID });
            showToast("HWID reset for " + w.discordId);
            await refreshDashboardSnapshot();
          } catch (err) {
            showToast(err.message);
          }
        };
        tr.querySelector(".ban-wl-btn").onclick = async () => {
          try {
            await apiRequest("/api/whitelist/" + encodeURIComponent(w.discordId) + "/toggle-ban", "POST", { guildId: CURRENT_GUILD_ID });
            showToast("Updated ban status");
            await refreshDashboardSnapshot();
          } catch (err) {
            showToast(err.message);
          }
        };
        tr.querySelector(".del-wl-btn").onclick = async () => {
          try {
            await apiRequest("/api/whitelist/" + encodeURIComponent(w.discordId) + "?guildId=" + encodeURIComponent(CURRENT_GUILD_ID), "DELETE");
            showToast("User removed from whitelist");
            await refreshDashboardSnapshot();
          } catch (err) {
            showToast(err.message);
          }
        };
        wlBody.appendChild(tr);
      });

      // Panel design & channels/roles
      const pd = gData.panelDesign || {};
      document.getElementById("panelTitleInput").value = pd.title || "ARX AUTH • License & Script Panel";
      document.getElementById("panelDescInput").value = pd.description || "";
      document.getElementById("panelFooterInput").value = pd.footerText || "ARX AUTH • Premium Security System";
      document.getElementById("panelBannerInput").value = pd.imageUrl || "";
      document.getElementById("previewPanelTitle").textContent = pd.title || "ARX AUTH • License & Script Panel";
      document.getElementById("previewPanelDesc").textContent = pd.description || "";
      document.getElementById("previewPanelFooter").textContent = pd.footerText || "ARX AUTH • Premium Security System";

      const chSel = document.getElementById("panelChannelSelect");
      chSel.innerHTML = '<option value="">Select Text Channel...</option>';
      (snap.guildChannels || []).forEach((ch) => {
        const opt = document.createElement("option");
        opt.value = ch.id;
        opt.textContent = "#" + ch.name;
        if (ch.id === gData.panelChannelId) opt.selected = true;
        chSel.appendChild(opt);
      });

      const roleSel = document.getElementById("panelBuyerRoleSelect");
      roleSel.innerHTML = '<option value="">None (No Auto-Role)</option>';
      (snap.guildRoles || []).forEach((r) => {
        const opt = document.createElement("option");
        opt.value = r.id;
        opt.textContent = "@" + r.name;
        if (r.id === gData.buyerRoleId) opt.selected = true;
        roleSel.appendChild(opt);
      });

      // Logs
      const logsBody = document.getElementById("logsTableBody");
      logsBody.innerHTML = logs.length
        ? ""
        : '<tr><td colspan="4" style="color:var(--muted);">No logs recorded yet.</td></tr>';
      logs.forEach((lg) => {
        const tr = document.createElement("tr");
        tr.innerHTML =
          "<td><small>" + escapeHtml(new Date(lg.timestamp).toLocaleString()) + "</small></td>" +
          '<td><span class="badge">' + escapeHtml(lg.action) + "</span></td>" +
          "<td>" + escapeHtml(lg.actor) + "</td>" +
          "<td>" + escapeHtml(lg.detail) + "</td>";
        logsBody.appendChild(tr);
      });
    };

    const refreshDashboardSnapshot = async () => {
      const q = CURRENT_GUILD_ID ? "?guildId=" + encodeURIComponent(CURRENT_GUILD_ID) : "";
      const snap = await apiRequest("/api/state" + q, "GET");
      renderDashboardData(snap);
    };

    document.addEventListener("DOMContentLoaded", async () => {
      // Navigation tabs
      document.querySelectorAll(".nav-btn").forEach((btn) => {
        btn.onclick = () => {
          document.querySelectorAll(".nav-btn").forEach((b) => b.classList.remove("active"));
          document.querySelectorAll(".tab-pane").forEach((p) => p.classList.remove("active"));
          btn.classList.add("active");
          const pane = document.getElementById("tab-" + btn.dataset.tab);
          if (pane) pane.classList.add("active");
        };
      });

      // Profile popover
      const profileBtn = document.getElementById("cornerProfileBtn");
      const popover = document.getElementById("accountPopover");
      profileBtn.onclick = (e) => {
        e.stopPropagation();
        popover.classList.toggle("open");
      };
      document.addEventListener("click", () => popover.classList.remove("open"));

      // Guild switch
      document.getElementById("guildSelector").onchange = async (e) => {
        CURRENT_GUILD_ID = e.target.value;
        await refreshDashboardSnapshot();
      };

      document.getElementById("refreshAllBtn").onclick = async () => {
        await refreshDashboardSnapshot();
        showToast("Dashboard refreshed");
      };

      // Script source type switch & file reader
      const sourceTypeSel = document.getElementById("scriptSourceTypeSelect");
      sourceTypeSel.onchange = () => {
        const val = sourceTypeSel.value;
        document.getElementById("scriptFileUploadWrap").style.display = val === "file" ? "flex" : "none";
        document.getElementById("scriptUrlWrap").style.display = val === "url" ? "flex" : "none";
        document.getElementById("scriptCodeWrap").style.display = val === "url" ? "none" : "flex";
      };

      document.getElementById("scriptFileInput").onchange = async (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        const text = await file.text();
        document.getElementById("scriptCodeInput").value = text;
        const nameInput = document.getElementById("scriptNameInput");
        if (!nameInput.value.trim()) {
          nameInput.value = file.name.replace(/\.(lua|txt)$/i, "");
        }
        showToast("Loaded file: " + file.name);
      };

      document.getElementById("saveScriptBtn").onclick = async () => {
        try {
          const name = document.getElementById("scriptNameInput").value.trim();
          const sourceType = document.getElementById("scriptSourceTypeSelect").value;
          const remoteUrl = document.getElementById("scriptRemoteUrlInput").value.trim();
          const code = document.getElementById("scriptCodeInput").value;
          const obfuscate = document.getElementById("scriptObfuscateToggle").checked;
          const obfuscatePreset = document.getElementById("scriptObfuscatePreset").value;
          const keyless = document.getElementById("scriptKeylessToggle").checked;

          await apiRequest("/api/scripts", "POST", {
            guildId: CURRENT_GUILD_ID,
            name,
            sourceType,
            remoteUrl,
            code,
            obfuscate,
            obfuscatePreset,
            keyless
          });
          document.getElementById("scriptNameInput").value = "";
          document.getElementById("scriptCodeInput").value = "";
          document.getElementById("scriptRemoteUrlInput").value = "";
          showToast("Script saved successfully");
          await refreshDashboardSnapshot();
        } catch (err) {
          showToast(err.message);
        }
      };

      // Standalone Obfuscation
      document.getElementById("obfFileUpload").onchange = async (e) => {
        const file = e.target.files && e.target.files[0];
        if (!file) return;
        document.getElementById("obfSourceInput").value = await file.text();
        showToast("Loaded " + file.name);
      };

      document.getElementById("runObfuscateBtn").onclick = async () => {
        try {
          const code = document.getElementById("obfSourceInput").value;
          const preset = document.getElementById("obfPresetSelect").value;
          if (!code.trim()) {
            showToast("Please paste or upload Lua code first.");
            return;
          }
          const res = await apiRequest("/api/obfuscate", "POST", { code, preset });
          document.getElementById("obfOutputText").value = res.code || "";
          document.getElementById("obfEngineLabel").textContent = "Obfuscated Output (" + (res.engine || "ARX VM") + ")";
          showToast("Obfuscation complete!");
        } catch (err) {
          showToast(err.message);
        }
      };

      document.getElementById("copyObfOutputBtn").onclick = async () => {
        const out = document.getElementById("obfOutputText").value;
        if (!out) return showToast("Nothing to copy");
        await navigator.clipboard.writeText(out);
        showToast("Copied obfuscated Lua code");
      };

      document.getElementById("downloadObfOutputBtn").onclick = () => {
        const out = document.getElementById("obfOutputText").value;
        if (!out) return showToast("Nothing to download");
        const blob = new Blob([out], { type: "text/plain;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "arx_obfuscated.lua";
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        showToast("Downloaded arx_obfuscated.lua");
      };

      // Keys
      document.getElementById("createLicenseKeyBtn").onclick = async () => {
        try {
          const code = document.getElementById("keyCustomCodeInput").value.trim();
          const scriptId = document.getElementById("keyScriptSelect").value;
          await apiRequest("/api/keys", "POST", {
            guildId: CURRENT_GUILD_ID,
            code,
            scriptId
          });
          document.getElementById("keyCustomCodeInput").value = "";
          showToast("License key generated");
          await refreshDashboardSnapshot();
        } catch (err) {
          showToast(err.message);
        }
      };

      // Whitelist
      document.getElementById("addWhitelistBtn").onclick = async () => {
        try {
          const discordId = document.getElementById("wlDiscordIdInput").value.trim();
          const discordName = document.getElementById("wlDiscordNameInput").value.trim();
          await apiRequest("/api/whitelist", "POST", {
            guildId: CURRENT_GUILD_ID,
            discordId,
            discordName
          });
          document.getElementById("wlDiscordIdInput").value = "";
          document.getElementById("wlDiscordNameInput").value = "";
          showToast("User added to whitelist");
          await refreshDashboardSnapshot();
        } catch (err) {
          showToast(err.message);
        }
      };

      // Live Panel Preview
      ["panelTitleInput", "panelDescInput", "panelFooterInput"].forEach((id) => {
        document.getElementById(id).oninput = () => {
          document.getElementById("previewPanelTitle").textContent = document.getElementById("panelTitleInput").value;
          document.getElementById("previewPanelDesc").textContent = document.getElementById("panelDescInput").value;
          document.getElementById("previewPanelFooter").textContent = document.getElementById("panelFooterInput").value;
        };
      });

      document.getElementById("savePanelDesignBtn").onclick = async () => {
        try {
          await apiRequest("/api/panel/design", "POST", {
            guildId: CURRENT_GUILD_ID,
            title: document.getElementById("panelTitleInput").value,
            description: document.getElementById("panelDescInput").value,
            footerText: document.getElementById("panelFooterInput").value,
            imageUrl: document.getElementById("panelBannerInput").value,
            buyerRoleId: document.getElementById("panelBuyerRoleSelect").value
          });
          showToast("Panel design saved");
          await refreshDashboardSnapshot();
        } catch (err) {
          showToast(err.message);
        }
      };

      document.getElementById("sendPanelToDiscordBtn").onclick = async () => {
        try {
          const channelId = document.getElementById("panelChannelSelect").value;
          await apiRequest("/api/panel/send", "POST", {
            guildId: CURRENT_GUILD_ID,
            channelId,
            title: document.getElementById("panelTitleInput").value,
            description: document.getElementById("panelDescInput").value,
            footerText: document.getElementById("panelFooterInput").value,
            imageUrl: document.getElementById("panelBannerInput").value,
            buyerRoleId: document.getElementById("panelBuyerRoleSelect").value
          });
          showToast("Panel sent to Discord channel!");
          await refreshDashboardSnapshot();
        } catch (err) {
          showToast(err.message);
        }
      };

      await refreshDashboardSnapshot();
    });
  </script>
</body>
</html>`;
};

const fetchRemoteText = (targetUrl) => {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const mod = parsed.protocol === "http:" ? http : https;
    const req = mod.get(
      targetUrl,
      {
        headers: {
          "User-Agent": "ARX-AUTH-Loader/2.0"
        }
      },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          return resolve(fetchRemoteText(res.headers.location));
        }
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => {
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(body);
          else reject(new Error(`Remote script HTTP ${res.statusCode}`));
        });
      }
    );
    req.on("error", reject);
  });
};

const server = http.createServer(async (req, res) => {
  try {
    const baseUrl = getPublicBaseUrl(req);
    const reqUrl = new URL(req.url, baseUrl);
    const pathname = reqUrl.pathname;
    const method = (req.method || "GET").toUpperCase();
    const sessionUser = getSessionDiscordUserFromRequest(req);

    if (method === "GET" && pathname === "/health") {
      return sendJson(res, 200, { ok: true, service: "ARX AUTH", botConnected: BOT_RUNTIME.connected });
    }

    if (method === "GET" && pathname === "/") {
      const html = renderDashboardHtml();
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      return res.end(html);
    }

    // Discord OAuth2 login
    if (method === "GET" && pathname === "/auth/discord") {
      const clientId = (process.env.DISCORD_CLIENT_ID || BOT_RUNTIME.botUserId || "").trim();
      if (!clientId) {
        return sendJson(res, 400, { ok: false, error: "DISCORD_CLIENT_ID is not set on the server." });
      }
      const redirectUri = `${baseUrl}/auth/discord/callback`;
      const oauthUrl =
        `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(clientId)}` +
        `&redirect_uri=${encodeURIComponent(redirectUri)}` +
        `&response_type=code&scope=${encodeURIComponent("identify guilds")}`;
      res.writeHead(302, { Location: oauthUrl });
      return res.end();
    }

    if (method === "GET" && pathname === "/auth/discord/callback") {
      const code = reqUrl.searchParams.get("code");
      const clientId = (process.env.DISCORD_CLIENT_ID || BOT_RUNTIME.botUserId || "").trim();
      const clientSecret = (process.env.DISCORD_CLIENT_SECRET || "").trim();
      if (!code || !clientId || !clientSecret) {
        res.writeHead(302, { Location: "/" });
        return res.end();
      }
      const redirectUri = `${baseUrl}/auth/discord/callback`;
      const formParams = new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri
      }).toString();

      const tokenData = await new Promise((resolve, reject) => {
        const tokenReq = https.request(
          {
            hostname: "discord.com",
            port: 443,
            path: "/api/v10/oauth2/token",
            method: "POST",
            headers: {
              "Content-Type": "application/x-www-form-urlencoded",
              "Content-Length": Buffer.byteLength(formParams),
              "User-Agent": "ARX-AUTH-OAuth2"
            }
          },
          (tokenRes) => {
            let raw = "";
            tokenRes.on("data", (c) => (raw += c));
            tokenRes.on("end", () => {
              try {
                resolve(JSON.parse(raw));
              } catch (e) {
                reject(e);
              }
            });
          }
        );
        tokenReq.on("error", reject);
        tokenReq.write(formParams);
        tokenReq.end();
      });

      if (tokenData && tokenData.access_token) {
        const userInfo = await discordUserBearerRequest("/users/@me", tokenData.access_token);
        const userGuilds = await discordUserBearerRequest("/users/@me/guilds", tokenData.access_token).catch(() => []);
        const adminGuilds = Array.isArray(userGuilds)
          ? userGuilds
              .filter((g) => (BigInt(g.permissions || 0) & BigInt(0x20)) === BigInt(0x20) || g.owner)
              .map((g) => ({ id: String(g.id), name: sanitizeText(g.name, `Server ${g.id}`) }))
          : [];
        adminGuilds.forEach((g) => getOrCreateGuildState(g.id, g.name));
        saveAppState();

        const signed = encodeSignedSession({
          id: String(userInfo.id),
          username: sanitizeText(userInfo.global_name || userInfo.username, "User"),
          avatar: userInfo.avatar || null,
          guilds: adminGuilds
        });
        res.writeHead(302, {
          Location: "/",
          "Set-Cookie": `${DISCORD_SESSION_COOKIE}=${signed}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`
        });
        return res.end();
      }
      res.writeHead(302, { Location: "/" });
      return res.end();
    }

    if (method === "GET" && pathname === "/auth/logout") {
      res.writeHead(302, {
        Location: "/",
        "Set-Cookie": `${DISCORD_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`
      });
      return res.end();
    }

    // Telemetry ping from Lua client
    if (method === "GET" && pathname === "/api/ping") {
      const uid = sanitizeSnowflakeId(reqUrl.searchParams.get("uid") || "");
      const gid = sanitizeSnowflakeId(reqUrl.searchParams.get("gid") || "") || "default";
      const guildState = getOrCreateGuildState(gid);
      const wl = guildState.whitelist.find((w) => w.discordId === uid);
      if (wl) {
        wl.lastPingAt = new Date().toISOString();
        saveAppState();
      }
      return sendJson(res, 200, { ok: true });
    }

    // Protected Script Loader Endpoint
    if (method === "GET" && pathname.startsWith("/loader/")) {
      const scriptId = decodeURIComponent(pathname.slice("/loader/".length));
      const gid = sanitizeSnowflakeId(reqUrl.searchParams.get("gid") || "") || resolveRequestGuildId(req, reqUrl);
      const uid = sanitizeSnowflakeId(reqUrl.searchParams.get("uid") || "");
      const providedKey = sanitizeText(reqUrl.searchParams.get("key") || "", "").toUpperCase();

      const ua = String(req.headers["user-agent"] || "").toLowerCase();
      const acceptHeader = String(req.headers["accept"] || "").toLowerCase();
      const isBrowserRequest =
        acceptHeader.includes("text/html") ||
        ua.includes("mozilla/5.0") ||
        ua.includes("chrome/") ||
        ua.includes("safari/");

      if (isBrowserRequest) {
        res.writeHead(403, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store, no-cache, must-revalidate, private"
        });
        return res.end("-- Protected by ARX AUTH");
      }

      const sendLuaError = (reasonText) => {
        const safeReason = String(reasonText || "Access Denied").replace(/"/g, '\\"');
        res.writeHead(200, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store"
        });
        res.end(`warn("[ARX AUTH] ${safeReason}")`);
      };

      const sendLuaKick = (kickReason) => {
        const safeKick = String(kickReason || "HWID is bound to another device!")
          .replace(/\\/g, "\\\\")
          .replace(/"/g, '\\"');
        const luaKickCode = [
          "(function()",
          "  local Players = game:GetService('Players')",
          "  local lp = Players.LocalPlayer",
          `  local msg = "[ARX AUTH] ${safeKick}"`,
          "  local function _doKick(p)",
          "    if p then pcall(function() p:Kick(msg) end) end",
          "  end",
          "  if lp then _doKick(lp) else Players.PlayerAdded:Connect(_doKick) end",
          "end)()"
        ].join("\n");
        res.writeHead(200, {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "no-store"
        });
        res.end(luaKickCode);
      };

      const guildState = getOrCreateGuildState(gid);
      const targetScript =
        guildState.scripts.find((s) => s.id === scriptId) || guildState.scripts[0] || null;

      if (!targetScript) {
        return sendLuaError("Script not found on this server.");
      }

      const incomingHwid = sanitizeText(
        req.headers["syn-fingerprint"] ||
          req.headers["krnl-hwid"] ||
          req.headers["fluxus-fingerprint"] ||
          req.headers["sw-fingerprint"] ||
          req.headers["arx-hwid"] ||
          reqUrl.searchParams.get("hwid") ||
          "",
        ""
      );

      let wlEntry = uid ? guildState.whitelist.find((w) => w.discordId === uid) : null;
      let matchedKey = providedKey
        ? guildState.keys.find((k) => k.code.toUpperCase() === providedKey)
        : null;

      if (!wlEntry && matchedKey && matchedKey.redeemedBy) {
        wlEntry = guildState.whitelist.find((w) => w.discordId === matchedKey.redeemedBy) || null;
      }

      if (!targetScript.keyless) {
        if (!wlEntry && !matchedKey) {
          return sendLuaError("Invalid license key or user not whitelisted.");
        }
        if (wlEntry && wlEntry.banned) {
          return sendLuaKick("Your license has been banned by an administrator.");
        }
        if (wlEntry && incomingHwid) {
          if (!wlEntry.hwid) {
            wlEntry.hwid = incomingHwid;
          } else if (wlEntry.hwid !== incomingHwid) {
            appendGuildLog(
              guildState,
              "HWID_MISMATCH",
              wlEntry.discordName || wlEntry.discordId,
              `Blocked execution due to HWID mismatch.`
            );
            saveAppState();
            return sendLuaKick("HWID mismatch! Reset your HWID in Discord before switching devices.");
          }
        }
      }

      if (wlEntry) {
        wlEntry.executions = (Number(wlEntry.executions) || 0) + 1;
        wlEntry.lastExecutedAt = new Date().toISOString();
      }
      appendGuildLog(
        guildState,
        "SCRIPT_EXEC",
        (wlEntry && (wlEntry.discordName || wlEntry.discordId)) || "Keyless Guest",
        `Executed ${targetScript.name}`
      );
      saveAppState();

      let bodyText = "";
      if (targetScript.sourceType === "url" && targetScript.remoteUrl) {
        bodyText = await fetchRemoteText(targetScript.remoteUrl);
      } else {
        bodyText =
          typeof targetScript.code === "string" && targetScript.code.trim()
            ? targetScript.code.trim()
            : `print("${sanitizeText(targetScript.name, "ARX Script").replace(/"/g, '\\"')} Loaded")`;
      }

      const effectiveKey =
        providedKey ||
        (matchedKey && matchedKey.code) ||
        (wlEntry && wlEntry.keyCode && wlEntry.keyCode !== "MANUAL-WL"
          ? wlEntry.keyCode
          : "ARX-ACTIVE-KEY");
      const effectiveUid = (wlEntry && wlEntry.discordId) || uid || "";

      const finalPayload =
        targetScript.obfuscate !== false
          ? buildProtectedVmLuaPayload(bodyText, effectiveKey, baseUrl, effectiveUid, gid, {
              enabled: true,
              preset: targetScript.obfuscatePreset || "Strong"
            })
          : bodyText;

      res.writeHead(200, {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store, no-cache, must-revalidate, private"
      });
      return res.end(finalPayload);
    }

    // Dashboard State API
    if (method === "GET" && pathname === "/api/state") {
      const targetGuildId = resolveRequestGuildId(req, reqUrl, {}, sessionUser);
      const guildState = getOrCreateGuildState(targetGuildId);

      const guildMap = new Map();
      BOT_RUNTIME.guilds.forEach((g) => guildMap.set(g.id, { id: g.id, name: g.name }));
      Object.values(APP_STATE.guilds).forEach((g) => {
        if (!guildMap.has(g.guildId)) {
          guildMap.set(g.guildId, { id: g.guildId, name: g.guildName || g.guildId });
        }
      });
      if (guildMap.size === 0) {
        guildMap.set("default", { id: "default", name: "Global Workspace" });
      }

      let guildChannels = [];
      let guildRoles = [];
      if (sanitizeSnowflakeId(targetGuildId) && process.env.DISCORD_BOT_TOKEN) {
        try {
          const chRes = await discordApiRequest(`/guilds/${targetGuildId}/channels`, "GET");
          if (Array.isArray(chRes.data)) {
            guildChannels = chRes.data
              .filter((c) => c.type === 0 || c.type === 5)
              .map((c) => ({ id: String(c.id), name: sanitizeText(c.name, "channel") }));
          }
        } catch (_e) {}
        try {
          const rRes = await discordApiRequest(`/guilds/${targetGuildId}/roles`, "GET");
          if (Array.isArray(rRes.data)) {
            guildRoles = rRes.data
              .filter((r) => r.name !== "@everyone" && !r.managed)
              .map((r) => ({ id: String(r.id), name: sanitizeText(r.name, "role") }));
          }
        } catch (_e) {}
      }

      const clientId = (process.env.DISCORD_CLIENT_ID || BOT_RUNTIME.botUserId || "").trim();
      const inviteUrl = clientId
        ? `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(clientId)}&permissions=268437504&scope=bot%20applications.commands`
        : "";

      return sendJson(res, 200, {
        ok: true,
        activeGuildId: targetGuildId,
        guilds: Array.from(guildMap.values()),
        guildData: guildState,
        guildChannels,
        guildRoles,
        user: sessionUser,
        plan: getUserPlanSummary(sessionUser),
        bot: {
          connected: BOT_RUNTIME.connected,
          botUserId: BOT_RUNTIME.botUserId,
          botUsername: BOT_RUNTIME.botUsername,
          inviteUrl
        }
      });
    }

    // Create / Update Script
    if (method === "POST" && pathname === "/api/scripts") {
      const body = await readJsonBody(req);
      const targetGuildId = resolveRequestGuildId(req, reqUrl, body, sessionUser);
      const guildState = getOrCreateGuildState(targetGuildId);

      const name = sanitizeText(body.name, "");
      if (!name) return sendJson(res, 400, { ok: false, error: "Script name is required." });

      const sourceType = ["code", "file", "url"].includes(body.sourceType) ? body.sourceType : "code";
      const remoteUrl = sanitizeText(body.remoteUrl, "");
      const code = typeof body.code === "string" ? body.code : "";
      if (sourceType === "url" && !/^https?:\/\//i.test(remoteUrl)) {
        return sendJson(res, 400, { ok: false, error: "Valid remote HTTP/HTTPS URL is required." });
      }
      if (sourceType !== "url" && !code.trim()) {
        return sendJson(res, 400, { ok: false, error: "Lua source code cannot be empty." });
      }

      const existing = guildState.scripts.find((s) => s.name.toLowerCase() === name.toLowerCase());
      if (existing) {
        existing.sourceType = sourceType;
        existing.remoteUrl = remoteUrl;
        existing.code = code;
        existing.obfuscate = body.obfuscate !== false;
        existing.obfuscatePreset = sanitizeText(body.obfuscatePreset, "Strong");
        existing.keyless = Boolean(body.keyless);
        existing.updatedAt = new Date().toISOString();
      } else {
        guildState.scripts.push({
          id: crypto.randomBytes(6).toString("hex"),
          name,
          sourceType,
          remoteUrl,
          code,
          obfuscate: body.obfuscate !== false,
          obfuscatePreset: sanitizeText(body.obfuscatePreset, "Strong"),
          keyless: Boolean(body.keyless),
          createdAt: new Date().toISOString()
        });
      }

      appendGuildLog(guildState, "SCRIPT_SAVED", (sessionUser && sessionUser.username) || "Admin", `Saved script ${name}`);
      saveAppState();
      return sendJson(res, 200, { ok: true });
    }

    if (method === "DELETE" && pathname.startsWith("/api/scripts/")) {
      const scriptId = decodeURIComponent(pathname.slice("/api/scripts/".length));
      const targetGuildId = resolveRequestGuildId(req, reqUrl, {}, sessionUser);
      const guildState = getOrCreateGuildState(targetGuildId);
      guildState.scripts = guildState.scripts.filter((s) => s.id !== scriptId);
      appendGuildLog(guildState, "SCRIPT_DELETED", (sessionUser && sessionUser.username) || "Admin", `Deleted script ${scriptId}`);
      saveAppState();
      return sendJson(res, 200, { ok: true });
    }

    // Standalone Obfuscation API
    if (method === "POST" && pathname === "/api/obfuscate") {
      const body = await readJsonBody(req);
      const rawCode = typeof body.code === "string" ? body.code : "";
      if (!rawCode.trim()) {
        return sendJson(res, 400, { ok: false, error: "Lua source code is required." });
      }
      const preset = sanitizeText(body.preset, "Strong");
      const result = runStandaloneObfuscation(rawCode, preset);
      return sendJson(res, 200, { ok: true, engine: result.engine, code: result.code });
    }

    // License Keys API
    if (method === "POST" && pathname === "/api/keys") {
      const body = await readJsonBody(req);
      const targetGuildId = resolveRequestGuildId(req, reqUrl, body, sessionUser);
      const guildState = getOrCreateGuildState(targetGuildId);
      const customCode = sanitizeText(String(body.code || ""), "").toUpperCase();
      const code = customCode || generateUniqueLicenseKeyCode();
      const scriptId = sanitizeText(body.scriptId, "");

      if (guildState.keys.some((k) => k.code.toUpperCase() === code)) {
        return sendJson(res, 400, { ok: false, error: "This license key already exists." });
      }

      guildState.keys.unshift({
        code,
        scriptId,
        redeemedBy: "",
        redeemedByName: "",
        createdAt: new Date().toISOString()
      });
      appendGuildLog(guildState, "KEY_CREATED", (sessionUser && sessionUser.username) || "Admin", `Created key ${code}`);
      saveAppState();
      return sendJson(res, 200, { ok: true, code });
    }

    if (method === "DELETE" && pathname.startsWith("/api/keys/")) {
      const keyCode = decodeURIComponent(pathname.slice("/api/keys/".length)).toUpperCase();
      const targetGuildId = resolveRequestGuildId(req, reqUrl, {}, sessionUser);
      const guildState = getOrCreateGuildState(targetGuildId);
      guildState.keys = guildState.keys.filter((k) => k.code.toUpperCase() !== keyCode);
      appendGuildLog(guildState, "KEY_REVOKED", (sessionUser && sessionUser.username) || "Admin", `Revoked key ${keyCode}`);
      saveAppState();
      return sendJson(res, 200, { ok: true });
    }

    // Whitelist API
    if (method === "POST" && pathname === "/api/whitelist") {
      const body = await readJsonBody(req);
      const targetGuildId = resolveRequestGuildId(req, reqUrl, body, sessionUser);
      const guildState = getOrCreateGuildState(targetGuildId);
      const discordId = sanitizeSnowflakeId(body.discordId);
      if (!discordId) {
        return sendJson(res, 400, { ok: false, error: "Valid Discord User ID (17-20 digits) is required." });
      }
      const discordName = sanitizeText(body.discordName, discordId);
      let existing = guildState.whitelist.find((w) => w.discordId === discordId);
      if (!existing) {
        guildState.whitelist.unshift({
          id: crypto.randomBytes(6).toString("hex"),
          discordId,
          discordName,
          keyCode: "MANUAL-WL",
          scriptId: "",
          hwid: "",
          banned: false,
          executions: 0,
          createdAt: new Date().toISOString()
        });
      } else {
        existing.discordName = discordName;
        existing.banned = false;
      }
      await assignBuyerRoleIfConfigured(guildState, discordId);
      appendGuildLog(guildState, "WHITELIST_ADD", (sessionUser && sessionUser.username) || "Admin", `Whitelisted ${discordName}`);
      saveAppState();
      return sendJson(res, 200, { ok: true });
    }

    if (method === "POST" && pathname.startsWith("/api/whitelist/") && pathname.endsWith("/reset-hwid")) {
      const userId = decodeURIComponent(pathname.slice("/api/whitelist/".length, -"/reset-hwid".length));
      const body = await readJsonBody(req);
      const targetGuildId = resolveRequestGuildId(req, reqUrl, body, sessionUser);
      const guildState = getOrCreateGuildState(targetGuildId);
      const entry = guildState.whitelist.find((w) => w.discordId === userId);
      if (!entry) return sendJson(res, 404, { ok: false, error: "User not found in whitelist." });
      entry.hwid = "";
      appendGuildLog(guildState, "HWID_RESET", (sessionUser && sessionUser.username) || "Admin", `Reset HWID for ${userId}`);
      saveAppState();
      return sendJson(res, 200, { ok: true });
    }

    if (method === "POST" && pathname.startsWith("/api/whitelist/") && pathname.endsWith("/toggle-ban")) {
      const userId = decodeURIComponent(pathname.slice("/api/whitelist/".length, -"/toggle-ban".length));
      const body = await readJsonBody(req);
      const targetGuildId = resolveRequestGuildId(req, reqUrl, body, sessionUser);
      const guildState = getOrCreateGuildState(targetGuildId);
      const entry = guildState.whitelist.find((w) => w.discordId === userId);
      if (!entry) return sendJson(res, 404, { ok: false, error: "User not found in whitelist." });
      entry.banned = !entry.banned;
      appendGuildLog(
        guildState,
        entry.banned ? "USER_BANNED" : "USER_UNBANNED",
        (sessionUser && sessionUser.username) || "Admin",
        `${entry.banned ? "Banned" : "Unbanned"} ${userId}`
      );
      saveAppState();
      return sendJson(res, 200, { ok: true });
    }

    if (method === "DELETE" && pathname.startsWith("/api/whitelist/")) {
      const userId = decodeURIComponent(pathname.slice("/api/whitelist/".length));
      const targetGuildId = resolveRequestGuildId(req, reqUrl, {}, sessionUser);
      const guildState = getOrCreateGuildState(targetGuildId);
      guildState.whitelist = guildState.whitelist.filter((w) => w.discordId !== userId);
      appendGuildLog(guildState, "WHITELIST_REMOVE", (sessionUser && sessionUser.username) || "Admin", `Removed ${userId}`);
      saveAppState();
      return sendJson(res, 200, { ok: true });
    }

    // Discord Panel Design & Send API
    if (method === "POST" && pathname === "/api/panel/design") {
      const body = await readJsonBody(req);
      const targetGuildId = resolveRequestGuildId(req, reqUrl, body, sessionUser);
      const guildState = getOrCreateGuildState(targetGuildId);
      guildState.panelDesign = {
        ...guildState.panelDesign,
        title: sanitizeText(body.title, DEFAULT_PANEL_DESIGN.title),
        description: sanitizeText(body.description, DEFAULT_PANEL_DESIGN.description),
        footerText: sanitizeText(body.footerText, DEFAULT_PANEL_DESIGN.footerText),
        imageUrl: sanitizeText(body.imageUrl, "")
      };
      guildState.buyerRoleId = sanitizeSnowflakeId(body.buyerRoleId || "");
      saveAppState();
      return sendJson(res, 200, { ok: true });
    }

    if (method === "POST" && pathname === "/api/panel/send") {
      const body = await readJsonBody(req);
      const targetGuildId = resolveRequestGuildId(req, reqUrl, body, sessionUser);
      const guildState = getOrCreateGuildState(targetGuildId);
      const channelId = sanitizeSnowflakeId(body.channelId || guildState.panelChannelId);
      if (!channelId) {
        return sendJson(res, 400, { ok: false, error: "Please select a target Discord channel." });
      }
      guildState.panelDesign = {
        ...guildState.panelDesign,
        title: sanitizeText(body.title, DEFAULT_PANEL_DESIGN.title),
        description: sanitizeText(body.description, DEFAULT_PANEL_DESIGN.description),
        footerText: sanitizeText(body.footerText, DEFAULT_PANEL_DESIGN.footerText),
        imageUrl: sanitizeText(body.imageUrl, "")
      };
      guildState.buyerRoleId = sanitizeSnowflakeId(body.buyerRoleId || "");
      guildState.panelChannelId = channelId;

      const msgPayload = buildDiscordPanelPayload(guildState, baseUrl);
      const sent = await discordApiRequest(`/channels/${channelId}/messages`, "POST", msgPayload);
      if (sent && sent.data && sent.data.id) {
        guildState.panelMessageId = String(sent.data.id);
      }
      appendGuildLog(guildState, "PANEL_SENT", (sessionUser && sessionUser.username) || "Admin", `Sent panel to #${channelId}`);
      saveAppState();
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { ok: false, error: "Endpoint not found" });
  } catch (err) {
    console.error("[ARX AUTH] Request error:", err);
    return sendJson(res, 500, { ok: false, error: err.message || "Internal server error" });
  }
});

server.listen(PORT, async () => {
  console.log(`[ARX AUTH] Server running on port ${PORT}`);
  await fetchBotUserIdentity();
  await syncBotGuildsList();
  connectDiscordGateway();
});
