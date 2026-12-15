/**
 * The Mission Control widget: fixed HTML, drawn from the chat state the bot writes (at most 1 KB of JSON).
 *
 * Telegram runs it in a sandbox inside the message bubble. It never changes after sending; the bot changes its state,
 * and the widget asks the bot for everything else with small requests:
 *   h            refresh: the answer carries a fresh state
 *   f:<a|r|d>    a full list for one counter
 *   w:<ref>      open a workspace card below
 *   d:<id>       show a question here, with its options      o:<id>:<n>  answer it      D:<id>  open it below
 *   n | ws | i | a   new task, workspaces, inbox, activity
 * Answers are JSON: {s: state} | {l: items} | {q: [id, name, question, options]} | {ok: text, s?: state} | {e: text}.
 * A question is answered in two taps from the dashboard: its row, then its option.
 *
 * Colors follow DESIGN.md over Telegram's own theme: the bubble's colors for surface and text, electric teal for what
 * runs, amber for what needs the owner, and green only for what is done. Keep it under 4096 bytes after zlib -9.
 */
export const MISSION_WIDGET_HTML = `<style>
body{margin:0;padding:12px;font:15px/1.35 "DM Sans",system-ui,sans-serif;color:var(--tg-theme-text-color)}
:root{--a:#00D4AA;--w:#F59E0B;--g:#22C55E;--m:var(--tg-theme-hint-color);--b:var(--tg-theme-section-separator-color,#27272A)}
@media (prefers-color-scheme:light){:root{--a:#00B894}}
button{font-family:inherit;cursor:pointer}button:focus-visible{outline:2px solid var(--a)}button:active{opacity:.8}
.h{display:flex;justify-content:space-between;align-items:center;margin-bottom:8px}
.t{font:600 11px "JetBrains Mono",ui-monospace,monospace;letter-spacing:.12em;color:var(--m)}
.t b{color:var(--a)}
.r{font:11px "JetBrains Mono",ui-monospace,monospace;color:var(--m);background:none;border:0;padding:4px 0 4px 8px}
.c{display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px;margin-bottom:12px}
.c button{border:1px solid var(--b);border-radius:6px;background:none;padding:8px;text-align:left;color:inherit}
.c button.on{border-color:var(--a)}
.n{display:block;font:600 17px "JetBrains Mono",ui-monospace,monospace}
.l{font-size:11px;color:var(--m);text-transform:uppercase;letter-spacing:.06em}
.s{font:600 11px "JetBrains Mono",ui-monospace,monospace;letter-spacing:.12em;color:var(--m);margin:12px 0 4px}
.i{display:block;width:100%;border:0;border-top:1px solid var(--b);background:none;padding:8px 0;text-align:left;color:inherit}
.i div{display:flex;gap:8px;align-items:baseline}
.d{width:8px;height:8px;border-radius:4px;flex:none;align-self:center}
.k{font:600 13px "JetBrains Mono",ui-monospace,monospace;flex:1;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.x{font:11px "JetBrains Mono",ui-monospace,monospace;color:var(--m);white-space:nowrap}
.p{color:var(--m);font-size:13px;margin:4px 0 0 16px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis}
.e{color:var(--m);font-size:13px;padding:8px 0}
.f{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:12px}
.f button{border:1px solid var(--b);border-radius:6px;background:none;padding:8px;color:inherit;font-size:13px}
.f .pr{background:var(--a);border-color:var(--a);color:#0A0A0B;font-weight:600}
.m{font-size:13px;color:var(--m);min-height:16px;margin-top:8px}
.q{border:1px solid var(--w);border-radius:6px;padding:8px 12px;margin:4px 0 8px;font-size:13px;white-space:pre-wrap}
.o{display:block;width:100%;margin-top:8px;border:1px solid var(--b);border-radius:6px;background:none;padding:8px;color:inherit;text-align:left;font-size:13px}
</style>
<div class="h"><span class="t"><b>&#9679;</b> MISSION CONTROL</span><button class="r" id="r">--:--</button></div>
<div class="c" id="c"></div><div id="v"></div><div class="f" id="f"></div><div class="m" id="m"></div>
<script>
const W=window.TelegramWidget,$=i=>document.getElementById(i);
let S=null,F='',L=null,Q=null,busy=0;
const C=[['r','Running','var(--a)'],['a','Need you','var(--w)'],['d','Done','var(--g)']];
function rd(x){try{const o=JSON.parse(x);if(o&&o.v===1&&(!S||o.t>=S.t))S=o}catch(e){}}
function ago(t){const s=Math.max(0,Date.now()/1e3-t|0);return s<60?'now':s<3600?(s/60|0)+'m':s<86400?(s/3600|0)+'h':(s/86400|0)+'d'}
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,c=>'&#'+c.charCodeAt(0)+';')}
function el(t,c,h){const e=document.createElement(t);if(c)e.className=c;if(h!=null)e.innerHTML=h;return e}
function row(it,col){const b=el('button','i','<div><span class="d" style="background:'+col+'"></span><span class="k">'+esc(it[1])+'</span><span class="x">'+esc(it[2]||'')+(it[3]?' · '+ago(it[3]):'')+'</span></div>'+(it[4]?'<div class="p">'+esc(it[4])+'</div>':''));
b.onclick=()=>tap(it[0]);return b}
function sec(t,items,col,none){const v=$('v');v.appendChild(el('div','s',esc(t)));
if(!items||!items.length){if(none)v.appendChild(el('div','e',esc(none)));return}
for(const it of items)v.appendChild(row(it,col))}
function quest(){const v=$('v');v.appendChild(el('div','s','QUESTION · '+esc(Q[1])));v.appendChild(el('div','q',esc(Q[2])));
Q[3].forEach((t,i)=>{const b=el('button','o',esc(t));b.onclick=()=>tap('o:'+Q[0]+':'+i);v.appendChild(b)});
const r=el('div','f'),x=el('button','','Open in chat'),y=el('button','','Back');x.onclick=()=>tap('D:'+Q[0]);y.onclick=()=>{Q=null;draw()};
r.appendChild(x);r.appendChild(y);v.appendChild(r)}
function draw(){const c=$('c'),v=$('v');c.innerHTML='';v.innerHTML='';
if(!S){v.appendChild(el('div','e','Loading…'));return}
C.forEach(([k,l,col],i)=>{const b=el('button',F===k?'on':'','<span class="n" style="color:'+(S.c[i]?col:'inherit')+'">'+S.c[i]+'</span><span class="l">'+l+'</span>');
b.onclick=()=>{if(F===k){F='';L=null;draw()}else{F=k;L=null;ask('f:'+k)}};c.appendChild(b)});
const d=new Date(S.t*1e3);$('r').textContent='↻ '+String(d.getHours()).padStart(2,'0')+':'+String(d.getMinutes()).padStart(2,'0');
if(Q){quest();return}
if(F){const x=C.find(y=>y[0]===F);sec(x[1].toUpperCase(),L||(F==='a'?S.a:F==='r'?S.r:S.d),x[2],'Nothing here');return}
sec('NEEDS YOUR ATTENTION',S.a,'var(--w)','Nothing waiting for you');sec('RUNNING',S.r,'var(--a)','No agents running');
if(S.d&&S.d.length)sec('DONE TODAY',S.d,'var(--g)','')}
function ask(q){if(!W)return;if(busy){if(q!=='h')$('m').textContent='One moment…';return}busy=1;if(q!=='h')$('m').textContent='Sending…';
W.request(q).then(a=>{busy=0;let o={};try{o=JSON.parse(a.result||'{}')}catch(e){}
if(o.s)rd(JSON.stringify(o.s));if(o.l)L=o.l;else if(o.s)L=null;if(o.q)Q=o.q;else if(q[0]==='o'||q[0]==='D')Q=null;$('m').textContent=o.e||o.ok||'';draw()},
e=>{busy=0;if(q!=='h')$('m').textContent=e.code==='RATE_LIMITED'?'Too fast. Try again in a moment.':e.code==='NOT_ALLOWED'?'Open the bot chat to use this.':'Not sent ('+e.code+')'})}
function tap(q){if(W&&W.HapticFeedback)W.HapticFeedback.selectionChanged();ask(q)}
[['n','+ New task','pr'],['ws','Workspaces'],['i','Decisions'],['a','Activity']].forEach(([q,t,c])=>{const b=el('button',c||'',esc(t));b.onclick=()=>tap(q);$('f').appendChild(b)});
$('r').onclick=()=>ask('h');
if(W){rd(W.chatData);W.onEvent('chatDataChanged',()=>{rd(W.chatData);draw()});W.onEvent('activated',()=>ask('h'));ask('h');setInterval(()=>{if(!document.hidden)ask('h')},30000)}
draw();setInterval(draw,30000);if(W&&W.ready)W.ready();
</script>`;

export type WidgetItem = [ref: string, name: string, meta?: string, since?: number, note?: string];

/** The widget's chat state. Kept under Telegram's 1024-byte limit by trimming the lists, never the counters. */
export interface WidgetState {
  v: 1;
  /** Seconds since the epoch, so a stale state never replaces a newer one. */
  t: number;
  c: [running: number, attention: number, done: number];
  a: WidgetItem[];
  r: WidgetItem[];
  d?: WidgetItem[];
}

export const WIDGET_DATA_LIMIT = 1024;

const byteLength = (value: string): number => Buffer.byteLength(value, "utf8");

/** Clips by characters, then trims further until the JSON fits; lists lose their tail before anything else. */
export function encodeWidgetState(state: WidgetState, limit = WIDGET_DATA_LIMIT): string {
  const clipItem = (item: WidgetItem, name: number, note: number): WidgetItem => {
    const out: WidgetItem = [item[0], clipText(item[1], name)];
    if (item[2] !== undefined || item[3] !== undefined || item[4] !== undefined) out.push(clipText(item[2] ?? "", 22));
    if (item[3] !== undefined || item[4] !== undefined) out.push(item[3] ?? 0);
    if (item[4] !== undefined) out.push(clipText(item[4], note));
    return out;
  };
  for (const [name, note] of [[28, 60], [22, 44], [18, 30], [14, 0]] as const) {
    const draft: WidgetState = {
      v: 1, t: state.t, c: state.c,
      a: state.a.map((item) => clipItem(item, name, note)),
      r: state.r.map((item) => clipItem(item, name, note)),
      ...(state.d?.length ? { d: state.d.map((item) => clipItem(item, name, note)) } : {}),
    };
    if (note === 0) for (const list of [draft.a, draft.r, draft.d ?? []]) for (const item of list) item.splice(4);
    // Done items go first, then running ones from the end, then attention items: what needs the owner stays longest.
    while (byteLength(JSON.stringify(draft)) > limit) {
      if (draft.d?.length) draft.d.pop();
      else if (draft.r.length > 2) draft.r.pop();
      else if (draft.a.length > 2) draft.a.pop();
      else if (draft.r.length) draft.r.pop();
      else if (draft.a.length) draft.a.pop();
      else break;
    }
    if (!draft.d?.length) delete draft.d;
    const encoded = JSON.stringify(draft);
    if (byteLength(encoded) <= limit && (draft.a.length >= Math.min(2, state.a.length) || note === 0)) return encoded;
  }
  return JSON.stringify({ v: 1, t: state.t, c: state.c, a: [], r: [] });
}

function clipText(value: string, max: number): string {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (max <= 0) return "";
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}
