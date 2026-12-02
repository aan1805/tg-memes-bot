// Доступ к D1. Только SQL с параметрами — никакой конкатенации пользовательских данных.

import {
  START_BALANCE, DAILY_BONUS, PLUGIN_DAILY_BUDGET, REASON_START, REASON_BONUS,
} from './economy.js';

/** Источник строки журнала 'core' | 'admin' | 'plugin' (у старых строк без actor — по plugin_id). */
const ACTOR_SQL = "COALESCE(l.actor, CASE WHEN l.plugin_id IS NULL THEN 'core' ELSE 'plugin' END)";

/** Начисления плагина, которые ещё можно откатить (для clawback; параметры: pluginId, since, maxId). */
const REVERSIBLE = "plugin_id = ? AND op = 'reward' AND reversed_at IS NULL AND created_at >= ? AND id <= ?";

const now = () => Math.floor(Date.now() / 1000);

export function createDb(d1) {
  const one = (sql, ...p) => d1.prepare(sql).bind(...p).first();
  const all = async (sql, ...p) => (await d1.prepare(sql).bind(...p).all()).results;
  const run = (sql, ...p) => d1.prepare(sql).bind(...p).run();

  const setStateStmt = (pluginId, chatId, data) => d1.prepare(`
      INSERT INTO plugin_state (plugin_id, chat_id, data, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (plugin_id, chat_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`)
    .bind(pluginId, chatId, JSON.stringify(data), now());

  const getWallet = (userId) => one('SELECT * FROM wallets WHERE user_id = ?', userId);

  /** Кошелёк + строка журнала «Стартовый капитал» — атомарно и только если кошелька ещё нет. */
  const createWalletStmts = (userId, name, t) => [
    // журнал пишем ПЕРВЫМ: условие NOT EXISTS видит состояние до вставки кошелька
    d1.prepare(`INSERT INTO coin_ledger (user_id, delta, balance_after, plugin_id, chat_id, reason, created_at, actor, op)
                SELECT ?, ?, ?, NULL, NULL, ?, ?, 'core', 'start' WHERE NOT EXISTS (SELECT 1 FROM wallets WHERE user_id = ?)`)
      .bind(userId, START_BALANCE, START_BALANCE, REASON_START, t, userId),
    d1.prepare('INSERT OR IGNORE INTO wallets (user_id, name, balance, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
      .bind(userId, name, START_BALANCE, t, t),
  ];

  async function ensureWallet(userId, name = null) {
    const w = await getWallet(userId);
    if (w && (name === null || w.name === name)) return w;
    const t = now();
    if (w) {
      await run('UPDATE wallets SET name = ?, updated_at = ? WHERE user_id = ?', name, t, userId);
      return { ...w, name };
    }
    await d1.batch(createWalletStmts(userId, name, t));
    return getWallet(userId);
  }

  return {
    // ---------- плагины ----------
    getPluginByName: (name) => one('SELECT * FROM plugins WHERE name = ?', name),
    getPlugin: (id) => one('SELECT * FROM plugins WHERE id = ?', id),
    listPlugins: () => all('SELECT * FROM plugins ORDER BY name'),
    listOwnPlugins: (ownerId) => all('SELECT * FROM plugins WHERE owner_id = ? ORDER BY name', ownerId),

    async getVersion(pluginId, version) {
      const row = await one('SELECT * FROM plugin_versions WHERE plugin_id = ? AND version = ?', pluginId, version);
      return row ? { ...row, manifest: JSON.parse(row.manifest) } : null;
    },

    /** Все опубликованные и включённые плагины с манифестами (без кода). */
    async listLive() {
      const rows = await all(`
        SELECT p.*, v.manifest FROM plugins p
        JOIN plugin_versions v ON v.plugin_id = p.id AND v.version = p.live_version
        WHERE p.live_version IS NOT NULL AND p.disabled = 0
        ORDER BY p.name`);
      return rows.map((r) => ({ ...r, manifest: JSON.parse(r.manifest) }));
    },

    /** Последние версии плагинов автора (для его лички). */
    async listOwnLatest(ownerId) {
      const rows = await all(`
        SELECT p.*, v.manifest FROM plugins p
        JOIN plugin_versions v ON v.plugin_id = p.id AND v.version = p.latest_version
        WHERE p.owner_id = ? ORDER BY p.name`, ownerId);
      return rows.map((r) => ({ ...r, manifest: JSON.parse(r.manifest) }));
    },

    async createPlugin({ name, ownerId, ownerName, code, manifest }) {
      const res = await d1.batch([
        d1.prepare('INSERT INTO plugins (name, owner_id, owner_name, latest_version) VALUES (?, ?, ?, 1)')
          .bind(name, ownerId, ownerName),
        d1.prepare(`INSERT INTO plugin_versions (plugin_id, version, code, manifest)
                    VALUES ((SELECT id FROM plugins WHERE name = ?), 1, ?, ?)`)
          .bind(name, code, JSON.stringify(manifest)),
      ]);
      return res[0].meta.last_row_id;
    },

    async addVersion(plugin, { code, manifest, ownerName }) {
      const version = plugin.latest_version + 1;
      await d1.batch([
        d1.prepare('INSERT INTO plugin_versions (plugin_id, version, code, manifest) VALUES (?, ?, ?, ?)')
          .bind(plugin.id, version, code, JSON.stringify(manifest)),
        d1.prepare('UPDATE plugins SET latest_version = ?, owner_name = ?, updated_at = ? WHERE id = ?')
          .bind(version, ownerName, now(), plugin.id),
        // храним последние 10 версий
        d1.prepare('DELETE FROM plugin_versions WHERE plugin_id = ? AND version <= ? AND version <> COALESCE(?, -1)')
          .bind(plugin.id, version - 10, plugin.live_version),
      ]);
      return version;
    },

    setLiveVersion: (id, version) =>
      run('UPDATE plugins SET live_version = ?, strikes = 0, updated_at = ? WHERE id = ?', version, now(), id),
    /**
     * Включает/выключает плагин. Вызывать только из src/lifecycle.js (disablePlugin / enablePlugin).
     * @param {number} id
     * @param {boolean} disabled
     * @param {string|null} [reason]  Причина выключения (при включении сбрасывается).
     * @param {number|null} [reenableAfter]  unixepoch, раньше которого автор не может включить сам.
     */
    setDisabled: (id, disabled, reason = null, reenableAfter = null) =>
      run('UPDATE plugins SET disabled = ?, disabled_reason = ?, reenable_after = ?, strikes = 0, updated_at = ? WHERE id = ?',
        disabled ? 1 : 0, disabled ? reason : null, disabled ? reenableAfter : null, now(), id),

    // Ачивки и журнал монет удалённого плагина остаются (история пользователей).
    deletePlugin: (id) => d1.batch([
      d1.prepare('DELETE FROM plugin_versions WHERE plugin_id = ?').bind(id),
      d1.prepare('DELETE FROM plugin_budget WHERE plugin_id = ?').bind(id),
      d1.prepare('DELETE FROM plugin_state WHERE plugin_id = ?').bind(id),
      d1.prepare('DELETE FROM rate_limits WHERE plugin_id = ?').bind(id),
      d1.prepare('DELETE FROM plugin_messages WHERE plugin_id = ?').bind(id),
      d1.prepare('DELETE FROM runs WHERE plugin_id = ?').bind(id),
      d1.prepare('DELETE FROM admin_alerts WHERE plugin_id = ?').bind(id),
      d1.prepare('DELETE FROM plugin_approvals WHERE plugin_id = ?').bind(id),
      // журнал ограничений остаётся (история и кулдаун целей); активные сняты в disablePlugin
      d1.prepare('DELETE FROM plugins WHERE id = ?').bind(id),
    ]),

    /** true, если пора снова слать автору уведомление об ошибке (не чаще раза в 10 минут). */
    async claimErrorNotify(id) {
      const t = now();
      const res = await run(
        'UPDATE plugins SET last_error_notify_at = ? WHERE id = ? AND last_error_notify_at < ?', t, id, t - 600);
      return res.meta.changes > 0;
    },

    // ---------- состояние ----------
    async getState(pluginId, chatId) {
      const row = await one('SELECT data FROM plugin_state WHERE plugin_id = ? AND chat_id = ?', pluginId, chatId);
      return row ? JSON.parse(row.data) : {};
    },
    setState: (pluginId, chatId, data) => setStateStmt(pluginId, chatId, data).run(),

    // ---------- метки выполнения (dead man's switch) ----------
    async startRun(pluginId, updateId) {
      const res = await run('INSERT INTO runs (plugin_id, update_id, started_at) VALUES (?, ?, ?)', pluginId, updateId, now());
      return res.meta.last_row_id;
    },
    finishRun: (runId) => run('DELETE FROM runs WHERE id = ?', runId),
    /** Забирает «зависшие» метки старше ttl секунд. */
    async takeStaleRuns(ttl = 30) {
      return all('DELETE FROM runs WHERE started_at < ? RETURNING plugin_id, update_id', now() - ttl);
    },
    /** Есть ли незавершённый запуск этого плагина для этого апдейта (повтор после падения). */
    hasRun: async (pluginId, updateId) =>
      !!(await one('SELECT 1 AS x FROM runs WHERE plugin_id = ? AND update_id = ?', pluginId, updateId)),
    async addStrike(pluginId) {
      return one('UPDATE plugins SET strikes = strikes + 1 WHERE id = ? RETURNING strikes, disabled', pluginId);
    },
    resetStrikes: (pluginId) => run('UPDATE plugins SET strikes = 0 WHERE id = ? AND strikes > 0', pluginId),

    // ---------- разрешённые чаты ----------
    listAllowedChats: () => all('SELECT * FROM allowed_chats ORDER BY added_at'),
    isAllowedChat: async (chatId) => !!(await one('SELECT 1 AS x FROM allowed_chats WHERE chat_id = ?', chatId)),
    /** Разрешённый чат или null. */
    getAllowedChat: (chatId) => one('SELECT * FROM allowed_chats WHERE chat_id = ?', chatId),
    /**
     * @param {number} chatId
     * @param {string|null} title
     * @param {number} addedBy
     * @param {'group'|'supergroup'|null} [type]  Тип чата Telegram (null — не менять уже известный).
     */
    allowChat: (chatId, title, addedBy, type = null) => run(`
      INSERT INTO allowed_chats (chat_id, title, added_by, type) VALUES (?, ?, ?, ?)
      ON CONFLICT (chat_id) DO UPDATE SET title = excluded.title, type = COALESCE(excluded.type, allowed_chats.type)`,
    chatId, title, addedBy, type),
    /** @returns {Promise<boolean>} true — чат был в списке и удалён именно сейчас */
    disallowChat: async (chatId) => (await run('DELETE FROM allowed_chats WHERE chat_id = ?', chatId)).meta.changes > 0,
    /** Группа стала супергруппой и сменила id (миграция всегда в супергруппу). */
    migrateChat: (oldId, newId) =>
      run("UPDATE allowed_chats SET chat_id = ?, type = 'supergroup' WHERE chat_id = ?", newId, oldId),

    // ---------- лимит частоты ----------
    /**
     * Лимит частоты ДО применения вызова: атомарно прибавляет n к счётчику плагина в чате за текущую
     * минуту, только если сумма не превысит limit. Иначе счётчик не трогается.
     * @returns {Promise<boolean>} true — уложились (счётчик увеличен), false — вызов надо отклонить
     */
    async tryBumpRate(pluginId, chatId, n, limit) {
      if (n > limit) return false;
      const w = Math.floor(Date.now() / 60000);
      const row = await one(`
        INSERT INTO rate_limits (plugin_id, chat_id, window, count) VALUES (?, ?, ?, ?)
        ON CONFLICT (plugin_id, chat_id) DO UPDATE SET
          count = CASE WHEN rate_limits.window = excluded.window THEN rate_limits.count + excluded.count ELSE excluded.count END,
          window = excluded.window
        WHERE rate_limits.window <> excluded.window OR rate_limits.count + excluded.count <= ?
        RETURNING count`, pluginId, chatId, w, n, limit);
      return row !== null && row !== undefined;
    },
    /** Возвращает n обратно (вызов всё-таки не применился — например, отказала экономика). */
    refundRate: (pluginId, chatId, n) => run(
      'UPDATE rate_limits SET count = MAX(0, count - ?) WHERE plugin_id = ? AND chat_id = ? AND window = ?',
      n, pluginId, chatId, Math.floor(Date.now() / 60000)),

    // ---------- сообщения плагина по ключу (opts.key, ctx.editByKey…) ----------
    /** Запоминает последнее сообщение плагина с этим ключом в чате. */
    setKeyedMessage: (pluginId, chatId, key, messageId, kind) => run(`
      INSERT INTO plugin_messages (plugin_id, chat_id, key, message_id, kind, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT (plugin_id, chat_id, key) DO UPDATE SET
        message_id = excluded.message_id, kind = excluded.kind, updated_at = excluded.updated_at`,
    pluginId, chatId, key, messageId, kind, now()),
    /** @returns {Promise<{message_id:number, kind:string}|null>} */
    getKeyedMessage: (pluginId, chatId, key) =>
      one('SELECT message_id, kind FROM plugin_messages WHERE plugin_id = ? AND chat_id = ? AND key = ?', pluginId, chatId, key),
    deleteKeyedMessage: (pluginId, chatId, key) =>
      run('DELETE FROM plugin_messages WHERE plugin_id = ? AND chat_id = ? AND key = ?', pluginId, chatId, key),

    // ---------- экономика: кошельки ----------
    // Кошелёк: { user_id, name, balance, last_bonus_day, created_at, updated_at }.

    /**
     * Кошелёк пользователя или null.
     * @param {number} userId
     */
    getWallet,

    /**
     * Создаёт кошелёк (START_BALANCE монет + строка журнала «Стартовый капитал»), если его нет;
     * если есть и name передано — обновляет имя. Возвращает кошелёк.
     * @param {number} userId
     * @param {string|null} [name] Отображаемое имя; null — не трогать имя.
     * @returns {Promise<{user_id:number, name:string|null, balance:number, last_bonus_day:number|null}>}
     */
    ensureWallet,

    /**
     * Имена владельцев кошельков (для текстов). Неизвестных id в результате нет.
     * @param {number[]} userIds
     * @returns {Promise<Map<number, string|null>>}
     */
    async getWalletNames(userIds) {
      const ids = [...new Set(userIds)].filter((x) => Number.isSafeInteger(x));
      if (!ids.length) return new Map();
      const rows = await all(`SELECT user_id, name FROM wallets WHERE user_id IN (${ids.map(() => '?').join(',')})`, ...ids);
      return new Map(rows.map((r) => [r.user_id, r.name]));
    },

    /**
     * Ежедневный бонус (DAILY_BONUS) — не больше одного раза за день `day`. Атомарно.
     * Кошелёк должен существовать (ensureWallet).
     * @param {number} userId
     * @param {number} day  Номер дня по Москве — mskDay() из economy.js.
     * @returns {Promise<boolean>} true — бонус начислен сейчас.
     */
    async claimDailyBonus(userId, day) {
      const t = now();
      // Замороженному кошельку бонус не начисляется (и день не отмечается).
      const due = 'user_id = ? AND frozen = 0 AND (last_bonus_day IS NULL OR last_bonus_day <> ?)';
      const res = await d1.batch([
        // журнал первым: условие видит состояние до UPDATE
        d1.prepare(`INSERT INTO coin_ledger (user_id, delta, balance_after, plugin_id, chat_id, reason, created_at, actor, op)
                    SELECT user_id, ?, balance + ?, NULL, NULL, ?, ?, 'core', 'bonus' FROM wallets WHERE ${due}`)
          .bind(DAILY_BONUS, DAILY_BONUS, REASON_BONUS, t, userId, day),
        d1.prepare(`UPDATE wallets SET balance = balance + ?, last_bonus_day = ?, updated_at = ? WHERE ${due}`)
          .bind(DAILY_BONUS, day, t, userId, day),
      ]);
      return res[1].meta.changes > 0;
    },

    /**
     * Сколько монет плагин ещё может раздать (reward) в чате за день `day`.
     * @returns {Promise<number>} от 0 до PLUGIN_DAILY_BUDGET
     */
    async getBudgetLeft(pluginId, chatId, day) {
      const row = await one('SELECT spent FROM plugin_budget WHERE plugin_id = ? AND chat_id = ? AND day = ?',
        pluginId, chatId, day);
      return Math.max(0, PLUGIN_DAILY_BUDGET - (row?.spent ?? 0));
    },

    /**
     * Применяет операции экономики одного вызова — ВСЁ ИЛИ НИЧЕГО.
     *
     * Как достигается атомарность в D1: d1.batch() выполняется одной транзакцией —
     * если любой оператор падает, откатывается весь пакет. Поэтому всё считаем заранее
     * и отправляем ОДНИМ пакетом:
     *   • списания/зачисления — `UPDATE wallets SET balance = balance + delta`. Если денег
     *     уже не хватает (баланс изменился с момента предзагрузки), срабатывает
     *     CHECK (balance >= 0) → пакет откатывается;
     *   • каждая строка журнала пишется сразу после своего UPDATE и берёт balance_after
     *     из кошелька внутри той же транзакции;
     *   • бюджет наград плагина — upsert в plugin_budget, затем «предохранитель»:
     *     `INSERT INTO econ_guard (ok) SELECT spent <= лимит` — при превышении вставляется 0,
     *     нарушается CHECK (ok = 1) → откат. Тот же предохранитель проверяет, что все
     *     затронутые кошельки существуют (UPDATE несуществующей строки молча ничего не делает);
     *   • ачивки — INSERT OR IGNORE (идемпотентно); meta.changes показывает, новая ли;
     *   • новое ctx.state плагина (если передано) — в том же пакете;
     *   • в конце `DELETE FROM econ_guard` — строки-предохранители не сохраняются.
     *   • заморозка (админ): тем же предохранителем проверяется, что ни один кошелёк, через который
     *     идут монеты (fromId у charge/transfer, получатели reward/transfer), не заморожен
     *     (`SELECT COUNT(*) = 0 … frozen = 1`), и что экономика плагина не заморожена
     *     (`SELECT econ_frozen = 0 FROM plugins`). Проверка внутри пакета — заморозка, случившаяся
     *     между предзагрузкой и применением, тоже откатывает всё (гонки нет). До пакета то же
     *     проверяется обычным запросом, чтобы сразу вернуть понятную причину.
     * Ошибка «CHECK constraint failed» → ничего не применено; причина уточняется повторным чтением:
     * 'plugin_frozen' (экономика плагина заморожена), 'frozen' (кошелёк заморожен), иначе 'insufficient'.
     * Прочие ошибки пробрасываются.
     * Ачивки замороженному кошельку выдавать можно (это не монеты).
     *
     * Кошельки НЕ создаются: все участники (fromId для charge/transfer, получатели reward/transfer
     * и ачивок) должны уже иметь кошелёк, т.е. хоть раз писать в разрешённом чате (ботам кошельки
     * не заводятся). Иначе → { ok: false, reason: 'no_wallet', missing: [id…] }, ничего не применено.
     *
     * Ядро тоже может пользоваться этой функцией (например, /give): pluginId = null —
     * операции ядра, бюджет наград не проверяется.
     *
     * @param {object} p
     * @param {number|null} p.pluginId  Плагин (для журнала и бюджета) или null — ядро.
     * @param {number|null} p.chatId    Чат (журнал, бюджет, ачивки, состояние).
     * @param {number|null} p.fromId    Чей баланс списывают charge/transfer.
     * @param {number}      p.day       mskDay() — для бюджета наград.
     * @param {Array<{type:'charge',amount:number,reason:string}
     *   |{type:'reward',userId:number,amount:number,reason:string}
     *   |{type:'transfer',toUserId:number,amount:number,reason:string}
     *   |{type:'achieve',userId:number,key:string}>} p.ops  Проверенные операции (validateActions).
     * @param {object} [p.state]  Новое состояние плагина в чате — сохранить в той же транзакции.
     * @returns {Promise<{ ok: boolean, reason?: 'insufficient'|'no_wallet'|'frozen'|'plugin_frozen',
     *   missing?: number[], frozen?: number[], newAchievements: Array<{userId:number, key:string}> }>}
     */
    async applyEconomy({ pluginId, chatId, fromId, day, ops, state, restriction }) {
      const t = now();
      const touched = new Set();
      const coinIds = new Set(); // через чьи кошельки идут монеты (для заморозки)
      for (const op of ops) {
        if (op.type === 'charge' || op.type === 'transfer') { touched.add(fromId); coinIds.add(fromId); }
        if (op.type === 'reward') coinIds.add(op.userId);
        if (op.type === 'reward' || op.type === 'achieve') touched.add(op.userId);
        if (op.type === 'transfer') { touched.add(op.toUserId); coinIds.add(op.toUserId); }
      }
      const fail = (reason, extra = {}) => ({ ok: false, reason, ...extra, newAchievements: [] });
      const frozenAmong = async () => {
        if (!coinIds.size) return [];
        const ids = [...coinIds];
        const rows = await all(`SELECT user_id FROM wallets WHERE frozen = 1 AND user_id IN (${ids.map(() => '?').join(',')})`, ...ids);
        return rows.map((r) => r.user_id);
      };
      const pluginFrozen = async () => pluginId !== null && ops.length > 0 &&
        !!(await one('SELECT econ_frozen FROM plugins WHERE id = ?', pluginId))?.econ_frozen;

      if (await pluginFrozen()) return fail('plugin_frozen');
      if (touched.size) {
        const have = await this.getWalletNames([...touched]);
        const missing = [...touched].filter((id) => !have.has(id));
        if (missing.length) return fail('no_wallet', { missing });
      }
      const frozen0 = await frozenAmong();
      if (frozen0.length) return fail('frozen', { frozen: frozen0 });

      const stmts = [];
      let guarded = false;
      // Предохранители заморозки — первыми: заморозка «посреди» вызова откатывает всё.
      if (pluginId !== null && ops.length) {
        stmts.push(d1.prepare('INSERT INTO econ_guard (ok) SELECT econ_frozen = 0 FROM plugins WHERE id = ?').bind(pluginId));
        guarded = true;
      }
      if (coinIds.size) {
        const ids = [...coinIds];
        stmts.push(d1.prepare(`INSERT INTO econ_guard (ok)
            SELECT COUNT(*) = 0 FROM wallets WHERE frozen = 1 AND user_id IN (${ids.map(() => '?').join(',')})`).bind(...ids));
        guarded = true;
      }
      const actor = pluginId === null ? 'core' : 'plugin';
      const move = (userId, delta, reason, kind) => {
        stmts.push(
          d1.prepare('UPDATE wallets SET balance = balance + ?, updated_at = ? WHERE user_id = ?').bind(delta, t, userId),
          d1.prepare(`INSERT INTO coin_ledger (user_id, delta, balance_after, plugin_id, chat_id, reason, created_at, actor, op)
                      SELECT user_id, ?, balance, ?, ?, ?, ?, ?, ? FROM wallets WHERE user_id = ?`)
            .bind(delta, pluginId, chatId, reason ?? '', t, actor, kind, userId),
        );
      };
      const achieveIdx = [];
      let rewarded = 0;
      for (const op of ops) {
        switch (op.type) {
          case 'charge': move(fromId, -op.amount, op.reason, 'charge'); break;
          case 'reward': move(op.userId, op.amount, op.reason, 'reward'); rewarded += op.amount; break;
          case 'transfer':
            move(fromId, -op.amount, op.reason, 'transfer');
            move(op.toUserId, op.amount, op.reason, 'transfer');
            break;
          case 'achieve':
            achieveIdx.push([stmts.length, op]);
            stmts.push(d1.prepare(`INSERT OR IGNORE INTO achievements (user_id, plugin_id, key, chat_id, created_at)
                                   VALUES (?, ?, ?, ?, ?)`).bind(op.userId, pluginId, op.key, chatId, t));
            break;
          default: throw new Error(`applyEconomy: неизвестная операция ${op.type}`);
        }
      }
      if (touched.size) {
        const ids = [...touched];
        stmts.push(d1.prepare(`INSERT INTO econ_guard (ok)
            SELECT COUNT(*) = ? FROM wallets WHERE user_id IN (${ids.map(() => '?').join(',')})`).bind(ids.length, ...ids));
        guarded = true;
      }
      if (rewarded > 0 && pluginId !== null) {
        stmts.push(
          d1.prepare(`INSERT INTO plugin_budget (plugin_id, chat_id, day, spent) VALUES (?, ?, ?, ?)
            ON CONFLICT (plugin_id, chat_id) DO UPDATE SET
              spent = CASE WHEN plugin_budget.day = excluded.day THEN plugin_budget.spent + excluded.spent ELSE excluded.spent END,
              day = excluded.day`).bind(pluginId, chatId, day, rewarded),
          d1.prepare(`INSERT INTO econ_guard (ok)
            SELECT spent <= ? FROM plugin_budget WHERE plugin_id = ? AND chat_id = ?`)
            .bind(PLUGIN_DAILY_BUDGET, pluginId, chatId),
        );
        guarded = true;
      }
      // Мут (ctx.mod.mute): строка журнала ограничений в той же транзакции. Предохранитель — кулдаун цели:
      // ни одного ограничения на неё в этом чате с `since` и ни одного активного. Два параллельных мута
      // одной цели не пройдут оба.
      let restrictionIdx = -1;
      if (restriction) {
        const r = restriction;
        stmts.push(d1.prepare(`INSERT INTO econ_guard (ok) SELECT COUNT(*) = 0 FROM restrictions
            WHERE chat_id = ? AND user_id = ? AND (created_at > ? OR (lifted_at IS NULL AND until > ?))`)
          .bind(chatId, r.userId, r.since, t));
        guarded = true;
        restrictionIdx = stmts.length;
        stmts.push(d1.prepare(`INSERT INTO restrictions (plugin_id, chat_id, user_id, kind, until, created_at, initiator_id)
                               VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .bind(pluginId, chatId, r.userId, r.kind ?? 'mute', r.until, t, r.initiatorId ?? null));
      }
      if (guarded) stmts.push(d1.prepare('DELETE FROM econ_guard'));
      if (state !== undefined && pluginId !== null) stmts.push(setStateStmt(pluginId, chatId, state));
      if (!stmts.length) return { ok: true, newAchievements: [] };

      let res;
      try {
        res = await d1.batch(stmts);
      } catch (e) {
        const msg = `${e?.message ?? ''} ${e?.cause?.message ?? ''}`;
        if (!/CHECK constraint failed/i.test(msg)) throw e;
        // Пакет откатился. Почему — уточняем по текущему состоянию.
        if (await pluginFrozen()) return fail('plugin_frozen');
        const frozen = await frozenAmong();
        if (frozen.length) return fail('frozen', { frozen });
        if (restriction && await this.restrictionBlocked(chatId, restriction.userId, restriction.since)) {
          return fail('mute_cooldown');
        }
        return fail('insufficient');
      }
      const newAchievements = achieveIdx
        .filter(([i]) => res[i]?.meta?.changes > 0)
        .map(([, op]) => ({ userId: op.userId, key: op.key }));
      const out = { ok: true, newAchievements };
      if (restrictionIdx >= 0) out.restrictionId = res[restrictionIdx].meta.last_row_id;
      return out;
    },

    /**
     * Возврат монет ядром (например, мут не удался после списания). actor = 'core', op = 'refund'.
     * Работает и для замороженного кошелька (это исправление ошибки, а не доход).
     * @returns {Promise<boolean>} false — кошелька нет
     */
    async refundCoins(userId, amount, reason, { pluginId = null, chatId = null } = {}) {
      const t = now();
      const res = await d1.batch([
        d1.prepare('UPDATE wallets SET balance = balance + ?, updated_at = ? WHERE user_id = ?').bind(amount, t, userId),
        d1.prepare(`INSERT INTO coin_ledger (user_id, delta, balance_after, plugin_id, chat_id, reason, created_at, actor, op)
                    SELECT user_id, ?, balance, ?, ?, ?, ?, 'core', 'refund' FROM wallets WHERE user_id = ?`)
          .bind(amount, pluginId, chatId, reason, t, userId),
      ]);
      return res[0].meta.changes > 0;
    },

    /**
     * Сохранить state обратно, только если в базе всё ещё `expected` (compare-and-set):
     * откат state вызова, если параллельный вызов его уже не поменял.
     */
    async restoreState(pluginId, chatId, expected, previous) {
      const r = await run('UPDATE plugin_state SET data = ?, updated_at = ? WHERE plugin_id = ? AND chat_id = ? AND data = ?',
        JSON.stringify(previous), now(), pluginId, chatId, JSON.stringify(expected));
      return r.meta.changes > 0;
    },

    // ---------- опасные разрешения: одобрение версий админом ----------
    // Строка: { plugin_id, version, permissions (JSON), status, requested_at, decided_at }.

    getApproval: (pluginId, version) =>
      one('SELECT * FROM plugin_approvals WHERE plugin_id = ? AND version = ?', pluginId, version),
    /** Одобрены ли разрешения этой версии (и не отозваны). */
    isApproved: async (pluginId, version) =>
      !!(await one("SELECT 1 AS x FROM plugin_approvals WHERE plugin_id = ? AND version = ? AND status = 'approved'",
        pluginId, version)),
    /** Есть ли у плагина хоть одна одобренная версия. */
    hasApprovals: async (pluginId) =>
      !!(await one("SELECT 1 AS x FROM plugin_approvals WHERE plugin_id = ? AND status = 'approved'", pluginId)),
    /**
     * Заявка автора на одобрение версии. Ставит 'pending' (кроме уже одобренной версии).
     * @returns {Promise<boolean>} true — заявка новая (не была уже pending/approved)
     */
    async requestApproval(pluginId, version, permissions) {
      const r = await run(`
        INSERT INTO plugin_approvals (plugin_id, version, permissions, status, requested_at) VALUES (?, ?, ?, 'pending', ?)
        ON CONFLICT (plugin_id, version) DO UPDATE SET status = 'pending', permissions = excluded.permissions,
          requested_at = excluded.requested_at, decided_at = NULL
        WHERE plugin_approvals.status NOT IN ('pending', 'approved')`,
      pluginId, version, JSON.stringify(permissions), now());
      return r.meta.changes > 0;
    },
    /**
     * Решение админа по версии: 'approved' | 'rejected'.
     * @returns {Promise<boolean>} true — статус изменился сейчас
     */
    async decideApproval(pluginId, version, status, permissions) {
      const t = now();
      const r = await run(`
        INSERT INTO plugin_approvals (plugin_id, version, permissions, status, requested_at, decided_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT (plugin_id, version) DO UPDATE SET status = excluded.status, decided_at = excluded.decided_at,
          permissions = excluded.permissions
        WHERE plugin_approvals.status <> excluded.status`,
      pluginId, version, JSON.stringify(permissions), status, t, t);
      return r.meta.changes > 0;
    },
    /** Отозвать все одобрения плагина. @returns {Promise<number>} сколько версий отозвано */
    async revokeApprovals(pluginId) {
      const r = await run("UPDATE plugin_approvals SET status = 'revoked', decided_at = ? WHERE plugin_id = ? AND status = 'approved'",
        now(), pluginId);
      return r.meta.changes;
    },

    // ---------- опасные разрешения: журнал ограничений (мутов) ----------
    // Строка: { id, plugin_id, chat_id, user_id, kind, until, created_at, lifted_at, lifted_reason, initiator_id }.

    /**
     * Активные ограничения (не сняты и не истекли), с именами плагина и человека.
     * @param {{pluginId?:number, chatId?:number, userId?:number}} [f]
     */
    activeRestrictions({ pluginId = null, chatId = null, userId = null } = {}) {
      return all(`
        SELECT r.*, p.name AS plugin_name, w.name AS user_name, c.title AS chat_title
        FROM restrictions r
        LEFT JOIN plugins p ON p.id = r.plugin_id
        LEFT JOIN wallets w ON w.user_id = r.user_id
        LEFT JOIN allowed_chats c ON c.chat_id = r.chat_id
        WHERE r.lifted_at IS NULL AND r.until > ?
          AND (? IS NULL OR r.plugin_id = ?) AND (? IS NULL OR r.chat_id = ?) AND (? IS NULL OR r.user_id = ?)
        ORDER BY r.id`, now(), pluginId, pluginId, chatId, chatId, userId, userId);
    },
    getRestriction: (id) => one('SELECT * FROM restrictions WHERE id = ?', id),
    /** Цель в кулдауне: было ограничение с `since` или есть активное. */
    restrictionBlocked: async (chatId, userId, since) =>
      !!(await one(`SELECT 1 AS x FROM restrictions WHERE chat_id = ? AND user_id = ?
                    AND (created_at > ? OR (lifted_at IS NULL AND until > ?))`, chatId, userId, since, now())),
    /** @returns {Promise<boolean>} true — отмечено снятым сейчас */
    async markRestrictionLifted(id, reason) {
      const r = await run('UPDATE restrictions SET lifted_at = ?, lifted_reason = ? WHERE id = ? AND lifted_at IS NULL',
        now(), reason, id);
      return r.meta.changes > 0;
    },
    /** Мут не удалось наложить — строки как будто и не было (кулдаун цели не включается). */
    deleteRestriction: (id) => run('DELETE FROM restrictions WHERE id = ?', id),

    // ---------- экономика: для интерфейса (/profile, /top) ----------

    /**
     * Ачивки пользователя с описанием из манифеста плагина (опубликованной версии,
     * а если её нет — последней). Если плагин удалён — pluginName = null, title = key.
     * @param {number} userId
     * @returns {Promise<Array<{ pluginId:number, pluginName:string|null, key:string, chatId:number|null,
     *   createdAt:number, title:string, emoji:string, description:string }>>}
     */
    async listAchievements(userId) {
      const rows = await all(`
        SELECT a.plugin_id, a.key, a.chat_id, a.created_at, p.name AS plugin_name, v.manifest
        FROM achievements a
        LEFT JOIN plugins p ON p.id = a.plugin_id
        LEFT JOIN plugin_versions v ON v.plugin_id = a.plugin_id
          AND v.version = COALESCE(p.live_version, p.latest_version)
        WHERE a.user_id = ?
        ORDER BY a.created_at, a.plugin_id, a.key`, userId);
      return rows.map((r) => {
        let def;
        try { def = r.manifest ? JSON.parse(r.manifest).achievements?.[r.key] : undefined; } catch { /* битый JSON */ }
        return {
          pluginId: r.plugin_id, pluginName: r.plugin_name ?? null, key: r.key, chatId: r.chat_id,
          createdAt: r.created_at, title: def?.title ?? r.key, emoji: def?.emoji ?? '🏅', description: def?.description ?? '',
        };
      });
    },

    /**
     * Самые богатые.
     * @param {number} [limit=10]
     * @returns {Promise<Array<{user_id:number, name:string|null, balance:number}>>}
     */
    topBalances: (limit = 10) =>
      all('SELECT user_id, name, balance FROM wallets ORDER BY balance DESC, user_id LIMIT ?', limit),

    /**
     * Последние движения монет пользователя (новые первыми).
     * plugin_name = NULL — операция ядра (или плагин удалён, если plugin_id не NULL).
     * @param {number} userId
     * @param {number} [limit=10]
     * actor: 'core' | 'admin' | 'plugin' — кто сделал операцию.
     * @returns {Promise<Array<{id:number, delta:number, balance_after:number, plugin_id:number|null,
     *   plugin_name:string|null, chat_id:number|null, reason:string, created_at:number, actor:string}>>}
     */
    recentLedger: (userId, limit = 10) => all(`
      SELECT l.id, l.delta, l.balance_after, l.plugin_id, p.name AS plugin_name, l.chat_id, l.reason, l.created_at,
             ${ACTOR_SQL} AS actor
      FROM coin_ledger l LEFT JOIN plugins p ON p.id = l.plugin_id
      WHERE l.user_id = ? ORDER BY l.id DESC LIMIT ?`, userId, limit),

    /**
     * Место кошелька в общем рейтинге по балансу (1 — самый богатый). Порядок как в topBalances.
     * @param {number} userId
     * @returns {Promise<{place:number, total:number}|null>} null — кошелька нет
     */
    async walletRank(userId) {
      const w = await getWallet(userId);
      if (!w) return null;
      const r = await one(`
        SELECT (SELECT COUNT(*) FROM wallets WHERE balance > ? OR (balance = ? AND user_id < ?)) + 1 AS place,
               (SELECT COUNT(*) FROM wallets) AS total`, w.balance, w.balance, userId);
      return { place: r.place, total: r.total };
    },

    // ---------- экономика: админ (dm.js, экран «💰 Экономика» и карточка плагина) ----------

    /** @returns {Promise<{wallets:number, coins:number, frozen:number}>} */
    economySummary: () => one(`SELECT COUNT(*) AS wallets, COALESCE(SUM(balance), 0) AS coins,
                                      COALESCE(SUM(frozen), 0) AS frozen FROM wallets`),

    /** Страница кошельков по убыванию баланса. */
    listWallets: (offset, limit) =>
      all('SELECT user_id, name, balance, frozen FROM wallets ORDER BY balance DESC, user_id LIMIT ? OFFSET ?', limit, offset),

    /**
     * Заморозить/разморозить кошелёк.
     * @returns {Promise<boolean>} true — состояние изменилось сейчас
     */
    async setWalletFrozen(userId, frozen) {
      const f = frozen ? 1 : 0;
      const r = await run('UPDATE wallets SET frozen = ?, updated_at = ? WHERE user_id = ? AND frozen <> ?', f, now(), userId, f);
      return r.meta.changes > 0;
    },

    /**
     * Ручная корректировка баланса админом. Баланс не уходит ниже 0: списание обрезается
     * (атомарно, в SQL — гонки нет). В журнал — фактическое изменение, actor = 'admin',
     * plugin_id = NULL. Нулевое изменение журнал не пишет. Работает и для замороженного кошелька.
     * @param {number} userId
     * @param {number} delta  ±N (не 0)
     * @param {string} reason  Полная причина (с префиксом «админ: »).
     * @returns {Promise<{delta:number, balance:number}|null>} null — кошелька нет
     */
    async adminAdjust(userId, delta, reason) {
      const t = now();
      const res = await d1.batch([
        // журнал первым: видит баланс до изменения
        d1.prepare(`INSERT INTO coin_ledger (user_id, delta, balance_after, plugin_id, chat_id, reason, created_at, actor, op)
                    SELECT user_id, MAX(-balance, ?), MAX(0, balance + ?), NULL, NULL, ?, ?, 'admin', 'adjust'
                    FROM wallets WHERE user_id = ? AND MAX(-balance, ?) <> 0`)
          .bind(delta, delta, reason, t, userId, delta),
        d1.prepare('UPDATE wallets SET balance = MAX(0, balance + ?), updated_at = ? WHERE user_id = ?').bind(delta, t, userId),
      ]);
      if (!res[1].meta.changes) return null;
      if (!res[0].meta.changes) return { delta: 0, balance: (await getWallet(userId)).balance };
      const row = await one('SELECT delta, balance_after FROM coin_ledger WHERE id = ?', res[0].meta.last_row_id);
      return { delta: row.delta, balance: row.balance_after };
    },

    /**
     * Доходы пользователя по источникам с момента `since`.
     * @returns {Promise<Array<{actor:string, plugin_id:number|null, plugin_name:string|null, total:number}>>}
     */
    incomeBySource: (userId, since) => all(`
      SELECT ${ACTOR_SQL} AS actor, l.plugin_id, p.name AS plugin_name, SUM(l.delta) AS total
      FROM coin_ledger l LEFT JOIN plugins p ON p.id = l.plugin_id
      WHERE l.user_id = ? AND l.delta > 0 AND l.created_at >= ?
      GROUP BY 1, l.plugin_id ORDER BY total DESC`, userId, since),

    /**
     * Заморозить/разморозить экономику плагина.
     * @returns {Promise<boolean>} true — состояние изменилось сейчас
     */
    async setPluginEconFrozen(pluginId, frozen) {
      const f = frozen ? 1 : 0;
      const r = await run('UPDATE plugins SET econ_frozen = ?, updated_at = ? WHERE id = ? AND econ_frozen <> ?', f, now(), pluginId, f);
      return r.meta.changes > 0;
    },

    /**
     * Сколько монет плагин «напечатал» (reward): сегодня, за 7 дней, всего; сколько из них получил автор;
     * сколько уже откачено; топ-5 получателей за всё время.
     * @returns {Promise<{today:number, week:number, total:number, author:number, reversed:number,
     *   top: Array<{user_id:number, name:string|null, total:number}>}>}
     */
    async pluginEconStats(pluginId, ownerId, dayStart, weekStart) {
      const s = await one(`
        SELECT COALESCE(SUM(CASE WHEN created_at >= ? THEN delta END), 0) AS today,
               COALESCE(SUM(CASE WHEN created_at >= ? THEN delta END), 0) AS week,
               COALESCE(SUM(delta), 0) AS total,
               COALESCE(SUM(CASE WHEN user_id = ? THEN delta END), 0) AS author,
               COALESCE(SUM(CASE WHEN reversed_at IS NOT NULL THEN delta END), 0) AS reversed
        FROM coin_ledger WHERE plugin_id = ? AND op = 'reward'`, dayStart, weekStart, ownerId, pluginId);
      const top = await all(`
        SELECT l.user_id, w.name, SUM(l.delta) AS total
        FROM coin_ledger l LEFT JOIN wallets w ON w.user_id = l.user_id
        WHERE l.plugin_id = ? AND l.op = 'reward'
        GROUP BY l.user_id ORDER BY total DESC, l.user_id LIMIT 5`, pluginId);
      return { ...s, top };
    },

    /**
     * Что откатит clawbackPlugin: по каждому получателю — сколько начислено (ещё не откачено)
     * с момента `since` и сколько из этого реально можно списать (не больше баланса).
     * @returns {Promise<Array<{user_id:number, name:string|null, total:number, can:number}>>}
     */
    clawbackPreview: (pluginId, since) => all(`
      SELECT r.user_id, w.name, r.total, MIN(w.balance, r.total) AS can
      FROM (SELECT user_id, SUM(delta) AS total FROM coin_ledger
            WHERE plugin_id = ? AND op = 'reward' AND reversed_at IS NULL AND created_at >= ?
            GROUP BY user_id) r
      JOIN wallets w ON w.user_id = r.user_id
      ORDER BY r.total DESC, r.user_id`, pluginId, since),

    /**
     * Откат начислений (reward) плагина с момента `since` — одной транзакцией.
     * Переводы между людьми и списания не трогаются. У каждого получателя списывается
     * min(баланс, сколько начислено); в журнал — строка actor = 'admin', op = 'clawback', plugin_id = NULL.
     *
     * Идемпотентность: откаченные строки начислений помечаются reversed_at и больше не попадают
     * в выборку — повторное нажатие ничего не спишет. Против гонки двух откатов в пакете стоит
     * предохранитель: число ещё не помеченных строк (id ≤ maxId) должно совпасть с подсчитанным
     * до пакета; иначе пакет откатывается → { conflict: true }.
     *
     * @param {number} pluginId
     * @param {number} since  unixepoch (0 — за всё время)
     * @param {string} reason  Причина в журнале («админ: откат начислений плагина X»).
     * @returns {Promise<{conflict?:boolean, users:number, rows:number, total:number, clawed:number,
     *   short:number, hit:number}>} users — получателей, rows — строк начислений, total — начислено,
     *   clawed — списано, short — не удалось (потрачено), hit — у скольких что-то списано
     */
    async clawbackPlugin(pluginId, since, reason) {
      const t = now();
      const head = await one(`SELECT MAX(id) AS maxId, COUNT(*) AS n FROM coin_ledger
        WHERE plugin_id = ? AND op = 'reward' AND reversed_at IS NULL AND created_at >= ?`, pluginId, since);
      const empty = { users: 0, rows: 0, total: 0, clawed: 0, short: 0, hit: 0 };
      if (!head?.n) return empty;
      const p = [pluginId, since, head.maxId];
      const per = await all(`SELECT user_id, SUM(delta) AS total FROM coin_ledger WHERE ${REVERSIBLE} GROUP BY user_id`, ...p);
      const base = (await one('SELECT COALESCE(MAX(id), 0) AS id FROM coin_ledger')).id;
      const perSql = `SELECT user_id, SUM(delta) AS total FROM coin_ledger WHERE ${REVERSIBLE} GROUP BY user_id`;
      try {
        await d1.batch([
          d1.prepare(`INSERT INTO econ_guard (ok) SELECT COUNT(*) = ? FROM coin_ledger WHERE ${REVERSIBLE}`).bind(head.n, ...p),
          // журнал первым: видит балансы до списания
          d1.prepare(`INSERT INTO coin_ledger (user_id, delta, balance_after, plugin_id, chat_id, reason, created_at, actor, op)
                      SELECT w.user_id, -MIN(w.balance, r.total), w.balance - MIN(w.balance, r.total), NULL, NULL, ?, ?, 'admin', 'clawback'
                      FROM wallets w JOIN (${perSql}) r ON r.user_id = w.user_id
                      WHERE MIN(w.balance, r.total) > 0`).bind(reason, t, ...p),
          d1.prepare(`UPDATE wallets SET updated_at = ?,
                        balance = balance - MIN(balance, (SELECT SUM(delta) FROM coin_ledger WHERE ${REVERSIBLE} AND user_id = wallets.user_id))
                      WHERE user_id IN (SELECT user_id FROM coin_ledger WHERE ${REVERSIBLE})`).bind(t, ...p, ...p),
          d1.prepare(`UPDATE coin_ledger SET reversed_at = ? WHERE ${REVERSIBLE}`).bind(t, ...p),
          d1.prepare('DELETE FROM econ_guard'),
        ]);
      } catch (e) {
        const msg = `${e?.message ?? ''} ${e?.cause?.message ?? ''}`;
        if (/CHECK constraint failed/i.test(msg)) return { ...empty, conflict: true };
        throw e;
      }
      const done = await one(`SELECT COUNT(*) AS hit, COALESCE(-SUM(delta), 0) AS clawed FROM coin_ledger
        WHERE id > ? AND op = 'clawback' AND reason = ? AND created_at = ?`, base, reason, t);
      const total = per.reduce((s, r) => s + r.total, 0);
      return { users: per.length, rows: head.n, total, clawed: done.clawed, short: total - done.clawed, hit: done.hit };
    },

    // ---------- автоалерты админу (runtime.js, checkEconAlerts) ----------

    /**
     * Застолбить алерт (плагин, вид) на день. true — ещё не было, можно слать.
     * @param {number} pluginId
     * @param {'budget'|'user_150'|'author_top'} kind
     * @param {number} day  mskDay()
     */
    async claimAlert(pluginId, kind, day) {
      const r = await run('INSERT OR IGNORE INTO admin_alerts (plugin_id, kind, day, created_at) VALUES (?, ?, ?, ?)',
        pluginId, kind, day, now());
      return r.meta.changes > 0;
    },

    /**
     * Сколько монет плагин начислил (reward) каждому из `userIds` с момента `since`.
     * @returns {Promise<Map<number, number>>}
     */
    async rewardsSince(pluginId, since, userIds) {
      const ids = [...new Set(userIds)];
      if (!ids.length) return new Map();
      const rows = await all(`SELECT user_id, SUM(delta) AS total FROM coin_ledger
        WHERE plugin_id = ? AND op = 'reward' AND created_at >= ? AND user_id IN (${ids.map(() => '?').join(',')})
        GROUP BY user_id`, pluginId, since, ...ids);
      return new Map(rows.map((r) => [r.user_id, r.total]));
    },

    /**
     * Главный получатель начислений плагина с момента `since`; при равенстве побеждает `preferId`.
     * @returns {Promise<{user_id:number, total:number}|null>}
     */
    topRewardRecipient: (pluginId, since, preferId) => one(`
      SELECT user_id, SUM(delta) AS total FROM coin_ledger
      WHERE plugin_id = ? AND op = 'reward' AND created_at >= ?
      GROUP BY user_id ORDER BY total DESC, (user_id = ?) DESC LIMIT 1`, pluginId, since, preferId),

    // ---------- голосования чата за отключение плагина (/vote_off) ----------
    // Голосование: { id, plugin_id, chat_id, message_id, started_by, started_at, closed, closed_at, result }.

    getVote: (id) => one('SELECT * FROM plugin_votes WHERE id = ?', id),
    getOpenVote: (pluginId, chatId) =>
      one('SELECT * FROM plugin_votes WHERE plugin_id = ? AND chat_id = ? AND closed = 0', pluginId, chatId),

    /** Когда закончилось последнее голосование по плагину в чате (unixepoch) или null. */
    async lastVoteClosedAt(pluginId, chatId) {
      const r = await one('SELECT MAX(closed_at) AS t FROM plugin_votes WHERE plugin_id = ? AND chat_id = ? AND closed = 1',
        pluginId, chatId);
      return r?.t ?? null;
    },

    /**
     * Открывает голосование. null — уже есть открытое (уникальный частичный индекс).
     * @returns {Promise<number|null>} id голосования
     */
    async createVote(pluginId, chatId, startedBy) {
      const r = await one(`INSERT OR IGNORE INTO plugin_votes (plugin_id, chat_id, started_by, started_at)
                           VALUES (?, ?, ?, ?) RETURNING id`, pluginId, chatId, startedBy, now());
      return r?.id ?? null;
    },
    setVoteMessage: (id, messageId) => run('UPDATE plugin_votes SET message_id = ? WHERE id = ?', messageId, id),
    deleteVote: (id) => d1.batch([
      d1.prepare('DELETE FROM plugin_vote_ballots WHERE vote_id = ?').bind(id),
      d1.prepare('DELETE FROM plugin_votes WHERE id = ?').bind(id),
    ]),

    /**
     * Закрывает голосование, если оно ещё открыто.
     * @returns {Promise<boolean>} true — закрыли именно сейчас (защита от двойной обработки)
     */
    async closeVote(id, result) {
      const res = await run('UPDATE plugin_votes SET closed = 1, closed_at = ?, result = ? WHERE id = ? AND closed = 0',
        now(), result, id);
      return res.meta.changes > 0;
    },

    /**
     * Закрывает как 'failed' все открытые голосования старше ttl секунд.
     * closed_at = started_at + ttl (момент фактического истечения).
     * @returns {Promise<Array<object>>} закрытые голосования
     */
    closeExpiredVotes: (ttl) => all(`
      UPDATE plugin_votes SET closed = 1, result = 'failed', closed_at = started_at + ?
      WHERE closed = 0 AND started_at <= ? RETURNING *`, ttl, now() - ttl),

    /**
     * Голос пользователя (повторный — меняет выбор).
     * @param {number} voteId
     * @param {number} userId
     * @param {boolean} yes  true — «за отключение»
     * @returns {Promise<boolean>} false — такой же голос уже был
     */
    async castBallot(voteId, userId, yes) {
      const res = await run(`
        INSERT INTO plugin_vote_ballots (vote_id, user_id, choice, created_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (vote_id, user_id) DO UPDATE SET choice = excluded.choice, created_at = excluded.created_at
        WHERE plugin_vote_ballots.choice <> excluded.choice`, voteId, userId, yes ? 1 : 0, now());
      return res.meta.changes > 0;
    },

    /** @returns {Promise<{yes:number, no:number}>} */
    async voteCounts(voteId) {
      const r = await one(`SELECT COALESCE(SUM(choice), 0) AS yes, COALESCE(SUM(1 - choice), 0) AS no
                           FROM plugin_vote_ballots WHERE vote_id = ?`, voteId);
      return { yes: r.yes, no: r.no };
    },
  };
}
