// Реестр команд: кто какую команду обслуживает, синхронизация меню команд в Telegram.

import { RESERVED_COMMANDS } from './sandbox.js';

// Команды ядра — их нельзя занять плагином. Список общий с тест-раннером набора (sandbox.js).
export const CORE_COMMANDS = RESERVED_COMMANDS;

/**
 * Ищет конфликты команд манифеста с ядром и с ЧУЖИМИ плагинами.
 * Свои плагины автора между собой тоже не должны пересекаться.
 * @returns {string|null} текст ошибки
 */
export async function findCommandConflict(db, manifest, pluginName) {
  for (const cmd of Object.keys(manifest.commands)) {
    if (Object.hasOwn(CORE_COMMANDS, cmd)) return `Команда /${cmd} зарезервирована ядром (занятые ядром: ${Object.keys(CORE_COMMANDS).map((c) => `/${c}`).join(', ')})`;
  }
  const others = await db.listPlugins();
  for (const other of others) {
    if (other.name === pluginName) continue;
    // проверяем и опубликованную, и последнюю версию соседа
    const versions = new Set([other.live_version, other.latest_version].filter(Boolean));
    for (const v of versions) {
      const ver = await db.getVersion(other.id, v);
      if (!ver) continue;
      for (const cmd of Object.keys(manifest.commands)) {
        if (Object.hasOwn(ver.manifest.commands, cmd)) {
          return `Команда /${cmd} уже занята плагином «${other.name}» (${other.owner_name})` +
            (v !== other.live_version ? ' — в его тестовой (неопубликованной) версии' : '');
        }
      }
    }
  }
  return null;
}

/** Обновляет меню команд бота: в группах — команды плагинов, в личке — ещё и ядро. */
export async function syncCommands(tg, db) {
  const live = await db.listLive();
  const pluginCmds = [];
  for (const p of live) {
    for (const [command, description] of Object.entries(p.manifest.commands)) {
      pluginCmds.push({ command, description: `${description} · ${p.name}`.slice(0, 256) });
    }
  }
  const group = ['menu', 'profile', 'top', 'give', 'vote_off', 'plugins']
    .map((c) => ({ command: c, description: CORE_COMMANDS[c] }))
    .concat(pluginCmds).slice(0, 100);
  const priv = ['start'] // в личке всё на кнопках, в меню «/» — только вход и команды плагинов
    .map((c) => ({ command: c, description: CORE_COMMANDS[c] }))
    .concat(pluginCmds).slice(0, 100);
  await tg.call('setMyCommands', { commands: group, scope: { type: 'all_group_chats' } });
  await tg.call('setMyCommands', { commands: priv, scope: { type: 'all_private_chats' } });
}
