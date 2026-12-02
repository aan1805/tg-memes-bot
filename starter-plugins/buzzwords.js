// 🗣 Бинго корпоративного языка: молча считает «синки», «апрувы» и «дедлайны» каждого.
//
//   /buzz — кто самый эффективный менеджер чата и какие слова звучат чаще всего.
//
// listen: true — плагин видит все сообщения, поэтому onMessage дешёвый: одна регулярка
// по тексту, не больше 5 совпадений на сообщение, никаких сообщений в чат — кроме редкого
// повышения «уровня» (каждые 50 баззвордов человека).
//
// Приватность: тексты сообщений НЕ сохраняются — только счётчики и имена.
//
// Почему не \b и не \w: в JS-регулярках они понимают только латиницу, кириллица для них —
// «не буква». Поэтому границы слова задаём явно: (?<![а-яa-z0-9]) … (?![а-яa-z0-9]).
// Текст заранее приводим к нижнему регистру и меняем ё → е, чтобы не плодить варианты.
//
// state: {
//   u: { [userId]: [имя, всего, битовая маска разных слов, бинго_выдано(0|1)] },
//   w: { [ключ слова]: сколько раз в чате }
// }

// [ключ, как показывать, регулярка-основа]. Порядок важен: «засинк» раньше «синк» и т.п.
const WORDS = [
  ['sozvon', 'созвон', 'созвон[а-я]*'],
  ['zasink', 'засинкаться', 'засинк[а-я]*'],
  ['sink', 'синк', 'синк[а-я]*'],
  ['zaapruv', 'заапрувить', 'заапрув[а-я]*'],
  ['apruv', 'апрув', 'апрув[а-я]*'],
  ['deadline', 'дедлайн', 'дедлайн[а-я]*'],
  ['asap', 'ASAP', 'asap|асап'],
  ['feedback', 'фидбек', 'фидб[еэ]к[а-я]*'],
  ['push', 'пушнуть', 'пушн[а-я]*|запуш[а-я]*'],
  ['escal', 'эскалировать', 'эскалир[а-я]*|эскалаци[а-я]*'],
  ['backlog', 'бэклог', 'б[эе]клог[а-я]*'],
  ['meeting', 'митинг', 'митинг[а-я]*'],
  ['case', 'кейс', 'кейс(?:ы|а|ов|ам|ами|ах|е|ом|у)?'],
  ['challenge', 'челлендж', 'чел{1,2}ендж[а-я]*'],
  ['roadmap', 'роадмап', 'roadmap[a-z]*|ро[ау]?дмап[а-я]*'],
  ['goback', 'давайте вернёмся к', 'давайте вернемся к'],
  ['moment', 'в моменте', 'в моменте'],
  ['svyaz', 'на связи', 'на связи'],
  ['fact', 'по факту', 'по факту'],
  ['stake', 'стейкхолдер', 'стейкхолдер[а-я]*'],
  ['onboard', 'онбординг', 'онбординг[а-я]*'],
];

// Одна общая регулярка: каждое слово — своя группа, по номеру группы узнаём, какое слово.
const RE_SRC = '(?<![а-яa-z0-9])(?:' + WORDS.map((w) => `(${w[2]})`).join('|') + ')(?![а-яa-z0-9])';
const MAX_PER_MESSAGE = 5;
const LEVEL_STEP = 50;
const BINGO_DISTINCT = 10;
const MAX_USERS = 100;
const LEVELS = [
  'Эффективный менеджер',
  'Синергетик',
  'Агент изменений',
  'Евангелист процессов',
  'Повелитель созвонов',
  'Лорд бэклога',
  'Человек-роадмап',
];

/** @type {import('../kit/plugin').Plugin} */
const plugin = {
  name: 'buzzwords',
  description: 'Считает корпоративные словечки (созвон, синк, апрув, дедлайн…) и выдаёт звания. Топ — /buzz',
  commands: {
    buzz: 'Рейтинг любителей корпоративного языка',
  },
  listen: true,
  achievements: {
    corporate_bingo: { title: 'Корпоративное бинго', emoji: '🎯', description: `Использовать ${BINGO_DISTINCT} разных баззвордов` },
  },

  onMessage(ctx) {
    const ev = ctx.event;
    if (ev.from.isBot || !ev.text) return;
    const text = ev.text.toLowerCase().replace(/ё/g, 'е');

    const re = new RegExp(RE_SRC, 'gu');
    let found = 0;
    let mask = 0;
    const hits = [];
    let m;
    while (found < MAX_PER_MESSAGE && (m = re.exec(text)) !== null) {
      for (let i = 1; i < m.length; i++) {
        if (m[i] !== undefined) { hits.push(i - 1); mask |= 1 << (i - 1); break; }
      }
      found++;
    }
    if (!found) return; // подавляющее большинство сообщений заканчивается здесь

    const st = ctx.state;
    st.w ??= {};
    st.u ??= {};
    for (const i of hits) st.w[WORDS[i][0]] = (st.w[WORDS[i][0]] ?? 0) + 1;

    const rec = st.u[ev.from.id] ?? ['', 0, 0, 0];
    const before = rec[1];
    rec[0] = String(ev.from.name).slice(0, 40);
    rec[1] += found;
    rec[2] |= mask;
    st.u[ev.from.id] = rec;
    pruneUsers(st.u, ev.from.id);

    if (!rec[3] && popcount(rec[2]) >= BINGO_DISTINCT) {
      rec[3] = 1;
      ctx.achieve(ev.from.id, 'corporate_bingo'); // бот сам объявит о новой ачивке
    }
    const lvl = Math.floor(rec[1] / LEVEL_STEP);
    if (lvl > Math.floor(before / LEVEL_STEP)) {
      const title = LEVELS[Math.min(lvl, LEVELS.length) - 1];
      ctx.reply(`🏅 ${esc(rec[0])} достиг(ла) уровня <b>«${title}»</b> — ${rec[1]} баззвордов! Давайте засинкаемся и отметим.`, { html: true });
    }
  },

  onCommand(ctx) {
    const u = ctx.state.u ?? {};
    const w = ctx.state.w ?? {};
    const users = Object.values(u).sort((a, b) => b[1] - a[1]).slice(0, 10);
    if (!users.length) {
      return ctx.reply('🗣 Пока в чате говорят по-человечески. Подозрительно. Ждём первый «созвон».');
    }
    const label = Object.fromEntries(WORDS.map(([k, l]) => [k, l]));
    const words = Object.entries(w).filter(([k]) => label[k]).sort((a, b) => b[1] - a[1]).slice(0, 5);
    const medals = ['🥇', '🥈', '🥉'];
    const top = users.map((r, i) => `${medals[i] ?? `${i + 1}.`} ${esc(r[0])} — <b>${r[1]}</b> (${popcount(r[2])} разных)`);
    const wl = words.map(([k, n]) => `«${label[k]}» × ${n}`);
    ctx.reply(
      `🗣 <b>Эффективные менеджеры чата</b>\n\n${top.join('\n')}\n\n📊 <b>Топ слов:</b>\n${wl.join('\n')}`,
      { html: true },
    );
  },
};

function popcount(x) {
  let n = 0;
  while (x) { n += x & 1; x >>>= 1; }
  return n;
}

// Не больше MAX_USERS человек: выкидываем самого «немногословного» (но не текущего).
function pruneUsers(u, keepId) {
  const ids = Object.keys(u);
  if (ids.length <= MAX_USERS) return;
  let worst = null;
  for (const id of ids) {
    if (id === String(keepId)) continue;
    if (worst === null || u[id][1] < u[worst][1]) worst = id;
  }
  delete u[worst];
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
