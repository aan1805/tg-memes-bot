// Опасные разрешения плагинов (plugin.permissions, сейчас только 'mute'): проверки перед мутом
// и снятие ограничений.
//
// Главное правило платформы: админ ВСЕГДА может выключить любой плагин, и любое выключение
// (автор, админ, аварийное, голосование, страйки, удаление), отзыв одобрения и смена живой
// версии на версию без разрешения СРАЗУ снимают все активные ограничения плагина.
// Снятие = вернуть человеку права по умолчанию ЭТОГО чата (getChat → permissions).
//
// Журнал ограничений — таблица restrictions (db.js). Наложение мута — в runtime.js
// (executePlugin): проверки → транзакция монет и строки журнала → restrictChatMember.

import { TelegramError, displayName, escapeHtml } from './telegram.js';
import { isAdmin, notifyAdmin } from './access.js';
import { PERMISSIONS } from './sandbox.js';

/** Кулдаун цели: после любого мута (любым плагином) человека в этом чате нельзя мутить час. */
export const MUTE_COOLDOWN = 3600;
const BOT_RIGHTS_TTL_MS = 3 * 60 * 1000;      // «бот может ограничивать» — помним 3 минуты
const BOT_NO_RIGHTS_TTL_MS = 30 * 1000;       // «не может» — 30 секунд (вдруг права только что дали)

/** Тексты для чата и автора. */
export const BOT_NEEDS_RIGHTS = 'Боту нужны права админа "Блокировка участников"';

/** Мут: ничего нельзя (use_independent_chat_permissions: true — каждое право отдельно). */
export const MUTED_PERMISSIONS = Object.freeze({
  can_send_messages: false, can_send_audios: false, can_send_documents: false, can_send_photos: false,
  can_send_videos: false, can_send_video_notes: false, can_send_voice_notes: false, can_send_polls: false,
  can_send_other_messages: false, can_add_web_page_previews: false,
  can_change_info: false, can_invite_users: false, can_pin_messages: false, can_manage_topics: false,
});

/** Если права чата по умолчанию узнать не удалось: обычный участник (без админских прав). */
export const STANDARD_MEMBER_PERMISSIONS = Object.freeze({
  can_send_messages: true, can_send_audios: true, can_send_documents: true, can_send_photos: true,
  can_send_videos: true, can_send_video_notes: true, can_send_voice_notes: true, can_send_polls: true,
  can_send_other_messages: true, can_add_web_page_previews: true,
  can_change_info: false, can_invite_users: false, can_pin_messages: false, can_manage_topics: false,
});

const now = () => Math.floor(Date.now() / 1000);

// ---------- права бота (кеш на изолят) ----------
let botIdCache = null;
const botRights = new Map(); // chatId → { ok, exp }

/** Сбросить кеши (тесты; и когда Telegram отказал в ограничении). */
export function forgetBotRights(chatId) {
  if (chatId === undefined) { botRights.clear(); botIdCache = null; } else botRights.delete(chatId);
}

async function botId(app) {
  botIdCache ??= (await app.tg.call('getMe')).id;
  return botIdCache;
}

/** Бот — админ чата с правом «Блокировка участников» (can_restrict_members). */
export async function botCanRestrict(app, chatId) {
  const c = botRights.get(chatId);
  if (c && c.exp > Date.now()) return c.ok;
  let ok = false;
  try {
    const m = await app.tg.call('getChatMember', { chat_id: chatId, user_id: await botId(app) });
    ok = m.status === 'creator' || (m.status === 'administrator' && m.can_restrict_members === true);
  } catch (e) {
    if (!(e instanceof TelegramError)) throw e;
  }
  botRights.set(chatId, { ok, exp: Date.now() + (ok ? BOT_RIGHTS_TTL_MS : BOT_NO_RIGHTS_TTL_MS) });
  return ok;
}

// ---------- проверки перед мутом ----------

/**
 * Все проверки ядра ДО транзакции монет (кроме кулдауна — он ещё раз проверяется внутри транзакции).
 * @param {object} app
 * @param {{plugin:object, version:object}} target
 * @param {object} event  событие плагина (группа, есть event.from)
 * @param {{userId:number, minutes:number, reason:string}} op
 * @returns {Promise<{ok:true, member:object} | {ok:false, user:string, author?:string}>}
 *   user — что сказать в чате, author — ошибка для автора плагина (если это его забота)
 */
export async function precheckMute(app, { plugin, version }, event, op) {
  const chatId = event.chat.id;
  const no = (user, author) => ({ ok: false, user, author });
  if (!version.manifest.permissions?.includes('mute')) {
    return no('🔒 У плагина нет разрешения на мут', 'ctx.mod.mute(): разрешение mute не объявлено в plugin.permissions');
  }
  if (!(await app.db.isApproved(plugin.id, version.version))) {
    return no('🔒 Разрешение плагина на мут не одобрено админом',
      `ctx.mod.mute(): разрешение «мут» для v${version.version} не одобрено админом (или одобрение отозвано) — мут не работает`);
  }
  if (!event.from || event.from.isBot) return no('🤖 Мутить может только человек');
  if (op.userId === event.from.id) return no('🙃 Себя замутить нельзя');
  if (isAdmin(app, op.userId)) return no('🛡 Админа платформы замутить нельзя');
  if (!(await botCanRestrict(app, chatId))) {
    return no(`🔇 ${BOT_NEEDS_RIGHTS}`,
      `ctx.mod.mute(): в чате «${event.chat.title ?? chatId}» у бота нет прав админа «Блокировка участников» — ` +
      'мут не применён (попроси админа чата выдать права боту)');
  }
  let member;
  try {
    member = await app.tg.call('getChatMember', { chat_id: chatId, user_id: op.userId });
  } catch (e) {
    if (!(e instanceof TelegramError)) throw e;
    return no('🤷 Этого человека нет в чате');
  }
  if (member.user?.is_bot) return no('🤖 Ботов мутить нельзя');
  if (member.status === 'creator' || member.status === 'administrator') return no('🛡 Админов чата мутить нельзя');
  if (member.status === 'left' || member.status === 'kicked') return no('🤷 Этого человека нет в чате');
  if (member.status === 'restricted' && member.can_send_messages === false) return no('🔇 Этот человек и так молчит');
  if ((await app.db.activeRestrictions({ chatId, userId: op.userId })).length) return no('🔇 Этот человек и так молчит');
  if (await app.db.restrictionBlocked(chatId, op.userId, now() - MUTE_COOLDOWN)) {
    return no('⏳ Этого человека уже мутили в последний час — дайте ему отдышаться');
  }
  return { ok: true, member };
}

// ---------- снятие ограничений ----------

/** Права чата по умолчанию (getChat → permissions); не вышло — стандартный набор участника. */
async function chatDefaultPermissions(app, chatId) {
  try {
    const chat = await app.tg.call('getChat', { chat_id: chatId });
    if (chat?.permissions && typeof chat.permissions === 'object') return chat.permissions;
  } catch (e) {
    if (!(e instanceof TelegramError)) throw e;
  }
  return STANDARD_MEMBER_PERMISSIONS;
}

/**
 * Снимает ограничения (строки журнала): права по умолчанию чата, отметка lifted_at.
 * Ошибки Telegram не бросаются — строка остаётся активной (истечёт сама, не позже чем через 10 минут),
 * админу уходит отчёт.
 * @param {'plugin'|'user'|'none'} [notify] — что написать в чат: «ограничения от плагина X сняты» /
 *   «<имя> снова может писать» / ничего
 * @returns {Promise<{lifted:object[], failed:Array<{row:object, error:string}>}>}
 */
async function liftRows(app, rows, reason, notify = 'plugin') {
  const res = { lifted: [], failed: [] };
  const perms = new Map();
  for (const r of rows) {
    try {
      if (!perms.has(r.chat_id)) perms.set(r.chat_id, await chatDefaultPermissions(app, r.chat_id));
      await app.tg.call('restrictChatMember', {
        chat_id: r.chat_id, user_id: r.user_id, permissions: perms.get(r.chat_id), use_independent_chat_permissions: true,
      });
      await app.db.markRestrictionLifted(r.id, reason);
      res.lifted.push(r);
    } catch (e) {
      console.error('lift restriction failed', r.id, e?.stack ?? e);
      res.failed.push({ row: r, error: e?.description ?? e?.message ?? String(e) });
    }
  }
  // уведомления в чаты: по одному на (чат, плагин) или на человека
  const said = new Set();
  for (const r of res.lifted) {
    const key = notify === 'user' ? `${r.chat_id}:${r.user_id}` : `${r.chat_id}:${r.plugin_id}`;
    if (notify === 'none' || said.has(key)) continue;
    said.add(key);
    const text = notify === 'user'
      ? `🔊 ${r.user_name || `id ${r.user_id}`} снова может писать`
      : `🔊 Ограничения от плагина ${r.plugin_name ?? `#${r.plugin_id}`} сняты`;
    try { await app.tg.call('sendMessage', { chat_id: r.chat_id, text }); } catch { /* нет прав писать */ }
  }
  if (res.failed.length) {
    await notifyAdmin(app, `⚠️ Не удалось снять ограничения (${escapeHtml(reason)}):\n` +
      res.failed.slice(0, 10).map(({ row, error }) =>
        `• ${escapeHtml(row.user_name || String(row.user_id))} в <code>${row.chat_id}</code> ` +
        `(плагин ${escapeHtml(row.plugin_name ?? String(row.plugin_id))}): ${escapeHtml(error)}`).join('\n') +
      '\n<i>Мут истечёт сам не позже чем через 10 минут. Повторить: ⚙️ Админка → 🔇 Активные ограничения.</i>');
  }
  return res;
}

const EMPTY = Object.freeze({ lifted: [], failed: [] });

/**
 * Снять все активные ограничения плагина. Никогда не бросает (вызывается из disablePlugin).
 * @returns {Promise<{lifted:object[], failed:object[]}>}
 */
export async function liftPluginRestrictions(app, pluginId, reason) {
  try {
    const rows = await app.db.activeRestrictions({ pluginId });
    return rows.length ? await liftRows(app, rows, reason, 'plugin') : EMPTY;
  } catch (e) {
    console.error('liftPluginRestrictions failed', pluginId, e?.stack ?? e);
    await notifyAdmin(app, `⚠️ Сбой при снятии ограничений плагина #${pluginId}: ${escapeHtml(e?.message ?? String(e))}`).catch(() => {});
    return EMPTY;
  }
}

/** Снять ВСЕ активные ограничения всех плагинов (аварийное выключение, «Снять все»). Не бросает. */
export async function liftAllRestrictions(app, reason) {
  try {
    const rows = await app.db.activeRestrictions();
    return rows.length ? await liftRows(app, rows, reason, 'plugin') : EMPTY;
  } catch (e) {
    console.error('liftAllRestrictions failed', e?.stack ?? e);
    await notifyAdmin(app, `⚠️ Сбой при снятии всех ограничений: ${escapeHtml(e?.message ?? String(e))}`).catch(() => {});
    return EMPTY;
  }
}

/** Снять активные ограничения человека в чате (/unmute). */
export async function liftUserRestrictions(app, chatId, userId, reason) {
  const rows = await app.db.activeRestrictions({ chatId, userId });
  return rows.length ? liftRows(app, rows, reason, 'user') : EMPTY;
}

/** Снять одно ограничение по id (кнопка «Снять» в админке). @returns {Promise<boolean|null>} null — уже не активно */
export async function liftRestrictionById(app, id, reason, notify = 'user') {
  const row = (await app.db.activeRestrictions()).find((r) => r.id === id);
  if (!row) return null;
  const res = await liftRows(app, [row], reason, notify);
  return res.lifted.length > 0;
}

/**
 * Живая версия плагина сменилась (выкатка, откат): если новая версия не объявляет разрешение
 * или оно не одобрено — снимаем ограничения плагина.
 */
export async function onLiveVersionChanged(app, pluginId, version) {
  const ver = await app.db.getVersion(pluginId, version);
  const keeps = ver?.manifest.permissions?.includes('mute') && await app.db.isApproved(pluginId, version);
  if (!keeps) await liftPluginRestrictions(app, pluginId, `выкачена v${version} без разрешения на мут`);
}

/** «🔒 мут» → «мут» для текстов. */
export const permissionNames = (perms) => (perms ?? []).map((p) => PERMISSIONS[p] ?? p).join(', ');

/** Имя для объявления о муте. */
export const memberName = (member, fallbackId) => (member?.user ? displayName(member.user) : `id ${fallbackId}`);
