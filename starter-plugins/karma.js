// 🙏 Карма: ответь на сообщение коллеги «спасибо» / «спс» / «+1» / «👍» — и ему +1 к карме.
//
//   /karma — топ-10 и твоя карма.
//
// Плагин слушает все сообщения (listen: true), поэтому onMessage сделан максимально дешёвым:
// сначала самая дешёвая проверка (это ответ?), потом одна регулярка, и только затем state.
// В чат пишет только на «круглых» значениях кармы (10, 25, 50, 100) — остальное молча.
//
// Приватность: храним только id, имена и счётчики. Тексты сообщений не сохраняются.
//
// state: {
//   k:  { [userId]: [карма, имя] },
//   cd: { "кто>кому": unix-время последнего спасибо }   — кулдаун 1 час, старые чистим
// }

const COOLDOWN_SEC = 3600;
const MILESTONES = [10, 25, 50, 100, 250, 500];
const BELOVED_AT = 25;
const MAX_USERS = 200;
const MAX_COOLDOWNS = 300;

// Благодарность — всё сообщение или его начало: «спасибо!», «спс, выручил», «+1», «👍».
// После слова не должно идти буквы/цифры, чтобы «спсб…»/«+7 999…» не считались.
// «спасибо», «спасибоооо», «спасибки», «пасиб» — всё считается; «благодаря» — нет (это не спасибо).
const THANKS_RE = /^(?:с?пасиб[а-яё]*|спс|благодарю|благодарочка|респект|respect|thanks|thx|\+1|\+|👍)(?![\p{L}\p{N}])/iu;

/** @type {import('../kit/plugin').Plugin} */
const plugin = {
  name: 'karma',
  description: 'Карма за помощь: ответь коллеге «спасибо», «+1» или 👍 — ему +1. Топ — /karma',
  commands: {
    karma: 'Топ кармы и твоя карма',
  },
  listen: true,
  achievements: {
    beloved: { title: 'Всеобщий любимец', emoji: '💖', description: `Набрать ${BELOVED_AT} кармы` },
  },

  onMessage(ctx) {
    const ev = ctx.event;
    const to = ev.replyTo?.from;
    if (!to || to.isBot || ev.from.isBot || to.id === ev.from.id) return;
    if (!THANKS_RE.test((ev.text || '').trimStart())) return;

    const st = ctx.state;
    st.cd ??= {};
    const key = `${ev.from.id}>${to.id}`;
    const now = ev.date;
    if (now - (st.cd[key] ?? 0) < COOLDOWN_SEC) return; // уже благодарил недавно — молча
    st.cd[key] = now;
    pruneCooldowns(st.cd, now);

    st.k ??= {};
    const rec = st.k[to.id] ?? [0, ''];
    rec[0] += 1;
    rec[1] = String(to.name).slice(0, 40);
    st.k[to.id] = rec;
    pruneUsers(st.k, to.id);

    if (rec[0] >= BELOVED_AT) ctx.achieve(to.id, 'beloved');
    if (MILESTONES.includes(rec[0])) {
      ctx.reply(`🙏 У ${esc(rec[1])} уже <b>${rec[0]}</b> кармы! Коллеги ценят 💖`, { html: true });
    }
  },

  onCommand(ctx) {
    const k = ctx.state.k ?? {};
    const me = ctx.event.from;
    const top = Object.entries(k).sort((a, b) => b[1][0] - a[1][0]).slice(0, 10);
    if (!top.length) {
      return ctx.reply('🙏 Кармы пока ни у кого нет. Ответь коллеге «спасибо» на полезное сообщение — и понеслось!');
    }
    const medals = ['🥇', '🥈', '🥉'];
    const lines = top.map(([, [n, name]], i) => `${medals[i] ?? `${i + 1}.`} ${esc(name)} — <b>${n}</b>`);
    const mine = k[me.id]?.[0] ?? 0;
    ctx.reply(`🙏 <b>Карма чата</b>\n\n${lines.join('\n')}\n\nТвоя карма: <b>${mine}</b>`, { html: true, replyTo: true });
  },
};

// Удаляем кулдауны старше часа (они уже ничего не блокируют) и держим общий лимит.
function pruneCooldowns(cd, now) {
  const keys = Object.keys(cd);
  if (keys.length < 50) return; // чистим не на каждом событии — экономим вычисления
  for (const key of keys) if (now - cd[key] >= COOLDOWN_SEC) delete cd[key];
  const left = Object.keys(cd);
  for (let i = 0; i < left.length - MAX_COOLDOWNS; i++) delete cd[left[i]];
}

// Не больше MAX_USERS человек: выкидываем того, у кого меньше всего кармы (но не текущего).
function pruneUsers(k, keepId) {
  const ids = Object.keys(k);
  if (ids.length <= MAX_USERS) return;
  let worst = null;
  for (const id of ids) {
    if (id === String(keepId)) continue;
    if (worst === null || k[id][0] < k[worst][0]) worst = id;
  }
  delete k[worst];
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
