import { createServer } from 'node:http';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const { chromium } = await import(process.env.MCORE_PLAYWRIGHT || 'playwright-core');
const edge = process.env.MCORE_EDGE;
const web = fileURLToPath(new URL('../webui/', import.meta.url));
const sibling = fileURLToPath(new URL('../../cortico-world-self-awareness/webui/', import.meta.url));
const out = fileURLToPath(new URL('../assets/screenshots/', import.meta.url));
const readme = fileURLToPath(new URL('../assets/readme/', import.meta.url));
const selfOut = fileURLToPath(new URL('../../cortico-world-self-awareness/assets/screenshots/', import.meta.url));
const selfReadme = fileURLToPath(new URL('../../cortico-world-self-awareness/assets/readme/', import.meta.url));
const memoryIcon = fileURLToPath(new URL('../icon.svg', import.meta.url));
const selfIcon = fileURLToPath(new URL('../../cortico-world-self-awareness/icon.svg', import.meta.url));
const now = Date.parse('2026-11-28T19:30:00+08:00');
const iso = offset => new Date(now - offset * 60_000).toISOString();
const kinds = ['fact', 'self', 'episode', 'promise', 'note'];
const linesByKind = {
  fact: [
    '她点奶茶永远三分糖，不加珍珠。',
    '她喜欢靠窗的位置，不喜欢正对空调。',
    '她睡觉前会把手机反扣在桌上。',
    '她紧张的时候会反复摸袖口。',
    '她喜欢在雨天听旧爵士。',
    '她不太喜欢人多的场合，但愿意一起去书店。',
    '她心情不好时会一个人去楼下走两圈。',
    '她生日那天想去吃巷口那家面馆。',
    '她喜欢把重要的票根夹在书里。',
    '她最近在学做番茄牛腩。',
    '她喝咖啡只加燕麦奶，不加糖。',
    '她出门前一定会检查一次门锁。',
    '她看电影不喜欢提前看剧透。',
    '她冬天手脚容易冷，常备暖手宝。',
    '她整理桌面时习惯按颜色排书。',
    '她吃火锅必点藕片和豆皮。',
    '她坐车喜欢靠过道的位置。',
    '她对芒果过敏，家里从不买芒果。',
    '她睡前会听十分钟白噪音。',
    '她记不住路，但记得住每家店的味道。',
  ],
  self: [
    '她说「随便」通常不是真的随便。',
    '她其实很怕安静下来以后没人找她。',
    '她会在你出门后把灯留一盏。',
    '她不太会安慰人，但会一直听着。',
    '她喜欢把想说的话先在心里过一遍。',
    '她觉得自己记性很好，其实常忘钥匙。',
    '她不喜欢承诺，但答应的事会记住。',
    '她听到雨声会比平时睡得晚一点。',
    '她喜欢旧东西，尤其是用过很久的杯子。',
    '她不太擅长说再见，总是先转身。',
    '她会把喜欢的人的小习惯记很久。',
    '她有时候故意装傻，只是不想把气氛弄僵。',
    '她不喜欢被追问，但会自己慢慢说。',
    '她觉得「被记住」比「被夸奖」更重要。',
    '她一个人吃饭时会找有声音的店。',
    '她害怕自己说太多，又害怕说得不够。',
    '她喜欢在傍晚散步，不喜欢正午出门。',
    '她答应别人的事，会在心里反复确认。',
    '她不太会拒绝，但会找借口逃开。',
    '她其实很喜欢收到手写的字。',
  ],
  episode: [
    '第一次一起看海是在青岛，风很大，她把外套借给我。',
    '我们第一次聊天是在一个很吵的咖啡馆。',
    '上周日她加班到很晚，我给她带了热汤。',
    '有次下暴雨，我们被困在书店门口半小时。',
    '她第一次来我家，站在门口先夸了那盆薄荷。',
    '我们一起养的第一盆植物是薄荷。',
    '那天她走错路，绕了三条街才找到那家面馆。',
    '她生日那天我们排了很久的队，最后吃了路边摊。',
    '有次她生病，我陪她去医院，她在候诊室睡着了。',
    '我们第一次一起做饭，把厨房弄得全是面粉。',
    '那天她把相机落在咖啡馆，回去找时还在。',
    '我们一起看了一场很闷的电影，出来笑了很久。',
    '她第一次叫我名字的时候，我愣了一下。',
    '有次停电，我们点着蜡烛聊到半夜。',
    '她带我去她常去的旧书店，老板认识她。',
    '我们在地铁口分开，她走了几步又回头。',
    '那天下雪，她在楼下堆了一个很小的雪人。',
    '她第一次给我做饭，盐放多了，我们还是吃完了。',
    '我们在便利店躲雨，顺便买了一支一样的伞。',
    '有次她半夜发消息，只说了一句「你睡了吗」。',
  ],
  promise: [
    '答应周五下班前把相机还回来。',
    '答应提醒她周一交材料。',
    '下次见面带那本《夜航西飞》。',
    '答应陪她去看一次冬天的海。',
    '说好周末一起把阳台的薄荷换盆。',
    '答应她生日那天去吃巷口那家面馆。',
    '说好下个月一起去看那场展览。',
    '答应她不再熬夜等消息。',
    '说好下次她做饭我洗碗。',
    '答应帮她把旧照片整理成册。',
    '说好秋天去一次山里看红叶。',
    '答应她出差回来带那家店的点心。',
    '说好每周日晚上给家里打电话。',
    '答应她下次吵架先停下来。',
    '说好一起把客厅的灯换成暖色。',
    '答应她下次见面不迟到。',
    '说好把借她的书在下周还回去。',
    '答应她今年一起过生日。',
    '说好下次她难过时先听她说完。',
    '答应她春天去拍一次樱花。',
  ],
  note: [
    '家里的猫叫团子，怕生，但喜欢纸箱。',
    '备用钥匙放在玄关的小盒子里。',
    '这周物业要检修水管，周三停水。',
    '她最近在控制咖啡因，下午不喝咖啡。',
    '冰箱里的酸奶周五过期。',
    '明天上午十点有一个快递要收。',
    '她借走的那把伞还在玄关。',
    '这周末书店有签售，需要提前预约。',
    '团子的驱虫药快用完了。',
    '她下周出差三天，周四晚上回来。',
    '阳台的薄荷该浇水了。',
    '楼下新开了一家面馆，营业到十点。',
    '她的体检报告周五可以取。',
    '这周三晚上小区要停电两小时。',
    '她让我帮她留意那本书的二手版。',
    '冰箱里还有半盒她做的番茄牛腩。',
    '周末天气转凉，要记得收外套。',
    '她的公交卡放在客厅抽屉里。',
    '这周垃圾回收改到周六早上。',
    '她说明天想早起，记得定闹钟。',
  ],
};
const cards = Array.from({ length: 96 }, (_, index) => {
  const kind = kinds[index % kinds.length];
  const text = linesByKind[kind][Math.floor(index / kinds.length) % linesByKind[kind].length];
  const created = iso(18_000 - index * 190);
  return {
    id: `demo-${String(index + 1).padStart(2, '0')}`,
    kind,
    text,
    tags: index % 4 === 0 ? ['相处', '习惯'] : index % 4 === 1 ? ['计划'] : index % 4 === 2 ? ['旅途'] : ['日常'],
    source: 'tool',
    origin: 'tool',
    uses: index % 7 || 2,
    primedCount: index % 5,
    createdAt: created,
    updatedAt: created,
    lastUsedAt: index % 3 === 0 ? iso(80 + index * 90) : undefined,
    lastPrimedAt: index % 4 === 0 ? iso(200 + index * 70) : undefined,
    weight: .38 + (index % 6) * .1,
    status: index > 0 && index % 17 === 0 ? 'retired' : 'active',
    keepLongTerm: index % 13 === 0,
    dueAt: kind === 'promise' ? new Date(now + (index % 5 - 1) * 86_400_000).toISOString() : undefined,
    done: kind === 'promise' && index % 2 === 0,
    src: index === 0 ? { text: '她点奶茶永远三分糖，不加珍珠。', cursor: 3, ts: iso(160) } : undefined,
  };
});
const ownerTurns = [
  ['今天下班路上看到一家新开的书店，想起你说想看那本《夜航西飞》。', 3],
  ['周五晚上一起吃饭吗？我订了那家靠窗的位置。', 14],
  ['相机我放你桌上了，记得收。', 28],
  ['最近总是下雨，出门带伞。', 52],
  ['团子今天又把纸箱拆了。', 90],
].map(([text, offset], index) => ({ cursor: 100 - index, ts: iso(offset), text, sender: 'private:…8084' }));
const fishTurns = [
  ['记得呀，靠窗那家。你上次说想吃番茄牛腩。', 8],
  ['好，我周五早点回来。', 22],
  ['收到，相机在包里了。', 36],
  ['你也是，别淋雨。', 67],
  ['它可能觉得自己是建筑师。', 104],
].map(([text, offset], index) => ({ cursor: 50 - index, ts: iso(offset), text }));
const health = {
  cards: { active: 86, retired: 10, dead: 12 },
  recall: { calls: 142, cardsTouched: 38, primed: 67 },
  raw: { lines: 1284, archivedLines: 902, archivedDays: 38 },
  perDay: Array.from({ length: 14 }, (_, index) => ({ day: `2026-11-${String(15 + index).padStart(2, '0')}`, n: [3, 5, 2, 7, 4, 6, 3, 8, 5, 4, 7, 3, 6, 5][index] })),
  recent: { byKind: { fact: 6, self: 4, episode: 9, promise: 2 } },
  promises: { open: 3, overdue: 1, noDue: 0, repeatMin: 180, dueList: [{ text: '答应提醒她周一交材料', lateMin: 95, remindCount: 1 }] },
  backup: { count: 7, latest: '2026-11-28', dir: 'data/memory-core/backups' },
  chill: { eligible: 6, cold: 18, afterDays: 30 },
  deadIds: cards.filter(card => card.status === 'active').slice(12, 20).map(card => card.id),
};
const snapshot = {
  cards, turns: ownerTurns, plans: [], stats: { byDay: [], total: cards.length, avgWeight: .58, openPromises: 3 },
  docs: { enabled: true }, archive: { days: 38, retention: 365 }, site: { origin: 'http://127.0.0.1:7801' },
};
const thoughts = [
  ['wonder', '楼下的桂花好像一夜之间开了。去年闻到这个味道的时候，我还没搬来这里。', 5, '傍晚', 62, false, 0, false, '', 0],
  ['doubt', '他那句「随便」到底是什么意思，还是我想多了。', 7, '夜里', 34, true, 760, false, '明天要是还绕在这句上，就换个法子，别老在心里追问。', 300],
  ['reflect', '第一次一起看海那天风很大，她把外套借给我。后来每次看到海，先想起来的都是那件外套。', 8, '深夜', 28, false, 0, false, '', 0],
  ['plan', '周五之前把书看完，见面的时候可以聊最后一章。', 6, '下午', 48, false, 0, false, '', 0],
  ['synthesize', '「想一个人待着」和「不想一个人吃饭」并不矛盾。可能需要的是安静，不是空房间。', 7, '夜里', 31, false, 0, false, '', 0],
  ['reflect', '团子今天又把纸箱拆了，蹲在里面只露出一个耳朵。', 4, '下午', 55, false, 0, false, '', 0],
  ['wonder', '如果明天不下雨，就绕远一点走去书店。', 5, '清晨', 66, false, 0, false, '', 0],
  ['doubt', '我是不是把「记得」和「在意」混在一起了。', 6, '深夜', 25, true, 540, false, '', 0],
  ['plan', '把相机收好，别再落在外套口袋里。', 5, '上午', 52, false, 0, false, '', 0],
  ['reflect', '她说靠窗的位置，不喜欢正对空调。这种小事比生日更难记，但也更像一个人。', 8, '午后', 44, false, 0, false, '', 0],
  ['wonder', '雨停以后，玻璃上的水痕把路灯拉得很长。', 4, '夜里', 30, false, 0, false, '', 0],
  ['doubt', '有些话现在不说，会不会以后就找不到那个时机了。', 7, '深夜', 22, false, 0, true, '', 0],
  ['reflect', '她心情不好时会一个人去楼下走两圈。下次别急着问，先把灯留着。', 7, '傍晚', 40, false, 0, false, '', 0],
  ['synthesize', '书店、面馆、靠窗的位置，好像都在说同一件事：想留一个可以慢慢坐下来的地方。', 6, '下午', 46, false, 0, false, '', 0],
].map(([mode, text, importance, phase, energy, carry, carryGapMin, rest, nextNote, nextIn], index) => ({
  id: `thought-${index + 1}`, ts: iso(22 + index * 74), mode, text, importance, phase, energy,
  carry, carryGapMin, rest, nextNote, nextIn,
}));
const awareness = {
  enabled: true, model: 'deepseek-v4-flash', today: { count: 6, tokens: 2841 }, totalThoughts: 128,
  nextDueAt: new Date(now + 42 * 60_000).toISOString(), resting: false, error: '', writeToken: 'demo',
  limit: { count: 12 },
  note: { text: '如果明天还绕在这句上，就换个法子，别老在心里追问。', mode: 'doubt', in: 42 },
  thoughts, reflections: [
    { ts: iso(1800), fromCount: 12, text: '我好像更在意「被记住的小事」，而不是被正式地关心。' },
    { ts: iso(5200), fromCount: 9, text: '安静不等于离开。有些时候只是需要把话在心里放久一点。' },
  ],
};
const mime = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', svg: 'image/svg+xml', png: 'image/png' };
const memoryServer = createServer(async (request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  if (path.startsWith('/api/')) {
    const body = path === '/api/snapshot' ? snapshot
      : path === '/api/health' ? health
      : path === '/api/turns/fish' ? { rows: fishTurns, before: null }
      : path === '/api/docs' ? { rows: [] }
      : path === '/api/archive' ? []
      : path === '/api/source-context' ? ownerTurns.slice(0, 3)
      : path === '/api/keep-suggestions' ? []
      : path === '/api/maintenance' ? { duplicate: [], suspect: [], junk: [], retired: [] }
      : {};
    response.setHeader('Content-Type', 'application/json');
    return response.end(JSON.stringify(body));
  }
  try {
    const file = path === '/next' ? '/next.html' : path;
    const body = await readFile(`${web}${file}`);
    response.setHeader('Content-Type', mime[file.split('.').at(-1)] ?? 'application/octet-stream');
    response.end(body);
  } catch {
    response.writeHead(404);
    response.end();
  }
});
const awarenessServer = createServer(async (request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  if (path === '/api/data') {
    response.setHeader('Content-Type', 'application/json');
    return response.end(JSON.stringify(awareness));
  }
  if (path === '/' || path === '/index.html') {
    response.setHeader('Content-Type', mime.html);
    return response.end(await readFile(`${sibling}index.html`));
  }
  response.writeHead(404);
  response.end();
});
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
await Promise.all([mkdir(out, { recursive: true }), mkdir(readme, { recursive: true }), mkdir(selfOut, { recursive: true }), mkdir(selfReadme, { recursive: true })]);
const memoryPort = await listen(memoryServer);
const awarenessPort = await listen(awarenessServer);
let browser;
try {
  browser = await chromium.launch({ executablePath: edge, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, reducedMotion: 'no-preference' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const shot = async (url, wait, name) => {
    await page.goto(url);
    await wait();
    await page.screenshot({ path: `${out}${name}.png` });
  };
  await shot(`http://127.0.0.1:${memoryPort}/next?view=galaxy&atlas=story`,
    () => page.locator('.orbit-sector:visible').first().waitFor(), 'galaxy');
  await page.goto(`http://127.0.0.1:${memoryPort}/next?view=galaxy&atlas=story`);
  await page.locator('#btn-details').click();
  await page.locator('[data-atlas-card="demo-01"]').waitFor();
  await page.locator('[data-atlas-card="demo-01"]').click();
  await page.locator('.insp-head').waitFor();
  await page.screenshot({ path: `${out}detail.png` });
  await page.goto(`http://127.0.0.1:${memoryPort}/next?view=turns`);
  await page.locator('#turn-fish').click();
  await page.locator('.chat-line.fish').first().waitFor();
  await page.screenshot({ path: `${out}turns.png` });
  await page.goto(`http://127.0.0.1:${memoryPort}/next?view=health`);
  await page.locator('.health-wrap').waitFor();
  await page.screenshot({ path: `${out}health.png` });

  const selfPage = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2, reducedMotion: 'no-preference' });
  selfPage.on('pageerror', error => errors.push(error.message));
  await selfPage.goto(`http://127.0.0.1:${awarenessPort}/`);
  await selfPage.locator('#list .item').first().waitFor();
  await selfPage.screenshot({ path: `${selfOut}timeline.png` });
  await selfPage.locator('#filter-doubt').click();
  await selfPage.locator('#list .item.doubt').first().waitFor();
  await selfPage.screenshot({ path: `${selfOut}continuation.png` });
  await selfPage.goto(`http://127.0.0.1:${awarenessPort}/?theme=light`);
  await selfPage.locator('#list .item').first().waitFor();
  await selfPage.screenshot({ path: `${selfOut}light.png` });

  const dataUrl = async path => `data:image/${path.endsWith('.svg') ? 'svg+xml' : 'png'};base64,${(await readFile(path)).toString('base64')}`;
  const banner = async ({ background, icon, eyebrow, title, subtitle, note, file, bgFilter = 'saturate(.9)' }) => {
    const bannerPage = await browser.newPage({ viewport: { width: 1600, height: 600 }, deviceScaleFactor: 1 });
    await bannerPage.setContent(`<!doctype html><style>
      *{box-sizing:border-box}body{margin:0;width:1600px;height:600px;overflow:hidden;background:#07111c;font-family:"Microsoft YaHei","Segoe UI",sans-serif}
      .bg{position:absolute;inset:0;background:url('${await dataUrl(background)}') center/cover no-repeat;filter:${bgFilter}}
      .shade{position:absolute;inset:0;background:linear-gradient(90deg,#050b13 0%,#071321fa 42%,#071321d6 58%,#07132166 78%,#07132122 100%),linear-gradient(0deg,#050b13cc,transparent 55%)}
      .copy{position:absolute;left:86px;top:86px;width:800px;color:#f4f8ff}
      .brand{display:flex;align-items:center;gap:18px;margin-bottom:46px;color:#9fc5d8;font-size:16px;letter-spacing:.16em}
      .icon{width:74px;height:74px;border-radius:18px;box-shadow:0 12px 40px #0008}
      .eyebrow{font-size:15px;letter-spacing:.18em;color:#7ddacb;margin-bottom:16px}
      h1{font-size:70px;line-height:1.05;margin:0 0 20px;font-weight:700;letter-spacing:.03em}
      p{font-size:28px;line-height:1.55;margin:0;color:#c7d7e5}
      .note{position:absolute;left:88px;bottom:54px;font-size:16px;letter-spacing:.08em;color:#88a4b8}
      .rule{position:absolute;right:82px;bottom:58px;width:180px;height:1px;background:linear-gradient(90deg,transparent,#7ddacb)}
    </style><div class="bg"></div><div class="shade"></div><div class="copy">
      <div class="brand"><img class="icon" src="${await dataUrl(icon)}"> COOPANION / WORLD EXTENSION</div>
      <div class="eyebrow">${eyebrow}</div><h1>${title}</h1><p>${subtitle}</p>
    </div><div class="note">${note}</div><div class="rule"></div>`);
    await bannerPage.screenshot({ path: file });
    await bannerPage.close();
  };
  await banner({ background: `${out}galaxy.png`, icon: memoryIcon, eyebrow: 'MEMORY CORE', title: '记忆核心', subtitle: '聊过的重要事，下次还能接上。', note: '3D 记忆星河 · 本机存储 · 长期保留 · QQ 745879632', file: `${readme}banner.png` });
  await banner({ background: `${selfOut}timeline.png`, icon: selfIcon, eyebrow: 'SELF-AWARENESS', title: '自我意识', subtitle: '你不在的时候，她也会写下自己的想法。', note: '本机思绪时间线 · 可与记忆核心联动 · QQ 745879632', file: `${selfReadme}banner.png`, bgFilter: 'saturate(.85) blur(2px)' });
  if (errors.length) throw new Error(errors.join('\n'));
  console.log('Captured memory-core and self-awareness marketing images');
} finally {
  await browser?.close();
  memoryServer.close();
  awarenessServer.close();
}
