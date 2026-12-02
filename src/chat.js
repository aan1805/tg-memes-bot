// Команды ядра для чата: /profile, /top, /menu, /give.
// Тексты — HTML; всё, что пришло от пользователей и плагинов, экранируется.

import { displayName, escapeHtml } from './telegram.js';
import { mskDay, ECON_FAIL_TEXT } from './economy.js';
import { isAdmin } from './access.js';
import { liftUserRestrictions } from './permissions.js';

export const PROFILE_LEDGER_GROUP = 5;   // операций в профиле в группе
export const PROFILE_LEDGER_DM = 15;     // операций в профиле в личке
export const TOP_SIZE = 10;
export const GIVE_MAX = 1000;

const MEDALS = ['🥇', '🥈', '🥉'];
const MENU_COLS = 3;          // кнопок в ряду
const MENU_ROWS = 8;          // рядов кнопок плагинов на странице
const MENU_PAGE = MENU_COLS * MENU_ROWS;
const MENU_LABEL_MAX = 30;

const isGroupChat = (chat) => chat.type === 'group' || chat.type === 'supergroup';

/** «Настоящий» ответ на сообщение (в форумах служебный reply на создание темы не считается). */
export function repliedUser(message) {
  const r = message.reply_to_message;
  if (!r || r.forum_topic_created || !r.from) return null;
  return r.from;
}

const sendHtml = (app, message, text, extra = {}) =>
  app.tg.call('sendMessage', {
    chat_id: message.chat.id, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true },
    reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
    ...extra,
  });

// ---------- профиль ----------

/**
 * Текст профиля (HTML).
 * @param {object} app
 * @param {{id:number}} user  Telegram User (чей профиль)
 * @param {object} [opts]
 * @param {number} [opts.ledger]  Сколько последних операций показать.
 * @param {boolean} [opts.self]   Профиль смотрит сам владелец в личке (другой текст, если кошелька нет).
 */
export async function profileText(app, user, { ledger = PROFILE_LEDGER_GROUP, self = false } = {}) {
  const wallet = await app.db.getWallet(user.id);
  const fallback = displayName(user);
  if (!wallet) {
    return self
      ? '👤 Ты ещё не писал в чат — кошелёк появится после первого сообщения там.'
      : `${escapeHtml(fallback)} ещё не писал в чат`;
  }
  const name = wallet.name || fallback;
  const rank = await app.db.walletRank(user.id);
  const achievements = await app.db.listAchievements(user.id);
  const ops = await app.db.recentLedger(user.id, ledger);

  const lines = [
    `👤 <b>${escapeHtml(name)}</b>`,
    `💰 ${wallet.balance} · место ${rank.place} из ${rank.total}`,
    '',
  ];

  if (achievements.length) {
    const byPlugin = new Map();
    for (const a of achievements) {
      const k = a.pluginName ?? 'удалённый плагин';
      if (!byPlugin.has(k)) byPlugin.set(k, []);
      byPlugin.get(k).push(`${a.emoji} ${a.title}`);
    }
    lines.push(`🏆 <b>Ачивки</b> (${achievements.length})`);
    for (const [plugin, list] of byPlugin) lines.push(`<i>${escapeHtml(plugin)}</i>: ${escapeHtml(list.join(', '))}`);
  } else {
    lines.push('🏆 Ачивок пока нет');
  }

  lines.push('', '📜 <b>Последние операции</b>');
  for (const op of ops) {
    const source = ledgerSource(op);
    const sign = op.delta > 0 ? `+${op.delta}` : `−${-op.delta}`;
    lines.push(`<code>${sign}</code> · ${escapeHtml(source)}${op.reason ? ` · ${escapeHtml(op.reason)}` : ''}`);
  }
  return lines.join('\n');
}

/**
 * Источник операции журнала для текстов: «админ», «ядро», имя плагина или «удалённый плагин».
 * @param {{actor?:string, plugin_id:number|null, plugin_name?:string|null}} op
 */
export function ledgerSource(op) {
  if (op.actor === 'admin') return 'админ';
  if (op.plugin_id === null) return 'ядро';
  return op.plugin_name ?? 'удалённый плагин';
}

/** /profile в группе: свой профиль или того, на чьё сообщение ответили. */
export async function handleProfile(app, message) {
  const target = repliedUser(message) ?? message.from;
  return sendHtml(app, message, await profileText(app, target));
}

// ---------- топ ----------

/** Топ-10 по балансу (+ место вызывающего, если он не в топе). HTML. */
export async function topText(app, userId) {
  const top = await app.db.topBalances(TOP_SIZE);
  if (!top.length) return '🏆 Пока ни у кого нет монет. Напиши что-нибудь в чат — и ты первый!';
  const lines = top.map((w, i) =>
    `${MEDALS[i] ?? `${i + 1}.`} ${escapeHtml(w.name || String(w.user_id))} — ${w.balance} 💰`);
  if (userId && !top.some((w) => w.user_id === userId)) {
    const rank = await app.db.walletRank(userId);
    const me = rank && await app.db.getWallet(userId);
    if (me) lines.push('…', `${rank.place}. ты — ${me.balance} 💰`);
  }
  return `🏆 <b>Самые богатые</b>\n\n${lines.join('\n')}`;
}

export async function handleTop(app, message) {
  return sendHtml(app, message, await topText(app, message.from.id));
}

// ---------- меню плагинов ----------

const shorten = (s, n) => (s.length <= n ? s : `${s.slice(0, n - 1).trimEnd()}…`);

/** Все команды опубликованных плагинов: [{ pluginId, command, label }]. */
async function menuItems(app) {
  const items = [];
  for (const p of await app.db.listLive()) {
    for (const [command, description] of Object.entries(p.manifest.commands)) {
      const label = description?.trim() ? shorten(description.trim(), MENU_LABEL_MAX) : `/${command}`;
      items.push({ pluginId: p.id, command, label });
    }
  }
  return items;
}

/**
 * Сообщение «🧩 Плагины» с кнопками. Кнопка: `menu:<pluginId>:<cmd>`, листание: `menu:page:<n>`.
 * @param {object} app
 * @param {number} [page=0]
 * @returns {Promise<{text:string, reply_markup:object}>}
 */
export async function menuView(app, page = 0) {
  const items = await menuItems(app);
  if (!items.length) {
    return {
      text: '🧩 Плагинов пока нет. Напиши мне в личку — расскажу, как добавить свой.',
      reply_markup: { inline_keyboard: [] },
    };
  }
  const pages = Math.ceil(items.length / MENU_PAGE);
  const p = Math.min(Math.max(0, page), pages - 1);
  const slice = items.slice(p * MENU_PAGE, (p + 1) * MENU_PAGE);
  const rows = [];
  for (let i = 0; i < slice.length; i += MENU_COLS) {
    rows.push(slice.slice(i, i + MENU_COLS).map((it) => ({
      text: it.label, callback_data: `menu:${it.pluginId}:${it.command}`,
    })));
  }
  if (pages > 1) {
    const nav = [];
    if (p > 0) nav.push({ text: '◀️', callback_data: `menu:page:${p - 1}` });
    if (p < pages - 1) nav.push({ text: '▶️', callback_data: `menu:page:${p + 1}` });
    rows.push(nav);
  }
  return {
    text: pages > 1 ? `🧩 Плагины · стр. ${p + 1}/${pages}` : '🧩 Плагины',
    reply_markup: { inline_keyboard: rows },
  };
}

export async function handleMenu(app, message) {
  const view = await menuView(app, 0);
  return app.tg.call('sendMessage', { chat_id: message.chat.id, ...view });
}

/** Листание меню (callback `menu:page:<n>`). */
export async function handleMenuPage(app, query, page) {
  const view = await menuView(app, page);
  try {
    await app.tg.call('editMessageText', {
      chat_id: query.message.chat.id, message_id: query.message.message_id, ...view,
    });
  } catch (e) {
    if (!/not modified/i.test(e.description ?? '')) throw e;
  }
  return app.tg.call('answerCallbackQuery', { callback_query_id: query.id });
}

// ---------- перевод монет ----------

const GIVE_USAGE = 'Ответь на сообщение человека: <code>/give 15</code> — и я переведу ему 15 💰 (от 1 до 1000).';

/** /give <сумма> ответом на сообщение — перевод монет от отправителя автору сообщения. */
export async function handleGive(app, message, cmd) {
  if (!isGroupChat(message.chat)) return sendHtml(app, message, 'Переводы — в группе: ответь на сообщение человека и напиши <code>/give 15</code>.');
  const to = repliedUser(message);
  const amount = /^\d{1,4}$/.test(cmd.args) ? Number(cmd.args) : NaN;
  if (!to || !(amount >= 1 && amount <= GIVE_MAX)) return sendHtml(app, message, GIVE_USAGE);
  if (to.is_bot) return sendHtml(app, message, '🤖 Ботам монеты не нужны.');
  if (to.id === message.from.id) return sendHtml(app, message, 'Себе нельзя 🙃');

  const r = await app.db.applyEconomy({
    pluginId: null, chatId: message.chat.id, fromId: message.from.id, day: mskDay(),
    ops: [{ type: 'transfer', toUserId: to.id, amount, reason: 'перевод' }],
  });
  if (!r.ok) {
    if (r.reason === 'no_wallet') return sendHtml(app, message, `${escapeHtml(displayName(to))} ещё не писал в чат — переводить некуда.`);
    return sendHtml(app, message, `💸 ${ECON_FAIL_TEXT[r.reason] ?? ECON_FAIL_TEXT.insufficient}.`);
  }
  const names = await app.db.getWalletNames([message.from.id, to.id]);
  const fromName = names.get(message.from.id) || displayName(message.from);
  const toName = names.get(to.id) || displayName(to);
  return sendHtml(app, message, `💸 ${escapeHtml(fromName)} → ${escapeHtml(toName)}: ${amount} 💰`);
}

// ---------- /unmute (админ) ----------

/** /unmute ответом на сообщение — админ снимает с человека все активные муты плагинов в этом чате. */
export async function handleUnmute(app, message) {
  if (!isAdmin(app, message.from.id)) return sendHtml(app, message, 'Только для админа платформы.');
  const to = repliedUser(message);
  if (!to) return sendHtml(app, message, 'Ответь <code>/unmute</code> на сообщение человека.');
  const r = await liftUserRestrictions(app, message.chat.id, to.id, 'админ: /unmute');
  if (!r.lifted.length && !r.failed.length) {
    return sendHtml(app, message, `У ${escapeHtml(displayName(to))} нет активных ограничений от плагинов.`);
  }
  if (r.failed.length) return sendHtml(app, message, `⚠️ Не удалось снять: ${escapeHtml(r.failed[0].error)}`);
  // «🔊 … снова может писать» уже отправлено в чат
}
