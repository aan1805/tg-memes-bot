// Кто и где может пользоваться ботом.
//  • Группы: только из белого списка (allowed_chats). Добавить бота в новый чат может
//    только админ — чат тогда разрешается автоматически. Из прочих чатов бот выходит.
//  • Личка: только участники разрешённых чатов (и админ).

import { escapeHtml } from './telegram.js';

const MEMBER_TTL_MS = 5 * 60 * 1000;   // «да, участник» — помним 5 минут
const NONMEMBER_TTL_MS = 30 * 1000;    // «нет» — 30 секунд (вдруг только что вступил)
const memberCache = new Map(); // userId → { ok, exp } (на изолят)

export const isAdmin = (app, userId) => !!app.env.ADMIN_ID && String(userId) === String(app.env.ADMIN_ID);

/** Состоит ли пользователь хотя бы в одном разрешённом чате. */
export async function isMember(app, userId) {
  if (isAdmin(app, userId)) return true;
  const cached = memberCache.get(userId);
  if (cached && cached.exp > Date.now()) return cached.ok;

  let ok = false;
  for (const chat of await app.db.listAllowedChats()) {
    try {
      const m = await app.tg.call('getChatMember', { chat_id: chat.chat_id, user_id: userId });
      if (['creator', 'administrator', 'member'].includes(m.status) || (m.status === 'restricted' && m.is_member)) {
        ok = true;
        break;
      }
    } catch { /* чат недоступен — проверяем следующий */ }
  }
  memberCache.set(userId, { ok, exp: Date.now() + (ok ? MEMBER_TTL_MS : NONMEMBER_TTL_MS) });
  return ok;
}

export function forgetMember(userId) {
  memberCache.delete(userId);
}

/**
 * Можно ли обрабатывать апдейт из этой группы.
 * Если белый список уже не пуст, а чат в нём не значится — бот выходит из чата.
 */
export async function checkGroup(app, chat) {
  if (await app.db.isAllowedChat(chat.id)) return true;
  const any = (await app.db.listAllowedChats()).length > 0;
  // Пока список пуст (первичная настройка), не уходим — ждём /allowchat от админа.
  if (any) await leave(app, chat.id);
  return false;
}

/** Бота добавили в чат или удалили из него (апдейт my_chat_member). */
export async function handleMyChatMember(app, upd) {
  const chat = upd.chat;
  if (chat.type !== 'group' && chat.type !== 'supergroup') return;
  const status = upd.new_chat_member?.status;
  const joined = status === 'member' || status === 'administrator';

  if (!joined) {
    // нас удалили — забываем чат
    if (status === 'left' || status === 'kicked') await app.db.disallowChat(chat.id);
    return;
  }
  if (await app.db.isAllowedChat(chat.id)) return;

  if (isAdmin(app, upd.from.id)) {
    await app.db.allowChat(chat.id, chat.title ?? null, upd.from.id, chat.type);
    await app.tg.call('sendMessage', {
      chat_id: chat.id,
      text: '👋 Привет! Я vizhu memes platform. /plugins — что я умею. Свой плагин: напиши мне в личку /start',
    });
  } else {
    // добавил не админ — уходим
    try {
      await app.tg.call('sendMessage', { chat_id: chat.id, text: 'Я работаю только в чатах, куда меня добавил мой админ. Пока!' });
    } catch { /* нет прав писать */ }
    await leave(app, chat.id);
    await notifyAdmin(app, `🚪 Меня пытались добавить в «${escapeHtml(chat.title ?? chat.id)}» ` +
      `(добавил ${escapeHtml(upd.from.first_name ?? '')} <code>${upd.from.id}</code>). Я вышел.`);
  }
}

/** /allowchat в группе — админ разрешает текущий чат. */
export async function allowCurrentChat(app, message) {
  if (!isAdmin(app, message.from.id)) return;
  await app.db.allowChat(message.chat.id, message.chat.title ?? null, message.from.id, message.chat.type);
  memberCache.clear();
  await app.tg.call('sendMessage', {
    chat_id: message.chat.id,
    text: '✅ Чат разрешён. Участники этого чата теперь могут писать мне в личку и добавлять плагины. /plugins — что я умею.',
  });
}

async function leave(app, chatId) {
  try { await app.tg.call('leaveChat', { chat_id: chatId }); } catch { /* уже не в чате */ }
}

export async function notifyAdmin(app, html) {
  if (!app.env.ADMIN_ID) return;
  try {
    await app.tg.call('sendMessage', { chat_id: app.env.ADMIN_ID, text: html, parse_mode: 'HTML' });
  } catch { /* админ не писал боту */ }
}
