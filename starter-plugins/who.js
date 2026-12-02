// 🎯 «Кто сегодня…?» — /who идёт за кофе → «🎯 Сегодня идёт за кофе — Маша!»
//
// Плагин тихо запоминает, кто пишет в чат (listen: true): только id, имя и время.
// Выбирает среди тех, кто был активен последние 14 дней.
//
// Ответ детерминирован: один и тот же вопрос в этом чате в этот день (по Москве) всегда
// даёт того же человека — спамить командой, чтобы «перекрутить», бесполезно.
// Для этого вместо Math.random используем хеш от (чат + вопрос + дата).
//
// state: {
//   p:   { [userId]: [имя, unix-время последней активности] },
//   day: 'YYYY-MM-DD', ans: { [хеш вопроса]: имя }   — ответы за сегодня (не больше 50)
// }

const ACTIVE_DAYS = 14;
const MAX_PEOPLE = 100;
const TOUCH_EVERY_SEC = 600; // обновляем «последний раз видели» не чаще раза в 10 минут
const MAX_ANSWERS = 50; // сколько сегодняшних ответов помним

/** @type {import('../kit/plugin').Plugin} */
const plugin = {
  name: 'who',
  description: 'Кто сегодня…? Выбирает «счастливчика» среди активных в чате. Один вопрос — один ответ на весь день.',
  commands: {
    who: 'Кто сегодня…? Пример: /who идёт за пиццей',
  },
  listen: true,

  onMessage(ctx) {
    remember(ctx.state, ctx.event.from, ctx.event.date);
  },

  onCommand(ctx) {
    const ev = ctx.event;
    remember(ctx.state, ev.from, ev.date); // кто спрашивает — тоже участник
    const question = ev.args.trim().replace(/\s+/g, ' ').replace(/[?？!.\s]+$/u, '').slice(0, 100);
    if (!question) {
      return ctx.reply('🎯 Спроси, кто сегодня что-то делает:\n/who идёт за пиццей\n/who главный по деплою', { replyTo: true });
    }

    const since = ev.date - ACTIVE_DAYS * 86400;
    const p = ctx.state.p ?? {};
    // Сортировка по id — стабильный порядок, иначе результат зависел бы от порядка записи.
    const ids = Object.keys(p).filter((id) => p[id][1] >= since).sort();
    if (ids.length < 2) {
      return ctx.reply('🎯 Я ещё мало кого знаю в этом чате. Пообщайтесь немного — я запоминаю тех, кто пишет.', { replyTo: true });
    }

    const day = new Date(Date.now() + 3 * 3600e3).toISOString().slice(0, 10); // дата по Москве
    const seed = hash(`${ev.chat.id}|${question.toLowerCase().replace(/ё/g, 'е')}|${day}`);

    // Хеш сам по себе стабилен, но список людей за день может вырасти (кто-то новый написал) —
    // и тот же вопрос дал бы другой ответ. Поэтому сегодняшние ответы запоминаем (только хеш → имя).
    const st = ctx.state;
    if (st.day !== day) { st.day = day; st.ans = {}; }
    let chosen = st.ans[seed];
    if (chosen === undefined) {
      chosen = p[ids[seed % ids.length]][0];
      st.ans[seed] = chosen;
      const keys = Object.keys(st.ans);
      if (keys.length > MAX_ANSWERS) delete st.ans[keys[0]];
    }
    ctx.reply(`🎯 Сегодня ${esc(question)} — <b>${esc(chosen)}</b>!`, { html: true });
  },
};

function remember(st, from, now) {
  if (!from || from.isBot) return;
  st.p ??= {};
  const name = String(from.name).slice(0, 40);
  const rec = st.p[from.id];
  // Не трогаем state на каждое сообщение: только если имя поменялось или прошло 10 минут.
  if (rec && rec[0] === name && now - rec[1] < TOUCH_EVERY_SEC) return;
  st.p[from.id] = [name, now];
  if (!rec) prune(st.p);
}

// Держим не больше MAX_PEOPLE: выкидываем того, кого дольше всех не было.
function prune(p) {
  const ids = Object.keys(p);
  if (ids.length <= MAX_PEOPLE) return;
  let oldest = ids[0];
  for (const id of ids) if (p[id][1] < p[oldest][1]) oldest = id;
  delete p[oldest];
}

// FNV-1a: быстрый 32-битный хеш строки → неотрицательное целое.
function hash(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
