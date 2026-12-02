// Запуск плагинов: песочница → проверка → применение действий от имени бота.
// Именно здесь проходят все «границы»: плагин не выбирает, куда писать (только в чат
// события), видит только свои кнопки и своё состояние, ограничен по частоте.

import { runPlugin, PluginError, LIMITS, NOT_RATED_ACTIONS } from './sandbox.js';
import { TelegramError, displayName, escapeHtml } from './telegram.js';
import {
  mskDay, mskDayStart, isEconAction, START_BALANCE, ECON_FAIL_TEXT, PLUGIN_DAILY_BUDGET,
  ALERT_USER_DAILY, ALERT_AUTHOR_MIN,
} from './economy.js';
import { disablePlugin } from './lifecycle.js';
import { notifyAdmin } from './access.js';
import {
  precheckMute, forgetBotRights, liftRestrictionById, memberName, MUTED_PERMISSIONS, MUTE_COOLDOWN, BOT_NEEDS_RIGHTS,
} from './permissions.js';

export const MAX_STRIKES = 3;              // «убитых» запусков до автоотключения
export const MAX_ACTIONS_PER_MINUTE = 20;  // сообщений плагина в одном чате в минуту (reply/edit/send*/…ByKey)
export const RATE_LIMIT_ANSWER = 'Плагин перегружен, попробуй через минуту';
export const MAX_LISTENERS = 5;            // плагинов, слушающих обычные сообщения


const isGroupChat = (chat) => chat.type === 'group' || chat.type === 'supergroup';

/**
 * Человек написал в разрешённом чате: заводим кошелёк (100 монет) и тихо
 * начисляем ежедневный бонус, если сегодня (по Москве) ещё не начисляли.
 * @param {object} app
 * @param {object} from  Telegram User (не бот)
 */
export async function touchWallet(app, from) {
  const day = mskDay();
  const w = await app.db.ensureWallet(from.id, displayName(from));
  if (w.last_bonus_day !== day && !w.frozen) await app.db.claimDailyBonus(from.id, day);
}

/** Событие для плагина из сообщения Telegram. */
export function messageEvent(message, cmd) {
  return {
    type: cmd ? 'command' : 'message',
    chat: { id: message.chat.id, type: message.chat.type, title: message.chat.title ?? null },
    from: userInfo(message.from),
    messageId: message.message_id,
    text: message.text ?? message.caption ?? '',
    command: cmd?.command ?? null,
    args: cmd?.args ?? '',
    argv: cmd?.args ? cmd.args.split(/\s+/) : [],
    replyTo: message.reply_to_message ? {
      messageId: message.reply_to_message.message_id,
      from: userInfo(message.reply_to_message.from),
      text: message.reply_to_message.text ?? message.reply_to_message.caption ?? '',
    } : null,
    date: message.date,
  };
}

/**
 * Какое сообщение у кнопки: от этого зависит, что умеет ctx.edit()
 * (текст → editMessageText, фото/GIF → editMessageCaption, стикер — только ctx.editButtons()).
 * @returns {'text'|'photo'|'animation'|'sticker'|'other'}
 */
export function messageKind(m) {
  if (m.photo) return 'photo';
  if (m.animation) return 'animation';
  if (m.sticker) return 'sticker';
  if (typeof m.text === 'string') return 'text';
  return 'other';
}

/** Событие для плагина из нажатия кнопки. */
export function callbackEvent(query, data) {
  const m = query.message;
  return {
    type: 'callback',
    chat: { id: m.chat.id, type: m.chat.type, title: m.chat.title ?? null },
    from: userInfo(query.from),
    messageId: m.message_id,
    messageKind: messageKind(m),
    text: m.text ?? m.caption ?? '',
    data,
    command: null,
    args: '',
    argv: [],
    replyTo: null,
    date: Math.floor(Date.now() / 1000),
  };
}

/**
 * Событие таймера (onTick): ни автора, ни сообщения.
 * @param {{id:number, type:string, title:string|null}} chat
 * @param {number} date  unix-время тика (секунды)
 */
export function tickEvent(chat, date) {
  return {
    type: 'tick',
    chat: { id: chat.id, type: chat.type, title: chat.title ?? null },
    from: null,
    messageId: null,
    text: '',
    command: null,
    args: '',
    argv: [],
    replyTo: null,
    date,
  };
}

function userInfo(u) {
  if (!u) return null;
  return { id: u.id, name: displayName(u), username: u.username ?? null, isBot: !!u.is_bot };
}

/**
 * Выполняет обработчик плагина и применяет результат.
 * @param {object} app      { tg, db, QuickJS }
 * @param {object} target   { plugin, version: {version, code, manifest}, isTest }
 */
export async function executePlugin(app, target, handler, event, { updateId, callbackQuery } = {}) {
  const { db, tg, QuickJS } = app;
  const { plugin, version, isTest } = target;
  const chatId = event.chat.id;

  // Этот апдейт уже убивал этот плагин (повторная доставка) — не наступаем второй раз.
  if (await db.hasRun(plugin.id, updateId)) {
    if (callbackQuery) await safeAnswer(tg, callbackQuery.id, 'Плагин не отвечает');
    return;
  }

  // Монеты двигаются только в группах (сюда попадают лишь разрешённые — checkGroup в router).
  // В личке операции экономики только «симулируются» и описываются отдельным сообщением.
  const applyEcon = isGroupChat(event.chat);
  const day = mskDay();

  const runId = await db.startRun(plugin.id, updateId);
  let result;
  let state;
  try {
    state = await db.getState(plugin.id, chatId);
    const econ = await preloadEcon(db, plugin, event, day);
    try {
      result = runPlugin(QuickJS, version.code, handler, { ...event, isTest: !!isTest }, state, LIMITS, econ);
      result.stateChanged = JSON.stringify(result.state) !== JSON.stringify(state);
      checkAchievementKeys(result.actions, version.manifest);
      checkPermissionKeys(result.actions, version.manifest);
    } catch (e) {
      if (!(e instanceof PluginError)) throw e;
      await reportPluginError(app, target, event, e);
      if (callbackQuery) await safeAnswer(tg, callbackQuery.id, '💥 Плагин сломался');
      return;
    }
  } finally {
    await db.finishRun(runId);
  }
  if (plugin.strikes > 0) await db.resetStrikes(plugin.id);

  // Модерация (ctx.mod.mute) — отдельно от сообщений: не входит в лимит частоты.
  const modOps = result.actions.filter((a) => a.type === 'mute');
  result.actions = result.actions.filter((a) => a.type !== 'mute');

  // ---------- лимит частоты: ДО монет и состояния ----------
  // Считаем только сообщения в чат (answer — всплывашка, react — реакция, deleteByKey — удаление, не спам).
  // Вызов сверх лимита отклоняется ЦЕЛИКОМ: ни монет, ни state, ни сообщений. Счётчик увеличивается
  // атомарно и только если вызов укладывается; если потом откажет экономика — возвращаем
  // (между этими моментами параллельный вызов может увидеть чуть завышенный счётчик — это безопасно).
  const visible = result.actions.filter((a) => !isEconAction(a) && !NOT_RATED_ACTIONS.includes(a.type)).length;
  if (visible > 0 && !isTest && !(await db.tryBumpRate(plugin.id, chatId, visible, MAX_ACTIONS_PER_MINUTE))) {
    await reportPluginError(app, target, event, new PluginError('rate',
      `Больше ${MAX_ACTIONS_PER_MINUTE} сообщений в минуту в одном чате — вызов отклонён целиком (ни монет, ни ctx.state, ни сообщений)`));
    if (callbackQuery) await safeAnswer(tg, callbackQuery.id, RATE_LIMIT_ANSWER, true);
    return;
  }

  // ---------- мут: проверки ядра ДО монет ----------
  // Не прошли — вызов отклоняется целиком (ни монет, ни state, ни сообщений), как отказ экономики.
  let mute = null;
  if (modOps.length && applyEcon) {
    const op = modOps[0];
    const pre = await precheckMute(app, target, event, op);
    if (!pre.ok) {
      if (visible > 0 && !isTest) await db.refundRate(plugin.id, chatId, visible);
      if (pre.author) await reportPluginError(app, target, event, new PluginError('permission', pre.author));
      await notifyRejected(tg, event, callbackQuery, `${pre.user} — ничего не произошло.`);
      return;
    }
    // until_date — всегда now + minutes·60 (minutes ≥ 1): Telegram считает < 30 с «навсегда»
    mute = { op, member: pre.member, until: Math.floor(Date.now() / 1000) + op.minutes * 60 };
  }

  // ---------- экономика: всё или ничего ----------
  const econOps = result.actions.filter(isEconAction);
  result.actions = result.actions.filter((a) => !isEconAction(a));
  let stateSaved = false;
  let announce = [];
  let simulation = null;
  let restrictionId = null;
  if (econOps.length && applyEcon) {
    const r = await db.applyEconomy({
      pluginId: plugin.id, chatId, fromId: event.from?.id ?? null, day, ops: econOps,
      state: result.stateChanged ? result.state : undefined,
      restriction: mute ? {
        userId: mute.op.userId, until: mute.until, initiatorId: event.from.id,
        since: Math.floor(Date.now() / 1000) - MUTE_COOLDOWN,
      } : undefined,
    });
    if (!r.ok) {
      // Ничего не применено: ни монеты, ни состояние, ни сообщения плагина. Автору — не ошибка.
      const why = ECON_FAIL_TEXT[r.reason] ?? ECON_FAIL_TEXT.insufficient;
      // сообщения не ушли — возвращаем их в лимит частоты
      if (visible > 0 && !isTest) await db.refundRate(plugin.id, chatId, visible);
      if (event.type === 'tick') {
        // Заморозку экономики плагина автору уже сообщили один раз (dm.js) — не спамим каждым тиком.
        if (r.reason === 'plugin_frozen') return;
        // В тике некому сказать «не хватает» в чате — это сообщение для автора.
        await reportPluginError(app, target, event, new PluginError('econ', `${why} — вызов onTick не применён`));
      } else {
        await notifyEconFailure(tg, event, callbackQuery, why);
      }
      return;
    }
    stateSaved = true;
    announce = r.newAchievements;
    restrictionId = r.restrictionId ?? null;
    try {
      await checkEconAlerts(app, plugin, chatId, day, econOps);
    } catch (e) {
      console.error('econ alerts failed', plugin.name, e?.stack ?? e);
    }
  } else if (econOps.length || modOps.length) {
    simulation = await simulationText(db, event, econOps, modOps, version.manifest);
  }

  if (result.stateChanged && !stateSaved) await db.setState(plugin.id, chatId, result.state);

  // ---------- мут: после транзакции ----------
  if (mute) {
    // мут без строки журнала не накладываем никогда (его нельзя было бы снять при выключении плагина)
    if (!restrictionId) throw new Error(`mute без записи в restrictions (плагин ${plugin.name})`);
    const charged =econOps.reduce((s, o) => s + (o.type === 'charge' ? o.amount : 0), 0);
    const ok = await applyMute(app, target, event, { ...mute, restrictionId, charged, state, newState: result });
    if (!ok) {
      if (callbackQuery) await safeAnswer(tg, callbackQuery.id);
      return;
    }
  }

  let answered = false;
  for (const action of result.actions) {
    try {
      if (KEYED_ACTIONS.has(action.type)) {
        await applyKeyedAction(app, plugin, action, event, result.logs);
        continue;
      }
      const sent = await applyAction(tg, plugin, action, event, callbackQuery);
      if (action.type === 'answer') answered = true;
      if (action.key && Number.isSafeInteger(sent?.message_id)) {
        await db.setKeyedMessage(plugin.id, chatId, action.key, sent.message_id, action.type === 'reply' ? 'text' : action.type);
      }
    } catch (e) {
      if (e instanceof PluginError) {
        await reportPluginError(app, target, event, e);
        continue;
      }
      if (!(e instanceof TelegramError)) throw e;
      // «message is not modified» — не ошибка плагина
      if (/not modified/i.test(e.description ?? '')) continue;
      // Тик в чат, откуда бота выгнали: забываем чат (админу — один раз), остальное не шлём.
      if (event.type === 'tick' && isLostChatError(e)) {
        await forgetLostChat(app, event.chat, e);
        return;
      }
      await reportPluginError(app, target, event, new PluginError('telegram', `Telegram отклонил ${action.type}: ${e.description}`));
    }
  }
  if (callbackQuery && !answered) await safeAnswer(tg, callbackQuery.id);

  // Объявления ядра о новых ачивках (не входят в лимит частоты плагина).
  if (announce.length) {
    const names = await db.getWalletNames(announce.map((a) => a.userId));
    for (const a of announce) {
      const def = version.manifest.achievements?.[a.key] ?? { title: a.key, emoji: '🏅' };
      try {
        await tg.call('sendMessage', {
          chat_id: chatId,
          text: `🏆 ${names.get(a.userId) || a.userId} получает ачивку «${def.emoji} ${def.title}» от плагина ${plugin.name}`,
        });
      } catch (e) { if (!(e instanceof TelegramError)) throw e; }
    }
  }
  if (simulation) await tg.call('sendMessage', { chat_id: chatId, text: simulation });

  if (isTest && result.logs.length) {
    await tg.call('sendMessage', {
      chat_id: chatId,
      text: `🪵 ${plugin.name} — логи:\n<pre>${escapeHtml(result.logs.join('\n')).slice(0, 3500)}</pre>`,
      parse_mode: 'HTML',
    });
  }
}

/**
 * Что плагин увидит в ctx.coins: баланс event.from и остаток дневного бюджета наград в этом чате.
 * В группе кошелёк event.from создаётся при необходимости. В личке кошелёк не создаётся
 * (кошелёк = «писал в разрешённом чате»); если его нет — для симуляции показываем стартовый баланс.
 */
async function preloadEcon(db, plugin, event, day) {
  const from = event.from;
  let balance = 0;
  if (from && !from.isBot) {
    if (isGroupChat(event.chat)) balance = (await db.ensureWallet(from.id, from.name)).balance;
    else balance = (await db.getWallet(from.id))?.balance ?? START_BALANCE;
  }
  return {
    balance,
    budgetLeft: await db.getBudgetLeft(plugin.id, event.chat.id, day),
  };
}

/** ctx.achieve() с ключом, которого нет в манифесте версии, — ошибка плагина (песочнице не доверяем). */
function checkAchievementKeys(actions, manifest) {
  const declared = manifest.achievements ?? {};
  for (const a of actions) {
    if (a.type === 'achieve' && !Object.hasOwn(declared, a.key)) {
      throw new PluginError('bad_output', `ctx.achieve(): ачивка "${a.key}" не объявлена в plugin.achievements`);
    }
  }
}

/**
 * ctx.mod.mute() без разрешения в манифесте ЭТОЙ версии — ошибка плагина. Песочнице не доверяем:
 * plugin.permissions мог «появиться» только при запуске, а одобрял админ манифест.
 */
function checkPermissionKeys(actions, manifest) {
  const declared = manifest.permissions ?? [];
  for (const a of actions) {
    if (a.type === 'mute' && !declared.includes('mute')) {
      throw new PluginError('bad_output', 'ctx.mod.mute(): разрешение mute не объявлено в plugin.permissions этой версии');
    }
  }
}

/**
 * Накладывает мут после успешной транзакции (монеты + строка журнала уже записаны).
 * Telegram отказал → строку журнала удаляем, инициатору возвращаем списанное (строка ядра
 * «возврат: мут не удался»), state вызова откатываем (если его никто не успел поменять),
 * сообщения плагина не отправляем, автору — отчёт.
 * @returns {Promise<boolean>} true — мут наложен (сообщения плагина можно отправлять)
 */
async function applyMute(app, target, event, m) {
  const { db, tg } = app;
  const { plugin, version } = target;
  const chatId = event.chat.id;
  const { op } = m;
  try {
    await tg.call('restrictChatMember', {
      chat_id: chatId, user_id: op.userId, permissions: MUTED_PERMISSIONS,
      use_independent_chat_permissions: true, until_date: m.until,
    });
  } catch (e) {
    if (!(e instanceof TelegramError)) throw e;
    forgetBotRights(chatId);
    if (m.restrictionId) await db.deleteRestriction(m.restrictionId);
    if (m.charged > 0) {
      await db.refundCoins(event.from.id, m.charged, 'возврат: мут не удался', { pluginId: plugin.id, chatId });
    }
    if (m.newState.stateChanged) await db.restoreState(plugin.id, chatId, m.newState.state, m.state);
    const rights = /not enough rights|CHAT_ADMIN_REQUIRED|can't restrict|need administrator/i.test(e.description ?? '');
    await reportPluginError(app, target, event, new PluginError('telegram',
      `Telegram отклонил мут: ${e.description} — ${m.charged} 💰 возвращены инициатору, ctx.state откатан, сообщения плагина не отправлены` +
      (rights ? `. ${BOT_NEEDS_RIGHTS}` : '')));
    await notifyRejected(tg, event, null,
      `🔇 Мут не удался${rights ? ` (${BOT_NEEDS_RIGHTS})` : ''} — ${m.charged} 💰 возвращены.`);
    return false;
  }

  const from = event.from;
  const fromName = (await db.getWalletNames([from.id])).get(from.id) || from.name;
  try {
    await tg.call('sendMessage', {
      chat_id: chatId,
      text: `🔇 ${memberName(m.member, op.userId)} молчит ${op.minutes} мин${op.reason ? ` — ${op.reason}` : ''} ` +
        `(плагин ${plugin.name}, заплатил ${fromName}: ${m.charged} 💰)`,
    });
  } catch (e) { if (!(e instanceof TelegramError)) throw e; }

  // Плагин выключили (или отозвали одобрение, сменили версию) прямо во время вызова — снимаем сразу.
  const fresh = await db.getPlugin(plugin.id);
  if (!fresh || fresh.disabled || fresh.live_version !== version.version || !(await db.isApproved(plugin.id, version.version))) {
    if (m.restrictionId) await liftRestrictionById(app, m.restrictionId, 'плагин выключен во время вызова', 'plugin');
  }
  return true;
}

/** Telegram говорит, что бота в чате больше нет. */
export const isLostChatError = (e) =>
  e instanceof TelegramError && /bot was kicked|not a member|chat not found/i.test(e.description ?? '');

/**
 * Бот больше не в чате (ответ Telegram на отправку тика): запрещаем чат — тики туда
 * прекращаются. Админу сообщаем один раз: второй раз чата в списке уже нет.
 */
export async function forgetLostChat(app, chat, err) {
  if (!(await app.db.disallowChat(chat.id))) return;
  await notifyAdmin(app, `🚪 Чат «${escapeHtml(chat.title ?? chat.id)}» (<code>${chat.id}</code>) убран из разрешённых: ` +
    `Telegram ответил «${escapeHtml(err.description ?? '')}» — бота там больше нет.`);
}

/**
 * Автоалерты админу после успешных начислений (reward) плагина. Каждый вид — не чаще раза
 * в день (по Москве) на плагин (таблица admin_alerts):
 *  • 'budget' — плагин исчерпал дневной бюджет наград в чате;
 *  • 'user_150' — один человек получил от плагина за день больше ALERT_USER_DAILY;
 *  • 'author_top' — главный получатель плагина за день — его автор (и получил ≥ ALERT_AUTHOR_MIN).
 */
export async function checkEconAlerts(app, plugin, chatId, day, ops) {
  const rewards = ops.filter((o) => o.type === 'reward');
  if (!rewards.length) return;
  const { db } = app;
  const since = mskDayStart(day);
  const name = `<b>${escapeHtml(plugin.name)}</b> (автор ${escapeHtml(plugin.owner_name)}, <code>${plugin.owner_id}</code>)`;
  const alert = async (kind, html) => {
    if (!(await db.claimAlert(plugin.id, kind, day))) return;
    await notifyAdmin(app, `⚠️ ${html}\n<i>Карточка плагина: ⚙️ Админка → ${escapeHtml(plugin.name)}</i>`);
  };

  if ((await db.getBudgetLeft(plugin.id, chatId, day)) === 0) {
    await alert('budget', `${name} исчерпал дневной бюджет наград (${PLUGIN_DAILY_BUDGET} 💰) в чате <code>${chatId}</code>.`);
  }
  const sums = await db.rewardsSince(plugin.id, since, rewards.map((o) => o.userId));
  const [bigId, big] = [...sums].sort((a, b) => b[1] - a[1])[0] ?? [];
  if (big > ALERT_USER_DAILY) {
    const who = (await db.getWalletNames([bigId])).get(bigId) || String(bigId);
    await alert('user_150', `${name}: ${escapeHtml(who)} (<code>${bigId}</code>) получил от плагина сегодня ${big} 💰 (порог ${ALERT_USER_DAILY}).`);
  }
  if (sums.has(plugin.owner_id)) {
    const top = await db.topRewardRecipient(plugin.id, since, plugin.owner_id);
    if (top && top.user_id === plugin.owner_id && top.total >= ALERT_AUTHOR_MIN) {
      await alert('author_top', `${name}: больше всех от плагина сегодня получил его автор — ${top.total} 💰.`);
    }
  }
}

async function notifyEconFailure(tg, event, callbackQuery, text) {
  return notifyRejected(tg, event, callbackQuery, `💸 ${text} — ничего не произошло.`, text);
}

/** Сообщить человеку, что вызов не применён: всплывашка на кнопке или ответ в чате. */
async function notifyRejected(tg, event, callbackQuery, text, alertText = text) {
  if (callbackQuery) {
    try {
      await tg.call('answerCallbackQuery', { callback_query_id: callbackQuery.id, text: alertText.slice(0, 200), show_alert: true });
    } catch { /* устарело */ }
    return;
  }
  try {
    await tg.call('sendMessage', {
      chat_id: event.chat.id,
      text,
      reply_parameters: { message_id: event.messageId, allow_sending_without_reply: true },
    });
  } catch (e) { if (!(e instanceof TelegramError)) throw e; }
}

/** Текст «что было бы» для операций экономики в личке (там они не применяются). */
async function simulationText(db, event, ops, modOps, manifest) {
  const fromId = event.from?.id ?? null;
  const ids = new Set();
  const modIds = modOps.map((op) => op.userId);
  for (const op of ops) {
    if (op.type === 'charge' || op.type === 'transfer') ids.add(fromId);
    if (op.type === 'reward' || op.type === 'achieve') ids.add(op.userId);
    if (op.type === 'transfer') ids.add(op.toUserId);
  }
  const names = await db.getWalletNames([...ids, ...modIds]);
  const name = (id) => names.get(id) || (id === fromId && event.from?.name) ||
    (id === event.replyTo?.from?.id && event.replyTo.from.name) || `id ${id}`;
  const why = (op) => (op.reason ? ` (${op.reason})` : '');
  const parts = ops.map((op) => {
    switch (op.type) {
      case 'charge': return `−${op.amount} у ${name(fromId)}${why(op)}`;
      case 'reward': return `+${op.amount} → ${name(op.userId)}${why(op)}`;
      case 'transfer': return `${name(fromId)} → ${name(op.toUserId)}: ${op.amount}${why(op)}`;
      case 'achieve': {
        const def = manifest.achievements?.[op.key] ?? { title: op.key, emoji: '🏅' };
        return `🏆 «${def.emoji} ${def.title}» → ${name(op.userId)}`;
      }
    }
  });
  const lines = [];
  if (parts.length) lines.push(`🧪 Тест: монеты в личке не двигаются. Было бы: ${parts.join(', ')}`);
  for (const op of modOps) {
    lines.push(`🧪 Было бы: 🔇 мут ${name(op.userId)} на ${op.minutes} мин${why(op)} — в личке мут только симулируется`);
  }
  let text = lines.join('\n');
  const missing = [...ids].filter((id) => id !== null && !names.has(id));
  if (missing.length) {
    text += `\n⚠️ В чате это не сработало бы: ${missing.map(name).join(', ')} ещё не писал(и) в чат.`;
  }
  return text.slice(0, 4000);
}

/** Кнопки плагина → inline_keyboard; callback_data с префиксом плагина (он получит только свои нажатия). */
function pluginMarkup(plugin, buttons) {
  return buttons ? {
    inline_keyboard: buttons.map((row) => row.map((b) => ({ text: b.text, callback_data: `p:${plugin.id}:${b.data}` }))),
  } : undefined;
}

const KEYED_ACTIONS = new Set(['editByKey', 'editButtonsByKey', 'deleteByKey']);

/**
 * ctx.editByKey / editButtonsByKey / deleteByKey: сообщение ищется по (плагин, чат события, ключ) —
 * только своё и только в этом чате. Нет такого ключа — ничего не делаем, автору строка в лог.
 */
async function applyKeyedAction(app, plugin, action, event, logs) {
  const { db, tg } = app;
  const chat_id = event.chat.id;
  const fn = `ctx.${action.type}()`;
  const row = await db.getKeyedMessage(plugin.id, chat_id, action.key);
  if (!row) {
    if (logs.length < LIMITS.maxLogLines) logs.push(`${fn}: в этом чате нет сообщения с ключом «${action.key}» — пропущено`);
    return;
  }
  const message_id = row.message_id;
  const markup = pluginMarkup(plugin, action.buttons) ?? { inline_keyboard: [] };
  try {
    switch (action.type) {
      case 'editByKey': {
        const parse_mode = action.html ? 'HTML' : undefined;
        if (row.kind === 'sticker') {
          throw new PluginError('bad_output', `${fn}: «${action.key}» — стикер, у него нет текста; меняй кнопки через ctx.editButtonsByKey()`);
        }
        if (row.kind === 'photo' || row.kind === 'animation') {
          if (action.text.length > LIMITS.maxCaptionLength) {
            throw new PluginError('bad_output', `${fn}: «${action.key}» — фото/GIF, подпись длиннее ${LIMITS.maxCaptionLength}`);
          }
          return await tg.call('editMessageCaption', { chat_id, message_id, caption: action.text, parse_mode, reply_markup: markup });
        }
        return await tg.call('editMessageText', {
          chat_id, message_id, text: action.text, parse_mode, reply_markup: markup, link_preview_options: { is_disabled: true },
        });
      }
      case 'editButtonsByKey':
        return await tg.call('editMessageReplyMarkup', { chat_id, message_id, reply_markup: markup });
      case 'deleteByKey':
        await db.deleteKeyedMessage(plugin.id, chat_id, action.key);
        return await tg.call('deleteMessage', { chat_id, message_id });
    }
  } catch (e) {
    // Сообщение уже удалили руками — ключ больше не нужен, это не ошибка плагина.
    if (e instanceof TelegramError && /message to (edit|delete) not found/i.test(e.description ?? '')) {
      await db.deleteKeyedMessage(plugin.id, chat_id, action.key);
      if (logs.length < LIMITS.maxLogLines) logs.push(`${fn}: сообщение «${action.key}» уже удалено в Telegram — ключ забыт`);
      return;
    }
    throw e;
  }
}

async function applyAction(tg, plugin, action, event, callbackQuery) {
  const markup = pluginMarkup(plugin, action.buttons);
  const parse_mode = action.html ? 'HTML' : undefined;
  // всегда чат события — плагин не может писать в другие чаты
  const chat_id = event.chat.id;
  const reply_parameters = action.replyTo
    ? { message_id: event.messageId, allow_sending_without_reply: true } : undefined;

  switch (action.type) {
    case 'reply':
      return tg.call('sendMessage', {
        chat_id,
        text: action.text,
        parse_mode,
        reply_markup: markup,
        reply_parameters,
        link_preview_options: { is_disabled: true },
      });
    // file — file_id или https-ссылка (проверено в sandbox.js); ссылку Telegram скачивает сам
    case 'photo':
      return tg.call('sendPhoto', {
        chat_id, photo: action.file, caption: action.caption || undefined,
        parse_mode: action.caption ? parse_mode : undefined, reply_markup: markup, reply_parameters,
      });
    case 'animation':
      return tg.call('sendAnimation', {
        chat_id, animation: action.file, caption: action.caption || undefined,
        parse_mode: action.caption ? parse_mode : undefined, reply_markup: markup, reply_parameters,
      });
    case 'sticker':
      return tg.call('sendSticker', { chat_id, sticker: action.file, reply_markup: markup, reply_parameters });
    case 'react':
      return tg.call('setMessageReaction', {
        chat_id,
        message_id: event.messageId, // только сообщение, вызвавшее событие
        reaction: [{ type: 'emoji', emoji: action.emoji }],
      });
    case 'edit':
      if (event.messageKind === 'photo' || event.messageKind === 'animation') {
        return tg.call('editMessageCaption', {
          chat_id, message_id: event.messageId, caption: action.text, parse_mode, reply_markup: markup ?? { inline_keyboard: [] },
        });
      }
      return tg.call('editMessageText', {
        chat_id,
        message_id: event.messageId, // только сообщение, на кнопку которого нажали
        text: action.text,
        parse_mode,
        reply_markup: markup ?? { inline_keyboard: [] },
        link_preview_options: { is_disabled: true },
      });
    case 'editButtons':
      return tg.call('editMessageReplyMarkup', {
        chat_id, message_id: event.messageId, reply_markup: markup ?? { inline_keyboard: [] },
      });
    case 'answer':
      return tg.call('answerCallbackQuery', {
        callback_query_id: callbackQuery.id, text: action.text || undefined, show_alert: action.alert,
      });
  }
}

async function safeAnswer(tg, id, text, alert = false) {
  try {
    await tg.call('answerCallbackQuery', { callback_query_id: id, text, show_alert: alert || undefined });
  } catch { /* устарело */ }
}

/** Ошибку плагина видит только автор: сразу (тест в личке) или в личку (не чаще раза в 10 минут). */
export async function reportPluginError(app, target, event, err) {
  const { tg, db } = app;
  const { plugin, version, isTest } = target;
  const where = isTest ? 'тест в личке' : `чат «${event.chat.title ?? event.chat.id}»`;
  const logs = err.logs?.length ? `\n\nЛоги:\n${err.logs.join('\n')}` : '';
  const text =
    `💥 <b>${escapeHtml(plugin.name)}</b> v${version.version} (${escapeHtml(where)}, ${event.type})\n` +
    `<pre>${escapeHtml(`[${err.kind}] ${err.message}${logs}`).slice(0, 3500)}</pre>`;
  if (isTest) {
    await tg.call('sendMessage', { chat_id: event.chat.id, text, parse_mode: 'HTML' });
  } else if (await db.claimErrorNotify(plugin.id)) {
    try {
      await tg.call('sendMessage', { chat_id: plugin.owner_id, text, parse_mode: 'HTML' });
    } catch { /* автор закрыл личку с ботом */ }
  }
}

/**
 * Обрабатывает «зависшие» метки: каждый такой запуск — страйк плагину.
 * После MAX_STRIKES плагин отключается, автор получает уведомление.
 */
export async function sweepStaleRuns(app) {
  const { db } = app;
  const stale = await db.takeStaleRuns();
  for (const { plugin_id } of stale) {
    const row = await db.addStrike(plugin_id);
    if (!row || row.disabled || row.strikes < MAX_STRIKES) continue;
    const plugin = await db.getPlugin(plugin_id);
    await disablePlugin(app, plugin_id, 'auto: превышен лимит CPU платформы', {
      by: 'auto',
      authorText: `⛔ Плагин «${plugin.name}» автоматически выключен: ${MAX_STRIKES} раза подряд его выполнение ` +
        `убила платформа (слишком тяжёлые вычисления). Исправь, загрузи новую версию и включи в /my.`,
    });
  }
}
