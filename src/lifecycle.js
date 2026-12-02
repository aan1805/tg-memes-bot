// Жизненный цикл плагина: включение и выключение.
//
// ВСЕ пути выключения плагина идут через disablePlugin() — автор (⏸), админ (/kill, кнопка),
// аварийное выключение всех, голосование чата (/vote_off), автоотключение за страйки,
// удаление плагина. Так у выключения одно место с побочными эффектами:
// запись в БД → снятие ограничений плагина → меню команд → уведомления.
// Включение — через enablePlugin().

import { syncCommands } from './registry.js';
import { notifyAdmin } from './access.js';
import { liftPluginRestrictions, liftAllRestrictions } from './permissions.js';

/** Причина аварийного выключения всех плагинов (по ней же их включают обратно). */
export const REASON_EMERGENCY = 'админ: аварийное выключение';
/** Причина выключения админом конкретного плагина. */
export const REASON_ADMIN = 'админ платформы';
/** Причина выключения голосованием чата. */
export const REASON_VOTE = 'голосование чата';

/**
 * @typedef {'author'|'admin'|'emergency'|'vote'|'auto'|'delete'} DisableBy
 */

const DEFAULT_AUTHOR_TEXT = {
  admin: (p) => `⛔ Админ выключил твой плагин «${p.name}».`,
  emergency: (p) => `🚨 Админ аварийно выключил все плагины, включая твой «${p.name}». Включит обратно, когда всё уляжется.`,
  vote: (p) => `🗳 Чат проголосовал за отключение твоего плагина «${p.name}».`,
  auto: (p) => `⛔ Плагин «${p.name}» автоматически выключен.`,
};

/**
 * Выключает плагин. Единая точка для всех путей выключения.
 *
 * @param {object} app  { tg, db, env }
 * @param {number} pluginId
 * @param {string} reason  Попадает в plugins.disabled_reason. Причины, начинающиеся с «админ»,
 *   автор снять не может (см. dm.js, действие 'on').
 * @param {object} opts
 * @param {DisableBy} opts.by  Кто выключает — от этого зависят уведомления.
 * @param {number|null} [opts.reenableAfter]  unixepoch: автор не сможет включить раньше.
 * @param {boolean} [opts.sync=true]  Обновить меню команд (false — вызывающий сделает это сам, один раз).
 * @param {string|null} [opts.authorText]  Текст автору (по умолчанию — по `by`; для 'author' и 'delete' не шлётся).
 * @param {string|null} [opts.adminHtml]  HTML-уведомление админу (по умолчанию не шлётся).
 * @returns {Promise<object|null>} строка плагина ДО выключения или null, если плагина нет
 */
export async function disablePlugin(app, pluginId, reason, { by, reenableAfter = null, sync = true, authorText, adminHtml } = {}) {
  const plugin = await app.db.getPlugin(pluginId);
  if (!plugin) return null;

  await app.db.setDisabled(plugin.id, true, reason, reenableAfter);

  // Сразу снять активные ограничения плагина (муты). Никогда не бросает: выключение важнее.
  await liftPluginRestrictions(app, plugin.id, `плагин выключен: ${reason}`);

  if (sync) await syncCommands(app.tg, app.db);

  const text = authorText !== undefined ? authorText : DEFAULT_AUTHOR_TEXT[by]?.(plugin);
  if (text) await dmQuiet(app, plugin.owner_id, text);
  if (adminHtml) await notifyAdmin(app, adminHtml);
  return plugin;
}

/**
 * Включает плагин (сбрасывает причину и запрет на включение).
 * Проверки прав (может ли автор включить) — на стороне вызывающего.
 * @param {object} app
 * @param {number} pluginId
 * @param {object} opts
 * @param {'author'|'admin'} opts.by
 * @param {boolean} [opts.sync=true]
 * @returns {Promise<object|null>} строка плагина ДО включения
 */
export async function enablePlugin(app, pluginId, { by, sync = true } = {}) {
  const plugin = await app.db.getPlugin(pluginId);
  if (!plugin) return null;
  await app.db.setDisabled(plugin.id, false);
  if (sync) await syncCommands(app.tg, app.db);
  if (by === 'admin') await dmQuiet(app, plugin.owner_id, `▶️ Админ снова включил твой плагин «${plugin.name}».`);
  return plugin;
}

/**
 * Удаление плагина автором: сначала выключение (снимает ограничения, обновляет меню), потом удаление.
 */
export async function deletePluginFully(app, pluginId) {
  await disablePlugin(app, pluginId, 'удалён автором', { by: 'delete' });
  await app.db.deletePlugin(pluginId);
}

/**
 * Аварийно выключает все включённые плагины (меню команд — один раз в конце).
 * @returns {Promise<string[]>} имена выключенных
 */
export async function emergencyDisableAll(app) {
  const names = [];
  for (const p of await app.db.listPlugins()) {
    if (p.disabled) continue;
    await disablePlugin(app, p.id, REASON_EMERGENCY, { by: 'emergency', sync: false });
    names.push(p.name);
  }
  // и всё, что осталось (уже выключенные плагины, не снятые раньше ограничения)
  await liftAllRestrictions(app, REASON_EMERGENCY);
  await syncCommands(app.tg, app.db);
  return names;
}

/**
 * Включает обратно только плагины, выключенные аварийно.
 * @returns {Promise<string[]>} имена включённых
 */
export async function emergencyRestore(app) {
  const names = [];
  for (const p of await app.db.listPlugins()) {
    if (!p.disabled || p.disabled_reason !== REASON_EMERGENCY) continue;
    await enablePlugin(app, p.id, { by: 'admin', sync: false });
    names.push(p.name);
  }
  await syncCommands(app.tg, app.db);
  return names;
}

async function dmQuiet(app, userId, text) {
  try {
    await app.tg.call('sendMessage', { chat_id: userId, text });
  } catch { /* автор закрыл личку с ботом */ }
}
