// Пример плагина: голосование с кнопками.
// Скопируй, переименуй plugin.name и команды — и делай своё.
//
// Проверка локально:
//   node run.mjs plugin.js "/vote Пицца или суши?"
//   node run.mjs plugin.js --callback "up" --from 2
//
// Правила: только синхронный код, никаких import/require/fetch.
// Всё общение с миром — через ctx (см. AGENTS.md и plugin.d.ts).

/** @type {import('./plugin').Plugin} */
const plugin = {
  name: 'my_plugin',
  description: 'Голосование «за/против» с кнопками',
  commands: {
    vote: 'Создать голосование: /vote вопрос',
  },

  onCommand(ctx) {
    const question = ctx.event.args.trim();
    if (!question) {
      ctx.reply('Напиши вопрос: /vote Пицца или суши?', { replyTo: true });
      return;
    }
    // ctx.state — хранилище плагина в этом чате. Сохраняется автоматически.
    ctx.state.polls ??= {};
    const id = String((ctx.state.lastId ?? 0) + 1);
    ctx.state.lastId = Number(id);
    ctx.state.polls[id] = { question, up: [], down: [] };

    // Старые голосования чистим, чтобы не упереться в лимит состояния (32 КБ).
    const ids = Object.keys(ctx.state.polls);
    if (ids.length > 20) delete ctx.state.polls[ids[0]];

    ctx.reply(render(ctx.state.polls[id]), { buttons: buttons(id, ctx.state.polls[id]) });
  },

  onCallback(ctx) {
    // data — то, что ты положил в кнопку (до 48 байт). Чужие кнопки сюда не приходят.
    const [action, id] = ctx.event.data.split(':');
    const poll = ctx.state.polls?.[id];
    if (!poll) {
      ctx.answer('Голосование устарело');
      return;
    }
    const uid = ctx.event.from.id;
    poll.up = poll.up.filter((x) => x !== uid);
    poll.down = poll.down.filter((x) => x !== uid);
    (action === 'up' ? poll.up : poll.down).push(uid);

    ctx.answer(action === 'up' ? 'Ты за 👍' : 'Ты против 👎');
    ctx.edit(render(poll), { buttons: buttons(id, poll) });
  },
};

function render(poll) {
  return `🗳 ${poll.question}\n\n👍 ${poll.up.length}   👎 ${poll.down.length}`;
}

function buttons(id, poll) {
  return [[
    { text: `👍 ${poll.up.length}`, data: `up:${id}` },
    { text: `👎 ${poll.down.length}`, data: `down:${id}` },
  ]];
}
