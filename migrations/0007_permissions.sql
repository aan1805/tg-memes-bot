-- Опасные разрешения плагинов (plugin.permissions, сейчас только 'mute'):
-- одобрение админом по версиям и журнал наложенных ограничений.

-- Одобрение разрешений конкретной ВЕРСИИ плагина. Выкатить версию с разрешениями можно,
-- только если status = 'approved'; права работают, пока одобрение не отозвано.
CREATE TABLE plugin_approvals (
  plugin_id    INTEGER NOT NULL,
  version      INTEGER NOT NULL,
  permissions  TEXT    NOT NULL,              -- JSON: какие разрешения просила версия
  status       TEXT    NOT NULL,              -- 'pending' | 'approved' | 'rejected' | 'revoked'
  requested_at INTEGER,
  decided_at   INTEGER,
  PRIMARY KEY (plugin_id, version)
);

-- Ограничения, наложенные плагинами (мут). Активное: lifted_at IS NULL AND until > now.
-- По этому журналу ядро снимает ограничения при выключении плагина и считает кулдаун цели.
CREATE TABLE restrictions (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  plugin_id     INTEGER NOT NULL,
  chat_id       INTEGER NOT NULL,
  user_id       INTEGER NOT NULL,
  kind          TEXT    NOT NULL DEFAULT 'mute',
  until         INTEGER NOT NULL,             -- unixepoch, until_date в Telegram
  created_at    INTEGER NOT NULL,
  lifted_at     INTEGER,                      -- снято досрочно (выключение плагина, админ, /unmute)
  lifted_reason TEXT,
  initiator_id  INTEGER                       -- кто заплатил за мут
);
CREATE INDEX idx_restrictions_target ON restrictions(chat_id, user_id, created_at);
CREATE INDEX idx_restrictions_plugin ON restrictions(plugin_id, lifted_at, until);
