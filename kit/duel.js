// Пример плагина с мемкоинами: дуэль на кубиках со ставкой.
//
//   /duel 10        — вызов на дуэль со ставкой 10 (монеты вызывающего уходят «в банк»)
//   [⚔️ Принять]    — любой другой принимает: оба бросают кубик, победитель забирает ставку
//   [✖️ Отменить]   — вызывающий забирает ставку назад (пока никто не принял)
//
// Проверка локально (Git Bash — используй --cmd вместо "/duel"):
//   node run.mjs duel.js --reset --cmd "duel 10"
//   node run.mjs duel.js --callback "acc:1" --from 2
//
// ── Экономика: почему так ────────────────────────────────────────────────
// Плагин может списать монеты ТОЛЬКО у того, кто сейчас нажал/написал (event.from):
// charge и transfer работают от его имени. Раздать монеты кому угодно можно лишь
// через reward — из дневного бюджета плагина (200 в день на чат).
//
// В дуэли участвуют двое, а событие от каждого приходит отдельно:
//   1. /duel 10 — пишет вызывающий. Берём его ставку: charge(10). Это «залог»:
//      иначе, если он проиграет, забрать у него монеты будет уже нельзя —
//      в момент броска кнопку жмёт другой человек.
//   2. «Принять» — жмёт соперник. Только сейчас бросаем кубики.
//      • Проиграл соперник → он сам платит: transfer(вызывающему, 10).
//        Плюс возвращаем вызывающему залог: reward(вызывающему, 10).
//      • Проиграл вызывающий → его залог уже списан, отдаём его победителю:
//        reward(сопернику, 10).
//   Итог всегда честный: победитель +ставка, проигравший −ставка.
//   С соперника не берём залог через charge: он платит transfer'ом в том же вызове,
//   где решается исход, — так бюджет тратится на 1 ставку за дуэль, а не на 2
//   (вариант «charge с обоих + reward победителю 2×ставку» съел бы вдвое больше).
//   Новые монеты в экономике не появляются: сколько списали charge — столько выдали reward.
//
// Подводные камни, которые учтены:
//   • Бюджет может кончиться между вызовом и принятием (другие дуэли). Тогда принять
//     нельзя до завтра, но залог не пропадает: дуэль остаётся открытой.
//   • Залог возвращается только через reward, поэтому открытые дуэли НЕ удаляем
//     молча при чистке — ограничиваем их число и не даём создавать новые.
//   • Проверяем баланс и бюджет ДО операций и смотрим, что вернули charge/reward/transfer.
//   • Платформа применяет всё или ничего: если монеты не прошли, state тоже не
//     сохранится — дуэль останется открытой, повторное нажатие безопасно.

const MIN_STAKE = 1;
const MAX_STAKE = 50; // бюджет 200/день → минимум 4 дуэли в день на чат
const MAX_OPEN = 10; // открытых дуэлей в чате
const MAX_OPEN_PER_USER = 1;

/** @type {import('./plugin').Plugin} */
const plugin = {
  name: 'dice_duel',
  description: 'Дуэль на кубиках со ставкой в мемкоинах',
  commands: {
    duel: 'Вызов на дуэль: /duel ставка',
  },
  achievements: {
    first_win: { title: 'Первая кровь', emoji: '🎲', description: 'Выиграть дуэль на кубиках' },
    high_roller: { title: 'Хайроллер', emoji: '💎', description: `Выиграть дуэль на максимальную ставку (${MAX_STAKE})` },
  },

  onCommand(ctx) {
    const { from } = ctx.event;
    const stake = Number(ctx.event.argv[0]);
    if (!Number.isInteger(stake) || stake < MIN_STAKE || stake > MAX_STAKE) {
      ctx.reply(`Укажи ставку от ${MIN_STAKE} до ${MAX_STAKE}: /duel 10\nУ тебя ${ctx.coins.balance} 💰`, { replyTo: true });
      return;
    }

    ctx.state.duels ??= {};
    const open = Object.values(ctx.state.duels);
    if (open.filter((d) => d.by === from.id).length >= MAX_OPEN_PER_USER) {
      ctx.reply('У тебя уже есть открытый вызов — дождись соперника или отмени его.', { replyTo: true });
      return;
    }
    if (open.length >= MAX_OPEN) {
      ctx.reply('Слишком много открытых дуэлей. Примите или отмените старые.', { replyTo: true });
      return;
    }
    // Выигрыш выплачивается из бюджета плагина — проверим заранее, чтобы не создавать
    // дуэль, которую сегодня всё равно нельзя будет сыграть.
    if (ctx.coins.budgetLeft < stake) {
      ctx.reply(`Банк дуэлей на сегодня почти пуст (осталось ${ctx.coins.budgetLeft} 💰). Ставка поменьше или завтра.`, { replyTo: true });
      return;
    }
    // Залог вызывающего. Всегда проверяй, что вернул charge.
    if (!ctx.coins.charge(stake, 'ставка в дуэли')) {
      ctx.reply(`Не хватает монет: у тебя ${ctx.coins.balance} 💰, ставка ${stake}.`, { replyTo: true });
      return;
    }

    const id = String((ctx.state.lastId ?? 0) + 1);
    ctx.state.lastId = Number(id);
    ctx.state.duels[id] = { by: from.id, name: from.name, stake };

    ctx.reply(
      `⚔️ ${mention(from.id, from.name)} вызывает на дуэль!\nСтавка: <b>${stake}</b> 💰 — победитель забирает.`,
      { html: true, buttons: [[{ text: '⚔️ Принять', data: `acc:${id}` }, { text: '✖️ Отменить', data: `cancel:${id}` }]] },
    );
  },

  onCallback(ctx) {
    const [action, id] = ctx.event.data.split(':');
    const duel = ctx.state.duels?.[id];
    const me = ctx.event.from;
    if (!duel) {
      ctx.answer('Эта дуэль уже закончилась');
      return;
    }

    if (action === 'cancel') {
      if (me.id !== duel.by) {
        ctx.answer('Отменить может только тот, кто вызвал', { alert: true });
        return;
      }
      // Вернуть залог можно только из бюджета — если он кончился, дуэль ждёт до завтра.
      if (!ctx.coins.reward(me.id, duel.stake, 'возврат ставки')) {
        ctx.answer('Бюджет плагина на сегодня исчерпан — отменить можно будет завтра', { alert: true });
        return;
      }
      delete ctx.state.duels[id];
      ctx.edit(`✖️ ${mention(me.id, me.name)} отменил(а) дуэль, ставка ${duel.stake} 💰 возвращена.`, { html: true });
      return;
    }

    if (action !== 'acc') return;
    if (me.id === duel.by) {
      ctx.answer('Нельзя драться с самим собой 🙂');
      return;
    }
    // Все проверки — ДО операций с монетами, чтобы не оказаться «на полпути».
    if (ctx.coins.balance < duel.stake) {
      ctx.answer(`Не хватает монет: у тебя ${ctx.coins.balance} 💰, ставка ${duel.stake}`, { alert: true });
      return;
    }
    if (ctx.coins.budgetLeft < duel.stake) {
      ctx.answer('Банк дуэлей на сегодня пуст — приходи завтра, вызов останется открытым', { alert: true });
      return;
    }

    let a, b;
    do {
      a = roll();
      b = roll();
    } while (a === b); // ничья — перебрасываем

    const challengerWins = a > b;
    const winnerId = challengerWins ? duel.by : me.id;
    const winnerName = challengerWins ? duel.name : me.name;
    let ok;
    if (challengerWins) {
      // Соперник проиграл: платит сам (он нажал кнопку = согласие) + возвращаем залог.
      ok = ctx.coins.transfer(duel.by, duel.stake, 'проигрыш в дуэли')
        && ctx.coins.reward(duel.by, duel.stake, 'возврат ставки победителю');
    } else {
      // Вызывающий проиграл: его залог уже списан — выдаём победителю.
      ok = ctx.coins.reward(me.id, duel.stake, 'победа в дуэли');
    }
    if (!ok) {
      // Сюда не должны попасть благодаря проверкам выше, но возвращаемое значение
      // проверяем всегда. Дуэль остаётся открытой.
      ctx.answer('Не получилось провести ставку, попробуй ещё раз', { alert: true });
      return;
    }

    ctx.achieve(winnerId, 'first_win'); // повторная выдача безвредна
    if (duel.stake === MAX_STAKE) ctx.achieve(winnerId, 'high_roller');

    delete ctx.state.duels[id];
    ctx.edit(
      `⚔️ Дуэль на ${duel.stake} 💰\n` +
      `${mention(duel.by, duel.name)}: 🎲 ${a}\n` +
      `${mention(me.id, me.name)}: 🎲 ${b}\n\n` +
      `🏆 Победа: ${mention(winnerId, winnerName)} (+${duel.stake} 💰)`,
      { html: true },
    );
  },
};

function roll() {
  return 1 + Math.floor(Math.random() * 6);
}

function mention(id, name) {
  return `<a href="tg://user?id=${id}">${escape(name)}</a>`;
}

function escape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
