// RS1 sandbox relay "model": an OpenAI-compatible chat-completions endpoint, put behind llm-proxy
// like fake-llm. Every request is saved to QUEUE/<id>.req.json; the session driving the
// rehearsal reads it and writes QUEUE/<id>.resp.json ({content?, tool_calls?:[{name, arguments}]}).
// While it waits the relay keeps the connection alive (SSE comments / leading JSON whitespace).
// Token counts in `usage` are estimates (characters / 4), not a provider's numbers.
import { createServer } from 'node:http';
import { writeFileSync, readFileSync, existsSync, renameSync } from 'node:fs';
const Q = process.env.QUEUE || '/queue'; let seq = 0;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
createServer(async (req, res) => {
  if (req.method === 'GET') { res.writeHead(200, {'content-type':'application/json'}); return res.end('{"status":"ok","object":"list","data":[{"id":"session-relay","object":"model"}]}'); }
  let body = ''; for await (const c of req) body += c;
  let r; try { r = JSON.parse(body); } catch { res.writeHead(400); return res.end('{"error":"bad json"}'); }
  const id = `${String(Date.now())}-${String(++seq).padStart(4,'0')}`;
  writeFileSync(`${Q}/${id}.req.json.tmp`, body); renameSync(`${Q}/${id}.req.json.tmp`, `${Q}/${id}.req.json`);
  const respPath = `${Q}/${id}.resp.json`;
  let closed = false; req.on('close', () => { closed = true; });
  res.on('close', () => { closed = true; });
  if (r.stream) res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  else res.writeHead(200, { 'content-type': 'application/json' });
  res.flushHeaders();
  res.write(r.stream ? ': relay waiting for the rehearsal operator\n\n' : ' ');
  let t = 0;
  while (!existsSync(respPath)) {
    if (closed) { writeFileSync(`${Q}/${id}.abandoned`, ''); return; }
    await sleep(500); t += 500;
    if (t % 5000 === 0) res.write(r.stream ? ': keepalive\n\n' : ' ');
  }
  await sleep(200);
  let a; try { a = JSON.parse(readFileSync(respPath, 'utf8')); } catch (e) { a = { content: `relay: unreadable answer (${e.message})` }; }
  writeFileSync(`${Q}/${id}.done`, '');
  const tcs = (a.tool_calls || []).map((tc, i) => ({ index: i, id: `call_${id.replace(/-/g,'_')}_${i}`, type: 'function', function: { name: tc.name, arguments: JSON.stringify(tc.arguments ?? {}) } }));
  const finish = tcs.length ? 'tool_calls' : 'stop';
  const usage = { prompt_tokens: Math.ceil(body.length / 4), completion_tokens: Math.ceil(JSON.stringify(a).length / 4) };
  usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
  const base = { id: `chatcmpl-${id}`, created: Math.floor(Date.now() / 1000), model: r.model };
  if (r.stream) {
    const send = (o) => res.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', ...o })}\n\n`);
    send({ choices: [{ index: 0, delta: { role: 'assistant', content: a.content || '' }, finish_reason: null }] });
    if (tcs.length) send({ choices: [{ index: 0, delta: { tool_calls: tcs }, finish_reason: null }] });
    send({ choices: [{ index: 0, delta: {}, finish_reason: finish }] });
    if (r.stream_options && r.stream_options.include_usage) send({ choices: [], usage });
    res.end('data: [DONE]\n\n');
  } else {
    res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: a.content || null, ...(tcs.length ? { tool_calls: tcs.map(({ index, ...x }) => x) } : {}) }, finish_reason: finish }], usage }));
  }
}).listen(Number(process.env.PORT || 8089));
