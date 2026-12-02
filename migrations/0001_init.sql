-- Плагины. Владелец — Telegram user id того, кто загрузил первую версию.
CREATE TABLE plugins (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  name           TEXT    NOT NULL UNIQUE,
  owner_id       INTEGER NOT NULL,
  owner_name     TEXT    NOT NULL,
  live_version   INTEGER,                     -- версия, работающая в группах (NULL = не опубликован)
  latest_version INTEGER NOT NULL,            -- последняя загруженная (в личке автора работает она)
  disabled       INTEGER NOT NULL DEFAULT 0,  -- 1 = выключен (автором, админом или автоматически)
  disabled_reason TEXT,
  strikes        INTEGER NOT NULL DEFAULT 0,  -- «убитые» платформой запуски подряд
  last_error_notify_at INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at     INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX idx_plugins_owner ON plugins(owner_id);

CREATE TABLE plugin_versions (
  plugin_id  INTEGER NOT NULL,
  version    INTEGER NOT NULL,
  code       TEXT    NOT NULL,
  manifest   TEXT    NOT NULL,                -- JSON
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (plugin_id, version)
);

-- Состояние плагина в конкретном чате (ctx.state).
CREATE TABLE plugin_state (
  plugin_id  INTEGER NOT NULL,
  chat_id    INTEGER NOT NULL,
  data       TEXT    NOT NULL,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (plugin_id, chat_id)
);

-- «Метки выполнения»: ставятся перед запуском плагина и снимаются после.
-- Если запрос убила платформа (лимит CPU), метка остаётся → плагин получает страйк.
CREATE TABLE runs (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  plugin_id  INTEGER NOT NULL,
  update_id  INTEGER NOT NULL,
  started_at INTEGER NOT NULL
);
CREATE INDEX idx_runs_started ON runs(started_at);

-- Ограничение частоты сообщений: плагин × чат × минута.
CREATE TABLE rate_limits (
  plugin_id INTEGER NOT NULL,
  chat_id   INTEGER NOT NULL,
  window    INTEGER NOT NULL,
  count     INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, chat_id)
);
