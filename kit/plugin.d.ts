// Типы API плагинов vizhu memes platform.

export interface Plugin {
  /** Уникальное имя: 2–24 символа, a-z, 0-9, _; начинается с буквы. */
  name: string;
  /** Что делает плагин (до 200 символов). Видно в /plugins. */
  description: string;
  /** Команды плагина: { команда: 'описание' }. a-z, 0-9, _; до 10 штук. */
  commands?: Record<string, string>;
  /** true — получать все обычные (не командные) сообщения чата в onMessage. */
  listen?: boolean;
  /**
   * Ачивки, которые плагин может выдавать через ctx.achieve(userId, key).
   * { ключ: { title, emoji, description? } } — до 20 штук.
   * Ключ: a-z, 0-9, _, до 32 символов, начинается с буквы.
   */
  achievements?: Record<string, Achievement>;

  /**
   * Вызвана одна из commands. Команду могут нажать кнопкой в /menu — тогда args пустые:
   * всегда обрабатывай пустой ввод (подсказка, как надо).
   */
  onCommand?(ctx: Ctx): void;
  /**
   * Нажата кнопка, созданная этим плагином. Если не вызвать ctx.answer(), бот сам ответит
   * на нажатие (без всплывашки).
   */
  onCallback?(ctx: Ctx): void;
  /**
   * Обычное сообщение в чате (только при listen: true). НЕ приходят: сообщения ботов, правки
   * сообщений, всё, что начинается с «/», а в личке — медиа и тексты кнопок меню бота.
   * В чате слушают не больше 5 плагинов (по имени) — listen только если правда нужно.
   */
  onMessage?(ctx: Ctx): void;
  /**
   * Таймер (event.type === 'tick', event.from === null) в каждом общем чате — не чаще раза в 10 минут;
   * при большом числе плагинов и чатов может быть реже. event.date — плановое время срабатывания cron.
   * Плагин сам решает, пора ли действовать — по event.date и ctx.state (например, «раз в день в 10:00 МСК»).
   * Можно: reply, sendPhoto/sendAnimation/sendSticker, editByKey/editButtonsByKey/deleteByKey,
   * coins.reward, achieve.
   * Нельзя (ошибка): edit, editButtons, answer, react, coins.charge, coins.transfer. coins.balance — 0.
   * Плагин только с onTick (без commands/listen) — тоже валиден.
   */
  onTick?(ctx: Ctx): void;
}

export interface Achievement {
  /** Название (1–40 символов). */
  title: string;
  /** Эмодзи (1–8 символов). */
  emoji: string;
  /** За что даётся (до 100 символов). */
  description?: string;
}

export interface Ctx {
  /** Событие (только чтение). */
  readonly event: Event;
  /**
   * Состояние плагина в ЭТОМ чате. Меняй как обычный объект — сохранится само.
   * Только JSON-совместимые данные, до 32 КБ. В каждом чате (и в каждой личке) — своё.
   * Сохраняется при обновлении версии плагина (старый формат — мигрируй сам, осторожно);
   * удаление плагина стирает его. Монеты и state — одна транзакция; сообщения уходят ПОСЛЕ
   * и могут не дойти (ошибка Telegram) — важное храни в state, а не только в тексте сообщения.
   */
  state: Record<string, any>;
  /**
   * Отправить сообщение в этот чат (до 4096 символов). replyTo в onTick игнорируется (отвечать не на что).
   * key — запомнить сообщение, чтобы потом менять его через editByKey/editButtonsByKey/deleteByKey.
   */
  reply(text: string, opts?: MessageOptions & { replyTo?: boolean; key?: MessageKey }): void;
  /**
   * Отправить фото в этот чат. file — file_id (пришли картинку боту в личку — он ответит её file_id)
   * или ссылка https://… (до 500 символов, Telegram скачает сам). caption — до 1024 символов.
   * Считается действием (до 5 за вызов) и сообщением (20 в минуту на плагин в чате).
   */
  sendPhoto(file: string, opts?: MediaOptions): void;
  /** Отправить GIF (анимацию). Как sendPhoto. */
  sendAnimation(file: string, opts?: MediaOptions): void;
  /** Отправить стикер (file_id стикера — пришли его боту в личку). Подписи у стикера нет: caption — ошибка. */
  sendSticker(file: string, opts?: { buttons?: Button[][]; replyTo?: boolean; key?: MessageKey }): void;
  /**
   * Только в onCommand и onMessage: поставить реакцию на сообщение, вызвавшее событие.
   * emoji — одна из стандартных реакций Telegram (Reaction). Считается действием (до 5 за вызов),
   * но не сообщением (не входит в 20 в минуту). Админы чата могут ограничить реакции —
   * тогда Telegram откажет, и ошибка придёт автору.
   */
  react(emoji: Reaction): void;
  /**
   * Только в onCallback: изменить сообщение, на кнопку которого нажали. Без buttons кнопки убираются.
   * Под фото/GIF (event.messageKind 'photo' | 'animation') меняется ПОДПИСЬ (до 1024 символов).
   * Под стикером — ошибка (текста нет): используй editButtons. Повторная правка тем же текстом безопасна.
   */
  edit(text: string, opts?: MessageOptions): void;
  /** Только в onCallback: поменять только кнопки сообщения (любого: текст, фото, GIF, стикер). null — убрать. */
  editButtons(buttons: Button[][] | null): void;
  /**
   * Изменить СВОЁ сообщение, отправленное раньше с opts.key, в этом чате. Работает в любом обработчике,
   * в том числе в onTick. Под фото/GIF — подпись (до 1024), стикер — ошибка. Без buttons кнопки убираются.
   * Нет такого ключа в этом чате — ничего не происходит (строка в логе), это не ошибка.
   */
  editByKey(key: MessageKey, text: string, opts?: MessageOptions): void;
  /** Поменять только кнопки своего сообщения по ключу (null — убрать). Как editByKey. */
  editButtonsByKey(key: MessageKey, buttons: Button[][] | null): void;
  /** Удалить своё сообщение по ключу (и забыть ключ). Не считается сообщением для лимита 20 в минуту. */
  deleteByKey(key: MessageKey): void;
  /** Только в onCallback: всплывающее уведомление нажавшему (до 200 символов). Не считается сообщением. */
  answer(text?: string, opts?: { alert?: boolean }): void;
  /** Мемкоины: баланс нажавшего/написавшего и операции с монетами. */
  readonly coins: Coins;
  /**
   * Выдать ачивку из plugin.achievements. false — такой ключ не объявлен.
   * Повторная выдача безвредна; о новой ачивке бот объявит в чате сам.
   * Считается экономической операцией (до 10 за вызов).
   */
  achieve(userId: number, key: string): boolean;
  /** Отладочный лог (виден автору при тесте в личке). Также работает console.log. */
  log(...args: any[]): void;
}

/**
 * Мемкоины. Монеты реально двигаются только в общем (групповом) чате;
 * в личке (в т.ч. тест автора) всё симулируется, бот показывает, что было бы.
 *
 * amount — целое 1..1000, userId — положительное целое, reason — строка до 100
 * символов (видна в истории). Неверные типы — ошибка плагина.
 * Не больше 10 операций (charge/reward/transfer/achieve) за вызов обработчика.
 *
 * Всё или ничего: если платформа не смогла применить операции (баланс успел
 * измениться, получатель ни разу не писал в чат, кошелёк или экономика плагина заморожены
 * админом), не применяется НИЧЕГО из этого вызова — ни сообщения, ни state,
 * ни монеты; человеку скажут почему.
 *
 * Получатель (reward/transfer/achieve) должен хоть раз написать в этом чате — иначе у него нет
 * кошелька. id бери только из event.from, event.replyTo.from или сохранённых раньше в state;
 * «@имя» в аргументах команды — просто текст, id из него не узнать. У ботов кошельков нет.
 * Кошелёк — общий у человека на все чаты и плагины; бюджет наград — свой у плагина в каждом чате.
 */
export interface Coins {
  /** Баланс того, кто вызвал событие (event.from). Меняется локально после charge/transfer. */
  readonly balance: number;
  /** Сколько монет плагин ещё может РАЗДАТЬ через reward в этом чате сегодня (200 в день). */
  readonly budgetLeft: number;
  /**
   * Списать монеты с event.from (он сам вызвал событие — это и есть согласие).
   * Списанные монеты исчезают. false — не хватает монет.
   */
  charge(amount: number, reason: string): boolean;
  /**
   * Выдать монеты кому угодно из дневного бюджета плагина.
   * false — бюджета не хватает.
   */
  reward(userId: number, amount: number, reason: string): boolean;
  /**
   * Перевести монеты от event.from другому человеку.
   * false — не хватает монет или перевод самому себе.
   */
  transfer(toUserId: number, amount: number, reason: string): boolean;
}

/** Ключ сообщения: a-z, 0-9, _ (1–32 символа). Хранится последнее сообщение плагина с этим ключом в чате. */
export type MessageKey = string;

export interface MessageOptions {
  /** Ряды кнопок (до 8×8): [[{ text, data }]] — массив РЯДОВ. */
  buttons?: Button[][];
  /**
   * Включить HTML-разметку Telegram: <b>, <i>, <u>, <s>, <code>, <pre>, <a href>, <blockquote>,
   * <tg-spoiler>… Проверяется строго (как Telegram): незакрытый тег или «&» без сущности — ошибка плагина.
   */
  html?: boolean;
}

export interface MediaOptions {
  /** Подпись (до 1024 символов). */
  caption?: string;
  /** HTML-разметка в подписи. */
  html?: boolean;
  /** Ряды кнопок (до 8×8). */
  buttons?: Button[][];
  /** Ответом на сообщение, вызвавшее событие (в onTick игнорируется). */
  replyTo?: boolean;
  /** Запомнить сообщение по ключу (см. ctx.editByKey). */
  key?: MessageKey;
}

/** Стандартные реакции Telegram (❤️ с вариационным селектором тоже подходит). */
export type Reaction =
  | '👍' | '👎' | '❤' | '❤️' | '🔥' | '🥰' | '👏' | '😁' | '🤔' | '🤯' | '😱' | '🤬' | '😢' | '🎉' | '🤩' | '🤮'
  | '💩' | '🙏' | '👌' | '🕊' | '🤡' | '🥱' | '🥴' | '😍' | '🐳' | '❤‍🔥' | '🌚' | '🌭' | '💯' | '🤣' | '⚡'
  | '🍌' | '🏆' | '💔' | '🤨' | '😐' | '🍓' | '🍾' | '💋' | '🖕' | '😈' | '😴' | '😭' | '🤓' | '👻' | '👨‍💻'
  | '👀' | '🎃' | '🙈' | '😇' | '😨' | '🤝' | '✍' | '🤗' | '🫡' | '🎅' | '🎄' | '☃' | '💅' | '🤪' | '🗿'
  | '🆒' | '💘' | '🙉' | '🦄' | '😘' | '💊' | '🙊' | '😎' | '👾' | '🤷‍♂' | '🤷' | '🤷‍♀' | '😡'
  | (string & {});

export interface Button {
  /** Надпись (до 64 символов). */
  text: string;
  /** Данные, которые придут в ctx.event.data при нажатии (до 48 байт). */
  data: string;
}

export interface User {
  id: number;
  /** Имя для показа (имя + фамилия, или username). */
  name: string;
  username: string | null;
  isBot: boolean;
}

export interface Event {
  /** tick — вызов таймера (onTick): from, messageId и replyTo — null. */
  type: 'command' | 'callback' | 'message' | 'tick';
  chat: { id: number; type: 'private' | 'group' | 'supergroup'; title: string | null };
  /** Кто написал / нажал. null — в onTick. */
  from: User | null;
  /** id сообщения (для callback — сообщения с кнопкой; для команды из /menu — сообщения меню). null — в onTick. */
  messageId: number | null;
  /** Текст сообщения (для callback — текст сообщения с кнопкой без разметки; под фото/GIF — подпись). */
  text: string;
  /** Для callback: под каким сообщением нажата кнопка — от этого зависит, что умеет ctx.edit(). */
  messageKind?: 'text' | 'photo' | 'animation' | 'sticker' | 'other';
  /** Для command: имя команды без "/". */
  command: string | null;
  /** Для command: всё после команды. Пусто, если команду нажали в /menu. */
  args: string;
  /** Для command: args, разбитые по пробелам. */
  argv: string[];
  /** Для callback: data нажатой кнопки. */
  data?: string;
  /** Если сообщение — ответ на другое. */
  replyTo: { messageId: number; from: User | null; text: string } | null;
  /**
   * Unix-время события (секунды): сообщения; для callback — момент нажатия; для tick — плановое время cron.
   * Для логики по времени используй его, а не Date.now():
   * так её можно проверить локально (node run.mjs ... --date 2026-12-02T10:00:00+03:00).
   */
  date: number;
  /** true — тестовый запуск в личке автора. */
  isTest: boolean;
}
