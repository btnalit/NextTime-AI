#!/usr/bin/env python3
"""Relay queue helper for the session answering RS1 model calls.
q.py list                -> pending requests
q.py show ID [N] [full]  -> compact view: system prompt digest, tools, last N messages
q.py tools ID NAME...    -> full JSON schema of the named tools
q.py sys ID [start] [len]-> slice of the system prompt
q.py ans ID JSON         -> answer ({"content":..} or {"tool_calls":[{"name":..,"arguments":{..}}]})
"""
import json, sys, os, glob, hashlib
Q = os.environ.get('RS1_QUEUE', 'llm-queue')
def pending():
    out = []
    for p in sorted(glob.glob(f'{Q}/*.req.json')):
        i = os.path.basename(p)[:-9]
        if not os.path.exists(f'{Q}/{i}.resp.json') and not os.path.exists(f'{Q}/{i}.abandoned'):
            out.append(i)
    return out
def load(i): return json.load(open(f'{Q}/{i}.req.json'))
def text(c):
    if isinstance(c, str): return c
    if isinstance(c, list): return ' '.join(x.get('text', f'<{x.get("type")}>') for x in c if isinstance(x, dict))
    return str(c)
cmd = sys.argv[1]
if cmd == 'list':
    for i in pending():
        r = load(i); sysm = next((text(m['content']) for m in r['messages'] if m['role'] in ('system','developer')), '')
        last = r['messages'][-1]
        print(i, f"model={r.get('model')} msgs={len(r['messages'])} tools={len(r.get('tools') or [])} sys#={hashlib.sha1(sysm.encode()).hexdigest()[:8]} last={last['role']}: {text(last.get('content'))[:160]!r}")
elif cmd == 'show':
    i = sys.argv[2]; n = int(sys.argv[3]) if len(sys.argv) > 3 else 6; full = 'full' in sys.argv
    r = load(i)
    sysm = next((text(m['content']) for m in r['messages'] if m['role'] in ('system','developer')), '')
    print(f"== {i} model={r.get('model')} sys_len={len(sysm)} sys#={hashlib.sha1(sysm.encode()).hexdigest()[:8]}")
    print('SYS HEAD:', sysm[:400].replace('\n', ' | '))
    print('TOOLS:', ', '.join(t['function']['name'] for t in (r.get('tools') or [])))
    msgs = [m for m in r['messages'] if m['role'] not in ('system','developer')]
    for m in msgs[-n:]:
        body = text(m.get('content'))
        lim = 100000 if full else 1500
        line = f"-- [{m['role']}] {body[:lim]}"
        if m.get('tool_calls'): line += ' TOOL_CALLS=' + json.dumps([{'name': t['function']['name'], 'args': t['function']['arguments'][:600]} for t in m['tool_calls']], ensure_ascii=False)
        if m.get('tool_call_id'): line = f"-- [tool {m.get('tool_call_id')[-6:]}] {body[:lim]}"
        print(line)
elif cmd == 'tools':
    r = load(sys.argv[2]); names = set(sys.argv[3:])
    for t in r.get('tools') or []:
        if t['function']['name'] in names: print(json.dumps(t['function'], ensure_ascii=False))
elif cmd == 'sys':
    r = load(sys.argv[2]); s = int(sys.argv[3]) if len(sys.argv) > 3 else 0; l = int(sys.argv[4]) if len(sys.argv) > 4 else 4000
    sysm = next((text(m['content']) for m in r['messages'] if m['role'] in ('system','developer')), '')
    print(sysm[s:s+l])
elif cmd == 'ans':
    i = sys.argv[2]; a = json.loads(sys.argv[3])
    tmp = f'{Q}/{i}.resp.json.tmp'; json.dump(a, open(tmp, 'w'), ensure_ascii=False); os.rename(tmp, f'{Q}/{i}.resp.json'); print('answered', i)
elif cmd == 'toolout':
    # toolout ID [grep]: full text of the tool results after the last assistant message
    r = load(sys.argv[2]); g = sys.argv[3] if len(sys.argv) > 3 else None
    msgs = r['messages']; k = max(i for i, m in enumerate(msgs) if m['role'] == 'assistant')
    for m in msgs[k+1:]:
        if m['role'] == 'tool':
            t = text(m.get('content'))
            if g:
                try:
                    d = json.loads(t); items = d.get('data') if isinstance(d, dict) else d
                    if isinstance(items, list): t = json.dumps([x for x in items if g in json.dumps(x)], ensure_ascii=False)
                except Exception: pass
            print('--', t[:6000])
