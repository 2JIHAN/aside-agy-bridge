// agy PreToolUse hook: the only native agy actions allowed through the Aside bridge are
// viewing images the bridge saved and generating images. Everything else is denied, so
// file, terminal, browser and network work stays with Aside's own permission-checked tools.
// agy treats a failing hook as a denial (verified with 1.5.16), so a crash here fails closed.
import { appendFileSync } from 'node:fs';

const IMG_DIR = new URL('./work/imgs/', import.meta.url).pathname;
const LOG = new URL('./gate.log', import.meta.url).pathname;
const ALWAYS = ['generate_image', 'manage_subagents', 'wait', 'wait_5_seconds', 'update_steps', 'finish', 'send_message'];

let raw = '';
process.stdin.on('data', d => (raw += d)).on('end', () => {
  const { toolCall: t = {} } = JSON.parse(raw);
  const a = t.args || {};
  const path = String(a.Path || a.AbsolutePath || '').replace(/^\/private\//, '/');
  const ok = ALWAYS.includes(t.name)
    || (t.name === 'invoke_subagent' && a.TypeName === 'image-generator')
    || ((t.name === 'read_file' || t.name === 'view_file') && path.startsWith(IMG_DIR) && !path.includes('..') && /\.(png|jpe?g|webp|gif)$/i.test(path));
  if (!ok) appendFileSync(LOG, `${new Date().toISOString()} denied ${t.name} ${JSON.stringify(a).slice(0, 300)}\n`);
  process.stdout.write(JSON.stringify(ok ? { decision: 'allow' }
    : { decision: 'deny', reason: 'Disabled by the Aside bridge. Only viewing attached images and image generation are available; use the application tools via <tool_call> for everything else.' }));
});
