// Aside <-> agy CLI bridge.
// Exposes an OpenAI-compatible /v1/chat/completions endpoint on localhost and answers
// it by driving the Antigravity CLI (`agy`) in headless stream-json mode, so Aside can
// use the Antigravity subscription the same way it uses Claude/ChatGPT subscriptions.
import http from 'node:http';
import { spawn, execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, statSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import path from 'node:path';

const PORT = Number(process.env.PORT || 8317);
function findAgy() {
  if (process.env.AGY_BIN) return process.env.AGY_BIN;
  const dirs = [...(process.env.PATH || '').split(':').filter(Boolean), `${process.env.HOME}/.local/bin`, '/opt/homebrew/bin', '/usr/local/bin'];
  for (const d of dirs) { const p = path.join(d, 'agy'); if (existsSync(p)) return p; }
  return `${process.env.HOME}/.local/bin/agy`;
}
const AGY = findAgy();
// Empty working dir: agy never sees the user's files even if a native tool slipped through.
const WORK_DIR = new URL('./work/', import.meta.url).pathname;
// agy silently cuts the tail of a single input message above ~200KB (measured with 1.5.16),
// so larger deltas are sent as several acknowledged turns.
const CHUNK_CHARS = 120_000;
const MAX_SESSIONS = 8;
const IDLE_MS = 30 * 60_000;
const EFFORTS = ['low', 'medium', 'high', 'xhigh'];

const IMG_DIR = `${WORK_DIR}imgs/`;
const GATE_LOG = new URL('./gate.log', import.meta.url).pathname;
mkdirSync(IMG_DIR, { recursive: true });

function cleanupFiles() {
  const cutoff = Date.now() - 24 * 60 * 60_000;
  try {
    for (const name of readdirSync(IMG_DIR)) {
      const p = path.join(IMG_DIR, name);
      try { if (statSync(p).mtimeMs < cutoff) unlinkSync(p); } catch {}
    }
  } catch {}
  try { if (statSync(GATE_LOG).size > 1_048_576) truncateSync(GATE_LOG, 0); } catch {}
}
cleanupFiles();
setInterval(cleanupFiles, 6 * 60 * 60_000).unref();
// agy runs with --dangerously-skip-permissions; this workspace hook is what limits its
// native tools to image viewing/generation (see gate.mjs).
mkdirSync(`${WORK_DIR}.agents`, { recursive: true });
writeFileSync(`${WORK_DIR}.agents/hooks.json`, JSON.stringify({ 'aside-gate': { PreToolUse: [{ matcher: '*',
  hooks: [{ command: `${process.execPath} ${new URL('./gate.mjs', import.meta.url).pathname}`, timeout: 10 }] }] } }));
const log = (...a) => console.log(new Date().toISOString(), ...a);

// ---------- model variants ----------
let variants = []; // e.g. ["gemini-4-neon-high", ...] from `agy models`
function loadVariants() {
  execFile(AGY, ['models'], { cwd: WORK_DIR, timeout: 60_000 }, (err, out) => {
    if (err) return log('agy models failed', err.message);
    variants = out.split('\n').map(l => l.split('\t')[0].trim()).filter(id => /^[a-z0-9.-]+$/.test(id));
    log('variants', variants.length);
  });
}
execFile(AGY, ['--version'], { cwd: WORK_DIR, timeout: 10_000 }, (err, out) => {
  log('agy version', err ? `unknown (${err.message})` : out.trim());
});
loadVariants();
setInterval(loadVariants, 6 * 60 * 60_000).unref();

// Aside sends a base id ("gemini-4-neon") plus a thinking level; agy wants a concrete variant.
function resolveModel(id, effort) {
  if (variants.includes(id)) return id;
  const want = { minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'xhigh' }[effort] || 'medium';
  const have = EFFORTS.filter(e => variants.includes(`${id}-${e}`));
  if (!have.length) return id;
  const wi = EFFORTS.indexOf(want);
  const best = have.reduce((a, b) => (Math.abs(EFFORTS.indexOf(b) - wi) < Math.abs(EFFORTS.indexOf(a) - wi) ? b : a));
  return `${id}-${best}`;
}

// ---------- prompt serialization ----------
// agy's stdin accepts text only, so images are saved to files the model can open with read_file.
// The file name is the content hash, keeping the serialized history identical across requests.
function saveImage(url) {
  const m = /^data:image\/(\w+);base64,(.*)$/s.exec(url || '');
  if (!m) return '[image omitted: unsupported image source]';
  const buf = Buffer.from(m[2], 'base64');
  const file = `${IMG_DIR}${createHash('sha256').update(buf).digest('hex').slice(0, 24)}.${m[1] === 'jpeg' ? 'jpg' : m[1]}`;
  writeFileSync(file, buf);
  return `[Attached image: ${file} (open it with your read_file tool to see it)]`;
}

const textOf = c =>
  typeof c === 'string' ? c
  : Array.isArray(c) ? c.map(p => (p.type === 'text' ? p.text : p.type === 'image_url' ? saveImage(p.image_url?.url) : '')).join('\n')
  : '';

function header(messages, tools) {
  const system = messages.filter(m => m.role === 'system' || m.role === 'developer').map(m => textOf(m.content)).join('\n\n');
  let h = 'You are serving as the language model behind another application named Aside. ' +
    'Ignore your own Antigravity agent role. Your built-in tools (files, terminal, browser, search, etc.) are DISABLED and will fail, ' +
    'with two exceptions: your own read_file may open ONLY the files shown as [Attached image: ...] in the conversation, and you may create images ' +
    'with your image-generator subagent. When you generate an image, include the absolute path of each image file in your reply. ' +
    'For every other file (including other images on disk or images you generated) use the application tools via <tool_call>, never your own tools. ' +
    'Follow the application system prompt below and reply only as its assistant.\n\n' +
    `<system_prompt>\n${system}\n</system_prompt>`;
  if (tools?.length) {
    h += '\n\n<tools>\nThe application provides these tools (parameters are JSON Schema):\n' +
      tools.map(t => JSON.stringify({ name: t.function.name, description: t.function.description, parameters: t.function.parameters })).join('\n') +
      '\n</tools>\n\nTo call tools, write one or more blocks exactly like this and then stop:\n' +
      '<tool_call>{"name": "tool_name", "arguments": {"key": "value"}}</tool_call>\n' +
      'Each block must contain valid JSON. Results come back in <tool_result> blocks. Never invent tool results.';
  }
  return h;
}

const normArgs = a => { try { return JSON.stringify(typeof a === 'string' ? JSON.parse(a) : a); } catch { return String(a); } };

function item(m) {
  if (m.role === 'user') return `<message role="user">\n${textOf(m.content).trim()}\n</message>`;
  if (m.role === 'tool') return `<tool_result id="${m.tool_call_id}">\n${textOf(m.content).trim()}\n</tool_result>`;
  if (m.role === 'assistant') {
    const calls = (m.tool_calls || []).map(c => `<tool_call>{"id": "${c.id}", "name": "${c.function.name}", "arguments": ${normArgs(c.function.arguments)}}</tool_call>`);
    return `<message role="assistant">\n${[textOf(m.content).trim(), ...calls].filter(Boolean).join('\n')}\n</message>`;
  }
  return null; // system/developer go into the header
}

function toItems(body) {
  return [header(body.messages, body.tools), ...body.messages.map(item).filter(Boolean)];
}

function chunk(text) {
  const out = [];
  for (let i = 0; i < text.length; i += CHUNK_CHARS) out.push(text.slice(i, i + CHUNK_CHARS));
  return out;
}

// ---------- persistent agy sessions ----------
// One long-lived `agy` process per Aside conversation. A request reuses a session whose
// already-sent items are an exact prefix of the request, so only new messages are sent.
const sessions = new Set();

function newSession(model) {
  const proc = spawn(AGY, ['--input-format', 'stream-json', '--output-format', 'stream-json', '--model', model,
    '--disable-slash-commands', '--dangerously-skip-permissions',
    // Backup in case the hook is not loaded: deny rules still apply under skip-permissions.
    '--settings', '{"permissions":{"deny":["command(*)","write_file(*)","read_url(*)","execute_url(*)","mcp(*)"]}}', '-p', ''],
    { cwd: WORK_DIR, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  const s = { proc, model, sent: [], busy: false, last: Date.now(), onEvent: null, dead: false };
  let buf = '';
  proc.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      let ev; try { ev = JSON.parse(line); } catch { continue; }
      s.onEvent?.(ev);
    }
  });
  proc.stderr.on('data', d => log('agy stderr', String(d).trim().slice(0, 300)));
  proc.on('exit', code => { s.dead = true; sessions.delete(s); s.onEvent?.({ event: 'exit', code }); });
  sessions.add(s);
  log('session start', model, proc.pid);
  return s;
}

function kill(s) {
  sessions.delete(s);
  s.dead = true;
  try { process.kill(-s.proc.pid, 'SIGTERM'); } catch {}
}

// Send one user turn and stream its events; resolves with the turn result.
function turn(s, text, onDelta, onStep) {
  return new Promise((resolve, reject) => {
    s.onEvent = ev => {
      if (ev.event === 'step_update') {
        onStep?.(ev.step_update);
        if (ev.step_update.step_type === 'agent_response' && ev.step_update.text_delta) onDelta?.(ev.step_update.text_delta);
      } else if (ev.event === 'result') { s.onEvent = null; ev.result.status === 'ERROR' ? reject(new Error(ev.result.error || 'agy error')) : resolve(ev.result); }
      else if (ev.event === 'exit') reject(new Error(`agy exited (${ev.code})`));
    };
    s.proc.stdin.write(JSON.stringify({ event: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n');
  });
}

function pickSession(model, items) {
  let best = null;
  for (const s of sessions) {
    if (s.busy || s.dead || s.model !== model || s.sent.length >= items.length) continue;
    if (s.sent.every((x, i) => x === items[i]) && (!best || s.sent.length > best.sent.length)) best = s;
  }
  if (best) return best;
  // Keep the pool bounded: drop the least recently used idle session.
  const idle = [...sessions].filter(s => !s.busy).sort((a, b) => a.last - b.last);
  while (sessions.size >= MAX_SESSIONS && idle.length) kill(idle.shift());
  return newSession(model);
}

setInterval(() => { for (const s of sessions) if (!s.busy && Date.now() - s.last > IDLE_MS) kill(s); }, 60_000).unref();

// ---------- tool-call parsing ----------
const OPEN = '<' + 'tool_call>';
const CLOSE = '</' + 'tool_call>';

// Ignore tool_call tags inside fenced code blocks (```) or inline code (`).
function scanToolCalls(text) {
  const matches = [];
  const bad = [];
  let inFence = false;
  let inInline = false;
  let holdAt = -1;
  for (let i = 0; i < text.length; i++) {
    if (!inInline && text.startsWith('```', i)) { inFence = !inFence; i += 2; continue; }
    if (!inFence && text[i] === '`') { inInline = !inInline; continue; }
    if (inFence || inInline) continue;
    if (text.startsWith(OPEN, i)) {
      let j = i + OPEN.length;
      while (j < text.length && /\s/.test(text[j])) j++;
      let end = -1;
      if (text[j] === '{') {
        let depth = 0, inStr = false, esc = false;
        for (; j < text.length; j++) {
          const ch = text[j];
          if (esc) { esc = false; continue; }
          if (inStr) { if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
          if (ch === '"') inStr = true;
          else if (ch === '{') depth++;
          else if (ch === '}' && --depth === 0) { j++; break; }
        }
        while (j < text.length && /\s/.test(text[j])) j++;
        if (depth === 0 && text.startsWith(CLOSE, j)) end = j;
        else end = text.indexOf(CLOSE, i + OPEN.length);
      } else {
        end = text.indexOf(CLOSE, i + OPEN.length);
      }
      if (end < 0) { holdAt = i; break; }
      const raw = text.slice(i + OPEN.length, end).trim();
      try {
        const j = JSON.parse(raw);
        if (j && typeof j.name === 'string') {
          matches.push({ start: i, end: end + CLOSE.length, name: j.name, arguments: JSON.stringify(j.arguments ?? {}) });
        } else if (raw.startsWith('{')) {
          bad.push({ start: i, end: end + CLOSE.length, raw });
        }
      } catch {
        log('bad tool_call json', raw.slice(0, 200));
        if (raw.startsWith('{')) bad.push({ start: i, end: end + CLOSE.length, raw });
      }
      i = end + CLOSE.length - 1;
    }
  }
  if (holdAt < 0 && !inFence && !inInline) {
    for (let k = Math.min(OPEN.length - 1, text.length); k > 0; k--) {
      if (OPEN.startsWith(text.slice(-k))) { holdAt = text.length - k; break; }
    }
  }
  return { matches, bad, holdAt };
}

function parseCalls(text) {
  const { matches, bad } = scanToolCalls(text);
  const calls = matches.map(m => ({ id: `call_${randomUUID().replace(/-/g, '').slice(0, 24)}`, type: 'function', function: { name: m.name, arguments: m.arguments } }));
  const skip = [...matches, ...bad].sort((a, b) => a.start - b.start);
  let content = '', pos = 0;
  for (const s of skip) { content += text.slice(pos, s.start); pos = s.end; }
  content += text.slice(pos);
  return { content: content.trim(), calls, bad };
}

// ---------- HTTP ----------
async function complete(body, res, req) {
  const model = resolveModel(body.model, body.reasoning_effort);
  const items = toItems(body);
  const s = pickSession(model, items);
  const reused = s.sent.length > 0;
  s.busy = true;
  const id = `chatcmpl-${randomUUID()}`;
  const stream = !!body.stream;
  const sse = obj => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  const chunkObj = (delta, finish = null) => ({ id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] });

  let finished = false;
  // Aside Stop closes the connection: abort the agy turn so it doesn't keep running.
  res.on('close', () => { if (!finished) { log('client closed, killing session', s.proc.pid); kill(s); } });
  let ping;
  if (stream) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    sse(chunkObj({ role: 'assistant', content: '' }));
    ping = setInterval(() => res.write(': ping\n\n'), 5000);
  }

  let lastStatus = '';
  const status = msg => {
    if (!stream || !msg || msg === lastStatus) return;
    lastStatus = msg;
    sse(chunkObj({ reasoning_content: `${msg}\n` }));
  };
  const onStep = su => {
    if (su.step_type === 'tool' && su.state === 'ACTIVE') {
      if (su.tool_name === 'read_file' || su.tool_name === 'view_file') status('첨부 이미지 확인 중');
      else if (su.tool_name === 'invoke_subagent' || su.tool_name === 'generate_image') status('이미지 생성 중');
      else if (su.tool_name === 'manage_subagents' || su.tool_name === 'wait' || su.tool_name === 'wait_5_seconds') status('이미지 생성 대기 중');
      else status(`내부 도구 확인 중 (${su.tool_name})`);
    } else if (su.step_type === 'tool' && su.state === 'DONE' && ['read_file', 'view_file', 'invoke_subagent', 'generate_image'].includes(su.tool_name)) {
      status('응답 정리 중');
    }
  };
  const delta = items.slice(s.sent.length).join('\n\n');
  const parts = chunk(delta);
  log(`request model=${model} reused=${reused} items=${items.length} deltaChars=${delta.length} parts=${parts.length}`);
  const t0 = Date.now();
  try {
    if (!reused) status(`새 agy 세션 시작 (${model})`);
    for (let i = 0; i < parts.length - 1; i++) {
      status(`문맥 전달 중 (${i + 1}/${parts.length})`);
      await turn(s, `[Context part ${i + 1} of ${parts.length}. More follows. Reply only: OK]\n${parts[i]}`);
    }
    status(parts.length > 1 ? `문맥 전달 중 (${parts.length}/${parts.length}), 응답 생성 중` : `응답 생성 중 (${model})`);
    const last = parts[parts.length - 1] + '\n\n[Reply now as the assistant to the latest message. For tool calls use <tool_call> blocks.]';
    let text = '', streamed = 0;
    const onDelta = d => {
      text += d;
      if (!stream) return;
      // Stream plain text live, holding back only unclosed or matched/bad tool calls outside code.
      const { matches, bad, holdAt } = scanToolCalls(text);
      if (matches.length || bad.length || holdAt >= 0) status('Aside 도구 호출 준비 중');
      const first = Math.min(matches[0]?.start ?? Infinity, bad[0]?.start ?? Infinity);
      const cut = first < Infinity ? first : (holdAt >= 0 ? holdAt : text.length);
      if (cut > streamed) { sse(chunkObj({ content: text.slice(streamed, cut) })); streamed = cut; }
    };
    let result = await turn(s, last, onDelta, onStep);
    if (!text.trim() && result.denied_actions?.length) {
      log('native tool denied, nudging', JSON.stringify(result.denied_actions));
      status('Aside 도구 사용으로 전환 중');
      result = await turn(s, 'Your built-in tools are disabled. Answer directly, or use the <tool_call> format with the application tools listed in <tools>.', onDelta, onStep);
    }
    let { content, calls, bad } = parseCalls(text);
    if (bad.length) {
      log('retrying bad tool_call json', bad.length);
      status('도구 호출 JSON 형식 복구 중');
      let retryText = '';
      result = await turn(s,
        `${bad.length} <tool_call> block(s) had invalid JSON and could not be parsed. Re-emit ONLY the failed <tool_call> block(s) with valid JSON (escape newlines as \\n and quotes as \\" inside JSON strings).`,
        d => { retryText += d; }, onStep);
      const retried = parseCalls(retryText);
      calls = [...calls, ...retried.calls];
      if (!calls.length && !content && retried.content) content = retried.content;
    }
    s.sent = [...items, item({ role: 'assistant', content, tool_calls: calls })];
    const usage = { prompt_tokens: result.usage?.input_tokens || 0, completion_tokens: result.usage?.output_tokens || 0, total_tokens: result.usage?.total_tokens || 0 };
    log(`done ${((Date.now() - t0) / 1000).toFixed(1)}s chars=${text.length} calls=${calls.length}`);
    finished = true;
    if (stream) {
      const rest = content.slice(streamed);
      if (rest) sse(chunkObj({ content: rest }));
      if (calls.length) sse(chunkObj({ tool_calls: calls.map((c, index) => ({ index, ...c })) }));
      sse({ ...chunkObj({}, calls.length ? 'tool_calls' : 'stop'), usage });
      res.end('data: [DONE]\n\n');
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ id, object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: body.model, usage,
        choices: [{ index: 0, finish_reason: calls.length ? 'tool_calls' : 'stop', message: { role: 'assistant', content: content || null, ...(calls.length && { tool_calls: calls }) } }] }));
    }
  } catch (e) {
    finished = true;
    log('error', e.message);
    kill(s);
    if (stream) { sse({ error: { message: `agy: ${e.message}`, type: 'server_error' } }); res.end(); }
    else { res.writeHead(502, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: { message: `agy: ${e.message}` } })); }
  } finally {
    clearInterval(ping);
    s.busy = false;
    s.last = Date.now();
  }
}

http.createServer((req, res) => {
  if (req.method === 'GET' && req.url.startsWith('/v1/models')) {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ object: 'list', data: variants.map(id => ({ id, object: 'model', owned_by: 'agy' })) }));
  }
  if (req.method === 'POST' && req.url.startsWith('/v1/chat/completions')) {
    let raw = '';
    req.on('data', d => (raw += d));
    req.on('end', () => {
      let body;
      try { body = JSON.parse(raw); } catch { res.writeHead(400); return res.end('bad json'); }
      complete(body, res, req);
    });
    return;
  }
  res.writeHead(404); res.end();
}).listen(PORT, '127.0.0.1', () => log(`aside-agy-bridge on http://127.0.0.1:${PORT}`));

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { for (const s of sessions) kill(s); process.exit(0); });
