#!/usr/bin/env node
// `npm run models` — pull live prices from OpenRouter, keep only the ones inside
// the price cap, print the resulting shortlist.
import { CONFIG, PATHS } from './config.js';
import { allowedModels, refreshModels } from './llm.js';

try {
  const result = await refreshModels();
  console.log(`\n${result.count} tool-capable models ≤ $${CONFIG.maxOutPrice}/M output tokens`);
  console.log(`saved to ${PATHS.models}\n`);
  for (const m of allowedModels().slice(0, 25)) {
    console.log(
      `  ${m.id.padEnd(46)} $${String(m.prompt).padStart(6)} in  $${String(m.completion).padStart(6)} out  tools=${m.tools ? 'yes' : 'no '}  ctx=${m.context}`,
    );
  }
  console.log('');
} catch (err) {
  console.error(`refresh failed: ${err.message}`);
  console.error('No internet or openrouter unreachable? The bundled catalogue in server/models.json keeps working.');
  process.exit(1);
}
