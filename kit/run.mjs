#!/usr/bin/env node
// Локальный запуск плагина в ТОЙ ЖЕ песочнице, что и в боте (проверки действий, HTML, кнопок — те же).
//
//   node run.mjs plugin.js "/vote Пицца или суши?"     — команда
//   node run.mjs plugin.js "привет всем"                — обычное сообщение (onMessage)
//   node run.mjs plugin.js --callback "up:1"            — нажатие кнопки
//   node run.mjs plugin.js --manifest                   — проверить манифест
//   node run.mjs plugin.js --cmd "vote Пицца?"          — команда без «/» (для Git Bash)
//   node run.mjs plugin.js --tick                       — таймер (onTick)
//
// Опции: --from <id>  (кто пишет/нажимает, по умолчанию 1)
//        --chat <id>  (чат, по умолчанию -100 — «группа»; положительный id — личка)
//        --reset      (очистить состояние, бюджет, ключи сообщений и лимит частоты ЭТОГО плагина)
//        --reset-all  (очистить всё: все плагины и кошельки)
//        --balance N  (задать баланс того, кто пишет; иначе из кошелька, старт 100)
//        --budget N   (задать оставшийся бюджет наград плагина в чате; старт 200/день)
//        --name "Имя" (event.from.name; по умолчанию «Тестер <id>»)
//        --reply-to <userId> [--reply-text "..."]  (сообщение — ответ на сообщение этого человека)
//        --date <unix|ISO>  (event.date и «сегодня» для бюджета, например 2026-12-02T10:00:00+03:00)
//        --from-menu  (команда нажата кнопкой в /menu: без аргументов, messageId — сообщение меню)
//        --kind text|photo|animation|sticker  (для --callback: под каким сообщением кнопка; по умолчанию text)
//
// Состояние плагина хранится в .state.json рядом — как в боте, между запусками, отдельно для каждого
// плагина и чата (ключ "<имя плагина>:<чат>"). Там же (ключи "_sim", "_keys", "_rate") — ЛОКАЛЬНАЯ
// СИМУЛЯЦИЯ кошельков, бюджета, сообщений по ключу и лимита частоты. Это не настоящие балансы.

import { readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import {
  getQuickJS, runPlugin, extractManifest, PluginError, LIMITS, RESERVED_COMMANDS, NOT_RATED_ACTIONS, MOD_ACTIONS, permissionsLabel,
} from './sandbox.js';

const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf(name);
  if (i === -1) return def;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const flag = (name) => {
  const i = args.indexOf(name);
  if (i === -1) return false;
  args.splice(i, 1);
  return true;
};

// --cmd "vote вопрос" — то же, что "/vote вопрос" (Git Bash на Windows портит аргументы,
// начинающиеся с «/», превращая их в пути).
const cmdOpt = opt('--cmd', null);
const fromId = Number(opt('--from', '1'));
const chatId = Number(opt('--chat', '-100'));
const callback = opt('--callback', null);
const manifestOnly = flag('--manifest');
const resetAll = flag('--reset-all');
const reset = flag('--reset');
const balanceOpt = opt('--balance', null);
const budgetOpt = opt('--budget', null);
const nameOpt = opt('--name', null);
const replyToOpt = opt('--reply-to', null);
const replyTextOpt = opt('--reply-text', null);
const dateOpt = opt('--date', null);
const kindOpt = opt('--kind', 'text');
const fromMenu = flag('--from-menu');
const tick = flag('--tick');
const [file, rawText = ''] = args;
const text = cmdOpt !== null ? `/${cmdOpt}` : rawText;
if (/^[A-Za-z]:[\\/].*[\\/]Git[\\/]/.test(text)) {
  console.log('⚠️  Похоже, Git Bash превратил "/команду" в путь. Используй: --cmd "команда аргументы"');
  process.exit(1);
}

if (!file) {
  console.log('Использование: node run.mjs plugin.js "/команда аргументы" | --callback data | --tick | --manifest');
  process.exit(1);
}
if (!Number.isSafeInteger(fromId) || fromId <= 0) usage('--from: id пользователя — положительное целое');
if (!Number.isSafeInteger(chatId) || chatId === 0) usage('--chat: id чата — целое (отрицательное — группа, положительное — личка)');
if (!['text', 'photo', 'animation', 'sticker'].includes(kindOpt)) usage('--kind: text, photo, animation или sticker');

const STATE_FILE = '.state.json';
if (resetAll && existsSync(STATE_FILE)) rmSync(STATE_FILE);

const QuickJS = await getQuickJS();
const code = readFileSync(file, 'utf8');

let manifest;
try {
  manifest = extractManifest(QuickJS, code);
} catch (e) {
  fail(e);
}
// Как при загрузке в бота: команды ядра занять нельзя.
const reserved = Object.keys(manifest.commands).filter((c) => Object.hasOwn(RESERVED_COMMANDS, c));
if (reserved.length) {
  console.log(`❌ [bad_manifest] Команда ${reserved.map((c) => `/${c}`).join(', ')} зарезервирована ядром — бот не примет плагин.\n` +
    `   Занятые ядром команды: ${Object.keys(RESERVED_COMMANDS).map((c) => `/${c}`).join(' ')}\n` +
    '   (Команды других плагинов run.mjs не знает — их бот проверит при загрузке.)');
  process.exit(1);
}
if (manifestOnly) {
  console.log('✅ Манифест в порядке:\n', JSON.stringify(manifest, null, 2));
  const ach = Object.entries(manifest.achievements ?? {});
  if (ach.length) {
    console.log('\n🏆 ачивки:');
    for (const [k, a] of ach) console.log(`   ${a.emoji} ${k} — ${a.title}${a.description ? `: ${a.description}` : ''}`);
  }
  if (manifest.permissions.length) {
    console.log(`\n${permissionsLabel(manifest.permissions)} — опасные разрешения: выкатить версию в чат можно только после ` +
      'одобрения админом (каждую версию отдельно). Подробности — «Опасные разрешения (мут)» в AGENTS.md.');
  }
  process.exit(0);
}

const user = { id: fromId, name: nameOpt ?? `Тестер ${fromId}`, username: `tester${fromId}`, isBot: false };
const isPrivate = chatId > 0;
const chat = { id: chatId, type: isPrivate ? 'private' : 'supergroup', title: isPrivate ? null : 'Тестовый чат' };
const date = parseDate(dateOpt);
let replyTo = null;
if (replyToOpt !== null) {
  const rid = Number(replyToOpt);
  if (!Number.isSafeInteger(rid) || rid <= 0) usage('--reply-to: id пользователя — положительное целое');
  replyTo = {
    messageId: 999,
    from: { id: rid, name: `Тестер ${rid}`, username: `tester${rid}`, isBot: false },
    text: replyTextOpt ?? '(сообщение, на которое ответили)',
  };
}
const base = { chat, from: user, messageId: 1000, text, replyTo, date, isTest: true };

let handler, event;
if (tick) {
  if (!manifest.handlers.includes('onTick')) usage('В плагине нет onTick(ctx) — таймеру нечего вызывать.');
  handler = 'onTick';
  // как в боте: ни автора, ни сообщения
  event = { ...base, type: 'tick', from: null, messageId: null, text: '', command: null, args: '', argv: [], replyTo: null };
} else if (callback !== null) {
  if (!manifest.handlers.includes('onCallback')) usage('В плагине нет onCallback(ctx) — нажатие кнопки некому обработать.');
  handler = 'onCallback';
  event = {
    ...base, type: 'callback', text: '(сообщение с кнопкой)', data: callback, messageKind: kindOpt,
    command: null, args: '', argv: [], replyTo: null,
  };
} else {
  const m = /^\/([A-Za-z0-9_]+)(?:@\w+)?(?:\s+([\s\S]*))?$/.exec(text);
  if (m) {
    const command = m[1].toLowerCase();
    if (!manifest.commands[command]) {
      console.log(`⚠️  Плагин не объявил команду /${command} в plugin.commands — бот её не передаст.`);
      process.exit(1);
    }
    let a = (m[2] ?? '').trim();
    if (fromMenu) {
      if (isPrivate) usage('--from-menu: /menu есть только в группе');
      if (a) console.log('ℹ️  --from-menu: из меню команда приходит без аргументов — аргументы отброшены.\n');
      a = '';
    }
    handler = 'onCommand';
    event = {
      ...base, type: 'command', command, args: a, argv: a ? a.split(/\s+/) : [],
      // из /menu: как будто нажавший написал «/команда», messageId — сообщение меню
      ...(fromMenu ? { messageId: 900, text: `/${command}`, replyTo: null } : {}),
    };
  } else {
    if (fromMenu) usage('--from-menu: укажи команду, например --cmd "vote"');
    if (!manifest.listen) {
      console.log('⚠️  Обычные сообщения приходят только плагинам с listen: true.');
      process.exit(1);
    }
    if (text.startsWith('/')) usage('Сообщения, начинающиеся с «/», плагину в onMessage не приходят.');
    handler = 'onMessage';
    event = { ...base, type: 'message', command: null, args: '', argv: [] };
  }
}

const allState = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : {};
const key = `${manifest.name}:${chatId}`; // состояние — у каждого плагина в каждом чате своё
allState._sim ??= { wallets: {}, budget: {} };
allState._keys ??= {};
allState._rate ??= {};
if (reset) {
  delete allState[key];
  delete allState._sim.budget[key];
  delete allState._keys[key];
  delete allState._rate[key];
}

// Локальная симуляция экономики: кошельки по id (общие для всех плагинов — как в боте)
// и бюджет наград плагина в чате на сегодня.
const START_BALANCE = 100;
const DAILY_BUDGET = 200;
const RATE_LIMIT = 20; // сообщений плагина в минуту в одном чате (как MAX_ACTIONS_PER_MINUTE в боте)
// День бюджета — по Москве, как в боте (mskDay в src/economy.js бота; формула продублирована,
// чтобы набор был самодостаточным): Москва — UTC+3 без перехода на летнее время. «Сегодня» — по --date.
const mskDay = (unix) => Math.floor((unix + 3 * 3600) / 86400);
const today = mskDay(date);
let sim = allState._sim;
// Кошелёк есть только у тех, кто «писал в чат»: в run.mjs это все, кто был в --from (кроме тика)
// или в --reply-to в группе. В личке кошельки не заводятся (как в боте).
if (!isPrivate) {
  if (!tick) sim.wallets[fromId] ??= START_BALANCE;
  if (replyTo) sim.wallets[replyTo.from.id] ??= START_BALANCE;
}
const hasWallet = (id) => Object.hasOwn(sim.wallets, id);
const wallet = (id) => sim.wallets[id] ?? START_BALANCE;
if (balanceOpt !== null) sim.wallets[fromId] = Number(balanceOpt);
if (sim.budget[key]?.day !== today) sim.budget[key] = { day: today, left: DAILY_BUDGET };
if (budgetOpt !== null) sim.budget[key].left = Number(budgetOpt);
// в onTick нет автора — баланс 0, как в боте
const econ = { balance: tick ? 0 : wallet(fromId), budgetLeft: sim.budget[key].left };
const ECON_TYPES = ['charge', 'reward', 'transfer', 'achieve'];

let r, ms;
try {
  const t0 = performance.now();
  r = runPlugin(QuickJS, code, handler, event, allState[key] ?? {}, LIMITS, econ);
  ms = (performance.now() - t0).toFixed(1);
} catch (e) {
  fail(e);
}
console.log(`✅ ${handler} — ${ms} мс, бюджет вычислений: ${r.interrupts}/${LIMITS.maxInterrupts}\n`);

// ---------- лимит частоты: как в боте, ДО монет и состояния ----------
const visible = r.actions.filter((a) => !ECON_TYPES.includes(a.type) && !MOD_ACTIONS.includes(a.type) &&
  !NOT_RATED_ACTIONS.includes(a.type)).length;
const minute = Math.floor(Date.now() / 60000);
if (!isPrivate && visible > 0) {
  const rate = allState._rate[key]?.window === minute ? allState._rate[key] : { window: minute, count: 0 };
  if (rate.count + visible > RATE_LIMIT) {
    console.log(`❌ [rate] Больше ${RATE_LIMIT} сообщений в минуту в одном чате — вызов отклонён целиком ` +
      `(ни монет, ни ctx.state, ни сообщений). Уже было ${rate.count}, этот вызов — ещё ${visible}.`);
    if (callback !== null) console.log('💬 всплывашка (alert): Плагин перегружен, попробуй через минуту');
    console.log('   (Счётчик — по настоящему времени, на минуту. --reset сбрасывает его для этого плагина.)');
    save();
    process.exit(1);
  }
  allState._rate[key] = { window: minute, count: rate.count + visible };
}

// ---------- монеты: в группе — всё или ничего, как в боте ----------
const econOps = r.actions.filter((a) => ECON_TYPES.includes(a.type));
if (isPrivate) sim = structuredClone(sim); // в личке бот монеты не двигает — считаем на копии
const recipients = new Set();
for (const a of econOps) {
  if (a.type === 'reward' || a.type === 'achieve') recipients.add(a.userId);
  if (a.type === 'transfer') recipients.add(a.toUserId);
}
const missing = [...recipients].filter((id) => !hasWallet(id));
if (!isPrivate && missing.length) {
  if (visible > 0) allState._rate[key].count -= visible; // вызов не применился — сообщения не ушли
  console.log(`💸 Получатель ещё не писал в чат — ему нельзя передать монеты/ачивку (id ${missing.join(', ')}) — ничего не произошло.`);
  console.log('   В боте такой вызов не применяется целиком: ни монет, ни ctx.state, ни сообщений.\n' +
    '   В run.mjs «писали в чат» те, кто уже был в --from или --reply-to в этом наборе .state.json.\n' +
    '   id бери только из event.from / event.replyTo.from / сохранённых раньше; «@имя» в аргументах — просто текст.');
  save();
  process.exit(0);
}
const who = (id) => (id === fromId ? `тестера ${id}` : String(id));
const why = (a) => (a.reason ? ` (${a.reason})` : '');
const econLines = [];
for (const a of econOps) {
  if (a.type === 'charge') {
    sim.wallets[fromId] = wallet(fromId) - a.amount;
    econLines.push(`💰 −${a.amount} у ${who(fromId)}${why(a)}`);
  } else if (a.type === 'reward') {
    sim.wallets[a.userId] = wallet(a.userId) + a.amount;
    sim.budget[key].left -= a.amount;
    econLines.push(`🎁 +${a.amount} → ${a.userId}${why(a)}`);
  } else if (a.type === 'transfer') {
    sim.wallets[fromId] = wallet(fromId) - a.amount;
    sim.wallets[a.toUserId] = wallet(a.toUserId) + a.amount;
    econLines.push(`🔁 ${a.amount} → ${a.toUserId}${why(a)}`);
  } else if (a.type === 'achieve') {
    const ach = manifest.achievements?.[a.key];
    econLines.push(`🏆 ${ach ? ach.emoji + ' ' : ''}${a.key} → ${a.userId}`);
  }
}
allState[key] = r.state;

// ---------- мут (ctx.mod.mute): только симуляция ----------
// Песочница уже проверила: разрешение объявлено (иначе mute() вернул false и операции нет), не себя,
// minutes 1..10, не в onTick, один мут за вызов, charge ≥ 50 с инициатора в том же вызове.
for (const a of r.actions.filter((x) => MOD_ACTIONS.includes(x.type))) {
  const why = a.reason ? ` — ${a.reason}` : '';
  if (isPrivate) {
    console.log(`🧪 Было бы: 🔇 мут ${a.userId} на ${a.minutes} мин${why} (в личке бот мут только симулирует)`);
  } else {
    console.log(`🔇 мут ${a.userId} на ${a.minutes} мин (симуляция)${why}`);
    console.log('   В боте ещё проверят: версия одобрена админом, у бота права «Блокировка участников», цель — не админ\n' +
      '   чата/платформы и не бот, не замучена и не мутилась в этом чате последний час. Не прошло — вызов\n' +
      '   отклоняется целиком (ни монет, ни ctx.state, ни сообщений). Объявление «🔇 … молчит N мин» бот пишет сам.');
  }
}

// ---------- сообщения ----------
const keys = (allState._keys[key] ??= {});
let nextMessageId = allState._nextMessageId ?? 2000;
const notes = [];
const printButtons = (buttons) => { for (const row of buttons ?? []) console.log('   ' + row.map((b) => `[${b.text} → ${b.data}]`).join(' ')); };
const remember = (a, kind) => {
  const id = nextMessageId++;
  if (a.key) keys[a.key] = { messageId: id, kind };
  return a.key ? ` #${id}, ключ «${a.key}»` : '';
};
if (!r.actions.length) console.log('(плагин ничего не сделал)');
for (const a of r.actions.filter((x) => !ECON_TYPES.includes(x.type))) {
  const tags = `${a.html ? ' [HTML]' : ''}${a.replyTo ? ' (ответом)' : ''}`;
  switch (a.type) {
    case 'answer': console.log(`💬 всплывашка${a.alert ? ' (alert)' : ''}: ${a.text}`); break;
    case 'react': console.log(`${a.emoji} реакция на сообщение`); break;
    case 'photo': case 'animation': case 'sticker': {
      const what = { photo: '🖼 фото', animation: '🎞 GIF', sticker: '🏷 стикер' }[a.type];
      console.log(`${what}${tags}${remember(a, a.type)}: ${a.file}`);
      if (a.caption) console.log(a.caption.replace(/^/gm, '   '));
      printButtons(a.buttons);
      break;
    }
    case 'reply':
      console.log(`📨 сообщение${tags}${remember(a, 'text')}:`);
      console.log(a.text.replace(/^/gm, '   '));
      printButtons(a.buttons);
      break;
    case 'edit':
      console.log(`✏️ правка ${event.messageKind === 'photo' || event.messageKind === 'animation' ? 'подписи' : 'сообщения'} с кнопкой${tags}:`);
      console.log(a.text.replace(/^/gm, '   '));
      if (a.buttons) printButtons(a.buttons); else console.log('   (кнопки убраны)');
      break;
    case 'editButtons':
      console.log('🔘 новые кнопки сообщения с кнопкой:');
      if (a.buttons) printButtons(a.buttons); else console.log('   (кнопки убраны)');
      break;
    case 'editByKey': case 'editButtonsByKey': case 'deleteByKey': {
      const k = keys[a.key];
      if (!k) { notes.push(`ctx.${a.type}(): в этом чате нет сообщения с ключом «${a.key}» — пропущено`); break; }
      if (a.type === 'deleteByKey') {
        delete keys[a.key];
        console.log(`🗑 удалено сообщение #${k.messageId} (ключ «${a.key}»)`);
        break;
      }
      if (a.type === 'editByKey') {
        if (k.kind === 'sticker') {
          console.log(`❌ [bad_output] ctx.editByKey(): «${a.key}» — стикер, у него нет текста; меняй кнопки через ctx.editButtonsByKey()`);
          break;
        }
        const caption = k.kind === 'photo' || k.kind === 'animation';
        if (caption && a.text.length > LIMITS.maxCaptionLength) {
          console.log(`❌ [bad_output] ctx.editByKey(): «${a.key}» — фото/GIF, подпись длиннее ${LIMITS.maxCaptionLength}`);
          break;
        }
        console.log(`✏️ правка ${caption ? 'подписи ' : ''}сообщения #${k.messageId} (ключ «${a.key}»)${tags}:`);
        console.log(a.text.replace(/^/gm, '   '));
      } else {
        console.log(`🔘 новые кнопки сообщения #${k.messageId} (ключ «${a.key}»):`);
      }
      if (a.buttons) printButtons(a.buttons); else console.log('   (кнопки убраны)');
      break;
    }
  }
}
allState._nextMessageId = nextMessageId;
if (callback !== null && !r.actions.some((a) => a.type === 'answer')) {
  console.log('💬 (бот сам ответит на нажатие — без всплывашки)');
}

if (econLines.length) {
  const note = isPrivate ? ' — в личке бот только покажет, что было бы' : '';
  console.log(`\n🪙 монеты и ачивки${note}:`);
  for (const l of econLines) console.log('   ' + l);
  if (isPrivate && missing.length) {
    console.log(`   ⚠️ В чате это не сработало бы: id ${missing.join(', ')} ещё не писал(и) в чат.`);
  }
  const simNote = isPrivate ? ' (личка — не сохраняется)' : '';
  console.log(`\n👛 локальная симуляция${simNote}: ` +
    (tick ? '' : `у тестера ${fromId} ${econ.balance} → ${wallet(fromId)} 💰, `) +
    `бюджет наград плагина в чате ${econ.budgetLeft} → ${sim.budget[key].left}`);
}
const logs = [...r.logs, ...notes];
if (logs.length) console.log('\n🪵 логи:\n' + logs.map((l) => '   ' + l).join('\n'));
save();
console.log(`\n📦 состояние (${JSON.stringify(r.state).length} байт из ${LIMITS.maxStateBytes}) сохранено в ${STATE_FILE} [${key}]`);

function save() {
  writeFileSync(STATE_FILE, JSON.stringify(allState, null, 2));
}

/** --date: unix-секунды или строка ISO; по умолчанию — сейчас. */
function parseDate(v) {
  if (v === null) return Math.floor(Date.now() / 1000);
  if (/^\d+$/.test(v)) return Number(v);
  const ms = Date.parse(v);
  if (Number.isNaN(ms)) usage(`--date: не понял «${v}». Пример: 1767337200 или 2026-12-02T10:00:00+03:00`);
  return Math.floor(ms / 1000);
}

function usage(msg) {
  console.log(`⚠️  ${msg}`);
  process.exit(1);
}

function fail(e) {
  if (!(e instanceof PluginError)) throw e;
  console.log(`❌ [${e.kind}] ${e.message}`);
  if (e.logs?.length) console.log('\n🪵 логи:\n' + e.logs.map((l) => '   ' + l).join('\n'));
  process.exit(1);
}
