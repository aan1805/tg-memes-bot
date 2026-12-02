// Камень-ножницы-бумага на мемкоины.
//
//   /rps 10            — вызов на бой (ставка 10). Монеты вызывающего пока НЕ списываются.
//   [🪨][✂️][📄]        — второй игрок принимает и тайно выбирает (его ставка берётся залогом)
//   [🪨][✂️][📄]        — вызывающий тайно выбирает → бой, победитель забирает банк
//   [✖️ Отменить]       — вызывающий отменяет, пока никто не принял (монеты не трогались)
//   [↩️ Забрать ставку] — принявший забирает залог, если вызывающий не выбрал за 30 минут
//
// ── Экономика ────────────────────────────────────────────────────────────
// Списать можно только у того, кто нажал (event.from). Исход решается в момент,
// когда выбирает ВЫЗЫВАЮЩИЙ (он нажимает последним), поэтому:
//   • принявший платит заранее: charge(ставка) при принятии — залог;
//   • вызывающий платит в момент боя сам: transfer, если проиграл.
//   Исходы (event.from = вызывающий):
//     вызывающий проиграл → transfer(принявшему, ставка) + reward(принявшему, ставка) [возврат залога]
//     вызывающий выиграл  → reward(вызывающему, ставка)  [залог принявшего уходит победителю]
//     ничья               → переигровка: оба выбирают заново (принявший первым), монеты не двигаются
//   Каждый бой тратит ровно «ставку» бюджета. Поэтому budgetLeft проверяем при принятии и при бое.
//   Новые монеты не появляются: сколько ушло через charge, столько вернулось через reward.

const MIN_STAKE = 1;
const MAX_STAKE = 50;
const MAX_OPEN = 10;
const REFUND_AFTER = 30 * 60; // сек: через сколько принявший может забрать залог
const MOVES = { r: '🪨 Камень', s: '✂️ Ножницы', p: '📄 Бумага' };
const BEATS = { r: 's', s: 'p', p: 'r' };

/** @type {import('./plugin').Plugin} */
const plugin = {
  name: 'rps_bet',
  description: 'Камень-ножницы-бумага на мемкоины: /rps ставка',
  commands: { rps: 'Вызов на КНБ: /rps ставка' },
  achievements: {
    rps_streak3: { title: 'Читер? Нет, гений', emoji: '✂️', description: 'Выиграть КНБ 3 раза подряд' },
  },

  onCommand(ctx) {
    const { from } = ctx.event;
    const stake = Number(ctx.event.argv[0]);
    if (!Number.isInteger(stake) || stake < MIN_STAKE || stake > MAX_STAKE) {
      ctx.reply(`Укажи ставку от ${MIN_STAKE} до ${MAX_STAKE}: /rps 10\nУ тебя ${ctx.coins.balance} 💰`, { replyTo: true });
      return;
    }
    if (ctx.coins.balance < stake) {
      ctx.reply(`Не хватает монет: у тебя ${ctx.coins.balance} 💰, ставка ${stake}.`, { replyTo: true });
      return;
    }
    ctx.state.games ??= {};
    const open = Object.values(ctx.state.games);
    if (open.some((g) => g.by === from.id)) {
      ctx.reply('У тебя уже есть незаконченный бой — доиграй или отмени.', { replyTo: true });
      return;
    }
    if (open.length >= MAX_OPEN) {
      ctx.reply('Слишком много открытых боёв в чате. Доиграйте старые.', { replyTo: true });
      return;
    }
    if (ctx.coins.budgetLeft < stake) {
      ctx.reply(`Банк игр на сегодня почти пуст (осталось ${ctx.coins.budgetLeft} 💰). Ставка поменьше или завтра.`, { replyTo: true });
      return;
    }
    const id = String((ctx.state.lastId ?? 0) + 1);
    ctx.state.lastId = Number(id);
    // phase: open → wait_by (принявший выбрал, ждём вызывающего)
    ctx.state.games[id] = { by: from.id, byName: from.name, stake, phase: 'open', round: 1 };
    ctx.reply(render(ctx.state.games[id]), { html: true, buttons: buttons(id, ctx.state.games[id]) });
  },

  onCallback(ctx) {
    const [action, id, move] = ctx.event.data.split(':');
    const g = ctx.state.games?.[id];
    const me = ctx.event.from;
    if (!g) return ctx.answer('Этот бой уже закончился');

    if (action === 'cancel') {
      if (me.id !== g.by) return ctx.answer('Отменить может только тот, кто вызвал', { alert: true });
      if (g.phase !== 'open') return ctx.answer('Соперник уже сделал ход — отменить нельзя. Выбирай!', { alert: true });
      delete ctx.state.games[id];
      ctx.edit(`✖️ ${mention(g.by, g.byName)} отменил(а) вызов на КНБ.`, { html: true });
      return;
    }

    if (action === 'refund') {
      if (me.id !== g.opp) return ctx.answer('Забрать залог может только принявший бой', { alert: true });
      if (g.phase === 'open') return ctx.answer('Залога ещё нет', { alert: true });
      // после ничьей (redo_opp) — можно выйти сразу; иначе ждём, вдруг соперник выберет
      const left = g.phase === 'redo_opp' ? 0 : g.acceptedAt + REFUND_AFTER - ctx.event.date;
      if (left > 0) return ctx.answer(`Подожди ещё ${Math.ceil(left / 60)} мин — вдруг соперник выберет`, { alert: true });
      if (!ctx.coins.reward(me.id, g.stake, 'возврат залога КНБ')) {
        return ctx.answer('Бюджет плагина на сегодня исчерпан — забрать можно будет завтра', { alert: true });
      }
      delete ctx.state.games[id];
      ctx.edit(`↩️ ${mention(g.by, g.byName)} не сделал(а) ход. ${mention(me.id, me.name)} забрал(а) залог ${g.stake} 💰.`, { html: true });
      return;
    }

    if (action !== 'm' || !MOVES[move]) return;

    // ── Ход принявшего (первое принятие или переигровка после ничьей) ──
    if (g.phase === 'open' || g.phase === 'redo_opp') {
      if (me.id === g.by) return ctx.answer('Сначала соперник примет вызов и выберет, потом ты 🙂', { alert: true });
      if (g.phase === 'redo_opp' && me.id !== g.opp) return ctx.answer('Это чужой бой', { alert: true });
      if (g.phase === 'open') {
        if (ctx.coins.balance < g.stake) {
          return ctx.answer(`Не хватает монет: у тебя ${ctx.coins.balance} 💰, ставка ${g.stake}`, { alert: true });
        }
        if (ctx.coins.budgetLeft < g.stake) {
          return ctx.answer('Банк игр на сегодня пуст — приходи завтра, вызов останется открытым', { alert: true });
        }
        if (!ctx.coins.charge(g.stake, 'залог в КНБ')) {
          return ctx.answer('Не получилось взять ставку, попробуй ещё раз', { alert: true });
        }
        g.opp = me.id;
        g.oppName = me.name;
        g.acceptedAt = ctx.event.date;
      }
      g.oppMove = move;
      g.phase = 'wait_by';
      ctx.answer(`Ты выбрал(а) ${MOVES[move]} 🤫`);
      ctx.edit(render(g), { html: true, buttons: buttons(id, g) });
      return;
    }

    // ── Ход вызывающего: бой ──
    if (g.phase === 'wait_by') {
      if (me.id !== g.by) {
        return ctx.answer(me.id === g.opp ? 'Ты уже выбрал(а), ждём соперника' : 'Это чужой бой', { alert: true });
      }
      const a = move;           // вызывающий
      const b = g.oppMove;      // принявший
      if (a === b) {
        g.round += 1;
        g.phase = 'redo_opp';
        delete g.oppMove;
        ctx.answer('Ничья! Переигровка');
        ctx.edit(`🤝 Ничья: оба выбрали ${MOVES[a]}.\n\n` + render(g), { html: true, buttons: buttons(id, g) });
        return;
      }
      const byWins = BEATS[a] === b;
      // Проверки ДО операций.
      if (ctx.coins.balance < g.stake) {
        // Проверяем ВСЕГДА, а не только при проигрыше — иначе ответ «не хватает» выдал бы, что ход проигрышный.
        // Заплатить нечем — ход не принимаем (соперник заберёт залог по кнопке).
        return ctx.answer(`Не хватает монет на ставку: у тебя ${ctx.coins.balance} 💰`, { alert: true });
      }
      if (ctx.coins.budgetLeft < g.stake) {
        return ctx.answer('Бюджет плагина на сегодня исчерпан — доиграть можно завтра', { alert: true });
      }
      let ok;
      if (byWins) {
        ok = ctx.coins.reward(g.by, g.stake, 'победа в КНБ');
      } else {
        ok = ctx.coins.transfer(g.opp, g.stake, 'проигрыш в КНБ')
          && ctx.coins.reward(g.opp, g.stake, 'возврат залога победителю КНБ');
      }
      if (!ok) return ctx.answer('Не получилось провести ставку, попробуй ещё раз', { alert: true });

      const winnerId = byWins ? g.by : g.opp;
      const loserId = byWins ? g.opp : g.by;
      const winnerName = byWins ? g.byName : g.oppName;
      ctx.state.streaks ??= {};
      const streak = (ctx.state.streaks[winnerId] ?? 0) + 1;
      ctx.state.streaks[winnerId] = streak;
      delete ctx.state.streaks[loserId];
      if (streak >= 3) ctx.achieve(winnerId, 'rps_streak3');
      // не даём streaks расти бесконечно
      const keys = Object.keys(ctx.state.streaks);
      if (keys.length > 200) delete ctx.state.streaks[keys[0]];

      delete ctx.state.games[id];
      ctx.edit(
        `✊ КНБ на ${g.stake} 💰\n` +
        `${mention(g.by, g.byName)}: ${MOVES[a]}\n` +
        `${mention(g.opp, g.oppName)}: ${MOVES[b]}\n\n` +
        `🏆 Победа: ${mention(winnerId, winnerName)} (+${g.stake} 💰)` +
        (streak >= 2 ? `\n🔥 Серия побед: ${streak}` : ''),
        { html: true },
      );
    }
  },
};

function render(g) {
  const head = `✊✌️✋ ${mention(g.by, g.byName)} вызывает на КНБ! Ставка: <b>${g.stake}</b> 💰`;
  if (g.phase === 'open') return `${head}\nПринимай — выбери ход (тайно). Твоя ставка берётся залогом.`;
  if (g.phase === 'redo_opp') return `${head}\nРаунд ${g.round}. Сначала ходит ${mention(g.opp, g.oppName)} (тайно).`;
  return `${head}\n${mention(g.opp, g.oppName)} принял(а) вызов и выбрал(а) 🤫\nТеперь ход ${mention(g.by, g.byName)} (тайно).`;
}

function buttons(id, g) {
  const moves = Object.entries(MOVES).map(([k, t]) => ({ text: t, data: `m:${id}:${k}` }));
  if (g.phase === 'open') return [moves, [{ text: '✖️ Отменить', data: `cancel:${id}` }]];
  if (g.phase === 'wait_by') return [moves, [{ text: '↩️ Забрать ставку', data: `refund:${id}` }]];
  return [moves, [{ text: '↩️ Выйти и забрать ставку', data: `refund:${id}` }]];
}

function mention(id, name) {
  return `<a href="tg://user?id=${id}">${escape(name)}</a>`;
}

function escape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
