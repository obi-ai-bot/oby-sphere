// A group of Obys, drawn by the console's own ROCK, as the README's picture (2x, for 800 wide)
import fs from 'node:fs';
import vm from 'node:vm';
import { constSource } from '../../test/accessibility-helpers.mjs';

const ctx = vm.createContext({ esc: (s) => s });
vm.runInContext(constSource('ROCK') + '\nthis.R = ROCK;', ctx);
const R = ctx.R;
const W = 1600, H = 420;
// [stone, tone, shape, cover, top, seed, eyes, size, x (centre), ground]
const BACK = 252, FRONT = 362;
const crew = [
  // the back row, peeking between
  ['slate', 0, 'slab', 'snow', 'none', 'sl4te', 'sleepy', 172, 150, BACK],
  ['jade', 0, 'standing', 'bare', 'sprout', 'jad3', 'happy', 168, 612, BACK],
  ['granite', 0, 'pebble', 'lichen', 'crystals', 'r0se', 'pill', 176, 1000, BACK],
  ['pumice', 1, 'egg', 'bare', 'none', 'p0re', 'round', 158, 1226, BACK],
  ['obsidian', 0, 'egg', 'bare', 'none', 'gl4ss', 'round', 162, 1478, BACK],
  // the front row
  ['sandstone', 0, 'egg', 'bare', 'flower', 'dune2', 'round', 196, 290, FRONT],
  ['basalt', 1, 'boulder', 'moss', 'none', 'm0ss', 'pill', 226, 470, FRONT],
  'logo',
  ['lava', 0, 'shard', 'bare', 'none', 'emb3r', 'round', 204, 1112, FRONT],
  ['limestone', 0, 'boulder', 'bare', 'mushroom', 'f0ssil', 'happy', 206, 1330, FRONT],
];
const place = (pic, size, x, look, ground, back) => {
  const vb = /viewBox="([^" ]+) ([^" ]+) ([^" ]+) ([^"]+)"/.exec(pic).slice(1).map(Number);
  const foot = ((176 - vb[1]) / vb[3]) * size; // where its bottom sits, down from the top of its box
  const top = ground - foot, left = x - size / 2;
  const shadow = `<div class="shadow" style="left:${x - size * 0.36}px;top:${ground - 10}px;width:${size * 0.72}px"></div>`;
  return shadow + `<div class="at${back ? ' back' : ''}" style="left:${left}px;top:${top}px;--lx:${look[0]}%;--ly:${look[1]}%">${pic}</div>`;
};
const parts = crew.map((c) => {
  if (c === 'logo') return place(R.logo(296), 296, W / 2 - 2, [0, 1.5], FRONT + 4);
  const [stone, tone, shape, cover, top, seed, eyes, size, x, ground] = c;
  // everyone looks towards the pebble in the middle
  const dx = x < W / 2 ? 3.4 : -3.4;
  return place(R.svg({ stone, tone, shape, cover, top, seed }, { size, eyes }), size, x, [dx, ground === BACK ? 1.6 : 0.4], ground, ground === BACK);
}).join('');
const css = `
html,body{margin:0;background:transparent}
.scene{position:relative;width:${W}px;height:${H}px;border-radius:40px;overflow:hidden;
  background:radial-gradient(70% 90% at 50% 42%, #1c1c1f 0%, #111113 55%, #0b0b0c 100%)}
.ground{position:absolute;left:0;right:0;top:${BACK - 40}px;bottom:0;background:linear-gradient(rgba(255,255,255,0),rgba(255,255,255,.025) 40%,rgba(0,0,0,.25))}
.shadow{position:absolute;height:20px;border-radius:50%;background:rgba(0,0,0,.65);filter:blur(7px)}
.at{position:absolute}
.back{filter:brightness(.86)}
.rock{flex:none;position:relative;display:inline-block;vertical-align:middle}
.rock>svg{position:absolute;inset:0;width:100%;height:100%;overflow:visible}
.rock-eyes{translate:var(--lx,0) var(--ly,0)}
.at>.rock .rock-eyes{translate:inherit}
`;
fs.writeFileSync(process.argv[2], `<!doctype html><meta charset="utf-8"><style>${css}</style><div class="scene"><div class="ground"></div>${parts}</div>`);
console.log('ok');
