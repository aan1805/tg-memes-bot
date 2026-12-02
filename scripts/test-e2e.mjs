// Сквозной тест ядра без сети: настоящие router/runtime/sandbox,
// D1 → node:sqlite с теми же миграциями, Telegram → мок, записывающий вызовы.
// Запуск: npm test
import { DatabaseSync } from 'node:sqlite';
import { readFileSync, readdirSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import {
  getQuickJS, runPlugin, validateManifest, extractManifest, PluginError, LIMITS, REACTIONS, normalizeReaction,
  checkHtml, RESERVED_COMMANDS,
} from '../src/sandbox.js';
import { CORE_COMMANDS } from '../src/registry.js';
import { TelegramError } from '../src/telegram.js';
import {
  runTicks, runTickJob, tickUpdateId, TICK_INTERVAL_MS, MAX_TICK_RUNS, MAX_TICK_DISPATCH,
} from '../src/ticks.js';
import {
  handleInternalTick, selfDispatcher, INTERNAL_TICK_PATH, INTERNAL_SECRET_HEADER,
} from '../src/internal.js';
import { mskDay, PLUGIN_DAILY_BUDGET } from '../src/economy.js';
import { KIT_FILES } from '../src/generated/kit.js';
import { createDb } from '../src/db.js';
import { handleUpdate } from '../src/router.js';
import { forgetBotRights, MUTED_PERMISSIONS, STANDARD_MEMBER_PERMISSIONS } from '../src/permissions.js';

// ---------- D1 поверх node:sqlite ----------
function createD1() {
  const sqlite = new DatabaseSync(':memory:');
  for (const f of readdirSync('migrations').sort()) sqlite.exec(readFileSync(`migrations/${f}`, 'utf8'));
  const stmt = (sql) => {
    let params = [];
    const s = {
      bind(...p) { params = p; return s; },
      async first() { return sqlite.prepare(sql).get(...params) ?? null; },
      async all() { return { results: sqlite.prepare(sql).all(...params) }; },
      async run() { return s._run(); },
      _run() {
        const info = sqlite.prepare(sql).run(...params);
        return { meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) }, results: [] };
      },
    };
    return s;
  };
  return {
    sqlite,
    prepare: stmt,
    async batch(list) {
      sqlite.exec('BEGIN');
      try { const r = list.map((s) => s._run()); sqlite.exec('COMMIT'); return r; }
      catch (e) { sqlite.exec('ROLLBACK'); throw e; }
    },
  };
}

// ---------- мок Telegram ----------
// Состояние «чата» для опасных разрешений: права бота, админы чата, боты, кто сейчас замучен,
// права чата по умолчанию (getChat).
const BOT_ID = 4242;
const tgChat = {
  botStatus: 'administrator', botCanRestrict: true,
  chatAdmins: new Set(), bots: new Set([BOT_ID]),
  muted: new Map(),          // "chat:user" → until_date
  chatPerms: { can_send_messages: true, can_send_photos: true, can_send_polls: false, can_invite_users: true, can_pin_messages: false },
  getChatFails: false,
  names: new Map(),
};
function createTg(files) {
  const calls = [];
  let msgId = 5000;
  return {
    calls,
    take() { return calls.splice(0); },
    async call(method, params = {}) {
      calls.push({ method, params });
      if (method === 'getMe') return { id: BOT_ID, username: 'vizhu_test_bot', can_read_all_group_messages: true };
      if (['sendMessage', 'sendPhoto', 'sendAnimation', 'sendSticker'].includes(method)) return { message_id: ++msgId };
      if (method === 'getChatMember') {
        const user = { id: params.user_id, is_bot: tgChat.bots.has(params.user_id), first_name: tgChat.names.get(params.user_id) ?? `u${params.user_id}` };
        if (params.user_id === BOT_ID) {
          return { status: tgChat.botStatus, can_restrict_members: tgChat.botCanRestrict, user };
        }
        const inChat = members.has(params.user_id) && allowedForMembers.has(params.chat_id);
        if (inChat && tgChat.chatAdmins.has(params.user_id)) return { status: 'administrator', user };
        if (inChat && tgChat.muted.get(`${params.chat_id}:${params.user_id}`) > Date.now() / 1000) {
          return { status: 'restricted', is_member: true, can_send_messages: false, user };
        }
        return { status: inChat ? 'member' : 'left', user };
      }
      if (method === 'getChat') {
        if (tgChat.getChatFails) throw new TelegramError(method, 400, 'Bad Request: chat not found');
        return { id: params.chat_id, type: 'supergroup', permissions: { ...tgChat.chatPerms } };
      }
      if (method === 'restrictChatMember') {
        const key = `${params.chat_id}:${params.user_id}`;
        if (params.permissions.can_send_messages === false) tgChat.muted.set(key, params.until_date ?? Infinity);
        else tgChat.muted.delete(key);
        return true;
      }
      return true;
    },
    async callMultipart(method, params, f) { calls.push({ method, params, files: Object.keys(f) }); return []; },
    async downloadFile(id) { return files[id]; },
  };
}

// ---------- окружение ----------
const members = new Set([1, 2, 3, 999]);           // кто состоит в рабочем чате
const allowedForMembers = new Set([-100500, -100777]); // рабочий чат (и его id после миграции)
const files = {};
const d1 = createD1();
const tg = createTg(files);
const app = {
  env: { ADMIN_ID: '999' }, tg, db: createDb(d1), QuickJS: await getQuickJS(),
  botUsername: async () => 'vizhu_test_bot',
};

let updateId = 1;
const users = {
  alice: { id: 1, first_name: 'Алиса', username: 'alice' },
  bob: { id: 2, first_name: 'Боб', username: 'bob' },
  eve: { id: 3, first_name: 'Ева', username: 'eve' },
  admin: { id: 999, first_name: 'Админ' },
  stranger: { id: 4, first_name: 'Чужой' },
};
const group = { id: -100500, type: 'supergroup', title: 'Работа' };
const dm = (u) => ({ id: u.id, type: 'private', first_name: u.first_name });

async function send(from, chat, text) {
  const entities = text.startsWith('/') ? [{ type: 'bot_command', offset: 0, length: text.split(/\s/)[0].length }] : undefined;
  await handleUpdate(app, { update_id: updateId++, message: { message_id: updateId, from, chat, date: 1, text, entities } });
  return tg.take();
}
async function upload(from, name, code) {
  const fileId = `file${updateId}`;
  files[fileId] = code;
  await handleUpdate(app, { update_id: updateId++, message: {
    message_id: updateId, from, chat: dm(from), date: 1,
    document: { file_id: fileId, file_name: name, file_size: Buffer.byteLength(code) },
  } });
  return tg.take();
}
async function press(from, chat, data, messageId = 777) {
  await handleUpdate(app, { update_id: updateId++, callback_query: {
    id: `cb${updateId}`, from, data, message: { message_id: messageId, chat, text: 'msg' },
  } });
  return tg.take();
}
const texts = (calls) => calls.filter((c) => c.method === 'sendMessage' || c.method === 'editMessageText').map((c) => c.params.text);
const find = (calls, method) => calls.find((c) => c.method === method);

let passed = 0;
async function test(name, fn) {
  d1.sqlite.exec('DELETE FROM rate_limits'); // лимит частоты — по минутам; тесты идут быстрее
  try { await fn(); passed++; console.log(`✅ ${name}`); }
  catch (e) {
    console.log(`❌ ${name}\n   ${process.env.TEST_VERBOSE ? e.stack : e.stack.split('\n').slice(0, 3).join('\n   ')}`);
    process.exitCode = 1;
  }
}

// ---------- сценарии ----------
const votePlugin = readFileSync('kit/plugin.js', 'utf8');
const plugin = (name, body, extra = '') => `const plugin = { name: '${name}', description: 'тест', ${extra} ${body} };`;

await test('до /allowchat бот молчит в группе и НЕ уходит из неё', async () => {
  const c = await send(users.bob, group, '/plugins');
  assert.equal(c.length, 0);
});

await test('до /allowchat личка закрыта (никто не участник разрешённого чата)', async () => {
  const c = await send(users.alice, dm(users.alice), '/start');
  assert.match(texts(c)[0], /только для участников/);
});

await test('/allowchat не от админа — игнор', async () => {
  assert.equal((await send(users.bob, group, '/allowchat')).length, 0);
});

await test('/allowchat от админа разрешает группу', async () => {
  const c = await send(users.admin, group, '/allowchat');
  assert.match(texts(c)[0], /Чат разрешён/);
});

await test('чужой человек в личке — отказ', async () => {
  const c = await send(users.stranger, dm(users.stranger), '/start');
  assert.match(texts(c)[0], /только для участников/);
  const k = await press(users.stranger, dm(users.stranger), 'core:kit');
  assert.equal(find(k, 'answerCallbackQuery').params.show_alert, true);
  assert.ok(!find(k, 'sendMediaGroup'));
});

await test('бота добавил не админ → выходит и сообщает админу', async () => {
  const foreign = { id: -200, type: 'supergroup', title: 'Чужой чат' };
  await handleUpdate(app, { update_id: updateId++, my_chat_member: {
    chat: foreign, from: users.bob, new_chat_member: { status: 'member' },
  } });
  const c = tg.take();
  assert.ok(find(c, 'leaveChat'));
  assert.ok(c.some((x) => x.params.chat_id === '999' && /пытались добавить/.test(x.params.text)));
});

await test('сообщение из неразрешённой группы → бот выходит', async () => {
  const c = await send(users.bob, { id: -300, type: 'supergroup', title: 'Ещё чат' }, '/plugins');
  assert.ok(find(c, 'leaveChat'));
});

await test('бота добавил админ → чат разрешён автоматически', async () => {
  const second = { id: -400, type: 'supergroup', title: 'Второй чат' };
  await handleUpdate(app, { update_id: updateId++, my_chat_member: {
    chat: second, from: users.admin, new_chat_member: { status: 'member' },
  } });
  tg.take();
  assert.equal(await app.db.isAllowedChat(-400), true);
});

await test('группа → супергруппа: разрешение переезжает на новый id', async () => {
  const oldGroup = { id: -400, type: 'group', title: 'Второй чат' };
  await handleUpdate(app, { update_id: updateId++, message: {
    message_id: 1, chat: oldGroup, date: 1, migrate_to_chat_id: -401,
  } });
  assert.equal(await app.db.isAllowedChat(-401), true);
  assert.equal(await app.db.isAllowedChat(-400), false);
  const c = await send(users.bob, { id: -401, type: 'supergroup', title: 'Второй чат' }, '/plugins');
  assert.ok(!find(c, 'leaveChat'));
});

await test('/start в личке — постоянная клавиатура + меню-экран', async () => {
  const c = await send(users.alice, dm(users.alice), '/start');
  const msgs = c.filter((x) => x.method === 'sendMessage');
  assert.ok(msgs[0].params.reply_markup.keyboard, 'reply-клавиатура');
  assert.ok(!msgs[0].params.reply_markup.keyboard.flat().some((b) => /Админка/.test(b.text)), 'у не-админа нет админки');
  assert.match(msgs[1].params.text, /vizhu memes platform/);
  assert.ok(msgs[1].params.reply_markup.inline_keyboard.length);
});

await test('у админа в клавиатуре есть «Админка»', async () => {
  const c = await send(users.admin, dm(users.admin), '/start');
  assert.ok(c[0].params.reply_markup.keyboard.flat().some((b) => /Админка/.test(b.text)));
});

await test('кнопка клавиатуры «📦 Сделать плагин» → экран, «📥 Получить файлы» → набор', async () => {
  let c = await send(users.alice, dm(users.alice), '📦 Сделать плагин');
  assert.match(texts(c)[0], /Сделать плагин/);
  c = await press(users.alice, dm(users.alice), 'core:kitfiles');
  assert.equal(find(c, 'sendMediaGroup').files.length, KIT_FILES.length);
});

await test('навигация перерисовывает одно сообщение (editMessageText)', async () => {
  const c = await press(users.alice, dm(users.alice), 'core:help');
  assert.ok(find(c, 'editMessageText'));
  assert.ok(!find(c, 'sendMessage'));
});

await test('«⚙️ Админка» не-админу не открывается', async () => {
  const c = await send(users.bob, dm(users.bob), '⚙️ Админка');
  assert.ok(!texts(c).some((t) => /Админка/.test(t)));
  const k = await press(users.bob, dm(users.bob), 'core:adm');
  assert.equal(find(k, 'answerCallbackQuery').params.text, 'Только для админа');
});

await test('/kit — стартовый набор документами', async () => {
  const c = await send(users.alice, dm(users.alice), '/kit');
  const m = find(c, 'sendMediaGroup');
  assert.equal(m.files.length, KIT_FILES.length);
});

await test('загрузка плагина → v1, черновик', async () => {
  const c = await upload(users.alice, 'plugin.js', votePlugin);
  assert.match(texts(c)[0], /my_plugin<\/b> v1 загружен/);
});

await test('тест в личке автора: /vote работает, кнопки с префиксом плагина', async () => {
  const c = await send(users.alice, dm(users.alice), '/vote Пицца?');
  const m = find(c, 'sendMessage');
  assert.match(m.params.text, /Пицца\?/);
  assert.equal(m.params.reply_markup.inline_keyboard[0][0].callback_data, 'p:1:up:1');
});

await test('«🧩 Мои плагины» → список с кнопкой плагина → карточка с «Выкатить»', async () => {
  let c = await send(users.alice, dm(users.alice), '🧩 Мои плагины');
  const list = find(c, 'sendMessage').params;
  assert.match(list.text, /my_plugin/);
  assert.equal(list.reply_markup.inline_keyboard[0][0].callback_data, 'core:my:1');
  c = await press(users.alice, dm(users.alice), 'core:my:1');
  const card = find(c, 'editMessageText').params;
  assert.match(card.text, /\/vote/);
  assert.match(card.reply_markup.inline_keyboard[0][0].text, /Выкатить v1/);
});

await test('неопубликованный плагин не работает в группе', async () => {
  const c = await send(users.bob, group, '/vote Тест');
  assert.equal(c.length, 0);
});

await test('чужой не может опубликовать', async () => {
  const c = await press(users.bob, dm(users.bob), 'core:pub:1:1');
  assert.equal(find(c, 'answerCallbackQuery').params.text, 'Это не твой плагин');
});

await test('публикация → работает в группе, меню команд обновлено', async () => {
  const c = await press(users.alice, dm(users.alice), 'core:pub:1:1');
  const cmds = c.filter((x) => x.method === 'setMyCommands');
  assert.equal(cmds.length, 2);
  assert.ok(cmds[0].params.commands.some((x) => x.command === 'vote'));
  const g = await send(users.bob, group, '/vote@vizhu_test_bot Суши?');
  assert.match(texts(g)[0], /Суши\?/);
});

await test('команда другому боту игнорируется', async () => {
  assert.equal((await send(users.bob, group, '/vote@other_bot X')).length, 0);
});

await test('нажатие кнопки в группе: edit + answer, состояние сохраняется', async () => {
  let c = await press(users.bob, group, 'p:1:up:1');
  assert.match(texts(c)[0], /👍 1/);
  assert.equal(find(c, 'answerCallbackQuery').params.text, 'Ты за 👍');
  c = await press(users.eve, group, 'p:1:down:1');
  assert.match(texts(c)[0], /👍 1   👎 1/);
});

await test('состояние раздельное по чатам', async () => {
  // в личке Алисы голосование #1 — другое (Пицца), в группе #1 — Суши
  const c = await press(users.alice, dm(users.alice), 'p:1:up:1');
  assert.match(texts(c)[0], /Пицца/);
});

await test('чужое имя плагина занять нельзя', async () => {
  const c = await upload(users.bob, 'x.js', votePlugin);
  assert.match(texts(c)[0], /уже занято/);
});

await test('чужую команду занять нельзя', async () => {
  const c = await upload(users.bob, 'x.js', plugin('bob_vote', 'onCommand(ctx){}', "commands: { vote: 'x' },"));
  assert.match(texts(c)[0], /\/vote уже занята/);
});

await test('команду ядра занять нельзя', async () => {
  const c = await upload(users.bob, 'x.js', plugin('bob_x', 'onCommand(ctx){}', "commands: { start: 'x' },"));
  assert.match(texts(c)[0], /зарезервирована/);
});

await test('битый манифест — понятная ошибка', async () => {
  const c = await upload(users.bob, 'x.js', 'const plugin = { name: "Bad Name" };');
  assert.match(texts(c)[0], /не прошёл проверку/);
});

await test('синтаксическая ошибка — понятная ошибка', async () => {
  const c = await upload(users.bob, 'x.js', 'const plugin = {');
  assert.match(texts(c)[0], /SyntaxError/);
});

await test('не .js — отказ', async () => {
  const c = await upload(users.bob, 'x.txt', 'hello');
  assert.match(texts(c)[0], /\.js/);
});

// Злой плагин Евы: бесконечный цикл
const evil = plugin('evil', 'onCommand(ctx){ for(;;){} }', "commands: { hang: 'зависнуть' },");
await test('бесконечный цикл: обрывается, ошибка уходит автору, а не в чат', async () => {
  await upload(users.eve, 'evil.js', evil);
  const p = await app.db.getPluginByName('evil');
  await press(users.eve, dm(users.eve), `core:pub:${p.id}:1`);
  const c = await send(users.bob, group, '/hang');
  const msgs = c.filter((x) => x.method === 'sendMessage');
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].params.chat_id, users.eve.id); // только автору
  assert.match(msgs[0].params.text, /timeout/);
});

await test('после ошибки злого плагина остальные работают', async () => {
  const c = await send(users.bob, group, '/vote Живы?');
  assert.match(texts(c)[0], /Живы\?/);
});

await test('плагин не может писать в другой чат и подделать чужую кнопку', async () => {
  const sneaky = plugin('sneaky', `onCommand(ctx){
    ctx.reply('hi', { buttons: [[{ text: 'x', data: 'up:1' }]], chat_id: 1 });
  }`, "commands: { sneak: 's' },");
  await upload(users.eve, 's.js', sneaky);
  const p = await app.db.getPluginByName('sneaky');
  await press(users.eve, dm(users.eve), `core:pub:${p.id}:1`);
  const c = await send(users.bob, group, '/sneak');
  const m = find(c, 'sendMessage');
  assert.equal(m.params.chat_id, group.id);
  assert.equal(m.params.reply_markup.inline_keyboard[0][0].callback_data, `p:${p.id}:up:1`); // своя, не my_plugin
});

await test('лимит частоты: не больше 20 сообщений в минуту на чат', async () => {
  const spam = plugin('spammer', `onCommand(ctx){ for (let i=0;i<5;i++) ctx.reply('spam'+i); }`, "commands: { spam: 's' },");
  await upload(users.eve, 'sp.js', spam);
  const p = await app.db.getPluginByName('spammer');
  await press(users.eve, dm(users.eve), `core:pub:${p.id}:1`);
  let toGroup = 0;
  for (let i = 0; i < 6; i++) {
    const c = await send(users.bob, group, '/spam');
    toGroup += c.filter((x) => x.method === 'sendMessage' && x.params.chat_id === group.id).length;
  }
  assert.equal(toGroup, 20);
});

await test('слушатель (listen: true) получает обычные сообщения', async () => {
  const echo = plugin('echo', `listen: true, onMessage(ctx){ if (ctx.event.text.includes('мем')) ctx.reply('кто сказал мем?', { replyTo: true }); }`);
  await upload(users.alice, 'e.js', echo);
  const p = await app.db.getPluginByName('echo');
  await press(users.alice, dm(users.alice), `core:pub:${p.id}:1`);
  const c = await send(users.bob, group, 'скиньте мем');
  const m = find(c, 'sendMessage');
  assert.equal(m.params.text, 'кто сказал мем?');
  assert.ok(m.params.reply_parameters);
  assert.equal((await send(users.bob, group, 'обычный текст')).length, 0);
});

await test('новая версия не попадает в чаты до публикации, откат работает', async () => {
  const v2 = votePlugin.replace("'🗳 '", "'🗳 v2 '").replace('`🗳 ${poll.question}', '`🗳v2 ${poll.question}');
  await upload(users.alice, 'plugin.js', v2);
  let c = await send(users.bob, group, '/vote A');
  assert.doesNotMatch(texts(c)[0], /🗳v2/);
  c = await send(users.alice, dm(users.alice), '/vote A');
  assert.match(texts(c)[0], /🗳v2/);               // автор в личке видит v2
  await press(users.alice, dm(users.alice), 'core:pub:1:2');
  c = await send(users.bob, group, '/vote B');
  assert.match(texts(c)[0], /🗳v2/);
  await press(users.alice, dm(users.alice), 'core:rb:1');
  c = await send(users.bob, group, '/vote C');
  assert.doesNotMatch(texts(c)[0], /🗳v2/);
});

await test('зависшие запуски (убитые платформой): 3 страйка → автоотключение', async () => {
  const p = await app.db.getPluginByName('spammer');
  for (let i = 0; i < 3; i++) {
    d1.sqlite.prepare('INSERT INTO runs (plugin_id, update_id, started_at) VALUES (?, ?, ?)').run(p.id, 90000 + i, 1);
  }
  const c = await send(users.bob, group, '/vote D'); // любой апдейт запускает уборку
  assert.ok(c.some((x) => x.params.chat_id === users.eve.id && /автоматически выключен/.test(x.params.text)));
  const after = await app.db.getPluginByName('spammer');
  assert.equal(after.disabled, 1);
  assert.equal((await send(users.bob, group, '/spam')).length, 0);
});

await test('админ: /kill и /revive, не-админ не может', async () => {
  let c = await send(users.bob, dm(users.bob), '/kill evil');
  assert.match(texts(c)[0], /только для админа/);
  c = await send(users.admin, dm(users.admin), '/kill evil');
  assert.ok(texts(c).some((t) => /«evil» выключен/.test(t)));
  assert.ok(c.some((x) => x.params.chat_id === users.eve.id));
  // автор не может включить то, что выключил админ
  const p = await app.db.getPluginByName('evil');
  c = await press(users.eve, dm(users.eve), `core:on:${p.id}`);
  assert.match(find(c, 'answerCallbackQuery').params.text, /админ/);
});

await test('удаление плагина автором чистит всё', async () => {
  const p = await app.db.getPluginByName('echo');
  await press(users.alice, dm(users.alice), `core:delok:${p.id}`);
  assert.equal(await app.db.getPluginByName('echo'), null);
  const left = d1.sqlite.prepare('SELECT COUNT(*) AS n FROM plugin_versions WHERE plugin_id = ?').get(p.id).n;
  assert.equal(left, 0);
});

await test('админка кнопками: выключить чужой плагин, автору приходит уведомление', async () => {
  const p = await app.db.getPluginByName('sneaky');
  const c = await press(users.admin, dm(users.admin), `core:admoff:${p.id}`);
  assert.match(find(c, 'editMessageText').params.text, /выключен/);
  assert.ok(c.some((x) => x.params.chat_id === users.eve.id && /Админ выключил/.test(x.params.text)));
  assert.equal((await app.db.getPlugin(p.id)).disabled, 1);
});

await test('«📋 Все плагины» → карточка плагина', async () => {
  let c = await send(users.bob, dm(users.bob), '📋 Все плагины');
  assert.match(texts(c)[0], /my_plugin/);
  c = await press(users.bob, dm(users.bob), 'core:info:1');
  assert.match(find(c, 'editMessageText').params.text, /Автор: Алиса/);
});

await test('/plugins в группе показывает опубликованные плагины', async () => {
  const c = await send(users.bob, group, '/plugins');
  assert.match(texts(c)[0], /my_plugin/);
  assert.doesNotMatch(texts(c)[0], /spammer/); // выключен
});

// ---------- экономика ----------
const econUsers = {
  dan: { id: 10, first_name: 'Дэн' },
  fay: { id: 11, first_name: 'Фая' },
  gus: { id: 12, first_name: 'Гус' }, // никогда не пишет в группу → кошелька нет
};
members.add(econUsers.dan.id); // чтобы Дэн мог писать боту в личку
const q = (sql, ...p) => d1.sqlite.prepare(sql).get(...p);
const bal = (id) => q('SELECT balance FROM wallets WHERE user_id = ?', id)?.balance ?? null;
const ledgerCount = () => q('SELECT COUNT(*) AS n FROM coin_ledger').n;
const pluginReply = (calls) => texts(calls).find((t) => t.startsWith('r='));

await test('экономика: первое сообщение в группе → кошелёк 100 (+ бонус дня)', async () => {
  assert.equal(bal(econUsers.dan.id), null);
  const c = await send(econUsers.dan, group, 'привет');
  assert.equal(c.length, 0); // молча
  const w = q('SELECT * FROM wallets WHERE user_id = ?', econUsers.dan.id);
  assert.equal(w.name, 'Дэн');
  assert.equal(w.balance, 110);
  assert.equal(w.last_bonus_day, mskDay());
  const rows = d1.sqlite.prepare('SELECT delta, balance_after, plugin_id, reason FROM coin_ledger WHERE user_id = ? ORDER BY id').all(econUsers.dan.id);
  assert.deepEqual(rows.map((r) => [r.delta, r.balance_after, r.plugin_id, r.reason]),
    [[100, 100, null, 'Стартовый капитал'], [10, 110, null, 'Ежедневный бонус']]);
});

await test('экономика: ежедневный бонус — один раз в день', async () => {
  await send(econUsers.dan, group, 'ещё');
  assert.equal(bal(econUsers.dan.id), 110);
  d1.sqlite.prepare('UPDATE wallets SET last_bonus_day = last_bonus_day - 1 WHERE user_id = ?').run(econUsers.dan.id);
  await send(econUsers.dan, group, 'новый день');
  assert.equal(bal(econUsers.dan.id), 120);
  await send(econUsers.dan, group, 'и снова');
  assert.equal(bal(econUsers.dan.id), 120);
  assert.equal(await app.db.claimDailyBonus(econUsers.dan.id, mskDay()), false);
  await send(econUsers.fay, group, 'привет');
  assert.equal(bal(econUsers.fay.id), 110);
});

await test('экономика: в личке кошелёк не создаётся', async () => {
  await send(users.alice, dm(users.alice), '/whoami');
  assert.equal(bal(users.alice.id), null);
});

const bankCode = `const plugin = {
  name: 'bank', description: 'тест экономики',
  commands: { bbet: 'ставка', bgift: 'награда', bpay: 'перевод', bach: 'ачивка', bbad: 'плохая сумма', bmulti: 'всё сразу' },
  achievements: { first_win: { title: 'Первая победа', emoji: '🥇', description: 'Выиграть' } },
  onCommand(ctx) {
    const a = ctx.event.argv; const c = ctx.coins; const cmd = ctx.event.command; let r;
    if (cmd === 'bbet') r = c.charge(Number(a[0]), 'ставка');
    if (cmd === 'bgift') r = c.reward(Number(a[0]), Number(a[1]), 'подарок');
    if (cmd === 'bpay') r = c.transfer(Number(a[0]), Number(a[1]), 'перевод');
    if (cmd === 'bach') r = ctx.achieve(Number(a[0]), a[1]);
    if (cmd === 'bbad') r = c.charge(Number(a[0]));
    if (cmd === 'bmulti') r = c.charge(Number(a[0]), 'ставка') && c.reward(Number(a[1]), Number(a[2]), 'выигрыш')
      && ctx.achieve(Number(a[1]), 'first_win');
    ctx.state.calls = (ctx.state.calls || 0) + 1;
    ctx.reply('r=' + r + ' bal=' + c.balance + ' left=' + c.budgetLeft);
  },
  onCallback(ctx) {
    const ok = ctx.coins.charge(Number(ctx.event.data), 'кнопка');
    ctx.state.calls = (ctx.state.calls || 0) + 1;
    ctx.edit('charged ' + ok);
  },
};`;
let bankId;
const calls = () => JSON.parse(q('SELECT data FROM plugin_state WHERE plugin_id = ? AND chat_id = ?', bankId, group.id)?.data ?? '{}').calls ?? 0;
const spent = () => q('SELECT spent FROM plugin_budget WHERE plugin_id = ? AND chat_id = ?', bankId, group.id)?.spent ?? 0;

await test('экономика: плагин с achievements загружается и публикуется', async () => {
  const c = await upload(users.alice, 'bank.js', bankCode);
  assert.match(texts(c)[0], /bank<\/b> v1 загружен/);
  bankId = (await app.db.getPluginByName('bank')).id;
  const v = await app.db.getVersion(bankId, 1);
  assert.deepEqual(v.manifest.achievements, { first_win: { title: 'Первая победа', emoji: '🥇', description: 'Выиграть' } });
  await press(users.alice, dm(users.alice), `core:pub:${bankId}:1`);
});

await test('экономика: charge в группе списывает и пишет журнал', async () => {
  const c = await send(econUsers.dan, group, '/bbet 10');
  assert.equal(pluginReply(c), 'r=true bal=110 left=200');
  assert.equal(bal(econUsers.dan.id), 110);
  const l = q('SELECT * FROM coin_ledger WHERE user_id = ? ORDER BY id DESC LIMIT 1', econUsers.dan.id);
  assert.deepEqual([l.delta, l.balance_after, l.plugin_id, l.chat_id, l.reason], [-10, 110, bankId, group.id, 'ставка']);
});

await test('экономика: charge больше баланса → false в песочнице, ничего не списано', async () => {
  const before = ledgerCount();
  const c = await send(econUsers.dan, group, '/bbet 1000');
  assert.equal(pluginReply(c), 'r=false bal=110 left=200');
  assert.equal(bal(econUsers.dan.id), 110);
  assert.equal(ledgerCount(), before);
});

await test('экономика: reward и transfer в группе', async () => {
  let c = await send(econUsers.dan, group, '/bgift 11 50');
  assert.equal(pluginReply(c), 'r=true bal=110 left=150');
  assert.equal(bal(econUsers.fay.id), 160);
  assert.equal(spent(), 50);
  c = await send(econUsers.dan, group, '/bpay 11 20');
  assert.equal(pluginReply(c), 'r=true bal=90 left=150');
  assert.equal(bal(econUsers.dan.id), 90);
  assert.equal(bal(econUsers.fay.id), 180);
  const rows = d1.sqlite.prepare("SELECT user_id, delta FROM coin_ledger WHERE reason = 'перевод' ORDER BY id").all();
  assert.deepEqual(rows.map((r) => [r.user_id, r.delta]), [[10, -20], [11, 20]]);
  c = await send(econUsers.dan, group, '/bpay 10 5'); // самому себе
  assert.equal(pluginReply(c), 'r=false bal=90 left=150');
  // reward самому себе виден в ctx.coins.balance сразу
  c = await send(econUsers.dan, group, '/bgift 10 1');
  assert.equal(pluginReply(c), 'r=true bal=91 left=149');
  assert.equal(bal(econUsers.dan.id), 91);
});

await test('экономика: дневной бюджет наград 200 — сверх него reward → false', async () => {
  let c = await send(econUsers.dan, group, '/bgift 11 149');
  assert.equal(pluginReply(c), 'r=true bal=91 left=0');
  c = await send(econUsers.dan, group, '/bgift 11 1');
  assert.equal(pluginReply(c), 'r=false bal=91 left=0');
  assert.equal(spent(), PLUGIN_DAILY_BUDGET);
  assert.equal(bal(econUsers.fay.id), 329);
  // новый день — бюджет снова полный
  d1.sqlite.prepare('UPDATE plugin_budget SET day = day - 1 WHERE plugin_id = ?').run(bankId);
  c = await send(econUsers.dan, group, '/bgift 11 1');
  assert.equal(pluginReply(c), 'r=true bal=91 left=199');
  assert.equal(spent(), 1);
});

await test('экономика: бюджет защищён и на сервере (applyEconomy, всё или ничего)', async () => {
  d1.sqlite.prepare('UPDATE plugin_budget SET spent = 195 WHERE plugin_id = ?').run(bankId);
  const before = [ledgerCount(), bal(econUsers.fay.id), bal(econUsers.dan.id)];
  const r = await app.db.applyEconomy({
    pluginId: bankId, chatId: group.id, fromId: econUsers.dan.id, day: mskDay(),
    ops: [{ type: 'charge', amount: 1, reason: '' }, { type: 'reward', userId: 11, amount: 10, reason: '' }],
    state: { calls: 999 },
  });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'insufficient');
  assert.deepEqual([ledgerCount(), bal(econUsers.fay.id), bal(econUsers.dan.id)], before);
  assert.equal(spent(), 195);
  assert.notEqual(calls(), 999);
  assert.equal(q('SELECT COUNT(*) AS n FROM econ_guard').n, 0);
  d1.sqlite.prepare('UPDATE plugin_budget SET spent = 1 WHERE plugin_id = ?').run(bankId);
});

await test('экономика: ачивка — необъявленная → false; выдаётся один раз + объявление', async () => {
  let c = await send(econUsers.dan, group, '/bach 11 nope');
  assert.equal(pluginReply(c), 'r=false bal=91 left=199');
  assert.equal(texts(c).length, 1);
  c = await send(econUsers.dan, group, '/bach 11 first_win');
  assert.equal(pluginReply(c), 'r=true bal=91 left=199');
  assert.ok(texts(c).includes('🏆 Фая получает ачивку «🥇 Первая победа» от плагина bank'));
  c = await send(econUsers.dan, group, '/bach 11 first_win');
  assert.equal(pluginReply(c), 'r=true bal=91 left=199');
  assert.equal(texts(c).length, 1); // без повторного объявления
  const list = await app.db.listAchievements(11);
  assert.equal(list.length, 1);
  assert.equal(list[0].pluginName, 'bank');
  assert.equal(list[0].title, 'Первая победа');
  assert.equal(list[0].emoji, '🥇');
  assert.equal(list[0].chatId, group.id);
});

await test('экономика: получатель без кошелька → ничего не применено, понятное сообщение', async () => {
  const before = [ledgerCount(), spent(), calls()];
  let c = await send(econUsers.dan, group, '/bgift 12 5');
  assert.ok(!pluginReply(c));
  assert.deepEqual(texts(c), ['💸 Получатель ещё не писал в чат — ему нельзя передать монеты/ачивку — ничего не произошло.']);
  c = await send(econUsers.dan, group, '/bach 12 first_win');
  assert.ok(!pluginReply(c));
  assert.deepEqual([ledgerCount(), spent(), calls()], before);
  assert.equal(bal(econUsers.gus.id), null); // кошелёк не создан
  assert.equal((await app.db.listAchievements(12)).length, 0);
});

/** Подменяет getBudgetLeft (вызывается после загрузки баланса), чтобы «другой запрос» успел потратить монеты. */
async function withRace(userId, newBalance, fn) {
  const orig = app.db.getBudgetLeft;
  app.db.getBudgetLeft = async (...a) => {
    const r = await orig(...a);
    d1.sqlite.prepare('UPDATE wallets SET balance = ? WHERE user_id = ?').run(newBalance, userId);
    return r;
  };
  try { return await fn(); } finally { app.db.getBudgetLeft = orig; }
}

await test('экономика: гонка — баланс упал между загрузкой и применением → всё или ничего', async () => {
  const before = [ledgerCount(), spent(), calls(), bal(econUsers.fay.id)];
  const c = await withRace(econUsers.dan.id, 3, () => send(econUsers.dan, group, '/bmulti 10 11 5'));
  assert.ok(!pluginReply(c)); // сообщение плагина не отправлено
  assert.deepEqual(texts(c), ['💸 Не хватает монет — ничего не произошло.']);
  assert.deepEqual([ledgerCount(), spent(), calls(), bal(econUsers.fay.id)], before); // ни reward, ни бюджет, ни state
  assert.equal(bal(econUsers.dan.id), 3);
  assert.ok(!c.some((x) => x.params.chat_id === users.alice.id)); // автору — не ошибка
});

await test('экономика: гонка в onCallback → алерт «Не хватает монет», без edit', async () => {
  d1.sqlite.prepare('UPDATE wallets SET balance = 100 WHERE user_id = ?').run(econUsers.dan.id);
  const before = [ledgerCount(), calls()];
  const c = await withRace(econUsers.dan.id, 2, () => press(econUsers.dan, group, `p:${bankId}:5`));
  assert.ok(!find(c, 'editMessageText'));
  const a = find(c, 'answerCallbackQuery').params;
  assert.equal(a.text, 'Не хватает монет');
  assert.equal(a.show_alert, true);
  assert.deepEqual([ledgerCount(), calls()], before);
  d1.sqlite.prepare('UPDATE wallets SET balance = 100 WHERE user_id = ?').run(econUsers.dan.id);
  const ok = await press(econUsers.dan, group, `p:${bankId}:5`);
  assert.equal(find(ok, 'editMessageText').params.text, 'charged true');
  assert.equal(bal(econUsers.dan.id), 95);
});

await test('экономика: в личке операции симулируются, не применяются', async () => {
  const before = [ledgerCount(), bal(econUsers.fay.id)];
  let c = await send(users.alice, dm(users.alice), '/bmulti 10 11 5');
  const t = texts(c);
  assert.equal(t[0], 'r=true bal=90 left=195'); // стартовые 100 (кошелька нет), reward 5 из бюджета 200
  assert.equal(t[1], '🧪 Тест: монеты в личке не двигаются. Было бы: −10 у Алиса (ставка), +5 → Фая (выигрыш), ' +
    '🏆 «🥇 Первая победа» → Фая\n⚠️ В чате это не сработало бы: Алиса ещё не писал(и) в чат.');
  assert.deepEqual([ledgerCount(), bal(econUsers.fay.id)], before);
  assert.equal(bal(users.alice.id), null);
  // опубликованный плагин в личке не-автора — тоже симуляция
  c = await send(econUsers.dan, dm(econUsers.dan), '/bpay 11 7');
  assert.equal(texts(c)[0], 'r=true bal=88 left=200');
  assert.equal(texts(c)[1], '🧪 Тест: монеты в личке не двигаются. Было бы: Дэн → Фая: 7 (перевод)');
  assert.equal(bal(econUsers.dan.id), 95);
});

await test('экономика: некорректная сумма → ошибка плагина автору', async () => {
  const c = await send(econUsers.dan, group, '/bbad 1.5');
  assert.ok(!pluginReply(c));
  const toAuthor = c.filter((x) => x.params.chat_id === users.alice.id);
  assert.equal(toAuthor.length, 1);
  assert.match(toAuthor[0].params.text, /TypeError: ctx\.coins\.charge\(\): amount/);
  assert.ok(!c.some((x) => x.params.chat_id === group.id));
});

await test('экономика: песочница — проверки аргументов, лимит операций, локальный учёт', async () => {
  const run = (body, econ, event = {}) => runPlugin(app.QuickJS,
    `const plugin = { name: 'u', description: 'u', commands: { u: 'u' },
       achievements: { win: { title: 'W', emoji: '⭐' } }, onCommand(ctx) { ${body} } };`,
    'onCommand', { type: 'command', chat: { id: 1, type: 'private' }, from: { id: 7, name: 'X' }, ...event }, {}, LIMITS, econ);
  const err = (body, re) => assert.throws(() => run(body, { balance: 100, budgetLeft: 100 }),
    (e) => e instanceof PluginError && e.kind === 'runtime' && re.test(e.message));
  err('ctx.coins.charge(0)', /TypeError.*amount/);
  err('ctx.coins.charge(1001)', /TypeError.*amount/);
  err("ctx.coins.charge('5')", /TypeError.*amount/);
  err('ctx.coins.reward(-1, 5)', /TypeError.*userId/);
  err('ctx.coins.reward(1.5, 5)', /TypeError.*userId/);
  err("ctx.coins.charge(1, 'x'.repeat(101))", /TypeError.*reason/);
  err('ctx.coins.charge(1, 5)', /TypeError.*reason/);
  err("ctx.achieve('7', 'win')", /TypeError.*userId/);
  err('for (let i = 0; i < 11; i++) ctx.coins.charge(1)', /не больше 10/);
  // по умолчанию econ = { balance: 0, budgetLeft: 0 }
  const r0 = runPlugin(app.QuickJS, "const plugin = { name: 'u', description: 'u', commands: { u: 'u' }, " +
    'onCommand(ctx) { ctx.state.r = [ctx.coins.charge(1), ctx.coins.reward(2, 1), ctx.coins.balance, ctx.coins.budgetLeft]; } };',
    'onCommand', { type: 'command', chat: { id: 1 }, from: { id: 7 } }, {});
  assert.deepEqual(r0.state.r, [false, false, 0, 0]);
  // reply/edit/answer по-прежнему не больше 5
  assert.throws(() => run('for (let i = 0; i < 6; i++) ctx.reply("x")', {}),
    (e) => e instanceof PluginError && e.kind === 'bad_output' && /5 действий/.test(e.message));
});

await test('экономика: операции экономики не входят в лимит 5 действий; порядок сохраняется', async () => {
  const r = runPlugin(app.QuickJS,
    `const plugin = { name: 'u', description: 'u', commands: { u: 'u' }, achievements: { win: { title: 'W', emoji: '⭐' } },
      onCommand(ctx) {
        ctx.reply('a'); ctx.coins.charge(30, '  ставка  '); ctx.coins.transfer(7, 1); ctx.coins.transfer(8, 80);
        ctx.coins.transfer(8, 70); ctx.coins.reward(7, 60); ctx.coins.reward(9, 50); ctx.achieve(8, 'win'); ctx.achieve(8, 'lose');
        ctx.state.r = [ctx.coins.balance, ctx.coins.budgetLeft];
        for (let i = 0; i < 4; i++) ctx.reply('x' + i);
      } };`,
    'onCommand', { type: 'command', chat: { id: 1 }, from: { id: 7 } }, {}, LIMITS, { balance: 100, budgetLeft: 100 });
  assert.deepEqual(r.state.r, [60, 40]);
  assert.deepEqual(r.actions.map((a) => a.type),
    ['reply', 'charge', 'transfer', 'reward', 'achieve', 'reply', 'reply', 'reply', 'reply']);
  assert.deepEqual(r.actions[1], { type: 'charge', amount: 30, reason: 'ставка' });
  assert.deepEqual(r.actions[2], { type: 'transfer', toUserId: 8, amount: 70, reason: '' });
  assert.deepEqual(r.actions[3], { type: 'reward', userId: 7, amount: 60, reason: '' });
  assert.deepEqual(r.actions[4], { type: 'achieve', userId: 8, key: 'win' });
});

await test('экономика: проверка plugin.achievements в манифесте', async () => {
  const base = { name: 'ach', description: 'x', commands: { a: 'a' }, handlers: ['onCommand'] };
  const bad = (achievements, re) => assert.throws(() => validateManifest({ ...base, achievements }),
    (e) => e instanceof PluginError && e.kind === 'bad_manifest' && re.test(e.message));
  assert.deepEqual(validateManifest(base).achievements, {});
  bad([], /achievements/);
  bad('x', /achievements/);
  bad(Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`a${i}`, { title: 't', emoji: '⭐' }])), /20/);
  bad({ Bad: { title: 't', emoji: '⭐' } }, /ключ/);
  bad({ a: 'x' }, /объект/);
  bad({ a: { title: '', emoji: '⭐' } }, /title/);
  bad({ a: { title: 'x'.repeat(41), emoji: '⭐' } }, /title/);
  bad({ a: { title: 't', emoji: '' } }, /emoji/);
  bad({ a: { title: 't', emoji: '123456789' } }, /emoji/);
  bad({ a: { title: 't', emoji: '⭐', description: 5 } }, /description/);
  bad({ a: { title: 't', emoji: '⭐', description: 'x'.repeat(101) } }, /description/);
  assert.deepEqual(validateManifest({ ...base, achievements: { a_1: { title: ' Т ', emoji: '👨‍👩‍👧' } } }).achievements,
    { a_1: { title: 'Т', emoji: '👨‍👩‍👧', description: '' } });
  const c = await upload(users.bob, 'x.js', plugin('bob_ach', 'onCommand(ctx){}', "commands: { bach2: 'x' }, achievements: { X: { title: 't', emoji: '⭐' } },"));
  assert.match(texts(c)[0], /не прошёл проверку/);
});

await test('экономика: интерфейсные выборки (topBalances, recentLedger, getWalletNames)', async () => {
  const top = await app.db.topBalances(2);
  assert.equal(top[0].user_id, econUsers.fay.id);
  assert.equal(top.length, 2);
  const led = await app.db.recentLedger(econUsers.fay.id, 3);
  assert.equal(led.length, 3);
  assert.ok(led[0].id > led[1].id);
  assert.equal(led[0].plugin_name, 'bank');
  const names = await app.db.getWalletNames([10, 11, 12]);
  assert.equal(names.get(10), 'Дэн');
  assert.equal(names.has(12), false);
});

// ---------- интерфейс чата: /profile, /top, /menu, /give ----------
async function sendReply(from, chat, text, replyFrom, extra = {}) {
  const entities = text.startsWith('/') ? [{ type: 'bot_command', offset: 0, length: text.split(/\s/)[0].length }] : undefined;
  await handleUpdate(app, { update_id: updateId++, message: {
    message_id: updateId, from, chat, date: 1, text, entities,
    reply_to_message: { message_id: 1, from: replyFrom, chat, date: 1, text: 'оригинал', ...extra },
  } });
  return tg.take();
}
const answers = (calls) => calls.filter((c) => c.method === 'answerCallbackQuery');
const groupCommands = (calls) => calls.find((c) => c.method === 'setMyCommands' && c.params.scope.type === 'all_group_chats')?.params.commands;
const opLines = (text) => text.split('\n').filter((l) => l.startsWith('<code>'));
const now = () => Math.floor(Date.now() / 1000);

await test('меню «/» в группе: menu, profile, top, give, vote_off, plugins, затем команды плагинов; в личке — только start', async () => {
  const c = await press(users.alice, dm(users.alice), 'core:pub:1:1'); // любое действие, вызывающее syncCommands
  const g = groupCommands(c);
  assert.deepEqual(g.slice(0, 6).map((x) => x.command), ['menu', 'profile', 'top', 'give', 'vote_off', 'plugins']);
  assert.ok(g.some((x) => x.command === 'give') && g.some((x) => x.command === 'vote_off'));
  assert.ok(g.some((x) => x.command === 'vote'));
  const priv = c.find((x) => x.method === 'setMyCommands' && x.params.scope.type === 'all_private_chats').params.commands;
  assert.equal(priv[0].command, 'start');
  assert.ok(!priv.some((x) => ['menu', 'profile', 'top', 'give', 'vote_off'].includes(x.command)));
});

await test('новые команды ядра нельзя занять плагином', async () => {
  for (const cmd of ['menu', 'profile', 'top', 'give', 'vote_off']) {
    const c = await upload(users.bob, 'x.js', plugin('bob_core', 'onCommand(ctx){}', `commands: { ${cmd}: 'x' },`));
    assert.match(texts(c)[0], /зарезервирована/, cmd);
  }
});

await test('/profile в группе: свой профиль — баланс, место, ачивки, 5 операций', async () => {
  const c = await send(econUsers.fay, group, '/profile');
  const m = find(c, 'sendMessage').params;
  assert.equal(m.parse_mode, 'HTML');
  assert.ok(m.reply_parameters);
  const rank = await app.db.walletRank(econUsers.fay.id);
  assert.match(m.text, /👤 <b>Фая<\/b>/);
  assert.ok(m.text.includes(`💰 ${bal(econUsers.fay.id)} · место ${rank.place} из ${rank.total}`));
  assert.match(m.text, /<i>bank<\/i>: 🥇 Первая победа/);
  const ops = opLines(m.text);
  assert.equal(ops.length, 5);
  assert.match(ops[0], /^<code>[+−]\d+<\/code> · (ядро|bank)/);
});

await test('/profile ответом — профиль того, кому ответили; операции ядра подписаны «ядро»', async () => {
  const c = await sendReply(econUsers.fay, group, '/profile', econUsers.dan);
  const t = texts(c)[0];
  assert.match(t, /👤 <b>Дэн<\/b>/);
  assert.match(t, /Ачивок пока нет/);
  // у нового кошелька видно «ядро»
  const newbie = { id: 30, first_name: '<b>Новичок</b>' };
  await send(newbie, group, 'привет');
  const n = texts(await send(newbie, group, '/profile'))[0];
  assert.match(n, /&lt;b&gt;Новичок&lt;\/b&gt;/); // имя экранировано
  assert.deepEqual(opLines(n), ['<code>+10</code> · ядро · Ежедневный бонус', '<code>+100</code> · ядро · Стартовый капитал']);
});

await test('/profile ответом человеку без кошелька → «ещё не писал в чат»', async () => {
  const c = await sendReply(econUsers.dan, group, '/profile', econUsers.gus);
  assert.equal(texts(c)[0], 'Гус ещё не писал в чат');
  assert.equal(bal(econUsers.gus.id), null);
  // служебный «ответ» в форумной теме — не ответ: показываем свой профиль
  const f = await sendReply(econUsers.dan, group, '/profile', econUsers.gus, { forum_topic_created: { name: 't' } });
  assert.match(texts(f)[0], /👤 <b>Дэн<\/b>/);
});

await test('личка: кнопка «👤 Профиль» — профиль с 15 операциями; /start показывает кнопку', async () => {
  let c = await send(econUsers.dan, dm(econUsers.dan), '/start');
  assert.ok(c[0].params.reply_markup.keyboard.flat().some((b) => b.text === '👤 Профиль'));
  assert.ok(c[1].params.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 'core:profile'));
  for (let i = 0; i < 12; i++) {
    await app.db.applyEconomy({ pluginId: null, chatId: group.id, fromId: null, day: mskDay(),
      ops: [{ type: 'reward', userId: econUsers.dan.id, amount: 1, reason: 'тест' }] });
  }
  c = await send(econUsers.dan, dm(econUsers.dan), '👤 Профиль');
  const t = texts(c)[0];
  assert.match(t, /👤 <b>Дэн<\/b>/);
  const total = q('SELECT COUNT(*) AS n FROM coin_ledger WHERE user_id = ?', econUsers.dan.id).n;
  assert.ok(total > 15);
  assert.equal(opLines(t).length, 15);
  c = await press(econUsers.dan, dm(econUsers.dan), 'core:profile');
  assert.equal(opLines(find(c, 'editMessageText').params.text).length, 15);
  // без кошелька
  c = await send(users.alice, dm(users.alice), '👤 Профиль');
  assert.match(texts(c)[0], /Ты ещё не писал в чат/);
});

await test('/top: 10 мест с медалями + место вызывающего вне топа', async () => {
  for (let i = 0; i < 12; i++) {
    await app.db.ensureWallet(100 + i, `Богач ${i}`);
    d1.sqlite.prepare('UPDATE wallets SET balance = ? WHERE user_id = ?').run(5000 + i, 100 + i);
  }
  let c = await send(econUsers.dan, group, '/top');
  const lines = texts(c)[0].split('\n');
  assert.equal(lines[0], '🏆 <b>Самые богатые</b>');
  assert.equal(lines[2], '🥇 Богач 11 — 5011 💰');
  assert.equal(lines[3], '🥈 Богач 10 — 5010 💰');
  assert.equal(lines[4], '🥉 Богач 9 — 5009 💰');
  assert.equal(lines[11], '10. Богач 2 — 5002 💰');
  const rank = await app.db.walletRank(econUsers.dan.id);
  assert.ok(rank.place > 12);
  assert.equal(lines.at(-1), `${rank.place}. ты — ${bal(econUsers.dan.id)} 💰`);
  // в топе — без лишней строки
  c = await send({ id: 111, first_name: 'Богач 11' }, group, '/top');
  assert.ok(!texts(c)[0].includes('ты —'));
  // в личке тоже работает
  c = await send(econUsers.dan, dm(econUsers.dan), '/top');
  assert.match(texts(c)[0], /🥇 Богач 11/);
});

const tipCode = plugin('tipjar', `onCommand(ctx){
  const ok = ctx.coins.charge(3, 'чаевые');
  ctx.reply('спасибо, ' + ctx.event.from.name + ' ok=' + ok + ' msg=' + ctx.event.messageId + ' cmd=' + ctx.event.command +
    ' args=[' + ctx.event.args + '] type=' + ctx.event.type + ' chat=' + ctx.event.chat.id, { replyTo: true });
}`, "commands: { tip: 'Оставить чаевые разработчикам этого прекрасного бота' },");
let tipId;

await test('/menu: кнопки команд всех живых плагинов, по 3 в ряд, подписи ≤ 30 символов', async () => {
  await upload(users.eve, 'tip.js', tipCode);
  tipId = (await app.db.getPluginByName('tipjar')).id;
  await press(users.eve, dm(users.eve), `core:pub:${tipId}:1`);
  const c = await send(econUsers.dan, group, '/menu');
  const m = find(c, 'sendMessage').params;
  assert.equal(m.text, '🧩 Плагины');
  const kb = m.reply_markup.inline_keyboard;
  const all = kb.flat();
  assert.ok(kb.every((row) => row.length <= 3));
  assert.ok(all.every((b) => b.text.length <= 30));
  assert.ok(all.some((b) => b.callback_data === `menu:${bankId}:bbet`));
  assert.ok(all.some((b) => b.callback_data === 'menu:1:vote'));
  const tip = all.find((b) => b.callback_data === `menu:${tipId}:tip`);
  assert.equal(tip.text, 'Оставить чаевые разработчикам…');
  assert.ok(!all.some((b) => /spam|hang|sneak/.test(b.callback_data))); // выключенные не показываем
});

await test('/menu: нажатие запускает onCommand от имени нажавшего, экономика работает, callback отвечен один раз', async () => {
  const before = bal(econUsers.fay.id);
  const c = await press(econUsers.fay, group, `menu:${tipId}:tip`, 4242);
  assert.equal(answers(c).length, 1);
  const r = find(c, 'sendMessage').params;
  assert.equal(r.text, `спасибо, Фая ok=true msg=4242 cmd=tip args=[] type=command chat=${group.id}`);
  assert.equal(r.reply_parameters.message_id, 4242); // ответ на сообщение меню
  assert.equal(bal(econUsers.fay.id), before - 3);
  const l = q('SELECT * FROM coin_ledger WHERE user_id = ? ORDER BY id DESC LIMIT 1', econUsers.fay.id);
  assert.deepEqual([l.delta, l.plugin_id, l.chat_id, l.reason], [-3, tipId, group.id, 'чаевые']);
  assert.equal(q('SELECT COUNT(*) AS n FROM runs').n, 0); // метка выполнения снята
  // не хватает монет → charge() вернул false, ничего не списано, callback всё равно отвечен один раз
  d1.sqlite.prepare('UPDATE wallets SET balance = 1 WHERE user_id = ?').run(econUsers.fay.id);
  const poor = await press(econUsers.fay, group, `menu:${tipId}:tip`, 4242);
  assert.equal(answers(poor).length, 1);
  assert.match(texts(poor)[0], /^спасибо, Фая ok=false /);
  assert.equal(bal(econUsers.fay.id), 1);
  // гонка: баланс упал между загрузкой и применением → «Не хватает монет» в чат, callback — один раз
  d1.sqlite.prepare('UPDATE wallets SET balance = 50 WHERE user_id = ?').run(econUsers.fay.id);
  const race = await withRace(econUsers.fay.id, 1, () => press(econUsers.fay, group, `menu:${tipId}:tip`, 4242));
  assert.equal(answers(race).length, 1);
  assert.deepEqual(texts(race), ['💸 Не хватает монет — ничего не произошло.']);
  assert.equal(bal(econUsers.fay.id), 1);
  d1.sqlite.prepare('UPDATE wallets SET balance = ? WHERE user_id = ?').run(before - 3, econUsers.fay.id);
});

await test('/menu: выключенный плагин / чужая команда / мусор → «Плагин недоступен», один ответ', async () => {
  const spam = await app.db.getPluginByName('spammer');
  for (const data of [`menu:${spam.id}:spam`, `menu:${tipId}:vote`, `menu:${tipId}:constructor`, 'menu:x:y']) {
    const c = await press(econUsers.dan, group, data);
    assert.equal(answers(c).length, 1, data);
    assert.equal(answers(c)[0].params.text, 'Плагин недоступен', data);
    assert.ok(!find(c, 'sendMessage'), data);
  }
});

await test('/menu: больше 24 кнопок → листание ◀️ ▶️ редактирует сообщение', async () => {
  const ids = [];
  for (let n = 1; n <= 3; n++) {
    const cmds = Array.from({ length: 10 }, (_, i) => `m${n}${String.fromCharCode(97 + i)}: 'команда ${n}-${i}'`).join(', ');
    await upload(users.eve, 'm.js', plugin(`many${n}`, 'onCommand(ctx){ ctx.reply("ok") }', `commands: { ${cmds} },`));
    const id = (await app.db.getPluginByName(`many${n}`)).id;
    ids.push(id);
    await press(users.eve, dm(users.eve), `core:pub:${id}:1`);
  }
  const total = (await app.db.listLive()).reduce((s, p) => s + Object.keys(p.manifest.commands).length, 0);
  const pages = Math.ceil(total / 24);
  let c = await send(econUsers.dan, group, '/menu');
  let m = find(c, 'sendMessage').params;
  assert.equal(m.text, `🧩 Плагины · стр. 1/${pages}`);
  let kb = m.reply_markup.inline_keyboard;
  assert.equal(kb.length, 9); // 8 рядов кнопок + навигация
  assert.deepEqual(kb.at(-1), [{ text: '▶️', callback_data: 'menu:page:1' }]);
  c = await press(econUsers.dan, group, 'menu:page:1', 6000);
  assert.equal(answers(c).length, 1);
  const e = find(c, 'editMessageText').params;
  assert.equal(e.message_id, 6000);
  assert.equal(e.text, `🧩 Плагины · стр. 2/${pages}`);
  kb = e.reply_markup.inline_keyboard;
  assert.equal(kb.at(-1)[0].callback_data, 'menu:page:0');
  assert.equal(kb.flat().filter((b) => !b.callback_data.startsWith('menu:page')).length, total - 24);
  // уборка: удаление тоже идёт через disablePlugin → меню команд обновляется
  for (const id of ids) {
    c = await press(users.eve, dm(users.eve), `core:delok:${id}`);
    assert.ok(groupCommands(c), 'syncCommands при удалении');
  }
  assert.ok(!groupCommands(c).some((x) => /^m\d[a-j]$/.test(x.command)));
});

await test('/give: ошибки — не ответ, плохая сумма, себе, боту, без кошелька, не хватает', async () => {
  const before = ledgerCount();
  assert.match(texts(await send(econUsers.dan, group, '/give 5'))[0], /Ответь на сообщение/);
  for (const a of ['', '0', '1001', 'abc', '1.5', '-5']) {
    assert.match(texts(await sendReply(econUsers.dan, group, `/give ${a}`.trim(), econUsers.fay))[0], /Ответь на сообщение/, a);
  }
  assert.match(texts(await sendReply(econUsers.dan, group, '/give 5', econUsers.dan))[0], /Себе нельзя/);
  assert.match(texts(await sendReply(econUsers.dan, group, '/give 5', { id: 777, is_bot: true, first_name: 'Бот' }))[0], /Ботам/);
  assert.equal(texts(await sendReply(econUsers.dan, group, '/give 5', econUsers.gus))[0], 'Гус ещё не писал в чат — переводить некуда.');
  assert.equal(bal(econUsers.gus.id), null);
  d1.sqlite.prepare('UPDATE wallets SET balance = 3 WHERE user_id = ?').run(econUsers.dan.id);
  assert.match(texts(await sendReply(econUsers.dan, group, '/give 15', econUsers.fay))[0], /Не хватает монет/);
  assert.equal(bal(econUsers.dan.id), 3);
  assert.equal(ledgerCount(), before);
  assert.match(texts(await send(econUsers.dan, dm(econUsers.dan), '/give 5'))[0], /в группе/);
});

await test('/give: успешный перевод + журнал', async () => {
  d1.sqlite.prepare('UPDATE wallets SET balance = 100 WHERE user_id = ?').run(econUsers.dan.id);
  const fay = bal(econUsers.fay.id);
  const c = await sendReply(econUsers.dan, group, '/give 15', econUsers.fay);
  assert.equal(texts(c)[0], '💸 Дэн → Фая: 15 💰');
  assert.equal(bal(econUsers.dan.id), 85);
  assert.equal(bal(econUsers.fay.id), fay + 15);
  const rows = d1.sqlite.prepare('SELECT user_id, delta, plugin_id, chat_id, reason FROM coin_ledger ORDER BY id DESC LIMIT 2').all();
  assert.deepEqual(rows.reverse().map((r) => [r.user_id, r.delta, r.plugin_id, r.chat_id, r.reason]),
    [[10, -15, null, group.id, 'перевод'], [11, 15, null, group.id, 'перевод']]);
  assert.match(texts(await send(econUsers.fay, group, '/profile'))[0], /<code>\+15<\/code> · ядро · перевод/);
});

// ---------- /vote_off ----------
const voters = Array.from({ length: 6 }, (_, i) => ({ id: 40 + i, first_name: `Голос${i}` }));
let victimId;
const openVote = () => q('SELECT * FROM plugin_votes WHERE plugin_id = ? AND closed = 0', victimId);
const lastVote = () => q('SELECT * FROM plugin_votes WHERE plugin_id = ? ORDER BY id DESC LIMIT 1', victimId);

await test('/vote_off: проверки — без имени, нет плагина, выключенный, свой', async () => {
  await upload(users.eve, 'v.js', plugin('victim', 'onCommand(ctx){ ctx.reply("бип") }', "commands: { beep: 'бип' },"));
  victimId = (await app.db.getPluginByName('victim')).id;
  await press(users.eve, dm(users.eve), `core:pub:${victimId}:1`);
  assert.match(texts(await send(users.bob, group, '/vote_off'))[0], /Использование/);
  assert.match(texts(await send(users.bob, group, '/vote_off nope'))[0], /нет в чате/);
  assert.match(texts(await send(users.bob, group, '/vote_off spammer'))[0], /нет в чате/);
  assert.match(texts(await send(users.eve, group, '/vote_off victim'))[0], /Свой плагин/);
  assert.match(texts(await send(users.bob, dm(users.bob), '/vote_off victim'))[0], /в группе/);
  assert.equal(openVote(), undefined);
});

await test('/vote_off: старт, автор не голосует, повторное нажатие меняет выбор, второе голосование не открыть', async () => {
  let c = await send(users.bob, group, '/vote_off victim');
  const m = find(c, 'sendMessage').params;
  assert.equal(m.text, '🗳 Отключить плагин «victim» (автор: Ева)? Нужно 5 голосов «за», и «за» больше, чем «против». Голосование 24 часа.');
  const v = openVote();
  assert.deepEqual(m.reply_markup.inline_keyboard[0].map((b) => [b.text, b.callback_data]),
    [['👍 Отключить 0', `vote:${v.id}:y`], ['👎 Оставить 0', `vote:${v.id}:n`]]);
  assert.ok(v.message_id > 0);
  assert.match(texts(await send(users.alice, group, '/vote_off victim'))[0], /уже идёт/);

  c = await press(users.eve, group, `vote:${v.id}:y`, v.message_id);
  assert.equal(answers(c)[0].params.show_alert, true);
  assert.match(answers(c)[0].params.text, /Автор/);
  assert.equal(q('SELECT COUNT(*) AS n FROM plugin_vote_ballots WHERE vote_id = ?', v.id).n, 0);

  c = await press(voters[0], group, `vote:${v.id}:y`, v.message_id);
  assert.equal(find(c, 'editMessageText').params.reply_markup.inline_keyboard[0][0].text, '👍 Отключить 1');
  c = await press(voters[0], group, `vote:${v.id}:y`, v.message_id);
  assert.equal(answers(c)[0].params.text, 'Твой голос уже учтён');
  assert.ok(!find(c, 'editMessageText'));
  c = await press(voters[0], group, `vote:${v.id}:n`, v.message_id);
  assert.deepEqual(find(c, 'editMessageText').params.reply_markup.inline_keyboard[0].map((b) => b.text), ['👍 Отключить 0', '👎 Оставить 1']);
  assert.equal(q('SELECT COUNT(*) AS n FROM plugin_vote_ballots WHERE vote_id = ?', v.id).n, 1);
});

await test('/vote_off: 5 «за» > «против» → плагин выключен, автор и админ уведомлены, сообщение обновлено', async () => {
  const v = openVote();
  for (const u of voters.slice(0, 4)) await press(u, group, `vote:${v.id}:y`, v.message_id);
  assert.equal((await app.db.getPlugin(victimId)).disabled, 0); // 4 голоса — мало
  const c = await press(voters[4], group, `vote:${v.id}:y`, v.message_id);
  const p = await app.db.getPlugin(victimId);
  assert.equal(p.disabled, 1);
  assert.equal(p.disabled_reason, 'голосование чата');
  assert.ok(Math.abs(p.reenable_after - (now() + 86400)) < 5);
  assert.equal(lastVote().result, 'passed');
  assert.ok(!groupCommands(c).some((x) => x.command === 'beep'));
  assert.ok(c.some((x) => x.params.chat_id === users.eve.id && /проголосовал за отключение/.test(x.params.text)));
  assert.ok(c.some((x) => x.params.chat_id === '999' && /отключил плагин «victim»/.test(x.params.text)));
  assert.ok(texts(c).some((t) => /отключён голосованием чата \(👍 5 \/ 👎 0\)/.test(t)));
  assert.equal((await send(users.bob, group, '/beep')).length, 0);
  const late = await press(voters[5], group, `vote:${v.id}:y`, v.message_id);
  assert.match(answers(late)[0].params.text, /закончилось/);
});

await test('/vote_off: автор не может включить 24 ч, админ — может; по истечении — автор может', async () => {
  let c = await press(users.eve, dm(users.eve), `core:on:${victimId}`);
  assert.equal(answers(c)[0].params.show_alert, true);
  assert.match(answers(c)[0].params.text, /Можно будет включить через 24 ч/);
  assert.equal((await app.db.getPlugin(victimId)).disabled, 1);
  c = await press(users.admin, dm(users.admin), `core:admon:${victimId}`);
  let p = await app.db.getPlugin(victimId);
  assert.equal(p.disabled, 0);
  assert.equal(p.reenable_after, null);
  assert.ok(c.some((x) => x.params.chat_id === users.eve.id && /снова включил/.test(x.params.text)));
  // запрет истёк — автор включает сам
  d1.sqlite.prepare("UPDATE plugins SET disabled = 1, disabled_reason = 'голосование чата', reenable_after = ? WHERE id = ?").run(now() - 1, victimId);
  c = await press(users.eve, dm(users.eve), `core:on:${victimId}`);
  p = await app.db.getPlugin(victimId);
  assert.equal(p.disabled, 0);
  assert.ok(groupCommands(c).some((x) => x.command === 'beep'));
});

await test('/vote_off: повторное голосование — не раньше 24 ч после закрытия', async () => {
  assert.match(texts(await send(users.bob, group, '/vote_off victim'))[0], /недавно голосовали.*через 24 ч/);
  d1.sqlite.prepare('UPDATE plugin_votes SET closed_at = closed_at - 86401 WHERE plugin_id = ?').run(victimId);
  const c = await send(users.bob, group, '/vote_off victim');
  assert.match(texts(c)[0], /Отключить плагин «victim»/);
  assert.ok(openVote());
});

await test('/vote_off: «против» ≥ «за» — не проходит; через 24 ч закрывается как проваленное', async () => {
  const v = openVote();
  for (const u of voters.slice(0, 5)) await press(u, group, `vote:${v.id}:n`, v.message_id);
  for (const u of [users.bob, users.alice, econUsers.dan, econUsers.fay, users.admin]) await press(u, group, `vote:${v.id}:y`, v.message_id);
  assert.deepEqual(await app.db.voteCounts(v.id), { yes: 5, no: 5 });
  assert.equal((await app.db.getPlugin(victimId)).disabled, 0);
  assert.ok(openVote());
  // прошло 24 часа
  d1.sqlite.prepare('UPDATE plugin_votes SET started_at = started_at - 86401 WHERE id = ?').run(v.id);
  const c = await press(voters[5], group, `vote:${v.id}:y`, v.message_id);
  assert.match(answers(c)[0].params.text, /закончилось/);
  assert.ok(texts(c).some((t) => /⌛ .*закончилось: 👍 5 \/ 👎 5\. Плагин остаётся/.test(t)));
  const closed = q('SELECT * FROM plugin_votes WHERE id = ?', v.id);
  assert.equal(closed.result, 'failed');
  assert.equal(closed.closed_at, closed.started_at + 86400);
  assert.equal((await app.db.getPlugin(victimId)).disabled, 0);
  assert.match(texts(await send(users.bob, group, '/vote_off victim'))[0], /недавно голосовали/);
});

// ---------- админ: аварийное выключение, выключение в любом состоянии ----------
await test('аварийно: подтверждение, выключает все включённые, авторы не могут включить; меню пустое', async () => {
  let c = await press(users.admin, dm(users.admin), 'core:adm');
  const adm = find(c, 'editMessageText').params.reply_markup.inline_keyboard.flat();
  assert.ok(adm.some((b) => b.callback_data === 'core:panic'));
  assert.ok(adm.some((b) => b.callback_data === 'core:unpanic'));
  c = await press(users.admin, dm(users.admin), 'core:panic');
  assert.match(find(c, 'editMessageText').params.text, /Аварийное выключение/);
  assert.ok(find(c, 'editMessageText').params.reply_markup.inline_keyboard[0].some((b) => b.callback_data === 'core:panicok'));
  assert.equal(await app.db.listLive().then((l) => l.length) > 0, true); // ещё ничего не выключено
  c = await press(users.bob, dm(users.bob), 'core:panicok');
  assert.equal(answers(c)[0].params.text, 'Только для админа');

  const wasOn = (await app.db.listPlugins()).filter((p) => !p.disabled).map((p) => p.name).sort();
  const wasOff = (await app.db.listPlugins()).filter((p) => p.disabled).map((p) => [p.name, p.disabled_reason]);
  assert.ok(wasOn.includes('bank') && wasOn.includes('victim'));
  c = await press(users.admin, dm(users.admin), 'core:panicok');
  assert.equal(answers(c)[0].params.text, `🚨 Выключено: ${wasOn.length}`);
  const after = await app.db.listPlugins();
  for (const p of after) {
    if (wasOn.includes(p.name)) assert.equal(p.disabled_reason, 'админ: аварийное выключение', p.name);
  }
  assert.deepEqual(after.filter((p) => wasOff.some(([n]) => n === p.name)).map((p) => [p.name, p.disabled_reason]), wasOff);
  assert.deepEqual(groupCommands(c).map((x) => x.command), ['menu', 'profile', 'top', 'give', 'vote_off', 'plugins']);
  assert.equal(c.filter((x) => x.method === 'setMyCommands').length, 2); // синхронизация один раз
  assert.ok(c.some((x) => x.params.chat_id === users.alice.id && /аварийно/.test(x.params.text)));
  assert.equal((await send(users.bob, group, '/vote X')).length, 0);
  c = await press(users.alice, dm(users.alice), `core:on:${bankId}`);
  assert.match(answers(c)[0].params.text, /админ/);
  assert.equal((await app.db.getPlugin(bankId)).disabled, 1);
});

await test('аварийно: «♻️ Включить обратно» включает только выключенные аварийно', async () => {
  const before = (await app.db.listPlugins()).filter((p) => p.disabled_reason !== 'админ: аварийное выключение');
  const c = await press(users.admin, dm(users.admin), 'core:unpanic');
  const after = await app.db.listPlugins();
  assert.ok(after.filter((p) => !before.some((b) => b.id === p.id)).every((p) => p.disabled === 0));
  for (const b of before) assert.equal(after.find((p) => p.id === b.id).disabled, b.disabled, b.name);
  assert.equal((await app.db.getPluginByName('spammer')).disabled, 1);
  assert.ok(c.some((x) => x.params.chat_id === users.alice.id && /снова включил/.test(x.params.text)));
  assert.ok(groupCommands(c).some((x) => x.command === 'vote'));
  assert.match(texts(await send(users.bob, group, '/vote Вернулись?'))[0], /Вернулись\?/);
  const again = await press(users.admin, dm(users.admin), 'core:unpanic');
  assert.match(answers(again)[0].params.text, /Нечего/);
});

await test('админ может выключить черновик и плагин, выключенный автором или голосованием', async () => {
  await upload(users.bob, 'd.js', plugin('drafty', 'onCommand(ctx){}', "commands: { drafty: 'x' },"));
  const d = await app.db.getPluginByName('drafty');
  let c = await press(users.admin, dm(users.admin), `core:adm:${d.id}`);
  assert.ok(find(c, 'editMessageText').params.reply_markup.inline_keyboard[0].some((b) => b.callback_data === `core:admoff:${d.id}`));
  c = await press(users.admin, dm(users.admin), `core:admoff:${d.id}`);
  assert.equal((await app.db.getPlugin(d.id)).disabled_reason, 'админ платформы');
  assert.ok(c.some((x) => x.params.chat_id === users.bob.id && /Админ выключил/.test(x.params.text)));
  assert.ok(groupCommands(c));
  // выключен автором → админ «запирает»
  await press(users.eve, dm(users.eve), `core:off:${victimId}`);
  assert.equal((await app.db.getPlugin(victimId)).disabled_reason, 'выключен автором');
  c = await press(users.admin, dm(users.admin), `core:adm:${victimId}`);
  const row = find(c, 'editMessageText').params.reply_markup.inline_keyboard[0].map((b) => b.callback_data);
  assert.deepEqual(row, [`core:admon:${victimId}`, `core:admoff:${victimId}`]);
  await press(users.admin, dm(users.admin), `core:admoff:${victimId}`);
  c = await press(users.eve, dm(users.eve), `core:on:${victimId}`);
  assert.match(answers(c)[0].params.text, /админ/);
  // выключен голосованием → /kill по имени тоже работает
  d1.sqlite.prepare("UPDATE plugins SET disabled_reason = 'голосование чата', reenable_after = ? WHERE id = ?").run(now() + 3600, victimId);
  c = await send(users.admin, dm(users.admin), '/kill victim');
  assert.ok(texts(c).some((t) => /«victim» выключен/.test(t)));
  const p = await app.db.getPlugin(victimId);
  assert.deepEqual([p.disabled, p.disabled_reason, p.reenable_after], [1, 'админ платформы', null]);
});

await test('все пути выключения идут через disablePlugin (lifecycle.js)', async () => {
  const src = readdirSync('src').filter((f) => f.endsWith('.js'));
  for (const f of src) {
    if (f === 'db.js' || f === 'lifecycle.js') continue;
    const code = readFileSync(`src/${f}`, 'utf8');
    assert.ok(!/\bsetDisabled\(/.test(code), `${f}: setDisabled в обход lifecycle`);
    assert.ok(!/\bdeletePlugin\(/.test(code), `${f}: deletePlugin в обход lifecycle`);
  }
  const lc = readFileSync('src/lifecycle.js', 'utf8');
  const body = lc.slice(lc.indexOf('export async function disablePlugin'), lc.indexOf('export async function enablePlugin'));
  assert.ok(!body.includes('TODO(permissions)'));
  assert.ok(body.includes('await liftPluginRestrictions(app, plugin.id,'), 'disablePlugin снимает ограничения плагина');
  // каждый путь выключения в тестах выше обновлял меню команд; автоотключение — тоже
  const sp = await app.db.getPluginByName('bank');
  for (let i = 0; i < 3; i++) {
    d1.sqlite.prepare('INSERT INTO runs (plugin_id, update_id, started_at) VALUES (?, ?, ?)').run(sp.id, 95000 + i, 1);
  }
  const c = await send(users.bob, group, 'тик');
  assert.equal((await app.db.getPlugin(sp.id)).disabled_reason, 'auto: превышен лимит CPU платформы');
  assert.ok(!groupCommands(c).some((x) => x.command === 'bbet'));
  assert.ok(c.some((x) => x.params.chat_id === users.alice.id && /автоматически выключен/.test(x.params.text)));
});

// ---------- медиа и реакции ----------
const FID = 'AgACAgIAAxkBAAIBZ2dQ_test-file-id';
const runCmd = (body, event = {}) => runPlugin(app.QuickJS,
  `const plugin = { name: 'u', description: 'u', commands: { u: 'u' }, onCommand(ctx) { ${body} } };`,
  'onCommand', { type: 'command', chat: { id: 1, type: 'private' }, from: { id: 7, name: 'X' }, messageId: 5, ...event }, {});
const badOutput = (fn, re) => assert.throws(fn, (e) => e instanceof PluginError && e.kind === 'bad_output' && re.test(e.message));

await test('медиа: песочница — file_id и https-ссылка, подпись, проверки', async () => {
  let r = runCmd(`ctx.sendPhoto('${FID}', { caption: 'мем', html: true, replyTo: true, buttons: [[{ text: 'ок', data: 'ok' }]] });
    ctx.sendAnimation('https://example.com/a.gif'); ctx.sendSticker('${FID}', { replyTo: true });`);
  assert.deepEqual(r.actions, [
    { type: 'photo', file: FID, caption: 'мем', html: true, replyTo: true, buttons: [[{ text: 'ок', data: 'ok' }]], key: null },
    { type: 'animation', file: 'https://example.com/a.gif', caption: '', html: false, replyTo: false, buttons: null, key: null },
    { type: 'sticker', file: FID, replyTo: true, buttons: null, key: null },
  ]);
  badOutput(() => runCmd(`ctx.sendSticker('${FID}', { caption: 'подпись' })`), /у стикера не бывает подписи/);
  badOutput(() => runCmd("ctx.sendPhoto('short')"), /sendPhoto\(\): file/);
  badOutput(() => runCmd("ctx.sendPhoto('http://example.com/a.png')"), /sendPhoto/);
  badOutput(() => runCmd("ctx.sendSticker('https://exa mple.com/a.webp')"), /sendSticker/);
  badOutput(() => runCmd("ctx.sendAnimation('https://example.com/' + 'a'.repeat(500))"), /500/);
  badOutput(() => runCmd("ctx.sendPhoto('file id with spaces!')"), /sendPhoto/);
  badOutput(() => runCmd('ctx.sendPhoto(123)'), /sendPhoto/);
  badOutput(() => runCmd(`ctx.sendPhoto('${FID}', { caption: 'x'.repeat(1025) })`), /1024/);
  badOutput(() => runCmd(`ctx.sendPhoto('${FID}', { caption: 5 })`), /caption/);
  badOutput(() => runCmd(`ctx.sendPhoto('${FID}', { buttons: [[{ text: 'x' }]] })`), /data/);
  // медиа входят в лимит 5 действий
  badOutput(() => runCmd(`for (let i = 0; i < 3; i++) { ctx.sendSticker('${FID}'); ctx.react('👍'); }`), /5 действий/);
});

await test('реакции: песочница — стандартный набор, ❤️ → ❤, не в callback/тике', async () => {
  assert.equal(REACTIONS.length, 73);
  assert.ok(REACTIONS.every((e) => !e.includes('️')));
  assert.equal(normalizeReaction('❤️'), '❤');
  assert.equal(normalizeReaction('❤️‍🔥'), '❤‍🔥');
  assert.equal(normalizeReaction('🦖'), null);
  assert.deepEqual(runCmd("ctx.react('🔥'); ctx.react('❤️')").actions, [{ type: 'react', emoji: '🔥' }, { type: 'react', emoji: '❤' }]);
  badOutput(() => runCmd("ctx.react('🦖')"), /нельзя поставить реакцией/);
  badOutput(() => runCmd('ctx.react(5)'), /react/);
  assert.throws(() => runPlugin(app.QuickJS, "const plugin = { name: 'u', description: 'u', commands: { u: 'u' }, onCallback(ctx) { ctx.react('👍'); } };",
    'onCallback', { type: 'callback', chat: { id: 1 }, from: { id: 7 }, messageId: 5, data: 'x' }, {}),
  (e) => e instanceof PluginError && e.kind === 'runtime' && /react\(\): недоступно в onCallback/.test(e.message));
  // хост не верит песочнице: react из callback-события отклоняется и при обходе ctx
  badOutput(() => runPlugin(app.QuickJS, `const plugin = { name: 'u', description: 'u', commands: { u: 'u' },
      onCallback(ctx) { ctx.react = null; } };
    globalThis.JSON.stringify = ((orig) => (v) => orig(v && v.actions ? { ...v, actions: [{ type: 'react', emoji: '👍' }] } : v))(JSON.stringify);`,
  'onCallback', { type: 'callback', chat: { id: 1 }, from: { id: 7 }, messageId: 5, data: 'x' }, {}), /react\(\) доступен только/);
});

let mediaId;
const mediaCode = `const plugin = {
  name: 'media', description: 'медиа и реакции',
  commands: { pic: 'фото', gif: 'гиф', stk: 'стикер', rx: 'реакция', badpic: 'битое фото' },
  onCommand(ctx) {
    const c = ctx.event.command;
    if (c === 'pic') ctx.sendPhoto('${FID}', { caption: '<b>мем</b>', html: true, replyTo: true, buttons: [[{ text: '🔥', data: 'fire' }]] });
    if (c === 'gif') ctx.sendAnimation('https://example.com/party.gif', { caption: 'пятница' });
    if (c === 'stk') ctx.sendSticker('${FID}', { buttons: [[{ text: 'ещё', data: 'more' }]] });
    if (c === 'rx') ctx.react(ctx.event.args);
    if (c === 'badpic') { ctx.sendPhoto('BAD_FILE_ID_123'); ctx.reply('после фото'); }
  },
  onCallback(ctx) { ctx.answer('ok'); },
};`;

await test('медиа: в группе — sendPhoto/sendAnimation/sendSticker в чат события, кнопки с префиксом', async () => {
  await upload(users.alice, 'media.js', mediaCode);
  mediaId = (await app.db.getPluginByName('media')).id;
  await press(users.alice, dm(users.alice), `core:pub:${mediaId}:1`);
  let c = await send(users.bob, group, '/pic');
  const p = find(c, 'sendPhoto').params;
  assert.equal(p.chat_id, group.id);
  assert.equal(p.photo, FID);
  assert.equal(p.caption, '<b>мем</b>');
  assert.equal(p.parse_mode, 'HTML');
  assert.ok(p.reply_parameters.message_id > 0);
  assert.equal(p.reply_markup.inline_keyboard[0][0].callback_data, `p:${mediaId}:fire`);
  c = await send(users.bob, group, '/gif');
  const a = find(c, 'sendAnimation').params;
  assert.deepEqual([a.chat_id, a.animation, a.caption, a.parse_mode, a.reply_parameters], [group.id, 'https://example.com/party.gif', 'пятница', undefined, undefined]);
  c = await send(users.bob, group, '/stk');
  const s = find(c, 'sendSticker').params;
  assert.deepEqual([s.chat_id, s.sticker, s.reply_markup.inline_keyboard[0][0].callback_data], [group.id, FID, `p:${mediaId}:more`]);
  assert.equal(s.caption, undefined);
});

await test('медиа: Telegram отклонил файл → ошибка автору, остальные действия выполняются', async () => {
  const orig = tg.call;
  tg.call = async (method, params) => {
    if (method === 'sendPhoto' && params.photo === 'BAD_FILE_ID_123') {
      tg.calls.push({ method, params });
      throw new TelegramError(method, 400, 'Bad Request: wrong remote file identifier specified');
    }
    return orig.call(tg, method, params);
  };
  d1.sqlite.prepare('UPDATE plugins SET last_error_notify_at = 0 WHERE id = ?').run(mediaId);
  let c;
  try { c = await send(users.bob, group, '/badpic'); } finally { tg.call = orig; }
  const toAuthor = c.filter((x) => x.method === 'sendMessage' && x.params.chat_id === users.alice.id);
  assert.equal(toAuthor.length, 1);
  assert.match(toAuthor[0].params.text, /Telegram отклонил photo: Bad Request: wrong remote file identifier/);
  assert.ok(texts(c).includes('после фото'));
});

await test('реакции: в группе — setMessageReaction на сообщение команды, не входят в лимит частоты', async () => {
  const rate = () => q('SELECT count FROM rate_limits WHERE plugin_id = ? AND chat_id = ?', mediaId, group.id)?.count ?? 0;
  const before = rate();
  const c = await send(users.bob, group, '/rx ❤️');
  const r = find(c, 'setMessageReaction').params;
  const msgId = updateId; // send(): message_id = updateId после инкремента
  assert.deepEqual(r, { chat_id: group.id, message_id: msgId, reaction: [{ type: 'emoji', emoji: '❤' }] });
  assert.ok(!find(c, 'sendMessage'));
  assert.equal(rate(), before);
  // неизвестное эмодзи → ошибка автору, реакции нет
  d1.sqlite.prepare('UPDATE plugins SET last_error_notify_at = 0 WHERE id = ?').run(mediaId);
  const bad = await send(users.bob, group, '/rx 🦖');
  assert.ok(!find(bad, 'setMessageReaction'));
  assert.ok(bad.some((x) => x.params.chat_id === users.alice.id && /нельзя поставить реакцией/.test(x.params.text)));
});

// ---------- личка: file_id для медиа ----------
async function sendMedia(from, extra) {
  await handleUpdate(app, { update_id: updateId++, message: { message_id: updateId, from, chat: dm(from), date: 1, ...extra } });
  return tg.take();
}

await test('личка: фото/стикер/GIF/видео/документ → file_id и готовый код; .js по-прежнему загрузка', async () => {
  let t = texts(await sendMedia(users.bob, { photo: [{ file_id: 'small_photo_id' }, { file_id: 'BIG_photo_id_123' }] }))[0];
  assert.equal(t, '📎 file_id для плагина:\n<code>BIG_photo_id_123</code>\nВ плагине: <code>ctx.sendPhoto(\'BIG_photo_id_123\')</code>');
  t = texts(await sendMedia(users.bob, { sticker: { file_id: 'CAACAgIAAxkB_sticker' } }))[0];
  assert.match(t, /<code>ctx\.sendSticker\('CAACAgIAAxkB_sticker'\)<\/code>/);
  // у GIF Telegram присылает и animation, и document
  t = texts(await sendMedia(users.bob, { animation: { file_id: 'CgACAgIAAxkB_gif' }, document: { file_id: 'CgACAgIAAxkB_gif', file_name: 'a.gif.mp4' } }))[0];
  assert.match(t, /ctx\.sendAnimation\('CgACAgIAAxkB_gif'\)/);
  t = texts(await sendMedia(users.bob, { video: { file_id: 'BAACAgIAAxkB_video' } }))[0];
  assert.match(t, /<code>BAACAgIAAxkB_video<\/code>/);
  assert.match(t, /Видео плагины пока/);
  t = texts(await sendMedia(users.bob, { document: { file_id: 'BQACAgIAAxkB_doc', file_name: 'notes.txt', file_size: 5 } }))[0];
  assert.match(t, /<code>BQACAgIAAxkB_doc<\/code>/);
  assert.match(t, /\.js/);
  // чужой (не участник) — отказ, file_id не выдаём
  t = texts(await sendMedia(users.stranger, { sticker: { file_id: 'CAACAgIAAxkB_sticker' } }))[0];
  assert.match(t, /только для участников/);
  // .js — загрузка плагина, как раньше
  const c = await upload(users.bob, 'tick_only.js', plugin('bob_js_check', 'onTick(ctx){}'));
  assert.match(texts(c)[0], /bob_js_check<\/b> v1 загружен/);
});

// ---------- таймер: onTick ----------
const TICK_T = Date.UTC(2026, 11, 2, 7, 0, 0); // 10:00 МСК
const tickNo = (t) => Math.floor(t / TICK_INTERVAL_MS);
const groupIds = new Set([group.id, -401]);
const toChats = (calls) => calls.filter((x) => x.method === 'sendMessage' && groupIds.has(x.params.chat_id));

await test('onTick: плагин только с onTick проходит проверку манифеста', async () => {
  const m = validateManifest({ name: 'only_tick', description: 'x', handlers: ['onTick'] });
  assert.deepEqual([m.commands, m.listen, m.handlers], [{}, false, ['onTick']]);
  assert.throws(() => validateManifest({ name: 'nothing', description: 'x', handlers: [] }),
    (e) => e instanceof PluginError && /onTick/.test(e.message));
  // и через песочницу
  assert.deepEqual(extractManifest(app.QuickJS, plugin('tk', 'onTick(ctx){}')).handlers, ['onTick']);
});

const tickerCode = plugin('ticker', `onTick(ctx){
  const e = ctx.event;
  ctx.state.n = (ctx.state.n || 0) + 1;
  if (e.chat.id === ${group.id} && ctx.state.n === 1) ctx.coins.reward(${econUsers.dan.id}, 5, 'утренний бонус');
  ctx.reply('tick ' + ctx.state.n + ' ' + e.type + ' ' + e.chat.type + ' from=' + e.from + ' msg=' + e.messageId +
    ' bal=' + ctx.coins.balance + ' date=' + e.date + ' test=' + e.isTest, { replyTo: true });
}`);
let tickerId;

await test('onTick: выполняется у живых плагинов в каждом разрешённом чате, reward работает', async () => {
  await upload(users.alice, 'ticker.js', tickerCode);
  tickerId = (await app.db.getPluginByName('ticker')).id;
  await press(users.alice, dm(users.alice), `core:pub:${tickerId}:1`);
  await upload(users.bob, 'draft.js', plugin('tick_draft', 'onTick(ctx){ ctx.reply("draft") }')); // не выкачен
  const danBefore = bal(econUsers.dan.id);
  const r = await runTicks(app, TICK_T);
  const c = tg.take();
  const msgs = toChats(c);
  assert.deepEqual(r, { total: 2, ran: 2, skipped: 0 });
  assert.deepEqual(msgs.map((m) => m.params.chat_id).sort(), [group.id, -401].sort());
  const m = msgs.find((x) => x.params.chat_id === group.id).params;
  // тип чата — из allowed_chats.type (чат разрешён /allowchat из супергруппы)
  assert.equal(m.text, `tick 1 tick supergroup from=null msg=null bal=0 date=${TICK_T / 1000} test=false`);
  assert.equal(m.reply_parameters, undefined); // replyTo в тике игнорируется
  assert.ok(!texts(c).includes('draft'));
  assert.equal(bal(econUsers.dan.id), danBefore + 5);
  const l = q('SELECT * FROM coin_ledger WHERE user_id = ? ORDER BY id DESC LIMIT 1', econUsers.dan.id);
  assert.deepEqual([l.delta, l.plugin_id, l.chat_id, l.reason], [5, tickerId, group.id, 'утренний бонус']);
  assert.equal(q('SELECT COUNT(*) AS n FROM runs').n, 0);
});

await test('onTick: выключенный плагин и черновик не тикают', async () => {
  await press(users.alice, dm(users.alice), `core:off:${tickerId}`);
  const r = await runTicks(app, TICK_T + TICK_INTERVAL_MS);
  assert.equal(r.total, 0);
  assert.equal(toChats(tg.take()).length, 0);
  await press(users.alice, dm(users.alice), `core:on:${tickerId}`);
  tg.take();
});

await test('onTick: charge/transfer/edit/answer/react — понятная ошибка автору, остальные плагины тикают', async () => {
  const bad = plugin('tick_bad', `onTick(ctx){ const a = ctx.event.chat.id === ${group.id} ? 'charge' : 'transfer';
    if (a === 'charge') ctx.coins.charge(1, 'x'); else ctx.coins.transfer(1, 1); }`);
  await upload(users.eve, 'tb.js', bad);
  const id = (await app.db.getPluginByName('tick_bad')).id;
  await press(users.eve, dm(users.eve), `core:pub:${id}:1`);
  d1.sqlite.prepare('UPDATE plugins SET last_error_notify_at = 0 WHERE id = ?').run(id);
  await runTicks(app, TICK_T + 2 * TICK_INTERVAL_MS);
  const c = tg.take();
  const err = c.filter((x) => x.params.chat_id === users.eve.id);
  assert.equal(err.length, 1); // не чаще раза в 10 минут
  assert.match(err[0].params.text, /ctx\.coins\.(charge|transfer)\(\): недоступно в onTick/);
  assert.equal(toChats(c).length, 2); // ticker отработал в обоих чатах
  for (const call of ['ctx.edit("x")', 'ctx.answer("x")', 'ctx.react("👍")']) {
    assert.throws(() => runPlugin(app.QuickJS, plugin('t', `onTick(ctx){ ${call} }`), 'onTick',
      { type: 'tick', chat: { id: 1 }, from: null, messageId: null }, {}),
    (e) => e instanceof PluginError && e.kind === 'runtime' && /недоступно в onTick/.test(e.message), call);
  }
  // хост тоже не пропустит charge в тике, даже если песочницу обойти
  badOutput(() => runPlugin(app.QuickJS, `${plugin('t', 'onTick(ctx){}')}
    globalThis.JSON.stringify = ((orig) => (v) => orig(v && v.actions ? { ...v, actions: [{ type: 'charge', amount: 1 }] } : v))(JSON.stringify);`,
  'onTick', { type: 'tick', chat: { id: 1 }, from: { id: 5 }, messageId: null }, {}), /нет автора/);
  await press(users.eve, dm(users.eve), `core:off:${id}`);
  tg.take();
});

await test('onTick: падение одного запуска не останавливает остальные', async () => {
  const orig = tg.call;
  tg.call = async (method, params) => {
    if (method === 'sendMessage' && params.chat_id === group.id && /^tick /.test(params.text)) throw new Error('сеть упала');
    return orig.call(tg, method, params);
  };
  const errLog = console.error;
  console.error = () => {};
  let r;
  try { r = await runTicks(app, TICK_T + 3 * TICK_INTERVAL_MS); } finally { tg.call = orig; console.error = errLog; }
  const c = tg.take();
  assert.equal(r.total, 2);
  assert.deepEqual(toChats(c).map((x) => x.params.chat_id), [-401]);
  assert.equal(q('SELECT COUNT(*) AS n FROM runs').n, 0); // метки сняты и у упавшего
});

await test('onTick: dead man\'s switch — синтетические update_id отрицательные, уникальные, убитый запуск не повторяется', async () => {
  const n = tickNo(TICK_T + 4 * TICK_INTERVAL_MS);
  const ids = new Set();
  for (const t of [n, n + 1]) for (let slot = 0; slot < 1000; slot++) ids.add(tickUpdateId(t, slot));
  assert.equal(ids.size, 2000);
  assert.ok([...ids].every((x) => Number.isSafeInteger(x) && x < 0)); // настоящие update_id > 0
  assert.ok(Math.max(...ids) < 0 && tickUpdateId(n, 999) > tickUpdateId(n + 1, 0));
  // «убитый» запуск ticker в первом чате (метка свежая — ещё не протухла): повтор тика его пропускает
  const chats = await app.db.listAllowedChats();
  const slot = chats.findIndex((x) => x.chat_id === group.id);
  d1.sqlite.prepare('INSERT INTO runs (plugin_id, update_id, started_at) VALUES (?, ?, ?)').run(tickerId, tickUpdateId(n, slot), now());
  await runTicks(app, TICK_T + 4 * TICK_INTERVAL_MS);
  assert.deepEqual(toChats(tg.take()).map((x) => x.params.chat_id), [-401]);
  // протухшая метка → страйк при следующем тике (sweepStaleRuns в начале тика)
  d1.sqlite.prepare('UPDATE runs SET started_at = 1 WHERE plugin_id = ?').run(tickerId);
  await runTicks(app, TICK_T + 5 * TICK_INTERVAL_MS);
  tg.take();
  assert.equal((await app.db.getPlugin(tickerId)).strikes, 0); // страйк получен и сброшен успешным запуском
  assert.equal(q('SELECT COUNT(*) AS n FROM runs').n, 0);
});

await test('onTick без SELF (всё в одном вызове): не больше 20 запусков за тик, по кругу — за 2 тика все 24 пары', async () => {
  const ids = [];
  for (let i = 0; i < 11; i++) {
    await upload(users.eve, 'm.js', plugin(`tk${i}`, `onTick(ctx){ ctx.reply('tk${i} ' + ctx.event.chat.id) }`));
    const id = (await app.db.getPluginByName(`tk${i}`)).id;
    ids.push(id);
    await press(users.eve, dm(users.eve), `core:pub:${id}:1`);
  }
  tg.take();
  const warn = console.warn;
  const warned = [];
  console.warn = (m) => warned.push(m);
  const seen = new Set();
  try {
    for (let k = 0; k < 2; k++) {
      const r = await runTicks(app, TICK_T + (10 + k) * TICK_INTERVAL_MS);
      assert.deepEqual(r, { total: 24, ran: MAX_TICK_RUNS, skipped: 4 });
      const msgs = toChats(tg.take());
      assert.equal(msgs.length, MAX_TICK_RUNS);
      for (const m of msgs) seen.add(`${m.params.chat_id}:${m.params.text.split(' ')[0]}`);
    }
  } finally { console.warn = warn; }
  assert.equal(seen.size, 24);
  assert.equal(warned.length, 2);

  // С SELF: не больше 40 вызовов за тик, по кругу. 12 плагинов × 5 чатов = 60 пар.
  for (const id of [-9001, -9002, -9003]) await app.db.allowChat(id, `fake ${id}`, 999, 'group');
  console.warn = () => {};
  const jobs = new Set();
  try {
    for (let k = 0; k < 2; k++) {
      const batch = [];
      const r = await runTicks(app, TICK_T + (12 + k) * TICK_INTERVAL_MS, { dispatch: async (job) => { batch.push(job); } });
      assert.deepEqual(r, { total: 60, ran: MAX_TICK_DISPATCH, skipped: 20 });
      assert.equal(new Set(batch.map((j) => `${j.pluginId}:${j.chatId}`)).size, MAX_TICK_DISPATCH);
      for (const j of batch) jobs.add(`${j.pluginId}:${j.chatId}`);
    }
  } finally { console.warn = warn; }
  assert.equal(jobs.size, 60); // за 2 тика (40 + 40 по кругу) — все пары
  assert.equal(toChats(tg.take()).length, 0); // сам планировщик ничего не запускал
  for (const id of [-9001, -9002, -9003]) await app.db.disallowChat(id);
  for (const id of ids) await press(users.eve, dm(users.eve), `core:delok:${id}`);
  tg.take();
});

await test('onTick: кнопка «⏱ Тик (тест)» в карточке — последняя версия в личке автора, экономика симулируется', async () => {
  let c = await press(users.alice, dm(users.alice), `core:my:${tickerId}`);
  const card = find(c, 'editMessageText').params;
  assert.match(card.text, /⏱ работает по таймеру/);
  const btn = card.reply_markup.inline_keyboard.flat().find((b) => b.callback_data === `core:tick:${tickerId}`);
  assert.ok(btn);
  const v2 = tickerCode.replace("ctx.reply('tick '", "ctx.coins.reward(" + econUsers.dan.id + ", 1, 'тест'); ctx.log('v2'); ctx.reply('v2 tick '");
  await upload(users.alice, 'ticker.js', v2);
  const before = [bal(econUsers.dan.id), ledgerCount()];
  c = await press(users.alice, dm(users.alice), `core:tick:${tickerId}`);
  assert.equal(answers(c)[0].params.text, '⏱ Тик…');
  const t = texts(c);
  assert.match(t[0], /^v2 tick \d+ tick private from=null msg=null bal=0 date=\d+ test=true$/);
  assert.match(t[1], /^🧪 Тест: монеты в личке не двигаются/);
  assert.match(t[2], /логи/);
  assert.ok(c.filter((x) => x.method === 'sendMessage').every((x) => x.params.chat_id === users.alice.id));
  assert.deepEqual([bal(econUsers.dan.id), ledgerCount()], before);
  // чужой не может
  c = await press(users.bob, dm(users.bob), `core:tick:${tickerId}`);
  assert.equal(answers(c)[0].params.text, 'Это не твой плагин');
  // в чатах по-прежнему v1
  await runTicks(app, TICK_T + 20 * TICK_INTERVAL_MS);
  assert.ok(toChats(tg.take()).every((m) => /^tick /.test(m.params.text)));
});

// ---------- таймер: рассылка пар отдельными вызовами (SELF → /internal/tick) ----------
const SECRET = 'test-secret';
const internalEnv = { WEBHOOK_SECRET: SECRET, ADMIN_ID: '999' };
const tickReq = (body, headers = { [INTERNAL_SECRET_HEADER]: SECRET }) => new Request(`https://internal${INTERNAL_TICK_PATH}`, {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
});
async function callInternal(req, env = internalEnv) {
  const bg = [];
  const res = await handleInternalTick(req, env, { makeApp: async () => app, waitUntil: (p) => bg.push(p) });
  await Promise.all(bg);
  return { res, bg };
}

await test('тики через SELF: планировщик шлёт по одному вызову на пару с правильными данными, сам ничего не запускает', async () => {
  const T = TICK_T + 30 * TICK_INTERVAL_MS;
  const sent = [];
  const r = await runTicks(app, T, { dispatch: async (job) => { sent.push(job); } });
  const chats = await app.db.listAllowedChats();
  assert.deepEqual(r, { total: chats.length, ran: chats.length, skipped: 0 });
  assert.deepEqual(sent.sort((a, b) => a.slot - b.slot), chats.map((c, slot) => ({
    pluginId: tickerId, chatId: c.chat_id, tickNo: tickNo(T), slot, date: T / 1000,
  })));
  assert.equal(toChats(tg.take()).length, 0);
  // упавшая отправка не мешает остальным
  const errLog = console.error;
  console.error = () => {};
  try {
    const r2 = await runTicks(app, T, { dispatch: async (job) => { if (job.slot === 0) throw new Error('сеть'); } });
    assert.equal(r2.ran, chats.length - 1);
  } finally { console.error = errLog; }
});

await test('/internal/tick: без секрета / с чужим / без WEBHOOK_SECRET — 403; кривое тело — 400', async () => {
  const body = { pluginId: tickerId, chatId: group.id, tickNo: 1, slot: 0 };
  for (const [headers, env] of [[{}, internalEnv], [{ [INTERNAL_SECRET_HEADER]: 'nope' }, internalEnv],
    [{ 'x-telegram-bot-api-secret-token': SECRET }, internalEnv], [{ [INTERNAL_SECRET_HEADER]: '' }, { ADMIN_ID: '999' }]]) {
    const { res, bg } = await callInternal(tickReq(body, headers), env);
    assert.equal(res.status, 403);
    assert.equal(bg.length, 0);
  }
  for (const bad of [{}, { ...body, slot: 1000 }, { ...body, pluginId: '1' }, { ...body, tickNo: 1.5 }]) {
    assert.equal((await callInternal(tickReq(bad))).res.status, 400);
  }
  assert.equal(toChats(tg.take()).length, 0);
});

await test('/internal/tick: ровно один запуск пары, метка выполнения −(tickNo·1000 + slot + 1)', async () => {
  const T = TICK_T + 31 * TICK_INTERVAL_MS;
  const chats = await app.db.listAllowedChats();
  const slot = chats.findIndex((c) => c.chat_id === -401);
  const seenIds = [];
  const orig = app.db.startRun;
  app.db.startRun = (pid, uid) => { seenIds.push([pid, uid]); return orig(pid, uid); };
  let res;
  try {
    ({ res } = await callInternal(tickReq({ pluginId: tickerId, chatId: -401, tickNo: tickNo(T), slot })));
  } finally { app.db.startRun = orig; }
  assert.equal(res.status, 202);
  const msgs = toChats(tg.take());
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].params.chat_id, -401);
  assert.match(msgs[0].params.text, new RegExp(`^tick \\d+ tick supergroup .* date=${T / 1000} test=false$`));
  assert.deepEqual(seenIds, [[tickerId, -(tickNo(T) * 1000 + slot + 1)]]);
  assert.equal(q('SELECT COUNT(*) AS n FROM runs').n, 0);
  // неразрешённый чат / нет плагина — ничего
  assert.equal(await runTickJob(app, { pluginId: tickerId, chatId: -777777, tickNo: 1, slot: 0, date: 1 }), false);
  assert.equal(await runTickJob(app, { pluginId: 99999, chatId: group.id, tickNo: 1, slot: 0, date: 1 }), false);
  assert.equal(toChats(tg.take()).length, 0);
});

await test('тики через SELF целиком: dispatcher → fetch → /internal/tick → запуск в каждом чате', async () => {
  const T = TICK_T + 32 * TICK_INTERVAL_MS;
  const fetched = [];
  const env = { ...internalEnv, SELF: { fetch: async (url, init) => {
    fetched.push({ url, secret: init.headers[INTERNAL_SECRET_HEADER] });
    return (await callInternal(new Request(url, init))).res;
  } } };
  assert.equal(selfDispatcher({ WEBHOOK_SECRET: SECRET }), null); // без SELF — всё в одном вызове
  const r = await runTicks(app, T, { dispatch: selfDispatcher(env) });
  assert.equal(r.ran, 2);
  assert.deepEqual(fetched.map((f) => [f.url, f.secret]), Array(2).fill([`https://internal${INTERNAL_TICK_PATH}`, SECRET]));
  assert.deepEqual(toChats(tg.take()).map((m) => m.params.chat_id).sort(), [group.id, -401].sort());
});

// ---------- тип чата и чаты, откуда бота выгнали ----------
await test('allowed_chats.type: /allowchat, добавление админом, миграция; NULL → тип по id', async () => {
  const type = (id) => q('SELECT type FROM allowed_chats WHERE chat_id = ?', id)?.type;
  assert.equal(type(group.id), 'supergroup');
  assert.equal(type(-401), 'supergroup'); // после миграции группы
  await handleUpdate(app, { update_id: updateId++, my_chat_member: {
    chat: { id: -555, type: 'group', title: 'Малый' }, from: users.admin, new_chat_member: { status: 'member' },
  } });
  tg.take();
  assert.equal(type(-555), 'group');
  groupIds.add(-555);
  await runTickJob(app, { pluginId: tickerId, chatId: -555, tickNo: 5, slot: 0, date: 1 });
  assert.match(toChats(tg.take())[0].params.text, / tick group /);
  // старая запись без типа: -100… → supergroup, иначе group
  d1.sqlite.prepare('UPDATE allowed_chats SET type = NULL WHERE chat_id = ?').run(-555);
  await runTickJob(app, { pluginId: tickerId, chatId: -555, tickNo: 6, slot: 0, date: 1 });
  assert.match(toChats(tg.take())[0].params.text, / tick group /);
  d1.sqlite.prepare('UPDATE allowed_chats SET chat_id = ? WHERE chat_id = ?').run(-1001234567890, -555);
  groupIds.add(-1001234567890);
  await runTickJob(app, { pluginId: tickerId, chatId: -1001234567890, tickNo: 7, slot: 0, date: 1 });
  assert.match(toChats(tg.take())[0].params.text, / tick supergroup /);
});

await test('тик в чат, откуда бота выгнали (403 kicked / chat not found): чат убран, админу — один раз', async () => {
  const lost = -1001234567890;
  const orig = tg.call;
  tg.call = async (method, params) => {
    if (method === 'sendMessage' && params.chat_id === lost) {
      throw new TelegramError(method, 403, 'Forbidden: bot was kicked from the supergroup chat');
    }
    return orig.call(tg, method, params);
  };
  d1.sqlite.prepare('UPDATE plugins SET last_error_notify_at = 0 WHERE id = ?').run(tickerId);
  try {
    const r = await runTicks(app, TICK_T + 33 * TICK_INTERVAL_MS);
    assert.equal(r.total, 3);
    let c = tg.take();
    assert.equal(await app.db.isAllowedChat(lost), false);
    const adm = c.filter((x) => x.params.chat_id === '999');
    assert.equal(adm.length, 1);
    assert.match(adm[0].params.text, /убран из разрешённых[\s\S]*bot was kicked/);
    assert.ok(!c.some((x) => x.params.chat_id === users.alice.id)); // автору это не ошибка
    assert.deepEqual(toChats(c).map((m) => m.params.chat_id).sort(), [group.id, -401].sort());
    // второй тик: чата уже нет — ни отправки, ни уведомления
    const r2 = await runTicks(app, TICK_T + 34 * TICK_INTERVAL_MS);
    assert.equal(r2.total, 2);
    c = tg.take();
    assert.ok(!c.some((x) => x.params.chat_id === lost || x.params.chat_id === '999'));
    // «chat not found» (400) — так же
    await app.db.allowChat(-777, 'пропал', 999, 'group');
    tg.call = async (method, params) => {
      if (method === 'sendMessage' && params.chat_id === -777) throw new TelegramError(method, 400, 'Bad Request: chat not found');
      return orig.call(tg, method, params);
    };
    await runTickJob(app, { pluginId: tickerId, chatId: -777, tickNo: 9, slot: 0, date: 1 });
    assert.equal(await app.db.isAllowedChat(-777), false);
    assert.equal(tg.take().filter((x) => x.params.chat_id === '999').length, 1);
  } finally { tg.call = orig; }
});

await test('«📦 Сделать плагин»: число файлов набора — из KIT_FILES', async () => {
  const c = await press(users.alice, dm(users.alice), 'core:kit');
  assert.match(find(c, 'editMessageText').params.text, new RegExp(`пришлю ${KIT_FILES.length} файл`));
});

// ---------- админ: экономика ----------
const DAN = econUsers.dan.id;
const FAY = econUsers.fay.id;
const setBal = (id, b) => d1.sqlite.prepare('UPDATE wallets SET balance = ? WHERE user_id = ?').run(b, id);
const lastLedger = (id) => q('SELECT * FROM coin_ledger WHERE user_id = ? ORDER BY id DESC LIMIT 1', id);
const toAdmin = (calls) => calls.filter((x) => x.params.chat_id === '999' && x.method === 'sendMessage');
const walCode = plugin('wal', `onCommand(ctx){
  const a = ctx.event.argv.map(Number); const c = ctx.coins; let r = null;
  if (ctx.event.command === 'wcharge') r = c.charge(a[0], 'w');
  if (ctx.event.command === 'wgift') r = c.reward(a[0], a[1], 'подарок');
  if (ctx.event.command === 'wpay') r = c.transfer(a[0], a[1], 'перевод w');
  if (ctx.event.command === 'wach') r = ctx.achieve(a[0], 'w1');
  ctx.state.n = (ctx.state.n || 0) + 1;
  ctx.reply('w=' + r);
}`, "commands: { wcharge: 'a', wgift: 'b', wpay: 'c', wach: 'd', wping: 'e' }, achievements: { w1: { title: 'W', emoji: '⭐' } },");
let walId;
const wReply = (calls) => texts(calls).find((t) => /^w=/.test(t));
const wState = () => JSON.parse(q('SELECT data FROM plugin_state WHERE plugin_id = ? AND chat_id = ?', walId, group.id)?.data ?? '{}').n ?? 0;

await test('эконом-админка: не-админу — «Только для админа» (кнопки и /coins)', async () => {
  await upload(users.bob, 'wal.js', walCode);
  walId = (await app.db.getPluginByName('wal')).id;
  await press(users.bob, dm(users.bob), `core:pub:${walId}:1`);
  await send(users.bob, group, 'я тут');
  tg.take();
  const before = [bal(DAN), ledgerCount()];
  for (const data of ['core:eco', `core:ecu:${DAN}:0`, `core:ecadj:${DAN}:100:0`, `core:ecfz:${DAN}:0`,
    `core:admefz:${walId}`, `core:admcb:${walId}:all`, `core:admcbok:${walId}:all`]) {
    const c = await press(users.bob, dm(users.bob), data);
    assert.equal(answers(c)[0].params.text, 'Только для админа', data);
    assert.ok(!find(c, 'editMessageText'), data);
  }
  assert.equal(texts(await send(users.bob, dm(users.bob), `/coins ${DAN} 100`))[0], 'Только для админа.');
  assert.deepEqual([bal(DAN), ledgerCount()], before);
  assert.equal(q('SELECT frozen FROM wallets WHERE user_id = ?', DAN).frozen, 0);
  assert.equal((await app.db.getPlugin(walId)).econ_frozen, 0);
});

await test('эконом-админка: экран «💰 Экономика» — кошельки по балансу, по 10, листание; карточка человека', async () => {
  let c = await press(users.admin, dm(users.admin), 'core:adm');
  assert.ok(find(c, 'editMessageText').params.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 'core:eco'));
  const n = q('SELECT COUNT(*) AS n FROM wallets').n;
  assert.ok(n > 10, 'для листания нужно больше 10 кошельков');
  c = await press(users.admin, dm(users.admin), 'core:eco');
  let v = find(c, 'editMessageText').params;
  assert.match(v.text, new RegExp(`Кошельков: ${n}`));
  const kb = v.reply_markup.inline_keyboard;
  const people = kb.flat().filter((b) => b.callback_data.startsWith('core:ecu:'));
  assert.equal(people.length, 10);
  const top = d1.sqlite.prepare('SELECT user_id FROM wallets ORDER BY balance DESC, user_id LIMIT 10').all().map((r) => r.user_id);
  assert.deepEqual(people.map((b) => Number(b.callback_data.split(':')[2])), top);
  assert.ok(kb.flat().some((b) => b.callback_data === 'core:eco:1'));
  c = await press(users.admin, dm(users.admin), 'core:eco:1');
  v = find(c, 'editMessageText').params;
  assert.match(v.text, /Стр\. 2\//);
  assert.ok(v.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 'core:eco:0'));
  // карточка
  c = await press(users.admin, dm(users.admin), `core:ecu:${DAN}:1`);
  v = find(c, 'editMessageText').params;
  assert.match(v.text, new RegExp(`Дэн</b> · <code>${DAN}</code>`));
  assert.match(v.text, new RegExp(`💰 ${bal(DAN)}`));
  assert.match(v.text, /Доходы за 7 дней/);
  assert.match(v.text, /Последние операции<\/b> \(20\)/);
  assert.match(v.text, /<code>[+−]\d+<\/code> · \S+ · .* · \d\d\.\d\d \d\d:\d\d/);
  const btns = v.reply_markup.inline_keyboard;
  assert.deepEqual(btns[0].map((b) => [b.text, b.callback_data]),
    [['+50', `core:ecadj:${DAN}:50:1`], ['+100', `core:ecadj:${DAN}:100:1`], ['−50', `core:ecadj:${DAN}:-50:1`], ['−100', `core:ecadj:${DAN}:-100:1`]]);
  assert.equal(btns[1][0].callback_data, `core:ecfz:${DAN}:1`);
  assert.equal(btns[2][0].callback_data, 'core:eco:1');
});

await test('эконом-админка: кнопки ±50/±100 — баланс не ниже 0, журнал «админ», фактическое изменение', async () => {
  setBal(FAY, 70);
  let c = await press(users.admin, dm(users.admin), `core:ecadj:${FAY}:-100:0`);
  assert.equal(answers(c)[0].params.text, 'Списано только 70 (ниже нуля нельзя) → баланс 0 💰');
  assert.equal(bal(FAY), 0);
  const l = lastLedger(FAY);
  assert.deepEqual([l.delta, l.balance_after, l.plugin_id, l.chat_id, l.reason, l.actor, l.op],
    [-70, 0, null, null, 'админ: корректировка', 'admin', 'adjust']);
  assert.match(find(c, 'editMessageText').params.text, /<code>−70<\/code> · админ · админ: корректировка/);
  // с нулевого баланса списывать нечего — журнал не пишется
  const n0 = ledgerCount();
  c = await press(users.admin, dm(users.admin), `core:ecadj:${FAY}:-50:0`);
  assert.match(answers(c)[0].params.text, /Списано только 0/);
  assert.equal(ledgerCount(), n0);
  c = await press(users.admin, dm(users.admin), `core:ecadj:${FAY}:100:0`);
  assert.equal(answers(c)[0].params.text, '+100 → баланс 100 💰');
  c = await press(users.admin, dm(users.admin), `core:ecadj:${FAY}:-50:0`);
  assert.equal(answers(c)[0].params.text, '−50 → баланс 50 💰');
  assert.equal(bal(FAY), 50);
  // доходы по источникам: админ
  assert.match(find(c, 'editMessageText').params.text, /\nадмин — 100\n/);
  // в профиле — «админ», а не «ядро»
  assert.match(texts(await send(econUsers.fay, group, '/profile'))[0], /<code>−50<\/code> · админ · админ: корректировка/);
});

await test('эконом-админка: /coins id — карточка; /coins id ±N причина — точная сумма, с обрезкой до 0', async () => {
  let c = await send(users.admin, dm(users.admin), `/coins ${FAY}`);
  const m = find(c, 'sendMessage').params;
  assert.match(m.text, /Фая<\/b>/);
  assert.equal(m.reply_markup.inline_keyboard[0].length, 4);
  c = await send(users.admin, dm(users.admin), `/coins ${FAY} +25 приз за мем`);
  assert.equal(texts(c)[0], `💰 Фая (<code>${FAY}</code>): +25 → баланс 75 💰`);
  assert.equal(lastLedger(FAY).reason, 'админ: приз за мем');
  c = await send(users.admin, dm(users.admin), `/coins ${FAY} −500`);
  assert.equal(texts(c)[0], `💰 Фая (<code>${FAY}</code>): Списано только 75 (ниже нуля нельзя) → баланс 0 💰`);
  assert.equal(bal(FAY), 0);
  await send(users.admin, dm(users.admin), `/coins ${FAY} 30`);
  assert.equal(bal(FAY), 30);
  for (const bad of ['', 'abc', `${FAY} 0`, `${FAY} причина без суммы`, `${FAY} +1.5`]) {
    assert.match(texts(await send(users.admin, dm(users.admin), `/coins ${bad}`.trim()))[0], /Использование/, bad);
  }
  assert.match(texts(await send(users.admin, dm(users.admin), '/coins 424242 5'))[0], /Кошелька <code>424242<\/code> нет/);
  // /coins нельзя занять плагином
  const up = await upload(users.bob, 'cc.js', plugin('coinsy', 'onCommand(ctx){}', "commands: { coins: 'x' },"));
  assert.match(texts(up)[0], /зарезервирована ядром/);
});

await test('заморозка кошелька: плагины (charge/reward/transfer), /give, бонус — нельзя; ачивки и админ — можно', async () => {
  setBal(DAN, 100); setBal(FAY, 100);
  let c = await press(users.admin, dm(users.admin), `core:ecfz:${DAN}:0`);
  assert.equal(answers(c)[0].params.text, '🧊 Кошелёк заморожен');
  assert.match(find(c, 'editMessageText').params.text, /кошелёк заморожен/);
  assert.equal(find(c, 'editMessageText').params.reply_markup.inline_keyboard[1][0].callback_data, `core:ecuf:${DAN}:0`);
  const snap = () => [bal(DAN), bal(FAY), ledgerCount(), wState()];
  const b0 = snap();
  const FROZEN = '💸 Кошелёк заморожен админом — ничего не произошло.';
  for (const [who, cmd] of [[econUsers.dan, '/wcharge 5'], [econUsers.dan, `/wpay ${FAY} 5`],
    [econUsers.fay, `/wgift ${DAN} 5`], [econUsers.fay, `/wpay ${DAN} 5`]]) {
    c = await send(who, group, cmd);
    assert.deepEqual(texts(c), [FROZEN], cmd);
  }
  assert.deepEqual(snap(), b0); // ни монет, ни журнала, ни состояния
  c = await send(econUsers.dan, group, '/wping');
  assert.equal(wReply(c), 'w=null');
  // ачивка замороженному — можно (это не монеты)
  c = await send(econUsers.fay, group, `/wach ${DAN}`);
  assert.equal(wReply(c), 'w=true');
  // /give в обе стороны
  assert.equal(texts(await sendReply(econUsers.dan, group, '/give 5', econUsers.fay))[0], '💸 Кошелёк заморожен админом.');
  assert.equal(texts(await sendReply(econUsers.fay, group, '/give 5', econUsers.dan))[0], '💸 Кошелёк заморожен админом.');
  assert.deepEqual([bal(DAN), bal(FAY)], [100, 100]);
  // ежедневный бонус не начисляется, день не отмечается
  const day = mskDay();
  d1.sqlite.prepare('UPDATE wallets SET last_bonus_day = ? WHERE user_id = ?').run(day - 1, DAN);
  await send(econUsers.dan, group, 'привет');
  assert.equal(bal(DAN), 100);
  assert.equal(await app.db.claimDailyBonus(DAN, day), false);
  assert.equal(q('SELECT last_bonus_day FROM wallets WHERE user_id = ?', DAN).last_bonus_day, day - 1);
  // админ может корректировать замороженный
  await send(users.admin, dm(users.admin), `/coins ${DAN} 10`);
  assert.equal(bal(DAN), 110);
  // разморозка → всё снова работает, бонус приходит
  c = await press(users.admin, dm(users.admin), `core:ecuf:${DAN}:0`);
  assert.equal(answers(c)[0].params.text, '♨️ Кошелёк разморожен');
  await send(econUsers.dan, group, 'снова тут');
  assert.equal(bal(DAN), 120);
  c = await send(econUsers.dan, group, '/wcharge 5');
  assert.equal(wReply(c), 'w=true');
  assert.equal(bal(DAN), 115);
});

/** Один раз перед следующим d1.batch выполняет fn («другой запрос» между проверкой и пакетом). */
function beforeNextBatch(fn) {
  const orig = d1.batch;
  d1.batch = async (list) => { d1.batch = orig; fn(); return orig.call(d1, list); };
  return () => { d1.batch = orig; };
}

await test('заморозка: гонка — кошелёк/плагин заморожены между проверкой и пакетом → откат всего (applyEconomy)', async () => {
  const snap = () => [bal(DAN), bal(FAY), ledgerCount(), wState(),
    q('SELECT spent FROM plugin_budget WHERE plugin_id = ? AND chat_id = ?', walId, group.id)?.spent ?? 0];
  const ops = [{ type: 'charge', amount: 3, reason: '' }, { type: 'reward', userId: FAY, amount: 4, reason: '' },
    { type: 'achieve', userId: FAY, key: 'w1' }];
  const cases = [
    ['wallet', 'UPDATE wallets SET frozen = ? WHERE user_id = ?', FAY, 'frozen'],
    ['plugin', 'UPDATE plugins SET econ_frozen = ? WHERE id = ?', walId, 'plugin_frozen'],
  ];
  for (const [label, sql, key, reason] of cases) {
    const before = snap();
    const undo = beforeNextBatch(() => d1.sqlite.prepare(sql).run(1, key));
    let r;
    try {
      r = await app.db.applyEconomy({ pluginId: walId, chatId: group.id, fromId: DAN, day: mskDay(), ops, state: { n: 999 } });
    } finally { undo(); d1.sqlite.prepare(sql).run(0, key); }
    assert.equal(r.ok, false, label);
    assert.equal(r.reason, reason, label);
    assert.deepEqual(snap(), before, label);
    assert.equal(q('SELECT COUNT(*) AS n FROM econ_guard').n, 0);
  }
  // без гонки — проходит
  const r = await app.db.applyEconomy({ pluginId: walId, chatId: group.id, fromId: DAN, day: mskDay(), ops: ops.slice(0, 2) });
  assert.equal(r.ok, true);
  // ядро (/give) — тоже под предохранителем
  const undo = beforeNextBatch(() => d1.sqlite.prepare('UPDATE wallets SET frozen = 1 WHERE user_id = ?').run(DAN));
  let g;
  try {
    g = await app.db.applyEconomy({ pluginId: null, chatId: group.id, fromId: DAN, day: mskDay(),
      ops: [{ type: 'transfer', toUserId: FAY, amount: 1, reason: 'перевод' }] });
  } finally { undo(); d1.sqlite.prepare('UPDATE wallets SET frozen = 0 WHERE user_id = ?').run(DAN); }
  assert.deepEqual([g.ok, g.reason, g.frozen], [false, 'frozen', [DAN]]);
});

await test('заморозка экономики плагина: вызовы с монетами/ачивками не применяются, без них — работают; автору — один раз', async () => {
  let c = await press(users.admin, dm(users.admin), `core:adm:${walId}`);
  let card = find(c, 'editMessageText').params;
  assert.ok(card.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === `core:admefz:${walId}`));
  c = await press(users.admin, dm(users.admin), `core:admefz:${walId}`);
  assert.equal(answers(c)[0].params.text, '🧊 Экономика плагина заморожена');
  card = find(c, 'editMessageText').params;
  assert.match(card.text, /Экономика заморожена/);
  assert.ok(card.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === `core:admeuf:${walId}`));
  const toBob = (calls) => calls.filter((x) => x.params.chat_id === users.bob.id);
  assert.equal(toBob(c).length, 1);
  assert.match(toBob(c)[0].params.text, /заморозил экономику твоего плагина «wal»/);
  c = await press(users.admin, dm(users.admin), `core:admefz:${walId}`); // повторно — без уведомления
  assert.equal(toBob(c).length, 0);

  const before = [bal(DAN), bal(FAY), ledgerCount(), wState()];
  for (const cmd of ['/wcharge 1', `/wgift ${FAY} 1`, `/wpay ${FAY} 1`, `/wach ${FAY}`]) {
    c = await send(econUsers.dan, group, cmd);
    assert.deepEqual(texts(c), ['💸 Экономика плагина заморожена — ничего не произошло.'], cmd);
  }
  assert.deepEqual([bal(DAN), bal(FAY), ledgerCount(), wState()], before);
  c = await send(econUsers.dan, group, '/wping');
  assert.equal(wReply(c), 'w=null');
  assert.equal(wState(), before[3] + 1);

  c = await press(users.admin, dm(users.admin), `core:admeuf:${walId}`);
  assert.equal(answers(c)[0].params.text, '♨️ Экономика плагина разморожена');
  assert.match(toBob(c)[0].params.text, /разморозил/);
  c = await send(econUsers.dan, group, `/wgift ${FAY} 1`);
  assert.equal(wReply(c), 'w=true');
});

await test('заморозка экономики плагина в тике: вызов не применяется, автору ошибок не шлём', async () => {
  d1.sqlite.prepare('UPDATE plugins SET econ_frozen = 1, last_error_notify_at = 0 WHERE id = ?').run(tickerId);
  d1.sqlite.prepare('DELETE FROM plugin_state WHERE plugin_id = ? AND chat_id = ?').run(tickerId, group.id); // n = 1 → reward
  const before = [bal(DAN), ledgerCount()];
  await runTickJob(app, { pluginId: tickerId, chatId: group.id, tickNo: 77, slot: 0, date: 1 });
  assert.equal(tg.take().length, 0);
  assert.deepEqual([bal(DAN), ledgerCount()], before);
  d1.sqlite.prepare('UPDATE plugins SET econ_frozen = 0 WHERE id = ?').run(tickerId);
});

await test('откат начислений плагина: 24 ч и за всё время, частичный (потрачено), идемпотентно, переводы не трогаются', async () => {
  await upload(users.bob, 'mint.js', plugin('mint', `onCommand(ctx){
    const a = ctx.event.argv.map(Number);
    const r = ctx.event.command === 'mint' ? ctx.coins.reward(a[0], a[1], 'чеканка') : ctx.coins.transfer(a[0], a[1], 'через mint');
    ctx.reply('m=' + r); }`, "commands: { mint: 'a', mpay: 'b' },"));
  const id = (await app.db.getPluginByName('mint')).id;
  await press(users.bob, dm(users.bob), `core:pub:${id}:1`);
  setBal(DAN, 100); setBal(FAY, 100);
  await send(econUsers.dan, group, `/mint ${FAY} 30`); // «старое» — сдвинем на 2 дня назад
  d1.sqlite.prepare("UPDATE coin_ledger SET created_at = created_at - 172800 WHERE plugin_id = ? AND op = 'reward'").run(id);
  await send(econUsers.dan, group, `/mint ${FAY} 20`);
  await send(econUsers.fay, group, `/mint ${DAN} 40`);
  await send(econUsers.dan, group, `/mpay ${FAY} 10`); // перевод через плагин — не откатывается
  tg.take();
  assert.deepEqual([bal(DAN), bal(FAY)], [130, 160]);
  setBal(DAN, 15); // Дэн почти всё потратил

  // карточка плагина: статистика
  let c = await press(users.admin, dm(users.admin), `core:adm:${id}`);
  const card = find(c, 'editMessageText').params.text;
  assert.match(card, /сегодня: 60 · 7 дней: 90 · всего: 90/);
  assert.match(card, /автору: 0/);
  assert.match(card, /1\. Фая — 50\n2\. Дэн — 40/);

  // подтверждение
  c = await press(users.admin, dm(users.admin), `core:admcb:${id}:24`);
  let v = find(c, 'editMessageText').params;
  assert.match(v.text, /Получателей: 2 · начислено: 60 · спишется: 35 · не хватит \(уже потрачено\): 25/);
  assert.deepEqual(v.reply_markup.inline_keyboard[0].map((b) => b.callback_data), [`core:admcbok:${id}:24`, `core:adm:${id}`]);
  assert.deepEqual([bal(DAN), bal(FAY)], [15, 160]); // пока ничего не списано

  c = await press(users.admin, dm(users.admin), `core:admcbok:${id}:24`);
  v = find(c, 'editMessageText').params;
  assert.match(v.text, /Получателей: 2 \(строк начислений: 2, всего 60 💰\)\nСписано: 35 💰 у 2 чел\.\nНе удалось списать \(уже потрачено\): 25 💰/);
  assert.deepEqual([bal(DAN), bal(FAY)], [0, 140]);
  const rows = d1.sqlite.prepare("SELECT user_id, delta, balance_after, plugin_id, actor, reason FROM coin_ledger WHERE op = 'clawback' ORDER BY user_id").all();
  assert.deepEqual(rows.map((r) => [r.user_id, r.delta, r.balance_after, r.plugin_id, r.actor, r.reason]),
    [[DAN, -15, 0, null, 'admin', 'админ: откат начислений плагина mint'], [FAY, -20, 140, null, 'admin', 'админ: откат начислений плагина mint']]);
  const marked = d1.sqlite.prepare('SELECT op, delta, reversed_at IS NOT NULL AS rev FROM coin_ledger WHERE plugin_id = ? ORDER BY id').all(id);
  assert.deepEqual(marked.map((r) => [r.op, r.delta, r.rev]),
    [['reward', 30, 0], ['reward', 20, 1], ['reward', 40, 1], ['transfer', -10, 0], ['transfer', 10, 0]]);

  // повторно — ничего (и подтверждение не открывается)
  const n0 = ledgerCount();
  c = await press(users.admin, dm(users.admin), `core:admcbok:${id}:24`);
  assert.match(answers(c)[0].params.text, /Нечего откатывать за 24 ч — всё уже откачено/);
  c = await press(users.admin, dm(users.admin), `core:admcb:${id}:24`);
  assert.match(answers(c)[0].params.text, /Нечего откатывать/);
  assert.equal(ledgerCount(), n0);
  assert.deepEqual([bal(DAN), bal(FAY)], [0, 140]);

  // за всё время — остаётся только «старое» начисление Фае
  c = await press(users.admin, dm(users.admin), `core:admcb:${id}:all`);
  assert.match(find(c, 'editMessageText').params.text, /Получателей: 1 · начислено: 30 · спишется: 30/);
  c = await press(users.admin, dm(users.admin), `core:admcbok:${id}:all`);
  assert.match(find(c, 'editMessageText').params.text, /Списано: 30 💰 у 1 чел\.\nНе удалось списать \(уже потрачено\): 0 💰/);
  assert.deepEqual([bal(DAN), bal(FAY)], [0, 110]);
  c = await press(users.admin, dm(users.admin), `core:admcbok:${id}:all`);
  assert.match(answers(c)[0].params.text, /всё уже откачено/);
  assert.equal(bal(FAY), 110);

  // гонка двух откатов: строки пометили между подсчётом и пакетом → ничего не списано
  await send(econUsers.dan, group, `/mint ${FAY} 5`);
  tg.take();
  const undo = beforeNextBatch(() => d1.sqlite.prepare("UPDATE coin_ledger SET reversed_at = 1 WHERE plugin_id = ? AND op = 'reward'").run(id));
  let r;
  try { r = await app.db.clawbackPlugin(id, 0, 'админ: тест'); } finally { undo(); }
  assert.equal(r.conflict, true);
  assert.equal(bal(FAY), 115);
  assert.equal(q('SELECT COUNT(*) AS n FROM econ_guard').n, 0);
  // в карточке видно, сколько откачено
  c = await press(users.admin, dm(users.admin), `core:adm:${id}`);
  assert.match(find(c, 'editMessageText').params.text, /уже откачено: 95/);
});

await test('автоалерты админу: >150 одному за день, бюджет исчерпан, автор — главный получатель; не чаще раза в день', async () => {
  await send(users.eve, group, 'привет'); // кошелёк автора
  await upload(users.eve, 'alr.js', plugin('alr', `onCommand(ctx){
    const a = ctx.event.argv.map(Number); ctx.reply('a=' + ctx.coins.reward(a[0], a[1], 'щедро')); }`, "commands: { agift: 'a' },"));
  const id = (await app.db.getPluginByName('alr')).id;
  await press(users.eve, dm(users.eve), `core:pub:${id}:1`);
  tg.take();
  const alerts = (calls, re = /alr/) => toAdmin(calls).filter((x) => re.test(x.params.text)).map((x) => x.params.text);

  let c = await send(econUsers.dan, group, `/agift ${FAY} 100`);
  assert.deepEqual(alerts(c), []);
  c = await send(econUsers.dan, group, `/agift ${FAY} 51`); // 151 > 150
  assert.equal(alerts(c).length, 1);
  assert.match(alerts(c)[0], /Фая \(<code>11<\/code>\) получил от плагина сегодня 151 💰/);
  c = await send(econUsers.dan, group, `/agift ${FAY} 9`); // снова > 150 — уже было сегодня
  assert.deepEqual(alerts(c), []);
  c = await send(econUsers.dan, group, `/agift ${DAN} 40`); // 200 — бюджет исчерпан
  assert.equal(alerts(c).length, 1);
  assert.match(alerts(c)[0], /исчерпал дневной бюджет наград \(200 💰\) в чате <code>-100500<\/code>/);
  // во втором чате бюджет свой; снова исчерпан — алерта нет (раз в день на плагин)
  const g2 = { id: -401, type: 'supergroup', title: 'Второй чат' };
  c = await send(econUsers.dan, g2, `/agift ${DAN} 200`);
  assert.deepEqual(alerts(c), []);
  assert.equal(q('SELECT COUNT(*) AS n FROM admin_alerts WHERE plugin_id = ?', id).n, 2);

  // автор — главный получатель своего плагина
  await upload(users.eve, 'self.js', plugin('selfie', `onCommand(ctx){
    const a = ctx.event.argv.map(Number); ctx.reply('s=' + ctx.coins.reward(a[0], a[1], 'себе')); }`, "commands: { sgift: 'a' },"));
  const sid = (await app.db.getPluginByName('selfie')).id;
  await press(users.eve, dm(users.eve), `core:pub:${sid}:1`);
  tg.take();
  await send(users.eve, group, `/sgift ${FAY} 30`);
  c = await send(users.eve, group, `/sgift ${users.eve.id} 30`); // поровну, но < 50
  assert.deepEqual(alerts(c, /selfie/), []);
  c = await send(users.eve, group, `/sgift ${users.eve.id} 20`); // автор 50 ≥ 30 — главный
  assert.equal(alerts(c, /selfie/).length, 1);
  assert.match(alerts(c, /selfie/)[0], /больше всех от плагина сегодня получил его автор — 50 💰/);
  c = await send(users.eve, group, `/sgift ${users.eve.id} 5`);
  assert.deepEqual(alerts(c, /selfie/), []);
  // карточка плагина: сколько получил автор
  c = await press(users.admin, dm(users.admin), `core:adm:${sid}`);
  assert.match(find(c, 'editMessageText').params.text, /автору: 55/);
  assert.match(find(c, 'editMessageText').params.text, /1\. Ева \(автор\) — 55/);
  // удаление плагина чистит его алерты
  await press(users.eve, dm(users.eve), `core:delok:${sid}`);
  assert.equal(q('SELECT COUNT(*) AS n FROM admin_alerts WHERE plugin_id = ?', sid).n, 0);
  tg.take();
});

await test('миграция 0005: actor/op для старых строк журнала (перевод плагина = пара соседних строк)', async () => {
  const db = new DatabaseSync(':memory:');
  for (const f of readdirSync('migrations').sort().filter((x) => x < '0005')) db.exec(readFileSync(`migrations/${f}`, 'utf8'));
  const ins = db.prepare('INSERT INTO coin_ledger (user_id, delta, balance_after, plugin_id, chat_id, reason, created_at) VALUES (?, ?, 0, ?, 1, ?, ?)');
  ins.run(1, 100, null, 'Стартовый капитал', 10);
  ins.run(1, 10, null, 'Ежедневный бонус', 11);
  ins.run(1, -5, null, 'перевод', 12);
  ins.run(1, -7, 3, 'ставка', 20);   // charge
  ins.run(2, 7, 3, 'выигрыш', 20);   // reward (другая причина)
  ins.run(1, -9, 3, 'проигрыш', 21); // transfer …
  ins.run(2, 9, 3, 'проигрыш', 21);  // … пара
  ins.run(2, 9, 3, 'возврат', 21);   // reward
  db.exec(readFileSync('migrations/0005_admin_economy.sql', 'utf8'));
  const rows = db.prepare('SELECT actor, op FROM coin_ledger ORDER BY id').all().map((r) => [r.actor, r.op]);
  assert.deepEqual(rows, [['core', 'start'], ['core', 'bonus'], ['core', null], ['plugin', 'charge'], ['plugin', 'reward'],
    ['plugin', 'transfer'], ['plugin', 'transfer'], ['plugin', 'reward']]);
});

// ---------- лимит частоты ДО транзакции ----------
await test('лимит частоты: вызов сверх лимита отклоняется целиком — ни монет, ни state, ни сообщений', async () => {
  await upload(users.alice, 'rl.js', plugin('ratecoin', `onCommand(ctx){
    ctx.state.n = (ctx.state.n || 0) + 1;
    ctx.coins.reward(ctx.event.from.id, 1, 'спам');
    for (let i = 0; i < 5; i++) ctx.reply('m' + i);
  }, onCallback(ctx){ ctx.state.n = (ctx.state.n || 0) + 100; ctx.reply('cb'); }`, "commands: { rlc: 'r' },"));
  const id = (await app.db.getPluginByName('ratecoin')).id;
  await press(users.alice, dm(users.alice), `core:pub:${id}:1`);
  tg.take();
  const st = () => JSON.parse(q('SELECT data FROM plugin_state WHERE plugin_id = ? AND chat_id = ?', id, group.id)?.data ?? '{}').n ?? 0;
  const rate = () => q('SELECT count FROM rate_limits WHERE plugin_id = ? AND chat_id = ?', id, group.id)?.count ?? 0;
  const b0 = bal(users.bob.id);
  for (let i = 0; i < 4; i++) {
    const c = await send(users.bob, group, '/rlc');
    assert.equal(c.filter((x) => x.method === 'sendMessage' && x.params.chat_id === group.id).length, 5);
  }
  assert.deepEqual([st(), bal(users.bob.id), rate()], [4, b0 + 4, 20]);
  d1.sqlite.prepare('UPDATE plugins SET last_error_notify_at = 0 WHERE id = ?').run(id);
  let c = await send(users.bob, group, '/rlc');
  assert.equal(c.filter((x) => x.params.chat_id === group.id).length, 0, 'в чат ничего');
  assert.ok(c.some((x) => x.params.chat_id === users.alice.id && /\[rate\].*отклонён целиком/.test(x.params.text)));
  assert.deepEqual([st(), bal(users.bob.id), rate()], [4, b0 + 4, 20], 'монеты и state не тронуты, счётчик не вырос');
  // кнопка сверх лимита — всплывашка-алерт, state не меняется
  c = await press(users.bob, group, `p:${id}:x`);
  const ans = c.find((x) => x.method === 'answerCallbackQuery').params;
  assert.equal(ans.text, 'Плагин перегружен, попробуй через минуту');
  assert.equal(ans.show_alert, true);
  assert.equal(st(), 4);
  // новая минута — снова можно
  d1.sqlite.prepare('UPDATE rate_limits SET window = window - 1 WHERE plugin_id = ?').run(id);
  c = await send(users.bob, group, '/rlc');
  assert.equal(c.filter((x) => x.method === 'sendMessage' && x.params.chat_id === group.id).length, 5);
  assert.deepEqual([st(), rate()], [5, 5]);
});

await test('лимит частоты: отказ экономики возвращает сообщения в счётчик', async () => {
  const id = (await app.db.getPluginByName('ratecoin')).id;
  d1.sqlite.prepare('UPDATE plugins SET econ_frozen = 1 WHERE id = ?').run(id);
  try {
    const c = await send(users.bob, group, '/rlc');
    assert.match(texts(c)[0], /Экономика плагина заморожена/);
    assert.equal(q('SELECT count FROM rate_limits WHERE plugin_id = ? AND chat_id = ?', id, group.id).count, 0);
  } finally {
    d1.sqlite.prepare('UPDATE plugins SET econ_frozen = 0 WHERE id = ?').run(id);
  }
});

// ---------- проверка HTML ----------
await test('HTML: допустимая разметка проходит, битая — понятная ошибка (reply, edit, caption)', async () => {
  for (const ok of ['<b>ж</b> <i>к</i> <u>п</u> <s>з</s> <strong>1</strong><em>2</em><ins>3</ins><strike>4</strike><del>5</del>',
    '<a href="tg://user?id=1">Вася &amp; Ко</a> &lt;3 &gt; &quot; &#128512; &#x1F600; -> ок',
    '<pre><code class="language-js">a &lt; b</code></pre>', '<code>x</code>', '<blockquote expandable>цитата</blockquote>',
    '<tg-spoiler>с</tg-spoiler><span class="tg-spoiler">п</span>', '<b><i>вложенно</i></b>', '<tg-emoji emoji-id="5368324170671202286">👍</tg-emoji>']) {
    assert.equal(checkHtml(ok), null, ok);
  }
  const bad = [
    ['<b>жирный', /незакрытый тег <b>/], ['a</b>', /лишний закрывающий тег <\/b>/], ['<b><i>x</b></i>', /незакрытый тег <i>/],
    ['<div>x</div>', /тег <div> не поддерживается/], ['a<br>b', /<br>.*перенос строки/], ['1 < 2', /символ «<» вне тега/],
    ['Том & Джерри', /после & должна быть сущность/], ['&nbsp;', /&nbsp;/], ['<span>x</span>', /tg-spoiler/],
    ['<a>x</a>', /без href/], ['<pre><b>x</b></pre>', /внутри <pre>/], ['<code><i>x</i></code>', /внутри <code>/],
    ['<blockquote><blockquote>x</blockquote></blockquote>', /blockquote/], ['<b/>', /самозакрывающийся/],
  ];
  for (const [t, re] of bad) assert.match(checkHtml(t) ?? 'OK', re, t);
  // в песочнице: только при html: true
  assert.equal(runCmd("ctx.reply('1 < 2 & 3')").actions[0].text, '1 < 2 & 3');
  badOutput(() => runCmd("ctx.reply('<b>x', { html: true })"), /ctx\.reply\(\): html: незакрытый тег <b>/);
  badOutput(() => runCmd(`ctx.sendPhoto('${FID}', { caption: 'a & b', html: true })`), /sendPhoto\(\) \(caption\): html: /);
  assert.equal(runCmd(`ctx.sendPhoto('${FID}', { caption: 'a & b' })`).actions[0].caption, 'a & b');
  badOutput(() => runPlugin(app.QuickJS, "const plugin = { name: 'u', description: 'u', commands: { u: 'u' }, onCallback(ctx) { ctx.edit('<i>x</b>', { html: true }); } };",
    'onCallback', { type: 'callback', chat: { id: 1 }, from: { id: 7 }, messageId: 5, data: 'x', messageKind: 'text' }, {}), /ctx\.edit\(\): html:/);
  badOutput(() => runCmd("ctx.editByKey('k', '<x>', { html: true })"), /ctx\.editByKey\(\): html: тег <x>/);
});

await test('тексты ошибок: кнопки — «массив РЯДОВ», реакции — раздел AGENTS.md', async () => {
  badOutput(() => runCmd("ctx.reply('x', { buttons: [{ text: 'a', data: 'b' }] })"), /buttons — массив РЯДОВ: \[\[\{ text, data \}\]\]/);
  badOutput(() => runCmd("ctx.reply('x', { buttons: { text: 'a' } })"), /массив РЯДОВ/);
  badOutput(() => runCmd("ctx.react('🦖')"), /«Картинки, GIF, стикеры и реакции» в AGENTS\.md/);
});

// ---------- ctx.edit под фото/GIF/стикером, ctx.editButtons ----------
async function pressOn(from, chat, data, message) {
  await handleUpdate(app, { update_id: updateId++, callback_query: {
    id: `cb${updateId}`, from, data, message: { message_id: 778, chat, ...message },
  } });
  return tg.take();
}
let editsId;
await test('ctx.edit: под фото/GIF — editMessageCaption; event.messageKind и event.text (подпись)', async () => {
  await upload(users.alice, 'edits.js', plugin('edits', `onCallback(ctx){
    const d = ctx.event.data;
    if (d === 'kind') ctx.answer(ctx.event.messageKind + '|' + ctx.event.text);
    if (d === 'edit') ctx.edit('<b>новая</b> подпись', { html: true, buttons: [[{ text: 'ещё', data: 'edit' }]] });
    if (d === 'btn') ctx.editButtons([[{ text: 'новая', data: 'btn' }]]);
    if (d === 'nobtn') ctx.editButtons(null);
    if (d === 'long') ctx.edit('x'.repeat(1500));
  }, onCommand(ctx){ ctx.reply('ok'); }`, "commands: { edits: 'e' },"));
  editsId = (await app.db.getPluginByName('edits')).id;
  await press(users.alice, dm(users.alice), `core:pub:${editsId}:1`);
  tg.take();
  const photo = { photo: [{ file_id: 'p' }], caption: 'подпись мема' };
  let c = await pressOn(users.bob, group, `p:${editsId}:kind`, photo);
  assert.equal(find(c, 'answerCallbackQuery').params.text, 'photo|подпись мема');
  c = await pressOn(users.bob, group, `p:${editsId}:kind`, { sticker: { file_id: 's' } });
  assert.equal(find(c, 'answerCallbackQuery').params.text, 'sticker|');
  c = await pressOn(users.bob, group, `p:${editsId}:kind`, { animation: { file_id: 'a' }, document: { file_id: 'a' }, caption: 'гиф' });
  assert.equal(find(c, 'answerCallbackQuery').params.text, 'animation|гиф');
  c = await pressOn(users.bob, group, `p:${editsId}:kind`, { text: 'текст' });
  assert.equal(find(c, 'answerCallbackQuery').params.text, 'text|текст');

  c = await pressOn(users.bob, group, `p:${editsId}:edit`, photo);
  const e = find(c, 'editMessageCaption').params;
  assert.deepEqual([e.chat_id, e.message_id, e.caption, e.parse_mode], [group.id, 778, '<b>новая</b> подпись', 'HTML']);
  assert.equal(e.reply_markup.inline_keyboard[0][0].callback_data, `p:${editsId}:edit`);
  assert.ok(!find(c, 'editMessageText'));
  c = await pressOn(users.bob, group, `p:${editsId}:edit`, { text: 'текст' });
  assert.ok(find(c, 'editMessageText'));
  // подпись длиннее 1024 — ошибка автору, правки нет
  d1.sqlite.prepare('UPDATE plugins SET last_error_notify_at = 0 WHERE id = ?').run(editsId);
  c = await pressOn(users.bob, group, `p:${editsId}:long`, photo);
  assert.ok(!find(c, 'editMessageCaption'));
  assert.ok(c.some((x) => x.params.chat_id === users.alice.id && /подпись к фото\/GIF длиннее 1024/.test(x.params.text)));
});

await test('ctx.editButtons — editMessageReplyMarkup под любым сообщением; ctx.edit под стикером — понятная ошибка', async () => {
  const sticker = { sticker: { file_id: 's' } };
  let c = await pressOn(users.bob, group, `p:${editsId}:btn`, sticker);
  const m = find(c, 'editMessageReplyMarkup').params;
  assert.deepEqual([m.chat_id, m.message_id, m.reply_markup.inline_keyboard[0][0].callback_data], [group.id, 778, `p:${editsId}:btn`]);
  c = await pressOn(users.bob, group, `p:${editsId}:nobtn`, { text: 't' });
  assert.deepEqual(find(c, 'editMessageReplyMarkup').params.reply_markup, { inline_keyboard: [] });
  d1.sqlite.prepare('UPDATE plugins SET last_error_notify_at = 0 WHERE id = ?').run(editsId);
  c = await pressOn(users.bob, group, `p:${editsId}:edit`, sticker);
  assert.ok(!find(c, 'editMessageText') && !find(c, 'editMessageCaption'));
  assert.ok(c.some((x) => x.params.chat_id === users.alice.id && /у стикера нет текста — меняй только кнопки: ctx\.editButtons/.test(x.params.text)));
  // editButtons — только в onCallback
  badOutput(() => runPlugin(app.QuickJS, "const plugin = { name: 'u', description: 'u', commands: { u: 'u' }, onCommand(ctx) { ctx.editButtons = null; } };" +
    "globalThis.JSON.stringify = ((orig) => (v) => orig(v && v.actions ? { ...v, actions: [{ type: 'editButtons', opts: {} }] } : v))(JSON.stringify);",
  'onCommand', { type: 'command', chat: { id: 1 }, from: { id: 7 }, messageId: 5 }, {}), /editButtons\(\) доступен только в onCallback/);
});

// ---------- сообщения по ключу ----------
const keyedCode = (name, cmds) => plugin(name, `onCommand(ctx){
    const [k, ...rest] = ctx.event.argv; const t = rest.join(' ');
    const c = ctx.event.command.replace(/^${name}_/, '');
    if (c === 'post') ctx.reply('опрос: ' + t, { key: k, buttons: [[{ text: 'я', data: 'me' }]] });
    if (c === 'pic') ctx.sendPhoto('${FID}', { caption: 'фото', key: k });
    if (c === 'stk') ctx.sendSticker('${FID}', { key: k });
    if (c === 'edit') ctx.editByKey(k, t || 'правка');
    if (c === 'btn') ctx.editButtonsByKey(k, [[{ text: 'новая', data: 'n' }]]);
    if (c === 'del') ctx.deleteByKey(k);
  },
  onTick(ctx){ ctx.editByKey('poll', 'опрос закрыт'); ctx.editButtonsByKey('pic', null); }`,
`commands: { ${cmds.map((c) => `${name}_${c}: '${c}'`).join(', ')} },`);
let keyedId, keyed2Id;
const kRow = (pid, chat, key) => q('SELECT message_id, kind FROM plugin_messages WHERE plugin_id = ? AND chat_id = ? AND key = ?', pid, chat, key) ?? null;
await test('ключи: reply/sendPhoto/sendSticker с key запоминают message_id (последний на ключ)', async () => {
  await upload(users.alice, 'keyed.js', keyedCode('kd', ['post', 'pic', 'stk', 'edit', 'btn', 'del']));
  keyedId = (await app.db.getPluginByName('kd')).id;
  await press(users.alice, dm(users.alice), `core:pub:${keyedId}:1`);
  tg.take();
  let c = await send(users.bob, group, '/kd_post poll кто на созвоне?');
  const first = find(c, 'sendMessage');
  assert.equal(first.params.reply_markup.inline_keyboard[0][0].callback_data, `p:${keyedId}:me`);
  const id1 = kRow(keyedId, group.id, 'poll');
  assert.equal(id1.kind, 'text');
  assert.ok(id1.message_id > 0);
  c = await send(users.bob, group, '/kd_post poll второй');
  assert.ok(find(c, 'sendMessage'));
  assert.ok(kRow(keyedId, group.id, 'poll').message_id > id1.message_id, 'хранится последнее сообщение');
  assert.equal(q('SELECT COUNT(*) AS n FROM plugin_messages WHERE plugin_id = ? AND key = ?', keyedId, 'poll').n, 1);
  c = await send(users.bob, group, '/kd_pic pic');
  assert.ok(find(c, 'sendPhoto'));
  assert.equal(kRow(keyedId, group.id, 'pic').kind, 'photo');
  c = await send(users.bob, group, '/kd_stk stk');
  assert.equal(kRow(keyedId, group.id, 'stk').kind, 'sticker');
  badOutput(() => runCmd("ctx.reply('x', { key: 'Bad Key' })"), /key — строка a-z, 0-9, _/);
  badOutput(() => runCmd("ctx.editByKey(undefined, 'x')"), /нужен ключ сообщения/);
  badOutput(() => runCmd("ctx.deleteByKey('a'.repeat(33))"), /deleteByKey\(\): key/);
});

await test('ключи: onTick правит своё сообщение по ключу (editMessageText / editMessageReplyMarkup)', async () => {
  const poll = kRow(keyedId, group.id, 'poll').message_id;
  const pic = kRow(keyedId, group.id, 'pic').message_id;
  await runTickJob(app, { pluginId: keyedId, chatId: group.id, tickNo: 77, slot: 0, date: 1 });
  const c = tg.take();
  const e = find(c, 'editMessageText').params;
  assert.deepEqual([e.chat_id, e.message_id, e.text, e.reply_markup], [group.id, poll, 'опрос закрыт', { inline_keyboard: [] }]);
  const b = find(c, 'editMessageReplyMarkup').params;
  assert.deepEqual([b.chat_id, b.message_id, b.reply_markup], [group.id, pic, { inline_keyboard: [] }]);
});

await test('ключи: фото — editMessageCaption, стикер — ошибка автору, кнопки по ключу', async () => {
  let c = await send(users.bob, group, '/kd_edit pic новая подпись');
  const e = find(c, 'editMessageCaption').params;
  assert.deepEqual([e.message_id, e.caption], [kRow(keyedId, group.id, 'pic').message_id, 'новая подпись']);
  d1.sqlite.prepare('UPDATE plugins SET last_error_notify_at = 0 WHERE id = ?').run(keyedId);
  c = await send(users.bob, group, '/kd_edit stk текст');
  assert.ok(!find(c, 'editMessageText') && !find(c, 'editMessageCaption'));
  assert.ok(c.some((x) => x.params.chat_id === users.alice.id && /стикер, у него нет текста/.test(x.params.text)));
  c = await send(users.bob, group, '/kd_btn stk');
  const m = find(c, 'editMessageReplyMarkup').params;
  assert.deepEqual([m.message_id, m.reply_markup.inline_keyboard[0][0].callback_data], [kRow(keyedId, group.id, 'stk').message_id, `p:${keyedId}:n`]);
});

await test('ключи: изоляция по плагину и чату, неизвестный ключ — ничего (строка в логе теста)', async () => {
  // другой чат — своего «poll» нет
  const g2 = { id: -401, type: 'supergroup', title: 'Второй чат' };
  let c = await send(users.bob, g2, '/kd_edit poll чужое');
  assert.ok(!find(c, 'editMessageText'));
  assert.equal(c.length, 0);
  // другой плагин с тем же ключом
  await upload(users.eve, 'keyed2.js', keyedCode('ke', ['edit', 'del']));
  keyed2Id = (await app.db.getPluginByName('ke')).id;
  await press(users.eve, dm(users.eve), `core:pub:${keyed2Id}:1`);
  tg.take();
  c = await send(users.bob, group, '/ke_edit poll взлом');
  assert.ok(!find(c, 'editMessageText'));
  c = await send(users.bob, group, '/ke_del poll');
  assert.ok(!find(c, 'deleteMessage'));
  assert.ok(kRow(keyedId, group.id, 'poll'));
  // тест в личке автора: строка в логах
  c = await send(users.eve, dm(users.eve), '/ke_edit nope x');
  assert.ok(texts(c).some((t) => /логи/.test(t) && /нет сообщения с ключом «nope» — пропущено/.test(t)));
});

await test('ключи: deleteByKey удаляет своё сообщение и забывает ключ; не входит в лимит частоты', async () => {
  const poll = kRow(keyedId, group.id, 'poll').message_id;
  const rate = () => q('SELECT count FROM rate_limits WHERE plugin_id = ? AND chat_id = ?', keyedId, group.id)?.count ?? 0;
  const r0 = rate();
  let c = await send(users.bob, group, '/kd_del poll');
  assert.deepEqual(find(c, 'deleteMessage').params, { chat_id: group.id, message_id: poll });
  assert.equal(kRow(keyedId, group.id, 'poll'), null);
  assert.equal(rate(), r0);
  c = await send(users.bob, group, '/kd_del poll');
  assert.equal(c.length, 0);
  // сообщение удалили руками — ключ забывается, автору не ошибка
  await send(users.bob, group, '/kd_post poll снова');
  const orig = tg.call;
  tg.call = async (method, params) => {
    if (method === 'editMessageText') { tg.calls.push({ method, params }); throw new TelegramError(method, 400, 'Bad Request: message to edit not found'); }
    return orig.call(tg, method, params);
  };
  try { c = await send(users.bob, group, '/kd_edit poll x'); } finally { tg.call = orig; }
  assert.ok(!c.some((x) => x.params.chat_id === users.alice.id));
  assert.equal(kRow(keyedId, group.id, 'poll'), null);
  // удаление плагина чистит ключи
  await press(users.eve, dm(users.eve), `core:delok:${keyed2Id}`);
  await send(users.bob, group, '/kd_post poll ещё');
  await press(users.alice, dm(users.alice), `core:delok:${keyedId}`);
  tg.take();
  assert.equal(q('SELECT COUNT(*) AS n FROM plugin_messages WHERE plugin_id = ?', keyedId).n, 0);
});

// ---------- опасные разрешения: мут ----------
const mp = {
  mia: { id: 60, first_name: 'Мия' },   // инициатор (платит)
  ned: { id: 61, first_name: 'Нед' },   // цель
  ole: { id: 62, first_name: 'Оля' },   // цель
  pit: { id: 63, first_name: 'Пит' },   // админ чата
  rex: { id: 64, first_name: 'Рекс', is_bot: true },
};
for (const u of Object.values(mp)) { members.add(u.id); tgChat.names.set(u.id, u.first_name); }
tgChat.names.set(users.bob.id, users.bob.first_name);
tgChat.chatAdmins.add(mp.pit.id);
tgChat.bots.add(mp.rex.id);
// /cmd <цель> <минуты> [charge]: сначала мут, charge — только если мут принят
const muteCode = (name, cmd, reason = 'тишина') => plugin(name, `onCommand(ctx){
    const [t, m, c] = ctx.event.argv.map(Number);
    const ok = ctx.mod.mute(t, m, '${reason}');
    if (ok && c) ctx.coins.charge(c, 'мут');
    ctx.state.n = (ctx.state.n || 0) + 1;
    ctx.reply('mute=' + ok);
  }`, `commands: { ${cmd}: 'мут' }, permissions: ['mute'],`);
const restr = (id) => q('SELECT * FROM restrictions WHERE id = ?', id);
const lastRestr = () => q('SELECT * FROM restrictions ORDER BY id DESC LIMIT 1');
const restrCount = () => q('SELECT COUNT(*) AS n FROM restrictions').n;
const restricts = (c) => c.filter((x) => x.method === 'restrictChatMember');
const groupTexts = (c) => c.filter((x) => x.method === 'sendMessage' && x.params.chat_id === group.id).map((x) => x.params.text);
const toAlice = (c) => c.filter((x) => x.method === 'sendMessage' && x.params.chat_id === users.alice.id).map((x) => x.params.text);
const resetNotify = (id) => d1.sqlite.prepare('UPDATE plugins SET last_error_notify_at = 0 WHERE id = ?').run(id);
let hushId;
const hushState = () => JSON.parse(q('SELECT data FROM plugin_state WHERE plugin_id = ? AND chat_id = ?', hushId, group.id)?.data ?? '{}').n ?? 0;

/** Мут через плагин (кулдауны «прошли»), проверяет, что мут наложен; возвращает строку журнала. */
async function muteVia(cmd, target = mp.ned, minutes = 5) {
  d1.sqlite.prepare('UPDATE restrictions SET created_at = created_at - 7200').run();
  setBal(mp.mia.id, 1000);
  const c = await send(mp.mia, group, `/${cmd} ${target.id} ${minutes} 60`);
  assert.ok(restricts(c).some((x) => x.params.user_id === target.id && x.params.permissions.can_send_messages === false),
    `мут наложен: ${texts(c).join(' | ')}`);
  const row = lastRestr();
  assert.equal(row.user_id, target.id);
  return row;
}
/** Ограничение снято: права чата по умолчанию, lifted_at, сообщение в чат. */
function assertLifted(c, row, pluginName, perms = tgChat.chatPerms) {
  const r = restricts(c).find((x) => x.params.user_id === row.user_id && x.params.chat_id === row.chat_id);
  assert.ok(r, 'restrictChatMember со снятием');
  assert.deepEqual(r.params.permissions, perms);
  assert.equal(r.params.use_independent_chat_permissions, true);
  assert.equal(r.params.until_date, undefined);
  assert.ok(restr(row.id).lifted_at, 'lifted_at');
  if (pluginName) assert.ok(texts(c).includes(`🔊 Ограничения от плагина ${pluginName} сняты`), texts(c).join(' | '));
  assert.equal(tgChat.muted.has(`${row.chat_id}:${row.user_id}`), false);
}

await test('разрешения: манифест — plugin.permissions проверяется', async () => {
  const base = { name: 'pm', description: 'x', commands: { pm: 'x' }, handlers: ['onCommand'] };
  assert.deepEqual(validateManifest(base).permissions, []);
  assert.deepEqual(validateManifest({ ...base, permissions: [] }).permissions, []);
  assert.deepEqual(validateManifest({ ...base, permissions: ['mute'] }).permissions, ['mute']);
  for (const [perms, re] of [['mute', /массив разрешений/], [['kick'], /неизвестное разрешение «kick» \(известные: mute\)/],
    [['mute', 'mute'], /указано дважды/], [[1], /неизвестное разрешение/], [{ mute: true }, /массив/]]) {
    assert.throws(() => validateManifest({ ...base, permissions: perms }), (e) => e.kind === 'bad_manifest' && re.test(e.message), String(perms));
  }
  const c = await upload(users.alice, 'x.js', plugin('pm_bad', 'onCommand(ctx){}', "commands: { pmbad: 'x' }, permissions: ['ban'],"));
  assert.match(texts(c)[0], /не прошёл проверку[\s\S]*неизвестное разрешение «ban»/);
  const m = extractManifest(app.QuickJS, muteCode('pm_ok', 'pmok'));
  assert.deepEqual(m.permissions, ['mute']);
});

const runMod = (body, { perms = true, handler = 'onCommand', type = 'command', econ = { balance: 500, budgetLeft: 200 }, pre = '' } = {}) =>
  runPlugin(app.QuickJS, `${pre}const plugin = { name: 'm', description: 'm', commands: { m: 'm' }, ${perms ? "permissions: ['mute']," : ''}
    onCommand(ctx) { ${body} }, onCallback(ctx) { ${body} }, onTick(ctx) { ${body} } };`, handler, {
    type, chat: { id: -1, type: 'supergroup', title: 't' }, from: type === 'tick' ? null : { id: 1, name: 'A', username: null, isBot: false },
    messageId: type === 'tick' ? null : 5, text: '', command: 'm', args: '', argv: [], replyTo: null, date: 1,
  }, {}, LIMITS, econ);
const runtimeErr = (fn, re) => assert.throws(fn, (e) => e instanceof PluginError && e.kind === 'runtime' && re.test(e.message));

await test('разрешения: песочница — ctx.mod.mute(): проверки, false без разрешения/себе, 1 за вызов, charge ≥ 50, не в тике', async () => {
  let r = runMod("ctx.reply(String(ctx.mod.mute(2, 5, ' шшш '))); ctx.coins.charge(50, 'x');");
  assert.deepEqual(r.actions, [{ type: 'mute', userId: 2, minutes: 5, reason: 'шшш' },
    { type: 'reply', text: 'true', html: false, buttons: null, replyTo: false, key: null }, { type: 'charge', amount: 50, reason: 'x' }]);
  r = runMod("ctx.reply(String(ctx.mod.mute(2, 5)));", { perms: false });
  assert.deepEqual(r.actions.map((a) => [a.type, a.text]), [['reply', 'false']]);
  r = runMod("ctx.reply(String(ctx.mod.mute(1, 5)));");
  assert.deepEqual(r.actions.map((a) => [a.type, a.text]), [['reply', 'false']], 'себя — false');
  for (const m of [0, 11, 2.5, '5', null]) runtimeErr(() => runMod(`ctx.mod.mute(2, ${JSON.stringify(m)}); ctx.coins.charge(50, 'x');`), /minutes — целое число от 1 до 10/);
  runtimeErr(() => runMod("ctx.mod.mute(-2, 5); ctx.coins.charge(50, 'x');"), /userId — положительное целое/);
  runtimeErr(() => runMod(`ctx.mod.mute(2, 5, '${'я'.repeat(101)}'); ctx.coins.charge(50, 'x');`), /reason длиннее 100/);
  runtimeErr(() => runMod("ctx.mod.mute(2, 5); ctx.mod.mute(3, 5); ctx.coins.charge(50, 'x');"), /не больше 1 мута за вызов/);
  badOutput(() => runMod('ctx.mod.mute(2, 5);'), /mute требует charge ≥ 50 с инициатора в том же вызове/);
  badOutput(() => runMod("ctx.mod.mute(2, 5); ctx.coins.charge(49, 'x');"), /mute требует charge ≥ 50 с инициатора в том же вызове \(списано: 49\)/);
  r = runMod("ctx.mod.mute(2, 5); ctx.coins.charge(30, 'x'); ctx.coins.charge(20, 'y');");
  assert.equal(r.actions.filter((a) => a.type === 'charge').length, 2, 'сумма charge ≥ 50 — ок');
  badOutput(() => runMod("ctx.mod.mute(2, 5); ctx.coins.charge(50, 'x'); ctx.coins.reward(3, 5, 'r');"), /только ctx\.coins\.charge/);
  // мут не входит в лимит 5 действий
  r = runMod("for (let i = 0; i < 5; i++) ctx.reply('r' + i); ctx.mod.mute(2, 1); ctx.coins.charge(50, 'x');");
  assert.equal(r.actions.length, 7);
  runtimeErr(() => runMod("ctx.mod.mute(2, 5);", { handler: 'onTick', type: 'tick' }), /ctx\.mod\.mute\(\): недоступно в onTick/);
  r = runMod("ctx.mod.mute(2, 5); ctx.coins.charge(50, 'x'); ctx.answer('ok');", { handler: 'onCallback', type: 'callback' });
  assert.equal(r.actions[0].type, 'mute', 'в onCallback можно');
  // Песочнице не доверяем: подделанные действия ловит проверка результата
  const forge = (op) => `const P = Array.prototype.push; Array.prototype.push = function (a) {
    if (a && a.type === 'charge') { P.call(this, ${JSON.stringify(op)}); } return P.apply(this, arguments); };`;
  badOutput(() => runMod("ctx.coins.charge(50, 'x');", { pre: forge({ type: 'mute', userId: 1, minutes: 5 }) }), /нельзя замутить самого себя/);
  badOutput(() => runMod("ctx.coins.charge(50, 'x');", { pre: forge({ type: 'mute', userId: 2, minutes: 30 }) }), /minutes — целое число от 1 до 10/);
  badOutput(() => runMod('ctx.reply("x")', { handler: 'onTick', type: 'tick',
    pre: 'const P = Array.prototype.push; Array.prototype.push = function (a) { if (a && a.type === "reply") P.call(this, { type: "mute", userId: 2, minutes: 1 }); return P.apply(this, arguments); };' }),
  /только в onCommand, onCallback и onMessage/);
});

await test('разрешения: выкатка без одобрения заблокирована; заявка админу — код документом и кнопки', async () => {
  for (const u of [mp.mia, mp.ned, mp.ole]) await send(u, group, 'привет'); // кошельки
  let c = await upload(users.alice, 'hush.js', muteCode('hush', 'hush'));
  assert.match(texts(c)[0], /🔒 мут: опасные разрешения/);
  hushId = (await app.db.getPluginByName('hush')).id;
  c = await press(users.alice, dm(users.alice), `core:my:${hushId}`);
  assert.match(find(c, 'editMessageText').params.text, /🔒 мут — v1 нужно одобрение админа перед выкаткой/);
  c = await press(users.alice, dm(users.alice), `core:pub:${hushId}:1`);
  assert.equal(answers(c)[0].params.text, '🔒 Нужно одобрение админа');
  let view = find(c, 'editMessageText').params;
  assert.match(view.text, /Нужно одобрение админа[\s\S]*просит опасные разрешения: <b>мут<\/b>/);
  assert.ok(view.reply_markup.inline_keyboard.flat().some((b) => b.text === '📨 Отправить на одобрение' && b.callback_data === `core:preq:${hushId}:1`));
  assert.equal((await app.db.getPlugin(hushId)).live_version, null);
  assert.ok(!c.some((x) => x.method === 'setMyCommands'));

  c = await press(users.bob, dm(users.bob), `core:preq:${hushId}:1`);
  assert.equal(answers(c)[0].params.text, 'Это не твой плагин');
  c = await press(users.alice, dm(users.alice), `core:preq:${hushId}:1`);
  const doc = find(c, 'sendDocument');
  assert.equal(doc.params.chat_id, '999');
  assert.deepEqual(doc.files, ['document']);
  assert.match(doc.params.caption, /<b>hush<\/b> v1[\s\S]*Автор: Алиса \(<code>1<\/code>\)[\s\S]*Разрешения: <b>мут<\/b>/);
  assert.deepEqual(doc.params.reply_markup.inline_keyboard[0].map((b) => [b.text, b.callback_data]),
    [['✅ Одобрить v1', `core:apok:${hushId}:1`], ['❌ Отклонить', `core:apno:${hushId}:1`]]);
  assert.equal(answers(c)[0].params.text, '📨 Отправлено админу');
  view = find(c, 'editMessageText').params;
  assert.match(view.text, /Заявка отправлена/);
  assert.ok(!view.reply_markup.inline_keyboard.flat().some((b) => /Отправить/.test(b.text)));
  c = await press(users.alice, dm(users.alice), `core:preq:${hushId}:1`);
  assert.match(answers(c)[0].params.text, /уже отправлена/);
  assert.ok(!find(c, 'sendDocument'));
  c = await press(users.bob, dm(users.bob), `core:apok:${hushId}:1`);
  assert.equal(answers(c)[0].params.text, 'Только для админа');
  assert.equal(await app.db.isApproved(hushId, 1), false);
});

await test('разрешения: админ одобрил → автор выкатывает; «🔒 мут» в списках и карточках', async () => {
  let c = await press(users.admin, dm(users.admin), `core:apok:${hushId}:1`);
  assert.equal(answers(c)[0].params.text, '✅ Одобрено v1');
  assert.equal(find(c, 'editMessageReplyMarkup').params.reply_markup.inline_keyboard[0][0].callback_data, `core:adm:${hushId}`);
  const msg = c.find((x) => x.method === 'sendMessage' && x.params.chat_id === users.alice.id);
  assert.match(msg.params.text, /одобрил разрешения \(мут\) для <b>hush<\/b> v1/);
  assert.equal(msg.params.reply_markup.inline_keyboard[0][0].callback_data, `core:pub:${hushId}:1`);
  assert.equal((await app.db.getPlugin(hushId)).live_version, null, 'сам не выкатывается');
  c = await press(users.alice, dm(users.alice), `core:pub:${hushId}:1`);
  assert.equal(answers(c)[0].params.text, '🚀 v1 в чате!');
  assert.equal((await app.db.getPlugin(hushId)).live_version, 1);
  assert.ok(groupCommands(c).some((x) => x.command === 'hush'));
  assert.match(texts(await send(users.bob, group, '/plugins'))[0], /<b>hush<\/b> 🔒 мут — тест[\s\S]*🔒 — опасные разрешения/);
  c = await press(users.bob, dm(users.bob), `core:info:${hushId}`);
  assert.match(find(c, 'editMessageText').params.text, /🔒 мут — опасные разрешения, одобрены админом/);
  c = await press(users.bob, dm(users.bob), 'core:all');
  assert.match(find(c, 'editMessageText').params.text, /<b>hush<\/b> 🔒 мут/);
  c = await press(users.alice, dm(users.alice), `core:my:${hushId}`);
  assert.match(find(c, 'editMessageText').params.text, /🔒 мут — одобрено админом для v1 ✅/);
  c = await press(users.admin, dm(users.admin), `core:adm:${hushId}`);
  const card = find(c, 'editMessageText').params;
  assert.match(card.text, /🔒 мут · v1 \(в чате\): одобрено ✅/);
  assert.ok(card.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === `core:aprv:${hushId}` && b.text === '🔒 Отозвать разрешения'));
});

await test('разрешения: одобрение — на версию; новая версия снова на одобрение, отклонение', async () => {
  await upload(users.alice, 'hush.js', muteCode('hush', 'hush', 'тсс'));
  let c = await press(users.alice, dm(users.alice), `core:pub:${hushId}:2`);
  assert.equal(answers(c)[0].params.text, '🔒 Нужно одобрение админа');
  assert.equal((await app.db.getPlugin(hushId)).live_version, 1);
  await press(users.alice, dm(users.alice), `core:preq:${hushId}:2`);
  c = await press(users.admin, dm(users.admin), `core:apno:${hushId}:2`);
  assert.equal(answers(c)[0].params.text, '❌ Отклонено v2');
  assert.ok(toAlice(c).some((t) => /отклонил разрешения \(мут\) для «hush» v2/.test(t)));
  c = await press(users.alice, dm(users.alice), `core:pub:${hushId}:2`);
  const view = find(c, 'editMessageText').params;
  assert.match(view.text, /Админ отклонил эту версию/);
  assert.ok(view.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === `core:preq:${hushId}:2`));
  assert.equal((await app.db.getPlugin(hushId)).live_version, 1);
  assert.equal(await app.db.isApproved(hushId, 1), true);
  assert.equal(await app.db.isApproved(hushId, 2), false);
});

await test('мут: успешный — charge, restrictChatMember (until ≥ 60 с), объявление ядра, журнал, админка', async () => {
  setBal(mp.mia.id, 500);
  const c = await send(mp.mia, group, `/hush ${mp.ned.id} 5 60`);
  const rs = restricts(c);
  assert.equal(rs.length, 1);
  const r = rs[0].params;
  const t = now();
  assert.deepEqual([r.chat_id, r.user_id, r.use_independent_chat_permissions], [group.id, mp.ned.id, true]);
  assert.deepEqual(r.permissions, MUTED_PERMISSIONS);
  assert.ok(Object.values(r.permissions).every((v) => v === false));
  assert.ok(r.until_date >= t + 300 - 3 && r.until_date <= t + 300 + 3, 'until_date = now + 5 мин');
  assert.ok(r.until_date - t >= 60);
  assert.equal(bal(mp.mia.id), 440);
  const led = lastLedger(mp.mia.id);
  assert.deepEqual([led.delta, led.op, led.plugin_id, led.reason], [-60, 'charge', hushId, 'мут']);
  const row = lastRestr();
  assert.deepEqual([row.plugin_id, row.chat_id, row.user_id, row.kind, row.until, row.initiator_id, row.lifted_at],
    [hushId, group.id, mp.ned.id, 'mute', r.until_date, mp.mia.id, null]);
  const g = groupTexts(c);
  assert.equal(g[0], '🔇 Нед молчит 5 мин — тишина (плагин hush, заплатил Мия: 60 💰)');
  assert.equal(g[1], 'mute=true');
  assert.ok(c.indexOf(rs[0]) < c.findIndex((x) => x.params.text === 'mute=true'), 'мут — до сообщений плагина');
  assert.equal(hushState(), 1);
  // админка: «🔇 Активные ограничения»
  let a = await press(users.admin, dm(users.admin), 'core:adm');
  assert.ok(find(a, 'editMessageText').params.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 'core:mutes'));
  a = await press(users.admin, dm(users.admin), 'core:mutes');
  const v = find(a, 'editMessageText').params;
  assert.match(v.text, /Активные ограничения<\/b> \(1\)[\s\S]*Нед — до .* · hush · Работа/);
  assert.deepEqual(v.reply_markup.inline_keyboard.slice(0, 2).map((row) => row[0].callback_data), [`core:unm:${row.id}`, 'core:unmall']);
  a = await press(users.bob, dm(users.bob), 'core:mutes');
  assert.equal(answers(a)[0].params.text, 'Только для админа');
  a = await press(users.admin, dm(users.admin), `core:adm:${hushId}`);
  assert.match(find(a, 'editMessageText').params.text, /🔇 активных мутов: 1/);
});

/** Вызов отклонён целиком: ни мута, ни монет, ни state, ни журнала. */
async function rejected(text, chatRe, authorRe) {
  setBal(mp.mia.id, 500);
  resetNotify(hushId);
  const snap = () => [bal(mp.mia.id), hushState(), restrCount(), ledgerCount()];
  const before = snap();
  const c = await send(mp.mia, group, text);
  assert.equal(restricts(c).length, 0, 'без restrictChatMember');
  assert.deepEqual(snap(), before, 'ничего не применено');
  assert.ok(!texts(c).some((t) => /^mute=/.test(t)), 'сообщения плагина не ушли');
  const g = groupTexts(c);
  if (chatRe) assert.ok(g.some((t) => chatRe.test(t)), `в чат: ${g.join(' | ')}`);
  else assert.equal(g.length, 0, `в чат ничего: ${g.join(' | ')}`);
  if (authorRe) assert.ok(toAlice(c).some((t) => authorRe.test(t)), `автору: ${toAlice(c).join(' | ')}`);
  return c;
}

await test('мут: ограничения ядра — каждый отказ отклоняет вызов целиком (монеты не двигаются)', async () => {
  // цена
  await rejected(`/hush ${mp.ole.id} 5`, null, /mute требует charge ≥ 50 с инициатора в том же вызове/);
  await rejected(`/hush ${mp.ole.id} 5 49`, null, /mute требует charge ≥ 50/);
  // длительность
  await rejected(`/hush ${mp.ole.id} 11 60`, null, /minutes — целое число от 1 до 10/);
  await rejected(`/hush ${mp.ole.id} 0 60`, null, /minutes — целое число от 1 до 10/);
  // цели
  await rejected(`/hush ${mp.rex.id} 5 60`, /Ботов мутить нельзя — ничего не произошло/);
  await rejected('/hush 999 5 60', /Админа платформы замутить нельзя/);
  await rejected(`/hush ${mp.pit.id} 5 60`, /Админов чата мутить нельзя/);
  await rejected('/hush 777 5 60', /Этого человека нет в чате/);
  await rejected(`/hush ${mp.ned.id} 5 60`, /и так молчит/); // уже замучен (с прошлого теста)
  tgChat.muted.set(`${group.id}:${mp.ole.id}`, now() + 600); // замучен не платформой (админом чата)
  await rejected(`/hush ${mp.ole.id} 5 60`, /и так молчит/);
  tgChat.muted.delete(`${group.id}:${mp.ole.id}`);
  // кулдаун: Неда размутили, но мутили меньше часа назад
  const row = lastRestr();
  const c = await press(users.admin, dm(users.admin), `core:unm:${row.id}`);
  assert.equal(answers(c)[0].params.text, '🔊 Снято');
  assertLifted(c, row);
  assert.ok(texts(c).includes('🔊 Нед снова может писать'));
  assert.equal(restr(row.id).lifted_reason, 'админ: снять');
  await rejected(`/hush ${mp.ned.id} 5 60`, /уже мутили в последний час/);
  // кулдаун — общий для всех плагинов: строка от другого плагина тоже блокирует
  d1.sqlite.prepare('INSERT INTO restrictions (plugin_id, chat_id, user_id, kind, until, created_at, lifted_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(99999, group.id, mp.ole.id, 'mute', now() - 10, now() - 1800, null);
  await rejected(`/hush ${mp.ole.id} 1 60`, /уже мутили в последний час/);
  d1.sqlite.prepare('UPDATE restrictions SET created_at = created_at - 7200').run();
  // себя — песочница вернула false, плагин не платит
  const self = await send(mp.mia, group, `/hush ${mp.mia.id} 5 60`);
  assert.deepEqual([restricts(self).length, groupTexts(self)], [0, ['mute=false']]);
  // у бота нет прав
  tgChat.botCanRestrict = false;
  forgetBotRights();
  try {
    await rejected(`/hush ${mp.ole.id} 5 60`, /Боту нужны права админа "Блокировка участников"/, /нет прав админа «Блокировка участников»/);
    tgChat.botCanRestrict = true; tgChat.botStatus = 'member';
    forgetBotRights();
    await rejected(`/hush ${mp.ole.id} 5 60`, /Боту нужны права админа/);
  } finally {
    tgChat.botCanRestrict = true; tgChat.botStatus = 'administrator';
    forgetBotRights();
  }
  // кулдаун проверяется ещё раз внутри транзакции: мут «влез» между проверкой и пакетом
  beforeNextBatch(() => d1.sqlite.prepare('INSERT INTO restrictions (plugin_id, chat_id, user_id, kind, until, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(99999, group.id, mp.ole.id, 'mute', now() + 60, now()));
  setBal(mp.mia.id, 500);
  const n0 = restrCount() + 1;
  const race = await send(mp.mia, group, `/hush ${mp.ole.id} 5 60`);
  assert.deepEqual([restricts(race).length, bal(mp.mia.id), restrCount()], [0, 500, n0]);
  assert.ok(groupTexts(race).some((t) => /только что уже мутили — ничего не произошло/.test(t)));
  d1.sqlite.prepare('DELETE FROM restrictions WHERE plugin_id = 99999').run();
  tgChat.muted.clear();
});

await test('мут: плагин без разрешения — false; подделка разрешения на запуске ловится ядром', async () => {
  await upload(users.bob, 'nm.js', plugin('nomute', `onCommand(ctx){
    const ok = ctx.mod.mute(${mp.ole.id}, 5, 'x'); if (ok) ctx.coins.charge(60, 'x'); ctx.reply('nomute=' + ok); }`, "commands: { nomute: 'x' },"));
  const nm = await app.db.getPluginByName('nomute');
  let c = await press(users.bob, dm(users.bob), `core:pub:${nm.id}:1`);
  assert.equal(answers(c)[0].params.text, '🚀 v1 в чате!', 'без разрешений одобрение не нужно');
  setBal(mp.mia.id, 500);
  c = await send(mp.mia, group, '/nomute');
  assert.deepEqual([restricts(c).length, groupTexts(c), bal(mp.mia.id)], [0, ['nomute=false'], 500]);
  // манифест без разрешения, а при запуске plugin.permissions «появляется»
  await upload(users.bob, 'sly.js', `const MODE = JSON.parse(globalThis.__input).mode;
    const plugin = { name: 'sly', description: 'x', commands: { sly: 'x' },
      get permissions() { return MODE === 'run' ? ['mute'] : undefined; },
      onCommand(ctx) { const ok = ctx.mod.mute(${mp.ole.id}, 5, 'x'); if (ok) ctx.coins.charge(60, 'x'); ctx.reply('sly=' + ok); } };`);
  const sly = await app.db.getPluginByName('sly');
  assert.deepEqual((await app.db.getVersion(sly.id, 1)).manifest.permissions, []);
  await press(users.bob, dm(users.bob), `core:pub:${sly.id}:1`);
  c = await send(mp.mia, group, '/sly');
  assert.deepEqual([restricts(c).length, groupTexts(c), bal(mp.mia.id)], [0, [], 500]);
  assert.ok(c.some((x) => x.params.chat_id === users.bob.id && /разрешение mute не объявлено в plugin\.permissions/.test(x.params.text)));
  await press(users.bob, dm(users.bob), `core:delok:${sly.id}`);
  await press(users.bob, dm(users.bob), `core:delok:${nm.id}`);
});

await test('мут: Telegram отказал после списания → возврат монет строкой ядра, state откатан, автору отчёт', async () => {
  setBal(mp.mia.id, 500);
  resetNotify(hushId);
  const n0 = hushState();
  const rc = restrCount();
  const orig = tg.call;
  tg.call = async (method, params) => {
    if (method === 'restrictChatMember' && params.permissions.can_send_messages === false) {
      tg.calls.push({ method, params });
      throw new TelegramError(method, 400, 'Bad Request: user is an administrator of the chat');
    }
    return orig.call(tg, method, params);
  };
  let c;
  try { c = await send(mp.mia, group, `/hush ${mp.ole.id} 3 60`); } finally { tg.call = orig; }
  assert.equal(restricts(c).length, 1);
  assert.equal(bal(mp.mia.id), 500);
  const led = lastLedger(mp.mia.id);
  assert.deepEqual([led.delta, led.op, led.actor, led.reason, led.balance_after], [60, 'refund', 'core', 'возврат: мут не удался', 500]);
  assert.equal(restrCount(), rc, 'строки журнала ограничений нет — кулдаун не включился');
  assert.equal(hushState(), n0, 'state откатан');
  assert.deepEqual(groupTexts(c), ['🔇 Мут не удался — 60 💰 возвращены.']);
  assert.ok(toAlice(c).some((t) => /Telegram отклонил мут: Bad Request: user is an administrator[\s\S]*60 💰 возвращены/.test(t)));
  // после отказа цель можно мутить сразу (кулдауна нет)
  const row = await muteVia('hush', mp.ole, 2);
  assert.ok(Math.abs(row.until - row.created_at - 120) <= 1);
  await press(users.admin, dm(users.admin), 'core:unmall');
});

await test('мут: в личке (тест автора) — только симуляция «🧪 Было бы: мут …»', async () => {
  if (bal(users.alice.id) !== null) setBal(users.alice.id, 500);
  const rc = restrCount();
  const c = await send(users.alice, dm(users.alice), `/hush ${users.bob.id} 5 60`);
  assert.equal(restricts(c).length, 0);
  assert.equal(restrCount(), rc);
  assert.ok(texts(c).includes('mute=true'));
  assert.ok(texts(c).some((t) => /🧪 Было бы: 🔇 мут Боб на 5 мин \(тсс\)/.test(t)), texts(c).join(' | '));
  assert.ok(texts(c).some((t) => /Было бы: −60 у Алиса/.test(t)));
  // опубликованный плагин в личке другого человека — тоже симуляция
  const o = await send(mp.mia, dm(mp.mia), `/hush ${mp.ned.id} 5 60`);
  assert.equal(restricts(o).length, 0);
  assert.ok(texts(o).some((t) => /🧪 Было бы: 🔇 мут Нед на 5 мин \(тишина\)/.test(t)));
});

await test('/unmute: админ ответом снимает муты плагинов с человека; не-админу — нельзя', async () => {
  const row = await muteVia('hush', mp.ned);
  let c = await sendReply(users.bob, group, '/unmute', mp.ned);
  assert.match(texts(c)[0], /Только для админа/);
  assert.equal(restr(row.id).lifted_at, null);
  c = await sendReply(users.admin, group, '/unmute', mp.ned);
  assertLifted(c, row);
  assert.ok(texts(c).includes('🔊 Нед снова может писать'));
  assert.equal(restr(row.id).lifted_reason, 'админ: /unmute');
  c = await sendReply(users.admin, group, '/unmute', mp.ned);
  assert.match(texts(c)[0], /нет активных ограничений/);
  c = await send(users.admin, group, '/unmute');
  assert.match(texts(c)[0], /Ответь/);
  assert.ok(Object.hasOwn(RESERVED_COMMANDS, 'unmute'));
});

await test('админ «🔊 Снять все»: все активные муты; getChat не ответил — стандартные права участника', async () => {
  d1.sqlite.prepare('UPDATE restrictions SET created_at = created_at - 7200').run();
  const r1 = await muteVia('hush', mp.ned);
  const r2 = await muteVia('hush', mp.ole);
  tgChat.getChatFails = true;
  let c;
  try { c = await press(users.admin, dm(users.admin), 'core:unmall'); } finally { tgChat.getChatFails = false; }
  assert.equal(answers(c)[0].params.text, '🔊 Снято: 2');
  assertLifted(c, r1, 'hush', STANDARD_MEMBER_PERMISSIONS);
  assertLifted(c, r2, 'hush', STANDARD_MEMBER_PERMISSIONS);
  assert.equal(STANDARD_MEMBER_PERMISSIONS.can_send_messages, true);
  assert.equal(STANDARD_MEMBER_PERMISSIONS.can_change_info, false);
  assert.equal(texts(c).filter((t) => t === '🔊 Ограничения от плагина hush сняты').length, 1, 'одно сообщение на чат');
  assert.match(find(c, 'editMessageText').params.text, /никто не замучен/);
});

// ---------- снятие мутов на каждом пути выключения ----------
await test('снятие мутов: автор ⏸ выключил', async () => {
  const row = await muteVia('hush');
  const c = await press(users.alice, dm(users.alice), `core:off:${hushId}`);
  assertLifted(c, row, 'hush');
  assert.equal(restr(row.id).lifted_reason, 'плагин выключен: выключен автором');
  await press(users.alice, dm(users.alice), `core:on:${hushId}`);
});

await test('снятие мутов: админ /kill и кнопка «⛔ Выключить (админ)»', async () => {
  let row = await muteVia('hush');
  let c = await send(users.admin, dm(users.admin), '/kill hush');
  assertLifted(c, row, 'hush');
  await send(users.admin, dm(users.admin), '/revive hush');
  row = await muteVia('hush');
  c = await press(users.admin, dm(users.admin), `core:admoff:${hushId}`);
  assertLifted(c, row, 'hush');
  await press(users.admin, dm(users.admin), `core:admon:${hushId}`);
});

await test('снятие мутов: аварийное выключение снимает всё (и «осиротевшие» ограничения)', async () => {
  const row = await muteVia('hush');
  // ограничение выключенного плагина, которое раньше не удалось снять
  const spam = await app.db.getPluginByName('spammer');
  const orphan = d1.sqlite.prepare('INSERT INTO restrictions (plugin_id, chat_id, user_id, kind, until, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(spam.id, group.id, mp.ole.id, 'mute', now() + 300, now()).lastInsertRowid;
  const c = await press(users.admin, dm(users.admin), 'core:panicok');
  assertLifted(c, row, 'hush');
  assertLifted(c, restr(Number(orphan)), 'spammer');
  assert.equal((await app.db.activeRestrictions()).length, 0);
  await press(users.admin, dm(users.admin), 'core:unpanic');
  assert.equal((await app.db.getPlugin(hushId)).disabled, 0);
});

await test('снятие мутов: голосование чата /vote_off', async () => {
  const row = await muteVia('hush');
  await send(users.bob, group, '/vote_off hush');
  const v = q('SELECT * FROM plugin_votes WHERE plugin_id = ? AND closed = 0', hushId);
  let c = [];
  for (const u of voters.slice(0, 5)) c = await press(u, group, `vote:${v.id}:y`, v.message_id);
  assert.equal((await app.db.getPlugin(hushId)).disabled_reason, 'голосование чата');
  assertLifted(c, row, 'hush');
  await press(users.admin, dm(users.admin), `core:admon:${hushId}`);
});

await test('снятие мутов: автоотключение за страйки', async () => {
  const row = await muteVia('hush');
  for (let i = 0; i < 3; i++) {
    d1.sqlite.prepare('INSERT INTO runs (plugin_id, update_id, started_at) VALUES (?, ?, ?)').run(hushId, 97000 + i, 1);
  }
  const c = await send(users.bob, group, 'тик');
  assert.equal((await app.db.getPlugin(hushId)).disabled_reason, 'auto: превышен лимит CPU платформы');
  assertLifted(c, row, 'hush');
  await press(users.admin, dm(users.admin), `core:admon:${hushId}`);
});

await test('снятие мутов: админ отозвал разрешения — муты сняты, мут больше не работает; новая заявка', async () => {
  const row = await muteVia('hush');
  let c = await press(users.admin, dm(users.admin), `core:aprv:${hushId}`);
  assertLifted(c, row, 'hush');
  assert.match(answers(c)[0].params.text, /Разрешения отозваны, снято мутов: 1/);
  assert.ok(toAlice(c).some((t) => /отозвал опасные разрешения[\s\S]*мут больше не работает/.test(t)));
  assert.equal((await app.db.getPlugin(hushId)).disabled, 0, 'плагин остаётся включённым');
  assert.ok(!find(c, 'editMessageText').params.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === `core:aprv:${hushId}`));
  d1.sqlite.prepare('UPDATE restrictions SET created_at = created_at - 7200').run();
  await rejected(`/hush ${mp.ole.id} 5 60`, /не одобрено админом/, /для v1 не одобрено админом \(или одобрение отозвано\)/);
  // заявка заново → одобрение → снова работает
  c = await press(users.alice, dm(users.alice), `core:preq:${hushId}:1`);
  assert.ok(find(c, 'sendDocument'));
  await press(users.admin, dm(users.admin), `core:apok:${hushId}:1`);
  await muteVia('hush', mp.ole);
  await press(users.admin, dm(users.admin), 'core:unmall');
});

await test('снятие мутов: выкатка версии без разрешения; откат на неодобренную версию запрещён', async () => {
  const row = await muteVia('hush');
  await upload(users.alice, 'hush.js', plugin('hush', 'onCommand(ctx){ ctx.reply("тихо") }', "commands: { hush: 'x' },"));
  let c = await press(users.alice, dm(users.alice), `core:pub:${hushId}:3`);
  assert.equal(answers(c)[0].params.text, '🚀 v3 в чате!');
  assertLifted(c, row, 'hush');
  assert.match(restr(row.id).lifted_reason, /выкачена v3 без разрешения на мут/);
  // назад на v2 (разрешение не одобрено) — нельзя
  c = await press(users.alice, dm(users.alice), `core:rb:${hushId}`);
  assert.match(answers(c)[0].params.text, /v2 просит опасные разрешения \(мут\) и не одобрена админом/);
  assert.equal((await app.db.getPlugin(hushId)).live_version, 3);
});

await test('снятие мутов: откат на версию без разрешения', async () => {
  await upload(users.alice, 'h2.js', plugin('hush2', 'onCommand(ctx){ ctx.reply("v1") }', "commands: { hushtwo: 'x' },"));
  const id = (await app.db.getPluginByName('hush2')).id;
  await press(users.alice, dm(users.alice), `core:pub:${id}:1`);
  await upload(users.alice, 'h2.js', muteCode('hush2', 'hushtwo'));
  await press(users.alice, dm(users.alice), `core:preq:${id}:2`);
  await press(users.admin, dm(users.admin), `core:apok:${id}:2`);
  await press(users.alice, dm(users.alice), `core:pub:${id}:2`);
  const row = await muteVia('hushtwo');
  const c = await press(users.alice, dm(users.alice), `core:rb:${id}`);
  assert.equal(answers(c)[0].params.text, '↩️ В чате теперь v1');
  assertLifted(c, row, 'hush2');
  // откат на одобренную версию с разрешением — можно, и муты остаются
  await press(users.alice, dm(users.alice), `core:pub:${id}:2`);
  const row2 = await muteVia('hushtwo', mp.ole);
  await upload(users.alice, 'h2.js', muteCode('hush2', 'hushtwo', 'ещё'));
  await press(users.alice, dm(users.alice), `core:preq:${id}:3`);
  await press(users.admin, dm(users.admin), `core:apok:${id}:3`);
  let p = await press(users.alice, dm(users.alice), `core:pub:${id}:3`);
  assert.equal(restricts(p).length, 0, 'v3 с одобренным мутом — ограничения не снимаются');
  p = await press(users.alice, dm(users.alice), `core:rb:${id}`);
  assert.equal(answers(p)[0].params.text, '↩️ В чате теперь v2');
  assert.equal(restricts(p).length, 0);
  assert.equal(restr(row2.id).lifted_at, null);
  // удаление плагина автором — снимает
  p = await press(users.alice, dm(users.alice), `core:delok:${id}`);
  assertLifted(p, row2, 'hush2');
  assert.equal(q('SELECT COUNT(*) AS n FROM plugin_approvals WHERE plugin_id = ?', id).n, 0);
});

await test('стартовый плагин shush.js: /shush 3 ответом — 110 💰, мут на 3 минуты, смешное объявление', async () => {
  const code = readFileSync('starter-plugins/shush.js', 'utf8');
  await upload(users.eve, 'shush.js', code);
  const id = (await app.db.getPluginByName('shush')).id;
  assert.deepEqual((await app.db.getVersion(id, 1)).manifest.permissions, ['mute']);
  await press(users.eve, dm(users.eve), `core:preq:${id}:1`);
  await press(users.admin, dm(users.admin), `core:apok:${id}:1`);
  await press(users.eve, dm(users.eve), `core:pub:${id}:1`);
  d1.sqlite.prepare('UPDATE restrictions SET created_at = created_at - 7200').run();
  setBal(mp.mia.id, 200);
  let c = await sendReply(mp.mia, group, '/shush 3', mp.ned);
  const r = restricts(c)[0].params;
  assert.equal(r.user_id, mp.ned.id);
  assert.ok(Math.abs(r.until_date - (now() + 180)) <= 3);
  assert.equal(bal(mp.mia.id), 90);
  assert.match(groupTexts(c)[0], /^🔇 Нед молчит 3 мин — .+ \(плагин shush, заплатил Мия: 110 💰\)$/);
  assert.ok(groupTexts(c)[1].includes('Нед'));
  c = await sendReply(mp.mia, group, '/shush 3', mp.ole);
  assert.match(texts(c)[0], /стоят 110 💰, у тебя 90/);
  c = await sendReply(mp.mia, group, '/shush 9', mp.ole);
  assert.match(texts(c)[0], /Ответь на сообщение коллеги/);
  c = await send(mp.mia, group, '/shush');
  assert.match(texts(c)[0], /Ответь на сообщение коллеги/);
  // удаление: мут снят
  const row = lastRestr();
  c = await press(users.eve, dm(users.eve), `core:delok:${id}`);
  assertLifted(c, row, 'shush');
});

// ---------- команды ядра: один список ----------
await test('RESERVED_COMMANDS — общий список ядра (registry) и набора (run.mjs)', async () => {
  assert.equal(CORE_COMMANDS, RESERVED_COMMANDS);
  assert.ok(Object.isFrozen(RESERVED_COMMANDS));
  for (const c of ['start', 'help', 'plugins', 'menu', 'profile', 'top', 'give', 'vote_off', 'kit', 'my', 'whoami', 'coins']) {
    assert.ok(Object.hasOwn(RESERVED_COMMANDS, c), c);
  }
  const run = KIT_FILES.find((f) => f.name === 'run.mjs').content;
  assert.match(run, /RESERVED_COMMANDS/);
  assert.equal(KIT_FILES.find((f) => f.name === 'sandbox.js').content, readFileSync('src/sandbox.js', 'utf8'));
  const c = await upload(users.bob, 'x.js', plugin('bob_menu', 'onCommand(ctx){}', "commands: { menu: 'x' },"));
  assert.match(texts(c)[0], /\/menu зарезервирована ядром \(занятые ядром: \/start, \/help/);
});

// ---------- run.mjs из собранного набора ----------
const KIT_DIR = '.kit-test'; // внутри репозитория — чтобы нашлись node_modules (quickjs)
rmSync(KIT_DIR, { recursive: true, force: true });
mkdirSync(KIT_DIR);
for (const f of KIT_FILES) writeFileSync(`${KIT_DIR}/${f.name}`, f.content);
const runKit = (...args) => {
  try {
    return execFileSync(process.execPath, ['run.mjs', ...args], { cwd: KIT_DIR, encoding: 'utf8' });
  } catch (e) {
    return `EXIT ${e.status}\n${e.stdout}`;
  }
};
const kitState = () => JSON.parse(readFileSync(`${KIT_DIR}/.state.json`, 'utf8'));

await test('run.mjs: --manifest ловит команды ядра и печатает их список', async () => {
  writeFileSync(`${KIT_DIR}/bad.js`, plugin('badcmd', 'onCommand(ctx){}', "commands: { top: 'x' },"));
  const out = runKit('bad.js', '--manifest');
  assert.match(out, /EXIT 1/);
  assert.match(out, /\/top зарезервирована ядром/);
  assert.match(out, /\/start \/help \/plugins \/menu/);
  assert.match(runKit('plugin.js', '--manifest'), /Манифест в порядке/);
});

await test('run.mjs: кошельки только у писавших (--from/--reply-to), состояние по плагину, --reset — только свой', async () => {
  writeFileSync(`${KIT_DIR}/gift.js`, plugin('gift', `onCommand(ctx){
    ctx.state.n = (ctx.state.n || 0) + 1;
    const to = Number(ctx.event.argv[0]);
    if (to) ctx.coins.reward(to, 5, 'подарок');
    ctx.reply('n=' + ctx.state.n);
  }`, "commands: { gift: 'g' },"));
  writeFileSync(`${KIT_DIR}/other.js`, plugin('other', 'onCommand(ctx){ ctx.state.o = 1; ctx.reply("o"); }', "commands: { oth: 'o' },"));
  runKit('gift.js', '--reset-all', '--cmd', 'gift');
  let out = runKit('gift.js', '--cmd', 'gift 42');
  assert.match(out, /Получатель ещё не писал в чат.*42/);
  assert.doesNotMatch(out, /n=2/);
  assert.equal(kitState()['gift:-100'].n, 1, 'state не применён');
  out = runKit('gift.js', '--cmd', 'hi', '--from', '42');
  assert.match(out, /Плагин не объявил команду/);
  runKit('gift.js', '--cmd', 'gift', '--from', '42');
  out = runKit('gift.js', '--cmd', 'gift 42');
  assert.match(out, /🎁 \+5 → 42/);
  assert.match(out, /👛 локальная симуляция/);
  out = runKit('gift.js', '--cmd', 'gift');
  assert.doesNotMatch(out, /👛/, 'без операций с монетами — без строки симуляции');
  runKit('other.js', '--cmd', 'oth');
  assert.deepEqual([kitState()['gift:-100'].n, kitState()['other:-100'].o], [4, 1]);
  runKit('gift.js', '--reset', '--cmd', 'gift');
  assert.deepEqual([kitState()['gift:-100'].n, kitState()['other:-100'].o], [1, 1]);
  // --reply-to тоже «писал в чат»
  out = runKit('gift.js', '--cmd', 'gift 77', '--reply-to', '77');
  assert.match(out, /🎁 \+5 → 77/);
});

await test('run.mjs: --date задаёт день бюджета, HTML проверяется, ключи и лимит частоты симулируются', async () => {
  writeFileSync(`${KIT_DIR}/tk.js`, plugin('tk', `onCommand(ctx){
    const a = ctx.event.argv[0];
    if (a === 'html') ctx.reply('<b>x', { html: true });
    if (a === 'post') ctx.reply('опрос', { key: 'poll', buttons: [[{ text: 'я', data: 'me' }]] });
    if (a === 'spam') for (let i = 0; i < 5; i++) ctx.reply('s' + i);
    if (a === 'gift') ctx.reply('ok=' + ctx.coins.reward(ctx.event.from.id, 150, 'x') + ' left=' + ctx.coins.budgetLeft);
    if (!a) ctx.reply('args=[' + ctx.event.args + '] msg=' + ctx.event.messageId);
  }, onTick(ctx){ ctx.editByKey('poll', 'опрос закрыт'); ctx.editButtonsByKey('nope', null); }`, "commands: { tk: 't' },"));
  runKit('tk.js', '--reset', '--cmd', 'tk gift', '--date', '2026-12-02T10:00:00+03:00');
  let out = runKit('tk.js', '--cmd', 'tk gift', '--date', '2026-12-02T23:00:00+03:00');
  assert.match(out, /ok=false left=50/, 'тот же московский день — бюджет 50');
  assert.doesNotMatch(out, /👛/);
  out = runKit('tk.js', '--cmd', 'tk gift', '--date', '2026-12-03T01:00:00+03:00');
  assert.match(out, /ok=true left=50/);
  assert.match(out, /бюджет наград плагина в чате 200 → 50/, 'новый московский день');
  out = runKit('tk.js', '--cmd', 'tk html');
  assert.match(out, /EXIT 1/);
  assert.match(out, /html: незакрытый тег <b>/);
  out = runKit('tk.js', '--cmd', 'tk post');
  assert.match(out, /ключ «poll»/);
  out = runKit('tk.js', '--tick');
  assert.match(out, /правка сообщения #\d+ \(ключ «poll»\)/);
  assert.match(out, /нет сообщения с ключом «nope» — пропущено/);
  out = runKit('tk.js', '--cmd', 'tk anything', '--from-menu');
  assert.match(out, /args=\[\] msg=900/);
  // 10 × 5 сообщений: даже если по дороге сменится минута, в одной из минут лимит превышен
  const spam = Array.from({ length: 10 }, () => runKit('tk.js', '--cmd', 'tk spam'));
  assert.ok(spam.some((o) => /\[rate\].*отклонён целиком/.test(o)));
});
await test('run.mjs: ctx.mod.mute — симуляция «🔇 мут … (симуляция)», те же проверки, что в песочнице', async () => {
  writeFileSync(`${KIT_DIR}/shush.js`, readFileSync('starter-plugins/shush.js', 'utf8'));
  let out = runKit('shush.js', '--manifest');
  assert.match(out, /🔒 мут — опасные разрешения: выкатить версию в чат можно только после одобрения админом/);
  out = runKit('shush.js', '--reset', '--cmd', 'shush 3', '--reply-to', '2', '--balance', '500');
  assert.match(out, /🔇 мут 2 на 3 мин \(симуляция\)/);
  assert.match(out, /💰 −110 у тестера 1/);
  out = runKit('shush.js', '--cmd', 'shush 3', '--reply-to', '2', '--chat', '5');
  assert.match(out, /🧪 Было бы: 🔇 мут 2 на 3 мин/);
  writeFileSync(`${KIT_DIR}/mm.js`, plugin('mm', `onCommand(ctx){
    const a = ctx.event.argv;
    const ok = ctx.mod.mute(Number(a[0]), Number(a[1]), 'x');
    if (a[2]) ctx.coins.charge(Number(a[2]), 'x');
    ctx.reply('ok=' + ok);
  }, onTick(ctx){ ctx.mod.mute(2, 1); }`, "commands: { mm: 'x' }, permissions: ['mute'],"));
  assert.match(runKit('mm.js', '--cmd', 'mm 2 5'), /mute требует charge ≥ 50 с инициатора в том же вызове/);
  assert.match(runKit('mm.js', '--cmd', 'mm 2 5 49'), /mute требует charge ≥ 50/);
  assert.match(runKit('mm.js', '--cmd', 'mm 2 11 60'), /minutes — целое число от 1 до 10/);
  assert.match(runKit('mm.js', '--cmd', 'mm 1 5'), /ok=false/, 'себя — false');
  assert.match(runKit('mm.js', '--tick'), /недоступно в onTick/);
  assert.match(runKit('mm.js', '--cmd', 'mm 2 5 50'), /🔇 мут 2 на 5 мин \(симуляция\)[\s\S]*ok=true/);
  writeFileSync(`${KIT_DIR}/mm2.js`, plugin('mm2', "onCommand(ctx){ ctx.reply('ok=' + ctx.mod.mute(2, 5)); }", "commands: { mm2: 'x' },"));
  out = runKit('mm2.js', '--cmd', 'mm2');
  assert.match(out, /ok=false/, 'без permissions — false');
  assert.doesNotMatch(out, /🔇/);
  assert.match(runKit('mm2.js', '--manifest').replace('mm2', ''), /"permissions": \[\]/);
});
rmSync(KIT_DIR, { recursive: true, force: true });

console.log(`\n${passed} тестов пройдено${process.exitCode ? ', есть ошибки' : ''}`);
