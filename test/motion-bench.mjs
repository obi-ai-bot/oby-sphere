// The console's motion bench, run by hand (not a test: `npm test` leaves it out). A busy Sphere on
// this machine: N members (40 by default), five answering with the fake runtimes, an ask or a post
// every half second; Alice Test's console open in Chromium with the pointer moving over it. It
// reports what the motion work is measured by:
//   idle     main-thread time per second with nothing happening, and the loops still running
//   busy     frame times, long animation frames, how often each part was drawn again, how many
//            Oby rocks were thrown away and made again, and the pointer's cost per frame
// Needs Playwright (see CONTRIBUTING.md). Chromium's own numbers: run it on the machine you care
// about, and with --throttle 4 for a slower one.
//
//   node test/motion-bench.mjs [--members 40] [--seconds 20] [--page overview|conversation|members] [--throttle 1] [--every 500]
import { World, sleep, signInLink } from './browser-helpers.mjs';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const N = Number(arg('members', 40)), SECS = Number(arg('seconds', 20)), PAGE = arg('page', 'overview'), THROTTLE = Number(arg('throttle', 1)), EVERY = Number(arg('every', 500));
const NAMES = ['Alice', 'Bob', 'Carol', 'Dana', 'Erin', 'Frank', 'Grace', 'Heidi', 'Ivan', 'Judy', 'Ken', 'Liam', 'Mia', 'Nora', 'Owen', 'Pia', 'Quinn', 'Rosa', 'Sam', 'Tara', 'Uma', 'Vic', 'Wren', 'Xena', 'Yuri', 'Zoe', 'Abe', 'Bea', 'Cal', 'Dot', 'Eli', 'Fay', 'Gus', 'Hal', 'Ida', 'Jo', 'Kit', 'Lu', 'Max', 'Ned', 'Oli', 'Pam', 'Rex', 'Sue', 'Ted', 'Val', 'Wes', 'Yan'];
if (N < 2 || N > NAMES.length) throw new Error(`--members is 2 to ${NAMES.length}`);

const { chromium } = await import('playwright');
const world = new World();
const log = (...a) => console.error('·', ...a);
try {
  await world.startSphere({ name: 'Motion Bench' });
  // 40 joins from one address: more than a Sphere allows a minute, so this one allows them
  await fetch(`${world.sphere.url}/api/admin/policy`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-admin-key': world.sphere.admin }, body: JSON.stringify({ rate: { joinsPerMinPerIp: 600, asksPerMin: 600, writesPerMin: 600, statusPerMin: 600, mePerMin: 600 } }) });
  const handles = NAMES.slice(0, N).map((n) => n.toLowerCase());
  for (let i = 0; i < N; i += 6) await Promise.all(handles.slice(i, i + 6).map((h, j) => world.join(h, `${NAMES[i + j]} Test`, ['Backend', 'Design', 'Data', 'Docs', 'Mobile', 'Infra'][(i + j) % 6])));
  await world.claimAdmin('alice');
  world.fake.control({ sleepMs: 4000, text: 'Done.' });
  const serving = handles.slice(1, 6);
  for (const h of serving) await world.serve(h);
  const con = await world.console('alice');
  log(`${N} members, ${serving.length} answering`);

  const browser = await chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: 'dark' });
  // counted in the page from its first line: rocks made, the pointer's frames and what they read
  await context.addInitScript(() => {
    const B = (window.__bench = { frames: [], raf: { n: 0, ms: 0, rects: 0 }, inRaf: false });
    const gb = Element.prototype.getBoundingClientRect;
    Element.prototype.getBoundingClientRect = function () { if (B.inRaf) B.raf.rects++; return gb.call(this); };
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (cb) => raf((ts) => { if (cb.bench) return cb(ts); B.inRaf = true; const t = performance.now(); try { cb(ts); } finally { B.inRaf = false; B.raf.n++; B.raf.ms += performance.now() - t; } });
  });
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  if (THROTTLE > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: THROTTLE });
  const hash = PAGE === 'conversation' ? 'mode=conversation&c=general' : `page=${PAGE}`;
  await page.goto(await signInLink(`${con.url}&${hash}`));
  await page.waitForSelector(PAGE === 'conversation' ? '#thread' : '#page .page-title, #page #topo', { timeout: 20000 });
  await page.locator('[data-ov-welcome-close]').click({ timeout: 2000 }).catch(() => {});
  await sleep(1500);

  // idle: no traffic, no pointer
  const loops = await page.evaluate(() => document.getAnimations().filter((a) => a.playState === 'running' && a.effect?.getTiming().iterations === Infinity).length);
  const events = [];
  cdp.on('Tracing.dataCollected', (e) => events.push(...e.value));
  const traced = new Promise((r) => cdp.once('Tracing.tracingComplete', r));
  await cdp.send('Tracing.start', { categories: 'devtools.timeline,disabled-by-default-devtools.timeline,blink', transferMode: 'ReportEvents' });
  await sleep(6000);
  await cdp.send('Tracing.end');
  await traced;
  // the renderer's main thread: how long it was busy (its tasks' union), and on what
  const main = events.find((e) => e.ph === 'M' && e.name === 'thread_name' && e.args?.name === 'CrRendererMain');
  const onMain = events.filter((e) => e.ph === 'X' && e.dur && main && e.pid === main.pid && e.tid === main.tid).sort((a, b) => a.ts - b.ts);
  let busyUs = 0, end = 0;
  for (const e of onMain) { const s = Math.max(e.ts, end), f = e.ts + e.dur; if (f > s) busyUs += f - s; end = Math.max(end, f); }
  const sum = (name) => onMain.filter((e) => e.name === name).reduce((a, e) => a + e.dur, 0) / 1000 / 6;
  // and how many composited layers the page has at rest (each one costs memory), read after the trace
  let layers = null;
  cdp.on('LayerTree.layerTreeDidChange', (e) => { if (e.layers) layers = e.layers.length; });
  await cdp.send('LayerTree.enable');
  await sleep(800);
  await cdp.send('LayerTree.disable');
  const idle = { mainThreadMsPerSec: +(busyUs / 1000 / 6).toFixed(1), styleMsPerSec: +sum('UpdateLayoutTree').toFixed(1), paintMsPerSec: +sum('Paint').toFixed(1), loopsRunning: loops, layers };
  log('idle', JSON.stringify(idle));
  if (process.argv.includes('--why')) { // what the main thread was busy with at rest, by event
    const by = {};
    for (const e of onMain) by[e.name] = (by[e.name] || 0) + e.dur / 1000 / 6;
    const kinds = await page.evaluate(async () => { const c = {}; for (let i = 0; i < 20; i++) { for (const a of document.getAnimations()) { const t = a.effect?.target; const k = `${a.constructor.name}:${a.animationName || a.transitionProperty || 'js'} on ${t?.tagName?.toLowerCase()}.${String(t?.className?.baseVal ?? t?.className ?? '').split(' ')[0]}`; c[k] = (c[k] || 0) + 1; } await new Promise((r) => setTimeout(r, 100)); } return c; });
    log('idle, animations seen in 20 samples:', JSON.stringify(kinds));
    const anim = {}; for (const e of events) if (e.name === 'Animation' && e.args?.data) { const k = JSON.stringify({ state: e.args.data.state, failed: e.args.data.compositeFailed, props: e.args.data.unsupportedProperties }); anim[k] = (anim[k] || 0) + 1; }
    log('idle, animation events:', JSON.stringify(anim));
    log('idle, main frames a second:', (onMain.filter((e) => e.name === 'WebFrameWidgetImpl::BeginMainFrame').length / 6).toFixed(1));
    log('idle, ms/s by event:', Object.entries(by).sort((a, b) => b[1] - a[1]).slice(0, 14).map(([k, v]) => `${k} ${v.toFixed(1)}`).join(' · '));
  }

  // busy: traffic, and the pointer moving
  await page.evaluate(() => {
    const B = window.__bench;
    B.raf = { n: 0, ms: 0, rects: 0 };
    B.redraws = {};
    B.rocksMade = 0;
    B.loaf = [];
    const zone = (n) => { for (let e = n; e; e = e.parentElement) if (e.id) return e.id; return '?'; };
    new MutationObserver((rs) => {
      for (const r of rs) {
        if (r.type !== 'childList' || !r.addedNodes.length) continue;
        const z = zone(r.target);
        let rocks = 0;
        for (const n of r.addedNodes) if (n.nodeType === 1) rocks += (n.matches('.rock') ? 1 : 0) + n.querySelectorAll('.rock').length;
        if (rocks) { B.rocksMade += rocks; B.redraws[z] = (B.redraws[z] || 0) + 1; }
      }
    }).observe(document.getElementById('root'), { childList: true, subtree: true });
    try { new PerformanceObserver((l) => { for (const e of l.getEntries()) B.loaf.push(Math.round(e.duration)); }).observe({ type: 'long-animation-frame' }); } catch {}
    let last = performance.now();
    const tick = (t) => { B.frames.push(t - last); last = t; requestAnimationFrame(tick); };
    tick.bench = true; // the bench's own frames aren't the page's
    requestAnimationFrame(tick);
  });
  let k = 0, stop = false;
  const traffic = (async () => {
    while (!stop) {
      k++;
      const from = handles[(k * 7) % N];
      if (k % 2) world.repInBackground(['post', `Update ${k}: the build is ${k % 4 ? 'green' : 'running'}.`, '--profile', from]);
      else { const to = serving[k % serving.length]; if (to !== from) world.repInBackground(['ask', to, `Question ${k}?`, '--profile', from, '--wait', '20']); }
      world.procs = world.procs.filter((p) => p.proc.exitCode === null);
      await sleep(EVERY);
    }
  })();
  const t0 = Date.now();
  for (let i = 0; Date.now() - t0 < SECS * 1000; i++) {
    await page.mouse.move(700 + Math.round(330 * Math.sin(i / 20)), 450 + Math.round(150 * Math.cos(i / 13)));
    await sleep(16);
  }
  stop = true;
  await traffic;
  const busy = await page.evaluate((secs) => {
    const B = window.__bench;
    const f = B.frames.slice(5).sort((a, b) => a - b);
    const q = (p) => +(f[Math.floor(f.length * p)] || 0).toFixed(1);
    return {
      fps: Math.round(f.length / secs), p95: q(0.95), p99: q(0.99), longFrames: B.loaf.length, worstLongFrame: Math.max(0, ...B.loaf),
      rocksMade: B.rocksMade, redraws: B.redraws, rocksOnPage: document.querySelectorAll('.rock').length,
      pointerMsPerFrame: +(B.raf.ms / Math.max(1, B.raf.n)).toFixed(2), rectsPerFrame: Math.round(B.raf.rects / Math.max(1, B.raf.n)),
    };
  }, SECS);
  console.log(JSON.stringify({ members: N, page: PAGE, throttle: THROTTLE, events: k, idle, busy }, null, 2));
  await browser.close();
} finally {
  await world.stop();
}
