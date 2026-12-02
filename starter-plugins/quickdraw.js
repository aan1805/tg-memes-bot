// 🔫 Ковбойская дуэль на скорость: /quickdraw — кто первым нажмёт кнопку, получает 15 💰.
//
// Правила:
//   • в чате одновременно идёт не больше одного раунда;
//   • новый раунд — не раньше чем через 60 секунд после начала предыдущего;
//   • зачинщик не может выиграть свой же раунд (иначе это не дуэль, а кнопка «дай денег»);
//   • раунд, который никто не забрал за 10 минут, считается заброшенным — можно начать новый.
//
// Монеты: приз выдаётся из дневного бюджета плагина (200 на чат) через reward.
// Бюджет проверяем и при старте раунда, и при нажатии (его могли потратить между ними).
// Кулдаун 60 с + дневной бюджет = не «вечный двигатель»: максимум 13 призов в день на чат.

const PRIZE = 15;
const COOLDOWN_SEC = 60;
const STALE_SEC = 10 * 60;
const GUN_WINS = 5; // побед для ачивки fastest_gun
const MAX_USERS = 100; // сколько стрелков помним в статистике

/** @type {import('../kit/plugin').Plugin} */
const plugin = {
  name: 'quickdraw',
  description: 'Кто первый нажмёт кнопку — тот ковбой и забирает 15 💰',
  commands: {
    quickdraw: 'Начать раунд «кто быстрее»',
  },
  achievements: {
    fastest_gun: { title: 'Самый быстрый ствол', emoji: '🤠', description: `Выиграть ${GUN_WINS} раундов /quickdraw` },
  },

  onCommand(ctx) {
    const st = ctx.state;
    const now = ctx.event.date;
    const me = ctx.event.from;
    const round = st.round;

    if (round && !round.winner && now - round.at < STALE_SEC) {
      return ctx.reply('🔫 Раунд уже идёт — жми кнопку выше!', { replyTo: true });
    }
    if (round && now - round.at < COOLDOWN_SEC) {
      return ctx.reply(`🐴 Ковбои отдыхают. Новый раунд через ${COOLDOWN_SEC - (now - round.at)} с.`, { replyTo: true });
    }
    if (ctx.coins.budgetLeft < PRIZE) {
      return ctx.reply('🌵 У шерифа кончились деньги на призы. Приходите завтра!', { replyTo: true });
    }

    const id = (st.lastId ?? 0) + 1;
    st.lastId = id;
    st.round = { id, by: me.id, at: now, winner: null };
    ctx.reply(
      `🔫 Кто первый нажмёт — тот ковбой! Приз: ${PRIZE} 💰\n<i>(зачинщик — ${esc(me.name)} — стреляет мимо)</i>`,
      { html: true, buttons: [[{ text: '🔫 Пиф-паф!', data: `bang:${id}` }]] },
    );
  },

  onCallback(ctx) {
    const st = ctx.state;
    const me = ctx.event.from;
    const id = Number(String(ctx.event.data).split(':')[1]);
    const round = st.round;

    if (!round || round.id !== id || round.winner) {
      return ctx.answer('Опоздал! 🐌');
    }
    if (me.id === round.by) {
      return ctx.answer('Свою же пулю не обгонишь 🙂 Пусть стреляют другие.');
    }
    if (!ctx.coins.reward(me.id, PRIZE, 'победа в /quickdraw')) {
      // Бюджет успели потратить между стартом и нажатием — закрываем раунд.
      round.winner = -1;
      ctx.answer('Касса пуста — приз сегодня уже не выдать 😢', { alert: true });
      return ctx.edit('🌵 Раунд отменён: у шерифа кончились призовые. До завтра, ковбои!');
    }

    // Победа!
    round.winner = me.id;
    st.wins ??= {};
    const rec = st.wins[me.id] ?? [0, ''];
    rec[0] += 1;
    rec[1] = String(me.name).slice(0, 40);
    st.wins[me.id] = rec;
    if (rec[0] >= GUN_WINS) ctx.achieve(me.id, 'fastest_gun'); // повторная выдача безвредна
    pruneWins(st.wins, me.id);

    const secs = Math.max(0, ctx.event.date - round.at);
    ctx.answer(`Есть! +${PRIZE} 💰`);
    ctx.edit(
      `🤠 ${esc(me.name)} выхватил быстрее всех${secs ? ` (за ${secs} с)` : ''} и забирает ${PRIZE} 💰!\n` +
      `Побед на счету: ${rec[0]}`,
      { html: true },
    );
  },
};

// Держим не больше MAX_USERS стрелков: выбрасываем того, у кого меньше всего побед (кроме победителя).
function pruneWins(wins, keepId) {
  const ids = Object.keys(wins);
  if (ids.length <= MAX_USERS) return;
  let worst = null;
  for (const k of ids) {
    if (k === String(keepId)) continue;
    if (worst === null || wins[k][0] < wins[worst][0]) worst = k;
  }
  delete wins[worst];
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
