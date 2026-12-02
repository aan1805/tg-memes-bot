// Разбор апдейтов Telegram и маршрутизация к ядру или плагинам.

import { parseCommand } from './telegram.js';
import {
  executePlugin, messageEvent, callbackEvent, sweepStaleRuns, touchWallet, MAX_LISTENERS,
} from './runtime.js';
import {
  handlePrivateCore, handleUpload, handleCoreCallback, handleMenuText, pluginsListText, handleFileId, isMediaMessage,
} from './dm.js';
import { CORE_COMMANDS } from './registry.js';
import { checkGroup, handleMyChatMember, isMember, isAdmin, allowCurrentChat } from './access.js';
import { handleProfile, handleTop, handleMenu, handleMenuPage, handleGive, handleUnmute } from './chat.js';
import { handleVoteOff, handleVoteCallback } from './votes.js';

const DENIED = 'Я работаю только для участников чата, в котором живу. Если ты оттуда — сначала вступи в чат.';

export async function handleUpdate(app, update) {
  if (update.my_chat_member) return handleMyChatMember(app, update.my_chat_member);

  await sweepStaleRuns(app);
  const updateId = update.update_id;

  if (update.message) return handleMessage(app, update.message, updateId);
  if (update.callback_query) return handleCallback(app, update.callback_query, updateId);
}

async function handleMessage(app, message, updateId) {
  const isPrivate = message.chat.type === 'private';
  const isGroup = message.chat.type === 'group' || message.chat.type === 'supergroup';
  if (!isPrivate && !isGroup) return;

  // Группа стала супергруппой — у чата новый id, переносим разрешение.
  if (isGroup && message.migrate_to_chat_id) {
    return app.db.migrateChat(message.chat.id, message.migrate_to_chat_id);
  }
  if (isGroup && message.migrate_from_chat_id && await app.db.isAllowedChat(message.migrate_from_chat_id)) {
    return app.db.migrateChat(message.migrate_from_chat_id, message.chat.id);
  }

  if (!message.from || message.from.is_bot) return;

  const cmd = parseCommand(message.text ?? message.caption, message.entities ?? message.caption_entities);
  // команда адресована другому боту
  if (cmd?.mention && cmd.mention.toLowerCase() !== (await app.botUsername()).toLowerCase()) return;

  if (isGroup) {
    if (cmd?.command === 'allowchat' && isAdmin(app, message.from.id)) return allowCurrentChat(app, message);
    if (!(await checkGroup(app, message.chat))) return;
    // любой человек, пишущий в разрешённом чате, получает кошелёк и ежедневный бонус (молча)
    await touchWallet(app, message.from);
  } else if (!(await isMember(app, message.from.id))) {
    return app.tg.call('sendMessage', { chat_id: message.chat.id, text: DENIED });
  }

  // .js-документ — загрузка плагина; GIF приходит с полем document тоже, поэтому animation проверяем отдельно
  if (isPrivate && message.document && !message.animation && message.document.file_name?.endsWith('.js')) {
    return handleUpload(app, message);
  }
  // картинка/GIF/стикер/видео/прочий документ — подсказка автору: file_id для ctx.sendPhoto() и т.п.
  if (isPrivate && !cmd && isMediaMessage(message)) return handleFileId(app, message);
  if (isPrivate && message.document) return handleUpload(app, message);
  if (isPrivate && !cmd && await handleMenuText(app, message)) return;

  if (cmd) {

    if (Object.hasOwn(CORE_COMMANDS, cmd.command)) {
      if (isPrivate) return handlePrivateCore(app, message, cmd);
      switch (cmd.command) {
        case 'plugins': case 'help': case 'start':
          return app.tg.call('sendMessage', {
            chat_id: message.chat.id, ...(await pluginsListText(app, 'group')),
          });
        case 'menu': return handleMenu(app, message);
        case 'profile': return handleProfile(app, message);
        case 'top': return handleTop(app, message);
        case 'give': return handleGive(app, message, cmd);
        case 'vote_off': return handleVoteOff(app, message, cmd);
        case 'unmute': return handleUnmute(app, message);
      }
      return;
    }

    const target = await resolveCommand(app, cmd.command, message.from.id, isPrivate);
    if (!target) {
      if (isPrivate) {
        await app.tg.call('sendMessage', { chat_id: message.chat.id, text: 'Нет такой команды. /plugins — что есть, /help — справка.' });
      }
      return;
    }
    return executePlugin(app, target, 'onCommand', messageEvent(message, cmd), { updateId });
  }

  // Обычное сообщение — плагинам с listen: true.
  const listeners = await resolveListeners(app, message.from.id, isPrivate);
  for (const target of listeners.slice(0, MAX_LISTENERS)) {
    await executePlugin(app, target, 'onMessage', messageEvent(message, null), { updateId });
  }
}

async function handleCallback(app, query, updateId) {
  const data = query.data ?? '';
  const chat = query.message?.chat;
  if (chat && chat.type !== 'private') {
    if (!(await checkGroup(app, chat))) return;
  } else if (!(await isMember(app, query.from.id))) {
    return app.tg.call('answerCallbackQuery', { callback_query_id: query.id, text: DENIED, show_alert: true });
  }

  if (data.startsWith('core:')) return handleCoreCallback(app, query, updateId);
  if (data.startsWith('vote:')) return handleVoteCallback(app, query);
  if (data.startsWith('menu:')) return handleMenuCallback(app, query, updateId);

  const m = /^p:(\d+):([\s\S]*)$/.exec(data);
  if (!m || !query.message) {
    return app.tg.call('answerCallbackQuery', { callback_query_id: query.id });
  }
  const plugin = await app.db.getPlugin(Number(m[1]));
  const isPrivate = query.message.chat.type === 'private';
  const target = plugin && await pickVersion(app, plugin, query.from.id, isPrivate);
  if (!target) {
    return app.tg.call('answerCallbackQuery', { callback_query_id: query.id, text: 'Плагин недоступен' });
  }
  return executePlugin(app, target, 'onCallback', callbackEvent(query, m[2]), { updateId, callbackQuery: query });
}

/**
 * Кнопка меню плагинов в группе.
 *  • `menu:page:<n>` — листание;
 *  • `menu:<pluginId>:<cmd>` — запуск команды так, будто нажавший сам написал `/cmd` без аргументов:
 *    event.from — нажавший, event.chat — группа, event.messageId — сообщение меню.
 * Callback отвечаем сразу и ровно один раз; дальше — обычный путь команды через executePlugin
 * (лимит частоты, экономика, метки выполнения). executePlugin вызывается БЕЗ callbackQuery:
 * событие — команда, ctx.answer()/ctx.edit() в нём недоступны (проверяет песочница).
 */
async function handleMenuCallback(app, query, updateId) {
  const answer = (text) => app.tg.call('answerCallbackQuery', { callback_query_id: query.id, text });
  const chat = query.message?.chat;
  if (!chat || chat.type === 'private' || query.from.is_bot) return answer();

  const page = /^menu:page:(\d+)$/.exec(query.data);
  if (page) return handleMenuPage(app, query, Number(page[1]));

  const m = /^menu:(\d+):([a-z0-9_]{1,32})$/.exec(query.data);
  const plugin = m && await app.db.getPlugin(Number(m[1]));
  const target = plugin && await pickVersion(app, plugin, query.from.id, false);
  if (!target || !Object.hasOwn(target.version.manifest.commands, m[2])) return answer('Плагин недоступен');

  await answer();
  await touchWallet(app, query.from);
  const cmd = { command: m[2], args: '', mention: null };
  const message = {
    message_id: query.message.message_id, chat, from: query.from,
    text: `/${cmd.command}`, date: Math.floor(Date.now() / 1000),
  };
  return executePlugin(app, target, 'onCommand', messageEvent(message, cmd), { updateId });
}

/**
 * Какая версия плагина работает для этого пользователя в этом чате:
 * в личке автора — последняя загруженная (тестовая), везде остальное — опубликованная.
 */
async function pickVersion(app, plugin, userId, isPrivate) {
  if (plugin.disabled) return null;
  const isTest = isPrivate && plugin.owner_id === userId;
  const v = isTest ? plugin.latest_version : plugin.live_version;
  if (!v) return null;
  const version = await app.db.getVersion(plugin.id, v);
  return version ? { plugin, version, isTest } : null;
}

async function resolveCommand(app, command, userId, isPrivate) {
  if (isPrivate) {
    // сначала свои плагины (в тестовой версии), потом опубликованные чужие
    for (const p of await app.db.listOwnLatest(userId)) {
      if (!p.disabled && Object.hasOwn(p.manifest.commands, command)) return pickVersion(app, p, userId, true);
    }
  }
  for (const p of await app.db.listLive()) {
    if (Object.hasOwn(p.manifest.commands, command)) return pickVersion(app, p, userId, isPrivate);
  }
  return null;
}

async function resolveListeners(app, userId, isPrivate) {
  // В личке слушатели — только свои плагины автора (для теста onMessage).
  const rows = isPrivate
    ? (await app.db.listOwnLatest(userId)).filter((p) => !p.disabled && p.manifest.listen)
    : (await app.db.listLive()).filter((p) => p.manifest.listen);
  const targets = [];
  for (const p of rows) {
    const t = await pickVersion(app, p, userId, isPrivate);
    if (t) targets.push(t);
  }
  return targets;
}
