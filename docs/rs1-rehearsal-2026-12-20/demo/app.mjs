// RS1 rehearsal stand-in service: one tiny HTTP service per container, faults driven by files in /state.
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
const name = process.env.SVC || 'svc';
const cfg = `/state/${name}.conf`;
if (existsSync(cfg) && readFileSync(cfg, 'utf8').includes('broken')) {
  console.error(`${new Date().toISOString()} ERROR ${name}: invalid config in ${cfg}: unknown key "listen_prot" — refusing to start`);
  process.exit(3);
}
const dep = process.env.DEPENDS_ON;
let leak = [];
setInterval(() => {
  if (existsSync(`/state/${name}.leak`)) { leak.push(Buffer.alloc(2e6)); console.log(`${new Date().toISOString()} WARN ${name}: heap ${(process.memoryUsage().rss/1e6).toFixed(0)} MB and growing`); }
}, 15000);
createServer(async (req, res) => {
  if (existsSync(`/state/${name}.hang`)) return; // never answers: "stuck"
  let ok = true, why = '';
  if (dep) { try { const r = await fetch(`http://${dep}:8080/health`, { signal: AbortSignal.timeout(2000) }); ok = r.ok; if (!ok) why = `${dep} unhealthy`; } catch { ok = false; why = `${dep} unreachable`; } }
  if (!ok) console.error(`${new Date().toISOString()} ERROR ${name}: upstream ${why}`);
  res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ service: name, status: ok ? 'ok' : 'degraded', reason: why || undefined }));
}).listen(8080, () => console.log(`${new Date().toISOString()} INFO ${name}: listening on 8080`));
