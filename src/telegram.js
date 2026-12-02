// Тонкий клиент Bot API на fetch. Без библиотек — меньше CPU на холодном старте.

export class TelegramError extends Error {
  constructor(method, code, description, parameters) {
    super(`${method}: ${code} ${description}`);
    this.method = method;
    this.code = code;
    this.description = description;
    this.parameters = parameters;
  }
}

export function createTelegram(token) {
  const base = `https://api.telegram.org/bot${token}`;

  async function call(method, params = {}) {
    const res = await fetch(`${base}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
    });
    return unwrap(method, res);
  }

  // Отправка с файлами: files = { fieldName: { name, content } }
  async function callMultipart(method, params, files) {
    const form = new FormData();
    for (const [k, v] of Object.entries(params)) {
      form.append(k, typeof v === 'string' ? v : JSON.stringify(v));
    }
    for (const [field, f] of Object.entries(files)) {
      form.append(field, new Blob([f.content], { type: 'text/plain' }), f.name);
    }
    const res = await fetch(`${base}/${method}`, { method: 'POST', body: form });
    return unwrap(method, res);
  }

  async function downloadFile(fileId) {
    const file = await call('getFile', { file_id: fileId });
    const res = await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`);
    if (!res.ok) throw new TelegramError('downloadFile', res.status, res.statusText);
    return res.text();
  }

  return { call, callMultipart, downloadFile };
}

async function unwrap(method, res) {
  let body;
  try { body = await res.json(); } catch { body = { ok: false, error_code: res.status, description: res.statusText }; }
  if (!body.ok) throw new TelegramError(method, body.error_code, body.description, body.parameters);
  return body.result;
}

/** Разбирает "/cmd@bot args" → { command, args, mention } или null. */
export function parseCommand(text, entities) {
  if (typeof text !== 'string' || !text.startsWith('/')) return null;
  const first = entities?.[0];
  if (first && !(first.type === 'bot_command' && first.offset === 0)) return null;
  const m = /^\/([A-Za-z0-9_]{1,64})(?:@([A-Za-z0-9_]{3,64}))?(?:\s+([\s\S]*))?$/.exec(text);
  if (!m) return null;
  return { command: m[1].toLowerCase(), mention: m[2] ?? null, args: (m[3] ?? '').trim() };
}

export function displayName(user) {
  if (!user) return 'кто-то';
  return [user.first_name, user.last_name].filter(Boolean).join(' ') || user.username || String(user.id);
}

export function escapeHtml(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
