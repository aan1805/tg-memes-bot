-- Экономика: монеты, журнал движений, дневной бюджет наград плагинов, ачивки.

-- Кошелёк пользователя. Создаётся при первом сообщении в разрешённом чате
-- (или когда плагин/перевод впервые касается этого человека).
CREATE TABLE wallets (
  user_id        INTEGER PRIMARY KEY,
  name           TEXT,                        -- последнее известное отображаемое имя
  balance        INTEGER NOT NULL CHECK (balance >= 0),
  last_bonus_day INTEGER,                     -- день (по Москве) последнего ежедневного бонуса
  created_at     INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at     INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX idx_wallets_balance ON wallets(balance DESC);

-- Журнал: одна строка на каждое изменение баланса (перевод = две строки).
CREATE TABLE coin_ledger (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id       INTEGER NOT NULL,
  delta         INTEGER NOT NULL,
  balance_after INTEGER NOT NULL,
  plugin_id     INTEGER,                      -- NULL = ядро (стартовый капитал, бонус, /give)
  chat_id       INTEGER,
  reason        TEXT    NOT NULL DEFAULT '',
  created_at    INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX idx_ledger_user ON coin_ledger(user_id, id);

-- Сколько монет плагин уже раздал в чате за день `day` (при смене дня счётчик обнуляется).
CREATE TABLE plugin_budget (
  plugin_id INTEGER NOT NULL,
  chat_id   INTEGER NOT NULL,
  day       INTEGER NOT NULL,
  spent     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (plugin_id, chat_id)
);

-- Полученные ачивки. Описание (title/emoji) — в манифесте плагина.
CREATE TABLE achievements (
  user_id    INTEGER NOT NULL,
  plugin_id  INTEGER NOT NULL,
  key        TEXT    NOT NULL,
  chat_id    INTEGER,                         -- где получена
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (user_id, plugin_id, key)
);

-- Служебная таблица-«предохранитель» для атомарных пакетов (см. applyEconomy в src/db.js):
-- INSERT сюда значения 0 нарушает CHECK и откатывает весь d1.batch(). Строки не хранятся.
CREATE TABLE econ_guard (
  ok INTEGER NOT NULL CHECK (ok = 1)
);
