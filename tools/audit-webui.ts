/**
 * 前端静态自检：查那些「node --check 查不出来、只有点到才炸」的问题。
 *  1) app.js 里 $('\\#id') 引用的元素，现役页面 里到底有没有；
 *  2) S.xxx 读取的属性，S 对象上到底有没有定义（0.1.0 的搜索框就是这么坏的）；
 *  3) 前端 api('/path') 调的接口，site.ts 里有没有对应路由。
 * 跑法：node --experimental-transform-types tools/audit-webui.ts
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const app = readFileSync(join(root, 'webui', 'app.js'), 'utf8');
const nextJs = readFileSync(join(root, 'webui', 'next.js'), 'utf8');
const styles = ['style.css', 'next.css'].map((name) => ({
  name,
  css: readFileSync(join(root, 'webui', name), 'utf8'),
}));
const pages = ['next.html'].map((name) => ({
  name,
  html: readFileSync(join(root, 'webui', name), 'utf8'),
}));
const site = readFileSync(join(root, 'src', 'site.ts'), 'utf8');
// 源码里的路由正则写成 \/api\/turns\/，比对前先把转义去掉
const sitePlain = site.split('\\/').join('/');

let bad = 0;
const fail = (msg: string) => {
  bad += 1;
  console.log(`FAIL ${msg}`);
};

/* 1) DOM id */
const used = new Set<string>();
for (const m of app.matchAll(/\$\('#([A-Za-z0-9_-]+)'\)/g)) used.add(m[1]);
for (const m of app.matchAll(/querySelector\('#([A-Za-z0-9_-]+)'\)/g)) used.add(m[1]);
for (const m of app.matchAll(/getElementById\('([A-Za-z0-9_-]+)'\)/g)) used.add(m[1]);
for (const { name, html } of pages) {
  const ids = [...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
  const htmlIds = new Set(ids);
  const missingIds = [...used].filter((id) => !htmlIds.has(id) && !app.includes(`id="${id}"`));
  if (missingIds.length) fail(`${name}：app.js 引用了不存在的元素：${missingIds.join('、')}`);
  else console.log(`OK   DOM ${name}：${used.size} 个 id 引用全部存在`);
  if (ids.length !== htmlIds.size) fail(`${name}：存在重复 DOM id`);
  // app.js 的视图按钮必须同时具备 #tabs、.tab 和 data-view，缺一个就绑定不到事件。
  const viewButtons = [...html.matchAll(/<button\b[^>]*data-view="([^"]+)"[^>]*>/g)];
  const views = ['galaxy', 'graph', 'timeline', 'table', 'turns', 'docs', 'health'];
  if (!views.every((view) => viewButtons.some((m) => m[1] === view && /class="[^"]*\btab\b/.test(m[0])))) {
    fail(`${name}：视图按钮缺失或没有 .tab 类`);
  }
}

/* 2) S 上的属性 */
const sBlock = /const S = \{([\s\S]*?)\n\};/.exec(app)?.[1] ?? '';
const sKeys = new Set([...sBlock.matchAll(/^\s{2}([A-Za-z_$][\w$]*):/gm)].map((m) => m[1]));
const assigned = new Set([...app.matchAll(/\bS\.([A-Za-z_$][\w$]*)\s*=(?!=)/g)].map((m) => m[1]));
const readProps = new Set([...app.matchAll(/\bS\.([A-Za-z_$][\w$]*)/g)].map((m) => m[1]));
const ghost = [...readProps].filter((k) => !sKeys.has(k) && !assigned.has(k));
if (ghost.length) fail(`读到了 S 上不存在的属性：${ghost.join('、')}`);
else console.log(`OK   S：${readProps.size} 个属性引用全部有定义`);

/* 3) 前端调的接口 vs 后端路由 */
const clientPaths = new Set(
  [...app.matchAll(/api\(\s*[`'"]([^`'"?]+)/g)]
    .map((m) => m[1])
    .filter((p) => p.startsWith('/api/'))
    .map((p) => p.replace(/\/\$\{[^}]+\}.*$/, '') || p),
);
const serverPaths = new Set([...site.matchAll(/path === '(\/api\/[^']+)'/g)].map((m) => m[1]));
const unknown = [...clientPaths].filter((p) => {
  if (serverPaths.has(p)) return false;
  // 带参数的路径（/api/cards/:id、/api/turns/:cursor）在源码里是正则匹配的，按前缀放行
  if (p === '/api/cards' || p === '/api/turns') return !sitePlain.includes(`${p}/`);
  return true;
});
if (unknown.length) fail(`前端调了后端没有的接口：${unknown.join('、')}`);
else console.log(`OK   接口：前端 ${clientPaths.size} 个调用全部有对应路由`);

/* 4) 顺手查两个容易忘的：模板里残留的 undefined / NaN */
const suspicious = [...app.matchAll(/\$\{([^}]{1,60})\}/g)]
  .map((m) => m[1])
  .filter((expr) => /\.(length|slice|toFixed)\(/.test(expr) && !/\?\?|\?\.|if /.test(expr));
if (suspicious.length) console.log(`提示 有 ${suspicious.length} 处模板表达式直接取属性，注意空值：${suspicious.slice(0, 3).join(' | ')}`);

/* 5) 基础无障碍、窄屏入口和 /next 的轮询去重 */
for (const { name, html } of pages) {
  const viewButtons = [...html.matchAll(/<button\b[^>]*data-view="([^"]+)"[^>]*>/g)];
  for (const view of ['galaxy', 'graph', 'timeline', 'table', 'turns', 'docs', 'health']) {
    const button = viewButtons.find((m) => m[1] === view)?.[0];
    if (!button || !button.includes(`aria-controls="view-${view}"`)) fail(`${name}：${view} 标签缺少 aria-controls`);
    if (!button || !/aria-selected="(?:true|false)"/.test(button)) fail(`${name}：${view} 标签缺少 aria-selected`);
    if (!new RegExp(`id="view-${view}"[^>]*role="tabpanel"`).test(html)) fail(`${name}：${view} 视图缺少 tabpanel 语义`);
  }
  for (const id of ['main-content', 'btn-filters', 'btn-details', 'drawer-backdrop']) {
    if (!html.includes(`id="${id}"`)) fail(`${name}：缺少窄屏/主内容入口 ${id}`);
  }
  if (!html.includes('class="skip-link"')) fail(`${name}：缺少跳到主内容链接`);
  if (!/id="toast"[^>]*(?:role="status"|aria-live="polite")/.test(html)) fail(`${name}：提示条缺少 live region`);
}
for (const { name, css } of styles) {
  if (!css.includes(':focus-visible')) fail(`${name}：缺少键盘焦点样式`);
  if (!css.includes('prefers-reduced-motion')) fail(`${name}：缺少减少动态效果支持`);
  if (!css.includes('body[data-filters="open"]')) fail(`${name}：缺少窄屏筛选抽屉样式`);
  if (!css.includes('body[data-insp="on"]')) fail(`${name}：缺少窄屏详情抽屉样式`);
}
if (/fetch\(\s*['"]\/api\/snapshot/.test(nextJs)) fail('next.js 不应再自行请求 /api/snapshot');
if (nextJs.includes('setInterval')) fail('next.js 不应再启动第二个轮询');
if (!app.includes('mcore:snapshot') || !nextJs.includes('mcore:snapshot')) fail('/next 未复用主脚本的快照事件');
else console.log('OK   窄屏入口、基础语义与 /next 轮询去重');

const loadSource = /^async function load\([^\n]*\n[\s\S]*?^}/m.exec(app)?.[0];
if (!loadSource) throw new Error('找不到前端 load()');
const state = { editing: false, snap: '原快照' };
const modal = { hidden: true };
const focused = {};
const uiDocument = { activeElement: null as object | null };
let renders = 0;
let requests = 0;
let finish = () => {};
const load = runInNewContext(`${loadSource}\nload`, {
  S: state,
  el: { modal, inspector: { contains: (node: unknown) => node === focused } },
  document: uiDocument,
  immersiveAtlas: () => true,
  api: () => { requests += 1; return new Promise((resolve) => { finish = () => resolve('新快照'); }); },
  render: () => { renders += 1; },
  toast: fail,
}) as (options?: { quiet: boolean }) => Promise<void>;
for (const field of ['editing', 'modal', 'float'] as const) {
  const setBusy = (busy: boolean) => {
    if (field === 'editing') state.editing = busy;
    else if (field === 'modal') modal.hidden = !busy;
    else uiDocument.activeElement = busy ? focused : null;
  };
  const before = requests;
  setBusy(true);
  const skipped = load({ quiet: true });
  finish();
  await skipped;
  setBusy(false);
  if (requests !== before) fail(`${field}：操作中不应发起自动刷新`);
  const pending = load({ quiet: true });
  setBusy(true);
  finish();
  await pending;
  setBusy(false);
  if (renders !== 0 || state.snap !== '原快照') fail(`${field}：自动刷新不应覆盖正在操作的页面`);
}
const pending = load({ quiet: true });
finish();
await pending;
if (renders !== 1 || state.snap !== '新快照') fail('结束编辑后应恢复自动刷新');
else console.log('OK   自动刷新：保护编辑、弹窗和有焦点的详情浮层，关闭后恢复');
state.editing = true;
const manual = load();
finish();
await manual;
if (Number(renders) !== 2) fail('手动刷新和保存后的刷新不应被拦截');

const turnsView = { innerHTML: '', change: (_event: unknown) => {}, addEventListener(_type: string, handler: (event: unknown) => void) { this.change = handler; } };
const testUi = runInNewContext(`${app.slice(app.indexOf('const chat = {'), app.indexOf('async function removeSelectedTurns'))}
  ${app.slice(app.indexOf("$('#view-turns').addEventListener('change'"), app.indexOf("$('#view-turns').addEventListener('click'"))}
  ;({chat, toggle(id, checked) { $('#view-turns').change({target:{id,checked,dataset:{}}}); }})`, {
  S: { snap: { turns: [{ cursor: 2, ts: '2026-11-27T22:00:00Z', text: '主人测试', sender: 'desktop-pet.chat' }] }, query: '', turnsLimit: 200 },
  $: () => turnsView, document: { getElementById: () => null }, localStorage: { setItem() {} }, TURNS_PAGE: 200,
  tokens: () => [], matches: () => true, dayKey: () => '今天', dayLabel: String, fmtTime: String, shortSender: String, esc: String, highlight: String,
});
testUi.chat.before = null;
testUi.chat.rows.set(1, { cursor: 1, ts: '2026-11-27T00:00:00Z', text: '鱼测试', fish: true });
testUi.toggle('turn-owner', false);
if (turnsView.innerHTML.includes('class="empty"') || /id="turns-archive"[^>]*disabled/.test(turnsView.innerHTML)) fail('原文空态不能覆盖或禁用筛选项');
testUi.toggle('turn-fish', true);
if (!turnsView.innerHTML.includes('class="chat-line fish"') || turnsView.innerHTML.includes('class="chat-line owner"')) fail('全不选后应可切换为只看鱼');
testUi.toggle('turn-owner', true);
const ownerIndex = turnsView.innerHTML.indexOf('class="chat-line owner"');
const fishIndex = turnsView.innerHTML.indexOf('class="chat-line fish"');
if (ownerIndex < 0 || fishIndex < 0 || ownerIndex > fishIndex) fail('双选应同时显示双方，最近发言在前');
testUi.toggle('turn-fish', false); testUi.toggle('turn-owner', false); testUi.toggle('turns-archive', true);
if (!testUi.chat.owner || !turnsView.innerHTML.includes('class="chat-line owner"')) fail('从全不选勾选主人归档应恢复主人视图');

console.log(bad ? `\n${bad} 项问题` : '\n前端自检通过');
process.exit(bad ? 1 : 0);
