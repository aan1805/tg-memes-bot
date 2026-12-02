// Созвоны: по будням в 11:00 МСК — «кто сегодня на созвонах?» с кнопкой «я» (и стикер, если задан),
// в 18:00 МСК опрос закрывается: утреннее сообщение правится по ключу (кнопка исчезает), итог — отдельным
// сообщением. Плюс реакция 🔥 на сообщения со словом «релиз».
//
//   node run.mjs standup.js --reset --tick --date 2026-12-02T11:05:00+03:00   # среда, утро: опрос (ключ «poll»)
//   node run.mjs standup.js --callback "me:20789" --from 2 --name "Маша"
//   node run.mjs standup.js --tick --date 2026-12-02T18:03:00+03:00           # вечер: опрос закрыт + итог
//   node run.mjs standup.js --callback "me:20789" --from 3                    # поздно: «опрос уже закрыт»
//   node run.mjs standup.js "завтра релиз!"                                    # 🔥
//
// STICKER — file_id стикера (пришли стикер боту в личку, он ответит file_id). Пусто — без стикера.

const STICKER = '';
const ASK_HOUR = 11;
const SUMMARY_HOUR = 18;
const MAX_LIST = 50;
const QUESTION = '📞 Кто сегодня на созвонах?';

// Москва — UTC+3 без перехода на летнее время
function msk(unix) {
  const s = unix + 3 * 3600;
  const day = Math.floor(s / 86400);
  const d = new Date(s * 1000);
  // 1970-01-01 — четверг: (day + 4) % 7 → 0 = воскресенье … 6 = суббота
  return { day, hour: d.getUTCHours(), weekday: (day + 4) % 7 };
}

/** @type {import('./plugin').Plugin} */
const plugin = {
  name: 'standup_calls',
  description: 'По будням в 11:00 спрашивает, кто на созвонах, в 18:00 закрывает опрос и подводит итог; 🔥 на «релиз»',
  listen: true,

  onTick(ctx) {
    const t = msk(ctx.event.date);
    if (t.weekday === 0 || t.weekday === 6) return; // выходные

    const s = ctx.state;
    if (t.hour >= ASK_HOUR && t.hour < SUMMARY_HOUR && s.askedDay !== t.day) {
      s.askedDay = t.day;
      s.list = [];
      if (STICKER) ctx.sendSticker(STICKER);
      // key: 'poll' — вечером это же сообщение закроем через ctx.editByKey
      ctx.reply(QUESTION, { key: 'poll', buttons: buttons(0, t.day) });
      return;
    }
    if (t.hour >= SUMMARY_HOUR && s.askedDay === t.day && s.summaryDay !== t.day) {
      s.summaryDay = t.day;
      const list = s.list ?? [];
      // закрываем утренний опрос: тот же текст со списком, без кнопок
      ctx.editByKey('poll', `${pollText(list)}\n\n🔒 Опрос закрыт`);
      ctx.reply(list.length
        ? `🧾 Итог дня: на созвонах были ${list.length} чел.\n` + list.map((u) => `• ${u.name}`).join('\n')
        : '🧾 Итог дня: сегодня на созвонах никто не отметился 🌴');
    }
  },

  onCallback(ctx) {
    const [action, day] = ctx.event.data.split(':');
    if (action !== 'me') return;
    const s = ctx.state;
    if (Number(day) !== s.askedDay || s.summaryDay === s.askedDay) {
      ctx.answer('Этот опрос уже закрыт');
      return;
    }
    s.list ??= [];
    const me = ctx.event.from;
    const i = s.list.findIndex((u) => u.id === me.id);
    if (i >= 0) {
      s.list.splice(i, 1);
      ctx.answer('Убрал тебя из списка');
    } else {
      if (s.list.length >= MAX_LIST) return ctx.answer('Список переполнен', { alert: true });
      s.list.push({ id: me.id, name: me.name.slice(0, 64) });
      ctx.answer('Записал ✅');
    }
    ctx.edit(pollText(s.list), { buttons: buttons(s.list.length, s.askedDay) });
  },

  onMessage(ctx) {
    const text = (ctx.event.text || '').toLowerCase();
    if (/(^|[^а-яё])релиз/.test(text)) ctx.react('🔥');
  },
};

function pollText(list) {
  return QUESTION + (list.length ? '\n\n' + list.map((u) => `• ${u.name}`).join('\n') : '');
}

function buttons(n, day) {
  return [[{ text: n ? `🙋 Я (${n})` : '🙋 Я', data: `me:${day}` }]];
}
