// Константы и общие функции экономики (монеты, ачивки).

export const START_BALANCE = 100;        // стартовый капитал нового кошелька
export const DAILY_BONUS = 10;           // ежедневный бонус за активность в чате
export const PLUGIN_DAILY_BUDGET = 200;  // сколько монет плагин может раздать (reward) в одном чате за день

export const REASON_START = 'Стартовый капитал';
export const REASON_BONUS = 'Ежедневный бонус';

const MSK_OFFSET_SEC = 3 * 3600; // Москва: UTC+3 без перехода на летнее время

/**
 * Номер календарного дня по московскому времени (целое число дней от эпохи).
 * @param {number} [ms] Время в миллисекундах (по умолчанию — сейчас).
 * @returns {number}
 */
export function mskDay(ms = Date.now()) {
  return Math.floor((Math.floor(ms / 1000) + MSK_OFFSET_SEC) / 86400);
}

/** Операции экономики среди действий плагина. */
export const isEconAction = (a) => a.type === 'charge' || a.type === 'reward' || a.type === 'transfer' || a.type === 'achieve';

/**
 * Начало московского дня `day` (unixepoch, секунды).
 * @param {number} day  mskDay()
 */
export function mskDayStart(day) {
  return day * 86400 - MSK_OFFSET_SEC;
}

/** Дата/время по Москве для админских экранов: «02.12 10:00». */
export function fmtMsk(ts) {
  const d = new Date((ts + MSK_OFFSET_SEC) * 1000);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`;
}

/** Причины операций админа в журнале начинаются с этого префикса. */
export const ADMIN_REASON_PREFIX = 'админ: ';

/** Тексты для пользователя при отказе экономики (applyEconomy → reason). */
export const ECON_FAIL_TEXT = {
  insufficient: 'Не хватает монет',
  no_wallet: 'Получатель ещё не писал в чат — ему нельзя передать монеты/ачивку',
  frozen: 'Кошелёк заморожен админом',
  plugin_frozen: 'Экономика плагина заморожена',
  mute_cooldown: 'Этого человека только что уже мутили',
};

/** Пороги автоалертов админу (см. runtime.js, checkEconAlerts). */
export const ALERT_USER_DAILY = 150;   // один человек получил от одного плагина за день больше
export const ALERT_AUTHOR_MIN = 50;    // автор — главный получатель своего плагина и получил не меньше
