// Привязывает вебхук Telegram к задеплоенному воркеру и обновляет меню команд.
// Берёт WEBHOOK_SECRET и WORKER_URL из .dev.vars. Запуск: npm run setup
import { readFileSync } from 'node:fs';

const vars = Object.fromEntries(readFileSync('.dev.vars', 'utf8').split('\n')
  .map((l) => l.match(/^\s*([A-Z_]+)\s*=\s*"?([^"]*)"?\s*$/)).filter(Boolean).map((m) => [m[1], m[2]]));

if (!vars.WEBHOOK_SECRET || !vars.WORKER_URL) {
  console.error('В .dev.vars нужны WEBHOOK_SECRET и WORKER_URL');
  process.exit(1);
}
const res = await fetch(`${vars.WORKER_URL}/setup`, {
  method: 'POST', headers: { 'x-setup-secret': vars.WEBHOOK_SECRET },
});
console.log(res.status, await res.text());
