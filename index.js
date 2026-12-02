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
    description: "Essential ARX AUTH protection for Roblox scripts."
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
        ? Array.from(
            new Set([
              ...parsed.authorizedAdminIds.map(String),
              ...(OWNER_DISCORD_ID ? [OWNER_DISCORD_ID] : [])
            ])
          )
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

const getAvatarUrl = (discordId, avatarHash) => {
  if (!discordId) return "";
  if (avatarHash) {
    const ext = String(avatarHash).startsWith("a_") ? "gif" : "png";
    return `https://cdn.discordapp.com/avatars/${discordId}/${avatarHash}.${ext}?size=128`;
  }
  const idx = Number(BigInt(discordId) % 5n);
  return `https://cdn.discordapp.com/embed/avatars/${idx}.png`;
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
        type: 3,
        required: false,
        autocomplete: true
      },
      {
        name: "channel",
        description: "Target channel ID (defaults to current channel)",
        type: 3,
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
        type: 6,
        required: false
      },
      {
        name: "raw_id",
        description: "Or type/paste a Discord ID directly",
        type: 3,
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

    return { type: 8, data: { choices } };
  }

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
          data: { flags: 64, content: `✅ **${BRAND_NAME}** panel sent to <#${targetChannelId}>.` }
        };
      }
      return { type: 4, data: payload };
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
          data: { flags: 64, content: `❌ No keys found bound to Discord ID \`${actorId}\`.` }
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

  return { type: 4, data: { flags: 64, content: `ℹ️ ${BRAND_NAME} interaction received.` } };
};

// ============================================================================
// CLASSIC ARX AUTH DASHBOARD HTML (AVATAR, WORKING BUTTONS, PURPLE & BLACK)
// ============================================================================
const renderDashboardHtml = (sessionUser, baseUrl, isAdminMode) => {
  const discordId = sessionUser ? String(sessionUser.discordId) : "GUEST_ID";
  const displayName = sessionUser
    ? sessionUser.globalName || sessionUser.username || `User_${discordId.slice(-4)}`
    : "Guest User";
  const avatarUrl = sessionUser
    ? getAvatarUrl(discordId, sessionUser.avatar)
    : "https://cdn.discordapp.com/embed/avatars/0.png";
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
          avatarUrl,
          planId: currentPlan.id,
          hwidResetsUsed: userObj ? Number(userObj.hwidResetsUsed || 0) : 0
        }
      : {
          discordId: "GUEST_ID",
          username: "guest",
          globalName: "Guest User",
          avatar: "",
          avatarUrl: "https://cdn.discordapp.com/embed/avatars/0.png",
          planId: "plan_free",
          hwidResetsUsed: 0
        },
    scripts: db.scripts,
    keys: db.keys,
    plans: db.plans,
    authorizedAdminIds: db.authorizedAdminIds,
    panelDesign: db.panelDesign,
    auditLogs: db.auditLogs
  });

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>ARX AUTH — Control Panel</title>
  <style>
    :root {
      --bg: #07050d;
      --surface: #100b1e;
      --surface-2: #17102b;
      --border: rgba(168, 85, 247, 0.25);
      --border-hi: rgba(192, 132, 252, 0.55);
      --text: #f5f3ff;
      --muted: #b5aad6;
      --accent: #8b5cf6;
      --accent-2: #a855f7;
      --danger: #ef4444;
      --ok: #22c55e;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: Inter, system-ui, -apple-system, sans-serif;
      background: radial-gradient(circle at 20% 0%, rgba(139, 92, 246, 0.18), transparent 45%), var(--bg);
      color: var(--text);
      min-height: 100vh;
    }
    .layout { display: flex; min-height: 100vh; }
    .sidebar {
      width: 255px;
      background: var(--surface);
      border-right: 1px solid var(--border);
      padding: 18px 14px;
      display: flex;
      flex-direction: column;
      gap: 14px;
      flex-shrink: 0;
    }
    .logo {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 10px;
      border-radius: 12px;
      background: rgba(139, 92, 246, 0.16);
      border: 1px solid var(--border-hi);
    }
    .logo-mark {
      width: 34px; height: 34px; border-radius: 9px;
      background: linear-gradient(135deg, var(--accent-2), #5b21b6);
      display: flex; align-items: center; justify-content: center;
      font-weight: 800; font-size: 13px; color: #fff;
    }
    .menu { display: flex; flex-direction: column; gap: 5px; }
    .menu-btn {
      width: 100%; text-align: left; padding: 10px 12px; border-radius: 10px;
      background: transparent; border: 1px solid transparent; color: var(--muted);
      font-weight: 600; font-size: 13.5px; cursor: pointer;
    }
    .menu-btn:hover { background: rgba(139, 92, 246, 0.12); color: var(--text); }
    .menu-btn.active {
      background: rgba(139, 92, 246, 0.25);
      border-color: var(--border-hi);
      color: #fff;
    }
    .user-box {
      margin-top: auto;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 12px;
      display: flex;
      align-items: center;
      gap: 10px;
    }
    .avatar {
      width: 40px; height: 40px; border-radius: 50%;
      object-fit: cover; border: 2px solid var(--accent-2); flex-shrink: 0;
    }
    .user-meta { min-width: 0; }
    .user-name { font-size: 13px; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .user-id { font-size: 11px; color: var(--muted); font-family: monospace; }
    .user-plan {
      display: inline-block; margin-top: 4px; padding: 2px 8px; border-radius: 999px;
      font-size: 10.5px; font-weight: 700; background: rgba(168, 85, 247, 0.22); color: #e9d5ff;
    }
    .content { flex: 1; padding: 24px; max-width: 1240px; margin: 0 auto; width: 100%; }
    .header {
      display: flex; justify-content: space-between; align-items: center;
      flex-wrap: wrap; gap: 12px; margin-bottom: 20px;
    }
    .title { font-size: 21px; font-weight: 800; }
    .sub { font-size: 12.5px; color: var(--muted); }
    .row-actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    .btn {
      padding: 8px 14px; border-radius: 9px; border: 1px solid var(--border-hi);
      background: var(--surface-2); color: var(--text); font-size: 12.5px; font-weight: 600;
      cursor: pointer; text-decoration: none; display: inline-flex; align-items: center; gap: 6px;
    }
    .btn:hover { background: rgba(139, 92, 246, 0.26); }
    .btn-primary { background: linear-gradient(135deg, #8b5cf6, #6d28d9); color: #fff; }
    .btn-danger { background: rgba(239, 68, 68, 0.16); border-color: rgba(239, 68, 68, 0.5); color: #fca5a5; }
    .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 14px; margin-bottom: 18px; }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(330px, 1fr)); gap: 16px; }
    .grid-3 { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 14px; }
    .card {
      background: var(--surface); border: 1px solid var(--border);
      border-radius: 14px; padding: 16px; margin-bottom: 16px;
    }
    .card-h { font-size: 14.5px; font-weight: 700; margin-bottom: 12px; }
    .stat-num { font-size: 24px; font-weight: 800; color: #e9d5ff; }
    .stat-txt { font-size: 12px; color: var(--muted); }
    .field { margin-bottom: 11px; }
    label { display: block; font-size: 12px; color: var(--muted); font-weight: 600; margin-bottom: 4px; }
    input, select, textarea {
      width: 100%; padding: 9px 11px; border-radius: 9px;
      border: 1px solid var(--border); background: var(--surface-2);
      color: var(--text); font-size: 13px;
    }
    textarea { min-height: 110px; font-family: monospace; resize: vertical; }
    .chk { display: flex; align-items: center; gap: 8px; margin-bottom: 9px; font-size: 12.5px; }
    .chk input { width: auto; }
    .item {
      background: var(--surface-2); border: 1px solid var(--border);
      border-radius: 11px; padding: 12px; margin-bottom: 10px;
      display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; flex-wrap: wrap;
    }
    .meta { font-size: 12px; color: var(--muted); margin-top: 3px; }
    .snippet {
      margin-top: 7px; background: #07050d; border: 1px solid var(--border);
      border-radius: 8px; padding: 8px; font-family: monospace; font-size: 11.5px; color: #ddd6fe;
      word-break: break-all;
    }
    .hidden { display: none !important; }
    .toast {
      position: fixed; right: 18px; bottom: 18px; z-index: 1000;
      background: #221442; border: 1px solid #c084fc; color: #fff;
      padding: 10px 15px; border-radius: 10px; font-size: 12.5px; display: none;
    }
    @media (max-width: 820px) {
      .layout { flex-direction: column; }
      .sidebar { width: 100%; }
    }
  </style>
</head>
<body>
  <div class="layout">
    <aside class="sidebar">
      <div class="logo">
        <div class="logo-mark">AX</div>
        <div>
          <div style="font-weight:800;font-size:15px;">ARX AUTH</div>
          <div style="font-size:11px;color:var(--muted);">Lua VM & HWID Auth</div>
        </div>
      </div>

      <nav class="menu" id="sidebarMenu">
        <button type="button" class="menu-btn active" data-tab="overview">Dashboard</button>
        <button type="button" class="menu-btn" data-tab="scripts">Scripts & Update</button>
        <button type="button" class="menu-btn" data-tab="keys">Keys & HWID</button>
        <button type="button" class="menu-btn" data-tab="panel">Discord Panel</button>
        <button type="button" class="menu-btn" data-tab="plans">Plans & Profile</button>
        <button type="button" class="menu-btn" data-tab="idcontrol">ID Control</button>
      </nav>

      <div class="user-box">
        <img id="sidebarAvatar" class="avatar" src="" alt="Avatar" />
        <div class="user-meta">
          <div class="user-name" id="sidebarName">Guest User</div>
          <div class="user-id" id="sidebarId">ID: GUEST_ID</div>
          <span class="user-plan" id="sidebarPlan">Starter</span>
        </div>
      </div>
    </aside>

    <main class="content">
      <div class="header">
        <div>
          <h1 class="title">ARX AUTH</h1>
          <div class="sub">Protected scripts, HWID device lock, Discord ID check, and plan controls.</div>
        </div>
        <div class="row-actions">
          <a href="/auth/discord" class="btn btn-primary" id="loginBtn">Discord Login</a>
          <a href="/auth/logout" class="btn hidden" id="logoutBtn">Logout</a>
        </div>
      </div>

      <!-- OVERVIEW -->
      <section id="sec-overview">
        <div class="stats">
          <div class="card" style="margin-bottom:0;"><div class="stat-txt">Scripts</div><div class="stat-num" id="stScripts">0</div></div>
          <div class="card" style="margin-bottom:0;"><div class="stat-txt">Keys</div><div class="stat-num" id="stKeys">0</div></div>
          <div class="card" style="margin-bottom:0;"><div class="stat-txt">HWID Bound</div><div class="stat-num" id="stHwid">0</div></div>
          <div class="card" style="margin-bottom:0;"><div class="stat-txt">Your Plan</div><div class="stat-num" id="stPlan">Starter</div></div>
        </div>
        <div class="card">
          <div class="card-h">Recent Logs</div>
          <div id="logsBox"></div>
        </div>
      </section>

      <!-- SCRIPTS -->
      <section id="sec-scripts" class="hidden">
        <div class="grid-2">
          <div class="card">
            <div class="card-h">Create Script</div>
            <form id="createScriptForm">
              <div class="field"><label>Name</label><input type="text" id="cName" placeholder="ARX Script" required /></div>
              <div class="field"><label>Version</label><input type="text" id="cVersion" value="1.0.0" required /></div>
              <div class="field"><label>Guild ID (Optional)</label><input type="text" id="cGuildId" placeholder="Server ID" /></div>
              <div class="field">
                <label>Protection Level</label>
                <select id="cLevel">
                  <option value="Standard VM">Standard VM</option>
                  <option value="Heavy Multi-Layer VM" selected>Heavy Multi-Layer VM</option>
                  <option value="Maximum Polymorphic VM">Maximum Polymorphic VM</option>
                </select>
              </div>
              <div class="field"><label>Lua Source</label><textarea id="cSource" placeholder='print("ARX AUTH Loaded")' required></textarea></div>
              <div class="chk"><input type="checkbox" id="cKeyless" /><label for="cKeyless" style="margin:0;">Keyless</label></div>
              <div class="chk"><input type="checkbox" id="cHwid" checked /><label for="cHwid" style="margin:0;">HWID Lock (First Device)</label></div>
              <button type="submit" class="btn btn-primary">Create Script</button>
            </form>
          </div>

          <div class="card">
            <div class="card-h">Update Existing Script</div>
            <form id="updateScriptForm">
              <div class="field"><label>Select Existing Script</label><select id="uSelect"></select></div>
              <div class="field"><label>Name</label><input type="text" id="uName" required /></div>
              <div class="field"><label>Version</label><input type="text" id="uVersion" required /></div>
              <div class="field">
                <label>Protection Level</label>
                <select id="uLevel">
                  <option value="Standard VM">Standard VM</option>
                  <option value="Heavy Multi-Layer VM">Heavy Multi-Layer VM</option>
                  <option value="Maximum Polymorphic VM">Maximum Polymorphic VM</option>
                </select>
              </div>
              <div class="field"><label>Updated Lua Source</label><textarea id="uSource" required></textarea></div>
              <div class="chk"><input type="checkbox" id="uKeyless" /><label for="uKeyless" style="margin:0;">Keyless</label></div>
              <div class="chk"><input type="checkbox" id="uHwid" /><label for="uHwid" style="margin:0;">HWID Lock (First Device)</label></div>
              <button type="submit" class="btn btn-primary">Update Script</button>
            </form>
          </div>
        </div>

        <div class="card">
          <div class="card-h">Saved Scripts</div>
          <div id="scriptsBox"></div>
        </div>
      </section>

      <!-- KEYS -->
      <section id="sec-keys" class="hidden">
        <div class="card">
          <div class="card-h">Create Key</div>
          <form id="createKeyForm" class="grid-3">
            <div class="field"><label>Script</label><select id="kScript"></select></div>
            <div class="field"><label>Discord User ID</label><input type="text" id="kOwnerId" placeholder="Discord ID" required /></div>
            <div class="field"><label>Days (0 = Lifetime)</label><input type="number" id="kDays" value="30" min="0" /></div>
            <div class="field"><button type="submit" class="btn btn-primary">Generate Key</button></div>
          </form>
        </div>
        <div class="card">
          <div class="card-h">Keys & HWID Status</div>
          <div id="keysBox"></div>
        </div>
      </section>

      <!-- DISCORD PANEL -->
      <section id="sec-panel" class="hidden">
        <div class="grid-2">
          <div class="card">
            <div class="card-h">Panel Design & Buttons</div>
            <form id="panelForm">
              <div class="field"><label>Title</label><input type="text" id="pTitle" /></div>
              <div class="field"><label>Description</label><textarea id="pDesc" style="min-height:70px;"></textarea></div>
              <div class="field"><label>Image URL</label><input type="text" id="pImg" /></div>
              <div class="field"><label>Footer</label><input type="text" id="pFooter" /></div>
              <div class="field"><label>Get Key Button</label><input type="text" id="bGetKeyLbl" /><div class="chk" style="margin-top:4px;"><input type="checkbox" id="bGetKeyEn" /><label for="bGetKeyEn" style="margin:0;">Enabled</label></div></div>
              <div class="field"><label>Redeem Key Button</label><input type="text" id="bRedeemLbl" /><div class="chk" style="margin-top:4px;"><input type="checkbox" id="bRedeemEn" /><label for="bRedeemEn" style="margin:0;">Enabled</label></div></div>
              <div class="field"><label>Reset HWID Button</label><input type="text" id="bResetLbl" /><div class="chk" style="margin-top:4px;"><input type="checkbox" id="bResetEn" /><label for="bResetEn" style="margin:0;">Enabled</label></div></div>
              <div class="field"><label>Get Script Button</label><input type="text" id="bScriptLbl" /><div class="chk" style="margin-top:4px;"><input type="checkbox" id="bScriptEn" /><label for="bScriptEn" style="margin:0;">Enabled</label></div></div>
              <div class="field"><label>My ID Button</label><input type="text" id="bIdLbl" /><div class="chk" style="margin-top:4px;"><input type="checkbox" id="bIdEn" /><label for="bIdEn" style="margin:0;">Enabled</label></div></div>
              <button type="submit" class="btn btn-primary">Save Panel</button>
            </form>
          </div>
          <div class="card">
            <div class="card-h">Send Panel to Channel</div>
            <form id="sendPanelForm">
              <div class="field"><label>Channel ID</label><input type="text" id="spChannel" placeholder="Discord Channel ID" required /></div>
              <div class="field"><label>Script</label><select id="spScript"></select></div>
              <button type="submit" class="btn btn-primary">Send Panel</button>
            </form>
          </div>
        </div>
      </section>

      <!-- PLANS & PROFILE -->
      <section id="sec-plans" class="hidden">
        <div class="card">
          <div class="card-h">Profile</div>
          <div id="profileBox"></div>
        </div>
        <div class="card">
          <div class="card-h">Plans</div>
          <div class="grid-3" id="plansBox"></div>
        </div>
        <div class="card hidden" id="adminPlanBox">
          <div class="card-h">Plan Manager (?admin=1)</div>
          <form id="newPlanForm" class="grid-2">
            <div class="field"><label>Plan Name</label><input type="text" id="plName" required /></div>
            <div class="field"><label>Price</label><input type="text" id="plPrice" value="19.99" required /></div>
            <div class="field"><label>Billing</label><input type="text" id="plBilling" value="Monthly" required /></div>
            <div class="field"><label>Max Scripts</label><input type="number" id="plScripts" value="20" min="1" /></div>
            <div class="field"><label>Max Keys</label><input type="number" id="plKeys" value="500" min="1" /></div>
            <div class="field"><label>Description</label><input type="text" id="plDesc" value="Custom plan" /></div>
            <div class="field"><button type="submit" class="btn btn-primary">Create Plan</button></div>
          </form>
          <form id="assignPlanForm" class="grid-2" style="margin-top:12px;">
            <div class="field"><label>Discord User ID</label><input type="text" id="asUid" required /></div>
            <div class="field"><label>Plan</label><select id="asPlan"></select></div>
            <div class="field"><button type="submit" class="btn btn-primary">Assign Plan</button></div>
          </form>
        </div>
      </section>

      <!-- ID CONTROL -->
      <section id="sec-idcontrol" class="hidden">
        <div class="card">
          <div class="card-h">Authorized Discord IDs</div>
          <form id="addIdForm" class="row-actions" style="margin-bottom:12px;">
            <input type="text" id="newIdInput" placeholder="Discord User ID" style="max-width:280px;" required />
            <button type="submit" class="btn btn-primary">Add ID</button>
          </form>
          <div id="idsBox"></div>
        </div>
      </section>
    </main>
  </div>

  <div class="toast" id="toast"></div>

  <script>
    (function () {
      const APP = ${initialPayload};

      const toast = (msg) => {
        const el = document.getElementById("toast");
        el.textContent = msg;
        el.style.display = "block";
        clearTimeout(window.__t);
        window.__t = setTimeout(() => { el.style.display = "none"; }, 3000);
      };

      const reqApi = async (url, method = "GET", body = null) => {
        const opts = { method, headers: { "Content-Type": "application/json" } };
        if (body !== null) opts.body = JSON.stringify(body);
        const r = await fetch(url, opts);
        const d = await r.json();
        if (!r.ok || d.ok === false) throw new Error(d.error || "Error");
        return d;
      };

      const setTab = (tab) => {
        document.querySelectorAll("#sidebarMenu .menu-btn").forEach((b) => {
          b.classList.toggle("active", b.dataset.tab === tab);
        });
        ["overview", "scripts", "keys", "panel", "plans", "idcontrol"].forEach((k) => {
          const sec = document.getElementById("sec-" + k);
          if (sec) sec.classList.toggle("hidden", k !== tab);
        });
      };

      document.getElementById("sidebarMenu").addEventListener("click", (e) => {
        const btn = e.target.closest(".menu-btn");
        if (btn && btn.dataset.tab) setTab(btn.dataset.tab);
      });

      const fillScriptSelects = () => {
        const list = [
          document.getElementById("uSelect"),
          document.getElementById("kScript"),
          document.getElementById("spScript")
        ];
        list.forEach((sel) => {
          if (!sel) return;
          const prev = sel.value;
          sel.innerHTML = "";
          if (!APP.scripts.length) {
            const o = document.createElement("option");
            o.value = "";
            o.textContent = "No scripts";
            sel.appendChild(o);
            return;
          }
          APP.scripts.forEach((s) => {
            const o = document.createElement("option");
            o.value = s.id;
            o.textContent = s.name + " (v" + s.version + ")";
            sel.appendChild(o);
          });
          if (prev && APP.scripts.some((s) => s.id === prev)) sel.value = prev;
        });
        syncUpdateForm();
      };

      const syncUpdateForm = () => {
        const sel = document.getElementById("uSelect");
        const s = APP.scripts.find((x) => x.id === sel.value);
        if (!s) return;
        document.getElementById("uName").value = s.name || "";
        document.getElementById("uVersion").value = s.version || "1.0.0";
        document.getElementById("uLevel").value = s.obfuscationLevel || "Heavy Multi-Layer VM";
        document.getElementById("uSource").value = s.sourceCode || "";
        document.getElementById("uKeyless").checked = Boolean(s.keyless);
        document.getElementById("uHwid").checked = s.hwidLock !== false;
      };

      document.getElementById("uSelect").addEventListener("change", syncUpdateForm);

      const render = () => {
        const u = APP.sessionUser;
        const isLogged = u && u.discordId !== "GUEST_ID";
        document.getElementById("loginBtn").classList.toggle("hidden", isLogged);
        document.getElementById("logoutBtn").classList.toggle("hidden", !isLogged);

        document.getElementById("sidebarAvatar").src = u.avatarUrl;
        document.getElementById("sidebarName").textContent = u.globalName;
        document.getElementById("sidebarId").textContent = "ID: " + u.discordId;

        const plan = APP.plans.find((p) => p.id === u.planId) || APP.plans[0];
        document.getElementById("sidebarPlan").textContent = plan ? plan.name : "Starter";
        document.getElementById("stPlan").textContent = plan ? plan.name : "Starter";

        if (isLogged && !document.getElementById("kOwnerId").value) {
          document.getElementById("kOwnerId").value = u.discordId;
        }

        document.getElementById("stScripts").textContent = String(APP.scripts.length);
        document.getElementById("stKeys").textContent = String(APP.keys.length);
        document.getElementById("stHwid").textContent = String(APP.keys.filter((k) => Boolean(k.hwid)).length);

        fillScriptSelects();

        document.getElementById("logsBox").innerHTML = APP.auditLogs.length
          ? APP.auditLogs
              .slice(0, 10)
              .map(
                (l) =>
                  '<div class="item"><div><strong>' +
                  l.action +
                  '</strong><div class="meta">' +
                  l.actorId +
                  " • " +
                  l.details +
                  '</div></div><div class="meta">' +
                  new Date(l.timestamp).toLocaleString() +
                  "</div></div>"
              )
              .join("")
          : '<div class="meta">No logs yet.</div>';

        document.getElementById("scriptsBox").innerHTML = APP.scripts.length
          ? APP.scripts
              .map(
                (s) =>
                  '<div class="item"><div style="flex:1;"><strong>' +
                  s.name +
                  " (v" +
                  s.version +
                  ')</strong><div class="meta">' +
                  s.obfuscationLevel +
                  " • HWID: " +
                  (s.hwidLock !== false ? "Locked" : "Off") +
                  '</div><div class="snippet">loadstring(game:HttpGet("' +
                  APP.baseUrl +
                  "/loader/" +
                  s.id +
                  '?key=KEY&uid=' +
                  u.discordId +
                  '"))()</div></div><button type="button" class="btn btn-danger" data-del-script="' +
                  s.id +
                  '">Delete</button></div>'
              )
              .join("")
          : '<div class="meta">No scripts yet.</div>';

        document.getElementById("keysBox").innerHTML = APP.keys.length
          ? APP.keys
              .map(
                (k) =>
                  '<div class="item"><div><strong>' +
                  k.key +
                  '</strong><div class="meta">ID: ' +
                  (k.ownerId || "None") +
                  " • HWID: " +
                  (k.hwid || "Unbound (First Device)") +
                  '</div></div><div class="row-actions"><button type="button" class="btn" data-reset-hwid="' +
                  k.id +
                  '">Reset HWID</button><button type="button" class="btn btn-danger" data-del-key="' +
                  k.id +
                  '">Delete</button></div></div>'
              )
              .join("")
          : '<div class="meta">No keys yet.</div>';

        const pd = APP.panelDesign;
        document.getElementById("pTitle").value = pd.title || "";
        document.getElementById("pDesc").value = pd.description || "";
        document.getElementById("pImg").value = pd.imageUrl || "";
        document.getElementById("pFooter").value = pd.footerText || "";
        document.getElementById("bGetKeyLbl").value = pd.buttons.getKey.label;
        document.getElementById("bGetKeyEn").checked = pd.buttons.getKey.enabled !== false;
        document.getElementById("bRedeemLbl").value = pd.buttons.redeemKey.label;
        document.getElementById("bRedeemEn").checked = pd.buttons.redeemKey.enabled !== false;
        document.getElementById("bResetLbl").value = pd.buttons.resetHwid.label;
        document.getElementById("bResetEn").checked = pd.buttons.resetHwid.enabled !== false;
        document.getElementById("bScriptLbl").value = pd.buttons.getScript.label;
        document.getElementById("bScriptEn").checked = pd.buttons.getScript.enabled !== false;
        document.getElementById("bIdLbl").value = pd.buttons.checkId.label;
        document.getElementById("bIdEn").checked = pd.buttons.checkId.enabled !== false;

        document.getElementById("profileBox").innerHTML =
          '<div style="display:flex;align-items:center;gap:12px;"><img class="avatar" src="' +
          u.avatarUrl +
          '" alt="Avatar" /><div><div><strong>' +
          u.globalName +
          "</strong> (@" +
          u.username +
          ')</div><div class="meta">Discord ID: <code>' +
          u.discordId +
          "</code> • Plan: <strong>" +
          (plan ? plan.name : "Starter") +
          "</strong> • HWID Resets: " +
          u.hwidResetsUsed +
          "</div></div></div>";

        document.getElementById("plansBox").innerHTML = APP.plans
          .map(
            (p) =>
              '<div class="card" style="margin-bottom:0;"><div class="card-h">' +
              p.name +
              '</div><div class="stat-num">$' +
              p.price +
              '</div><div class="meta">' +
              p.billing +
              " • Scripts: " +
              p.maxScripts +
              " • Keys: " +
              p.maxKeys +
              '</div><div class="meta" style="margin-top:6px;">' +
              p.description +
              "</div></div>"
          )
          .join("");

        document.getElementById("adminPlanBox").classList.toggle("hidden", !APP.isAdminMode);
        document.getElementById("asPlan").innerHTML = APP.plans
          .map((p) => '<option value="' + p.id + '">' + p.name + "</option>")
          .join("");

        document.getElementById("idsBox").innerHTML = APP.authorizedAdminIds.length
          ? APP.authorizedAdminIds
              .map(
                (id) =>
                  '<div class="item"><code>' +
                  id +
                  '</code><button type="button" class="btn btn-danger" data-del-id="' +
                  id +
                  '">Remove</button></div>'
              )
              .join("")
          : '<div class="meta">No authorized IDs.</div>';
      };

      document.getElementById("scriptsBox").addEventListener("click", async (e) => {
        const b = e.target.closest("[data-del-script]");
        if (!b) return;
        try {
          const r = await reqApi("/api/scripts/" + encodeURIComponent(b.dataset.delScript), "DELETE");
          APP.scripts = r.scripts;
          render();
          toast("Deleted.");
        } catch (err) { toast(err.message); }
      });

      document.getElementById("keysBox").addEventListener("click", async (e) => {
        const rBtn = e.target.closest("[data-reset-hwid]");
        const dBtn = e.target.closest("[data-del-key]");
        try {
          if (rBtn) {
            const r = await reqApi("/api/keys/" + encodeURIComponent(rBtn.dataset.resetHwid) + "/reset-hwid", "POST");
            APP.keys = r.keys;
            render();
            toast("HWID reset.");
          } else if (dBtn) {
            const r = await reqApi("/api/keys/" + encodeURIComponent(dBtn.dataset.delKey), "DELETE");
            APP.keys = r.keys;
            render();
            toast("Key deleted.");
          }
        } catch (err) { toast(err.message); }
      });

      document.getElementById("idsBox").addEventListener("click", async (e) => {
        const b = e.target.closest("[data-del-id]");
        if (!b) return;
        try {
          const r = await reqApi("/api/admin-ids/" + encodeURIComponent(b.dataset.delId), "DELETE");
          APP.authorizedAdminIds = r.authorizedAdminIds;
          render();
          toast("ID removed.");
        } catch (err) { toast(err.message); }
      });

      document.getElementById("createScriptForm").addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          const r = await reqApi("/api/scripts", "POST", {
            name: document.getElementById("cName").value.trim(),
            version: document.getElementById("cVersion").value.trim(),
            guildId: document.getElementById("cGuildId").value.trim(),
            obfuscationLevel: document.getElementById("cLevel").value,
            sourceCode: document.getElementById("cSource").value,
            keyless: document.getElementById("cKeyless").checked,
            hwidLock: document.getElementById("cHwid").checked
          });
          APP.scripts = r.scripts;
          APP.auditLogs = r.auditLogs;
          render();
          toast("Script created.");
        } catch (err) { toast(err.message); }
      });

      document.getElementById("updateScriptForm").addEventListener("submit", async (e) => {
        e.preventDefault();
        const id = document.getElementById("uSelect").value;
        if (!id) return toast("Select a script.");
        try {
          const r = await reqApi("/api/scripts/" + encodeURIComponent(id), "PUT", {
            name: document.getElementById("uName").value.trim(),
            version: document.getElementById("uVersion").value.trim(),
            obfuscationLevel: document.getElementById("uLevel").value,
            sourceCode: document.getElementById("uSource").value,
            keyless: document.getElementById("uKeyless").checked,
            hwidLock: document.getElementById("uHwid").checked
          });
          APP.scripts = r.scripts;
          APP.auditLogs = r.auditLogs;
          render();
          toast("Script updated.");
        } catch (err) { toast(err.message); }
      });

      document.getElementById("createKeyForm").addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          const r = await reqApi("/api/keys", "POST", {
            scriptId: document.getElementById("kScript").value,
            ownerId: document.getElementById("kOwnerId").value.trim(),
            daysValid: Number(document.getElementById("kDays").value || 30)
          });
          APP.keys = r.keys;
          render();
          toast("Key created.");
        } catch (err) { toast(err.message); }
      });

      document.getElementById("panelForm").addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          const r = await reqApi("/api/panel-design", "POST", {
            title: document.getElementById("pTitle").value.trim(),
            description: document.getElementById("pDesc").value,
            imageUrl: document.getElementById("pImg").value.trim(),
            footerText: document.getElementById("pFooter").value.trim(),
            buttons: {
              getKey: { label: document.getElementById("bGetKeyLbl").value.trim() || "Get Key", enabled: document.getElementById("bGetKeyEn").checked },
              redeemKey: { label: document.getElementById("bRedeemLbl").value.trim() || "Redeem Key", enabled: document.getElementById("bRedeemEn").checked },
              resetHwid: { label: document.getElementById("bResetLbl").value.trim() || "Reset HWID", enabled: document.getElementById("bResetEn").checked },
              getScript: { label: document.getElementById("bScriptLbl").value.trim() || "Get Script", enabled: document.getElementById("bScriptEn").checked },
              checkId: { label: document.getElementById("bIdLbl").value.trim() || "My ID", enabled: document.getElementById("bIdEn").checked }
            }
          });
          APP.panelDesign = r.panelDesign;
          render();
          toast("Panel saved.");
        } catch (err) { toast(err.message); }
      });

      document.getElementById("sendPanelForm").addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          await reqApi("/api/panel/send", "POST", {
            channelId: document.getElementById("spChannel").value.trim(),
            scriptId: document.getElementById("spScript").value
          });
          toast("Panel sent.");
        } catch (err) { toast(err.message); }
      });

      document.getElementById("newPlanForm").addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          const r = await reqApi("/api/plans", "POST", {
            name: document.getElementById("plName").value.trim(),
            price: document.getElementById("plPrice").value.trim(),
            billing: document.getElementById("plBilling").value.trim(),
            maxScripts: Number(document.getElementById("plScripts").value || 10),
            maxKeys: Number(document.getElementById("plKeys").value || 250),
            description: document.getElementById("plDesc").value.trim()
          });
          APP.plans = r.plans;
          render();
          toast("Plan created.");
        } catch (err) { toast(err.message); }
      });

      document.getElementById("assignPlanForm").addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          const r = await reqApi("/api/plans/assign", "POST", {
            discordId: document.getElementById("asUid").value.trim(),
            planId: document.getElementById("asPlan").value
          });
          if (APP.sessionUser && APP.sessionUser.discordId === r.discordId) {
            APP.sessionUser.planId = r.planId;
          }
          render();
          toast("Plan assigned.");
        } catch (err) { toast(err.message); }
      });

      document.getElementById("addIdForm").addEventListener("submit", async (e) => {
        e.preventDefault();
        try {
          const r = await reqApi("/api/admin-ids", "POST", {
            discordId: document.getElementById("newIdInput").value.trim()
          });
          APP.authorizedAdminIds = r.authorizedAdminIds;
          document.getElementById("newIdInput").value = "";
          render();
          toast("ID added.");
        } catch (err) { toast(err.message); }
      });

      render();
    })();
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
    if (req.method === "GET" && pathname === "/") {
      const html = renderDashboardHtml(sessionUser, baseUrl, isAdminMode);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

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
            res.end(`return error("[${BRAND_NAME}] HWID mismatch! Reset HWID to bind a new device.")`);
            return;
          }
        }
      }

      const payload = obfuscateLuaSource(scriptObj.sourceCode, scriptObj.obfuscationLevel);
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(payload);
      return;
    }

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
      addAuditLog(actorId, "script_created", `Created ${created.name} (v${created.version})`);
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
      addAuditLog(actorId, "script_updated", `Updated ${target.name} (v${target.version})`);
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
