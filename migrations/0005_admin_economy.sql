-- Админский контроль экономики: заморозка кошельков и экономики плагинов, откат начислений,
-- кто сделал операцию журнала, автоалерты админу; тип разрешённого чата.

-- 1 = кошелёк заморожен админом: ни списать, ни зачислить (плагины, /give, ежедневный бонус).
ALTER TABLE wallets ADD COLUMN frozen INTEGER NOT NULL DEFAULT 0;

-- 1 = экономика плагина заморожена админом: вызов с операциями монет/ачивок не применяется целиком.
ALTER TABLE plugins ADD COLUMN econ_frozen INTEGER NOT NULL DEFAULT 0;

-- Кто сделал операцию: 'core' (ядро: стартовый капитал, бонус, /give), 'admin', 'plugin'.
ALTER TABLE coin_ledger ADD COLUMN actor TEXT;
-- Что за операция: 'start' | 'bonus' | 'charge' | 'reward' | 'transfer' | 'adjust' | 'clawback'.
-- Откат начислений плагина трогает только 'reward' (монеты, которые плагин «напечатал»).
ALTER TABLE coin_ledger ADD COLUMN op TEXT;
-- Начисление плагина (op = 'reward') уже откачено админом — повторный откат его не трогает.
ALTER TABLE coin_ledger ADD COLUMN reversed_at INTEGER;
CREATE INDEX idx_ledger_plugin ON coin_ledger(plugin_id, created_at);

-- Заполняем actor/op для старых строк.
UPDATE coin_ledger SET actor = CASE WHEN plugin_id IS NULL THEN 'core' ELSE 'plugin' END;
UPDATE coin_ledger SET op = CASE reason WHEN 'Стартовый капитал' THEN 'start' WHEN 'Ежедневный бонус' THEN 'bonus' END
  WHERE plugin_id IS NULL;
-- Перевод плагина = две соседние строки журнала: −X у отправителя, сразу за ней +X получателю
-- (тот же плагин, время и причина). Всё прочее положительное — reward, отрицательное — charge.
UPDATE coin_ledger SET op = 'transfer'
  WHERE plugin_id IS NOT NULL AND delta > 0 AND EXISTS (
    SELECT 1 FROM coin_ledger prev
    WHERE prev.id = coin_ledger.id - 1 AND prev.plugin_id = coin_ledger.plugin_id
      AND prev.created_at = coin_ledger.created_at AND prev.delta = -coin_ledger.delta
      AND prev.reason = coin_ledger.reason AND prev.user_id <> coin_ledger.user_id);
UPDATE coin_ledger SET op = 'transfer'
  WHERE plugin_id IS NOT NULL AND delta < 0 AND EXISTS (
    SELECT 1 FROM coin_ledger nxt
    WHERE nxt.id = coin_ledger.id + 1 AND nxt.op = 'transfer' AND nxt.plugin_id = coin_ledger.plugin_id
      AND nxt.created_at = coin_ledger.created_at AND nxt.delta = -coin_ledger.delta);
UPDATE coin_ledger SET op = CASE WHEN delta > 0 THEN 'reward' ELSE 'charge' END
  WHERE plugin_id IS NOT NULL AND op IS NULL;

-- Автоалерты админу: не чаще раза в день (по Москве) на пару (плагин, вид алерта).
CREATE TABLE admin_alerts (
  plugin_id  INTEGER NOT NULL,
  kind       TEXT    NOT NULL,                -- 'budget' | 'user_150' | 'author_top'
  day        INTEGER NOT NULL,                -- mskDay()
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (plugin_id, kind, day)
);

-- Тип чата ('group' | 'supergroup'); NULL — старые записи (тогда тип угадывается по id).
ALTER TABLE allowed_chats ADD COLUMN type TEXT;
