// Внутренние вызовы воркера самому себе (service binding SELF, wrangler.jsonc).
// Сейчас один: POST /internal/tick — запустить onTick одного плагина в одном чате.
// Cron-вызов (src/ticks.js) рассылает такие задания, чтобы у каждого запуска песочницы
// был свой лимит CPU.

import { runTickJob, TICK_INTERVAL_MS } from './ticks.js';

export const INTERNAL_TICK_PATH = '/internal/tick';
/** Заголовок с секретом (значение — WEBHOOK_SECRET; имя своё, не как у вебхука Telegram). */
export const INTERNAL_SECRET_HEADER = 'x-internal-secret';
const MAX_SLOT = 999;

/** Сравнение строк за постоянное время. */
export function safeEqual(a, b) {
  const enc = new TextEncoder();
  const x = enc.encode(a ?? '');
  const y = enc.encode(b ?? '');
  if (x.length !== y.length) return false;
  if (crypto.subtle?.timingSafeEqual) return crypto.subtle.timingSafeEqual(x, y); // Workers
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

/**
 * Отправщик заданий через SELF для runTicks(…, { dispatch }). null — привязки нет (тесты, локально).
 * @param {object} env
 * @returns {((job: import('./ticks.js').TickJob) => Promise<void>)|null}
 */
export function selfDispatcher(env) {
  if (!env.SELF || !env.WEBHOOK_SECRET) return null;
  return async (job) => {
    const res = await env.SELF.fetch(`https://internal${INTERNAL_TICK_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', [INTERNAL_SECRET_HEADER]: env.WEBHOOK_SECRET },
      body: JSON.stringify(job),
    });
    if (!res.ok) throw new Error(`internal tick: HTTP ${res.status}`);
  };
}

/** Проверка тела задания. @returns {import('./ticks.js').TickJob|null} */
function parseJob(body) {
  if (!body || typeof body !== 'object') return null;
  const { pluginId, chatId, tickNo, slot } = body;
  const int = (x) => Number.isSafeInteger(x);
  if (!int(pluginId) || pluginId <= 0 || !int(chatId) || !int(tickNo) || tickNo < 0 ||
      !int(slot) || slot < 0 || slot > MAX_SLOT) return null;
  const date = int(body.date) ? body.date : Math.floor((tickNo * TICK_INTERVAL_MS) / 1000);
  return { pluginId, chatId, tickNo, slot, date };
}

/**
 * POST /internal/tick: ровно один запуск «плагин × чат». Отвечает сразу (202), сам запуск —
 * в фоне (waitUntil) этого же, отдельного вызова воркера.
 * @param {Request} request
 * @param {object} env
 * @param {object} deps
 * @param {() => Promise<object>} deps.makeApp  Создать app (с QuickJS).
 * @param {(p: Promise<unknown>) => void} deps.waitUntil
 * @returns {Promise<Response>}
 */
export async function handleInternalTick(request, env, { makeApp, waitUntil }) {
  if (request.method !== 'POST') return new Response('method not allowed', { status: 405 });
  if (!env.WEBHOOK_SECRET || !safeEqual(request.headers.get(INTERNAL_SECRET_HEADER), env.WEBHOOK_SECRET)) {
    return new Response('forbidden', { status: 403 });
  }
  let job;
  try { job = parseJob(await request.json()); } catch { job = null; }
  if (!job) return new Response('bad request', { status: 400 });
  waitUntil((async () => {
    try {
      await runTickJob(await makeApp(), job);
    } catch (e) {
      console.error('internal tick failed', JSON.stringify(job), e?.stack ?? e);
    }
  })());
  return new Response('accepted', { status: 202 });
}
