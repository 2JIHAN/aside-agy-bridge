#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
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

const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const WANT_EFFORT = { off: 'low', minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'xhigh' };

function findAgy(explicit) {
  if (explicit && existsSync(explicit)) return explicit;
  if (process.env.AGY_BIN && existsSync(process.env.AGY_BIN)) return process.env.AGY_BIN;
  const dirs = [...(process.env.PATH || '').split(':').filter(Boolean), path.join(homedir(), '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin'];
  for (const d of dirs) {
    const p = path.join(d, 'agy');
    if (existsSync(p)) return p;
  }
  return null;
}

function buildThinkingMap(efforts) {
  const have = EFFORTS.filter(e => efforts.has(e));
  const map = {};
  for (const [level, want] of Object.entries(WANT_EFFORT)) {
    const wi = EFFORTS.indexOf(want);
    map[level] = have.reduce((a, b) => (Math.abs(EFFORTS.indexOf(b) - wi) < Math.abs(EFFORTS.indexOf(a) - wi) ? b : a));
  }
  return map;
}

function discoverAgyModels(agyBin) {
  if (!agyBin) return [];
  let out = '';
  try {
    out = execFileSync(agyBin, ['models'], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return [];
  }
  const groups = new Map();
  for (const line of out.split('\n')) {
    const [rawId = '', rawName = ''] = line.split('\t');
    const id = rawId.trim();
    if (!/^[a-z0-9.-]+$/.test(id)) continue;
    const m = /^(.*)-(low|medium|high|xhigh)$/.exec(id);
    const baseId = m ? m[1] : id;
    if (/orchestrator/i.test(baseId)) continue;
    const effort = m ? m[2] : null;
    const cleanName = (m ? rawName.replace(/\s*\((Low|Medium|High|XHigh)\)\s*$/i, '') : rawName).trim() || baseId;
    if (!groups.has(baseId)) groups.set(baseId, { id: baseId, name: cleanName, efforts: new Set() });
    if (effort) groups.get(baseId).efforts.add(effort);
  }
  return [...groups.values()].map(g => {
    const base = { id: g.id, name: g.name, reasoning: g.efforts.size > 0, input: ['text', 'image'], contextWindow: 1000000, maxTokens: 65536 };
    if (g.efforts.size > 0) base.thinkingLevelMap = buildThinkingMap(g.efforts);
    return base;
  });
}

function fallbackModels() {
  const map = { off: 'low', minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'xhigh' };
  return [
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', reasoning: true, input: ['text', 'image'], contextWindow: 1000000, maxTokens: 65536, thinkingLevelMap: map },
    { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', reasoning: true, input: ['text', 'image'], contextWindow: 1000000, maxTokens: 65536, thinkingLevelMap: map },
    { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', reasoning: true, input: ['text', 'image'], contextWindow: 1000000, maxTokens: 65536, thinkingLevelMap: map },
  ];
}

function defaultProviderConfig(baseUrl, models) {
  return {
    name: 'Agy Cli',
    api: 'openai-completions',
    baseUrl,
    apiKey: 'agy-local',
    models: models.length ? models : fallbackModels(),
  };
}

async function promptMultiSelect({ title, doneTitle, items, initialSelected, envVar }) {
  const selected = new Set(initialSelected);

  if (envVar && process.env[envVar]) {
    const wanted = new Set(process.env[envVar].split(',').map(s => s.trim()).filter(Boolean));
    return items.filter(x => wanted.has(x.id)).map(x => x.id);
  }

  let input = process.stdin;
  let openedTty = false;
  if (!input.isTTY) {
    try {
      const fd = openSync('/dev/tty', 'r');
      input = new (await import('node:tty')).ReadStream(fd);
      openedTty = true;
    } catch {
      return items.filter(x => selected.has(x.id)).map(x => x.id);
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
      const names = items.filter(x => selected.has(x.id)).map(x => x.summary || x.name);
      lines.push(`${C.green}◇${C.reset}  ${C.bold}${doneTitle}${C.reset}`);
      lines.push(`${C.dim}│${C.reset}  ${names.length ? names.join(', ') : '선택 없음'}`);
    } else {
      lines.push(`${C.cyan}◆${C.reset}  ${C.bold}${title}${C.reset} ${C.dim}(↑↓ 이동, Space 선택, a 전체, Enter 확인)${C.reset}`);
      for (let i = 0; i < items.length; i++) {
        const x = items[i];
        const active = i === cursor;
        const checked = selected.has(x.id);
        const pointer = active ? `${C.cyan}❯${C.reset}` : ' ';
        const box = checked ? `${C.green}◉${C.reset}` : `${C.dim}◯${C.reset}`;
        const name = active ? `${C.bold}${x.name}${C.reset}` : x.name;
        const detail = x.detail ? ` ${C.dim}(${x.detail})${C.reset}` : '';
        const tag = x.tag ? ` ${C.yellow}${x.tag}${C.reset}` : '';
        lines.push(`${C.dim}│${C.reset} ${pointer} ${box} ${name}${detail}${tag}`);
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
      if (key.name === 'up' || key.name === 'k') cursor = (cursor - 1 + items.length) % items.length;
      else if (key.name === 'down' || key.name === 'j') cursor = (cursor + 1) % items.length;
      else if (key.name === 'space') {
        const id = items[cursor].id;
        if (selected.has(id)) selected.delete(id); else selected.add(id);
      } else if (key.name === 'a') {
        if (selected.size === items.length) selected.clear();
        else items.forEach(x => selected.add(x.id));
      } else if (key.name === 'return' || key.name === 'enter') {
        render(true);
        cleanup();
        resolve(items.filter(x => selected.has(x.id)).map(x => x.id));
        return;
      }
      render(false);
    };

    input.on('keypress', onKey);
  });
}

const args = process.argv.slice(2);
const getArg = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };

const mode = args.includes('--sync') ? 'sync' : args.includes('--apply') ? 'apply' : 'select';
const profiles = discoverProfiles();

if (mode === 'select') {
  const outFile = getArg('--out');
  const modelsOutFile = getArg('--models-out');
  if (!profiles.length) {
    console.log('안내: ~/.aside/u 아래에서 기존 Aside 계정을 찾지 못했습니다. 서버만 설치합니다.');
    if (outFile) writeFileSync(outFile, '');
    if (modelsOutFile) writeFileSync(modelsOutFile, '');
    process.exit(0);
  }
  try {
    const initialProfiles = profiles.filter(p => p.connected).map(p => p.id);
    if (!initialProfiles.length) initialProfiles.push(profiles[0].id);
    const pickedProfiles = await promptMultiSelect({
      title: '연결할 Aside 계정을 선택하세요',
      doneTitle: '연결할 Aside 계정',
      items: profiles.map(p => ({
        id: p.id,
        name: `u/${p.id}`,
        detail: p.label,
        tag: p.connected ? '[연결됨]' : '',
        summary: `u/${p.id}${p.label ? ` (${p.label})` : ''}`,
      })),
      initialSelected: initialProfiles,
      envVar: 'ASIDE_PROFILES',
    });
    if (outFile) writeFileSync(outFile, pickedProfiles.join(','));

    if (modelsOutFile) {
      const agyBin = findAgy(getArg('--agy'));
      const models = discoverAgyModels(agyBin);
      if (pickedProfiles.length && models.length) {
        const existing = new Set();
        for (const pid of pickedProfiles) {
          const m = readJsonSafe(path.join(U_DIR, pid, 'models.json'))?.providers?.['agy-cli']?.models || [];
          m.forEach(x => existing.add(x.id));
        }
        const initialModels = models.filter(m => (existing.size ? existing.has(m.id) : true)).map(m => m.id);
        const pickedModels = await promptMultiSelect({
          title: '등록할 agy 모델을 선택하세요',
          doneTitle: '등록할 agy 모델',
          items: models.map(m => ({ id: m.id, name: m.name, detail: m.id, summary: m.name })),
          initialSelected: initialModels,
          envVar: 'ASIDE_MODELS',
        });
        writeFileSync(modelsOutFile, pickedModels.join(','));
      } else {
        writeFileSync(modelsOutFile, '');
      }
    }
  } catch {
    process.exit(130);
  }
} else if (mode === 'sync') {
  const agyBin = findAgy(getArg('--agy'));
  const discovered = discoverAgyModels(agyBin);
  if (!discovered.length) {
    console.error('오류: agy models 목록을 가져오지 못했습니다.');
    process.exit(1);
  }
  const connected = profiles.filter(p => p.connected);
  if (!connected.length) {
    console.log('동기화할 연결된 Aside 계정이 없습니다.');
    process.exit(0);
  }
  for (const p of connected) {
    const data = readJsonSafe(p.modelsFile) || {};
    data.providers['agy-cli'].models = discovered;
    writeFileSync(p.modelsFile, JSON.stringify(data, null, 2) + '\n');
    console.log(`- u/${p.id}: ${p.modelsFile} 동기화 완료 (모델 ${discovered.length}개)`);
  }
} else {
  const port = getArg('--port') || '8317';
  const ids = (getArg('--profiles') || '').split(',').map(s => s.trim()).filter(Boolean);
  const wantedModels = new Set((getArg('--models') || '').split(',').map(s => s.trim()).filter(Boolean));
  const agyBin = findAgy(getArg('--agy'));
  const discoveredAll = discoverAgyModels(agyBin);
  const discovered = wantedModels.size ? discoveredAll.filter(m => wantedModels.has(m.id)) : discoveredAll;
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  for (const id of ids) {
    const dir = path.join(U_DIR, id);
    const mfile = path.join(dir, 'models.json');
    mkdirSync(dir, { recursive: true });
    const data = readJsonSafe(mfile) || {};
    if (!data.providers || typeof data.providers !== 'object') data.providers = {};
    if (data.providers['agy-cli']) {
      data.providers['agy-cli'].baseUrl = baseUrl;
      if (discovered.length) data.providers['agy-cli'].models = discovered;
    } else {
      data.providers['agy-cli'] = defaultProviderConfig(baseUrl, discovered);
    }
    writeFileSync(mfile, JSON.stringify(data, null, 2) + '\n');
    const count = data.providers['agy-cli'].models.length;
    console.log(`- u/${id}: ${mfile} 등록 완료 (모델 ${count}개)`);
  }
}
