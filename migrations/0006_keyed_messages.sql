-- Сообщения плагина «по ключу»: ctx.reply(text, { key: 'poll' }) запоминает message_id,
-- потом ctx.editByKey / editButtonsByKey / deleteByKey (в т.ч. из onTick) меняют именно его.
-- Одна строка на (плагин, чат, ключ) — хранится только последнее сообщение с этим ключом.
CREATE TABLE plugin_messages (
  plugin_id  INTEGER NOT NULL,
  chat_id    INTEGER NOT NULL,
  key        TEXT    NOT NULL,
  message_id INTEGER NOT NULL,
  kind       TEXT    NOT NULL,            -- 'text' | 'photo' | 'animation' | 'sticker'
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, chat_id, key)
);
