-- Голосование чата за отключение плагина (/vote_off) и запрет на повторное включение автором.

-- До какого времени (unixepoch) автор не может включить плагин сам (после голосования чата).
-- NULL — ограничения нет. Админ может включить когда угодно.
ALTER TABLE plugins ADD COLUMN reenable_after INTEGER;

CREATE TABLE plugin_votes (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  plugin_id  INTEGER NOT NULL,
  chat_id    INTEGER NOT NULL,
  message_id INTEGER,                         -- сообщение с кнопками (ставится сразу после отправки)
  started_by INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  closed     INTEGER NOT NULL DEFAULT 0,      -- 1 = голосование закончено
  closed_at  INTEGER,
  result     TEXT                             -- 'passed' | 'failed' | 'cancelled'
);
-- Не больше одного открытого голосования за плагин в чате.
CREATE UNIQUE INDEX idx_votes_open ON plugin_votes(plugin_id, chat_id) WHERE closed = 0;
CREATE INDEX idx_votes_recent ON plugin_votes(plugin_id, chat_id, closed_at);

-- Голоса: один на человека (повторное нажатие меняет выбор).
CREATE TABLE plugin_vote_ballots (
  vote_id    INTEGER NOT NULL,
  user_id    INTEGER NOT NULL,
  choice     INTEGER NOT NULL CHECK (choice IN (0, 1)),  -- 1 = «за отключение», 0 = «оставить»
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (vote_id, user_id)
);
