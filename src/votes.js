// /vote_off <плагин> — чат голосует за отключение плагина.
//
// Правила:
//  • голосовать можно только за опубликованный и включённый плагин; автор плагина не голосует;
//  • один голос на человека, повторное нажатие другой кнопки меняет выбор;
//  • проходит, когда «за» ≥ VOTE_MIN_YES и «за» > «против» (проверяется на каждом голосе);
//  • через VOTE_TTL голосование закрывается как проваленное (лениво — при любом обращении);
//  • одно открытое голосование на плагин в чате, повторное — не раньше VOTE_COOLDOWN после закрытия;
//  • после успешного голосования автор не может включить плагин REENABLE_COOLDOWN (админ — когда угодно).

import { escapeHtml } from './telegram.js';
import { disablePlugin, REASON_VOTE } from './lifecycle.js';

export const VOTE_MIN_YES = 5;
export const VOTE_TTL = 24 * 3600;
export const VOTE_COOLDOWN = 24 * 3600;
export const REENABLE_COOLDOWN = 24 * 3600;

const now = () => Math.floor(Date.now() / 1000);
const hoursLeft = (until) => Math.max(1, Math.ceil((until - now()) / 3600));

function voteText(plugin) {
  return `🗳 Отключить плагин «${escapeHtml(plugin.name)}» (автор: ${escapeHtml(plugin.owner_name)})? ` +
    `Нужно ${VOTE_MIN_YES} голосов «за», и «за» больше, чем «против». Голосование 24 часа.`;
}

function voteMarkup(voteId, { yes, no }) {
  return {
    inline_keyboard: [[
      { text: `👍 Отключить ${yes}`, callback_data: `vote:${voteId}:y` },
      { text: `👎 Оставить ${no}`, callback_data: `vote:${voteId}:n` },
    ]],
  };
}

async function editQuiet(app, chatId, messageId, text, reply_markup = { inline_keyboard: [] }) {
  if (!messageId) return;
  try {
    await app.tg.call('editMessageText', { chat_id: chatId, message_id: messageId, text, parse_mode: 'HTML', reply_markup });
  } catch { /* сообщение удалено или не изменилось */ }
}

/** Закрывает просроченные голосования и обновляет их сообщения. */
export async function closeExpiredVotes(app) {
  for (const v of await app.db.closeExpiredVotes(VOTE_TTL)) {
    const plugin = await app.db.getPlugin(v.plugin_id);
    const c = await app.db.voteCounts(v.id);
    await editQuiet(app, v.chat_id, v.message_id,
      `⌛ Голосование за отключение «${escapeHtml(plugin?.name ?? '?')}» закончилось: 👍 ${c.yes} / 👎 ${c.no}. Плагин остаётся.`);
  }
}

/** /vote_off <имя_плагина> в группе. */
export async function handleVoteOff(app, message, cmd) {
  const chatId = message.chat.id;
  const say = (text) => app.tg.call('sendMessage', {
    chat_id: chatId, text, parse_mode: 'HTML',
    reply_parameters: { message_id: message.message_id, allow_sending_without_reply: true },
  });
  if (message.chat.type === 'private') return say('Голосование за отключение плагина — в группе: <code>/vote_off имя_плагина</code>.');

  await closeExpiredVotes(app);
  const name = cmd.args.trim().split(/\s+/)[0] ?? '';
  if (!name) return say('Использование: <code>/vote_off имя_плагина</code>. Имена — в /plugins.');
  const plugin = await app.db.getPluginByName(name.toLowerCase());
  if (!plugin || plugin.disabled || !plugin.live_version) {
    return say(`Плагина «${escapeHtml(name)}» нет в чате (или он уже выключен).`);
  }
  if (plugin.owner_id === message.from.id) return say('Свой плагин можно выключить в личке со мной — без голосования 🙂');

  const open = await app.db.getOpenVote(plugin.id, chatId);
  if (open) return say(`Голосование по «${escapeHtml(plugin.name)}» уже идёт — жми кнопки там 👆`);
  const last = await app.db.lastVoteClosedAt(plugin.id, chatId);
  if (last && last + VOTE_COOLDOWN > now()) {
    return say(`По «${escapeHtml(plugin.name)}» недавно голосовали. Снова — через ${hoursLeft(last + VOTE_COOLDOWN)} ч.`);
  }

  const voteId = await app.db.createVote(plugin.id, chatId, message.from.id);
  if (!voteId) return say(`Голосование по «${escapeHtml(plugin.name)}» уже идёт — жми кнопки там 👆`);
  let sent;
  try {
    sent = await app.tg.call('sendMessage', {
      chat_id: chatId, text: voteText(plugin), parse_mode: 'HTML', reply_markup: voteMarkup(voteId, { yes: 0, no: 0 }),
    });
  } catch (e) {
    await app.db.deleteVote(voteId);
    throw e;
  }
  await app.db.setVoteMessage(voteId, sent.message_id);
}

/** Кнопка голосования: `vote:<id>:y|n`. */
export async function handleVoteCallback(app, query) {
  const answer = (text, alert = false) =>
    app.tg.call('answerCallbackQuery', { callback_query_id: query.id, text, show_alert: alert });
  const m = /^vote:(\d+):([yn])$/.exec(query.data ?? '');
  if (!m || !query.message || query.message.chat.type === 'private') return answer();

  await closeExpiredVotes(app);
  const vote = await app.db.getVote(Number(m[1]));
  if (!vote || vote.chat_id !== query.message.chat.id) return answer('Голосование не найдено');
  if (vote.closed) return answer('Голосование уже закончилось');

  const plugin = await app.db.getPlugin(vote.plugin_id);
  if (!plugin || plugin.disabled || !plugin.live_version) {
    if (await app.db.closeVote(vote.id, 'cancelled')) {
      await editQuiet(app, vote.chat_id, vote.message_id,
        `🗳 Голосование отменено: плагин «${escapeHtml(plugin?.name ?? '?')}» уже выключен или удалён.`);
    }
    return answer('Плагин уже выключен');
  }
  if (query.from.is_bot) return answer();
  if (plugin.owner_id === query.from.id) return answer('Автор плагина не голосует — это было бы нечестно 🙂', true);

  const yes = m[2] === 'y';
  const changed = await app.db.castBallot(vote.id, query.from.id, yes);
  const counts = await app.db.voteCounts(vote.id);

  if (counts.yes >= VOTE_MIN_YES && counts.yes > counts.no) {
    if (await app.db.closeVote(vote.id, 'passed')) await passVote(app, vote, plugin, counts, query.message.chat);
    return answer('🗳 Голосование завершено: плагин отключён');
  }
  if (changed) {
    await editQuiet(app, vote.chat_id, vote.message_id ?? query.message.message_id, voteText(plugin), voteMarkup(vote.id, counts));
  }
  return answer(!changed ? 'Твой голос уже учтён' : yes ? 'Ты за отключение 👍' : 'Ты за то, чтобы оставить 👎');
}

async function passVote(app, vote, plugin, counts, chat) {
  const score = `👍 ${counts.yes} / 👎 ${counts.no}`;
  const where = chat.title ? `«${chat.title}»` : String(chat.id);
  await disablePlugin(app, plugin.id, REASON_VOTE, {
    by: 'vote',
    reenableAfter: now() + REENABLE_COOLDOWN,
    authorText: `🗳 Чат ${where} проголосовал за отключение твоего плагина «${plugin.name}» (${score}). ` +
      'Сам включить его сможешь через 24 часа (в «🧩 Мои плагины»). Может, стоит что-то поправить?',
    adminHtml: `🗳 Чат ${escapeHtml(where)} отключил плагин «${escapeHtml(plugin.name)}» ` +
      `(автор: ${escapeHtml(plugin.owner_name)}) голосованием: ${score}.`,
  });
  await editQuiet(app, vote.chat_id, vote.message_id,
    `🗳 Плагин «${escapeHtml(plugin.name)}» отключён голосованием чата (${score}). ` +
    'Автор сможет включить его не раньше чем через 24 часа.');
}
