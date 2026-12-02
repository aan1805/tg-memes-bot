// Точка входа Cloudflare Worker: вебхук Telegram, служебный /setup, cron-таймер плагинов (onTick)
// и внутренний /internal/tick (один запуск onTick, вызывается cron-ом через SELF).

import quickjsWasm from '../node_modules/@jitl/quickjs-wasmfile-release-sync/dist/emscripten-module.wasm';
import { getQuickJS } from './sandbox.js';
import { createTelegram } from './telegram.js';
import { createDb } from './db.js';
import { handleUpdate } from './router.js';
import { syncCommands } from './registry.js';
import { runTicks } from './ticks.js';
import {
  safeEqual, selfDispatcher, handleInternalTick, INTERNAL_TICK_PATH,
} from './internal.js';

let botUsernameCache;

function createApp(env) {
  const tg = createTelegram(env.BOT_TOKEN);
  return {
    env,
    tg,
    db: createDb(env.DB),
    QuickJS: null,
    async botUsername() {
      botUsernameCache ??= (await tg.call('getMe')).username;
      return botUsernameCache;
    },
  };
}

async function createAppWithQuickJS(env) {
  const app = createApp(env);
  app.QuickJS = await getQuickJS(quickjsWasm);
  return app;
}

export default {
  // Cron раз в 10 минут (triggers в wrangler.jsonc): onTick плагинов.
  // С привязкой SELF каждая пара «плагин × чат» — отдельный вызов /internal/tick (свой лимит CPU),
  // здесь только список пар; без неё (локально) — всё в этом вызове.
  async scheduled(controller, env, ctx) {
    ctx.waitUntil((async () => {
      const dispatch = selfDispatcher(env);
      const app = dispatch ? createApp(env) : await createAppWithQuickJS(env);
      try {
        const r = await runTicks(app, controller.scheduledTime, { dispatch });
        if (r.total) console.log('tick', JSON.stringify(r));
      } catch (e) {
        console.error('tick failed', e?.stack ?? e);
      }
    })());
  },

  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === '/webhook' && request.method === 'POST') {
      // Telegram присылает секрет, заданный в setWebhook — чужие запросы отбрасываем.
      if (!safeEqual(request.headers.get('x-telegram-bot-api-secret-token'), env.WEBHOOK_SECRET)) {
        return new Response('forbidden', { status: 403 });
      }
      const update = await request.json();
      // Отвечаем сразу, обрабатываем в фоне: если платформа убьёт обработку,
      // Telegram не будет слать этот апдейт повторно.
      ctx.waitUntil((async () => {
        const app = await createAppWithQuickJS(env);
        try {
          await handleUpdate(app, update);
        } catch (e) {
          console.error('update failed', update.update_id, e?.stack ?? e);
        }
      })());
      return new Response('ok');
    }

    if (url.pathname === INTERNAL_TICK_PATH) {
      return handleInternalTick(request, env, {
        makeApp: () => createAppWithQuickJS(env),
        waitUntil: (p) => ctx.waitUntil(p),
      });
    }

    if (url.pathname === '/setup' && request.method === 'POST') {
      if (!safeEqual(request.headers.get('x-setup-secret'), env.WEBHOOK_SECRET)) {
        return new Response('forbidden', { status: 403 });
      }
      const app = createApp(env);
      const webhook = await app.tg.call('setWebhook', {
        url: `${url.origin}/webhook`,
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ['message', 'callback_query', 'my_chat_member'],
        drop_pending_updates: true,
      });
      await syncCommands(app.tg, app.db);
      const me = await app.tg.call('getMe');
      return Response.json({ webhook, bot: me.username, canReadAllGroupMessages: me.can_read_all_group_messages });
    }

    return new Response('vizhu memes platform', { status: url.pathname === '/' ? 200 : 404 });
  },
};
