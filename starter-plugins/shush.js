// /shush 3 — ответом на сообщение: заплати и заставь коллегу помолчать 1–5 минут.
// Опасное разрешение 'mute': выкатить можно только после одобрения админом,
// а боту в чате нужны права админа «Блокировка участников».
//
// Цена: 50 + 20 за минуту (1 мин — 70 💰, 5 мин — 150 💰). Монеты сгорают.
// Всё остальное (нельзя админов, себя, ботов; кулдаун цели 1 час; ≤ 10 минут; объявление
// «🔇 … молчит N мин») делает ядро — плагину достаточно попросить ctx.mod.mute().
//
//   node run.mjs shush.js --reset --cmd "shush 3" --reply-to 2
//   node run.mjs shush.js --cmd "shush" --from-menu
//   node run.mjs shush.js --cmd "shush 9" --reply-to 2

const BASE_PRICE = 50;   // ядро требует charge ≥ 50 в том же вызове
const PER_MINUTE = 20;
const MAX_MINUTES = 5;

const REASONS = [
  'в библиотеке так не шумят',
  'дайте человеку подумать о вечном',
  'режим «не беспокоить» включён за деньги',
  'минута тишины в честь пятничного деплоя',
  'созвон окончен, а он всё говорит',
  'тишина — лучший код-ревью',
];

const LINES = [
  '🤫 {from} купил(а) {min} мин тишины для {to}. Наслаждаемся.',
  '🔕 {to}, тебя поставили на беззвучный. Спонсор — {from}.',
  '🧘 {from} оплатил(а) {to} {min} мин медитации. Без возражений.',
  '📵 {to} временно в авиарежиме. Билет купил(а) {from}.',
];

const usage = () => 'Ответь на сообщение коллеги: /shush 1–5 (минуты). ' +
  `Цена — ${BASE_PRICE} + ${PER_MINUTE} за минуту.`;

/** @type {import('./plugin').Plugin} */
const plugin = {
  name: 'shush',
  description: 'Купить коллеге пару минут тишины: /shush 3 ответом на сообщение',
  commands: { shush: `Тссс! Ответом на сообщение: /shush 1–${MAX_MINUTES} (мин), ${BASE_PRICE} + ${PER_MINUTE}/мин` },
  permissions: ['mute'],

  onCommand(ctx) {
    const e = ctx.event;
    const to = e.replyTo?.from;
    const min = e.argv.length ? Number(e.argv[0]) : 1;
    if (!to || !Number.isInteger(min) || min < 1 || min > MAX_MINUTES) {
      ctx.reply(usage(), { replyTo: true });
      return;
    }
    if (to.isBot) return ctx.reply('🤖 Ботов не заткнуть — они и так молчат, пока их не спросят.', { replyTo: true });
    if (to.id === e.from.id) return ctx.reply('Себя? Просто помолчи 🙂', { replyTo: true });

    const price = BASE_PRICE + PER_MINUTE * min;
    // 1) сначала проверяем деньги, 2) просим мут, 3) списываем — charge уже точно пройдёт
    if (ctx.coins.balance < price) {
      return ctx.reply(`💸 ${min} мин тишины стоят ${price} 💰, у тебя ${ctx.coins.balance}.`, { replyTo: true });
    }
    const reason = REASONS[Math.floor(Math.random() * REASONS.length)];
    if (!ctx.mod.mute(to.id, min, reason)) {
      return ctx.reply('🙅 Сейчас не выйдет — тишину продавать нельзя.', { replyTo: true });
    }
    ctx.coins.charge(price, `тишина для ${to.name}`.slice(0, 100));

    ctx.state.sold = (ctx.state.sold ?? 0) + 1;
    const line = LINES[ctx.state.sold % LINES.length];
    ctx.reply(line.replace('{from}', e.from.name).replace('{to}', to.name).replace('{min}', String(min)));
  },
};
