// Личка с ботом — кнопочный интерфейс.
//
// Внизу постоянная клавиатура (MENU), а всё остальное — «экраны»: функции, которые
// возвращают { text, buttons }. Навигация по inline-кнопкам перерисовывает одно и то же
// сообщение, а не плодит новые. Команды (/start, /my, …) остаются запасным входом.

import { extractManifest, PluginError, LIMITS } from './sandbox.js';
import { executePlugin, tickEvent } from './runtime.js';
import { displayName, escapeHtml } from './telegram.js';
import { findCommandConflict, syncCommands } from './registry.js';
import { isAdmin } from './access.js';
import { KIT_FILES } from './generated/kit.js';
import { profileText, topText, PROFILE_LEDGER_DM, ledgerSource } from './chat.js';
import { mskDay, mskDayStart, fmtMsk, ADMIN_REASON_PREFIX } from './economy.js';
import {
  disablePlugin, enablePlugin, deletePluginFully, emergencyDisableAll, emergencyRestore,
  REASON_ADMIN,
} from './lifecycle.js';

// ---------- постоянная клавиатура ----------

export const MENU = {
  my: '🧩 Мои плагины',
  all: '📋 Все плагины',
  make: '📦 Сделать плагин',
  help: '❓ Как это работает',
  profile: '👤 Профиль',
  admin: '⚙️ Админка',
};

function replyKeyboard(app, userId) {
  const rows = [[{ text: MENU.my }, { text: MENU.all }], [{ text: MENU.profile }, { text: MENU.make }], [{ text: MENU.help }]];
  if (isAdmin(app, userId)) rows[2].push({ text: MENU.admin });
  return { keyboard: rows, resize_keyboard: true, is_persistent: true, input_field_placeholder: 'Выбери в меню или пришли .js-файл' };
}

// ---------- отправка / перерисовка ----------

const send = (app, chatId, text, extra = {}) =>
  app.tg.call('sendMessage', {
    chat_id: chatId, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...extra,
  });

const inline = (buttons) => ({ inline_keyboard: buttons ?? [] });

/** Показать экран новым сообщением. */
async function show(app, chatId, view) {
  return send(app, chatId, view.text, { reply_markup: inline(view.buttons) });
}

/** Перерисовать сообщение с кнопкой. */
async function redraw(app, query, view) {
  try {
    await app.tg.call('editMessageText', {
      chat_id: query.message.chat.id, message_id: query.message.message_id,
      text: view.text, parse_mode: 'HTML', link_preview_options: { is_disabled: true },
      reply_markup: inline(view.buttons),
    });
  } catch (e) {
    if (!/not modified/i.test(e.description ?? '')) throw e;
  }
}

const back = (to, label = '⬅️ Назад') => [{ text: label, callback_data: `core:${to}` }];

/** 1 файл, 2 файла, 5 файлов. */
function plural(n, one, few, many) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

// ---------- экраны ----------

function homeView(app, userId) {
  const buttons = [
    [{ text: '📦 Сделать плагин', callback_data: 'core:kit' }],
    [{ text: '🧩 Мои плагины', callback_data: 'core:my' }, { text: '📋 Все плагины', callback_data: 'core:all' }],
    [{ text: '👤 Профиль', callback_data: 'core:profile' }],
  ];
  if (isAdmin(app, userId)) buttons.push([{ text: '⚙️ Админка', callback_data: 'core:adm' }]);
  return {
    text: `👋 <b>vizhu memes platform</b>

Бот, которого мы делаем сами: любой участник чата может добавить свой плагин — команду, игру, реакцию на сообщения.

Плагины работают в изолированной песочнице: они не могут сломать бота или чужие плагины.`,
    buttons,
  };
}

function helpView() {
  return {
    text: `❓ <b>Как это работает</b>

<b>Сделать плагин</b>
1. «📦 Сделать плагин» → «📥 Получить файлы» — пришлю набор для AI-агента (Claude Code, Cursor, Codex…).
2. Положи файлы в пустую папку и скажи агенту: «прочитай AGENTS.md и сделай плагин, который …».
3. Пришли мне готовый <code>.js</code>-файл сюда.
4. Плагин сразу заработает <b>только у тебя в личке</b> — потестируй.
5. «🚀 Выкатить» — и он появится в общем чате.

<b>Обновить</b> — пришли файл ещё раз. В чате останется старая версия, пока не выкатишь новую. Есть откат.

<b>Правила</b>
• Имя и команды плагина — твои, их никто не займёт.
• Плагин пишет только в чат, откуда пришло событие, не чаще 20 сообщений в минуту.
• Ошибки твоего плагина приходят только тебе.
• Слишком тяжёлый плагин выключается автоматически.`,
    buttons: [[{ text: '📦 Сделать плагин', callback_data: 'core:kit' }], back('home', '🏠 Меню')],
  };
}

function kitView() {
  return {
    text: `📦 <b>Сделать плагин</b>

1. Нажми «📥 Получить файлы» — пришлю ${KIT_FILES.length} ${plural(KIT_FILES.length, 'файл', 'файла', 'файлов')}.
2. Положи их в пустую папку, открой там своего агента и скажи:
<i>«Прочитай AGENTS.md и сделай плагин, который …»</i>
3. Готовый <code>.js</code>-файл просто перешли мне сюда.

В наборе есть рабочий пример (голосование) и тест-раннер — агент сам проверит плагин перед отправкой.`,
    buttons: [[{ text: '📥 Получить файлы', callback_data: 'core:kitfiles' }], back('home', '🏠 Меню')],
  };
}

async function profileView(app, user) {
  return {
    text: await profileText(app, user, { ledger: PROFILE_LEDGER_DM, self: true }),
    buttons: [[{ text: '🏆 Топ', callback_data: 'core:top' }, { text: '🏠 Меню', callback_data: 'core:home' }]],
  };
}

async function topView(app, userId) {
  return {
    text: await topText(app, userId),
    buttons: [[{ text: '👤 Профиль', callback_data: 'core:profile' }, { text: '🏠 Меню', callback_data: 'core:home' }]],
  };
}

function statusLine(p) {
  if (p.disabled) return `⛔ выключен${p.disabled_reason ? ` — ${escapeHtml(p.disabled_reason)}` : ''}`;
  if (!p.live_version) return '🧪 только тест в личке';
  return `🟢 в чате v${p.live_version}` + (p.latest_version !== p.live_version ? ` · тест v${p.latest_version}` : '');
}

async function myListView(app, userId) {
  const own = await app.db.listOwnPlugins(userId);
  if (!own.length) {
    return {
      text: '🧩 <b>Мои плагины</b>\n\nПока пусто. Сделай первый — это быстро.',
      buttons: [[{ text: '📦 Сделать плагин', callback_data: 'core:kit' }], back('home', '🏠 Меню')],
    };
  }
  return {
    text: `🧩 <b>Мои плагины</b>\n\n${own.map((p) => `<b>${escapeHtml(p.name)}</b> — ${statusLine(p)}`).join('\n')}`,
    buttons: [
      ...own.map((p) => [{ text: `${p.disabled ? '⛔' : p.live_version ? '🟢' : '🧪'} ${p.name}`, callback_data: `core:my:${p.id}` }]),
      back('home', '🏠 Меню'),
    ],
  };
}

async function myCardView(app, plugin) {
  const p = plugin;
  const ver = await app.db.getVersion(p.id, p.latest_version);
  const m = ver?.manifest;
  const cmds = m ? Object.entries(m.commands).map(([c, d]) => `/${c} — ${escapeHtml(d)}`).join('\n') : '';
  const text = `🧩 <b>${escapeHtml(p.name)}</b>\n${statusLine(p)}\n\n` +
    (m ? `${escapeHtml(m.description)}\n` : '') +
    (cmds ? `\n${cmds}\n` : '') +
    (m?.listen ? '\n👂 читает обычные сообщения чата\n' : '') +
    (m?.handlers?.includes('onTick') ? '\n⏱ работает по таймеру (onTick не чаще раза в 10 минут)\n' : '') +
    `\n<i>Загружено версий: ${p.latest_version}. Новая версия — просто пришли файл ещё раз.</i>`;

  const buttons = [];
  if (!p.disabled && p.latest_version !== p.live_version) {
    buttons.push([{ text: `🚀 Выкатить v${p.latest_version} в чат`, callback_data: `core:pub:${p.id}:${p.latest_version}` }]);
  }
  if (!p.disabled && m?.handlers?.includes('onTick')) {
    buttons.push([{ text: `⏱ Тик (тест v${p.latest_version})`, callback_data: `core:tick:${p.id}` }]);
  }
  const row = [];
  if (p.live_version && p.live_version > 1) row.push({ text: '↩️ Откатить', callback_data: `core:rb:${p.id}` });
  row.push(p.disabled
    ? { text: '▶️ Включить', callback_data: `core:on:${p.id}` }
    : { text: '⏸ Выключить', callback_data: `core:off:${p.id}` });
  row.push({ text: '🗑 Удалить', callback_data: `core:del:${p.id}` });
  buttons.push(row);
  buttons.push(back('my', '⬅️ Мои плагины'));
  return { text, buttons };
}

async function allListView(app) {
  const live = await app.db.listLive();
  if (!live.length) {
    return {
      text: '📋 <b>Все плагины</b>\n\nВ чате пока нет ни одного плагина. Стань первым!',
      buttons: [[{ text: '📦 Сделать плагин', callback_data: 'core:kit' }], back('home', '🏠 Меню')],
    };
  }
  return {
    text: `📋 <b>Все плагины</b> (${live.length})\n\n` +
      live.map((p) => `<b>${escapeHtml(p.name)}</b>${p.manifest.listen ? ' 👂' : ''} — ${escapeHtml(p.manifest.description)}`).join('\n'),
    buttons: [
      ...live.map((p) => [{ text: `🧩 ${p.name}`, callback_data: `core:info:${p.id}` }]),
      back('home', '🏠 Меню'),
    ],
  };
}

async function infoView(app, plugin) {
  const ver = plugin.live_version && await app.db.getVersion(plugin.id, plugin.live_version);
  if (!ver || plugin.disabled) return { text: 'Плагин сейчас недоступен.', buttons: [back('all')] };
  const m = ver.manifest;
  const cmds = Object.entries(m.commands).map(([c, d]) => `/${c} — ${escapeHtml(d)}`).join('\n');
  return {
    text: `🧩 <b>${escapeHtml(plugin.name)}</b>\n${escapeHtml(m.description)}\n\n` +
      (cmds ? `${cmds}\n\n` : '') +
      (m.listen ? '👂 Читает обычные сообщения чата и может на них реагировать.\n\n' : '') +
      (m.handlers?.includes('onTick') ? '⏱ Срабатывает по таймеру.\n\n' : '') +
      `<i>Автор: ${escapeHtml(plugin.owner_name)} · v${plugin.live_version}</i>`,
    buttons: [back('all', '⬅️ Все плагины')],
  };
}

async function adminView(app) {
  const all = await app.db.listPlugins();
  const chats = await app.db.listAllowedChats();
  return {
    text: `⚙️ <b>Админка</b>\n\nЧатов: ${chats.length} · плагинов: ${all.length}\n` +
      'Выбери плагин, чтобы выключить или включить его.',
    buttons: [
      ...all.map((p) => [{ text: `${p.disabled ? '⛔' : p.live_version ? '🟢' : '🧪'} ${p.name} · ${p.owner_name}`.slice(0, 64), callback_data: `core:adm:${p.id}` }]),
      [{ text: '💰 Экономика', callback_data: 'core:eco' }, { text: '💬 Разрешённые чаты', callback_data: 'core:chats' }],
      [{ text: '🚨 Выключить ВСЕ плагины', callback_data: 'core:panic' }],
      [{ text: '♻️ Включить обратно выключенные аварийно', callback_data: 'core:unpanic' }],
      back('home', '🏠 Меню'),
    ],
  };
}

async function adminCardView(app, p) {
  // Админ может выключить плагин в любом состоянии: черновик, выключенный автором или голосованием
  // (тогда причина меняется на админскую — автор уже не включит сам).
  const row = [];
  if (p.disabled) row.push({ text: '▶️ Включить', callback_data: `core:admon:${p.id}` });
  if (!p.disabled || !p.disabled_reason?.startsWith('админ')) {
    row.push({ text: '⛔ Выключить (админ)', callback_data: `core:admoff:${p.id}` });
  }
  const day = mskDay();
  const s = await app.db.pluginEconStats(p.id, p.owner_id, mskDayStart(day), mskDayStart(day - 6));
  const top = s.top.length
    ? s.top.map((r, i) => `${i + 1}. ${escapeHtml(r.name || String(r.user_id))}${r.user_id === p.owner_id ? ' (автор)' : ''} — ${r.total}`).join('\n')
    : 'пока никому';
  const text = `⚙️ <b>${escapeHtml(p.name)}</b>\nАвтор: ${escapeHtml(p.owner_name)} (<code>${p.owner_id}</code>)\n${statusLine(p)}` +
    (p.econ_frozen ? '\n🧊 <b>Экономика заморожена</b> — вызовы с монетами и ачивками не применяются' : '') +
    `\n\n💰 <b>Начислено плагином</b> (reward)\nсегодня: ${s.today} · 7 дней: ${s.week} · всего: ${s.total}` +
    `\nавтору: ${s.author}${s.reversed ? ` · уже откачено: ${s.reversed}` : ''}` +
    `\n\n🏅 <b>Топ получателей</b>\n${top}`;
  return {
    text,
    buttons: [
      row,
      [p.econ_frozen
        ? { text: '♨️ Разморозить экономику', callback_data: `core:admeuf:${p.id}` }
        : { text: '🧊 Заморозить экономику плагина', callback_data: `core:admefz:${p.id}` }],
      [{ text: '↩️ Откатить начисления: 24ч', callback_data: `core:admcb:${p.id}:24` },
        { text: '↩️ … за всё время', callback_data: `core:admcb:${p.id}:all` }],
      back('adm', '⬅️ Админка'),
    ],
  };
}

// ---------- админ: экономика ----------

export const ECO_PAGE = 10;        // кошельков на странице
export const ECO_CARD_LEDGER = 20; // операций в карточке человека
const ECO_STEPS = [50, 100, -50, -100];

const signed = (n) => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0');
const clip = (s, n) => (s.length <= n ? s : `${s.slice(0, n - 1)}…`);

/** «💰 Экономика»: сводка и кошельки по балансу, по ECO_PAGE на странице. */
async function ecoView(app, page = 0) {
  const sum = await app.db.economySummary();
  const pages = Math.max(1, Math.ceil(sum.wallets / ECO_PAGE));
  const p = Math.min(Math.max(0, page), pages - 1);
  const list = await app.db.listWallets(p * ECO_PAGE, ECO_PAGE);
  const lines = list.map((w, i) =>
    `${p * ECO_PAGE + i + 1}. ${escapeHtml(w.name || String(w.user_id))} — ${w.balance} 💰${w.frozen ? ' 🧊' : ''}`);
  const nav = [];
  if (p > 0) nav.push({ text: '◀️', callback_data: `core:eco:${p - 1}` });
  if (p < pages - 1) nav.push({ text: '▶️', callback_data: `core:eco:${p + 1}` });
  return {
    text: `💰 <b>Экономика</b>\n\nКошельков: ${sum.wallets} · монет у людей: ${sum.coins} · заморожено: ${sum.frozen}\n` +
      (pages > 1 ? `Стр. ${p + 1}/${pages}\n` : '') +
      (lines.length ? `\n${lines.join('\n')}` : '\nКошельков пока нет.') +
      '\n\n<i>Точная сумма: /coins id ±N причина. Статистика плагина — в его карточке в админке.</i>',
    buttons: [
      ...list.map((w) => [{
        text: `${w.frozen ? '🧊 ' : ''}${w.name || w.user_id} · ${w.balance} 💰`.slice(0, 64),
        callback_data: `core:ecu:${w.user_id}:${p}`,
      }]),
      ...(nav.length ? [nav] : []),
      back('adm', '⬅️ Админка'),
    ],
  };
}

/** Карточка человека для админа: баланс, заморозка, доходы за 7 дней по источникам, последние операции. */
async function walletCardView(app, userId, page = 0) {
  const w = await app.db.getWallet(userId);
  if (!w) return { text: `Кошелька <code>${userId}</code> нет.`, buttons: [back(`eco:${page}`)] };
  const day = mskDay();
  const income = await app.db.incomeBySource(userId, mskDayStart(day - 6));
  const ops = await app.db.recentLedger(userId, ECO_CARD_LEDGER);
  const lines = [
    `👤 <b>${escapeHtml(w.name || String(w.user_id))}</b> · <code>${w.user_id}</code>`,
    `💰 ${w.balance}${w.frozen ? ' · 🧊 <b>кошелёк заморожен</b>' : ''}`,
    '',
    '📥 <b>Доходы за 7 дней</b>',
    ...(income.length
      ? income.map((r) => `${escapeHtml(ledgerSource(r))} — ${r.total}`)
      : ['нет']),
    '',
    `📜 <b>Последние операции</b> (${ops.length})`,
    ...ops.map((op) => `<code>${signed(op.delta)}</code> · ${escapeHtml(ledgerSource(op))}` +
      `${op.reason ? ` · ${escapeHtml(clip(op.reason, 60))}` : ''} · ${fmtMsk(op.created_at)}`),
  ];
  return {
    text: lines.join('\n').slice(0, 4000),
    buttons: [
      ECO_STEPS.map((d) => ({ text: signed(d), callback_data: `core:ecadj:${w.user_id}:${d}:${page}` })),
      [w.frozen
        ? { text: '♨️ Разморозить кошелёк', callback_data: `core:ecuf:${w.user_id}:${page}` }
        : { text: '🧊 Заморозить кошелёк', callback_data: `core:ecfz:${w.user_id}:${page}` }],
      back(`eco:${page}`, '⬅️ Экономика'),
    ],
  };
}

/**
 * Корректировка админом. Баланс не уходит ниже нуля — ответ сообщает фактическое изменение.
 * @returns {Promise<string|null>} текст результата; null — кошелька нет
 */
async function adminAdjust(app, userId, delta, reason) {
  const full = clip(`${ADMIN_REASON_PREFIX}${reason?.trim() || 'корректировка'}`, 100);
  const r = await app.db.adminAdjust(userId, delta, full);
  if (!r) return null;
  if (r.delta === delta) return `${signed(r.delta)} → баланс ${r.balance} 💰`;
  return `Списано только ${-r.delta} (ниже нуля нельзя) → баланс ${r.balance} 💰`;
}

/** Окно отката: '24' — последние сутки, 'all' — всё время. */
const clawbackSince = (w) => (w === 'all' ? 0 : Math.floor(Date.now() / 1000) - 86400);
const clawbackLabel = (w) => (w === 'all' ? 'за всё время' : 'за 24 ч');

async function clawbackConfirmView(app, p, w) {
  const rows = await app.db.clawbackPreview(p.id, clawbackSince(w));
  if (!rows.length) return null;
  const total = rows.reduce((s, r) => s + r.total, 0);
  const can = rows.reduce((s, r) => s + r.can, 0);
  const list = rows.slice(0, 10).map((r) =>
    `• ${escapeHtml(r.name || String(r.user_id))}: начислено ${r.total}, спишется ${r.can}`).join('\n');
  return {
    text: `↩️ <b>Откатить начисления «${escapeHtml(p.name)}» ${clawbackLabel(w)}?</b>\n\n` +
      `Получателей: ${rows.length} · начислено: ${total} · спишется: ${can}` +
      (total > can ? ` · не хватит (уже потрачено): ${total - can}` : '') +
      `\n\n${list}${rows.length > 10 ? '\n…' : ''}\n\n<i>Переводы между людьми и списания не трогаются. Повторный откат тех же начислений ничего не спишет.</i>`,
    buttons: [[
      { text: '✅ Да, откатить', callback_data: `core:admcbok:${p.id}:${w}` },
      { text: 'Отмена', callback_data: `core:adm:${p.id}` },
    ]],
  };
}

async function dmQuiet(app, userId, text) {
  try { await app.tg.call('sendMessage', { chat_id: userId, text }); } catch { /* закрыл личку */ }
}

async function panicConfirmView(app) {
  const n = (await app.db.listPlugins()).filter((p) => !p.disabled).length;
  return {
    text: `🚨 <b>Аварийное выключение</b>\n\nВыключить все включённые плагины (${n})? ` +
      'Авторы не смогут включить их сами — только ты, кнопкой «♻️ Включить обратно».',
    buttons: [
      [{ text: '🚨 Да, выключить всё', callback_data: 'core:panicok' }, { text: 'Отмена', callback_data: 'core:adm' }],
    ],
  };
}

async function chatsView(app) {
  const chats = await app.db.listAllowedChats();
  return {
    text: chats.length
      ? `💬 <b>Разрешённые чаты</b>\n\n${chats.map((c) => `• ${escapeHtml(c.title ?? '(без названия)')} — <code>${c.chat_id}</code>`).join('\n')}\n\n` +
        '<i>Новый чат разрешается сам, когда бота добавляешь ты.</i>'
      : 'Разрешённых чатов нет. Добавь бота в группу — она разрешится автоматически.',
    buttons: [back('adm', '⬅️ Админка')],
  };
}

// ---------- входы: команды, кнопки клавиатуры, inline-кнопки ----------

const ADMIN_ACTIONS = ['adm', 'admon', 'admoff', 'chats', 'panic', 'panicok', 'unpanic', 'admefz', 'admeuf', 'admcb', 'admcbok'];
const ECO_ACTIONS = ['eco', 'ecu', 'ecadj', 'ecfz', 'ecuf'];

/**
 * Кнопки экрана «💰 Экономика» (только админ — проверено выше):
 *   core:eco[:<page>] · core:ecu:<userId>:<page> · core:ecadj:<userId>:<±N>:<page>
 *   core:ecfz:<userId>:<page> · core:ecuf:<userId>:<page>
 */
async function handleEcoCallback(app, query, answer, action, idStr, verStr, extra) {
  if (action === 'eco') { await answer(); return redraw(app, query, await ecoView(app, Number(idStr) || 0)); }
  const uid = Number(idStr);
  if (!Number.isSafeInteger(uid)) return answer();
  const page = Number(action === 'ecadj' ? extra : verStr) || 0;
  if (action === 'ecadj') {
    const delta = Number(verStr);
    if (!Number.isSafeInteger(delta) || delta === 0) return answer();
    const res = await adminAdjust(app, uid, delta);
    if (res === null) return answer('Кошелька нет', true);
    await answer(res);
  } else if (action === 'ecfz' || action === 'ecuf') {
    const freeze = action === 'ecfz';
    if (!(await app.db.getWallet(uid))) return answer('Кошелька нет', true);
    await app.db.setWalletFrozen(uid, freeze);
    await answer(freeze ? '🧊 Кошелёк заморожен' : '♨️ Кошелёк разморожен');
  } else {
    await answer();
  }
  return redraw(app, query, await walletCardView(app, uid, page));
}

const COINS_USAGE = 'Использование:\n<code>/coins id</code> — карточка человека\n' +
  '<code>/coins id ±N [причина]</code> — начислить/списать (ниже нуля баланс не уйдёт)';

/** /coins в личке админа. */
async function coinsCommand(app, message, cmd) {
  const chatId = message.chat.id;
  if (!isAdmin(app, message.from.id)) return send(app, chatId, 'Только для админа.');
  const m = /^(-?\d{1,15})(?:\s+([+\-−]?\d{1,7}))?(?:\s+([\s\S]+))?$/.exec(cmd.args.trim());
  if (!m || (!m[2] && m[3])) return send(app, chatId, COINS_USAGE);
  const uid = Number(m[1]);
  if (!m[2]) return show(app, chatId, await walletCardView(app, uid));
  const delta = Number(m[2].replace('−', '-'));
  if (!Number.isSafeInteger(delta) || delta === 0) return send(app, chatId, COINS_USAGE);
  const res = await adminAdjust(app, uid, delta, m[3]);
  if (res === null) return send(app, chatId, `Кошелька <code>${uid}</code> нет — человек ещё не писал в чат.`);
  const name = (await app.db.getWallet(uid)).name || String(uid);
  return send(app, chatId, `💰 ${escapeHtml(name)} (<code>${uid}</code>): ${escapeHtml(res)}`);
}

export async function handlePrivateCore(app, message, cmd) {
  const chatId = message.chat.id;
  const userId = message.from.id;
  switch (cmd.command) {
    case 'start':
    case 'help':
      // Сначала ставим клавиатуру, затем показываем меню.
      await send(app, chatId, 'Меню внизу 👇', { reply_markup: replyKeyboard(app, userId) });
      return show(app, chatId, homeView(app, userId));
    case 'kit':
      return sendKit(app, chatId);
    case 'my':
      return show(app, chatId, await myListView(app, userId));
    case 'plugins':
      return show(app, chatId, await allListView(app));
    case 'whoami':
      return send(app, chatId, `Твой Telegram ID: <code>${userId}</code>`);
    case 'profile':
      return show(app, chatId, await profileView(app, message.from));
    case 'top':
      return show(app, chatId, await topView(app, userId));
    case 'menu':
      return send(app, chatId, '🧩 /menu — это кнопки плагинов для группы. Здесь всё в меню внизу 👇');
    case 'give':
      return send(app, chatId, 'Переводы — в группе: ответь на сообщение человека и напиши <code>/give 15</code>.');
    case 'vote_off':
      return send(app, chatId, 'Голосование за отключение плагина — в группе: <code>/vote_off имя_плагина</code>.');
    case 'kill':
    case 'revive':
      return adminToggleByCommand(app, message, cmd);
    case 'coins':
      return coinsCommand(app, message, cmd);
    case 'chats':
      if (!isAdmin(app, userId)) return send(app, chatId, 'Только для админа.');
      return show(app, chatId, await chatsView(app));
    case 'allowchat':
      return send(app, chatId, 'Эту команду админ пишет <b>в группе</b>, которую нужно разрешить.');
  }
}

/** Нажата кнопка постоянной клавиатуры. @returns {boolean} обработано ли */
export async function handleMenuText(app, message) {
  const chatId = message.chat.id;
  const userId = message.from.id;
  switch (message.text) {
    case MENU.my: await show(app, chatId, await myListView(app, userId)); return true;
    case MENU.all: await show(app, chatId, await allListView(app)); return true;
    case MENU.make: await show(app, chatId, kitView()); return true;
    case MENU.help: await show(app, chatId, helpView()); return true;
    case MENU.profile: await show(app, chatId, await profileView(app, message.from)); return true;
    case MENU.admin:
      if (!isAdmin(app, userId)) return false;
      await show(app, chatId, await adminView(app));
      return true;
  }
  return false;
}

export async function handleCoreCallback(app, query, updateId) {
  const [, action, idStr, verStr, extra] = query.data.split(':');
  const userId = query.from.id;
  const answer = (text, alert = false) =>
    app.tg.call('answerCallbackQuery', { callback_query_id: query.id, text, show_alert: alert });

  if (query.message?.chat.type !== 'private') return answer('Это делается в личке с ботом');

  // --- навигация ---
  switch (action) {
    case 'home': await answer(); return redraw(app, query, homeView(app, userId));
    case 'help': await answer(); return redraw(app, query, helpView());
    case 'kit': await answer(); return redraw(app, query, kitView());
    case 'kitfiles': await answer('Отправляю…'); return sendKit(app, query.message.chat.id);
    case 'my':
      await answer();
      if (!idStr) return redraw(app, query, await myListView(app, userId));
      break; // core:my:<id> — карточка, ниже
    case 'all': await answer(); return redraw(app, query, await allListView(app));
    case 'profile': await answer(); return redraw(app, query, await profileView(app, query.from));
    case 'top': await answer(); return redraw(app, query, await topView(app, userId));
    case 'info': {
      const p = await app.db.getPlugin(Number(idStr));
      await answer();
      return redraw(app, query, p ? await infoView(app, p) : { text: 'Плагин удалён.', buttons: [back('all')] });
    }
  }

  // --- админка ---
  if (ECO_ACTIONS.includes(action)) {
    if (!isAdmin(app, userId)) return answer('Только для админа', true);
    return handleEcoCallback(app, query, answer, action, idStr, verStr, extra);
  }
  if (ADMIN_ACTIONS.includes(action)) {
    if (!isAdmin(app, userId)) return answer('Только для админа', true);
    if (action === 'chats') { await answer(); return redraw(app, query, await chatsView(app)); }
    if (action === 'panic') { await answer(); return redraw(app, query, await panicConfirmView(app)); }
    if (action === 'panicok' || action === 'unpanic') {
      const names = action === 'panicok' ? await emergencyDisableAll(app) : await emergencyRestore(app);
      await answer(names.length
        ? (action === 'panicok' ? `🚨 Выключено: ${names.length}` : `♻️ Включено: ${names.length}`)
        : 'Нечего делать — таких плагинов нет');
      return redraw(app, query, await adminView(app));
    }
    if (action === 'adm' && !idStr) { await answer(); return redraw(app, query, await adminView(app)); }
    const p = await app.db.getPlugin(Number(idStr));
    if (!p) return answer('Плагин не найден');
    if (action === 'admoff' || action === 'admon') {
      await adminSetDisabled(app, p, action === 'admoff');
      await answer(action === 'admoff' ? '⛔ Выключен' : '▶️ Включён');
    } else if (action === 'admefz' || action === 'admeuf') {
      const freeze = action === 'admefz';
      if (await app.db.setPluginEconFrozen(p.id, freeze)) {
        await dmQuiet(app, p.owner_id, freeze
          ? `🧊 Админ заморозил экономику твоего плагина «${p.name}»: пока заморозка не снята, вызовы с монетами и ачивками не применяются (целиком). Остальное работает.`
          : `♨️ Админ разморозил экономику твоего плагина «${p.name}».`);
      }
      await answer(freeze ? '🧊 Экономика плагина заморожена' : '♨️ Экономика плагина разморожена');
    } else if (action === 'admcb') {
      const w = verStr === 'all' ? 'all' : '24';
      const view = await clawbackConfirmView(app, p, w);
      if (!view) return answer(`Нечего откатывать ${clawbackLabel(w)}`, true);
      await answer();
      return redraw(app, query, view);
    } else if (action === 'admcbok') {
      const w = verStr === 'all' ? 'all' : '24';
      const r = await app.db.clawbackPlugin(p.id, clawbackSince(w), `${ADMIN_REASON_PREFIX}откат начислений плагина ${p.name}`);
      if (r.conflict) return answer('Начисления изменились во время отката — ничего не списано, попробуй ещё раз', true);
      if (!r.rows) return answer(`Нечего откатывать ${clawbackLabel(w)} — всё уже откачено`, true);
      await answer(`↩️ Списано ${r.clawed} 💰`);
      return redraw(app, query, {
        text: `↩️ <b>Откат начислений «${escapeHtml(p.name)}» ${clawbackLabel(w)}</b>\n\n` +
          `Получателей: ${r.users} (строк начислений: ${r.rows}, всего ${r.total} 💰)\n` +
          `Списано: ${r.clawed} 💰 у ${r.hit} чел.\n` +
          `Не удалось списать (уже потрачено): ${r.short} 💰`,
        buttons: [back(`adm:${p.id}`, '⬅️ К плагину')],
      });
    } else {
      await answer();
    }
    return redraw(app, query, await adminCardView(app, await app.db.getPlugin(p.id)));
  }

  // --- действия автора с плагином ---
  const plugin = await app.db.getPlugin(Number(idStr));
  if (!plugin) return answer('Плагин не найден');
  if (plugin.owner_id !== userId) return answer('Это не твой плагин', true);

  const showCard = async (note) => {
    if (note) await answer(note);
    return redraw(app, query, await myCardView(app, await app.db.getPlugin(plugin.id)));
  };

  switch (action) {
    case 'my':
      return showCard();
    case 'pub': {
      const version = Number(verStr) || plugin.latest_version;
      const ver = await app.db.getVersion(plugin.id, version);
      if (!ver) return answer('Версия не найдена', true);
      if (plugin.disabled) return answer('Плагин выключен — сначала включи его', true);
      const conflict = await findCommandConflict(app.db, ver.manifest, plugin.name);
      if (conflict) return answer(conflict, true);
      await app.db.setLiveVersion(plugin.id, version);
      await syncCommands(app.tg, app.db);
      return showCard(`🚀 v${version} в чате!`);
    }
    case 'rb': {
      for (let v = plugin.live_version - 1; v >= 1; v--) {
        if (await app.db.getVersion(plugin.id, v)) {
          await app.db.setLiveVersion(plugin.id, v);
          await syncCommands(app.tg, app.db);
          return showCard(`↩️ В чате теперь v${v}`);
        }
      }
      return answer('Нет более старой версии', true);
    }
    case 'off':
      if (plugin.disabled) return showCard('Уже выключен');
      await disablePlugin(app, plugin.id, 'выключен автором', { by: 'author' });
      return showCard('⏸ Выключен');
    case 'on': {
      if (!plugin.disabled) return showCard('Уже включён');
      if (plugin.disabled_reason?.startsWith('админ')) return answer('Плагин выключил админ', true);
      const until = plugin.reenable_after ?? 0;
      if (until > Math.floor(Date.now() / 1000)) {
        const h = Math.max(1, Math.ceil((until - Date.now() / 1000) / 3600));
        return answer(`Чат проголосовал за отключение. Можно будет включить через ${h} ч`, true);
      }
      await enablePlugin(app, plugin.id, { by: 'author' });
      return showCard('▶️ Включён');
    }
    case 'del':
      await answer();
      return redraw(app, query, {
        text: `🗑 Удалить <b>${escapeHtml(plugin.name)}</b> со всеми версиями и данными? Это необратимо.`,
        buttons: [[{ text: '🗑 Да, удалить', callback_data: `core:delok:${plugin.id}` },
                   { text: 'Отмена', callback_data: `core:my:${plugin.id}` }]],
      });
    case 'tick': {
      // Тест onTick: последняя версия, один раз, в личке автора (экономика — симуляция).
      if (plugin.disabled) return answer('Плагин выключен — сначала включи его', true);
      const ver = await app.db.getVersion(plugin.id, plugin.latest_version);
      if (!ver?.manifest.handlers?.includes('onTick')) return answer('В этой версии нет onTick', true);
      await answer('⏱ Тик…');
      const chat = query.message.chat;
      return executePlugin(app, { plugin, version: ver, isTest: true }, 'onTick',
        tickEvent({ id: chat.id, type: 'private', title: null }, Math.floor(Date.now() / 1000)), { updateId });
    }
    case 'delok':
      await deletePluginFully(app, plugin.id);
      await answer('Удалён');
      return redraw(app, query, await myListView(app, userId));
    default:
      return answer();
  }
}

// ---------- стартовый набор ----------

async function sendKit(app, chatId) {
  const files = {};
  const media = KIT_FILES.map((f, i) => {
    files[`f${i}`] = f;
    return { type: 'document', media: `attach://f${i}` };
  });
  media[media.length - 1].caption =
    'Положи файлы в пустую папку и скажи агенту: «прочитай AGENTS.md и сделай плагин, который …». ' +
    'Готовый .js перешли мне сюда.';
  await app.tg.callMultipart('sendMediaGroup', { chat_id: String(chatId), media }, files);
}

// ---------- загрузка плагина ----------

export async function handleUpload(app, message) {
  const chatId = message.chat.id;
  const doc = message.document;
  const user = message.from;

  if (!doc.file_name?.endsWith('.js')) {
    return send(app, chatId, 'Пришли плагин одним файлом с расширением <code>.js</code>.');
  }
  if (doc.file_size > LIMITS.maxCodeBytes) {
    return send(app, chatId, `Файл больше ${LIMITS.maxCodeBytes / 1024} КБ — это слишком много для плагина.`);
  }

  const code = await app.tg.downloadFile(doc.file_id);
  let manifest;
  try {
    manifest = extractManifest(app.QuickJS, code);
  } catch (e) {
    if (!(e instanceof PluginError)) throw e;
    return send(app, chatId, `❌ Плагин не прошёл проверку:\n<pre>${escapeHtml(e.message)}</pre>\n\nПокажи эту ошибку своему агенту.`);
  }

  const existing = await app.db.getPluginByName(manifest.name);
  if (existing && existing.owner_id !== user.id) {
    return send(app, chatId,
      `❌ Имя «${escapeHtml(manifest.name)}» уже занято (автор: ${escapeHtml(existing.owner_name)}). Выбери другое <code>plugin.name</code>.`);
  }
  const conflict = await findCommandConflict(app.db, manifest, manifest.name);
  if (conflict) return send(app, chatId, `❌ ${escapeHtml(conflict)}`);

  const ownerName = displayName(user);
  let plugin, version;
  if (existing) {
    version = await app.db.addVersion(existing, { code, manifest, ownerName });
    plugin = await app.db.getPlugin(existing.id);
  } else {
    await app.db.createPlugin({ name: manifest.name, ownerId: user.id, ownerName, code, manifest });
    plugin = await app.db.getPluginByName(manifest.name);
    version = 1;
  }

  const cmds = Object.keys(manifest.commands).map((c) => `/${c}`).join(' ');
  const how = [
    cmds && `команды: ${cmds}`,
    manifest.listen && 'реагирует на обычные сообщения',
    manifest.handlers.includes('onTick') && 'таймер — кнопка «⏱ Тик (тест)» в карточке плагина',
  ].filter(Boolean).join(', ');
  return send(app, chatId,
    `✅ <b>${escapeHtml(manifest.name)}</b> v${version} загружен.\n\n` +
    `Он уже работает <b>у тебя в личке</b> — попробуй (${escapeHtml(how)}).` +
    (plugin.disabled ? '\n\n⚠️ Плагин сейчас выключен — включи его в карточке.' : '') +
    '\n\nКогда всё ок — выкатывай в чат.',
    { reply_markup: inline([
      ...(plugin.disabled ? [] : [[{ text: `🚀 Выкатить v${version} в чат`, callback_data: `core:pub:${plugin.id}:${version}` }]]),
      [{ text: '🧩 Открыть плагин', callback_data: `core:my:${plugin.id}` }],
    ]) });
}

// ---------- file_id для медиа в плагинах ----------

/** Медиа, на которое в личке отвечаем его file_id (.js-документы сюда не доходят — это загрузка плагина). */
export function isMediaMessage(message) {
  return !!(message.photo?.length || message.animation || message.sticker || message.video || message.document);
}

/**
 * Автор прислал картинку/GIF/стикер/видео/документ — отвечаем file_id и готовым кодом.
 * file_id привязан к боту, поэтому годится плагину в ctx.sendPhoto() и т.п.
 */
export async function handleFileId(app, message) {
  let fileId;
  let snippet = null;
  let note = '';
  if (message.animation) { // у GIF есть и поле document — проверяем раньше
    fileId = message.animation.file_id;
    snippet = `ctx.sendAnimation('${fileId}')`;
  } else if (message.sticker) {
    fileId = message.sticker.file_id;
    snippet = `ctx.sendSticker('${fileId}')`;
  } else if (message.photo?.length) {
    fileId = message.photo.at(-1).file_id; // самый большой размер
    snippet = `ctx.sendPhoto('${fileId}')`;
  } else if (message.video) {
    fileId = message.video.file_id;
    note = '\n\n⚠️ Видео плагины пока отправлять не умеют — только фото, GIF и стикеры.';
  } else {
    fileId = message.document.file_id;
    note = '\n\n⚠️ Это документ: плагин отправляет только фото, GIF и стикеры — пришли картинку как фото (со сжатием). ' +
      'Если это был плагин — нужен файл с расширением <code>.js</code>.';
  }
  return send(app, message.chat.id,
    `📎 file_id для плагина:\n<code>${escapeHtml(fileId)}</code>` +
    (snippet ? `\nВ плагине: <code>${escapeHtml(snippet)}</code>` : '') + note);
}

// ---------- список для группы ----------

export async function pluginsListText(app) {
  const live = await app.db.listLive();
  if (!live.length) {
    return { text: 'Плагинов пока нет. Напиши мне в личку — расскажу, как добавить свой.' };
  }
  const lines = live.map((p) => {
    const cmds = Object.entries(p.manifest.commands).map(([c, d]) => `  /${c} — ${escapeHtml(d)}`).join('\n');
    return `🧩 <b>${escapeHtml(p.name)}</b>${p.manifest.listen ? ' 👂' : ''} — ${escapeHtml(p.manifest.description)}\n` +
      `<i>автор: ${escapeHtml(p.owner_name)}</i>${cmds ? '\n' + cmds : ''}`;
  });
  return {
    text: `<b>Плагины</b> (${live.length})\n\n${lines.join('\n\n')}\n\n👂 — читает обычные сообщения чата.\nСвой плагин: напиши мне в личку`,
    parse_mode: 'HTML',
  };
}

// ---------- админ ----------

async function adminSetDisabled(app, plugin, off) {
  if (off) await disablePlugin(app, plugin.id, REASON_ADMIN, { by: 'admin' });
  else await enablePlugin(app, plugin.id, { by: 'admin' });
}

async function adminToggleByCommand(app, message, cmd) {
  const chatId = message.chat.id;
  if (!isAdmin(app, message.from.id)) return send(app, chatId, 'Эта команда только для админа платформы.');
  const plugin = await app.db.getPluginByName(cmd.args.trim());
  if (!plugin) return send(app, chatId, `Использование: /${cmd.command} имя_плагина`);
  const off = cmd.command === 'kill';
  await adminSetDisabled(app, plugin, off);
  return send(app, chatId, off ? `⛔ «${escapeHtml(plugin.name)}» выключен.` : `▶️ «${escapeHtml(plugin.name)}» включён.`);
}

