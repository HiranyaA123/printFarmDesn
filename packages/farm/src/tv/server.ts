// TV dashboard (BUILD_SPEC 6.7). Full-screen page updated over a WebSocket.
// The TV is public: it shows job numbers only, never names, teams or emails
// (safety invariant 7). Frames come from <framesDir>/<printerId>.png (the arm program writes them).
import { createReadStream, existsSync } from 'node:fs';
import path from 'node:path';
import Fastify from 'fastify';
import websocket from '@fastify/websocket';
import type { PrinterRecord } from '@print-farm/shared';

export interface TvSnapshot {
  at: string;
  printers: Array<{
    id: string;
    name: string;
    online: boolean;
    state: string | null;
    progressPct: number | null;
    bedTempC: number | null;
    plateClear: boolean;
    plate: string | null;
    disabled: boolean;
  }>;
  arm: {
    online: boolean;
    state: string | null;
    mode: string | null;
    agreementRate: number | null;
    cycle: string | null;
  } | null;
  queue: { count: number; next: number[] }; // job numbers only
  activePrinter: string | null; // whose camera frame to show
}

/** Build the public snapshot. Only allow-listed, non-personal fields leave this function. */
export function tvSnapshot(input: {
  printers: PrinterRecord[];
  arm: {
    online: boolean;
    state: string | null;
    mode: string | null;
    agreementRate: number | null;
    cycleId?: string | null;
  } | null;
  queuedNumbers: number[];
  now?: Date;
}): TvSnapshot {
  const printers = input.printers.map((p) => ({
    id: p.id,
    name: p.name,
    online: p.online,
    state: p.gcodeState,
    progressPct: p.progressPct,
    bedTempC: p.bedTempC,
    plateClear: p.plateClear,
    plate: p.currentPlateId,
    disabled: p.disabled,
  }));
  const busy =
    input.printers.find((p) => p.currentPlateId && p.armEnabled) ??
    input.printers.find((p) => p.armEnabled) ??
    null;
  return {
    at: (input.now ?? new Date()).toISOString(),
    printers,
    arm: input.arm
      ? {
          online: input.arm.online,
          state: input.arm.state,
          mode: input.arm.mode,
          agreementRate: input.arm.agreementRate,
          cycle: input.arm.cycleId ?? null,
        }
      : null,
    queue: { count: input.queuedNumbers.length, next: input.queuedNumbers.slice(0, 12) },
    activePrinter: busy?.id ?? null,
  };
}

export async function startTv(opts: {
  host: string;
  port: number;
  framesDir: string;
  snapshot: () => TvSnapshot;
}) {
  const app = Fastify({ logger: false });
  await app.register(websocket);
  app.get('/tv', async (_req, reply) =>
    reply.type('text/html').header('Cache-Control', 'no-cache').send(PAGE)
  );
  app.get('/', async (_req, reply) => reply.redirect('/tv'));
  app.get('/frames/:printerId', async (req, reply) => {
    const id = (req.params as { printerId: string }).printerId.replace(/\.png$/, '');
    if (!/^[a-z0-9-]+$/.test(id)) return reply.status(404).send();
    const file = path.join(path.resolve(opts.framesDir), `${id}.png`);
    if (!existsSync(file)) return reply.status(404).send();
    return reply.type('image/png').header('Cache-Control', 'no-store').send(createReadStream(file));
  });
  app.get('/tv/ws', { websocket: true }, (socket) => {
    const send = () =>
      socket.readyState === socket.OPEN && socket.send(JSON.stringify(opts.snapshot()));
    send();
    const timer = setInterval(send, 1000);
    socket.on('close', () => clearInterval(timer));
  });
  await app.listen({ host: opts.host, port: opts.port });
  return app;
}

const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Print Farm · DESN1000 Morphing Wing</title>
<style>
:root{--bg:#0a0a0a;--panel:#141414;--line:#232323;--text:#f4f4f2;--muted:#a3a3a0;--good:#4ade80;--warn:#fbbf24;--bad:#f87171;--accent:#ffe600}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--text);font:18px/1.4 'Inter','Segoe UI Variable Text','Segoe UI',system-ui,sans-serif;-webkit-font-smoothing:antialiased;height:100vh;display:grid;grid-template-rows:auto 1fr auto;gap:14px;padding:0 20px 20px;border-top:6px solid var(--accent)}
.brandbar{display:flex;align-items:center;justify-content:space-between;padding-top:14px}
.brand{display:flex;align-items:center;gap:12px}.brand b{font-size:22px;letter-spacing:-.02em}.brand small{display:block;font-size:12px;font-weight:600;letter-spacing:.1em;text-transform:uppercase;color:var(--muted)}
.clock{font-size:20px;font-weight:600;color:var(--muted);font-variant-numeric:tabular-nums}
main{display:grid;grid-template-columns:3fr 1fr;gap:14px;min-height:0}
.frame{background:#000;border:1px solid var(--line);border-radius:18px;display:grid;place-items:center;overflow:hidden;position:relative}
.frame img{max-width:100%;max-height:100%;object-fit:contain}.frame .none{color:var(--muted)}
.side{background:var(--panel);border:1px solid var(--line);border-radius:18px;padding:20px;display:grid;align-content:start;gap:18px}
.side h2{margin:0 0 2px;font-size:12px;color:var(--muted);text-transform:uppercase;letter-spacing:.12em;font-weight:650}.big{font-size:34px;font-weight:700;letter-spacing:-.02em}
footer{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:14px}
.tile{background:var(--panel);border:1px solid var(--line);border-radius:18px;padding:14px 16px}.tile h3{margin:0 0 4px;font-size:18px;letter-spacing:-.01em}
.bar{height:6px;background:#262626;border-radius:99px;overflow:hidden;margin:10px 0}.bar span{display:block;height:100%;background:var(--accent);border-radius:99px}
.chip{display:inline-flex;align-items:center;gap:8px;padding:2px 10px;border:1px solid var(--line);border-radius:99px;font-size:13px;font-weight:600}.chip::before{content:'';width:8px;height:8px;border-radius:50%;background:currentColor}.clear{color:var(--good)}.notclear{color:var(--warn)}
.off{opacity:.5}.queue{font-size:15px;color:var(--muted)}
</style></head><body>
<header class="brandbar"><div class="brand"><svg width="36" height="36" viewBox="0 0 32 32" aria-hidden="true"><rect width="32" height="32" rx="8" fill="#FFE600"/><rect x="7" y="20" width="18" height="4" rx="1.5"/><rect x="9" y="14" width="14" height="4" rx="1.5"/><rect x="11" y="8" width="10" height="4" rx="1.5"/></svg><div><b>Print Farm</b><small>DESN1000 · Morphing Wing</small></div></div><div class="clock" id="clock"></div></header>
<main><div class="frame"><img id="frame" alt=""><div class="none" id="noframe">No camera frame</div></div>
<aside class="side"><div><h2>Arm</h2><div class="big" id="arm">—</div><div id="armmode" class="queue"></div></div>
<div><h2>Cycle</h2><div id="cycle">—</div></div><div><h2>Camera agrees with demos</h2><div class="big" id="agree">—</div></div>
<div><h2>Queue</h2><div class="big" id="qcount">0</div><div class="queue" id="qnext"></div></div></aside></main>
<footer id="printers"></footer>
<script>
const $=(id)=>document.getElementById(id);let active=null;
function esc(s){return String(s??'').replace(/[&<>"']/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c])}
function render(s){active=s.activePrinter;
$('arm').textContent=s.arm?(s.arm.online?(s.arm.state||'online'):'offline'):'not connected';
$('armmode').textContent=s.arm&&s.arm.mode?(s.arm.mode==='advisory'?'Watching only':'Clearing plates'):'';
$('cycle').textContent=s.arm&&s.arm.cycle?s.arm.cycle:'—';
$('agree').textContent=s.arm&&s.arm.agreementRate!=null?Math.round(s.arm.agreementRate*100)+'%':'—';
$('qcount').textContent=s.queue.count;$('qnext').textContent=s.queue.next.length?'Next: #'+s.queue.next.join(', #'):'';
$('printers').innerHTML=s.printers.map(p=>'<div class="tile '+(p.online&&!p.disabled?'':'off')+'"><h3>'+esc(p.name)+'</h3><div>'+esc(p.disabled?'Out of service':p.online?(p.state||'?'):'offline')+(p.bedTempC!=null?' · bed '+p.bedTempC+'°C':'')+'</div><div class="bar"><span style="width:'+(p.progressPct||0)+'%"></span></div><span class="chip '+(p.plateClear?'clear':'notclear')+'">'+(p.plateClear?'Plate clear':'Plate not clear')+'</span></div>').join('');}
function connect(){const ws=new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/tv/ws');ws.onmessage=(e)=>render(JSON.parse(e.data));ws.onclose=()=>setTimeout(connect,2000)}
connect();
const tick=()=>{const c=document.getElementById('clock');if(c)c.textContent=new Date().toLocaleTimeString('en-AU',{hour:'numeric',minute:'2-digit'})};tick();setInterval(tick,10000);
setInterval(()=>{if(!active)return;const img=new Image();img.onload=()=>{$('frame').src=img.src;$('noframe').style.display='none'};img.onerror=()=>{$('noframe').style.display=''};img.src='/frames/'+active+'.png?t='+Date.now()},200);
</script></body></html>`;
