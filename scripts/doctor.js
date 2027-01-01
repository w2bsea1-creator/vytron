/**
 * `npm run doctor` — prints what the host can actually do.
 */
import path from 'node:path';
import { resolveTools, TOOL_SPECS, ROOT } from '../server/tools.js';
import { loadSites } from '../server/sites.js';

const log = (tag, message) => console.log(`${tag} ${message}`);

const { tools, versions, ready } = await resolveTools({ log, autoInstall: false });

console.log('\nVytron tool check\n-----------------');
for (const key of Object.keys(TOOL_SPECS)) {
  const spec = TOOL_SPECS[key];
  const bin = tools[key];
  const state = bin ? 'OK  ' : spec.required ? 'FAIL' : 'WARN';
  console.log(`${state} ${key.padEnd(7)} ${bin || '(not found)'} ${versions[key] ? `· ${versions[key]}` : ''}`);
}

const sites = await loadSites({
  ytdlp: tools.ytdlp,
  cacheFile: path.join(ROOT, 'data', 'sites.json'),
  log,
});
console.log(`\nSupported extractors : ${sites.count.toLocaleString()} (${sites.namespaces.length} families)`);
console.log(`aria2 features       : ${versions.aria2cFeatures || 'unknown'}`);
console.log(`Ready                : ${ready ? 'yes' : 'no — run `npm run bootstrap`'}\n`);
process.exit(ready ? 0 : 1);
