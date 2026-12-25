import { writePiSettings } from './pi-settings.js';

/**
 * `node write-pi-settings.js <image settings> <models.json> <target>`: what `entrypoint.sh` runs for
 * pi's `settings.json` before it starts pi. Prints one line in the form of the script's own checks;
 * a failure ends the start (`set -e`), as pi must not run on settings the platform did not write.
 */
const [settings, models, target] = process.argv.slice(2);
if (!settings || !models || !target) {
  throw new Error('usage: write-pi-settings.js <image settings> <models.json> <target>');
}
const count = writePiSettings(settings, models, target);
console.log(`nexttime-selfcheck check=compaction_lines result=ok models=${count}`);
