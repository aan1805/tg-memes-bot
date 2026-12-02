// Собирает стартовый набор (kit/* + src/sandbox.js) в модуль src/generated/kit.js,
// который бот отправляет авторам плагинов. Запускается автоматически перед
// wrangler dev/deploy (см. build.command в wrangler.jsonc).
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const files = [
  ['AGENTS.md', 'kit/AGENTS.md'],
  ['plugin.js', 'kit/plugin.js'],
  ['duel.js', 'kit/duel.js'],
  ['plugin.d.ts', 'kit/plugin.d.ts'],
  ['run.mjs', 'kit/run.mjs'],
  ['sandbox.js', 'src/sandbox.js'], // та же песочница, что в боте
  ['package.json', 'kit/package.json'],
].map(([name, path]) => ({ name, content: readFileSync(path, 'utf8') }));

mkdirSync('src/generated', { recursive: true });
writeFileSync('src/generated/kit.js',
  '// СГЕНЕРИРОВАНО scripts/build-kit.mjs — не редактировать.\n' +
  `export const KIT_FILES = ${JSON.stringify(files, null, 1)};\n`);
console.log(`kit: ${files.length} файлов`);
