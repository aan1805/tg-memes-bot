-- Чаты, в которых боту разрешено работать. Участники этих чатов могут писать боту в личку.
CREATE TABLE allowed_chats (
  chat_id    INTEGER PRIMARY KEY,
  title      TEXT,
  added_by   INTEGER NOT NULL,
  added_at   INTEGER NOT NULL DEFAULT (unixepoch())
);
