// Песочница для плагинов на QuickJS (WASM).
//
// ЭТОТ ФАЙЛ ОБЩИЙ: он работает и в ядре бота (Cloudflare Workers), и в локальном
// тест-раннере из стартового набора для авторов плагинов (Node). Не добавляйте
// сюда зависимостей от Workers или Node.
//
// Модель: плагин — чистая синхронная функция. Ядро передаёт событие и сохранённое
// состояние плагина, выполняет код в отдельном QuickJS-рантайме и получает список
// действий + новое состояние. Доступа к сети, базе, Bot API или ядру у плагина нет.
//
// Лимит на вычисления — число вызовов interrupt-хендлера QuickJS, а не время:
// в Cloudflare Workers часы стоят, пока идёт вычисление.

import { newQuickJSWASMModuleFromVariant, newVariant } from 'quickjs-emscripten-core';
import baseVariant from '@jitl/quickjs-wasmfile-release-sync';

export const LIMITS = Object.freeze({
  memoryBytes: 8 * 1024 * 1024,   // куча QuickJS на один запуск
  stackBytes: 256 * 1024,
  maxInterrupts: 20,              // бюджет вычислений (~несколько мс)
  maxOutputBytes: 128 * 1024,     // сырой результат из песочницы
  maxCodeBytes: 64 * 1024,        // размер файла плагина
  maxStateBytes: 32 * 1024,       // состояние плагина в одном чате (JSON)
  maxActions: 5,                  // действий за один вызов
  maxTextLength: 4096,            // текст сообщения (лимит Telegram)
  maxAnswerLength: 200,           // текст всплывашки на кнопке
  maxButtonRows: 8,
  maxButtonsPerRow: 8,
  maxButtonText: 64,
  maxButtonDataBytes: 48,         // ядро добавляет свой префикс, Telegram даёт 64 байта
  maxLogLines: 20,
  // экономика (ctx.coins / ctx.achieve)
  maxEconOps: 10,                 // операций с монетами и ачивками за вызов (не входят в maxActions)
  maxCoinAmount: 1000,            // amount: целое 1..1000
  maxReasonLength: 100,           // reason: строка до 100 символов
  maxAchievements: 20,            // ачивок в манифесте
  // медиа (ctx.sendPhoto / sendAnimation / sendSticker)
  maxCaptionLength: 1024,         // подпись к фото/GIF (лимит Telegram)
  maxMediaUrlLength: 500,         // https-ссылка на файл
  // опасные разрешения (ctx.mod, plugin.permissions)
  maxModOps: 1,                   // модераторских операций (ctx.mod.*) за вызов (не входят в maxActions)
  maxMuteMinutes: 10,             // мут: целое 1..10 минут
  muteMinCharge: 50,              // мут: в том же вызове charge с инициатора — не меньше
});

/**
 * Опасные разрешения: plugin.permissions = ['mute']. Выкатить версию с разрешениями можно только
 * после одобрения админом (ядро). Значение — короткая подпись для карточек плагина («🔒 мут»).
 */
export const PERMISSIONS = Object.freeze({
  mute: 'мут',
});

/** «🔒 мут» для списка разрешений манифеста (пустая строка — разрешений нет). */
export function permissionsLabel(perms) {
  return Array.isArray(perms) && perms.length ? `🔒 ${perms.map((p) => PERMISSIONS[p] ?? p).join(', ')}` : '';
}

/** Модераторские операции ctx.mod.* среди действий плагина. */
export const MOD_ACTIONS = ['mute'];

export const NAME_RE = /^[a-z][a-z0-9_]{1,23}$/;
export const COMMAND_RE = /^[a-z][a-z0-9_]{0,31}$/;
export const ACHIEVEMENT_KEY_RE = /^[a-z][a-z0-9_]{0,31}$/;
export const ECON_ACTIONS = ['charge', 'reward', 'transfer', 'achieve'];
export const HANDLERS = ['onCommand', 'onCallback', 'onMessage', 'onTick'];

/** Ключ сообщения (opts.key у reply/send*, ctx.editByKey/editButtonsByKey/deleteByKey). */
export const MESSAGE_KEY_RE = /^[a-z0-9_]{1,32}$/;

/**
 * Команды ядра бота — плагин не может их занять. Общие для ядра (registry.js, router.js)
 * и локального тест-раннера (run.mjs --manifest).
 */
export const RESERVED_COMMANDS = Object.freeze({
  start: 'Начало работы',
  help: 'Что умеет платформа',
  plugins: 'Список плагинов',
  menu: 'Кнопки всех плагинов',
  profile: 'Мой профиль: монеты и ачивки',
  top: 'Самые богатые',
  give: 'Перевести монеты: ответом на сообщение /give 10',
  vote_off: 'Голосование за отключение плагина: /vote_off имя',
  unmute: 'Админ: снять мут от плагинов (ответом на сообщение)',
  kit: 'Стартовый набор для создания плагина',
  my: 'Мои плагины',
  whoami: 'Мой Telegram ID',
  kill: 'Админ: выключить плагин',
  revive: 'Админ: включить плагин',
  allowchat: 'Админ: разрешить боту этот чат',
  chats: 'Админ: разрешённые чаты',
  coins: 'Админ: монеты пользователя',
});

/** Раздел AGENTS.md со списком реакций (на него ссылается текст ошибки). */
const REACTIONS_SECTION = '«Картинки, GIF, стикеры и реакции» в AGENTS.md';

/** Действия, которые не считаются сообщениями для лимита частоты (20 в минуту на плагин в чате). */
export const NOT_RATED_ACTIONS = Object.freeze(['answer', 'react', 'deleteByKey']);

// ---------- проверка HTML-разметки Telegram (parse_mode: 'HTML') ----------
const HTML_TAGS = new Set(['b', 'strong', 'i', 'em', 'u', 'ins', 's', 'strike', 'del', 'span', 'tg-spoiler',
  'a', 'code', 'pre', 'blockquote', 'tg-emoji']);
const ENTITY_RE = /&(?:lt|gt|amp|quot|#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6});/y;
const ATTR_RE = /\s*([a-zA-Z_][\w-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/y;

/**
 * Проверяет текст с html: true так же строго, как Telegram: только разрешённые теги,
 * правильная вложенность, закрытые теги, сущности только &lt; &gt; &amp; &quot; и числовые.
 * Дешёвый однопроходный разбор.
 * @param {string} text
 * @returns {string|null} описание ошибки (без префикса «html:») или null
 */
export function checkHtml(text) {
  const stack = [];
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text[i];
    if (c === '&') {
      ENTITY_RE.lastIndex = i;
      if (!ENTITY_RE.test(text)) {
        return `«${text.slice(i, i + 10)}» — после & должна быть сущность &lt; &gt; &amp; &quot; или &#код; (сам символ & пиши как &amp;)`;
      }
      i = ENTITY_RE.lastIndex;
      continue;
    }
    if (c !== '<') { i++; continue; }
    // конец тега с учётом кавычек в атрибутах
    let j = i + 1;
    let quote = null;
    for (; j < n; j++) {
      const ch = text[j];
      if (quote) { if (ch === quote) quote = null; } else if (ch === '"' || ch === "'") quote = ch; else if (ch === '>') break;
    }
    const m = j < n ? /^(\/?)([a-zA-Z][a-zA-Z0-9-]*)([\s\S]*)$/.exec(text.slice(i + 1, j)) : null;
    if (!m) return `символ «<» вне тега (рядом: «${text.slice(i, i + 12)}») — пиши &lt;`;
    const name = m[2].toLowerCase();
    let rest = m[3];
    if (m[1]) {
      if (rest.trim()) return `в закрывающем теге </${name}> не должно быть атрибутов`;
      const top = stack.at(-1);
      if (!top) return `лишний закрывающий тег </${name}>`;
      if (top.name !== name) {
        return stack.some((t) => t.name === name) ? `незакрытый тег <${top.name}> (перед </${name}>)` : `лишний закрывающий тег </${name}>`;
      }
      stack.pop();
      i = j + 1;
      continue;
    }
    if (!HTML_TAGS.has(name)) {
      return `тег <${name}> не поддерживается Telegram${name === 'br' ? ' (перенос строки — просто \\n)' : ''}` +
        ' — можно: b, i, u, s, code, pre, a href, blockquote, tg-spoiler, span class="tg-spoiler", tg-emoji';
    }
    if (/\/\s*$/.test(rest)) return `самозакрывающийся тег <${name}/> не поддерживается — нужен <${name}>…</${name}>`;
    const attrs = {};
    ATTR_RE.lastIndex = 0;
    while (rest.trim()) {
      ATTR_RE.lastIndex = 0;
      const a = ATTR_RE.exec(rest);
      if (!a || !a[0]) return `не понял атрибуты в теге <${name}${rest}>`;
      attrs[a[1].toLowerCase()] = a[2] ?? a[3] ?? a[4] ?? '';
      rest = rest.slice(a[0].length);
    }
    const top = stack.at(-1);
    if (top && (top.name === 'code' || (top.name === 'pre' && name !== 'code'))) {
      return `внутри <${top.name}> другие теги нельзя (<${name}>)`;
    }
    if (name === 'code' && attrs.class !== undefined && !/^language-[\w+#-]+$/.test(attrs.class)) {
      return '<code class="…"> — только class="language-…" (внутри <pre>)';
    }
    if (name === 'blockquote' && stack.some((t) => t.name === 'blockquote')) return 'blockquote нельзя вкладывать в blockquote';
    if (name === 'span' && attrs.class !== 'tg-spoiler') return '<span> — только <span class="tg-spoiler">';
    if (name === 'a' && !attrs.href) return '<a> без href — нужен <a href="…">';
    if (name === 'tg-emoji' && !/^\d+$/.test(attrs['emoji-id'] ?? '')) return '<tg-emoji> — нужен emoji-id="число"';
    stack.push({ name });
    i = j + 1;
  }
  if (stack.length) return `незакрытый тег <${stack.at(-1).name}>`;
  return null;
}

/** file_id Telegram (то, что бот присылает в личке на картинку/стикер/GIF). */
export const FILE_ID_RE = /^[A-Za-z0-9_-]{10,250}$/;

/**
 * Стандартные реакции Telegram (setMessageReaction, type: 'emoji').
 * Храним без U+FE0F (вариационного селектора): Telegram ждёт именно такую форму,
 * а «❤️» из редактора приводим к «❤» перед проверкой (normalizeReaction).
 */
export const REACTIONS = Object.freeze([
  '👍', '👎', '❤', '🔥', '🥰', '👏', '😁', '🤔', '🤯', '😱', '🤬', '😢', '🎉', '🤩', '🤮', '💩', '🙏', '👌',
  '🕊', '🤡', '🥱', '🥴', '😍', '🐳', '❤\u200d🔥', '🌚', '🌭', '💯', '🤣', '⚡', '🍌', '🏆', '💔', '🤨', '😐',
  '🍓', '🍾', '💋', '🖕', '😈', '😴', '😭', '🤓', '👻', '👨\u200d💻', '👀', '🎃', '🙈', '😇', '😨', '🤝', '✍',
  '🤗', '🫡', '🎅', '🎄', '☃', '💅', '🤪', '🗿', '🆒', '💘', '🙉', '🦄', '😘', '💊', '🙊', '😎', '👾',
  '🤷\u200d♂', '🤷', '🤷\u200d♀', '😡',
].map((e) => e.replace(/\uFE0F/g, '')));

/** Эмодзи реакции в каноничной форме или null, если такой реакции в Telegram нет. */
export function normalizeReaction(emoji) {
  if (typeof emoji !== 'string') return null;
  const e = emoji.trim().replace(/\uFE0F/g, '');
  return REACTIONS.includes(e) ? e : null;
}

/**
 * Проверяет файл для ctx.sendPhoto/sendAnimation/sendSticker: file_id или https-ссылка.
 * @returns {string|null} сообщение об ошибке или null
 */
export function checkMediaFile(file, limits = LIMITS) {
  if (typeof file !== 'string' || !file) return 'file — строка: file_id или https://-ссылка';
  if (FILE_ID_RE.test(file)) return null;
  if (!file.startsWith('https://')) return 'file — file_id (как прислал бот в личке) или ссылка https://…';
  if (file.length > limits.maxMediaUrlLength) return `ссылка длиннее ${limits.maxMediaUrlLength} символов`;
  if (/[\s\u0000-\u001f\u007f]/.test(file)) return 'в ссылке не должно быть пробелов и управляющих символов';
  let url;
  try { url = new URL(file); } catch { return 'некорректная ссылка'; }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password) return 'некорректная ссылка';
  return null;
}

let modulePromise;
/**
 * Модуль WASM грузится один раз на процесс/изолят и переиспользуется.
 * @param {WebAssembly.Module} [wasmModule] В Cloudflare Workers — скомпилированный
 *   модуль (import wasm from '...wasm'); в Node не нужен.
 */
export function getQuickJS(wasmModule) {
  modulePromise ??= newQuickJSWASMModuleFromVariant(
    wasmModule ? newVariant(baseVariant, { wasmModule }) : baseVariant,
  );
  return modulePromise;
}

export class PluginError extends Error {
  /** @param {'timeout'|'memory'|'runtime'|'bad_output'|'bad_manifest'} kind */
  constructor(kind, message, logs = []) {
    super(message);
    this.kind = kind;
    this.logs = logs;
  }
}

// Код, который выполняется ВНУТРИ песочницы после кода плагина.
// Он строит ctx и сериализует результат. Плагин может его «сломать» —
// это ничего не даёт: всё, что выходит наружу, ядро валидирует заново.
const RUNNER = `
;(() => {
  const input = JSON.parse(globalThis.__input);
  delete globalThis.__input;
  const logs = [];
  const fmt = (args) => args.map((a) => {
    if (typeof a === 'string') return a;
    try { return JSON.stringify(a); } catch { return String(a); }
  }).join(' ');
  const log = (...args) => { if (logs.length < ${LIMITS.maxLogLines}) logs.push(fmt(args).slice(0, 500)); };
  globalThis.console = { log, info: log, warn: log, error: log, debug: log };

  if (typeof plugin !== 'object' || plugin === null) {
    throw new Error('Плагин должен объявить объект: const plugin = { ... }');
  }

  if (input.mode === 'manifest') {
    const handlers = ${JSON.stringify(HANDLERS)}.filter((h) => typeof plugin[h] === 'function');
    return JSON.stringify({
      manifest: {
        name: plugin.name, description: plugin.description,
        commands: plugin.commands, listen: plugin.listen, achievements: plugin.achievements,
        permissions: plugin.permissions, handlers,
      },
      logs,
    });
  }

  const actions = [];
  const event = input.event;
  const fromId = event.from ? event.from.id : null;
  const isTick = event.type === 'tick';
  // В onTick нет ни автора, ни сообщения: часть методов недоступна — сразу понятная ошибка.
  const noTick = (fn, why) => {
    if (isTick) throw new Error(fn + ': недоступно в onTick — ' + why);
  };

  // ---- экономика ----
  // Здесь только «локальный» учёт, чтобы плагин сразу видел результат (true/false,
  // balance, budgetLeft). Настоящие проверки и применение — в ядре, атомарно.
  const declared = plugin.achievements && typeof plugin.achievements === 'object'
    ? Object.keys(plugin.achievements) : [];
  let balance = input.econ.balance;
  let budgetLeft = input.econ.budgetLeft;
  let econOps = 0;
  const econOp = (fn) => {
    if (++econOps > ${LIMITS.maxEconOps}) {
      throw new Error(fn + ': не больше ${LIMITS.maxEconOps} операций с монетами и ачивками за вызов');
    }
  };
  const checkAmount = (fn, a) => {
    if (!Number.isInteger(a) || a < 1 || a > ${LIMITS.maxCoinAmount}) {
      throw new TypeError(fn + ': amount — целое число от 1 до ${LIMITS.maxCoinAmount}');
    }
    return a;
  };
  const checkUser = (fn, id) => {
    if (!Number.isSafeInteger(id) || id <= 0) throw new TypeError(fn + ': userId — положительное целое число');
    return id;
  };
  const checkReason = (fn, r) => {
    if (r === undefined) return '';
    if (typeof r !== 'string') throw new TypeError(fn + ': reason — строка');
    r = r.trim();
    if (r.length > ${LIMITS.maxReasonLength}) throw new TypeError(fn + ': reason длиннее ${LIMITS.maxReasonLength} символов');
    return r;
  };
  const coins = Object.freeze({
    get balance() { return balance; },
    get budgetLeft() { return budgetLeft; },
    charge(amount, reason) {
      const fn = 'ctx.coins.charge()';
      noTick(fn, 'нет автора события, списывать не у кого');
      econOp(fn); checkAmount(fn, amount); reason = checkReason(fn, reason);
      if (fromId === null || amount > balance) return false;
      balance -= amount;
      actions.push({ type: 'charge', amount, reason });
      return true;
    },
    reward(userId, amount, reason) {
      const fn = 'ctx.coins.reward()';
      econOp(fn); checkUser(fn, userId); checkAmount(fn, amount); reason = checkReason(fn, reason);
      if (amount > budgetLeft) return false;
      budgetLeft -= amount;
      if (userId === fromId) balance += amount;
      actions.push({ type: 'reward', userId, amount, reason });
      return true;
    },
    transfer(toUserId, amount, reason) {
      const fn = 'ctx.coins.transfer()';
      noTick(fn, 'нет автора события, переводить не от кого');
      econOp(fn); checkUser(fn, toUserId); checkAmount(fn, amount); reason = checkReason(fn, reason);
      if (fromId === null || toUserId === fromId || amount > balance) return false;
      balance -= amount;
      actions.push({ type: 'transfer', toUserId, amount, reason });
      return true;
    },
  });
  const achieve = (userId, key) => {
    const fn = 'ctx.achieve()';
    econOp(fn); checkUser(fn, userId);
    if (typeof key !== 'string' || !declared.includes(key)) return false;
    actions.push({ type: 'achieve', userId, key });
    return true;
  };

  // ---- модерация (опасные разрешения) ----
  // true — операция записана; настоящие проверки (одобрение админа, цена, цель, права бота) — в ядре.
  const permissions = Array.isArray(plugin.permissions) ? plugin.permissions : [];
  let modOps = 0;
  const mod = Object.freeze({
    mute(userId, minutes, reason) {
      const fn = 'ctx.mod.mute()';
      noTick(fn, 'мут — только в ответ на действие человека (onCommand, onCallback, onMessage)');
      checkUser(fn, userId);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > ${LIMITS.maxMuteMinutes}) {
        throw new TypeError(fn + ': minutes — целое число от 1 до ${LIMITS.maxMuteMinutes}');
      }
      reason = checkReason(fn, reason);
      if (!permissions.includes('mute')) return false;
      if (fromId === null || userId === fromId) return false;
      if (++modOps > ${LIMITS.maxModOps}) throw new Error(fn + ': не больше ${LIMITS.maxModOps} мута за вызов');
      actions.push({ type: 'mute', userId, minutes, reason });
      return true;
    },
  });

  const ctx = {
    event,
    state: input.state,
    reply(text, opts) { actions.push({ type: 'reply', text, opts: opts ?? {} }); },
    edit(text, opts) {
      noTick('ctx.edit()', 'это только для onCallback');
      actions.push({ type: 'edit', text, opts: opts ?? {} });
    },
    editButtons(buttons) {
      noTick('ctx.editButtons()', 'это только для onCallback (в onTick — ctx.editButtonsByKey)');
      actions.push({ type: 'editButtons', opts: { buttons } });
    },
    editByKey(key, text, opts) { actions.push({ type: 'editByKey', key, text, opts: opts ?? {} }); },
    editButtonsByKey(key, buttons) { actions.push({ type: 'editButtonsByKey', key, opts: { buttons } }); },
    deleteByKey(key) { actions.push({ type: 'deleteByKey', key }); },
    answer(text, opts) {
      noTick('ctx.answer()', 'это только для onCallback');
      actions.push({ type: 'answer', text, opts: opts ?? {} });
    },
    sendPhoto(file, opts) { actions.push({ type: 'photo', file, opts: opts ?? {} }); },
    sendAnimation(file, opts) { actions.push({ type: 'animation', file, opts: opts ?? {} }); },
    sendSticker(file, opts) { actions.push({ type: 'sticker', file, opts: opts ?? {} }); },
    react(emoji) {
      noTick('ctx.react()', 'нет сообщения, на которое ставить реакцию');
      if (event.type === 'callback') throw new Error('ctx.react(): недоступно в onCallback — только в onCommand и onMessage');
      actions.push({ type: 'react', emoji });
    },
    coins,
    achieve,
    mod,
    log,
  };
  Object.freeze(event);

  const fn = plugin[input.handler];
  if (typeof fn === 'function') {
    const ret = fn.call(plugin, ctx);
    if (ret && typeof ret.then === 'function') {
      throw new Error('Обработчики должны быть синхронными (без async/await и Promise)');
    }
  }
  return JSON.stringify({ actions, state: ctx.state, logs });
})()
`;

function evalInSandbox(QuickJS, code, input, limits) {
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(limits.memoryBytes);
  runtime.setMaxStackSize(limits.stackBytes);
  let interrupts = 0;
  let timedOut = false;
  runtime.setInterruptHandler(() => {
    if (++interrupts > limits.maxInterrupts) { timedOut = true; return true; }
    return false;
  });

  const vm = runtime.newContext();
  try {
    // Данные передаём только JSON-строкой — никаких ссылок на объекты хоста.
    const h = vm.newString(JSON.stringify(input));
    vm.setProp(vm.global, '__input', h);
    h.dispose();

    const result = vm.evalCode(`"use strict";\n${code}\n${RUNNER}`, 'plugin.js');
    if (result.error) {
      runtime.setMemoryLimit(-1); // чтобы точно хватило памяти прочитать ошибку
      const err = vm.dump(result.error);
      result.error.dispose();
      if (timedOut) throw new PluginError('timeout', 'Плагин превысил лимит вычислений');
      const msg = err && typeof err === 'object'
        ? `${err.name ?? 'Error'}: ${err.message ?? ''}${err.stack ? '\n' + err.stack : ''}`
        : String(err);
      if (/out of memory/i.test(msg)) throw new PluginError('memory', 'Плагин превысил лимит памяти');
      throw new PluginError('runtime', msg.slice(0, 1500));
    }
    const json = vm.getString(result.value);
    result.value.dispose();
    if (json.length > limits.maxOutputBytes) throw new PluginError('bad_output', 'Слишком большой результат');
    try {
      return { out: JSON.parse(json), interrupts };
    } catch {
      throw new PluginError('bad_output', 'Результат плагина — не JSON');
    }
  } finally {
    vm.dispose();
    runtime.dispose();
  }
}

/**
 * Достаёт и проверяет манифест плагина.
 * @returns {{ name: string, description: string, commands: Record<string,string>, listen: boolean,
 *   achievements: Record<string, {title: string, emoji: string, description: string}>, handlers: string[] }}
 */
export function extractManifest(QuickJS, code, limits = LIMITS) {
  if (typeof code !== 'string' || code.length === 0) throw new PluginError('bad_manifest', 'Пустой файл');
  if (byteLength(code) > limits.maxCodeBytes) {
    throw new PluginError('bad_manifest', `Файл больше ${limits.maxCodeBytes / 1024} КБ`);
  }
  const { out } = evalInSandbox(QuickJS, code, { mode: 'manifest' }, limits);
  return validateManifest(out?.manifest);
}

export function validateManifest(m) {
  const fail = (msg) => { throw new PluginError('bad_manifest', msg); };
  if (!m || typeof m !== 'object') fail('Нет манифеста');
  if (typeof m.name !== 'string' || !NAME_RE.test(m.name)) {
    fail('plugin.name: 2–24 символа, латиница в нижнем регистре, цифры, _; начинается с буквы');
  }
  if (typeof m.description !== 'string' || !m.description.trim() || m.description.length > 200) {
    fail('plugin.description: строка до 200 символов');
  }
  const commands = {};
  if (m.commands !== undefined) {
    if (!m.commands || typeof m.commands !== 'object' || Array.isArray(m.commands)) {
      fail('plugin.commands: объект { команда: "описание" }');
    }
    for (const [cmd, desc] of Object.entries(m.commands)) {
      if (!COMMAND_RE.test(cmd)) fail(`Команда "${cmd}": латиница в нижнем регистре, цифры, _; до 32 символов`);
      if (typeof desc !== 'string' || !desc.trim() || desc.length > 100) {
        fail(`Описание команды "${cmd}": строка до 100 символов`);
      }
      commands[cmd] = desc.trim();
    }
    if (Object.keys(commands).length > 10) fail('Не больше 10 команд на плагин');
  }
  if (m.listen !== undefined && typeof m.listen !== 'boolean') fail('plugin.listen: true или false');
  const listen = m.listen === true;
  const handlers = Array.isArray(m.handlers) ? m.handlers.filter((h) => HANDLERS.includes(h)) : [];
  if (Object.keys(commands).length && !handlers.includes('onCommand')) fail('Есть commands, но нет onCommand(ctx)');
  if (listen && !handlers.includes('onMessage')) fail('listen: true, но нет onMessage(ctx)');
  if (!Object.keys(commands).length && !listen && !handlers.includes('onTick')) {
    fail('Плагин должен объявить commands, listen: true и/или onTick(ctx)');
  }
  const achievements = validateAchievements(m.achievements, fail);
  const permissions = validatePermissions(m.permissions, fail);
  return { name: m.name, description: m.description.trim(), commands, listen, achievements, permissions, handlers };
}

function validatePermissions(p, fail) {
  if (p === undefined) return [];
  const known = Object.keys(PERMISSIONS).join(', ');
  if (!Array.isArray(p)) fail(`plugin.permissions: массив разрешений, например ['mute'] (известные: ${known})`);
  const out = [];
  for (const x of p) {
    if (typeof x !== 'string' || !Object.hasOwn(PERMISSIONS, x)) {
      fail(`plugin.permissions: неизвестное разрешение «${String(x).slice(0, 30)}» (известные: ${known})`);
    }
    if (out.includes(x)) fail(`plugin.permissions: «${x}» указано дважды`);
    out.push(x);
  }
  return out;
}

function validateAchievements(a, fail) {
  const out = {};
  if (a === undefined) return out;
  if (!a || typeof a !== 'object' || Array.isArray(a)) {
    fail('plugin.achievements: объект { ключ: { title, emoji, description? } }');
  }
  const entries = Object.entries(a);
  if (entries.length > LIMITS.maxAchievements) fail(`Не больше ${LIMITS.maxAchievements} ачивок на плагин`);
  for (const [key, v] of entries) {
    if (!ACHIEVEMENT_KEY_RE.test(key)) fail(`Ачивка "${key}": ключ — латиница в нижнем регистре, цифры, _; до 32 символов`);
    if (!v || typeof v !== 'object' || Array.isArray(v)) fail(`Ачивка "${key}": объект { title, emoji, description? }`);
    const title = typeof v.title === 'string' ? v.title.trim() : '';
    if (!title || title.length > 40) fail(`Ачивка "${key}": title — строка 1–40 символов`);
    const emoji = typeof v.emoji === 'string' ? v.emoji.trim() : '';
    // считаем по code points: составные эмодзи (флаги, ZWJ) длиннее одного символа
    const emojiLen = [...emoji].length;
    if (emojiLen < 1 || emojiLen > 8) fail(`Ачивка "${key}": emoji — строка 1–8 символов`);
    if (v.description !== undefined && (typeof v.description !== 'string' || v.description.trim().length > 100)) {
      fail(`Ачивка "${key}": description — строка до 100 символов`);
    }
    out[key] = { title, emoji, description: (v.description ?? '').trim() };
  }
  return out;
}

/**
 * Выполняет обработчик плагина и возвращает проверенный результат.
 * @param {'onCommand'|'onCallback'|'onMessage'|'onTick'} handler
 * @param {{ balance: number, budgetLeft: number }} [econ] Баланс event.from и остаток
 *   дневного бюджета наград плагина в этом чате — то, что плагин видит в ctx.coins.
 * @returns {{ actions: object[], state: object, logs: string[], interrupts: number }}
 *   actions — в порядке вызовов: reply ({type, text, html, buttons, replyTo, key}), edit ({type, text, html, buttons}),
 *   editButtons ({type, buttons}), answer, сообщения по ключу ({type:'editByKey', key, text, html, buttons} |
 *   {type:'editButtonsByKey', key, buttons} | {type:'deleteByKey', key}), медиа
 *   ({type:'photo'|'animation', file, caption, html, replyTo, buttons, key} | {type:'sticker', file, replyTo, buttons, key}),
 *   реакция ({type:'react', emoji}) и операции экономики
 *   ({type:'charge',amount,reason} | {type:'reward',userId,amount,reason} |
 *    {type:'transfer',toUserId,amount,reason} | {type:'achieve',userId,key}),
 *   модерация ({type:'mute', userId, minutes, reason} — не больше одной, только вместе с charge ≥ muteMinCharge).
 */
export function runPlugin(QuickJS, code, handler, event, state, limits = LIMITS, econ = { balance: 0, budgetLeft: 0 }) {
  const econIn = {
    balance: Number.isSafeInteger(econ?.balance) && econ.balance > 0 ? econ.balance : 0,
    budgetLeft: Number.isSafeInteger(econ?.budgetLeft) && econ.budgetLeft > 0 ? econ.budgetLeft : 0,
  };
  const { out, interrupts } = evalInSandbox(QuickJS, code,
    { mode: 'run', handler, event, state: state ?? {}, econ: econIn }, limits);
  const logs = Array.isArray(out?.logs) ? out.logs.filter((l) => typeof l === 'string').slice(0, limits.maxLogLines) : [];
  try {
    const actions = validateActions(out?.actions, event, limits);
    const newState = validateState(out?.state, limits);
    return { actions, state: newState, logs, interrupts };
  } catch (e) {
    if (e instanceof PluginError) e.logs = logs;
    throw e;
  }
}

function validateState(state, limits) {
  if (state === undefined || state === null) return {};
  if (typeof state !== 'object' || Array.isArray(state)) {
    throw new PluginError('bad_output', 'ctx.state должен оставаться объектом');
  }
  if (byteLength(JSON.stringify(state)) > limits.maxStateBytes) {
    throw new PluginError('bad_output', `ctx.state больше ${limits.maxStateBytes / 1024} КБ`);
  }
  return state;
}

function validateActions(actions, event, limits) {
  const fail = (msg) => { throw new PluginError('bad_output', msg); };
  if (!Array.isArray(actions)) fail('Некорректный список действий');
  const econCount = actions.filter((a) => ECON_ACTIONS.includes(a?.type)).length;
  const modCount = actions.filter((a) => MOD_ACTIONS.includes(a?.type)).length;
  if (actions.length - econCount - modCount > limits.maxActions) fail(`Не больше ${limits.maxActions} действий за вызов`);
  if (econCount > limits.maxEconOps) fail(`Не больше ${limits.maxEconOps} операций с монетами и ачивками за вызов`);
  if (modCount > limits.maxModOps) fail(`ctx.mod.mute(): не больше ${limits.maxModOps} мута за вызов`);
  const fromId = event?.from?.id ?? null;
  const isTick = event?.type === 'tick';
  // ответить можно только на настоящее сообщение (в onTick его нет)
  const canReplyTo = Number.isSafeInteger(event?.messageId);
  const amount = (a, fn) => {
    if (!Number.isInteger(a.amount) || a.amount < 1 || a.amount > limits.maxCoinAmount) {
      fail(`${fn}: amount — целое число от 1 до ${limits.maxCoinAmount}`);
    }
    return a.amount;
  };
  const user = (id, fn) => {
    if (!Number.isSafeInteger(id) || id <= 0) fail(`${fn}: userId — положительное целое число`);
    return id;
  };
  const reason = (a, fn) => {
    const r = a.reason === undefined ? '' : a.reason;
    if (typeof r !== 'string' || r.trim().length > limits.maxReasonLength) {
      fail(`${fn}: reason — строка до ${limits.maxReasonLength} символов`);
    }
    return r.trim();
  };
  const out = actions.map((a) => {
    const opts = a?.opts && typeof a.opts === 'object' ? a.opts : {};
    const text = typeof a?.text === 'string' ? a.text : String(a?.text ?? '');
    switch (a?.type) {
      case 'charge':
        if (fromId === null || isTick) fail('ctx.coins.charge(): нет автора события');
        return { type: 'charge', amount: amount(a, 'ctx.coins.charge()'), reason: reason(a, 'ctx.coins.charge()') };
      case 'reward':
        return {
          type: 'reward', userId: user(a.userId, 'ctx.coins.reward()'),
          amount: amount(a, 'ctx.coins.reward()'), reason: reason(a, 'ctx.coins.reward()'),
        };
      case 'transfer': {
        if (fromId === null || isTick) fail('ctx.coins.transfer(): нет автора события');
        const toUserId = user(a.toUserId, 'ctx.coins.transfer()');
        if (toUserId === fromId) fail('ctx.coins.transfer(): перевод самому себе');
        return { type: 'transfer', toUserId, amount: amount(a, 'ctx.coins.transfer()'), reason: reason(a, 'ctx.coins.transfer()') };
      }
      case 'mute': {
        const fn = 'ctx.mod.mute()';
        if (!['command', 'callback', 'message'].includes(event?.type) || fromId === null) {
          fail(`${fn}: только в onCommand, onCallback и onMessage`);
        }
        const userId = user(a.userId, fn);
        if (userId === fromId) fail(`${fn}: нельзя замутить самого себя`);
        if (!Number.isInteger(a.minutes) || a.minutes < 1 || a.minutes > limits.maxMuteMinutes) {
          fail(`${fn}: minutes — целое число от 1 до ${limits.maxMuteMinutes}`);
        }
        return { type: 'mute', userId, minutes: a.minutes, reason: reason(a, fn) };
      }
      case 'achieve':
        if (typeof a.key !== 'string' || !ACHIEVEMENT_KEY_RE.test(a.key)) fail('ctx.achieve(): некорректный ключ ачивки');
        return { type: 'achieve', userId: user(a.userId, 'ctx.achieve()'), key: a.key };
      case 'reply':
      case 'edit':
      case 'editByKey': {
        const fn = `ctx.${a.type}()`;
        if (a.type === 'edit' && event?.type !== 'callback') fail('ctx.edit() доступен только в onCallback');
        const kind = a.type === 'edit' ? event?.messageKind : null;
        if (kind === 'sticker') {
          fail('ctx.edit(): кнопку нажали под стикером, а у стикера нет текста — меняй только кнопки: ctx.editButtons(buttons)');
        }
        const isCaption = kind === 'photo' || kind === 'animation';
        const max = isCaption ? limits.maxCaptionLength : limits.maxTextLength;
        if (!text.trim()) fail(`${fn}: пустой текст`);
        if (text.length > max) fail(`${fn}: ${isCaption ? 'подпись к фото/GIF' : 'текст'} длиннее ${max}`);
        const html = opts.html === true;
        if (html) checkHtmlOrFail(text, fn, fail);
        const out = { type: a.type, text, html, buttons: validateButtons(opts.buttons, limits, fn) };
        if (a.type === 'reply') {
          out.replyTo = opts.replyTo === true && canReplyTo;
          out.key = messageKey(opts.key, fn, false, fail);
        }
        if (a.type === 'editByKey') out.key = messageKey(a.key, fn, true, fail);
        return out;
      }
      case 'editButtons':
        if (event?.type !== 'callback') fail('ctx.editButtons() доступен только в onCallback');
        return { type: 'editButtons', buttons: validateButtons(opts.buttons, limits, 'ctx.editButtons()') };
      case 'editButtonsByKey':
        return {
          type: 'editButtonsByKey', key: messageKey(a.key, 'ctx.editButtonsByKey()', true, fail),
          buttons: validateButtons(opts.buttons, limits, 'ctx.editButtonsByKey()'),
        };
      case 'deleteByKey':
        return { type: 'deleteByKey', key: messageKey(a.key, 'ctx.deleteByKey()', true, fail) };
      case 'photo':
      case 'animation':
      case 'sticker': {
        const fn = { photo: 'ctx.sendPhoto()', animation: 'ctx.sendAnimation()', sticker: 'ctx.sendSticker()' }[a.type];
        const err = checkMediaFile(a.file, limits);
        if (err) fail(`${fn}: ${err}`);
        const out = {
          type: a.type, file: a.file,
          replyTo: opts.replyTo === true && canReplyTo,
          buttons: validateButtons(opts.buttons, limits, fn),
          key: messageKey(opts.key, fn, false, fail),
        };
        if (a.type === 'sticker') {
          if (opts.caption !== undefined && opts.caption !== null && opts.caption !== '') {
            fail('ctx.sendSticker(): у стикера не бывает подписи — убери caption или отправь текст отдельно через ctx.reply()');
          }
        } else {
          const caption = opts.caption === undefined || opts.caption === null ? '' : opts.caption;
          if (typeof caption !== 'string') fail(`${fn}: caption — строка`);
          if (caption.length > limits.maxCaptionLength) fail(`${fn}: подпись длиннее ${limits.maxCaptionLength}`);
          out.caption = caption;
          out.html = opts.html === true;
          if (out.html && caption) checkHtmlOrFail(caption, `${fn} (caption)`, fail);
        }
        return out;
      }
      case 'react': {
        if (event?.type !== 'command' && event?.type !== 'message') {
          fail('ctx.react() доступен только в onCommand и onMessage');
        }
        const emoji = normalizeReaction(a.emoji);
        if (!emoji) fail(`ctx.react(): «${String(a.emoji).slice(0, 20)}» нельзя поставить реакцией — список в разделе ${REACTIONS_SECTION}`);
        return { type: 'react', emoji };
      }
      case 'answer':
        if (event?.type !== 'callback') fail('ctx.answer() доступен только в onCallback');
        if (text.length > limits.maxAnswerLength) fail(`ctx.answer(): текст длиннее ${limits.maxAnswerLength}`);
        return { type: 'answer', text, alert: opts.alert === true };
      default:
        return fail(`Неизвестное действие: ${a?.type}`);
    }
  });
  // Мут платный: инициатор в том же вызове платит charge ≥ muteMinCharge. Других операций с монетами
  // (reward/transfer/achieve) в таком вызове нет — если мут не удастся, ядро вернёт списанное целиком.
  if (modCount) {
    const charged = out.reduce((s, a) => s + (a.type === 'charge' ? a.amount : 0), 0);
    if (charged < limits.muteMinCharge) {
      fail(`mute требует charge ≥ ${limits.muteMinCharge} с инициатора в том же вызове (списано: ${charged}) — вызов отклонён целиком`);
    }
    if (out.some((a) => a.type === 'reward' || a.type === 'transfer' || a.type === 'achieve')) {
      fail('ctx.mod.mute(): в одном вызове с мутом из операций с монетами можно только ctx.coins.charge (без reward/transfer/achieve)');
    }
  }
  return out;
}

function checkHtmlOrFail(text, fn, fail) {
  const err = checkHtml(text);
  if (err) fail(`${fn}: html: ${err}`);
}

function messageKey(key, fn, required, fail) {
  if (key === undefined || key === null) {
    if (required) fail(`${fn}: нужен ключ сообщения — строка a-z, 0-9, _ (до 32 символов)`);
    return null;
  }
  if (typeof key !== 'string' || !MESSAGE_KEY_RE.test(key)) {
    fail(`${fn}: key — строка a-z, 0-9, _ (1–32 символа), например 'poll'`);
  }
  return key;
}

function validateButtons(buttons, limits, fn = 'buttons') {
  if (buttons === undefined || buttons === null) return null;
  const fail = (msg) => { throw new PluginError('bad_output', msg); };
  const shape = `${fn}: buttons — массив РЯДОВ: [[{ text, data }]]`;
  if (!Array.isArray(buttons)) fail(shape);
  if (buttons.length > limits.maxButtonRows) fail(`${fn}: не больше ${limits.maxButtonRows} рядов кнопок`);
  return buttons.map((row) => {
    if (!Array.isArray(row)) fail(shape);
    if (row.length === 0 || row.length > limits.maxButtonsPerRow) {
      fail(`${fn}: в ряду кнопок от 1 до ${limits.maxButtonsPerRow} кнопок`);
    }
    return row.map((b) => {
      if (!b || typeof b.text !== 'string' || !b.text.trim() || b.text.length > limits.maxButtonText) {
        fail(`Кнопка: text — строка до ${limits.maxButtonText} символов`);
      }
      if (typeof b.data !== 'string' || !b.data || byteLength(b.data) > limits.maxButtonDataBytes) {
        fail(`Кнопка "${b.text}": data — непустая строка до ${limits.maxButtonDataBytes} байт`);
      }
      return { text: b.text, data: b.data };
    });
  });
}

export function byteLength(s) {
  return new TextEncoder().encode(s).length;
}
