require("dotenv").config();


const fs = require('fs');
const path = require('path');
const {
  Client,
  GatewayIntentBits,
  Partials,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  REST,
  Routes,
  PermissionFlagsBits,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
  MessageFlags
} = require('discord.js');

const winston = require('winston');

const CONFIG_FILE = path.resolve(__dirname, 'guildConfigs.json');

const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.printf(({ timestamp, level, message, ...meta }) => {
      const metaStr = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : '';
      return `${timestamp} ${level.toUpperCase()}: ${message}${metaStr}`;
    })
  ),
  transports: [new winston.transports.Console()]
});

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMembers,
    GatewayIntentBits.MessageContent
  ],
  partials: [Partials.Channel]
});

client.on('error', err => {
  try {
    logger.error('Client error', { error: err.message, stack: err.stack });
  } catch {}
});
process.on('unhandledRejection', err => {
  try {
    logger.error('Unhandled rejection', { error: (err && err.message) || String(err), stack: (err && err.stack) || null });
  } catch {}
});

// Token must be provided via environment
const TOKEN = process.env.DISCORD_TOKEN;
if (!TOKEN) {
  logger.error('DISCORD_TOKEN environment variable is required');
  process.exit(1);
}
const CLIENT_ID = process.env.CLIENT_ID || '1449979360726487104';

const guildConfigs = new Map();
const roleMenus = new Map();
if (!client._temp) client._temp = new Map();

const colors = [
  0xff0000, 0xffa500, 0xffff00, 0x00ff00,
  0x00ffff, 0x0000ff, 0x800080, 0xff00ff,
  0x808080, 0x008080
];

const ROLE_MODES = { MULTIPLE: 'multiple', UNIQUE: 'unique', ONCE: 'once' };
const BUTTON_STYLES = ['Primary', 'Secondary', 'Success', 'Danger'];

let saveTimeout = null;

function loadConfigs() {
  try {
    if (!fs.existsSync(CONFIG_FILE)) return;
    const raw = fs.readFileSync(CONFIG_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    for (const [guildId, conf] of Object.entries(parsed)) {
      if (Array.isArray(conf)) {
        const normalized = conf.map(cat => {
          const roles = (cat.roles || []).map(r => {
            if (typeof r === 'string') return { name: r, buttonStyle: 'Secondary', roleId: null };
            return { name: r.name || r.role || 'Unknown', buttonStyle: r.buttonStyle || 'Secondary', roleId: r.roleId || null };
          });
          return {
            category: cat.category,
            roles,
            mode: cat.mode || ROLE_MODES.MULTIPLE,
            emoji: cat.emoji || '',
            maxRoles: cat.maxRoles || null,
            embedText: cat.embedText || null,
            defaultButton: cat.defaultButton || 'Secondary',
            filters: cat.filters || { blacklist: [], whitelist: [] }
          };
        });
        guildConfigs.set(guildId, normalized);
      } else if (conf && Array.isArray(conf.categories)) {
        const migrated = conf.categories.map(cat => {
          const roles = (cat.roles || []).map(r => typeof r === 'string'
            ? { name: r, buttonStyle: 'Secondary', roleId: null }
            : { name: r.name || 'Unknown', buttonStyle: r.buttonStyle || 'Secondary', roleId: r.roleId || null });
          return {
            category: cat.category,
            roles,
            mode: cat.mode || ROLE_MODES.MULTIPLE,
            emoji: cat.emoji || '',
            maxRoles: cat.maxRoles || null,
            embedText: cat.embedText || null,
            defaultButton: cat.defaultButton || 'Secondary',
            filters: cat.filters || { blacklist: [], whitelist: [] }
          };
        });
        guildConfigs.set(guildId, migrated);
      } else {
        guildConfigs.set(guildId, conf);
      }
    }
    logger.info('Loaded guild configuration', { file: CONFIG_FILE });
  } catch (err) {
    logger.error('Failed to load configs', { error: err.message });
  }
}

function scheduleSave() {
  if (saveTimeout) clearTimeout(saveTimeout);
  saveTimeout = setTimeout(() => {
    try {
      const obj = Object.fromEntries(guildConfigs);
      fs.writeFileSync(CONFIG_FILE, JSON.stringify(obj, null, 2), 'utf8');
      logger.info('Saved guild configuration', { file: CONFIG_FILE });
    } catch (err) {
      logger.error('Failed to save configs', { error: err.message });
    }
  }, 500);
}
function saveNow() {
  if (saveTimeout) clearTimeout(saveTimeout);
  try {
    const obj = Object.fromEntries(guildConfigs);
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(obj, null, 2), 'utf8');
    logger.info('Saved guild configuration (now)', { file: CONFIG_FILE });
  } catch (err) {
    logger.error('Failed to save configs (now)', { error: err.message });
  }
}

function ensureGuildConfig(gid) {
  if (!guildConfigs.has(gid)) guildConfigs.set(gid, []);
  return guildConfigs.get(gid);
}
function makeCustomId(category, roleName) {
  return `role|${encodeURIComponent(category)}|${encodeURIComponent(roleName)}`;
}
function parseCustomId(customId) {
  const parts = customId.split('|');
  if (parts.length < 3) return [null, null];
  return [decodeURIComponent(parts[1]), decodeURIComponent(parts[2])];
}
function hasAdmin(interaction) {
  try {
    if (interaction.memberPermissions && interaction.memberPermissions.has) {
      return interaction.memberPermissions.has(PermissionFlagsBits.Administrator);
    }
    if (interaction.member && interaction.member.permissions && interaction.member.permissions.has) {
      return interaction.member.permissions.has(PermissionFlagsBits.Administrator);
    }
    return false;
  } catch { return false; }
}
function getModeText(mode) {
  switch (mode) {
    case ROLE_MODES.UNIQUE: return '(Pick ONE only)';
    case ROLE_MODES.ONCE: return '(Permanent - cannot remove)';
    case ROLE_MODES.MULTIPLE:
    default: return '(Pick multiple)';
  }
}
function buildCategoryDescription(cat) {
  if (cat.embedText && typeof cat.embedText === 'string' && cat.embedText.trim().length > 0) return cat.embedText;
  const modeText = getModeText(cat.mode);
  const maxText = cat.maxRoles ? `\n**Max roles:** ${cat.maxRoles}` : '';
  return `Click the buttons below to toggle roles. ${modeText}${maxText}\n\nYou will receive a private confirmation message.`;
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function matchesAnyPattern(name, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false;
  const n = String(name || '').toLowerCase();
  for (const pat of patterns) {
    const p = String(pat || '').toLowerCase();
    const re = new RegExp('^' + p.split('*').map(escapeRegex).join('.*') + '$');
    if (re.test(n)) return true;
  }
  return false;
}
async function roleIsSafeToImport(guild, role) {
  try {
    const me = guild.members.me || await guild.members.fetchMe().catch(() => null);
    if (!me) return false;
    if (!role || role.name === '@everyone') return false;
    if (role.managed) return false;
    const dangerous = [
      PermissionFlagsBits.Administrator,
      PermissionFlagsBits.ManageGuild,
      PermissionFlagsBits.ManageRoles,
      PermissionFlagsBits.BanMembers,
      PermissionFlagsBits.KickMembers,
      PermissionFlagsBits.ManageChannels,
      PermissionFlagsBits.MentionEveryone
    ];
    for (const p of dangerous) {
      if (role.permissions.has(p)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isRoleAssignable(guild, role) {
  try {
    const me = guild.members.me;
    if (!me) return false;
    if (!role || role.managed) return false;
    return role.comparePositionTo(me.roles.highest) < 0;
  } catch {
    return false;
  }
}

function normalizeButtonStyle(value) {
  if (!value) return null;
  const v = String(value).trim();
  const found = BUTTON_STYLES.find(s => s.toLowerCase() === v.toLowerCase());
  if (found) return found;
  const t = v.charAt(0).toUpperCase() + v.slice(1).toLowerCase();
  return BUTTON_STYLES.includes(t) ? t : null;
}

function mapStyleKeyToEnum(key) {
  const k = (key || '').toString().trim().toLowerCase();
  if (k === 'primary') return ButtonStyle.Primary;
  if (k === 'secondary') return ButtonStyle.Secondary;
  if (k === 'success') return ButtonStyle.Success;
  if (k === 'danger') return ButtonStyle.Danger;
  return ButtonStyle.Secondary;
}

// Ensure color index is finite and return a color number from the palette.
function safeColorByIndex(idx) {
  const i = Number.isFinite(idx) ? Math.floor(idx) : 0;
  const len = colors.length || 1;
  const safeIndex = ((i % len) + len) % len;
  return colors[safeIndex];
}

// Central role creation helper with improved logging and safe color handling.
// Returns created role or null on error.
async function createGuildRole(guild, name, colorIndex = 0, reason = 'Self-role setup') {
  try {
    const colorVal = safeColorByIndex(colorIndex);
    const djsVersion = (() => {
      try { return require('discord.js/package.json').version || '14.0.0'; } catch { return '14.0.0'; }
    })();
    const major = Number(String(djsVersion).split('.')[0]) || 14;
    const opts = major >= 15 ? { name, colors: [colorVal], reason } : { name, color: colorVal, reason };
    const created = await guild.roles.create(opts);
    return created;
  } catch (err) {
    logger.warn('Failed to create role', { name, error: err.message, stack: err.stack });
    return null;
  }
}

// Update posted menus in-place
async function updatePostedMenus(guildId) {
  try {
    const menu = roleMenus.get(guildId);
    if (!menu) return;
    const config = ensureGuildConfig(guildId);
    if (!config || config.length === 0) return;
    const channel = await client.channels.fetch(menu.channelId).catch(() => null);
    if (!channel || !channel.isTextBased?.()) return;
    for (let idx = 0; idx < (menu.messageIds || []).length; idx++) {
      const mid = menu.messageIds[idx];
      const cat = config[idx];
      if (!cat) continue;
      const embed = new EmbedBuilder()
        .setTitle(`${cat.emoji} ${cat.category}`)
        .setDescription(buildCategoryDescription(cat))
        .setColor(0x5865F2)
        .setFooter({ text: 'Click a button to toggle a role' });
      const rows = [];
      for (let i = 0; i < cat.roles.length; i += 5) {
        const row = new ActionRowBuilder();
        const chunk = cat.roles.slice(i, i + 5);
        for (const roleObj of chunk) {
          const styleKey = normalizeButtonStyle(roleObj.buttonStyle) || normalizeButtonStyle(cat.defaultButton) || 'Secondary';
          const styleEnum = mapStyleKeyToEnum(styleKey);
          row.addComponents(
            new ButtonBuilder()
              .setCustomId(makeCustomId(cat.category, roleObj.name))
              .setLabel(roleObj.name)
              .setStyle(styleEnum)
          );
        }
        rows.push(row);
      }
      try {
        const msg = await channel.messages.fetch(mid).catch(() => null);
        if (!msg) continue;
        await msg.edit({ embeds: [embed], components: rows }).catch(() => {});
      } catch (err) { /* ignore */ }
    }
  } catch (err) {
    logger.warn('updatePostedMenus failed', { error: err.message });
  }
}

// Rebuild posted menus by deleting old messages and posting fresh ones
async function rebuildMenusForGuild(guild) {
  try {
    const menu = roleMenus.get(guild.id);
    const config = ensureGuildConfig(guild.id);
    if (!config || config.length === 0) return;

    if (menu && menu.channelId && Array.isArray(menu.messageIds)) {
      const ch = await guild.channels.fetch(menu.channelId).catch(() => null);
      if (ch && ch.isTextBased?.()) {
        for (const mid of menu.messageIds) {
          try { const m = await ch.messages.fetch(mid).catch(() => null); if (m) await m.delete().catch(() => {}); } catch {}
        }
      }
    }

    const channelId = menu?.channelId;
    if (!channelId) return;
    const channel = await guild.channels.fetch(channelId).catch(() => null);
    if (!channel || !channel.isTextBased?.()) return;

    const sentIds = [];
    for (const cat of config) {
      const embed = new EmbedBuilder().setTitle(`${cat.emoji} ${cat.category}`).setDescription(buildCategoryDescription(cat)).setColor(0x5865F2).setFooter({ text: 'Click a button to toggle a role' });
      const rows = [];
      for (let i = 0; i < cat.roles.length; i += 5) {
        const row = new ActionRowBuilder();
        const chunk = cat.roles.slice(i, i + 5);
        for (const roleObj of chunk) {
          const styleKey = normalizeButtonStyle(roleObj.buttonStyle) || normalizeButtonStyle(cat.defaultButton) || 'Secondary';
          const styleEnum = mapStyleKeyToEnum(styleKey);
          row.addComponents(
            new ButtonBuilder()
              .setCustomId(makeCustomId(cat.category, roleObj.name))
              .setLabel(roleObj.name)
              .setStyle(styleEnum)
          );
        }
        rows.push(row);
      }
      const m = await channel.send({ embeds: [embed], components: rows }).catch(() => null);
      if (m) sentIds.push(m.id);
      await new Promise(r => setTimeout(r, 200));
    }
    if (sentIds.length) roleMenus.set(guild.id, { channelId: channel.id, messageIds: sentIds });
  } catch (err) {
    logger.warn('rebuildMenusForGuild failed', { error: err.message });
  }
}

async function registerCommands() {
  const commands = [
    { name: 'help', description: 'How to set up and use self-roles' },

    {
      name: 'rolecreate',
      description: 'Add one or more roles to a category (admins)',
      options: [
        { name: 'category', description: 'Category name', type: 3, required: true },
        { name: 'rolename', description: 'Role name or list like "A, B, C"', type: 3, required: true },
        { name: 'button', description: 'Button style (Primary, Secondary, Success, Danger)', type: 3, required: false, choices: BUTTON_STYLES.map(s => ({ name: s, value: s })) }
      ]
    },

    {
      name: 'roleconfig',
      description: 'Change a role’s button style (admins)',
      options: [
        { name: 'category', description: 'Category', type: 3, required: true },
        { name: 'rolename', description: 'Role name', type: 3, required: true },
        { name: 'button', description: 'Button style (Primary, Secondary, Success, Danger)', type: 3, required: false, choices: BUTTON_STYLES.map(s => ({ name: s, value: s })) }
      ]
    },

    {
      name: 'categorycreate',
      description: 'Make a category for your roles (admins)',
      options: [
        { name: 'name', description: 'Category name', type: 3, required: true },
        { name: 'emoji', description: 'Emoji (optional)', type: 3, required: false },
        { name: 'embed_text', description: 'Custom embed text (use \\n for lines)', type: 3, required: false },
        { name: 'default_button', description: 'Default button style for roles in this category', type: 3, required: false, choices: BUTTON_STYLES.map(s => ({ name: s, value: s })) }
      ]
    },

    {
      name: 'categoryconfig',
      description: 'Set category rules: multiple|unique|once (admins)',
      options: [
        { name: 'category', description: 'Category name', type: 3, required: true },
        { name: 'mode', description: 'multiple|unique|once', type: 3, required: false, choices: [{ name: 'multiple', value: 'multiple' }, { name: 'unique', value: 'unique' }, { name: 'once', value: 'once' }] },
        { name: 'max_roles', description: 'Max roles (multiple mode)', type: 4, required: false },
        { name: 'embed_text', description: 'Custom embed text', type: 3, required: false },
        { name: 'default_button', description: 'Default button style', type: 3, required: false, choices: BUTTON_STYLES.map(s => ({ name: s, value: s })) }
      ]
    },

    { name: 'categorydelete', description: 'Delete a category (admins)', options: [{ name: 'name', description: 'Category name', type: 3, required: true }] },

    { name: 'roledelete', description: 'Remove a role from a category (admins)', options: [{ name: 'category', description: 'Category name', type: 3, required: true }, { name: 'rolename', description: 'Role name', type: 3, required: true }] },

    { name: 'viewconfig', description: 'See current setup (admins)' },

    { name: 'clearconfig', description: 'Erase this server’s setup (admins)' },

    { name: 'roles', description: 'Open the role menu' },

    { name: 'rolestats', description: 'See how many people have each role (admins)' },

    {
      name: 'importroles',
      description: 'Find safe roles and import to a category (admins)',
      options: [
        { name: 'category', description: 'Category to import into', type: 3, required: true }
      ]
    },

    {
      name: 'importfilter',
      description: 'Set filters for role import (admins)',
      options: [
        { name: 'action', description: 'add, remove, or list', type: 3, required: true, choices: [{ name: 'add', value: 'add' }, { name: 'remove', value: 'remove' }, { name: 'list', value: 'list' }] },
        { name: 'type', description: 'blacklist or whitelist', type: 3, required: false, choices: [{ name: 'blacklist', value: 'blacklist' }, { name: 'whitelist', value: 'whitelist' }] },
        { name: 'pattern', description: 'Pattern (use * as wildcard)', type: 3, required: false }
      ]
    },

    {
      name: 'previewcategory',
      description: 'Preview how a category will look (admins)',
      options: [{ name: 'category', description: 'Category name', type: 3, required: true }]
    }
  ];

  const rest = new REST({ version: '10' }).setToken(TOKEN);
  try {
    logger.info('Registering slash commands (may take a minute)...');
    const appId = (client.application && client.application.id) ? client.application.id : CLIENT_ID;
    await rest.put(Routes.applicationCommands(appId), { body: commands });
    logger.info('Slash commands registered');
  } catch (err) {
    logger.error('Error registering commands', { error: err.message });
  }
}

// ready handler (future-proof)
let _started = false;
async function onClientReady() {
  if (_started) return;
  _started = true;
  logger.info(`Logged in as ${client.user.tag}`);
  loadConfigs();
  await registerCommands();
}
client.once('clientReady', onClientReady);

// Interaction handler
client.on('interactionCreate', async interaction => {
  try {
    if (interaction.isChatInputCommand()) {
      if (interaction.commandName === 'help') {
        const embed = new EmbedBuilder()
          .setTitle('Self-Role Bot — Quick Guide')
          .setColor(0x5865F2)
          .setDescription('Pick your roles with simple buttons. Admins set up categories; everyone uses /roles.')
          .addFields(
            { name: 'Members', value: 'Find the server’s role menu message and tap buttons to add or remove roles. You get a private confirmation message.' },
            { name: 'Modes', value: '**multiple**: Pick many (default)\n**unique**: Pick one only; choosing a new one replaces the old. Tapping the same role removes it.\n**once**: Pick once; only an admin can change it later.' },
            { name: 'Admins: Setup (3 steps)', value: '1) `/categorycreate name:Favorites`\n2) `/rolecreate category:Favorites rolename:\"Red, Blue, Green\"`\n3) `/roles` to post the menu' },
            { name: 'Change rules', value: '`/categoryconfig category:Favorites mode:multiple|unique|once max_roles:<number>`' },
            { name: 'Button styles', value: 'Primary • Secondary • Success • Danger' },
            { name: 'Admin tip', value: 'Make sure the bot’s role is above the roles you want it to give. Otherwise Discord blocks assignment.' }
          )
          .setFooter({ text: 'Admins: use the config commands. Members: use /roles' });

        return await interaction.reply({ embeds: [embed], flags: MessageFlags.Ephemeral });
      }

      // CATEGORYCREATE
      if (interaction.commandName === 'categorycreate') {
        if (!hasAdmin(interaction)) {
          return interaction.reply({ content: 'You must be an Administrator to create categories.', flags: MessageFlags.Ephemeral });
        }
        const name = interaction.options.getString('name');
        const emoji = interaction.options.getString('emoji') || '';
        const embedText = interaction.options.getString('embed_text') || null;
        const defaultButton = normalizeButtonStyle(interaction.options.getString('default_button')) || 'Secondary';
        const config = ensureGuildConfig(interaction.guild.id);
        if (config.find(c => c.category === name)) {
          return interaction.reply({ content: `Category "${name}" already exists. Use /categoryconfig to edit it.`, flags: MessageFlags.Ephemeral });
        }
        config.push({ category: name, roles: [], mode: ROLE_MODES.MULTIPLE, emoji, maxRoles: null, embedText, defaultButton, filters: { blacklist: [], whitelist: [] } });
        scheduleSave();
        return interaction.reply({ content: `Created category "${emoji} ${name}" with default button ${defaultButton}.`, flags: MessageFlags.Ephemeral });
      }

      // ROLECREATE
      if (interaction.commandName === 'rolecreate') {
        if (!hasAdmin(interaction)) {
          return await interaction.reply({ content: 'You must be an Administrator to add roles.', flags: MessageFlags.Ephemeral });
        }
        const me = interaction.guild.members.me;
        if (!me || !me.permissions.has(PermissionFlagsBits.ManageRoles)) {
          return await interaction.reply({ content: 'I need the Manage Roles permission to add roles. Please grant it to the bot and try again.', flags: MessageFlags.Ephemeral });
        }
        const category = interaction.options.getString('category');
        const rolenamesRaw = interaction.options.getString('rolename') || '';
        const buttonOption = interaction.options.getString('button') || null;
        const config = ensureGuildConfig(interaction.guild.id);
        let cat = config.find(c => c.category === category);
        if (!cat) {
          cat = { category, roles: [], mode: ROLE_MODES.MULTIPLE, emoji: '', maxRoles: null, embedText: null, defaultButton: 'Secondary', filters: { blacklist: [], whitelist: [] } };
          config.push(cat);
        }
        const rolenames = rolenamesRaw.split(',').map(s => s.trim()).filter(Boolean);
        if (rolenames.length === 0) return await interaction.reply({ content: 'No role names provided.', flags: MessageFlags.Ephemeral });

        let deferred = false;
        try {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          deferred = true;
        } catch (err) {
          try {
            await interaction.reply({ content: 'Working on it...', flags: MessageFlags.Ephemeral });
            deferred = true;
          } catch {}
        }

        await interaction.guild.roles.fetch().catch(() => {});
        const created = [];
        const skipped = [];
        for (let i = 0; i < rolenames.length; i++) {
          const rn = rolenames[i];
          if (cat.roles.some(r => r.name === rn)) {
            skipped.push({ name: rn, reason: 'already in category' });
            continue;
          }
          let guildRole = interaction.guild.roles.cache.find(r => r.name === rn);
          if (!guildRole) {
            try {
              const createdRole = await createGuildRole(interaction.guild, rn, i, 'Self-role setup (created by /rolecreate)');
              if (!createdRole) {
                skipped.push({ name: rn, reason: 'failed to create (check bot permissions)' });
                continue;
              }
              guildRole = createdRole;
              // small delay for rate limits
              await new Promise(r => setTimeout(r, 400));
            } catch (err) {
              logger.warn('Failed to create role', { name: rn, error: err.message, stack: err.stack });
              skipped.push({ name: rn, reason: 'failed to create (check bot permissions)' });
              continue;
            }
          }
          const buttonStyle = normalizeButtonStyle(buttonOption) || normalizeButtonStyle(cat.defaultButton) || 'Secondary';
          const entry = { name: rn, buttonStyle, roleId: guildRole.id };
          cat.roles.push(entry);
          created.push(entry);
        }
        scheduleSave();
        rebuildMenusForGuild(interaction.guild).catch(() => {});
        const parts = [];
        if (created.length) parts.push(`Created ${created.length} role(s) in "${category}".`);
        if (skipped.length) parts.push(`Skipped: ${skipped.map(s => `${s.name} (${s.reason})`).join(', ')}`);
        parts.push('Use /roles to post the menu to a channel.');
        if (deferred) return await interaction.editReply({ content: parts.join('\n') });
        return await interaction.reply({ content: parts.join('\n'), flags: MessageFlags.Ephemeral });
      }

      // ROLECONFIG
      if (interaction.commandName === 'roleconfig') {
        if (!hasAdmin(interaction)) return interaction.reply({ content: 'Admin only.', flags: MessageFlags.Ephemeral });
        const category = interaction.options.getString('category');
        const rolename = interaction.options.getString('rolename');
        const button = interaction.options.getString('button');
        const config = ensureGuildConfig(interaction.guild.id);
        const cat = config.find(c => c.category === category);
        if (!cat) return interaction.reply({ content: `Category "${category}" not found.`, flags: MessageFlags.Ephemeral });
        const roleObj = cat.roles.find(r => r.name === rolename);
        if (!roleObj) return interaction.reply({ content: `Role "${rolename}" not found in "${category}".`, flags: MessageFlags.Ephemeral });
        if (button) {
          const normalized = normalizeButtonStyle(button);
          if (!normalized) return interaction.reply({ content: `Invalid button style. Valid: ${BUTTON_STYLES.join(', ')}`, flags: MessageFlags.Ephemeral });
          roleObj.buttonStyle = normalized;
          saveNow();
          rebuildMenusForGuild(interaction.guild).catch(() => {});
          return interaction.reply({ content: `Updated ${rolename} button → ${normalized}.`, flags: MessageFlags.Ephemeral });
        }
        return interaction.reply({ content: 'No changes provided.', flags: MessageFlags.Ephemeral });
      }

      // CATEGORYCONFIG (Option B)
      if (interaction.commandName === 'categoryconfig') {
        if (!hasAdmin(interaction)) return interaction.reply({ content: 'Admin only.', flags: MessageFlags.Ephemeral });
        const category = interaction.options.getString('category');
        const mode = interaction.options.getString('mode');
        const maxRoles = interaction.options.getInteger('max_roles');
        const embedText = interaction.options.getString('embed_text');
        const defaultButtonRaw = interaction.options.getString('default_button');
        const config = ensureGuildConfig(interaction.guild.id);
        const cat = config.find(c => c.category === category);
        if (!cat) return interaction.reply({ content: `Category "${category}" not found.`, flags: MessageFlags.Ephemeral });
        const changes = [];
        if (mode) { cat.mode = mode; changes.push(`mode → ${mode}`); }
        if (maxRoles !== null && maxRoles !== undefined) {
          if (cat.mode === ROLE_MODES.MULTIPLE) { cat.maxRoles = maxRoles; changes.push(`maxRoles → ${maxRoles}`); }
          else return interaction.reply({ content: 'max_roles only applies to "multiple" mode.', flags: MessageFlags.Ephemeral });
        }
        if (typeof embedText === 'string') { cat.embedText = embedText; changes.push('embed_text updated'); }

        if (defaultButtonRaw) {
          const defaultButton = normalizeButtonStyle(defaultButtonRaw);
          if (!defaultButton) return interaction.reply({ content: `Invalid default button style. Valid: ${BUTTON_STYLES.join(', ')}`, flags: MessageFlags.Ephemeral });
          cat.defaultButton = defaultButton;
          changes.push(`defaultButton → ${defaultButton}`);
          for (const roleObj of cat.roles) roleObj.buttonStyle = defaultButton;
        }

        if (changes.length === 0) return interaction.reply({ content: 'No changes provided.', flags: MessageFlags.Ephemeral });
        saveNow();
        rebuildMenusForGuild(interaction.guild).catch(() => {});
        return interaction.reply({ content: `Updated "${category}": ${changes.join(', ')}`, flags: MessageFlags.Ephemeral });
      }

      // CATEGORYDELETE
      if (interaction.commandName === 'categorydelete') {
        if (!hasAdmin(interaction)) return await interaction.reply({ content: 'Admin only.', flags: MessageFlags.Ephemeral });
        let deferred = false;
        try { await interaction.deferReply({ flags: MessageFlags.Ephemeral }); deferred = true; } catch {}
        const name = interaction.options.getString('name');
        const config = ensureGuildConfig(interaction.guild.id);
        const idx = config.findIndex(c => c.category === name);
        if (idx === -1) {
          if (deferred) return await interaction.editReply({ content: `Category "${name}" not found.` });
          return await interaction.reply({ content: `Category "${name}" not found.`, flags: MessageFlags.Ephemeral });
        }

        const token = `confirm|categorydelete|${interaction.id}|${interaction.user.id}|${name}`;
        client._temp.set(token, { guildId: interaction.guild.id, categoryName: name });

        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(token).setLabel('Confirm Delete').setStyle(ButtonStyle.Danger),
          new ButtonBuilder().setCustomId(`cancel|${token}`).setLabel('Cancel').setStyle(ButtonStyle.Secondary)
        );
        const payload = { content: `Are you sure you want to delete category "${name}" and all its entries?`, components: [row] };
        if (deferred) return await interaction.editReply(payload);
        return await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
      }

      // ROLEDELETE
      if (interaction.commandName === 'roledelete') {
        if (!hasAdmin(interaction)) return await interaction.reply({ content: 'Admin only.', flags: MessageFlags.Ephemeral });
        let deferred = false;
        try { await interaction.deferReply({ flags: MessageFlags.Ephemeral }); deferred = true; } catch {}
        const category = interaction.options.getString('category');
        const rolename = interaction.options.getString('rolename');
        const config = ensureGuildConfig(interaction.guild.id);
        const cat = config.find(c => c.category === category);
        if (!cat) {
          if (deferred) return await interaction.editReply({ content: `Category "${category}" not found.` });
          return await interaction.reply({ content: `Category "${category}" not found.`, flags: MessageFlags.Ephemeral });
        }
        const idx = cat.roles.findIndex(r => r.name === rolename);
        if (idx === -1) {
          if (deferred) return await interaction.editReply({ content: `Role "${rolename}" not found in "${category}".` });
          return await interaction.reply({ content: `Role "${rolename}" not found in "${category}".`, flags: MessageFlags.Ephemeral });
        }

        const token = `confirm|roledelete|${interaction.id}|${interaction.user.id}|${category}|${rolename}`;
        client._temp.set(token, { guildId: interaction.guild.id, category, rolename });

        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(token).setLabel('Confirm Delete').setStyle(ButtonStyle.Danger),
          new ButtonBuilder().setCustomId(`cancel|${token}`).setLabel('Cancel').setStyle(ButtonStyle.Secondary)
        );
        const payload = { content: `Delete role "${rolename}" from category "${category}"?`, components: [row] };
        if (deferred) return await interaction.editReply(payload);
        return await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
      }

      // VIEWCONFIG
      if (interaction.commandName === 'viewconfig') {
        if (!hasAdmin(interaction)) return interaction.reply({ content: 'Admin only.', flags: MessageFlags.Ephemeral });
        const config = ensureGuildConfig(interaction.guild.id);
        if (!config || config.length === 0) return interaction.reply({ content: 'No configuration found. Create a category with /categorycreate.', flags: MessageFlags.Ephemeral });
        let out = '**Current Configuration:**\n\n';
        for (const cat of config) {
          const modeText = getModeText(cat.mode);
          const maxText = cat.maxRoles ? ` (Max: ${cat.maxRoles})` : '';
          const embedNote = cat.embedText ? `\n> ${cat.embedText}` : '';
          const filters = (cat.filters && (cat.filters.blacklist.length || cat.filters.whitelist.length))
            ? `\n> Filters: blacklist(${cat.filters.blacklist.length}) whitelist(${cat.filters.whitelist.length})`
            : '';
          out += `📁 **${cat.emoji} ${cat.category}** ${modeText}${maxText}${filters}${embedNote}\n`;
          if (cat.roles.length > 0) {
            out += `   Roles: ${cat.roles.map(r => `${r.name} [${r.buttonStyle || 'Secondary'}]${r.roleId ? ` (id:${r.roleId})` : ''}`).join(', ')}\n\n`;
          } else {
            out += '   (no roles yet)\n\n';
          }
        }
        return interaction.reply({ content: out, flags: MessageFlags.Ephemeral });
      }

      // CLEARCONFIG
      if (interaction.commandName === 'clearconfig') {
        if (!hasAdmin(interaction)) return interaction.reply({ content: 'Admin only.', flags: MessageFlags.Ephemeral });
        const token = `confirm|clearconfig|${interaction.id}|${interaction.user.id}`;
        client._temp.set(token, { guildId: interaction.guild.id });
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(token).setLabel('Confirm Clear All').setStyle(ButtonStyle.Danger),
          new ButtonBuilder().setCustomId(`cancel|${token}`).setLabel('Cancel').setStyle(ButtonStyle.Secondary)
        );
        return interaction.reply({ content: 'Delete ALL configuration for this server? This cannot be undone.', components: [row], flags: MessageFlags.Ephemeral });
      }

      // ROLSTATS
      if (interaction.commandName === 'rolestats') {
        if (!hasAdmin(interaction)) return interaction.reply({ content: 'Admin only.', flags: MessageFlags.Ephemeral });
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const config = ensureGuildConfig(interaction.guild.id);
        if (!config || config.length === 0) return interaction.editReply({ content: 'No configuration found.' });
        try {
          await interaction.guild.members.fetch();
          const guildRoles = await interaction.guild.roles.fetch();
          let stats = '**Role Statistics:**\n\n';
          for (const cat of config) {
            stats += `**${cat.emoji} ${cat.category}**\n`;
            for (const roleObj of cat.roles) {
              let role = null;
              if (roleObj.roleId) role = guildRoles.get(roleObj.roleId) || guildRoles.find(r => r.name === roleObj.name);
              else role = guildRoles.find(r => r.name === roleObj.name);
              const count = role ? role.members.size : 0;
              stats += `   ${roleObj.name}: **${count}**\n`;
            }
            stats += '\n';
          }
          return interaction.editReply({ content: stats });
        } catch (err) {
          logger.warn('rolestats failed', { error: err.message });
          return interaction.editReply({ content: 'Failed to retrieve role statistics. Ensure the bot has permission to view members.' });
        }
      }

      // ROLES (robust handler)
      if (interaction.commandName === 'roles') {
        if (!hasAdmin(interaction)) {
          return await interaction.reply({ content: 'Admin only. Ask an admin to post the role menu in a dedicated channel.', flags: MessageFlags.Ephemeral });
        }
        let deferred = false;
        try {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          deferred = true;
        } catch (err) {
          logger.warn('deferReply failed in /roles, attempting reply', { error: err.message });
          try {
            await interaction.reply({ content: 'Working on it...', flags: MessageFlags.Ephemeral });
            deferred = true;
          } catch (err2) {
            logger.error('Failed to acknowledge /roles interaction', { error: err2.message });
            return;
          }
        }

        const config = ensureGuildConfig(interaction.guild.id);
        if (!config || config.length === 0) {
          if (deferred) return interaction.editReply({ content: 'No roles configured. Admins: use /categorycreate and /rolecreate.' });
          return interaction.reply({ content: 'No roles configured. Admins: use /categorycreate and /rolecreate.', flags: MessageFlags.Ephemeral });
        }

        try {
          const me = interaction.guild.members.me;
          const chanPermsOk = me && interaction.channel && interaction.channel.isTextBased?.()
            ? me.permissionsIn(interaction.channel).has(PermissionFlagsBits.SendMessages | PermissionFlagsBits.EmbedLinks)
            : false;
          if (!chanPermsOk) {
            const msg = 'I need Send Messages and Embed Links permissions in this channel to post the role menu.';
            if (deferred) return await interaction.editReply({ content: msg });
            return await interaction.reply({ content: msg, flags: MessageFlags.Ephemeral });
          }
          // Fetch roles early
          let guildRoles = await interaction.guild.roles.fetch();
          const allNames = config.flatMap(c => c.roles.map(r => r.name));
          const missing = [];
          for (let i = 0; i < allNames.length; i++) {
            if (!guildRoles.find(r => r.name === allNames[i])) missing.push({ name: allNames[i], colorIndex: i });
          }

          if (missing.length > 0) {
            if (deferred) await interaction.editReply({ content: `Creating ${missing.length} missing role(s)...` }).catch(() => {});
            else await interaction.reply({ content: `Creating ${missing.length} missing role(s)...`, flags: MessageFlags.Ephemeral }).catch(() => {});
            for (const m of missing) {
              try {
                const createdRole = await createGuildRole(interaction.guild, m.name, m.colorIndex, 'Self-role setup (auto-created)');
                if (!createdRole) logger.warn('Auto-create role returned null', { name: m.name });
                await new Promise(r => setTimeout(r, 400));
              } catch (err) {
                logger.warn('Auto-create role failed', { name: m.name, error: err.message, stack: err.stack });
              }
            }
            guildRoles = await interaction.guild.roles.fetch();
          }

          // Persist roleIds when found by name
          for (const cat of config) {
            for (const roleObj of cat.roles) {
              if (!roleObj.roleId) {
                const found = guildRoles.find(r => r.name === roleObj.name);
                if (found) roleObj.roleId = found.id;
              }
            }
          }
          scheduleSave();

          // Clean previous menus (best-effort)
          const old = roleMenus.get(interaction.guild.id);
          if (old) {
            try {
              const channel = await interaction.guild.channels.fetch(old.channelId);
              if (channel && channel.isTextBased?.()) {
                for (const mid of old.messageIds || []) {
                  try {
                    const m = await channel.messages.fetch(mid).catch(() => null);
                    if (m) await m.delete().catch(() => {});
                  } catch {}
                }
              }
            } catch (err) {
              logger.warn('Failed cleaning previous menu messages', { error: err.message });
            }
          }

          // Build messages
          const messages = [];
          for (const cat of config) {
            const embed = new EmbedBuilder().setTitle(`${cat.emoji} ${cat.category}`).setDescription(buildCategoryDescription(cat)).setColor(0x5865F2).setFooter({ text: 'Click a button to toggle a role' });
            const rows = [];
            for (let i = 0; i < cat.roles.length; i += 5) {
              const row = new ActionRowBuilder();
              const chunk = cat.roles.slice(i, i + 5);
              for (const roleObj of chunk) {
                const styleKey = normalizeButtonStyle(roleObj.buttonStyle) || normalizeButtonStyle(cat.defaultButton) || 'Secondary';
                const styleEnum = mapStyleKeyToEnum(styleKey);
                row.addComponents(
                  new ButtonBuilder()
                    .setCustomId(makeCustomId(cat.category, roleObj.name))
                    .setLabel(roleObj.name)
                    .setStyle(styleEnum)
                );
              }
              rows.push(row);
            }
            messages.push({ embed, rows });
          }

          // Send messages sequentially
          const sent = [];
          for (const m of messages) {
            try {
              const s = await interaction.channel.send({ embeds: [m.embed], components: m.rows });
              sent.push(s); await new Promise(r => setTimeout(r, 200));
            } catch (err) {
              logger.warn('Failed to send role menu message', { error: err.message, stack: err.stack });
            }
          }
          if (sent.length) roleMenus.set(interaction.guild.id, { channelId: interaction.channel.id, messageIds: sent.map(x => x.id) });

          if (deferred) {
            await interaction.editReply({ content: `Role menu posted with ${config.length} categor${config.length === 1 ? 'y' : 'ies'}.` }).catch(() => {});
          } else {
            await interaction.reply({ content: `Role menu posted with ${config.length} categor${config.length === 1 ? 'y' : 'ies'}.`, flags: MessageFlags.Ephemeral }).catch(() => {});
          }
        } catch (err) {
          logger.error('roles command failed', { error: err.message, stack: err.stack });
          try { if (deferred) await interaction.editReply({ content: 'Failed to post role menus. See bot logs.' }); else await interaction.reply({ content: 'Failed to post role menus. See bot logs.', flags: MessageFlags.Ephemeral }); } catch {}
        }
      }

      // IMPORTROLES
      if (interaction.commandName === 'importroles') {
        if (!hasAdmin(interaction)) return interaction.reply({ content: 'Admin only.', flags: MessageFlags.Ephemeral });
        const categoryName = interaction.options.getString('category');
        const config = ensureGuildConfig(interaction.guild.id);
        const cat = config.find(c => c.category === categoryName);
        if (!cat) return interaction.reply({ content: `Category "${categoryName}" not found. Create it with /categorycreate first.`, flags: MessageFlags.Ephemeral });

        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const guildRoles = await interaction.guild.roles.fetch();
        const configured = new Set(config.flatMap(c => c.roles.map(r => r.name)));
        const candidatesAll = guildRoles.filter(r => !configured.has(r.name)).map(r => r);
        const safe = [];
        for (const r of candidatesAll) {
          if (!(await roleIsSafeToImport(interaction.guild, r))) continue;
          const filters = cat.filters || { blacklist: [], whitelist: [] };
          if (filters.whitelist && filters.whitelist.length > 0 && !matchesAnyPattern(r.name, filters.whitelist)) continue;
          if (filters.blacklist && filters.blacklist.length > 0 && matchesAnyPattern(r.name, filters.blacklist)) continue;
          safe.push(r);
        }
        if (safe.length === 0) return interaction.editReply({ content: 'No safe roles found to import.' });
        const pageSize = 30;
        const page = 0;
        const end = Math.min(safe.length, pageSize);
        let text = `Found ${safe.length} candidate roles. Showing ${end} of ${safe.length} (page ${page + 1}/${Math.ceil(safe.length / pageSize)}):\n`;
        for (let i = 0; i < end; i++) text += `${i + 1}. ${safe[i].name}\n`;
        text += `\nUse Select Roles and enter numbers/ranges (e.g. 1,3-5). You can enter any numbers from 1 up to ${safe.length}, not just the current page.`;

        const selectId = `import_select|${interaction.id}|${categoryName}`;
        const cancelId = `import_cancel|${interaction.id}`;
        const allId = `import_all|${interaction.id}|${categoryName}`;
        const nextId = `import_next|${interaction.id}|${categoryName}|${page + 1}`;
        const prevId = `import_prev|${interaction.id}|${categoryName}|${page - 1}`;
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(selectId).setLabel('Select Roles').setStyle(ButtonStyle.Primary),
          new ButtonBuilder().setCustomId(allId).setLabel('Import All').setStyle(ButtonStyle.Success),
          new ButtonBuilder().setCustomId(prevId).setLabel('Prev Page').setStyle(ButtonStyle.Secondary).setDisabled(true),
          new ButtonBuilder().setCustomId(nextId).setLabel('Next Page').setStyle(ButtonStyle.Secondary).setDisabled(safe.length <= pageSize),
          new ButtonBuilder().setCustomId(cancelId).setLabel('Cancel').setStyle(ButtonStyle.Danger)
        );

        client._temp.set(interaction.id, { roles: safe.map(r => ({ id: r.id, name: r.name })), categoryName, page, pageSize, total: safe.length });
        return interaction.editReply({ content: text, components: [row] });
      }

      // IMPORTFILTER, PREVIEWCATEGORY, etc. (unchanged)
      if (interaction.commandName === 'importfilter') {
        if (!hasAdmin(interaction)) return interaction.reply({ content: 'Admin only.', flags: MessageFlags.Ephemeral });
        let deferred = false;
        try { await interaction.deferReply({ flags: MessageFlags.Ephemeral }); deferred = true; } catch {}
        const action = interaction.options.getString('action');
        const type = interaction.options.getString('type');
        const pattern = interaction.options.getString('pattern') || '';
        if (!['add', 'remove', 'list'].includes(String(action))) {
          const msg = 'Use action: add, remove, or list.';
          return deferred ? interaction.editReply({ content: msg }) : interaction.reply({ content: msg, flags: MessageFlags.Ephemeral });
        }
        const config = ensureGuildConfig(interaction.guild.id);
        if (!config || config.length === 0) {
          const msg = 'No categories found. Create one with /categorycreate.';
          return deferred ? interaction.editReply({ content: msg }) : interaction.reply({ content: msg, flags: MessageFlags.Ephemeral });
        }
        if (action === 'list') {
          const bl = new Set(); const wl = new Set();
          for (const cat of config) {
            const f = cat.filters || { blacklist: [], whitelist: [] };
            for (const p of f.blacklist || []) bl.add(p);
            for (const p of f.whitelist || []) wl.add(p);
          }
          const msg = `Filters across categories:\nBlacklist (${bl.size}): ${Array.from(bl).join(', ') || '(none)'}\nWhitelist (${wl.size}): ${Array.from(wl).join(', ') || '(none)'}`;
          return deferred ? interaction.editReply({ content: msg }) : interaction.reply({ content: msg, flags: MessageFlags.Ephemeral });
        }
        if (!['blacklist', 'whitelist'].includes(String(type))) {
          const msg = 'Specify type: blacklist or whitelist.';
          return deferred ? interaction.editReply({ content: msg }) : interaction.reply({ content: msg, flags: MessageFlags.Ephemeral });
        }
        if (!pattern.trim()) {
          const msg = 'Provide a pattern (use * as wildcard).';
          return deferred ? interaction.editReply({ content: msg }) : interaction.reply({ content: msg, flags: MessageFlags.Ephemeral });
        }
        let changed = 0;
        for (const cat of config) {
          if (!cat.filters) cat.filters = { blacklist: [], whitelist: [] };
          const arr = type === 'blacklist' ? cat.filters.blacklist : cat.filters.whitelist;
          if (action === 'add') {
            if (!arr.includes(pattern)) { arr.push(pattern); changed++; }
          } else if (action === 'remove') {
            const before = arr.length;
            cat.filters[type === 'blacklist' ? 'blacklist' : 'whitelist'] = arr.filter(p => p !== pattern);
            if (arr.length !== before) changed++;
          }
        }
        saveNow();
        const msg = `${action === 'add' ? 'Added' : 'Removed'} "${pattern}" in ${changed} categor${changed === 1 ? 'y' : 'ies'}.`;
        return deferred ? interaction.editReply({ content: msg }) : interaction.reply({ content: msg, flags: MessageFlags.Ephemeral });
      }

    }

    if (interaction.isButton()) {
      const cid = interaction.customId || '';
      if (cid.startsWith('role|')) {
        try {
          try { await interaction.deferReply({ flags: MessageFlags.Ephemeral }); } catch {}
          let me = interaction.guild.members.me;
          if (!me) me = await interaction.guild.members.fetchMe().catch(() => null);
          if (!me || !me.permissions.has(PermissionFlagsBits.ManageRoles)) {
            return await interaction.editReply({ content: 'I need the Manage Roles permission to change your roles. Please ask an admin.' });
          }
          const [category, roleName] = parseCustomId(cid);
          const config = ensureGuildConfig(interaction.guild.id);
          const cat = config.find(c => c.category === category);
          if (!cat) return await interaction.editReply({ content: `Category "${category}" not found.` });
          const roleObj = cat.roles.find(r => r.name === roleName);
          if (!roleObj) return await interaction.editReply({ content: `Role "${roleName}" not found in "${category}".` });
          await interaction.guild.roles.fetch().catch(() => {});
          let targetRole = null;
          if (roleObj.roleId) targetRole = interaction.guild.roles.cache.get(roleObj.roleId) || null;
          if (!targetRole) targetRole = interaction.guild.roles.cache.find(r => r.name === roleObj.name) || null;
          if (!targetRole) {
            const created = await createGuildRole(interaction.guild, roleObj.name, 0, 'Self-role toggle');
            if (created) {
              roleObj.roleId = created.id;
              saveNow();
              targetRole = created;
            }
          }
          if (!targetRole) return await interaction.editReply({ content: `Failed to resolve role "${roleObj.name}".` });
          if (!targetRole.editable || targetRole.comparePositionTo(me.roles.highest) >= 0) {
            return await interaction.editReply({ content: `I cannot modify "${roleObj.name}". Ensure my bot role is higher than this role.` });
          }
          const member = await interaction.guild.members.fetch(interaction.user.id).catch(() => interaction.member);
          const hasRole = member.roles.cache.has(targetRole.id);
          const catRoleIds = cat.roles.map(r => r.roleId).filter(Boolean);
          const currentCount = member.roles.cache.filter(r => catRoleIds.includes(r.id)).size;
          let msg = '';
          if (cat.mode === ROLE_MODES.MULTIPLE) {
            if (hasRole) {
              try { await member.roles.remove(targetRole.id); } catch (e) { return await interaction.editReply({ content: `Could not remove "${roleObj.name}". Ask an admin.` }); }
              const updated = await interaction.guild.members.fetch(member.id);
              msg = updated.roles.cache.has(targetRole.id) ? `Could not remove "${roleObj.name}". Ask an admin.` : `Removed role "${roleObj.name}".`;
            } else {
              if (cat.maxRoles && currentCount >= cat.maxRoles) {
                msg = `You have reached the limit (${cat.maxRoles}) for "${category}".`;
              } else {
                try { await member.roles.add(targetRole.id); } catch (e) { return await interaction.editReply({ content: `Could not add "${roleObj.name}". Ask an admin.` }); }
                const updated = await interaction.guild.members.fetch(member.id);
                msg = updated.roles.cache.has(targetRole.id) ? `Added role "${roleObj.name}".` : `Could not add "${roleObj.name}". Ask an admin.`;
              }
            }
          } else if (cat.mode === ROLE_MODES.UNIQUE) {
            if (hasRole) {
              try { await member.roles.remove(targetRole.id); } catch (e) { return await interaction.editReply({ content: `Could not remove "${roleObj.name}". Ask an admin.` }); }
              const updated = await interaction.guild.members.fetch(member.id);
              msg = updated.roles.cache.has(targetRole.id) ? `Could not remove "${roleObj.name}". Ask an admin.` : `Removed role "${roleObj.name}".`;
            } else {
              for (const rid of catRoleIds) {
                if (rid && rid !== targetRole.id && member.roles.cache.has(rid)) {
                  try { await member.roles.remove(rid); } catch {}
                }
              }
              try { await member.roles.add(targetRole.id); } catch (e) { return await interaction.editReply({ content: `Could not select "${roleObj.name}". Ask an admin.` }); }
              const updated = await interaction.guild.members.fetch(member.id);
              msg = updated.roles.cache.has(targetRole.id) ? `Selected "${roleObj.name}" for "${category}".` : `Could not select "${roleObj.name}". Ask an admin.`;
            }
          } else if (cat.mode === ROLE_MODES.ONCE) {
            if (hasRole) {
              msg = `"${roleObj.name}" is permanent and cannot be removed.`;
            } else {
              try { await member.roles.add(targetRole.id); } catch (e) { return await interaction.editReply({ content: `Could not grant "${roleObj.name}". Ask an admin.` }); }
              const updated = await interaction.guild.members.fetch(member.id);
              msg = updated.roles.cache.has(targetRole.id) ? `Granted "${roleObj.name}" (permanent).` : `Could not grant "${roleObj.name}". Ask an admin.`;
            }
          } else {
            if (hasRole) {
              try { await member.roles.remove(targetRole.id); } catch (e) { return await interaction.editReply({ content: `Could not remove "${roleObj.name}". Ask an admin.` }); }
              const updated = await interaction.guild.members.fetch(member.id);
              msg = updated.roles.cache.has(targetRole.id) ? `Could not remove "${roleObj.name}". Ask an admin.` : `Removed role "${roleObj.name}".`;
            } else {
              try { await member.roles.add(targetRole.id); } catch (e) { return await interaction.editReply({ content: `Could not add "${roleObj.name}". Ask an admin.` }); }
              const updated = await interaction.guild.members.fetch(member.id);
              msg = updated.roles.cache.has(targetRole.id) ? `Added role "${roleObj.name}".` : `Could not add "${roleObj.name}". Ask an admin.`;
            }
          }
          return await interaction.editReply({ content: msg });
        } catch (err) {
          logger.warn('role button handling failed', { error: err.message });
          try { return await interaction.editReply({ content: 'Failed to update your role. Please try again.' }); } catch {}
          return;
        }
      } else if (cid.startsWith('import_select|')) {
        try {
          const parts = cid.split('|');
          const origId = parts[1];
          const categoryName = parts[2];
          const info = client._temp.get(origId);
          if (!info || !Array.isArray(info.roles) || !categoryName) {
            return await interaction.update({ content: 'Request expired.', components: [] });
          }
          const modal = new ModalBuilder()
            .setCustomId(`import_modal|${origId}|${categoryName}`)
            .setTitle('Import Roles');
          const input = new TextInputBuilder()
            .setCustomId('selection')
            .setLabel('Enter numbers/ranges (e.g., 1,3-5)')
            .setStyle(TextInputStyle.Short)
            .setRequired(true);
          const row = new ActionRowBuilder().addComponents(input);
          modal.addComponents(row);
          await interaction.showModal(modal);
        } catch (err) {
          logger.warn('import_select failed', { error: err.message });
          try { return await interaction.reply({ content: 'Could not open selection modal. Try again.', flags: MessageFlags.Ephemeral }); } catch {}
        }
      } else if (cid.startsWith('import_cancel|')) {
        try {
          const parts = cid.split('|');
          const origId = parts[1];
          if (origId) client._temp.delete(origId);
          return await interaction.update({ content: 'Import cancelled.', components: [] });
        } catch {}
      } else if (cid.startsWith('import_all|')) {
        try {
          try { await interaction.deferReply({ flags: MessageFlags.Ephemeral }); } catch {}
          const parts = cid.split('|');
          const origId = parts[1];
          const categoryName = parts[2];
          const info = client._temp.get(origId);
          if (!info || !Array.isArray(info.roles) || !categoryName) {
            return await interaction.editReply({ content: 'Request expired. Run /importroles again.' });
          }
          const config = ensureGuildConfig(interaction.guild.id);
          const cat = config.find(c => c.category === categoryName);
          if (!cat) return await interaction.editReply({ content: `Category "${categoryName}" not found.` });
          const added = [];
          const recreated = [];
          const notAssignable = [];
          for (let idx = 0; idx < info.roles.length; idx++) {
            const r = info.roles[idx];
            if (!r) continue;
            if (cat.roles.some(x => x.name === r.name)) continue;
            const buttonStyle = normalizeButtonStyle(cat.defaultButton) || 'Secondary';
            let targetRole = interaction.guild.roles.cache.get(r.id) || interaction.guild.roles.cache.find(x => x.name === r.name) || null;
            if (targetRole && !isRoleAssignable(interaction.guild, targetRole)) {
              const created = await createGuildRole(interaction.guild, r.name, idx, 'Self-role import (cloned)');
              if (created) {
                targetRole = created;
                recreated.push(r.name);
              } else {
                notAssignable.push(r.name);
              }
            }
            const roleIdToUse = targetRole ? targetRole.id : r.id;
            cat.roles.push({ name: r.name, buttonStyle, roleId: roleIdToUse });
            added.push(r.name);
            await new Promise(rn => setTimeout(rn, 150));
          }
          if (!added.length) return await interaction.editReply({ content: 'No new roles added.' });
          saveNow();
          await rebuildMenusForGuild(interaction.guild).catch(() => {});
          client._temp.delete(origId);
          let msg = `Imported ${added.length} role(s) into "${categoryName}".`;
          if (recreated.length) msg += `\nCloned for assignment: ${recreated.join(', ')}`;
          if (notAssignable.length) msg += `\nNot assignable; ask an admin to adjust role order: ${notAssignable.join(', ')}`;
          return await interaction.editReply({ content: msg });
        } catch (err) {
          logger.warn('import_all failed', { error: err.message });
          try { return await interaction.editReply({ content: 'Failed to import all roles. Please try again.' }); } catch {}
        }
      } else if (cid.startsWith('import_next|') || cid.startsWith('import_prev|')) {
        try {
          const parts = cid.split('|');
          const origId = parts[1];
          const categoryName = parts[2];
          let targetPage = parseInt(parts[3], 10);
          const info = client._temp.get(origId);
          if (!info || !Array.isArray(info.roles) || !categoryName) {
            return await interaction.update({ content: 'Request expired.', components: [] });
          }
          const total = info.roles.length;
          const pageSize = info.pageSize || 30;
          const maxPage = Math.max(0, Math.ceil(total / pageSize) - 1);
          if (!Number.isFinite(targetPage)) targetPage = 0;
          if (targetPage < 0) targetPage = 0;
          if (targetPage > maxPage) targetPage = maxPage;
          info.page = targetPage;
          client._temp.set(origId, info);
          const start = targetPage * pageSize;
          const end = Math.min(total, start + pageSize);
          let text = `Found ${total} candidate roles. Showing ${end - start} (items ${start + 1}-${end}) (page ${targetPage + 1}/${maxPage + 1}):\n`;
          for (let i = start; i < end; i++) text += `${i + 1}. ${info.roles[i].name}\n`;
          text += `\nUse Select Roles and enter numbers/ranges (e.g. 1,3-5). You can enter any numbers from 1 up to ${total}, not just the current page.`;
          const selectId = `import_select|${origId}|${categoryName}`;
          const cancelId = `import_cancel|${origId}`;
          const allId = `import_all|${origId}|${categoryName}`;
          const prevId = `import_prev|${origId}|${categoryName}|${targetPage - 1}`;
          const nextId = `import_next|${origId}|${categoryName}|${targetPage + 1}`;
          const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(selectId).setLabel('Select Roles').setStyle(ButtonStyle.Primary),
            new ButtonBuilder().setCustomId(allId).setLabel('Import All').setStyle(ButtonStyle.Success),
            new ButtonBuilder().setCustomId(prevId).setLabel('Prev Page').setStyle(ButtonStyle.Secondary).setDisabled(targetPage <= 0),
            new ButtonBuilder().setCustomId(nextId).setLabel('Next Page').setStyle(ButtonStyle.Secondary).setDisabled(targetPage >= maxPage),
            new ButtonBuilder().setCustomId(cancelId).setLabel('Cancel').setStyle(ButtonStyle.Danger)
          );
          return await interaction.update({ content: text, components: [row] });
        } catch (err) {
          logger.warn('import paging failed', { error: err.message });
          try { return await interaction.reply({ content: 'Failed to change page. Please try again.', flags: MessageFlags.Ephemeral }); } catch {}
        }
      } else if (cid.startsWith('confirm|categorydelete|')) {
        const info = client._temp.get(cid);
        const parts = cid.split('|');
        const requester = parts[3];
        const categoryName = parts[4];
        if (!info || !categoryName) return await interaction.update({ content: 'Request expired.', components: [] });
        if (interaction.user.id !== requester) return await interaction.reply({ content: 'Only the requester can confirm.', flags: MessageFlags.Ephemeral });
        const config = ensureGuildConfig(info.guildId);
        const idx = config.findIndex(c => c.category === categoryName);
        if (idx !== -1) {
          config.splice(idx, 1);
          saveNow();
          const guild = interaction.guild || (await client.guilds.fetch(info.guildId).catch(() => null));
          if (guild) await rebuildMenusForGuild(guild).catch(() => {});
        }
        client._temp.delete(cid);
        return await interaction.update({ content: `Deleted category "${categoryName}".`, components: [] });
      }
      if (cid.startsWith('cancel|confirm|categorydelete|')) {
        const underlying = cid.slice('cancel|'.length);
        client._temp.delete(underlying);
        return await interaction.update({ content: 'Deletion cancelled.', components: [] });
      }
      if (cid.startsWith('confirm|roledelete|')) {
        const info = client._temp.get(cid);
        const parts = cid.split('|');
        const requester = parts[3];
        const category = parts[4];
        const rolename = parts[5];
        if (!info || !category || !rolename) return await interaction.update({ content: 'Request expired.', components: [] });
        if (interaction.user.id !== requester) return await interaction.reply({ content: 'Only the requester can confirm.', flags: MessageFlags.Ephemeral });
        const config = ensureGuildConfig(info.guildId);
        const cat = config.find(c => c.category === category);
        if (cat) {
          const idx = cat.roles.findIndex(r => r.name === rolename);
          if (idx !== -1) cat.roles.splice(idx, 1);
          saveNow();
          const guild = interaction.guild || (await client.guilds.fetch(info.guildId).catch(() => null));
          if (guild) await rebuildMenusForGuild(guild).catch(() => {});
        }
        client._temp.delete(cid);
        return await interaction.update({ content: `Deleted role "${rolename}" from "${category}".`, components: [] });
      }
      if (cid.startsWith('cancel|confirm|roledelete|')) {
        const underlying = cid.slice('cancel|'.length);
        client._temp.delete(underlying);
        return await interaction.update({ content: 'Deletion cancelled.', components: [] });
      }
    }
    if (interaction.isModalSubmit()) {
      const cid = interaction.customId || '';
      if (cid.startsWith('import_modal|')) {
        try {
          const parts = cid.split('|');
          const origId = parts[1];
          const categoryName = parts[2];
          const info = client._temp.get(origId);
          if (!info || !Array.isArray(info.roles) || !categoryName) {
            return await interaction.reply({ content: 'Request expired. Run /importroles again.', flags: MessageFlags.Ephemeral });
          }
          const raw = interaction.fields.getTextInputValue('selection') || '';
          const max = info.previewCount || info.roles.length;
          function parseIndexSelection(str, maxN) {
            const set = new Set();
            for (const token of String(str).split(',').map(s => s.trim()).filter(Boolean)) {
              const m = token.match(/^(\d+)\s*-\s*(\d+)$/);
              if (m) {
                let a = parseInt(m[1], 10), b = parseInt(m[2], 10);
                if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
                if (a > b) [a, b] = [b, a];
                for (let i = a; i <= b; i++) if (i >= 1 && i <= maxN) set.add(i - 1);
                continue;
              }
              const n = parseInt(token, 10);
              if (Number.isFinite(n) && n >= 1 && n <= maxN) set.add(n - 1);
            }
            return Array.from(set.values()).sort((x, y) => x - y);
          }
          const indices = parseIndexSelection(raw, max);
          if (!indices.length) {
            return await interaction.reply({ content: 'No valid numbers found. Use formats like "1,3-5".', flags: MessageFlags.Ephemeral });
          }
          const config = ensureGuildConfig(interaction.guild.id);
          const cat = config.find(c => c.category === categoryName);
          if (!cat) return await interaction.reply({ content: `Category "${categoryName}" not found.`, flags: MessageFlags.Ephemeral });
          const added = [];
          const notAssignable = [];
          const recreated = [];
          for (const idx of indices) {
            const r = info.roles[idx];
            if (!r) continue;
            if (cat.roles.some(x => x.name === r.name)) continue;
            const buttonStyle = normalizeButtonStyle(cat.defaultButton) || 'Secondary';
            let targetRole = interaction.guild.roles.cache.get(r.id) || interaction.guild.roles.cache.find(x => x.name === r.name) || null;
            if (targetRole && !isRoleAssignable(interaction.guild, targetRole)) {
              const created = await createGuildRole(interaction.guild, r.name, idx, 'Self-role import (cloned)');
              if (created) {
                targetRole = created;
                recreated.push(r.name);
              } else {
                notAssignable.push(r.name);
              }
            }
            const roleIdToUse = targetRole ? targetRole.id : r.id;
            cat.roles.push({ name: r.name, buttonStyle, roleId: roleIdToUse });
            added.push(r.name);
          }
          if (!added.length) return await interaction.reply({ content: 'No new roles added (they may already exist in the category).', flags: MessageFlags.Ephemeral });
          saveNow();
          await rebuildMenusForGuild(interaction.guild).catch(() => {});
          client._temp.delete(origId);
          let msg = `Imported ${added.length} role(s) into "${categoryName}": ${added.join(', ')}`;
          if (recreated.length) msg += `\nCloned for assignment: ${recreated.join(', ')}`;
          if (notAssignable.length) msg += `\nNot assignable; ask an admin to adjust role order: ${notAssignable.join(', ')}`;
          return await interaction.reply({ content: msg, flags: MessageFlags.Ephemeral });
        } catch (err) {
          logger.warn('import_modal failed', { error: err.message });
          try { return await interaction.reply({ content: 'Failed to import roles. Please try again.', flags: MessageFlags.Ephemeral }); } catch {}
        }
      }
    }

  } catch (err) {
    logger.error('interactionCreate handler failed', { error: err.message, stack: err.stack });
    try { if (interaction && !interaction.replied) await interaction.reply({ content: 'An unexpected error occurred. See bot logs.', flags: MessageFlags.Ephemeral }); } catch {}
  }
});

// Legacy !roles handler - ensure safe color and robust logging
client.on('messageCreate', async message => {
  if (message.author.bot) return;
  if (message.content !== '!roles') return;
  const config = ensureGuildConfig(message.guild.id);
  if (!config || config.length === 0) return message.channel.send('No roles configured. Admins: use /help to get started.');
  try {
    const allRoleNames = config.flatMap(c => c.roles.map(r => r.name));
    let guildRoles = await message.guild.roles.fetch();
    const missingRoles = [];
    for (let i = 0; i < allRoleNames.length; i++) if (!guildRoles.find(r => r.name === allRoleNames[i])) missingRoles.push({ name: allRoleNames[i], colorIndex: i });
    if (missingRoles.length > 0) {
      await message.channel.send(`Creating ${missingRoles.length} missing role(s)...`);
      for (const m of missingRoles) {
        try {
          const created = await createGuildRole(message.guild, m.name, m.colorIndex, 'Self-role setup (legacy !roles)');
          if (!created) logger.warn('legacy auto-create returned null', { name: m.name });
          await new Promise(r => setTimeout(r, 400));
        } catch (err) { logger.warn('legacy auto-create failed', { name: m.name, error: err.message, stack: err.stack }); }
      }
      guildRoles = await message.guild.roles.fetch();
    }

    for (const cat of config) {
      for (const r of cat.roles) {
        if (!r.roleId) {
          const found = guildRoles.find(x => x.name === r.name);
          if (found) r.roleId = found.id;
        }
      }
    }
    scheduleSave();

    const old = roleMenus.get(message.guild.id);
    if (old) {
      try {
        const channel = await message.guild.channels.fetch(old.channelId);
        for (const mid of old.messageIds || []) {
          try { const m = await channel.messages.fetch(mid); if (m) await m.delete(); } catch {}
        }
      } catch {}
    }

    const messages = [];
    for (const cat of config) {
      const embed = new EmbedBuilder().setTitle(`${cat.emoji} ${cat.category}`).setDescription(buildCategoryDescription(cat)).setColor(0x5865F2).setFooter({ text: 'Click a button to toggle a role' });
      const rows = [];
      for (let i = 0; i < cat.roles.length; i += 5) {
        const row = new ActionRowBuilder();
        const chunk = cat.roles.slice(i, i + 5);
        for (const r of chunk) {
          const styleKey = normalizeButtonStyle(r.buttonStyle) || normalizeButtonStyle(cat.defaultButton) || 'Secondary';
          const styleEnum = mapStyleKeyToEnum(styleKey);
          row.addComponents(new ButtonBuilder().setCustomId(makeCustomId(cat.category, r.name)).setLabel(r.name).setStyle(styleEnum));
        }
        rows.push(row);
      }
      messages.push({ embed, rows });
    }

    const sent = [];
    for (const m of messages) {
      const s = await message.channel.send({ embeds: [m.embed], components: m.rows });
      sent.push(s);
    }
    if (sent.length) roleMenus.set(message.guild.id, { channelId: message.channel.id, messageIds: sent.map(x => x.id) });
  } catch (err) {
    logger.error('legacy !roles failed', { error: err.message, stack: err.stack });
    message.channel.send('Failed to create role menu. Ensure the bot has the correct permissions.');
  }
});

// Graceful shutdown
process.on('SIGINT', () => {
  logger.info('SIGINT received — saving config and exiting');
  saveNow();
  process.exit();
});

client.login(TOKEN).catch(err => {
  logger.error('Failed to login - check your token or internet connection', { error: err.message, stack: err.stack });
});
