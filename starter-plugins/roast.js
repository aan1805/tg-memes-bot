// /roast @кто-то — добродушная подколка случайной фразой, кнопка «ещё».
//
//   node run.mjs roast.js --reset --cmd "roast @vasya"
//   node run.mjs roast.js --cmd "roast" --reply-to 2      (ответом на сообщение — подколоть автора)
//   node run.mjs roast.js --callback "more:1" --from 3

const PHRASES = [
  '{t}, твой код настолько чистый, что линтер плачет от скуки.',
  '{t} пишет TODO так уверенно, будто правда к ним вернётся.',
  '{t} — единственный человек, у которого «быстрый фикс» длится спринт.',
  'У {t} столько вкладок в браузере, что RAM подала заявление на отпуск.',
  '{t} на созвоне: камера выключена, микрофон выключен, но присутствие ощущается.',
  '{t} коммитит с сообщением «fix» — и это лучшая документация в проекте.',
  '{t} говорит «у меня работает» с уверенностью чемпиона мира.',
  'Когда {t} делает деплой в пятницу, где-то грустит один DevOps.',
  '{t} — человек-легенда: читает документацию ДО того, как всё сломалось. Иногда.',
  '{t} так любит митинги, что назначил бы митинг про митинги.',
];
const MAX_ROASTS = 30; // хранить в state не больше стольких подколок

/** @type {import('./plugin').Plugin} */
const plugin = {
  name: 'roast',
  description: 'Добродушно подколоть коллегу: /roast @кто-то',
  commands: { roast: 'Подколоть: /roast @кто-то (или ответом на сообщение)' },

  onCommand(ctx) {
    const e = ctx.event;
    let target = e.args.trim();
    if (!target && e.replyTo?.from) {
      target = e.replyTo.from.username ? '@' + e.replyTo.from.username : e.replyTo.from.name;
    }
    if (!target) {
      ctx.reply('Кого подколоть? Напиши /roast @кто-то или ответь командой на сообщение.', { replyTo: true });
      return;
    }
    if (target.length > 64) target = target.slice(0, 64) + '…'; // самоирония разрешена :)

    ctx.state.roasts ??= {};
    const id = (ctx.state.lastId ?? 0) + 1;
    ctx.state.lastId = id;
    const idx = pick(-1);
    ctx.state.roasts[id] = { target, last: idx };
    const ids = Object.keys(ctx.state.roasts);
    if (ids.length > MAX_ROASTS) delete ctx.state.roasts[ids[0]];

    ctx.reply(render(target, idx), { buttons: moreButton(id) });
  },

  onCallback(ctx) {
    const [action, rawId] = ctx.event.data.split(':');
    if (action !== 'more') return;
    const r = ctx.state.roasts?.[rawId];
    if (!r) {
      ctx.answer('Эта подколка уже остыла — сделай новую: /roast @кто-то');
      return;
    }
    r.last = pick(r.last);
    ctx.answer('🔥');
    ctx.edit(render(r.target, r.last), { buttons: moreButton(rawId) });
  },
};

function pick(prev) {
  let i;
  do i = Math.floor(Math.random() * PHRASES.length); while (i === prev && PHRASES.length > 1);
  return i;
}

function render(target, idx) {
  return '😏 ' + PHRASES[idx].replace('{t}', target);
}

function moreButton(id) {
  return [[{ text: '🔁 Ещё', data: `more:${id}` }]];
}
