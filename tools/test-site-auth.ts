/**
 * 站点写接口的鉴权回归：令牌、Host 白名单、导出仍可下载。
 * 跑法：node --experimental-transform-types tools/test-site-auth.ts
 */
import { request as httpRequest } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MemorySite, type SiteHooks } from '../src/site.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
let bad = 0;
const ok = (cond: boolean, msg: string) => {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${msg}`);
  if (!cond) bad += 1;
};

let created = 0;
let assessed = 0;
let applied = 0;
const chilled: string[][] = [];
const hooks: SiteHooks = {
  snapshot: () => ({}) as never,
  docs: () => [],
  docRoots: () => [],
  createCard: () => {
    created += 1;
    return { id: 'x', kind: 'fact', text: 't' } as never;
  },
  updateCard: () => undefined,
  deleteCard: () => false,
  retireCard: () => false,
  restoreCard: () => false,
  lineage: () => ({ card: null, supersedes: [], replacedBy: null }),
  maintenance: () => ({ dupes: [], stale: [], junk: [], retired: [], promises: { noDue: [], overdue: [] } }),
  mergeCards: () => ({ kept: null, merged: 0 }),
  purgeCards: () => 0,
  health: () => ({}) as never,
  importData: () => ({}) as never,
  archiveSearch: () => [],
  deleteTurn: () => false,
  sourceContext: () => [],
  fishPage: () => ({ rows: [], before: null }),
  removeTurns: () => ({ removed: 0, hidden: 0 }),
  chillPreview: () => [{ id: 'candidate', text: '冷层候选', kind: 'episode', weight: 0.2, lastActivityAt: '2026-09-01T00:00:00.000Z', idleDays: 87, stamp: 'version' }],
  assessChill: async () => { assessed += 1; return { id: 'draft', suggestions: [] }; },
  applyChillReview: () => { applied += 1; return { kept: 0, chilled: 0, summarized: 0, duplicate: 0 }; },
  keepSuggestions: () => [],
  chillCards: (ids) => { chilled.push(ids); return ids.length; },
  warmCards: () => 0,
  patchState: () => ({}) as never,
  planAction: () => ({}),
  exportAll: () => ({ body: 'x', mime: 'text/plain', filename: 'x.txt' }),
};

const site = new MemorySite(hooks, join(root, 'webui'), 7877);
const origin = await site.start();
if (!origin) {
  console.log('FAIL 站点起不来');
  process.exit(1);
}
const port = Number(new URL(origin).port);
console.log(`站点 ${origin}`);

function call(
  method: string,
  path: string,
  opts: { headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, method, path, headers: { host: `127.0.0.1:${port}`, ...opts.headers } },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += String(c)));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
      },
    );
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

/* 1) 首页注入令牌 */
const home = await call('GET', '/');
const token = /name="mcore-token" content="([^"]+)"/.exec(home.body)?.[1] ?? '';
ok(home.status === 200 && token.length > 10, '1) 首页注入了令牌');
ok(home.body.includes('mcore-token'), '1) meta 标签在 HTML 里');

/* 1.1) 新版入口与旧页面共用站点令牌 */
const next = await call('GET', '/next');
const nextToken = /name="mcore-token" content="([^"]+)"/.exec(next.body)?.[1] ?? '';
ok(next.status === 200, `1.1) 新版入口可访问（${next.status}）`);
ok(next.body.includes('记忆核心 · 记忆星图') && home.body === next.body, '首页与新版地址打开同一记忆工作台');
ok(nextToken.length > 10 && nextToken === token, '1.1) 新版页面复用同一令牌');

for (const path of ['/observatory', '/observatory/']) {
  const observatory = await call('GET', path);
  ok(observatory.status === 302, `${path} 转入统一星图`);
  ok(!observatory.body.includes('mcore-token'), `${path} 不注入写入令牌`);
}
ok((await call('HEAD', '/observatory/galaxy.js')).status === 404, '已移除旧观测台星图绘制脚本');
for (const asset of ['atlas.js', 'scene.js', 'three.module.min.js', 'three.core.min.js', 'play.svg', 'pause.svg', 'film.svg']) {
  const file = await call('HEAD', `/starfield/${asset}`);
  ok(file.status === 200, `动态星河资源 ${asset} 可访问`);
}

/* 2) Host 白名单 */
const evilHost = await call('GET', '/api/snapshot', { headers: { host: 'evil.example' } });
ok(evilHost.status === 403, `2) Host: evil.example 被拒（${evilHost.status}）`);
const evilHome = await call('GET', '/', { headers: { host: 'evil.example' } });
ok(evilHome.status === 403, `2) 伪造 Host 连首页都拿不到令牌（${evilHome.status}）`);
const evilNext = await call('GET', '/next', { headers: { host: 'evil.example' } });
ok(evilNext.status === 403, `2) 伪造 Host 不能访问新版入口（${evilNext.status}）`);
const localhostHost = await call('GET', '/api/snapshot', { headers: { host: `localhost:${port}` } });
ok(localhostHost.status === 200, '2) localhost 放行');

/* 3) 写接口要令牌 */
const noToken = await call('POST', '/api/cards', {
  headers: { 'content-type': 'text/plain' },
  body: '{"kind":"fact","text":"没有令牌"}',
});
ok(noToken.status === 403 && created === 0, `3) text/plain 不带令牌被拒（${noToken.status}）`);

const wrongToken = await call('POST', '/api/cards', {
  headers: { 'content-type': 'application/json', 'x-mcore-token': 'wrong-token-wrong-token' },
  body: '{"kind":"fact","text":"错令牌"}',
});
ok(wrongToken.status === 403 && created === 0, `3) 错令牌被拒（${wrongToken.status}）`);

const withToken = await call('POST', '/api/cards', {
  headers: { 'content-type': 'application/json', 'x-mcore-token': token },
  body: '{"kind":"fact","text":"带对令牌"}',
});
ok(withToken.status === 201 && created === 1, `3) 正确令牌写入成功（${withToken.status}）`);

/* 4) 只读接口不受令牌影响，导出仍可下载 */
const snap = await call('GET', '/api/snapshot');
ok(snap.status === 200, '4) GET 不需要令牌');
const exp = await call('GET', '/api/export?fmt=json');
ok(exp.status === 200 && exp.body === 'x', '4) 导出链接照常能下');

/* 5) 新版页面注入的令牌也能执行写操作 */
const nextWrite = await call('POST', '/api/cards', {
  headers: { 'content-type': 'application/json', 'x-mcore-token': nextToken },
  body: '{"kind":"fact","text":"新版入口写入"}',
});
ok(nextWrite.status === 201 && created === 2, `5) 新版页面令牌可写入（${nextWrite.status}）`);

const preview = await call('GET', '/api/chill');
ok(preview.status === 200 && JSON.parse(preview.body)[0]?.id === 'candidate' && !chilled.length, '6) GET 冷层预览只读，不写卡');
const previewDenied = await call('GET', '/api/chill', { headers: { host: 'evil.example' } });
ok(previewDenied.status === 403, '6) 冷层预览仍检查 Host');
const chillHeaders = { 'content-type': 'application/json', 'x-mcore-token': token };
const denied = await call('POST', '/api/chill', { body: '{"ids":["candidate"]}' });
ok(denied.status === 403 && !chilled.length, '6) 整理仍需写令牌');
for (const body of ['{}', '{"ids":[]}', '{"ids":[null,0,{},""]}']) {
  const empty = await call('POST', '/api/chill', { headers: chillHeaders, body });
  ok(empty.status === 200 && JSON.parse(empty.body).changed === 0 && !chilled.length, `6) ${body} 不执行整理`);
}
const confirmed = await call('POST', '/api/chill', { headers: chillHeaders, body: '{"ids":["candidate"]}' });
ok(confirmed.status === 200 && JSON.parse(confirmed.body).changed === 1 && chilled[0]?.[0] === 'candidate', '6) 只提交选中的 ID');

for (const path of ['/api/chill/review', '/api/chill/review/apply']) {
  const before = assessed + applied;
  const blocked = await call('POST', path, { body: '{}' });
  const readOnly = await call('GET', path);
  ok(blocked.status === 403 && readOnly.status === 405 && assessed + applied === before, `${path} 只允许带令牌的 POST`);
  const accepted = await call('POST', path, { headers: chillHeaders, body: '{}' });
  ok(accepted.status === 200 && assessed + applied === before + 1, `${path} 带令牌进入对应流程`);
}

const suggestionsPath = '/api/keep-suggestions';
const keepBody = '{"id":"thought","decision":"keep"}';
ok((await call('GET', suggestionsPath)).status === 200, '7) 可以查看她保留的记忆');
ok((await call('POST', suggestionsPath, { headers: chillHeaders, body: keepBody })).status === 405, '7) 记录只读，不能再手动确认');

await site.stop();
console.log(bad ? `\n${bad} 项失败` : '\n全部通过');
process.exit(bad ? 1 : 0);
