// 🎰 Слоты: /slots <ставка> — однорукий бандит на мемкоины.
//
// ── Математика (house edge) ──────────────────────────────────────────────
// Три независимых барабана, на каждом 6 равновероятных символов → 6³ = 216 исходов.
//   • три одинаковых 7️⃣7️⃣7️⃣ ............ 1 исход   — множитель ×10
//   • три одинаковых (кроме 7️⃣) ......... 5 исходов  — ×4
//   • ровно два одинаковых ............. 3 пары позиций × 6 символов × 5 «третьих» = 90 — ×2
//   • все разные ........................ 6·5·4 = 120 исходов — ×0
// Проверка: 1 + 5 + 90 + 120 = 216.
// Ожидаемый возврат (RTP) = (1·10 + 5·4 + 90·2) / 216 = 210 / 216 ≈ 0.972 ставки.
// То есть в среднем игрок теряет ≈2.8% ставки за спин — казино всегда в плюсе, но не жадное.
// (С «×5 за тройку» вышло бы 215/216 — преимущество казино всего 0.46%, слишком щедро.)
//
// ── Монеты: почему расчёт «неттом» ───────────────────────────────────────
// Исход спина известен в том же вызове, где игрок нажал команду. Поэтому не нужно
// брать ставку целиком и потом выдавать выигрыш целиком:
//   • проигрыш → charge(ставка)                      (монеты сгорают)
//   • выигрыш ×M → reward(игроку, (M − 1) × ставка)  (из бюджета плагина, ставку не трогаем)
// Для игрока это ровно то же самое (выигрыш ×2 = +ставка чистыми), а дневной бюджет
// (200 на чат) тратится только на чистый выигрыш — казино работает дольше.
// Бюджет проверяем ДО спина: если касса не покроет максимальный выигрыш (×10 → 9 × ставка),
// крутить не даём. Поэтому при полном бюджете 200 реальная максимальная ставка — 22.

const MIN_STAKE = 1;
const MAX_STAKE = 50;
const DEFAULT_STAKE = 10;
const REELS = ['🍒', '🍋', '🍉', '🔔', '⭐', '7️⃣'];
const SEVEN = '7️⃣';
const MAX_MULT = 10; // максимальный множитель — для проверки бюджета
const MAX_REMEMBERED = 200; // сколько id храним для ачивки first_spin

/** @type {import('../kit/plugin').Plugin} */
const plugin = {
  name: 'slots',
  description: 'Слот-машина на мемкоины: 🍒🍋🍉🔔⭐7️⃣. Три в ряд ×4, джекпот 777 ×10.',
  commands: {
    slots: 'Крутить слоты: /slots ставка (1–50, по умолчанию 10)',
  },
  achievements: {
    first_spin: { title: 'Новичок казино', emoji: '🎰', description: 'Впервые крутануть слоты' },
    jackpot: { title: 'Джекпот!', emoji: '7️⃣', description: 'Выбить 7️⃣7️⃣7️⃣ в слотах' },
  },

  onCommand(ctx) {
    const me = ctx.event.from;
    const arg = ctx.event.argv[0];
    const stake = arg === undefined ? DEFAULT_STAKE : Number(arg);
    if (!Number.isInteger(stake) || stake < MIN_STAKE || stake > MAX_STAKE) {
      return ctx.reply(`🎰 Ставка — целое от ${MIN_STAKE} до ${MAX_STAKE}: /slots 10\nУ тебя ${ctx.coins.balance} 💰`, { replyTo: true });
    }

    // 1. Проверки ДО любых операций с монетами.
    const maxWin = (MAX_MULT - 1) * stake;
    if (ctx.coins.budgetLeft < maxWin) {
      const canStake = Math.floor(ctx.coins.budgetLeft / (MAX_MULT - 1));
      return ctx.reply(canStake >= MIN_STAKE
        ? `🎰 Касса сейчас не потянет джекпот на такую ставку. Максимум сегодня: /slots ${Math.min(canStake, MAX_STAKE)}`
        : '🎰 Казино на сегодня закрыто, касса пуста. Приходите завтра!', { replyTo: true });
    }
    if (ctx.coins.balance < stake) {
      return ctx.reply(`🎰 Не хватает монет: у тебя ${ctx.coins.balance} 💰, ставка ${stake}.`, { replyTo: true });
    }

    // 2. Крутим.
    const r = [spin(), spin(), spin()];
    const mult = payout(r);

    // 3. Монеты (всегда смотрим, что вернула операция).
    let ok;
    if (mult === 0) ok = ctx.coins.charge(stake, 'слоты: проигрыш');
    else ok = ctx.coins.reward(me.id, (mult - 1) * stake, `слоты: выигрыш ×${mult}`);
    if (!ok) {
      return ctx.reply('🎰 Автомат заклинило, монеты не прошли. Попробуй ещё раз.', { replyTo: true });
    }

    // 4. Ачивки и статистика.
    const st = ctx.state;
    st.spins = (st.spins ?? 0) + 1;
    st.seen ??= [];
    if (!st.seen.includes(me.id)) {
      ctx.achieve(me.id, 'first_spin');
      st.seen.push(me.id);
      if (st.seen.length > MAX_REMEMBERED) st.seen.shift();
    }
    if (mult === MAX_MULT) ctx.achieve(me.id, 'jackpot');
    const win = mult * stake;
    let record = false;
    if (mult > 0 && win > (st.best?.win ?? 0)) {
      st.best = { win, name: String(me.name).slice(0, 40) };
      record = true;
    }

    // 5. Ответ.
    const line = `[ ${r.join(' | ')} ]`;
    let msg;
    if (mult === MAX_MULT) msg = `💥 ДЖЕКПОТ! ${esc(me.name)} забирает <b>${win}</b> 💰 (+${win - stake} чистыми)`;
    else if (mult === 4) msg = `🔥 Три в ряд! Выигрыш <b>${win}</b> 💰 (+${win - stake})`;
    else if (mult === 2) msg = `✨ Пара! Выигрыш <b>${win}</b> 💰 (+${win - stake})`;
    else msg = pick(LOSE) + ` (−${stake} 💰)`;
    if (record) msg += '\n🏆 Новый рекорд чата!';
    const best = st.best ? ` · рекорд: ${st.best.win} 💰 (${esc(st.best.name)})` : '';
    ctx.reply(`🎰 ${line}\n${msg}\n\n<i>Спинов в чате: ${st.spins}${best}</i>`, { html: true, replyTo: true });
  },
};

const LOSE = [
  '😶 Мимо. Казино благодарит за донат',
  '📉 Не зашло. Запишем в техдолг',
  '🙈 Пусто. Зато опыт бесценен',
  '🧾 Ставка ушла на оплату серверов',
  '🤖 Даже AI-агент не предсказал бы такой провал',
];

function spin() {
  return REELS[Math.floor(Math.random() * REELS.length)];
}

// Множитель выигрыша (0 — проигрыш). Расчёт вероятностей — в шапке файла.
function payout([a, b, c]) {
  if (a === b && b === c) return a === SEVEN ? MAX_MULT : 4;
  if (a === b || b === c || a === c) return 2;
  return 0;
}

function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
