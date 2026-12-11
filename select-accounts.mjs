#!/usr/bin/env node
import { existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const ASIDE_DIR = path.join(homedir(), '.aside');
const U_DIR = path.join(ASIDE_DIR, 'u');

function readJsonSafe(p) {
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
}

function loadAccountLabels() {
  const raw = readJsonSafe(path.join(ASIDE_DIR, 'accounts.json'));
  const map = new Map();
  if (!raw) return map;
  const list = Array.isArray(raw) ? raw : Array.isArray(raw.accounts) ? raw.accounts : Object.entries(raw).map(([k, v]) => ({ id: k, ...(typeof v === 'object' ? v : {}) }));
  for (const a of list) {
    const id = String(a?.id ?? a?.userId ?? a?.index ?? '');
    if (!id) continue;
    const label = [a.name, a.email].filter(Boolean).join(' / ') || a.label || a.displayName || '';
    if (label) map.set(id, label);
  }
  return map;
}

function discoverProfiles() {
  if (!existsSync(U_DIR)) return [];
  const labels = loadAccountLabels();
  return readdirSync(U_DIR, { withFileTypes: true })
    .filter(d => d.isDirectory() && /^\d+$/.test(d.name))
    .sort((a, b) => Number(a.name) - Number(b.name))
    .map(d => {
      const mfile = path.join(U_DIR, d.name, 'models.json');
      const models = readJsonSafe(mfile);
      const connected = Boolean(models?.providers?.['agy-cli']);
      return { id: d.name, label: labels.get(d.name) || '', connected, modelsFile: mfile };
    });
}

function defaultProviderConfig(baseUrl) {
  return {
    name: 'Agy Cli',
    api: 'openai-completions',
    baseUrl,
    apiKey: 'agy-local',
    models: [
      { id: 'gemini-4-neon', name: 'Gemini 4 Neon', reasoning: true, input: ['text', 'image'], contextWindow: 1000000, maxTokens: 65536, thinkingLevelMap: { off: 'low', minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'xhigh' } },
      { id: 'hydrogen', name: 'Gemini 4 Hydrogen', reasoning: true, input: ['text', 'image'], contextWindow: 1000000, maxTokens: 65536, thinkingLevelMap: { off: 'low', minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'xhigh' } },
      { id: 'argon', name: 'Gemini 4 Argon', reasoning: true, input: ['text', 'image'], contextWindow: 1000000, maxTokens: 65536, thinkingLevelMap: { off: 'low', minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'xhigh' } },
      { id: 'carbon', name: 'Gemini 4 Carbon', reasoning: true, input: ['text', 'image'], contextWindow: 1000000, maxTokens: 65536, thinkingLevelMap: { off: 'low', minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'xhigh' } },
      { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash', reasoning: true, input: ['text', 'image'], contextWindow: 1000000, maxTokens: 65536, thinkingLevelMap: { off: 'low', minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'xhigh' } },
    ],
  };
}

async function promptMultiSelect(profiles) {
  const selected = new Set(profiles.filter(p => p.connected).map(p => p.id));
  if (selected.size === 0 && profiles.length > 0) selected.add(profiles[0].id);

  if (process.env.ASIDE_PROFILES) {
    const wanted = new Set(process.env.ASIDE_PROFILES.split(',').map(s => s.trim()).filter(Boolean));
    return profiles.filter(p => wanted.has(p.id)).map(p => p.id);
  }

  let input = process.stdin;
  let openedTty = false;
  if (!input.isTTY) {
    try {
      const fd = openSync('/dev/tty', 'r');
      input = new (await import('node:tty')).ReadStream(fd);
      openedTty = true;
    } catch {
      return [...selected];
    }
  }

  const C = {
    reset: '\x1b[0m', dim: '\x1b[2m', cyan: '\x1b[36m', green: '\x1b[32m', yellow: '\x1b[33m', bold: '\x1b[1m',
  };

  let cursor = 0;
  let renderedLines = 0;
  const out = process.stdout;
  out.write('\x1b[?25l');

  const render = (done = false) => {
    if (renderedLines > 0) out.write(`\x1b[${renderedLines}A\x1b[0J`);
    const lines = [];
    if (done) {
      const names = profiles.filter(p => selected.has(p.id)).map(p => `u/${p.id}${p.label ? ` (${p.label})` : ''}`);
      lines.push(`${C.green}◇${C.reset}  ${C.bold}연결할 Aside 계정${C.reset}`);
      lines.push(`${C.dim}│${C.reset}  ${names.length ? names.join(', ') : '선택 없음'}`);
    } else {
      lines.push(`${C.cyan}◆${C.reset}  ${C.bold}연결할 Aside 계정을 선택하세요${C.reset} ${C.dim}(↑↓ 이동, Space 선택, a 전체, Enter 확인)${C.reset}`);
      for (let i = 0; i < profiles.length; i++) {
        const p = profiles[i];
        const active = i === cursor;
        const checked = selected.has(p.id);
        const pointer = active ? `${C.cyan}❯${C.reset}` : ' ';
        const box = checked ? `${C.green}◉${C.reset}` : `${C.dim}◯${C.reset}`;
        const name = active ? `${C.bold}u/${p.id}${C.reset}` : `u/${p.id}`;
        const label = p.label ? ` ${C.dim}(${p.label})${C.reset}` : '';
        const tag = p.connected ? ` ${C.yellow}[연결됨]${C.reset}` : '';
        lines.push(`${C.dim}│${C.reset} ${pointer} ${box} ${name}${label}${tag}`);
      }
      lines.push(`${C.dim}└${C.reset}  ${C.dim}${selected.size}개 선택됨${C.reset}`);
    }
    out.write(lines.join('\n') + '\n');
    renderedLines = lines.length;
  };

  return new Promise((resolve, reject) => {
    readline.emitKeypressEvents(input);
    input.setRawMode(true);
    input.resume();
    render(false);

    const cleanup = () => {
      input.removeListener('keypress', onKey);
      try { input.setRawMode(false); } catch {}
      if (openedTty) input.destroy();
      else input.pause();
      out.write('\x1b[?25h');
    };

    const onKey = (_, key) => {
      if (!key) return;
      if ((key.ctrl && key.name === 'c') || key.name === 'q' || key.name === 'escape') {
        cleanup();
        out.write(`${C.dim}│${C.reset}  설치가 취소되었습니다.\n`);
        reject(new Error('cancelled'));
        return;
      }
      if (key.name === 'up' || key.name === 'k') cursor = (cursor - 1 + profiles.length) % profiles.length;
      else if (key.name === 'down' || key.name === 'j') cursor = (cursor + 1) % profiles.length;
      else if (key.name === 'space') {
        const id = profiles[cursor].id;
        if (selected.has(id)) selected.delete(id); else selected.add(id);
      } else if (key.name === 'a') {
        if (selected.size === profiles.length) selected.clear();
        else profiles.forEach(p => selected.add(p.id));
      } else if (key.name === 'return' || key.name === 'enter') {
        render(true);
        cleanup();
        resolve(profiles.filter(p => selected.has(p.id)).map(p => p.id));
        return;
      }
      render(false);
    };

    input.on('keypress', onKey);
  });
}

const args = process.argv.slice(2);
const getArg = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };

const mode = args.includes('--apply') ? 'apply' : 'select';
const profiles = discoverProfiles();

if (mode === 'select') {
  const outFile = getArg('--out');
  if (!profiles.length) {
    console.log('안내: ~/.aside/u 아래에서 기존 Aside 계정을 찾지 못했습니다. 서버만 설치합니다.');
    if (outFile) writeFileSync(outFile, '');
    process.exit(0);
  }
  try {
    const picked = await promptMultiSelect(profiles);
    if (outFile) writeFileSync(outFile, picked.join(','));
  } catch {
    process.exit(130);
  }
} else {
  const port = getArg('--port') || '8317';
  const ids = (getArg('--profiles') || '').split(',').map(s => s.trim()).filter(Boolean);
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  for (const id of ids) {
    const dir = path.join(U_DIR, id);
    const mfile = path.join(dir, 'models.json');
    mkdirSync(dir, { recursive: true });
    const data = readJsonSafe(mfile) || {};
    if (!data.providers || typeof data.providers !== 'object') data.providers = {};
    if (data.providers['agy-cli']) {
      data.providers['agy-cli'].baseUrl = baseUrl;
    } else {
      data.providers['agy-cli'] = defaultProviderConfig(baseUrl);
    }
    writeFileSync(mfile, JSON.stringify(data, null, 2) + '\n');
    console.log(`- u/${id}: ${mfile} 등록 완료`);
  }
}
