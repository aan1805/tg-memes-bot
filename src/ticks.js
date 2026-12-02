// Таймер плагинов: cron (wrangler.jsonc, раз в 10 минут) → onTick(ctx) у опубликованных
// включённых плагинов в каждом разрешённом групповом чате.
//
// Плагин сам решает, пора ли что-то делать (по event.date и ctx.state) — например,
// «раз в день в 10:00 по Москве». Ядро только регулярно его будит.
//
// Цена: каждый запуск — отдельная песочница QuickJS. На бесплатном плане у вызова воркера
// ~10 мс CPU, поэтому cron-вызов сам плагины НЕ запускает: он только составляет список пар
// «плагин × чат» и рассылает каждую пару отдельным вызовом воркера самому себе
// (service binding SELF → POST /internal/tick, см. src/internal.js). У каждого запуска свой
// лимит CPU, и если платформа убьёт тяжёлый плагин, метка выполнения (dead man's switch)
// останется именно у него, а не у соседа по пакету.
//
// За тик — не больше MAX_TICK_DISPATCH вызовов (лимит подзапросов бесплатного плана — 50).
// Если пар больше — по кругу: тик № k начинает с позиции (k · cap) mod n. Курсор не хранится —
// он вычисляется из номера тика, так что каждая пара получает свою долю тиков.
//
// Без SELF (тесты, локальный запуск) пары выполняются прямо в этом вызове, не больше MAX_TICK_RUNS.

import { executePlugin, tickEvent, sweepStaleRuns } from './runtime.js';

export const TICK_INTERVAL_MS = 10 * 60 * 1000; // как в cron "*/10 * * * *"
export const MAX_TICK_RUNS = 20;                // запусков за тик без SELF (всё в одном вызове)
export const MAX_TICK_DISPATCH = 40;            // отдельных вызовов за тик через SELF (лимит подзапросов 50)
const MAX_CHAT_SLOTS = 1000;                    // см. tickUpdateId

/**
 * Синтетический update_id запуска onTick для меток выполнения (таблица runs, dead man's switch).
 * Настоящие update_id Telegram положительные, поэтому берём отрицательные: −(номер тика · 1000 + слот чата + 1).
 * Уникален для пары (тик, чат); плагин различается колонкой plugin_id. Повтор того же
 * cron-события (тот же scheduledTime) даёт те же id — убитый запуск не повторится.
 * @param {number} tickNo  floor(scheduledTime / TICK_INTERVAL_MS)
 * @param {number} slot    номер чата в списке разрешённых, 0..999
 */
export function tickUpdateId(tickNo, slot) {
  return -(tickNo * MAX_CHAT_SLOTS + slot + 1);
}

/** Тип чата: из allowed_chats.type, а для старых записей — по id (у супергрупп id вида -100XXXXXXXXXX). */
const chatType = (chat) => chat.type ?? (chat.chat_id <= -1e12 ? 'supergroup' : 'group');

/**
 * Задание на один запуск onTick (тело POST /internal/tick).
 * @typedef {{ pluginId:number, chatId:number, tickNo:number, slot:number, date:number }} TickJob
 */

/**
 * Запускает onTick одного плагина в одном чате.
 * @param {object} app  { tg, db, QuickJS }
 * @param {object} plugin   строка plugins
 * @param {object} version  { version, code, manifest } — опубликованная версия
 * @param {object} chat     строка allowed_chats
 * @param {TickJob} job
 */
async function execPair(app, plugin, version, chat, job) {
  const event = tickEvent({ id: chat.chat_id, type: chatType(chat), title: chat.title }, job.date);
  await executePlugin(app, { plugin, version, isTest: false }, 'onTick', event,
    { updateId: tickUpdateId(job.tickNo, job.slot) });
}

/**
 * Один запуск по заданию (вызывается из POST /internal/tick). Всё перепроверяется:
 * плагин мог выключиться, чат — пропасть из списка между рассылкой и запуском.
 * @param {object} app  { tg, db, QuickJS }
 * @param {TickJob} job
 * @returns {Promise<boolean>} выполнен ли запуск
 */
export async function runTickJob(app, job) {
  const plugin = await app.db.getPlugin(job.pluginId);
  if (!plugin || plugin.disabled || !plugin.live_version) return false;
  const version = await app.db.getVersion(plugin.id, plugin.live_version);
  if (!version?.manifest.handlers?.includes('onTick')) return false;
  const chat = await app.db.getAllowedChat(job.chatId);
  if (!chat) return false;
  await execPair(app, plugin, version, chat, job);
  return true;
}

/**
 * Один тик таймера.
 * @param {object} app  { tg, db, QuickJS } (QuickJS нужен только без dispatch)
 * @param {number} [scheduledTime]  controller.scheduledTime (мс)
 * @param {object} [opts]
 * @param {((job: TickJob) => Promise<unknown>)|null} [opts.dispatch]  Отправить задание отдельным
 *   вызовом воркера (SELF). Не передан — пары выполняются в этом же вызове.
 * @returns {Promise<{ total: number, ran: number, skipped: number }>}
 *   total — пар, ran — выполнено (или успешно отправлено), skipped — отложено до следующих тиков
 */
export async function runTicks(app, scheduledTime = Date.now(), { dispatch = null } = {}) {
  await sweepStaleRuns(app);

  const tickNo = Math.floor(scheduledTime / TICK_INTERVAL_MS);
  const date = Math.floor(scheduledTime / 1000);
  const plugins = (await app.db.listLive()).filter((p) => p.manifest.handlers?.includes('onTick'));
  if (!plugins.length) return { total: 0, ran: 0, skipped: 0 };
  const chats = (await app.db.listAllowedChats()).slice(0, MAX_CHAT_SLOTS);

  const pairs = [];
  for (const plugin of plugins) chats.forEach((chat, slot) => pairs.push({ plugin, chat, slot }));
  const n = pairs.length;
  const cap = dispatch ? MAX_TICK_DISPATCH : MAX_TICK_RUNS;
  const take = Math.min(n, cap);
  const start = n > cap ? (tickNo * cap) % n : 0;
  if (n > take) console.warn(`tick ${tickNo}: ${n} пар плагин×чат, выполняем ${take} (с ${start}), остальные — в следующие тики`);
  const batch = Array.from({ length: take }, (_, i) => pairs[(start + i) % n]);
  const jobOf = ({ plugin, chat, slot }) => ({ pluginId: plugin.id, chatId: chat.chat_id, tickNo, slot, date });

  if (dispatch) {
    // Все вызовы сразу, ждём все: один упавший не мешает остальным.
    const results = await Promise.allSettled(batch.map((pair) => dispatch(jobOf(pair))));
    results.forEach((r, i) => {
      if (r.status === 'rejected') console.error('tick dispatch failed', batch[i].plugin.name, batch[i].chat.chat_id, r.reason?.stack ?? r.reason);
    });
    return { total: n, ran: results.filter((r) => r.status === 'fulfilled').length, skipped: n - take };
  }

  const versions = new Map();
  let ran = 0;
  for (const pair of batch) {
    const { plugin, chat } = pair;
    try {
      if (!versions.has(plugin.id)) versions.set(plugin.id, await app.db.getVersion(plugin.id, plugin.live_version));
      const version = versions.get(plugin.id);
      if (!version) continue;
      await execPair(app, plugin, version, chat, jobOf(pair));
      ran++;
    } catch (e) {
      // Один сломанный запуск не останавливает остальные.
      console.error('tick failed', plugin.name, chat.chat_id, e?.stack ?? e);
    }
  }
  return { total: n, ran, skipped: n - take };
}
