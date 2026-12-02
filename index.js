const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { URL } = require("url");

// ============================================================================
// ARX AUTH CONFIGURATION & CONSTANTS
// ============================================================================
const BRAND_NAME = "ARX AUTH";
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DB_FILE = path.join(DATA_DIR, "arx_auth_db.json");

const DISCORD_TOKEN = (process.env.DISCORD_TOKEN || "").trim();
const DISCORD_CLIENT_ID = (process.env.DISCORD_CLIENT_ID || "").trim();
const DISCORD_CLIENT_SECRET = (process.env.DISCORD_CLIENT_SECRET || "").trim();
const DISCORD_GUILD_ID = (process.env.DISCORD_GUILD_ID || "").trim();
const OWNER_DISCORD_ID = (process.env.OWNER_DISCORD_ID || "").trim();

const BASE_URL_ENV = (process.env.BASE_URL || "").trim().replace(/\/+$/, "");
const SESSION_SECRET =
  process.env.SESSION_SECRET ||
  crypto.createHash("sha256").update(`${BRAND_NAME}:${DISCORD_TOKEN || "local"}`).digest("hex");

// ============================================================================
// DEFAULT DATABASE STATE
// ============================================================================
const DEFAULT_PLANS = [
  {
    id: "plan_free",
    name: "Starter",
    price: "0",
    billing: "Free",
    maxScripts: 2,
    maxKeys: 25,
    hwidResetLimit: 2,
    obfuscationLevel: "Standard VM",
    description: "Essential ARX AUTH protection for small Roblox scripts."
  },
  {
    id: "plan_pro",
    name: "Pro Auth",
    price: "14.99",
    billing: "Monthly",
    maxScripts: 15,
    maxKeys: 500,
    hwidResetLimit: 10,
    obfuscationLevel: "Heavy Multi-Layer VM",
    description: "Full HWID lock, Discord panel controls, and fast key generation."
  },
  {
    id: "plan_enterprise",
    name: "Enterprise",
    price: "49.99",
    billing: "Monthly",
    maxScripts: 100,
    maxKeys: 10000,
    hwidResetLimit: 999,
    obfuscationLevel: "Maximum Polymorphic VM",
    description: "Unlimited scale, priority support, and custom plan controls."
  }
];

const DEFAULT_PANEL_DESIGN = {
  title: "ARX AUTH — Control Panel",
  description: "Verify your Discord ID and claim or manage your HWID-locked script key.",
  color: 0x8b5cf6,
  imageUrl: "",
  thumbnailUrl: "",
  footerText: "ARX AUTH • Protected Loader & HWID Security",
  buttons: {
    getKey: { enabled: true, label: "Get Key" },
    redeemKey: { enabled: true, label: "Redeem Key" },
    resetHwid: { enabled: true, label: "Reset HWID" },
    getScript: { enabled: true, label: "Get Script" },
    checkId: { enabled: true, label: "My ID" }
  }
};

const createInitialDb = () => ({
  scripts: [],
  keys: [],
  users: {},
  plans: DEFAULT_PLANS.map((p) => ({ ...p })),
  authorizedAdminIds: OWNER_DISCORD_ID ? [OWNER_DISCORD_ID] : [],
  panelDesign: {
    ...DEFAULT_PANEL_DESIGN,
    buttons: {
      getKey: { ...DEFAULT_PANEL_DESIGN.buttons.getKey },
      redeemKey: { ...DEFAULT_PANEL_DESIGN.buttons.redeemKey },
      resetHwid: { ...DEFAULT_PANEL_DESIGN.buttons.resetHwid },
      getScript: { ...DEFAULT_PANEL_DESIGN.buttons.getScript },
      checkId: { ...DEFAULT_PANEL_DESIGN.buttons.checkId }
    }
  },
  auditLogs: []
});

// ============================================================================
// STORAGE & PERSISTENCE HELPERS
// ============================================================================
const ensureDataDir = () => {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
  } catch (err) {
    console.error("[ARX AUTH] Failed to create data directory:", err);
  }
};

const loadDb = () => {
  ensureDataDir();
  const fallback = createInitialDb();
  try {
    if (!fs.existsSync(DB_FILE)) {
      fs.writeFileSync(DB_FILE, JSON.stringify(fallback, null, 2), "utf8");
      return fallback;
    }
    const raw = fs.readFileSync(DB_FILE, "utf8");
    const parsed = JSON.parse(raw);
    return {
      scripts: Array.isArray(parsed.scripts) ? parsed.scripts : [],
      keys: Array.isArray(parsed.keys) ? parsed.keys : [],
      users: parsed.users && typeof parsed.users === "object" ? parsed.users : {},
      plans: Array.isArray(parsed.plans) && parsed.plans.length ? parsed.plans : fallback.plans,
      authorizedAdminIds: Array.isArray(parsed.authorizedAdminIds)
        ? Array.from(new Set([...parsed.authorizedAdminIds.map(String), ...(OWNER_DISCORD_ID ? [OWNER_DISCORD_ID] : [])]))
        : fallback.authorizedAdminIds,
      panelDesign: {
        ...fallback.panelDesign,
        ...(parsed.panelDesign || {}),
        buttons: {
          ...fallback.panelDesign.buttons,
          ...((parsed.panelDesign && parsed.panelDesign.buttons) || {})
        }
      },
      auditLogs: Array.isArray(parsed.auditLogs) ? parsed.auditLogs : []
    };
  } catch (err) {
    console.error("[ARX AUTH] Failed to load database, using initial state:", err);
    return fallback;
  }
};

const db = loadDb();

const saveDb = () => {
  try {
    ensureDataDir();
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), "utf8");
  } catch (err) {
    console.error("[ARX AUTH] Failed to save database:", err);
  }
};

const addAuditLog = (actorId, action, details) => {
  db.auditLogs.unshift({
    id: `log_${crypto.randomBytes(5).toString("hex")}`,
    actorId: String(actorId || "system"),
    action: String(action || "event"),
    details: String(details || ""),
    timestamp: new Date().toISOString()
  });
  if (db.auditLogs.length > 250) {
    db.auditLogs.length = 250;
  }
  saveDb();
};

// ============================================================================
// ID CONTROL, PLANS & USER PROFILE HELPERS
// ============================================================================
const isAdminId = (discordId) => {
  const idStr = String(discordId || "").trim();
  if (!idStr) return false;
  if (OWNER_DISCORD_ID && idStr === OWNER_DISCORD_ID) return true;
  return db.authorizedAdminIds.includes(idStr);
};

const getOrCreateUser = (discordId, profile = {}) => {
  const idStr = String(discordId || "").trim();
  if (!db.users[idStr]) {
    db.users[idStr] = {
      id: idStr,
      username: profile.username || `User_${idStr.slice(-4)}`,
      globalName: profile.globalName || profile.username || `User_${idStr.slice(-4)}`,
      avatar: profile.avatar || "",
      planId: "plan_free",
      createdAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
      hwidResetsUsed: 0
    };
    saveDb();
  } else {
    if (profile.username) db.users[idStr].username = profile.username;
    if (profile.globalName) db.users[idStr].globalName = profile.globalName;
    if (profile.avatar !== undefined) db.users[idStr].avatar = profile.avatar;
    if (!db.users[idStr].planId) db.users[idStr].planId = "plan_free";
    db.users[idStr].lastSeenAt = new Date().toISOString();
    saveDb();
  }
  return db.users[idStr];
};

const getUserPlan = (discordId) => {
  const user = getOrCreateUser(discordId);
  return db.plans.find((p) => p.id === user.planId) || db.plans[0] || DEFAULT_PLANS[0];
};

// ============================================================================
// MULTI-LAYER LUA VM OBFUSCATOR & HWID LOCK LOADER
// ============================================================================
const escapeLuaString = (str) =>
  String(str || "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");

const obfuscateLuaSource = (sourceCode, level = "Heavy Multi-Layer VM") => {
  const raw = String(sourceCode || "");
  const bytes = Buffer.from(raw, "utf8");
  const xorKey = crypto.randomInt(17, 239);
  const encodedBytes = [];
  for (let i = 0; i < bytes.length; i += 1) {
    const shift = level.includes("Maximum") ? (i * 7) % 31 : (i * 3) % 13;
    encodedBytes.push(((bytes[i] ^ xorKey) + shift) % 256);
  }
  const arrayLiteral = encodedBytes.join(",");
  const isMax = level.includes("Maximum");
  const isHeavy = level.includes("Heavy") || isMax;

  return [
    `-- [[ ${BRAND_NAME} PROTECTED LUA LOADER (${level}) ]]`,
    `local _ARX_K = ${xorKey}`,
    `local _ARX_M = ${isMax ? 7 : isHeavy ? 3 : 0}`,
    `local _ARX_B = {${arrayLiteral}}`,
    `local function _ARX_DEC(tbl, k, step)`,
    `  local out = {}`,
    `  for i = 1, #tbl do`,
    `    local sh = step > 0 and (((i - 1) * step) % ${isMax ? 31 : 13}) or 0`,
    `    local v = (tbl[i] - sh) % 256`,
    `    out[i] = string.char(bit32 and bit32.bxor(v, k) or v)`,
    `  end`,
    `  return table.concat(out)`,
    `end`,
    `local _ARX_SRC = _ARX_DEC(_ARX_B, _ARX_K, _ARX_M)`,
    `local _ARX_FN = (loadstring or load)(_ARX_SRC, "@${BRAND_NAME}_VM")`,
    `if not _ARX_FN then error("[${BRAND_NAME}] Failed to initialize protected payload.") end`,
    `return _ARX_FN()`
  ].join("\n");
};

const buildProtectedLoaderScript = (baseUrl, scriptObj, keyObj, discordId) => {
  const loaderUrl = `${baseUrl}/loader/${encodeURIComponent(scriptObj.id)}?key=${encodeURIComponent(
    keyObj.key
  )}&uid=${encodeURIComponent(String(discordId || keyObj.ownerId || ""))}`;

  return [
    `-- [[ ${BRAND_NAME} HWID-LOCKED LOADER ]]`,
    `-- Script: ${scriptObj.name} (v${scriptObj.version})`,
    `getgenv().ARX_AUTH_KEY = "${escapeLuaString(keyObj.key)}"`,
    `getgenv().ARX_DISCORD_ID = "${escapeLuaString(String(discordId || keyObj.ownerId || ""))}"`,
    `local _HWID = tostring((gethwid and gethwid()) or (syn and syn.request and game:GetService("RbxAnalyticsService"):GetClientId()) or game:GetService("RbxAnalyticsService"):GetClientId())`,
    `local _URL = "${escapeLuaString(loaderUrl)}&hwid=" .. game:GetService("HttpService"):UrlEncode(_HWID)`,
    `local _RES = game:HttpGet(_URL)`,
    `local _FN, _ERR = (loadstring or load)(_RES, "@${BRAND_NAME}_LOADER")`,
    `if not _FN then return warn("[${BRAND_NAME}] Loader error: " .. tostring(_ERR)) end`,
    `return _FN()`
  ].join("\n");
};

// ============================================================================
// SESSION COOKIE HELPERS
// ============================================================================
const parseCookies = (req) => {
  const header = req.headers.cookie || "";
  const map = {};
  header.split(";").forEach((part) => {
    const idx = part.indexOf("=");
    if (idx > -1) {
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      map[k] = decodeURIComponent(v);
    }
  });
  return map;
};

const signSession = (payloadObj) => {
  const dataB64 = Buffer.from(JSON.stringify(payloadObj), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", SESSION_SECRET).update(dataB64).digest("base64url");
  return `${dataB64}.${sig}`;
};

const verifySession = (token) => {
  try {
    if (!token || !token.includes(".")) return null;
    const [dataB64, sig] = token.split(".");
    const expected = crypto.createHmac("sha256", SESSION_SECRET).update(dataB64).digest("base64url");
    if (sig.length !== expected.length) return null;
    if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
    const parsed = JSON.parse(Buffer.from(dataB64, "base64url").toString("utf8"));
    if (!parsed || !parsed.discordId || (parsed.exp && Date.now() > parsed.exp)) return null;
    return parsed;
  } catch (_) {
    return null;
  }
};

const getBaseUrl = (req) => {
  if (BASE_URL_ENV) return BASE_URL_ENV;
  const proto = req.headers["x-forwarded-proto"] || "http";
  const host = req.headers["x-forwarded-host"] || req.headers.host || `localhost:${PORT}`;
  return `${proto}://${host}`;
};

// ============================================================================
// DISCORD REST & SLASH COMMANDS + AUTOCOMPLETE + ID CHECK
// ============================================================================
const discordApiRequest = async (method, endpoint, bodyObj = null) => {
  if (!DISCORD_TOKEN) {
    throw new Error("DISCORD_TOKEN is not configured.");
  }
  const url = `https://discord.com/api/v10${endpoint}`;
  const options = {
    method,
    headers: {
      Authorization: `Bot ${DISCORD_TOKEN}`,
      "Content-Type": "application/json"
    }
  };
  if (bodyObj !== null) {
    options.body = JSON.stringify(bodyObj);
  }
  const resp = await fetch(url, options);
  const text = await resp.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch (_) {
    json = { raw: text };
  }
  if (!resp.ok) {
    throw new Error(`Discord API ${method} ${endpoint} failed (${resp.status}): ${JSON.stringify(json)}`);
  }
  return json;
};

const SLASH_COMMANDS = [
  {
    name: "panel",
    description: "Send the ARX AUTH control panel with script selection.",
    options: [
      {
        name: "script",
        description: "Select a script from your ARX AUTH dashboard",
        type: 3, // STRING
        required: false,
        autocomplete: true
      },
      {
        name: "channel",
        description: "Target channel ID (defaults to current channel)",
        type: 3, // STRING
        required: false
      }
    ]
  },
  {
    name: "id",
    description: "Check and display a Discord User ID in the server.",
    options: [
      {
        name: "user",
        description: "Target Discord user to inspect ID for",
        type: 6, // USER
        required: false
      },
      {
        name: "raw_id",
        description: "Or type/paste a Discord ID directly",
        type: 3, // STRING
        required: false
      }
    ]
  }
];

const registerSlashCommands = async () => {
  if (!DISCORD_TOKEN || !DISCORD_CLIENT_ID) {
    console.log(`[${BRAND_NAME}] Skipping Discord slash command registration (missing token or client ID).`);
    return;
  }
  try {
    if (DISCORD_GUILD_ID) {
      await discordApiRequest(
        "PUT",
        `/applications/${DISCORD_CLIENT_ID}/guilds/${DISCORD_GUILD_ID}/commands`,
        SLASH_COMMANDS
      );
      console.log(`[${BRAND_NAME}] Registered guild slash commands for guild ${DISCORD_GUILD_ID}.`);
    } else {
      await discordApiRequest("PUT", `/applications/${DISCORD_CLIENT_ID}/commands`, SLASH_COMMANDS);
      console.log(`[${BRAND_NAME}] Registered global slash commands.`);
    }
  } catch (err) {
    console.error(`[${BRAND_NAME}] Slash command registration failed:`, err.message);
  }
};

const getAvailableScriptsForGuild = (guildId) => {
  if (!guildId) return db.scripts;
  const matching = db.scripts.filter((s) => !s.guildId || String(s.guildId) === String(guildId));
  return matching.length ? matching : db.scripts;
};

const buildPanelPayload = (selectedScriptId = "", guildId = "") => {
  const design = db.panelDesign;
  const scriptObj =
    db.scripts.find((s) => s.id === selectedScriptId) ||
    getAvailableScriptsForGuild(guildId)[0] ||
    null;

  const embed = {
    title: design.title || `${BRAND_NAME} — Control Panel`,
    description: `${design.description || ""}\n\n**Active Script:** ${
      scriptObj ? `\`${scriptObj.name}\` (v${scriptObj.version})` : "Any Dashboard Script"
    }`,
    color: Number(design.color) || 0x8b5cf6,
    footer: { text: design.footerText || `${BRAND_NAME} • Protected HWID System` },
    timestamp: new Date().toISOString()
  };
  if (design.imageUrl) embed.image = { url: design.imageUrl };
  if (design.thumbnailUrl) embed.thumbnail = { url: design.thumbnailUrl };

  const scriptTag = scriptObj ? scriptObj.id : "any";
  const row = { type: 1, components: [] };

  if (design.buttons.getKey && design.buttons.getKey.enabled !== false) {
    row.components.push({
      type: 2,
      style: 1,
      label: design.buttons.getKey.label || "Get Key",
      custom_id: `arx_get_key:${scriptTag}`
    });
  }
  if (design.buttons.redeemKey && design.buttons.redeemKey.enabled !== false) {
    row.components.push({
      type: 2,
      style: 3,
      label: design.buttons.redeemKey.label || "Redeem Key",
      custom_id: `arx_redeem_key:${scriptTag}`
    });
  }
  if (design.buttons.resetHwid && design.buttons.resetHwid.enabled !== false) {
    row.components.push({
      type: 2,
      style: 4,
      label: design.buttons.resetHwid.label || "Reset HWID",
      custom_id: `arx_reset_hwid:${scriptTag}`
    });
  }
  if (design.buttons.getScript && design.buttons.getScript.enabled !== false) {
    row.components.push({
      type: 2,
      style: 2,
      label: design.buttons.getScript.label || "Get Script",
      custom_id: `arx_get_script:${scriptTag}`
    });
  }
  if (design.buttons.checkId && design.buttons.checkId.enabled !== false) {
    row.components.push({
      type: 2,
      style: 2,
      label: design.buttons.checkId.label || "My ID",
      custom_id: `arx_check_id:${scriptTag}`
    });
  }

  return {
    embeds: [embed],
    components: row.components.length ? [row] : []
  };
};

const generateKeyRecord = (scriptId, ownerDiscordId, daysValid = 30) => {
  const keyStr = `ARX-${crypto.randomBytes(3).toString("hex").toUpperCase()}-${crypto
    .randomBytes(3)
    .toString("hex")
    .toUpperCase()}`;
  const rec = {
    id: `key_${crypto.randomBytes(5).toString("hex")}`,
    key: keyStr,
    scriptId: scriptId || (db.scripts[0] ? db.scripts[0].id : ""),
    ownerId: String(ownerDiscordId || ""),
    hwid: "",
    createdAt: new Date().toISOString(),
    expiresAt: daysValid > 0 ? new Date(Date.now() + daysValid * 86400000).toISOString() : null,
    active: true
  };
  db.keys.unshift(rec);
  saveDb();
  return rec;
};

const handleInteraction = async (interaction, baseUrl) => {
  const actor = interaction.member?.user || interaction.user || {};
  const actorId = String(actor.id || "");
  const guildId = String(interaction.guild_id || DISCORD_GUILD_ID || "");

  if (actorId) {
    getOrCreateUser(actorId, {
      username: actor.username,
      globalName: actor.global_name,
      avatar: actor.avatar
    });
  }

  // AUTOCOMPLETE FOR /panel script:
  if (interaction.type === 4) {
    const focused = (interaction.data?.options || []).find((o) => o.focused);
    const query = String(focused?.value || "").toLowerCase();
    const candidates = getAvailableScriptsForGuild(guildId);
    const choices = candidates
      .filter((s) => !query || s.name.toLowerCase().includes(query) || s.id.toLowerCase().includes(query))
      .slice(0, 25)
      .map((s) => ({
        name: `${s.name} (v${s.version})`.slice(0, 100),
        value: s.id
      }));

    return {
      type: 8,
      data: { choices }
    };
  }

  // SLASH COMMANDS (/panel and /id)
  if (interaction.type === 2) {
    const cmdName = interaction.data?.name;
    if (cmdName === "panel") {
      if (!isAdminId(actorId)) {
        return {
          type: 4,
          data: {
            flags: 64,
            content: `❌ **${BRAND_NAME} Access Denied:** Your Discord ID (\`${actorId}\`) is not authorized to send panels.`
          }
        };
      }
      const opts = interaction.data?.options || [];
      const scriptOpt = opts.find((o) => o.name === "script");
      const channelOpt = opts.find((o) => o.name === "channel");
      const targetChannelId = String(channelOpt?.value || interaction.channel_id || "").trim();
      const payload = buildPanelPayload(scriptOpt?.value || "", guildId);

      if (targetChannelId && targetChannelId !== String(interaction.channel_id || "")) {
        await discordApiRequest("POST", `/channels/${targetChannelId}/messages`, payload);
        return {
          type: 4,
          data: {
            flags: 64,
            content: `✅ **${BRAND_NAME}** panel sent to <#${targetChannelId}>.`
          }
        };
      }

      return {
        type: 4,
        data: payload
      };
    }

    if (cmdName === "id") {
      const opts = interaction.data?.options || [];
      const userOpt = opts.find((o) => o.name === "user");
      const rawIdOpt = opts.find((o) => o.name === "raw_id");
      const resolvedUser =
        (userOpt?.value && interaction.data?.resolved?.users?.[userOpt.value]) || null;
      const targetId = String(userOpt?.value || rawIdOpt?.value || actorId).trim();
      const plan = getUserPlan(targetId);
      const adminFlag = isAdminId(targetId);

      return {
        type: 4,
        data: {
          embeds: [
            {
              title: `${BRAND_NAME} — Discord ID Lookup`,
              color: 0x8b5cf6,
              fields: [
                { name: "Discord User ID", value: `\`${targetId}\``, inline: true },
                { name: "Role", value: adminFlag ? "Authorized Admin" : "Standard User", inline: true },
                { name: "Current Plan", value: `\`${plan.name}\``, inline: true },
                ...(resolvedUser
                  ? [{ name: "Account", value: `<@${resolvedUser.id}> (\`${resolvedUser.username}\`)`, inline: false }]
                  : [])
              ],
              footer: { text: `${BRAND_NAME} • Verified ID System` },
              timestamp: new Date().toISOString()
            }
          ]
        }
      };
    }
  }

  // BUTTON INTERACTIONS
  if (interaction.type === 3) {
    const customId = String(interaction.data?.custom_id || "");
    const [action, scriptTag] = customId.split(":");
    const scriptObj =
      db.scripts.find((s) => s.id === scriptTag) ||
      getAvailableScriptsForGuild(guildId)[0] ||
      null;

    if (action === "arx_check_id") {
      const plan = getUserPlan(actorId);
      return {
        type: 4,
        data: {
          flags: 64,
          content: `🆔 **${BRAND_NAME} ID Check**\n• Your Discord ID: \`${actorId}\`\n• Server ID: \`${guildId || "DM"}\`\n• Plan: **${plan.name}**`
        }
      };
    }

    if (action === "arx_get_key") {
      if (!scriptObj) {
        return {
          type: 4,
          data: { flags: 64, content: `❌ No script found in **${BRAND_NAME}** dashboard.` }
        };
      }
      if (!scriptObj.keyless) {
        const existing = db.keys.find(
          (k) => k.scriptId === scriptObj.id && String(k.ownerId) === actorId && k.active
        );
        const keyRec = existing || generateKeyRecord(scriptObj.id, actorId, 30);
        addAuditLog(actorId, "discord_get_key", `Issued key ${keyRec.key} for ${scriptObj.name}`);
        return {
          type: 4,
          data: {
            flags: 64,
            content: `🔑 **${BRAND_NAME} Key Issued**\n• Discord ID: \`${actorId}\`\n• Script: **${scriptObj.name}**\n• Key: \`${keyRec.key}\`\n• HWID Lock: ${
              keyRec.hwid ? `Bound to \`${keyRec.hwid}\`` : "Unbound (locks to your first device on first run)"
            }`
          }
        };
      }
    }

    if (action === "arx_redeem_key") {
      return {
        type: 9,
        data: {
          custom_id: `arx_modal_redeem:${scriptTag || "any"}`,
          title: `${BRAND_NAME} — Redeem & Bind Key`,
          components: [
            {
              type: 1,
              components: [
                {
                  type: 4,
                  custom_id: "key_input",
                  label: "Enter your ARX AUTH Key",
                  style: 1,
                  required: true,
                  placeholder: "ARX-XXXXXX-XXXXXX"
                }
              ]
            }
          ]
        }
      };
    }

    if (action === "arx_reset_hwid") {
      const userKeys = db.keys.filter((k) => String(k.ownerId) === actorId);
      if (!userKeys.length) {
        return {
          type: 4,
          data: {
            flags: 64,
            content: `❌ No keys found bound to Discord ID \`${actorId}\`.`
          }
        };
      }
      userKeys.forEach((k) => {
        k.hwid = "";
      });
      const uRec = getOrCreateUser(actorId);
      uRec.hwidResetsUsed = Number(uRec.hwidResetsUsed || 0) + 1;
      saveDb();
      addAuditLog(actorId, "discord_hwid_reset", `Reset HWID for ${userKeys.length} key(s)`);
      return {
        type: 4,
        data: {
          flags: 64,
          content: `♻️ **${BRAND_NAME} HWID Reset Complete**\n• Discord ID: \`${actorId}\`\n• Reset Keys: **${userKeys.length}**\n• Your key(s) will lock onto your **first device** when you next execute the script.`
        }
      };
    }

    if (action === "arx_get_script") {
      if (!scriptObj) {
        return {
          type: 4,
          data: { flags: 64, content: `❌ No script available in **${BRAND_NAME}**.` }
        };
      }
      let keyRec = db.keys.find(
        (k) => k.scriptId === scriptObj.id && String(k.ownerId) === actorId && k.active
      );
      if (!keyRec) {
        keyRec = generateKeyRecord(scriptObj.id, actorId, 30);
      }
      const loaderCode = buildProtectedLoaderScript(baseUrl, scriptObj, keyRec, actorId);
      return {
        type: 4,
        data: {
          flags: 64,
          content: `📜 **${BRAND_NAME} Loader — ${scriptObj.name} (v${scriptObj.version})**\n• Bound Discord ID: \`${actorId}\`\n\`\`\`lua\n${loaderCode}\n\`\`\``
        }
      };
    }
  }

  // MODAL SUBMIT INTERACTIONS
  if (interaction.type === 5) {
    const customId = String(interaction.data?.custom_id || "");
    if (customId.startsWith("arx_modal_redeem:")) {
      const submittedKey =
        interaction.data?.components?.[0]?.components?.[0]?.value?.trim() || "";
      const keyRec = db.keys.find((k) => k.key.toUpperCase() === submittedKey.toUpperCase());
      if (!keyRec || !keyRec.active) {
        return {
          type: 4,
          data: { flags: 64, content: `❌ Invalid or inactive **${BRAND_NAME}** key.` }
        };
      }
      if (keyRec.ownerId && String(keyRec.ownerId) !== actorId) {
        return {
          type: 4,
          data: {
            flags: 64,
            content: `❌ **ID Mismatch:** This key belongs to Discord ID \`${keyRec.ownerId}\`, not \`${actorId}\`.`
          }
        };
      }
      keyRec.ownerId = actorId;
      saveDb();
      const targetScript =
        db.scripts.find((s) => s.id === keyRec.scriptId) || db.scripts[0] || null;
      const loaderCode = targetScript
        ? buildProtectedLoaderScript(baseUrl, targetScript, keyRec, actorId)
        : `-- Key bound to ${actorId}: ${keyRec.key}`;

      return {
        type: 4,
        data: {
          flags: 64,
          content: `✅ **Key Verified & Bound to Discord ID \`${actorId}\`**\n\`\`\`lua\n${loaderCode}\n\`\`\``
        }
      };
    }
  }

  return {
    type: 4,
    data: { flags: 64, content: `ℹ️ ${BRAND_NAME} interaction received.` }
  };
};

// ============================================================================
// DASHBOARD HTML (DARK PURPLE & BLACK, ?admin=1 PLAN MANAGER, BUTTON CONFIG)
// ============================================================================
const renderDashboardHtml = (sessionUser, baseUrl, isAdminMode) => {
  const discordId = sessionUser ? String(sessionUser.discordId) : "GUEST_ID";
  const displayName = sessionUser
    ? sessionUser.globalName || sessionUser.username || `User_${discordId.slice(-4)}`
    : "Guest User";
  const userObj = sessionUser ? getOrCreateUser(discordId) : null;
  const currentPlan = sessionUser ? getUserPlan(discordId) : DEFAULT_PLANS[0];

  const initialPayload = JSON.stringify({
    brandName: BRAND_NAME,
    baseUrl,
    isAdminMode: Boolean(isAdminMode),
    isAuthorizedAdmin: sessionUser ? isAdminId(discordId) : false,
    sessionUser: sessionUser
      ? {
          discordId,
          username: sessionUser.username || "",
          globalName: displayName,
          avatar: sessionUser.avatar || "",
          planId: currentPlan.id,
          hwidResetsUsed: userObj ? Number(userObj.hwidResetsUsed || 0) : 0
        }
      : null,
    scripts: db.scripts,
    keys: db.keys,
    plans: db.plans,
    authorizedAdminIds: db.authorizedAdminIds,
    panelDesign: db.panelDesign,
    auditLogs: db.auditLogs
  }).replace(/</g, "\\u003c");

  return `<!DOCTYPE html>
<html lang="en" class="dark">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>ARX AUTH — Script Protection & HWID Dashboard</title>
  <style>
    :root {
      --bg-primary: #07050c;
      --bg-elevated: #0e0a18;
      --bg-card: #130d21;
      --bg-input: #19112c;
      --border-subtle: rgba(168, 85, 247, 0.22);
      --border-strong: rgba(192, 132, 252, 0.45);
      --text-primary: #f5f3ff;
      --text-secondary: #b8aed6;
      --accent-purple: #8b5cf6;
      --accent-purple-bright: #a855f7;
      --accent-glow: rgba(139, 92, 246, 0.35);
      --success: #22c55e;
      --danger: #ef4444;
      --warning: #eab308;
    }

    * { box-sizing: border-box; margin: 0; padding: 0; }

    body {
      font-family: Inter, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: radial-gradient(circle at 15% 10%, rgba(139, 92, 246, 0.16), transparent 45%),
                  radial-gradient(circle at 85% 0%, rgba(168, 85, 247, 0.12), transparent 40%),
                  var(--bg-primary);
      color: var(--text-primary);
      min-height: 100vh;
      line-height: 1.5;
    }

    .app-shell {
      display: flex;
      min-height: 100vh;
    }

    .sidebar {
      width: 265px;
      background: var(--bg-elevated);
      border-right: 1px solid var(--border-subtle);
      padding: 22px 16px;
      display: flex;
      flex-direction: column;
      gap: 18px;
      flex-shrink: 0;
    }

    .brand-box {
      display: flex;
      align-items: center;
      gap: 12px;
      padding: 10px 12px;
      border-radius: 14px;
      background: linear-gradient(135deg, rgba(139, 92, 246, 0.22), rgba(19, 13, 33, 0.9));
      border: 1px solid var(--border-strong);
      box-shadow: 0 0 24px var(--accent-glow);
    }

    .brand-badge {
      width: 38px;
      height: 38px;
      border-radius: 10px;
      background: linear-gradient(135deg, #a855f7, #6d28d9);
      display: flex;
      align-items: center;
      justify-content: center;
      font-weight: 800;
      font-size: 14px;
      color: #ffffff;
      letter-spacing: 0.5px;
    }

    .brand-title { font-size: 16px; font-weight: 800; letter-spacing: 0.6px; }
    .brand-sub { font-size: 11px; color: var(--text-secondary); }

    .nav-list { display: flex; flex-direction: column; gap: 6px; }

    .nav-btn {
      width: 100%;
      text-align: left;
      background: transparent;
      border: 1px solid transparent;
      color: var(--text-secondary);
      padding: 10px 13px;
      border-radius: 11px;
      font-size: 13.5px;
      font-weight: 600;
      cursor: pointer;
      transition: all 0.16s ease;
    }

    .nav-btn:hover {
      background: rgba(139, 92, 246, 0.12);
      color: var(--text-primary);
    }

    .nav-btn.active {
      background: linear-gradient(90deg, rgba(139, 92, 246, 0.28), rgba(139, 92, 246, 0.08));
      border-color: var(--border-strong);
      color: #ffffff;
      box-shadow: 0 0 18px rgba(139, 92, 246, 0.22);
    }

    .profile-card {
      margin-top: auto;
      background: var(--bg-card);
      border: 1px solid var(--border-subtle);
      border-radius: 14px;
      padding: 14px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }

    .profile-name { font-weight: 700; font-size: 14px; }
    .profile-id { font-size: 12px; color: var(--text-secondary); font-family: monospace; }
    .plan-pill {
      display: inline-block;
      align-self: flex-start;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 700;
      background: rgba(168, 85, 247, 0.22);
      color: #e9d5ff;
      border: 1px solid rgba(192, 132, 252, 0.45);
    }

    .main-area {
      flex: 1;
      padding: 26px;
      max-width: 1280px;
      width: 100%;
      margin: 0 auto;
    }

    .top-bar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 14px;
      margin-bottom: 22px;
    }

    .page-heading { font-size: 22px; font-weight: 800; }
    .page-desc { font-size: 13px; color: var(--text-secondary); }

    .actions-row { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; }

    .btn {
      padding: 9px 15px;
      border-radius: 10px;
      border: 1px solid var(--border-strong);
      background: var(--bg-card);
      color: var(--text-primary);
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      transition: all 0.15s ease;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      gap: 6px;
    }

    .btn:hover { background: rgba(139, 92, 246, 0.22); }

    .btn-primary {
      background: linear-gradient(135deg, #8b5cf6, #6d28d9);
      border-color: #c084fc;
      color: #ffffff;
    }

    .btn-primary:hover { filter: brightness(1.08); }

    .btn-danger {
      background: rgba(239, 68, 68, 0.16);
      border-color: rgba(239, 68, 68, 0.45);
      color: #fca5a5;
    }

    .grid-2 {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(340px, 1fr));
      gap: 18px;
    }

    .grid-3 {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 16px;
      margin-bottom: 20px;
    }

    .card {
      background: var(--bg-card);
      border: 1px solid var(--border-subtle);
      border-radius: 16px;
      padding: 18px;
      margin-bottom: 18px;
    }

    .card-title { font-size: 15px; font-weight: 700; margin-bottom: 12px; }
    .stat-val { font-size: 26px; font-weight: 800; color: #e9d5ff; }
    .stat-lbl { font-size: 12px; color: var(--text-secondary); }

    .form-group { margin-bottom: 12px; }
    label { display: block; font-size: 12px; font-weight: 600; color: var(--text-secondary); margin-bottom: 5px; }

    input, select, textarea {
      width: 100%;
      padding: 10px 12px;
      border-radius: 10px;
      border: 1px solid var(--border-subtle);
      background: var(--bg-input);
      color: var(--text-primary);
      font-size: 13px;
      outline: none;
    }

    input:focus, select:focus, textarea:focus { border-color: var(--accent-purple-bright); }
    textarea { min-height: 120px; font-family: monospace; resize: vertical; }

    .checkbox-row {
      display: flex;
      align-items: center;
      gap: 8px;
      font-size: 13px;
      margin-bottom: 10px;
    }
    .checkbox-row input[type="checkbox"] { width: auto; }

    .list-item {
      border: 1px solid var(--border-subtle);
      background: var(--bg-elevated);
      border-radius: 12px;
      padding: 14px;
      margin-bottom: 12px;
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 12px;
      flex-wrap: wrap;
    }

    .item-meta { font-size: 12px; color: var(--text-secondary); margin-top: 4px; }
    .code-box {
      background: #07050c;
      border: 1px solid var(--border-subtle);
      border-radius: 10px;
      padding: 10px;
      font-family: monospace;
      font-size: 12px;
      color: #ddd6fe;
      overflow-x: auto;
      white-space: pre-wrap;
      margin-top: 8px;
    }

    .toast-bar {
      position: fixed;
      bottom: 20px;
      right: 20px;
      z-index: 999;
      background: #1e1338;
      border: 1px solid #c084fc;
      color: #ffffff;
      padding: 12px 16px;
      border-radius: 12px;
      font-size: 13px;
      box-shadow: 0 8px 28px rgba(0, 0, 0, 0.55);
      display: none;
    }

    .hidden { display: none !important; }

    @media (max-width: 860px) {
      .app-shell { flex-direction: column; }
      .sidebar { width: 100%; }
    }
  </style>
</head>
<body>
  <div class="app-shell">
    <aside class="sidebar">
      <div class="brand-box">
        <div class="brand-badge">ARX</div>
        <div>
          <div class="brand-title">ARX AUTH</div>
          <div class="brand-sub">HWID & Lua VM Suite</div>
        </div>
      </div>

      <nav class="nav-list">
        <button class="nav-btn active" data-tab="overview">Overview</button>
        <button class="nav-btn" data-tab="scripts">Scripts & Update</button>
        <button class="nav-btn" data-tab="keys">Keys & HWID Lock</button>
        <button class="nav-btn" data-tab="panel">Panel Designer</button>
        <button class="nav-btn" data-tab="plans">Plans & Profile</button>
        <button class="nav-btn" data-tab="idcontrol">ID Access Control</button>
      </nav>

      <div class="profile-card">
        <div class="profile-name" id="sidebarUserName">Guest User</div>
        <div class="profile-id" id="sidebarUserId">ID: GUEST_ID</div>
        <div class="plan-pill" id="sidebarPlanBadge">Starter</div>
      </div>
    </aside>

    <main class="main-area">
      <div class="top-bar">
        <div>
          <h1 class="page-heading" id="pageTitle">ARX AUTH Dashboard</h1>
          <p class="page-desc">Protected script loader, HWID binding, Discord ID verification, and plan management.</p>
        </div>
        <div class="actions-row" id="authActions">
          <a href="/auth/discord" class="btn btn-primary" id="loginDiscordBtn">Login with Discord</a>
          <a href="/auth/logout" class="btn hidden" id="logoutDiscordBtn">Logout</a>
        </div>
      </div>

      <!-- OVERVIEW TAB -->
      <section id="tab-overview">
        <div class="grid-3">
          <div class="card">
            <div class="stat-lbl">Total Protected Scripts</div>
            <div class="stat-val" id="statScriptsCount">0</div>
          </div>
          <div class="card">
            <div class="stat-lbl">Issued Keys</div>
            <div class="stat-val" id="statKeysCount">0</div>
          </div>
          <div class="card">
            <div class="stat-lbl">HWID Bound Keys</div>
            <div class="stat-val" id="statHwidCount">0</div>
          </div>
          <div class="card">
            <div class="stat-lbl">Active Plan</div>
            <div class="stat-val" id="statPlanName">Starter</div>
          </div>
        </div>

        <div class="card">
          <div class="card-title">Recent Audit Activity</div>
          <div id="auditLogsContainer"></div>
        </div>
      </section>

      <!-- SCRIPTS & UPDATE TAB -->
      <section id="tab-scripts" class="hidden">
        <div class="grid-2">
          <div class="card">
            <div class="card-title">Create New Protected Script</div>
            <form id="createScriptForm">
              <div class="form-group">
                <label for="scriptName">Script Name</label>
                <input type="text" id="scriptName" placeholder="ARX Hub Main" required />
              </div>
              <div class="form-group">
                <label for="scriptVersion">Version</label>
                <input type="text" id="scriptVersion" value="1.0.0" required />
              </div>
              <div class="form-group">
                <label for="scriptGuildId">Discord Server (Guild) ID (Optional)</label>
                <input type="text" id="scriptGuildId" placeholder="Leave empty for all servers" />
              </div>
              <div class="form-group">
                <label for="scriptObfLevel">Obfuscation Level</label>
                <select id="scriptObfLevel">
                  <option value="Standard VM">Standard VM</option>
                  <option value="Heavy Multi-Layer VM" selected>Heavy Multi-Layer VM</option>
                  <option value="Maximum Polymorphic VM">Maximum Polymorphic VM</option>
                </select>
              </div>
              <div class="form-group">
                <label for="scriptSource">Lua Script Source</label>
                <textarea id="scriptSource" placeholder='print("Hello from ARX AUTH!")' required></textarea>
              </div>
              <div class="checkbox-row">
                <input type="checkbox" id="scriptKeyless" />
                <label for="scriptKeyless" style="margin:0;">Keyless Mode</label>
              </div>
              <div class="checkbox-row">
                <input type="checkbox" id="scriptHwidLock" checked />
                <label for="scriptHwidLock" style="margin:0;">Enforce HWID Lock (Bind to First Device)</label>
              </div>
              <button type="submit" class="btn btn-primary">Create Script</button>
            </form>
          </div>

          <div class="card">
            <div class="card-title">Update Existing Script</div>
            <form id="updateScriptForm">
              <div class="form-group">
                <label for="updateScriptSelect">Select Existing Script</label>
                <select id="updateScriptSelect"></select>
              </div>
              <div class="form-group">
                <label for="updateScriptName">Updated Name</label>
                <input type="text" id="updateScriptName" required />
              </div>
              <div class="form-group">
                <label for="updateScriptVersion">Updated Version</label>
                <input type="text" id="updateScriptVersion" required />
              </div>
              <div class="form-group">
                <label for="updateScriptObfLevel">Obfuscation Level</label>
                <select id="updateScriptObfLevel">
                  <option value="Standard VM">Standard VM</option>
                  <option value="Heavy Multi-Layer VM">Heavy Multi-Layer VM</option>
                  <option value="Maximum Polymorphic VM">Maximum Polymorphic VM</option>
                </select>
              </div>
              <div class="form-group">
                <label for="updateScriptSource">Updated Lua Source</label>
                <textarea id="updateScriptSource" required></textarea>
              </div>
              <div class="checkbox-row">
                <input type="checkbox" id="updateScriptKeyless" />
                <label for="updateScriptKeyless" style="margin:0;">Keyless Mode</label>
              </div>
              <div class="checkbox-row">
                <input type="checkbox" id="updateScriptHwidLock" />
                <label for="updateScriptHwidLock" style="margin:0;">Enforce HWID Lock</label>
              </div>
              <button type="submit" class="btn btn-primary">Update Script</button>
            </form>
          </div>
        </div>

        <div class="card">
          <div class="card-title">Existing Scripts</div>
          <div id="scriptsListContainer"></div>
        </div>
      </section>

      <!-- KEYS & HWID LOCK TAB -->
      <section id="tab-keys" class="hidden">
        <div class="card">
          <div class="card-title">Generate HWID-Locked Key</div>
          <form id="generateKeyForm" class="grid-2">
            <div class="form-group">
              <label for="keyScriptSelect">Target Script</label>
              <select id="keyScriptSelect"></select>
            </div>
            <div class="form-group">
              <label for="keyOwnerDiscordId">Bound Discord User ID</label>
              <input type="text" id="keyOwnerDiscordId" placeholder="Discord User ID" required />
            </div>
            <div class="form-group">
              <label for="keyDaysValid">Validity (Days, 0 = Lifetime)</label>
              <input type="number" id="keyDaysValid" value="30" min="0" />
            </div>
            <div class="form-group" style="display:flex;align-items:flex-end;">
              <button type="submit" class="btn btn-primary">Generate Key</button>
            </div>
          </form>
        </div>

        <div class="card">
          <div class="card-title">Active & Bound Keys</div>
          <div id="keysListContainer"></div>
        </div>
      </section>

      <!-- PANEL DESIGNER TAB -->
      <section id="tab-panel" class="hidden">
        <div class="grid-2">
          <div class="card">
            <div class="card-title">Discord Panel Embed & Button Settings</div>
            <form id="panelDesignForm">
              <div class="form-group">
                <label for="panelTitle">Panel Title</label>
                <input type="text" id="panelTitle" />
              </div>
              <div class="form-group">
                <label for="panelDesc">Panel Description</label>
                <textarea id="panelDesc" style="min-height:80px;"></textarea>
              </div>
              <div class="form-group">
                <label for="panelImageUrl">Banner Image URL</label>
                <input type="text" id="panelImageUrl" placeholder="https://..." />
              </div>
              <div class="form-group">
                <label for="panelFooter">Footer Text</label>
                <input type="text" id="panelFooter" />
              </div>

              <div class="card-title" style="margin-top:14px;">Button Labels & Visibility</div>
              <div class="form-group">
                <label>Get Key Button Label</label>
                <input type="text" id="btnGetKeyLabel" />
                <div class="checkbox-row" style="margin-top:6px;">
                  <input type="checkbox" id="btnGetKeyEnabled" />
                  <label for="btnGetKeyEnabled" style="margin:0;">Enable Get Key Button</label>
                </div>
              </div>
              <div class="form-group">
                <label>Redeem Key Button Label</label>
                <input type="text" id="btnRedeemKeyLabel" />
                <div class="checkbox-row" style="margin-top:6px;">
                  <input type="checkbox" id="btnRedeemKeyEnabled" />
                  <label for="btnRedeemKeyEnabled" style="margin:0;">Enable Redeem Key Button</label>
                </div>
              </div>
              <div class="form-group">
                <label>Reset HWID Button Label</label>
                <input type="text" id="btnResetHwidLabel" />
                <div class="checkbox-row" style="margin-top:6px;">
                  <input type="checkbox" id="btnResetHwidEnabled" />
                  <label for="btnResetHwidEnabled" style="margin:0;">Enable Reset HWID Button</label>
                </div>
              </div>
              <div class="form-group">
                <label>Get Script Button Label</label>
                <input type="text" id="btnGetScriptLabel" />
                <div class="checkbox-row" style="margin-top:6px;">
                  <input type="checkbox" id="btnGetScriptEnabled" />
                  <label for="btnGetScriptEnabled" style="margin:0;">Enable Get Script Button</label>
                </div>
              </div>
              <div class="form-group">
                <label>My ID Button Label</label>
                <input type="text" id="btnCheckIdLabel" />
                <div class="checkbox-row" style="margin-top:6px;">
                  <input type="checkbox" id="btnCheckIdEnabled" />
                  <label for="btnCheckIdEnabled" style="margin:0;">Enable My ID Button</label>
                </div>
              </div>

              <button type="submit" class="btn btn-primary">Save Panel Design</button>
            </form>
          </div>

          <div class="card">
            <div class="card-title">Send Panel to Discord Channel</div>
            <form id="sendPanelForm">
              <div class="form-group">
                <label for="sendPanelChannelId">Discord Channel ID</label>
                <input type="text" id="sendPanelChannelId" placeholder="123456789012345678" required />
              </div>
              <div class="form-group">
                <label for="sendPanelScriptSelect">Script Attached to Panel</label>
                <select id="sendPanelScriptSelect"></select>
              </div>
              <button type="submit" class="btn btn-primary">Send Panel Now</button>
            </form>
          </div>
        </div>
      </section>

      <!-- PLANS & PROFILE TAB -->
      <section id="tab-plans" class="hidden">
        <div class="card">
          <div class="card-title">Account Profile & Active Plan</div>
          <div id="userProfileSummary"></div>
        </div>

        <div class="card">
          <div class="card-title">Available Plans</div>
          <div class="grid-3" id="plansCardsContainer"></div>
        </div>

        <div class="card hidden" id="planManagerSection">
          <div class="card-title">Plan Manager (?admin=1)</div>
          <form id="createPlanForm" class="grid-2">
            <div class="form-group">
              <label for="planNameInput">Plan Name</label>
              <input type="text" id="planNameInput" placeholder="VIP Ultra" required />
            </div>
            <div class="form-group">
              <label for="planPriceInput">Price</label>
              <input type="text" id="planPriceInput" value="24.99" required />
            </div>
            <div class="form-group">
              <label for="planBillingInput">Billing Cycle</label>
              <input type="text" id="planBillingInput" value="Monthly" required />
            </div>
            <div class="form-group">
              <label for="planMaxScriptsInput">Max Scripts</label>
              <input type="number" id="planMaxScriptsInput" value="25" min="1" />
            </div>
            <div class="form-group">
              <label for="planMaxKeysInput">Max Keys</label>
              <input type="number" id="planMaxKeysInput" value="1000" min="1" />
            </div>
            <div class="form-group">
              <label for="planDescInput">Description</label>
              <input type="text" id="planDescInput" value="Custom ARX AUTH plan" />
            </div>
            <div class="form-group">
              <button type="submit" class="btn btn-primary">Create / Save Plan</button>
            </div>
          </form>

          <form id="assignUserPlanForm" class="grid-2" style="margin-top:16px;">
            <div class="form-group">
              <label for="assignDiscordIdInput">Target Discord User ID</label>
              <input type="text" id="assignDiscordIdInput" placeholder="Discord ID" required />
            </div>
            <div class="form-group">
              <label for="assignPlanSelect">Select Plan</label>
              <select id="assignPlanSelect"></select>
            </div>
            <div class="form-group">
              <button type="submit" class="btn btn-primary">Assign Plan to User</button>
            </div>
          </form>
        </div>
      </section>

      <!-- ID ACCESS CONTROL TAB -->
      <section id="tab-idcontrol" class="hidden">
        <div class="card">
          <div class="card-title">Authorized Discord IDs</div>
          <form id="addAdminIdForm" class="actions-row" style="margin-bottom:14px;">
            <input type="text" id="newAdminDiscordId" placeholder="Enter Discord User ID" style="max-width:300px;" required />
            <button type="submit" class="btn btn-primary">Authorize ID</button>
          </form>
          <div id="adminIdsList"></div>
        </div>
      </section>
    </main>
  </div>

  <div class="toast-bar" id="toastBar"></div>

  <script>
    const STATE = ${initialPayload};

    const showToast = (msg) => {
      const el = document.getElementById("toastBar");
      el.textContent = msg;
      el.style.display = "block";
      clearTimeout(window.__toastTimer);
      window.__toastTimer = setTimeout(() => {
        el.style.display = "none";
      }, 3200);
    };

    const apiCall = async (url, method = "GET", body = null) => {
      const opts = { method, headers: { "Content-Type": "application/json" } };
      if (body !== null) opts.body = JSON.stringify(body);
      const resp = await fetch(url, opts);
      const data = await resp.json();
      if (!resp.ok || data.ok === false) {
        throw new Error(data.error || "Request failed");
      }
      return data;
    };

    const switchTab = (tabName) => {
      document.querySelectorAll(".nav-btn").forEach((btn) => {
        btn.classList.toggle("active", btn.dataset.tab === tabName);
      });
      ["overview", "scripts", "keys", "panel", "plans", "idcontrol"].forEach((name) => {
        const sec = document.getElementById("tab-" + name);
        if (sec) sec.classList.toggle("hidden", name !== tabName);
      });
    };

    document.querySelectorAll(".nav-btn").forEach((btn) => {
      btn.addEventListener("click", () => switchTab(btn.dataset.tab));
    });

    const populateScriptSelects = () => {
      const selects = [
        document.getElementById("updateScriptSelect"),
        document.getElementById("keyScriptSelect"),
        document.getElementById("sendPanelScriptSelect")
      ];
      selects.forEach((sel) => {
        if (!sel) return;
        const prevVal = sel.value;
        sel.innerHTML = "";
        if (!STATE.scripts.length) {
          const emptyOpt = document.createElement("option");
          emptyOpt.value = "";
          emptyOpt.textContent = "No scripts created yet";
          sel.appendChild(emptyOpt);
          return;
        }
        STATE.scripts.forEach((s) => {
          const opt = document.createElement("option");
          opt.value = s.id;
          opt.textContent = s.name + " (v" + (s.version || "1.0.0") + ")";
          sel.appendChild(opt);
        });
        if (prevVal && STATE.scripts.some((s) => s.id === prevVal)) {
          sel.value = prevVal;
        }
      });
      syncUpdateFormFromSelection();
    };

    const syncUpdateFormFromSelection = () => {
      const sel = document.getElementById("updateScriptSelect");
      if (!sel) return;
      const found = STATE.scripts.find((s) => s.id === sel.value);
      if (!found) return;
      document.getElementById("updateScriptName").value = found.name || "";
      document.getElementById("updateScriptVersion").value = found.version || "1.0.0";
      document.getElementById("updateScriptObfLevel").value = found.obfuscationLevel || "Heavy Multi-Layer VM";
      document.getElementById("updateScriptSource").value = found.sourceCode || "";
      document.getElementById("updateScriptKeyless").checked = Boolean(found.keyless);
      document.getElementById("updateScriptHwidLock").checked = found.hwidLock !== false;
    };

    document.getElementById("updateScriptSelect").addEventListener("change", syncUpdateFormFromSelection);

    const renderAll = () => {
      const u = STATE.sessionUser;
      document.getElementById("loginDiscordBtn").classList.toggle("hidden", Boolean(u));
      document.getElementById("logoutDiscordBtn").classList.toggle("hidden", !u);

      const activeId = u ? u.discordId : "GUEST_ID";
      document.getElementById("sidebarUserName").textContent = u ? u.globalName : "Guest User";
      document.getElementById("sidebarUserId").textContent = "ID: " + activeId;

      const plan = STATE.plans.find((p) => p.id === (u ? u.planId : "plan_free")) || STATE.plans[0];
      document.getElementById("sidebarPlanBadge").textContent = plan ? plan.name : "Starter";
      document.getElementById("statPlanName").textContent = plan ? plan.name : "Starter";

      if (u && !document.getElementById("keyOwnerDiscordId").value) {
        document.getElementById("keyOwnerDiscordId").value = u.discordId;
      }

      document.getElementById("statScriptsCount").textContent = String(STATE.scripts.length);
      document.getElementById("statKeysCount").textContent = String(STATE.keys.length);
      document.getElementById("statHwidCount").textContent = String(
        STATE.keys.filter((k) => Boolean(k.hwid)).length
      );

      populateScriptSelects();

      // Audit logs
      const logsEl = document.getElementById("auditLogsContainer");
      logsEl.innerHTML = STATE.auditLogs.length
        ? STATE.auditLogs
            .slice(0, 12)
            .map(
              (l) =>
                '<div class="list-item"><div><strong>' +
                l.action +
                '</strong><div class="item-meta">ID: ' +
                l.actorId +
                " • " +
                l.details +
                '</div></div><div class="item-meta">' +
                new Date(l.timestamp).toLocaleString() +
                "</div></div>"
            )
            .join("")
        : '<div class="item-meta">No activity logged yet.</div>';

      // Scripts list
      const scriptsEl = document.getElementById("scriptsListContainer");
      scriptsEl.innerHTML = STATE.scripts.length
        ? STATE.scripts
            .map(
              (s) =>
                '<div class="list-item"><div><strong>' +
                s.name +
                " (v" +
                s.version +
                ')</strong><div class="item-meta">ID: ' +
                s.id +
                " • " +
                s.obfuscationLevel +
                " • HWID Lock: " +
                (s.hwidLock !== false ? "Enabled" : "Disabled") +
                '</div><div class="code-box">loadstring(game:HttpGet("' +
                STATE.baseUrl +
                "/loader/" +
                s.id +
                '?key=YOUR_KEY&uid=' +
                activeId +
                '"))()</div></div><button class="btn btn-danger" onclick="deleteScript(\'' +
                s.id +
                "')\">Delete</button></div>"
            )
            .join("")
        : '<div class="item-meta">No scripts created yet.</div>';

      // Keys list
      const keysEl = document.getElementById("keysListContainer");
      keysEl.innerHTML = STATE.keys.length
        ? STATE.keys
            .map(
              (k) =>
                '<div class="list-item"><div><strong>' +
                k.key +
                '</strong><div class="item-meta">Bound Discord ID: ' +
                (k.ownerId || "Unbound") +
                " • HWID: " +
                (k.hwid ? k.hwid : "Waiting for first device") +
                '</div></div><div class="actions-row"><button class="btn" onclick="resetKeyHwid(\'' +
                k.id +
                "')\">Reset HWID</button><button class=\"btn btn-danger\" onclick=\"deleteKey('" +
                k.id +
                "')\">Revoke</button></div></div>"
            )
            .join("")
        : '<div class="item-meta">No keys generated yet.</div>';

      // Panel design fields
      const pd = STATE.panelDesign;
      document.getElementById("panelTitle").value = pd.title || "";
      document.getElementById("panelDesc").value = pd.description || "";
      document.getElementById("panelImageUrl").value = pd.imageUrl || "";
      document.getElementById("panelFooter").value = pd.footerText || "";
      document.getElementById("btnGetKeyLabel").value = pd.buttons.getKey.label;
      document.getElementById("btnGetKeyEnabled").checked = pd.buttons.getKey.enabled !== false;
      document.getElementById("btnRedeemKeyLabel").value = pd.buttons.redeemKey.label;
      document.getElementById("btnRedeemKeyEnabled").checked = pd.buttons.redeemKey.enabled !== false;
      document.getElementById("btnResetHwidLabel").value = pd.buttons.resetHwid.label;
      document.getElementById("btnResetHwidEnabled").checked = pd.buttons.resetHwid.enabled !== false;
      document.getElementById("btnGetScriptLabel").value = pd.buttons.getScript.label;
      document.getElementById("btnGetScriptEnabled").checked = pd.buttons.getScript.enabled !== false;
      document.getElementById("btnCheckIdLabel").value = pd.buttons.checkId.label;
      document.getElementById("btnCheckIdEnabled").checked = pd.buttons.checkId.enabled !== false;

      // Profile & Plans
      document.getElementById("userProfileSummary").innerHTML =
        "<div><strong>Account:</strong> " +
        (u ? u.globalName + " (@" + u.username + ")" : "Guest") +
        "</div><div><strong>Discord ID:</strong> <code>" +
        activeId +
        "</code></div><div><strong>Active Plan:</strong> " +
        (plan ? plan.name + " ($" + plan.price + " / " + plan.billing + ")" : "Starter") +
        "</div><div><strong>HWID Resets Used:</strong> " +
        (u ? u.hwidResetsUsed : 0) +
        "</div>";

      document.getElementById("plansCardsContainer").innerHTML = STATE.plans
        .map(
          (p) =>
            '<div class="card" style="margin-bottom:0;"><div class="card-title">' +
            p.name +
            '</div><div class="stat-val">$' +
            p.price +
            '</div><div class="item-meta">' +
            p.billing +
            " • Max Scripts: " +
            p.maxScripts +
            " • Max Keys: " +
            p.maxKeys +
            '</div><p class="item-meta" style="margin-top:8px;">' +
            p.description +
            "</p></div>"
        )
        .join("");

      const planManagerEl = document.getElementById("planManagerSection");
      planManagerEl.classList.toggle("hidden", !STATE.isAdminMode);

      const assignPlanSel = document.getElementById("assignPlanSelect");
      assignPlanSel.innerHTML = STATE.plans
        .map((p) => '<option value="' + p.id + '">' + p.name + "</option>")
        .join("");

      // Authorized Discord IDs
      document.getElementById("adminIdsList").innerHTML = STATE.authorizedAdminIds.length
        ? STATE.authorizedAdminIds
            .map(
              (id) =>
                '<div class="list-item"><code>' +
                id +
                '</code><button class="btn btn-danger" onclick="removeAdminId(\'' +
                id +
                "')\">Remove</button></div>"
            )
            .join("")
        : '<div class="item-meta">No additional IDs authorized yet.</div>';
    };

    document.getElementById("createScriptForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const res = await apiCall("/api/scripts", "POST", {
          name: document.getElementById("scriptName").value.trim(),
          version: document.getElementById("scriptVersion").value.trim(),
          guildId: document.getElementById("scriptGuildId").value.trim(),
          obfuscationLevel: document.getElementById("scriptObfLevel").value,
          sourceCode: document.getElementById("scriptSource").value,
          keyless: document.getElementById("scriptKeyless").checked,
          hwidLock: document.getElementById("scriptHwidLock").checked
        });
        STATE.scripts = res.scripts;
        STATE.auditLogs = res.auditLogs;
        renderAll();
        showToast("Script created and obfuscated.");
      } catch (err) {
        showToast(err.message);
      }
    });

    document.getElementById("updateScriptForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const scriptId = document.getElementById("updateScriptSelect").value;
      if (!scriptId) return showToast("Select a script to update.");
      try {
        const res = await apiCall("/api/scripts/" + encodeURIComponent(scriptId), "PUT", {
          name: document.getElementById("updateScriptName").value.trim(),
          version: document.getElementById("updateScriptVersion").value.trim(),
          obfuscationLevel: document.getElementById("updateScriptObfLevel").value,
          sourceCode: document.getElementById("updateScriptSource").value,
          keyless: document.getElementById("updateScriptKeyless").checked,
          hwidLock: document.getElementById("updateScriptHwidLock").checked
        });
        STATE.scripts = res.scripts;
        STATE.auditLogs = res.auditLogs;
        renderAll();
        showToast("Existing script updated.");
      } catch (err) {
        showToast(err.message);
      }
    });

    window.deleteScript = async (id) => {
      try {
        const res = await apiCall("/api/scripts/" + encodeURIComponent(id), "DELETE");
        STATE.scripts = res.scripts;
        renderAll();
        showToast("Script deleted.");
      } catch (err) {
        showToast(err.message);
      }
    };

    document.getElementById("generateKeyForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const res = await apiCall("/api/keys", "POST", {
          scriptId: document.getElementById("keyScriptSelect").value,
          ownerId: document.getElementById("keyOwnerDiscordId").value.trim(),
          daysValid: Number(document.getElementById("keyDaysValid").value || 30)
        });
        STATE.keys = res.keys;
        renderAll();
        showToast("Key generated.");
      } catch (err) {
        showToast(err.message);
      }
    });

    window.resetKeyHwid = async (keyId) => {
      try {
        const res = await apiCall("/api/keys/" + encodeURIComponent(keyId) + "/reset-hwid", "POST");
        STATE.keys = res.keys;
        renderAll();
        showToast("HWID reset for key.");
      } catch (err) {
        showToast(err.message);
      }
    };

    window.deleteKey = async (keyId) => {
      try {
        const res = await apiCall("/api/keys/" + encodeURIComponent(keyId), "DELETE");
        STATE.keys = res.keys;
        renderAll();
        showToast("Key revoked.");
      } catch (err) {
        showToast(err.message);
      }
    };

    document.getElementById("panelDesignForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const res = await apiCall("/api/panel-design", "POST", {
          title: document.getElementById("panelTitle").value.trim(),
          description: document.getElementById("panelDesc").value,
          imageUrl: document.getElementById("panelImageUrl").value.trim(),
          footerText: document.getElementById("panelFooter").value.trim(),
          buttons: {
            getKey: {
              label: document.getElementById("btnGetKeyLabel").value.trim() || "Get Key",
              enabled: document.getElementById("btnGetKeyEnabled").checked
            },
            redeemKey: {
              label: document.getElementById("btnRedeemKeyLabel").value.trim() || "Redeem Key",
              enabled: document.getElementById("btnRedeemKeyEnabled").checked
            },
            resetHwid: {
              label: document.getElementById("btnResetHwidLabel").value.trim() || "Reset HWID",
              enabled: document.getElementById("btnResetHwidEnabled").checked
            },
            getScript: {
              label: document.getElementById("btnGetScriptLabel").value.trim() || "Get Script",
              enabled: document.getElementById("btnGetScriptEnabled").checked
            },
            checkId: {
              label: document.getElementById("btnCheckIdLabel").value.trim() || "My ID",
              enabled: document.getElementById("btnCheckIdEnabled").checked
            }
          }
        });
        STATE.panelDesign = res.panelDesign;
        renderAll();
        showToast("Panel design saved.");
      } catch (err) {
        showToast(err.message);
      }
    });

    document.getElementById("sendPanelForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        await apiCall("/api/panel/send", "POST", {
          channelId: document.getElementById("sendPanelChannelId").value.trim(),
          scriptId: document.getElementById("sendPanelScriptSelect").value
        });
        showToast("Panel sent to Discord channel.");
      } catch (err) {
        showToast(err.message);
      }
    });

    document.getElementById("createPlanForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const res = await apiCall("/api/plans", "POST", {
          name: document.getElementById("planNameInput").value.trim(),
          price: document.getElementById("planPriceInput").value.trim(),
          billing: document.getElementById("planBillingInput").value.trim(),
          maxScripts: Number(document.getElementById("planMaxScriptsInput").value || 10),
          maxKeys: Number(document.getElementById("planMaxKeysInput").value || 250),
          description: document.getElementById("planDescInput").value.trim()
        });
        STATE.plans = res.plans;
        renderAll();
        showToast("Plan saved.");
      } catch (err) {
        showToast(err.message);
      }
    });

    document.getElementById("assignUserPlanForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const res = await apiCall("/api/plans/assign", "POST", {
          discordId: document.getElementById("assignDiscordIdInput").value.trim(),
          planId: document.getElementById("assignPlanSelect").value
        });
        if (STATE.sessionUser && STATE.sessionUser.discordId === res.discordId) {
          STATE.sessionUser.planId = res.planId;
        }
        renderAll();
        showToast("Plan assigned to user.");
      } catch (err) {
        showToast(err.message);
      }
    });

    document.getElementById("addAdminIdForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      try {
        const res = await apiCall("/api/admin-ids", "POST", {
          discordId: document.getElementById("newAdminDiscordId").value.trim()
        });
        STATE.authorizedAdminIds = res.authorizedAdminIds;
        document.getElementById("newAdminDiscordId").value = "";
        renderAll();
        showToast("Discord ID authorized.");
      } catch (err) {
        showToast(err.message);
      }
    });

    window.removeAdminId = async (id) => {
      try {
        const res = await apiCall("/api/admin-ids/" + encodeURIComponent(id), "DELETE");
        STATE.authorizedAdminIds = res.authorizedAdminIds;
        renderAll();
        showToast("Discord ID removed.");
      } catch (err) {
        showToast(err.message);
      }
    };

    renderAll();
  </script>
</body>
</html>`;
};

// ============================================================================
// HTTP SERVER, OAUTH2, API & PROTECTED LOADER ROUTES
// ============================================================================
const sendJson = (res, statusCode, payload) => {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
};

const readBodyJson = async (req) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : {};
};

const server = http.createServer(async (req, res) => {
  const baseUrl = getBaseUrl(req);
  const parsedUrl = new URL(req.url || "/", baseUrl);
  const pathname = parsedUrl.pathname;
  const cookies = parseCookies(req);
  const sessionUser = verifySession(cookies.arx_session);
  const isAdminMode = parsedUrl.searchParams.get("admin") === "1";

  try {
    // 1. DASHBOARD ROUTE
    if (req.method === "GET" && pathname === "/") {
      const html = renderDashboardHtml(sessionUser, baseUrl, isAdminMode);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    // 2. DISCORD OAUTH2 LOGIN & CALLBACK
    if (req.method === "GET" && pathname === "/auth/discord") {
      if (!DISCORD_CLIENT_ID) {
        sendJson(res, 400, { ok: false, error: "DISCORD_CLIENT_ID is not configured." });
        return;
      }
      const redirectUri = `${baseUrl}/auth/discord/callback`;
      const oauthUrl = `https://discord.com/api/oauth2/authorize?client_id=${encodeURIComponent(
        DISCORD_CLIENT_ID
      )}&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&scope=identify`;
      res.writeHead(302, { Location: oauthUrl });
      res.end();
      return;
    }

    if (req.method === "GET" && pathname === "/auth/discord/callback") {
      const code = parsedUrl.searchParams.get("code");
      if (!code || !DISCORD_CLIENT_ID || !DISCORD_CLIENT_SECRET) {
        res.writeHead(302, { Location: "/?auth=error" });
        res.end();
        return;
      }
      const redirectUri = `${baseUrl}/auth/discord/callback`;
      const tokenResp = await fetch("https://discord.com/api/oauth2/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: DISCORD_CLIENT_ID,
          client_secret: DISCORD_CLIENT_SECRET,
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri
        })
      });
      const tokenJson = await tokenResp.json();
      const meResp = await fetch("https://discord.com/api/users/@me", {
        headers: { Authorization: `Bearer ${tokenJson.access_token}` }
      });
      const meJson = await meResp.json();
      if (meJson && meJson.id) {
        const u = getOrCreateUser(meJson.id, {
          username: meJson.username,
          globalName: meJson.global_name,
          avatar: meJson.avatar
        });
        const signed = signSession({
          discordId: u.id,
          username: u.username,
          globalName: u.globalName,
          avatar: u.avatar,
          exp: Date.now() + 7 * 86400000
        });
        res.writeHead(302, {
          "Set-Cookie": `arx_session=${encodeURIComponent(signed)}; HttpOnly; Path=/; SameSite=Lax`,
          Location: "/"
        });
        res.end();
        return;
      }
      res.writeHead(302, { Location: "/?auth=failed" });
      res.end();
      return;
    }

    if (req.method === "GET" && pathname === "/auth/logout") {
      res.writeHead(302, {
        "Set-Cookie": "arx_session=; HttpOnly; Path=/; Max-Age=0",
        Location: "/"
      });
      res.end();
      return;
    }

    // 3. DISCORD INTERACTION WEBHOOK ENDPOINT
    if (req.method === "POST" && (pathname === "/interactions" || pathname === "/api/interactions")) {
      const interaction = await readBodyJson(req);
      if (interaction.type === 1) {
        sendJson(res, 200, { type: 1 });
        return;
      }
      const responsePayload = await handleInteraction(interaction, baseUrl);
      sendJson(res, 200, responsePayload);
      return;
    }

    // 4. PROTECTED LOADER ENDPOINT (HWID LOCK + DISCORD ID VERIFICATION)
    if (req.method === "GET" && pathname.startsWith("/loader/")) {
      const scriptId = decodeURIComponent(pathname.replace("/loader/", "").trim());
      const providedKey = String(parsedUrl.searchParams.get("key") || "").trim();
      const providedUid = String(parsedUrl.searchParams.get("uid") || "").trim();
      const providedHwid = String(parsedUrl.searchParams.get("hwid") || "").trim();

      const scriptObj = db.scripts.find((s) => s.id === scriptId);
      if (!scriptObj) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`return error("[${BRAND_NAME}] Script not found.")`);
        return;
      }

      if (!scriptObj.keyless) {
        const keyRec = db.keys.find((k) => k.key === providedKey && k.active);
        if (!keyRec) {
          res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(`return error("[${BRAND_NAME}] Invalid or inactive key.")`);
          return;
        }
        if (keyRec.scriptId && keyRec.scriptId !== scriptObj.id) {
          res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(`return error("[${BRAND_NAME}] Key is not valid for this script.")`);
          return;
        }
        if (keyRec.ownerId && providedUid && String(keyRec.ownerId) !== providedUid) {
          res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(`return error("[${BRAND_NAME}] Discord ID mismatch.")`);
          return;
        }
        if (keyRec.expiresAt && Date.now() > new Date(keyRec.expiresAt).getTime()) {
          res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
          res.end(`return error("[${BRAND_NAME}] Key has expired.")`);
          return;
        }

        if (scriptObj.hwidLock !== false) {
          if (!providedHwid) {
            res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
            res.end(`return error("[${BRAND_NAME}] HWID is required.")`);
            return;
          }
          if (!keyRec.hwid) {
            keyRec.hwid = providedHwid;
            saveDb();
            addAuditLog(keyRec.ownerId || providedUid || "loader", "hwid_bound", `Bound HWID to ${keyRec.key}`);
          } else if (keyRec.hwid !== providedHwid) {
            res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
            res.end(`return error("[${BRAND_NAME}] HWID mismatch! Reset your HWID to bind a new device.")`);
            return;
          }
        }
      }

      const payload = obfuscateLuaSource(scriptObj.sourceCode, scriptObj.obfuscationLevel);
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(payload);
      return;
    }

    // 5. DASHBOARD REST API ROUTES
    if (req.method === "POST" && pathname === "/api/scripts") {
      const body = await readBodyJson(req);
      const actorId = sessionUser?.discordId || OWNER_DISCORD_ID || "dashboard";
      const created = {
        id: `scr_${crypto.randomBytes(5).toString("hex")}`,
        name: String(body.name || "Untitled Script").trim(),
        version: String(body.version || "1.0.0").trim(),
        guildId: String(body.guildId || "").trim(),
        obfuscationLevel: String(body.obfuscationLevel || "Heavy Multi-Layer VM"),
        sourceCode: String(body.sourceCode || ""),
        keyless: Boolean(body.keyless),
        hwidLock: body.hwidLock !== false,
        ownerId: actorId,
        updatedAt: new Date().toISOString()
      };
      db.scripts.unshift(created);
      addAuditLog(actorId, "script_created", `Created script ${created.name} (v${created.version})`);
      sendJson(res, 200, { ok: true, script: created, scripts: db.scripts, auditLogs: db.auditLogs });
      return;
    }

    if (req.method === "PUT" && pathname.startsWith("/api/scripts/")) {
      const scriptId = decodeURIComponent(pathname.replace("/api/scripts/", "").trim());
      const body = await readBodyJson(req);
      const target = db.scripts.find((s) => s.id === scriptId);
      if (!target) {
        sendJson(res, 404, { ok: false, error: "Script not found." });
        return;
      }
      if (body.name !== undefined) target.name = String(body.name).trim();
      if (body.version !== undefined) target.version = String(body.version).trim();
      if (body.obfuscationLevel !== undefined) target.obfuscationLevel = String(body.obfuscationLevel);
      if (body.sourceCode !== undefined) target.sourceCode = String(body.sourceCode);
      if (body.keyless !== undefined) target.keyless = Boolean(body.keyless);
      if (body.hwidLock !== undefined) target.hwidLock = Boolean(body.hwidLock);
      target.updatedAt = new Date().toISOString();
      const actorId = sessionUser?.discordId || OWNER_DISCORD_ID || "dashboard";
      addAuditLog(actorId, "script_updated", `Updated script ${target.name} (v${target.version})`);
      sendJson(res, 200, { ok: true, script: target, scripts: db.scripts, auditLogs: db.auditLogs });
      return;
    }

    if (req.method === "DELETE" && pathname.startsWith("/api/scripts/")) {
      const scriptId = decodeURIComponent(pathname.replace("/api/scripts/", "").trim());
      db.scripts = db.scripts.filter((s) => s.id !== scriptId);
      saveDb();
      sendJson(res, 200, { ok: true, scripts: db.scripts });
      return;
    }

    if (req.method === "POST" && pathname === "/api/keys") {
      const body = await readBodyJson(req);
      const rec = generateKeyRecord(
        String(body.scriptId || (db.scripts[0] ? db.scripts[0].id : "")),
        String(body.ownerId || sessionUser?.discordId || "").trim(),
        Number(body.daysValid ?? 30)
      );
      sendJson(res, 200, { ok: true, key: rec, keys: db.keys });
      return;
    }

    if (req.method === "POST" && pathname.endsWith("/reset-hwid") && pathname.startsWith("/api/keys/")) {
      const keyId = decodeURIComponent(pathname.replace("/api/keys/", "").replace("/reset-hwid", "").trim());
      const rec = db.keys.find((k) => k.id === keyId);
      if (!rec) {
        sendJson(res, 404, { ok: false, error: "Key not found." });
        return;
      }
      rec.hwid = "";
      saveDb();
      sendJson(res, 200, { ok: true, keys: db.keys });
      return;
    }

    if (req.method === "DELETE" && pathname.startsWith("/api/keys/")) {
      const keyId = decodeURIComponent(pathname.replace("/api/keys/", "").trim());
      db.keys = db.keys.filter((k) => k.id !== keyId);
      saveDb();
      sendJson(res, 200, { ok: true, keys: db.keys });
      return;
    }

    if (req.method === "POST" && pathname === "/api/panel-design") {
      const body = await readBodyJson(req);
      db.panelDesign = {
        ...db.panelDesign,
        title: body.title !== undefined ? String(body.title) : db.panelDesign.title,
        description: body.description !== undefined ? String(body.description) : db.panelDesign.description,
        imageUrl: body.imageUrl !== undefined ? String(body.imageUrl) : db.panelDesign.imageUrl,
        footerText: body.footerText !== undefined ? String(body.footerText) : db.panelDesign.footerText,
        buttons: {
          ...db.panelDesign.buttons,
          ...(body.buttons || {})
        }
      };
      saveDb();
      sendJson(res, 200, { ok: true, panelDesign: db.panelDesign });
      return;
    }

    if (req.method === "POST" && pathname === "/api/panel/send") {
      const body = await readBodyJson(req);
      const channelId = String(body.channelId || "").trim();
      if (!channelId) {
        sendJson(res, 400, { ok: false, error: "Channel ID is required." });
        return;
      }
      const payload = buildPanelPayload(String(body.scriptId || ""), DISCORD_GUILD_ID);
      await discordApiRequest("POST", `/channels/${channelId}/messages`, payload);
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "POST" && pathname === "/api/plans") {
      const body = await readBodyJson(req);
      const newPlan = {
        id: `plan_${crypto.randomBytes(4).toString("hex")}`,
        name: String(body.name || "Custom Plan").trim(),
        price: String(body.price || "0").trim(),
        billing: String(body.billing || "Monthly").trim(),
        maxScripts: Number(body.maxScripts || 10),
        maxKeys: Number(body.maxKeys || 250),
        hwidResetLimit: Number(body.hwidResetLimit || 10),
        obfuscationLevel: String(body.obfuscationLevel || "Heavy Multi-Layer VM"),
        description: String(body.description || "").trim()
      };
      db.plans.push(newPlan);
      saveDb();
      sendJson(res, 200, { ok: true, plans: db.plans });
      return;
    }

    if (req.method === "POST" && pathname === "/api/plans/assign") {
      const body = await readBodyJson(req);
      const targetId = String(body.discordId || "").trim();
      const planId = String(body.planId || "plan_free").trim();
      const userRec = getOrCreateUser(targetId);
      userRec.planId = planId;
      saveDb();
      sendJson(res, 200, { ok: true, discordId: targetId, planId });
      return;
    }

    if (req.method === "POST" && pathname === "/api/admin-ids") {
      const body = await readBodyJson(req);
      const targetId = String(body.discordId || "").trim();
      if (targetId && !db.authorizedAdminIds.includes(targetId)) {
        db.authorizedAdminIds.push(targetId);
        saveDb();
      }
      sendJson(res, 200, { ok: true, authorizedAdminIds: db.authorizedAdminIds });
      return;
    }

    if (req.method === "DELETE" && pathname.startsWith("/api/admin-ids/")) {
      const targetId = decodeURIComponent(pathname.replace("/api/admin-ids/", "").trim());
      db.authorizedAdminIds = db.authorizedAdminIds.filter((id) => id !== targetId);
      saveDb();
      sendJson(res, 200, { ok: true, authorizedAdminIds: db.authorizedAdminIds });
      return;
    }

    sendJson(res, 404, { ok: false, error: "Not found" });
  } catch (err) {
    console.error(`[${BRAND_NAME}] Server error:`, err);
    sendJson(res, 500, { ok: false, error: err.message || "Internal server error" });
  }
});

server.listen(PORT, async () => {
  console.log(`[${BRAND_NAME}] Server listening on port ${PORT}`);
  await registerSlashCommands();
});
