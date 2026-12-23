/**
 * 0.4.0 的回归：原子写与备份、导入、承诺闭环、体检。
 * 跑法：node --experimental-transform-types tools/test-upgrade.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { mock } from 'node:test';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CardStore, RawLog, demoteTech } from '../src/store.ts';
import { rankCards, rankCardsScored, rankRaw } from '../src/recall.ts';
import { MemoryCoreWorld } from '../src/world.ts';
import { MEMORY_CORE_CONFIG_GROUP, MEMORY_CORE_DEFAULTS } from '../src/config.ts';
import type { SiteHooks } from '../src/site.ts';
import { TOOL_SPECS } from '../src/tools.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

let bad = 0;
const ok = (cond: boolean, msg: string) => {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${msg}`);
  if (!cond) bad += 1;
};

/* 1) 原子写：不留 .tmp，内容完整 */
{
  const dir = mkdtempSync(join(tmpdir(), 'mcore-atom-'));
  const store = new CardStore(dir);
  store.add({ kind: 'fact', text: '第一条用来验证原子写' });
  store.save(true);
  const file = join(dir, 'cards.jsonl');
  ok(existsSync(file), '1) cards.jsonl 写出来了');
  ok(!existsSync(`${file}.tmp`), '1) 没有残留 .tmp');
  ok(readFileSync(file, 'utf8').trim().split('\n').length === 1, '1) 行数正确');
}

/* 2) 每日备份：第二次写触发备份，轮转只留 7 份 */
{
  const dir = mkdtempSync(join(tmpdir(), 'mcore-bak-'));
  const store = new CardStore(dir);
  store.add({ kind: 'fact', text: '写入第一条', basis: 'inferred' });
  store.save(true);
  store.add({ kind: 'fact', text: '写入第二条触发备份' });
  store.save(true);
  const backups = readdirSync(join(dir, 'backups')).filter((f) => /^cards-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f));
  ok(backups.length === 1, `2) 当天生成 1 份备份（实际 ${backups.length}）`);
  const saved = JSON.parse(readFileSync(join(dir, 'backups', backups[0]), 'utf8').trim());
  ok(saved.basis === 'inferred', '2) 每日备份保留推测标记');
  for (let i = 1; i <= 9; i += 1) {
    writeFileSync(join(dir, 'backups', `cards-2026-01-${String(i).padStart(2, '0')}.jsonl`), '{}\n', 'utf8');
  }
  (store as unknown as { backupDay: string }).backupDay = '';
  store.add({ kind: 'fact', text: '第三次写入触发轮转' });
  store.save(true);
  const left = readdirSync(join(dir, 'backups')).filter((f) => /^cards-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f));
  ok(left.length === 7, `2) 轮转后留 7 份（实际 ${left.length}）`);
}

/* 3) 导入：同 id / 同文本都跳过，已有内容不被覆盖 */
{
  const dir = mkdtempSync(join(tmpdir(), 'mcore-imp-'));
  const store = new CardStore(dir);
  const first = store.add({ kind: 'fact', text: '她是西安人，不吃香菜。' }).card;
  store.add({ kind: 'episode', text: '昨天一起去吃了泡馍。' });
  const res = store.importCards([
    { ...first, text: '被改过的文本不该覆盖库里那条' },
    { kind: 'episode', text: '昨天一起去吃了泡馍。' },
    { kind: 'fact', text: '她养了一只叫年糕的猫。', createdAt: '2026-10-01T10:00:00.000Z', weight: 0.7 },
  ]);
  ok(res.added === 1 && res.skipped === 2, `3) 导入 1 条、跳过 2 条（实际 ${res.added}/${res.skipped}）`);
  ok(store.find(first.id)?.text === '她是西安人，不吃香菜。', '3) 同 id 的旧卡没有被覆盖');
  const cat = store.active().find((c) => c.text.includes('年糕'));
  ok(cat?.weight === 0.7 && cat?.source === 'import:backup', '3) 导入的卡保留权重并标记来源');
  ok(cat?.basis === undefined, '3) 普通导入不补来源判断');
  const fromTool = store.importCards([{ kind: 'fact', text: '撤销删除之后来源不该变成 import:backup', source: 'tool' }]);
  const kept = store.active().find((c) => c.text.includes('撤销删除之后来源不该变'));
  ok(fromTool.added === 1 && kept?.source === 'tool', '3) 恢复时保留原本的来源');

  const guess = store.add({ kind: 'fact', text: '她喜欢奶油味的冰淇淋', basis: 'inferred' }).card;
  const repeated = store.add({ kind: 'fact', text: guess.text, basis: 'inferred' });
  ok(repeated.merged && repeated.card.basis === 'inferred', '3) 重复推测仍是推测');
  const confirmed = store.add({ kind: 'fact', text: guess.text, basis: 'said' });
  ok(confirmed.merged && confirmed.card.basis === 'said', '3) 同文合并有明说就升级');
  store.add({ kind: 'fact', text: guess.text, basis: 'inferred', weight: 0.9 });
  ok(guess.basis === 'said' && guess.weight === 0.9, '3) 同文推测不覆盖明说，合并仍取最大权重');
  const target = store.add({ kind: 'fact', text: '她爱吃奶油冰淇淋', basis: 'inferred' }).card;
  const another = store.add({ kind: 'fact', text: '她喜欢奶油冰激凌', basis: 'inferred' }).card;
  store.merge(target.id, [guess.id, another.id]);
  ok(target.basis === 'said' && target.weight === 0.9, '3) 手动合并吸收明说，后续推测不能降级');
}

/* 4) 承诺：到期判定与可选的周期提醒 */
{
  const dir = mkdtempSync(join(tmpdir(), 'mcore-prom-'));
  const store = new CardStore(dir);
  const past = new Date(Date.now() - 3 * 86_400_000).toISOString();
  const card = store.add({ kind: 'promise', text: '每天发一条小黑盒帖子', dueAt: past }).card;
  ok(store.duePromises(Date.now(), 0).length === 1, '4) 到期未提醒 → 该提');
  store.update(card.id, { remindedAt: new Date().toISOString() });
  ok(store.duePromises(Date.now(), 0).length === 0, '4) 提醒过一次 + repeatDays=0 → 不再提（旧行为不变）');
  ok(store.duePromises(Date.now(), 1).length === 0, '4) 刚提醒过 + repeatDays=1 → 还不到时候');
  store.update(card.id, { remindedAt: past });
  ok(store.duePromises(Date.now(), 1).length === 1, '4) 三天前提醒过 + repeatDays=1 → 再提一次');
  const noDue = store.add({ kind: 'promise', text: '答应帮她看一眼配置' }).card;
  ok(store.promisesWithoutDue().some((c) => c.id === noDue.id), '4) 没截止时间的承诺能被单独列出来');
}

/* 5) 世界层：写承诺不带 dueAt 被挡、带 dueAt 通过、体检与导入能跑 */
{
  const dataDir = mkdtempSync(join(tmpdir(), 'mcore-up-'));
  const world = new MemoryCoreWorld({
    cfg: { ...MEMORY_CORE_DEFAULTS, enabled: true, siteEnabled: false, memoryEnabled: true },
    dataDir,
    timezone: 'Asia/Shanghai',
    botDir: dataDir,
  } as never);
  const host = { log: { info: () => {}, warn: () => {}, error: () => {} }, store: { range: () => [] } } as never;
  await world.start(host);
  const write = world.tools().find((t) => t.name === 'mcore_write')!;

  const reject = String(await write.handler({ kind: 'promise', text: '答应明早叫她起床' }));
  ok(reject.includes('dueAt'), '5) 承诺不带 dueAt → 被拒绝并提示问清楚');
  const accept = String(await write.handler({ kind: 'promise', text: '明早七点二十叫她起床', dueAt: '2026-11-06T07:20' }));
  ok(accept.includes('已记下'), '5) 带 dueAt 的承诺正常写入');
  const undated = String(await write.handler({ kind: 'promise', text: '答应下次见面给她带那本书', dueAt: 'none' }));
  ok(undated.includes('已记下'), '5) dueAt 写 none → 允许，存成「无截止」而不是逼模型编时间');

  const health = (world as unknown as { healthReport(): Record<string, any> }).healthReport();
  ok(health.cards.active >= 1 && Array.isArray(health.perDay) && health.perDay.length === 14, '5) 体检报告结构正常');
  ok(typeof health.backup.count === 'number' && health.raw.lines === 0, '5) 体检带备份与原文统计');
  ok(health.promises.noDue === 1, '5) 无截止的承诺被单独统计出来');
  ok(health.promises.repeating === 1, '5) 默认周期提醒是 1 天（过期未做每天提一次）');

  const importBackup = (world as unknown as { importBackup(p: unknown): Record<string, any> }).importBackup.bind(world);
  const report = importBackup({
    cards: [{ kind: 'fact', text: '导入进来的第一条', weight: 0.6 }],
    turns: [
      { cursor: 101, ts: new Date().toISOString(), sender: 'private:1', text: '这条原文应该被导进来' },
      { cursor: 102, ts: new Date().toISOString(), sender: 'private:1', text: '还有这条' },
    ],
    plans: [{ id: 'p1', time: '19:00', title: '一起去吃饭' }],
    state: { rawWatermark: 5000 },
  });
  ok(report.cards?.added === 1, '5) 导入加了 1 张卡');
  ok(report.turns?.added === 2, '5) 导入加了 2 行原文');
  ok(report.plans?.added === 1, '5) 导入加了 1 条日程');
  ok((world as unknown as { state: { rawWatermark?: number } }).state.rawWatermark === 5000, '5) 水位被接上');

  const again = importBackup({
    cards: [{ kind: 'fact', text: '导入进来的第一条', weight: 0.6 }],
    turns: [{ cursor: 101, ts: new Date().toISOString(), sender: 'private:1', text: '这条原文应该被导进来' }],
    plans: [{ id: 'p1', time: '19:00', title: '一起去吃饭' }],
    state: { rawWatermark: 10 },
  });
  ok(again.cards?.added === 0 && again.turns?.added === 0 && again.plans?.added === 0, '6) 重复导入一条都不加');
  ok((world as unknown as { state: { rawWatermark?: number } }).state.rawWatermark === 5000, '6) 水位只往前推，不会被旧备份倒回去');

  await world.stop();
}

/* 7) 归档检索：热数据之外的旧句子要能按关键词翻回来 */
{
  const dir = mkdtempSync(join(tmpdir(), 'mcore-arch-'));
  const old = new Date(Date.now() - 40 * 86_400_000).toISOString();
  const log = new RawLog(dir, 7, 90);
  log.add([
    { cursor: 1, ts: old, sender: 'private:1', text: '回民街那家泡馍店，你说下次带我去的那家' },
    { cursor: 2, ts: new Date().toISOString(), sender: 'private:1', text: '今天天气不错' },
  ]);
  ok(log.size === 1, `7) 只有热数据留在 turns.jsonl（${log.size} 行）`);
  const hits = rankRaw(log.readArchive(90, 5000), '泡馍店', 5);
  ok(hits.length === 1 && hits[0].text.includes('泡馍'), '7) 归档里的旧句子能搜到');
  const outside = rankRaw(log.readArchive(30, 5000), '泡馍店', 5);
  ok(outside.length === 0, '7) 窗口外的归档不返回');
}

/* 8) 来源脱敏 + 原文单条删除 */
{
  const dir = mkdtempSync(join(tmpdir(), 'mcore-priv-'));
  const log = new RawLog(dir, 7, 90);
  const now = new Date().toISOString();
  log.add([
    { cursor: 1, ts: now, sender: 'private:1940008084', text: '这条的来源要被脱敏，删掉它试试' },
    { cursor: 2, ts: now, sender: 'desktop-pet.chat', text: '这条不该被删' },
    { cursor: 3, ts: new Date(Date.now() - 40 * 86_400_000).toISOString(), sender: 'qq.private:1940008084', text: '四十天前的这条要进归档' },
  ]);
  ok(log.all()[0].sender === 'private:…8084', `8) 写入即脱敏（${log.all()[0].sender}）`);
  ok(log.all()[1].sender === 'desktop-pet.chat', '8) 不是号码的来源原样保留');
  ok(!readFileSync(join(dir, 'turns.jsonl'), 'utf8').includes('1940008084'), '8) turns.jsonl 里没有完整号码');
  const arch = log.readArchive(90, 100);
  ok(arch.length === 1 && arch[0].sender === 'qq.private:…8084', '8) 归档读取也脱敏');

  // 老版本写下的归档文件：手动造一行带号码的，scrub 之后应该消失
  writeFileSync(join(dir, 'archive', '2026-09-01.jsonl'), `${JSON.stringify({ cursor: 77, ts: '2026-09-01T10:00:00.000Z', sender: 'private:1940008084', text: '老格式的一行' })}\n`, 'utf8');
  const scrubbed = log.scrubArchiveSenders();
  ok(scrubbed === 1, `8) 老归档抹掉 1 行（实际 ${scrubbed}）`);
  ok(!readFileSync(join(dir, 'archive', '2026-09-01.jsonl'), 'utf8').includes('1940008084'), '8) 归档文件里也没有号码了');

  ok(log.remove(1) && !log.all().some((e) => e.cursor === 1), '8) 热数据能按 cursor 删');
  ok(log.remove(3), '8) 归档里的那条也能删');
  ok(log.readArchive(90, 100).every((e) => e.cursor !== 3), '8) 删完归档里也查不到');
  ok(!log.remove(999), '8) 不存在的 cursor 返回 false');
}

/* 9) 线索必中：requireHit 不许靠体重混进来 */
{
  const dir = mkdtempSync(join(tmpdir(), 'mcore-hit-'));
  const store = new CardStore(dir);
  store.add({ kind: 'fact', text: '完全无关的一条高权重记忆', weight: 1 });
  store.add({ kind: 'fact', text: '她不吃香菜，点外卖别放', weight: 0.5 });
  const loose = rankCards(store.active(), { query: '香菜', limit: 5 });
  const strict = rankCards(store.active(), { query: '香菜', limit: 5, requireHit: true });
  ok(loose.some((c) => c.text.includes('无关')), '9) 不要求命中时高权重卡会混进来');
  ok(strict.length === 1 && strict[0].text.includes('香菜'), '9) requireHit 只剩真的被线索命中的那条');
}

/* 10) 出处标注 + 每轮预激活 */
{
  const dataDir = mkdtempSync(join(tmpdir(), 'mcore-prime-'));
  const events: Array<Record<string, unknown>> = [];
  const pushed: Array<Record<string, any>> = [];
  const host = {
    log: { info: () => {}, warn: () => {}, error: () => {} },
    store: { range: ({ origin }: { origin?: string }) => (origin === 'external' ? events : []) },
    pushEvent: async (e: Record<string, unknown>) => {
      pushed.push(e as Record<string, any>);
      return true;
    },
  } as never;

  const world = new MemoryCoreWorld({
    cfg: { ...MEMORY_CORE_DEFAULTS, enabled: true, siteEnabled: false, memoryEnabled: true, preactivateLines: 2 },
    dataDir,
    timezone: 'Asia/Shanghai',
    botDir: dataDir,
  } as never);
  await world.start(host);

  const internals = world as unknown as {
    lastUserProbe: number;
    probeLastUser(now: number): number | null;
    maybePreactivate(now: Date): Promise<void>;
  };
  const write = world.tools().find((t) => t.name === 'mcore_write')!;
  const recall = world.tools().find((t) => t.name === 'mcore_recall')!;

  // 模拟对方刚说了一句
  events.push({
    cursor: 7,
    ts: new Date().toISOString(),
    senderKey: 'private:1940008084',
    text: '晚上点外卖吧，就那家泡馍',
  });
  internals.lastUserProbe = 0;
  internals.probeLastUser(Date.now());

  const w = String(await write.handler({ kind: 'fact', text: '她不吃香菜，点外卖别放香菜', weight: 0.7, basis: 'said' }));
  ok(w.includes('已记下'), '10) 写卡成功');

  const card = (world as unknown as { store: CardStore }).store.active().find((c) => c.text.includes('香菜'));
  ok(Boolean(card?.src?.ts), '10) 写卡时记下了出处时间');
  const recalled = String(await recall.handler({ query: '香菜 外卖' }));
  ok(recalled.includes('↩'), '10) 召回输出带 ↩ 出处标记');
  ok(recalled.includes('卡片本身是改写的'), '10) 召回首行说明这是改写不是原话');

  // 预激活：应该推一条，并记一次 primed
  pushed.length = 0;
  await internals.maybePreactivate(new Date());
  ok(pushed.length === 1 && pushed[0].type === 'mcore.prime', '10) 每轮预激活推了一条');
  ok(String(pushed[0]?.text ?? '').includes('香菜'), '10) 推的是被线索命中的那条');
  ok(String(pushed[0]?.text ?? '').includes('不是对方刚说的'), '10) 内容明确标了不是刚说的');
  const after = (world as unknown as { store: CardStore }).store.active().find((c) => c.id === card?.id);
  ok(after?.primedCount === 1, '10) 预激活记了一次 primed，不混进 uses');
  ok((after?.uses ?? 0) === 1, '10) uses 仍然只算工具召回那一次');

  // 同一句不重复推
  pushed.length = 0;
  await internals.maybePreactivate(new Date());
  ok(pushed.length === 0, '10) 同一句话不重复预激活');

  // 冷却期内换一句也不重复推同一张卡
  events.push({
    cursor: 8,
    ts: new Date().toISOString(),
    senderKey: 'private:1940008084',
    text: '香菜真的不能放啊',
  });
  internals.lastUserProbe = 0;
  internals.probeLastUser(Date.now());
  pushed.length = 0;
  await internals.maybePreactivate(new Date());
  ok(pushed.length === 0, '10) 两小时内不重复推同一张卡');

  const guess = '她可能喜欢香菜拌面';
  await write.handler({ kind: 'fact', text: guess, basis: 'inferred' });
  const marked = guess + '（这是我的推测，主人没确认过）';
  const result = String(await recall.handler({ query: '香菜拌面' }));
  await internals.maybePreactivate(new Date());
  ok(result.includes(marked) && String(pushed[0]?.text).includes(marked), '10) 有出处的显式推测在工具和预激活中标记一致');

  await world.stop();
}

{
  const rain = '今天又下雨了';
  const bus = '等公交等了好久';
  const shop = '还是在那家便利店门口';
  const stories = [
    '下雨，公交，便利店，躲雨时聊了很久',
    '下雨，公交，书店，借了把伞',
    '下雨，地铁，便利店，买了热牛奶',
    '晴天，公交，便利店，买了张明信片',
  ];
  const base = Date.parse('2026-12-22T04:00:00Z');
  mock.timers.enable({ apis: ['Date'], now: base });
  function chat(texts = stories) {
    const dataDir = mkdtempSync(join(tmpdir(), 'mcore-late-'));
    const cfg = { ...MEMORY_CORE_DEFAULTS, enabled: true, siteEnabled: false, proactiveEnabled: false, captureTurns: false };
    const events: Record<string, unknown>[] = [];
    const sent: string[] = [];
    const host = {
      store: { range: ({ origin }: { origin: string }) => origin === 'external' ? [...events].reverse() : [] },
      pushEvent: async (event: { type: string; text: string }, options: { trigger: string }) => {
        if (event.type === 'mcore.prime' && options.trigger === 'piggyback') sent.push(event.text);
        return accepted;
      },
    };
    const open = () => {
      const world = new MemoryCoreWorld({ cfg, dataDir, timezone: 'Asia/Shanghai', botDir: dataDir } as never);
      const core = world as unknown as {
        host: typeof host;
        store: CardStore;
        onTurnEnded(): void;
        tick(force: boolean): Promise<void>;
        lastUserProbe: number;
        probeLastUser(now: number): number | null;
        maybePreactivate(now: Date): Promise<void>;
      };
      core.host = host;
      return core;
    };
    let core = open();
    const cards = texts.map(text => core.store.add({
      kind: 'episode', text, createdAt: new Date(base).toISOString(), weight: 0.6, basis: 'said',
    }).card);
    let time = base;
    let accepted = true;
    const probe = async () => {
      core.lastUserProbe = 0;
      core.probeLastUser(time);
      await core.maybePreactivate(new Date(time));
    };
    const say = async (text: string, extra = {}, gap = 60_000) => {
      time += gap;
      mock.timers.setTime(time);
      events.push({ cursor: events.length + 1, ts: new Date(time).toISOString(), senderKey: 'private:123', text, ...extra });
      await probe();
    };
    return {
      cards, sent, say, probe, cfg, dataDir, store: core.store,
      accept(value: boolean) { accepted = value; },
      restart() { core = open(); },
      async race() {
        const tick = core.tick(false);
        core.onTurnEnded();
        await tick;
      },
    };
  }

  for (const texts of [stories, [...stories].reverse()]) {
    const trial = chat(texts);
    await trial.say(rain);
    await trial.say(bus);
    ok(!trial.sent.length && trial.cards.every(card => !card.primedCount && !card.uses),
      '10) 下雨、公交仍有歧义，前两轮不投递也不记账');
    await trial.say(shop);
    const target = trial.cards.find(card => card.text === stories[0])!;
    ok(trial.sent.length === 1 && trial.sent[0].includes(stories[0]) && !stories.slice(1).some(text => trial.sent[0].includes(text))
      && target.primedCount === 1 && !target.uses && trial.cards.every(card => card === target || !card.primedCount),
      '10) 三轮只送 A 一次，颠倒入库顺序结果不变');
  }
  const alone = chat();
  await alone.say(shop);
  ok(!alone.sent.length && alone.cards.every(card => !card.primedCount), '10) 新实例只说同一句便利店无法认定 A');
  const clear = chat();
  await clear.say('下雨时等公交，在便利店躲雨');
  ok(clear.sent.length === 1 && clear.sent[0].includes(stories[0]) && !/借了把伞|热牛奶|明信片/.test(clear.sent[0]),
    '10) 单轮已说清立即只送 A');
  const sunny = chat();
  await sunny.say('今天是晴天');
  ok(sunny.sent.length === 1 && sunny.sent[0].includes(stories[3]), '10) 晴天唯一命中 D，不等第三句');
  await sunny.say(bus);
  await sunny.say(shop);
  ok(sunny.sent.length === 1, '10) 晴天换掉下雨后，后两句不再带出 A');
  const distinct = chat(['海边露营捡到贝壳', '深山滑雪丢了手套']);
  await distinct.say('还记得海边露营和深山滑雪吗');
  ok(distinct.sent.length === 1 && distinct.cards.every(card => card.primedCount === 1),
    '10) 同句说清两段不同经历，仍按原名额直接推送');

  for (const [name, extra] of [
    ['换人', { senderKey: 'private:456' }], ['换会话', { meta: { sessionId: 'other' } }],
    ['换运行分片', { run: 'other' }], ['不明身份', { senderKey: 'private:' }], ['无游标', { cursor: -1 }],
  ] as const) {
    const trial = chat();
    await trial.say(rain);
    await trial.say(bus, extra);
    await trial.say(shop);
    ok(!trial.sent.length, '10) ' + name + '不能串起前后线索');
  }
  for (const [name, middle, extra] of [
    ['重复', rain], ['同义', '今天真是雨天'], ['泛词', '今天还是这样'],
    ['回执', bus, { type: 'qq-official.sent' }], ['鱼回复', bus, { senderKey: 'desktop-pet.self' }],
    ['消息包装', '【公交】今天还是这样'], ['按原话', bus, { meta: { text: '今天还是这样' } }],
  ] as const) {
    const trial = chat();
    await trial.say(rain);
    await trial.say(middle, extra);
    await trial.say(shop);
    ok(!trial.sent.length, '10) ' + name + '不能补齐公交线索');
  }
  for (const mode of ['明确换题', '无关话题', '超时', '重启', '关预激活', '关记忆', '退休', '冷层', '更正', '更正仍匹配']) {
    const trial = chat();
    const target = trial.cards[0];
    await trial.say(rain);
    await trial.say(bus);
    if (mode === '明确换题') await trial.say('换个话题，也说说公交');
    if (mode === '无关话题') await trial.say('明晚去看电影吧');
    if (mode === '重启') trial.restart();
    if (mode.startsWith('关')) {
      if (mode === '关预激活') trial.cfg.preactivateLines = 0;
      else trial.cfg.memoryEnabled = false;
      await trial.say(shop);
      trial.cfg.preactivateLines = 2;
      trial.cfg.memoryEnabled = true;
    }
    if (mode === '退休') trial.store.retire(target.id);
    if (mode === '冷层') trial.store.chill([target.id]);
    if (mode.startsWith('更正')) {
      const dir = join(trial.dataDir, 'self-awareness');
      mkdirSync(dir);
      const text = mode === '更正' ? '地铁，便利店，改买了茶' : '下雨，公交，便利店，改买了茶';
      writeFileSync(join(dir, 'growth-edits.json'), JSON.stringify([{ cardId: target.id, cardText: target.text, text }]));
    }
    await trial.say(shop, {}, mode === '超时' ? 9 * 60_000 + 1 : 60_000);
    if (mode === '更正仍匹配') {
      ok(trial.sent.length === 1 && trial.sent[0].includes('改买了茶') && !trial.sent[0].includes('聊了很久'),
        '10) 等待期间更正后仍匹配，只推最新文字');
    } else ok(!trial.sent.length && !target.primedCount, '10) ' + mode + '后不能用旧依据推卡');
  }
  const halves = chat(['下雨，操场', '下雨，公园', '公交，学校', '公交，商场']);
  await halves.say(rain);
  await halves.say(bus);
  ok(!halves.sent.length, '10) 两轮各中不同的卡，不拼成经历');
  const topic = chat();
  await topic.say(rain);
  await topic.say(bus);
  await topic.say('换个话题：' + shop);
  ok(!topic.sent.length, '10) 清理说话人前缀不能漏掉冒号前的换题提示');
  const wrapped = chat();
  await wrapped.say('【便利店】' + rain);
  await wrapped.say('【便利店】' + bus);
  ok(!wrapped.sent.length, '10) 包装里的地点不算独立线索');
  await wrapped.say(shop);
  ok(wrapped.sent.length === 1 && wrapped.sent[0].includes(stories[0]), '10) 清理包装后仍可按原话认出 A');
  const split = chat(['便利店，热茶', '便利服务', '利店招牌']);
  await split.say('真的很便利');
  await split.say('看见利店');
  ok(!split.sent.length, '10) 便利和利店是同一词的重叠二元组');

  const pair = chat(stories.slice(0, 3));
  await pair.say(bus);
  await pair.say(shop);
  ok(pair.sent.length === 1 && pair.sent[0].includes(stories[0]), '10) 两轮足够就送，不等凑满三轮');
  const changed = chat();
  await changed.say(rain);
  await changed.say(bus);
  const dir = join(changed.dataDir, 'self-awareness');
  mkdirSync(dir);
  const before = { id: 'early', ts: '2026-12-19T04:00:00Z', text: '下雨等公交时，想建议去便利店。' };
  const after = { id: 'later', ts: '2026-12-20T04:00:00Z', text: '下雨等公交时，我改主意了，便利店太远。' };
  writeFileSync(join(dir, 'thoughts.jsonl'), [before, after].map(item => JSON.stringify(item)).join('\n'));
  const entry = (topic: string) => ({ topic, sources: [before.id, after.id], change: { beforeId: before.id, afterId: after.id } });
  writeFileSync(join(dir, 'reflections.jsonl'), JSON.stringify({ review: { entries: [entry('下雨'), entry('便利店')] } }));
  await changed.say(shop);
  const topicId = (word: string) => createHash('sha256').update(JSON.stringify(['topic', word])).digest('hex');
  const state = JSON.parse(readFileSync(join(changed.dataDir, 'memory-core', 'state.json'), 'utf8'));
  ok(changed.sent.length === 1 && changed.sent[0].includes(stories[0]) && changed.sent[0].includes(after.text)
    && state.primedChanges?.[topicId('便利店')] === after.id && !state.primedChanges[topicId('下雨')],
    '10) 转变只用当前话题，和跨轮经历同次投递，分别记账');

  const retry = chat();
  await retry.say(rain);
  await retry.probe();
  await retry.say(bus);
  retry.accept(false);
  await retry.say(shop);
  ok(retry.sent.length === 1 && !retry.cards[0].primedCount && !retry.cards[0].lastPrimedAt, '10) 投递失败不计数、不冷却');
  retry.accept(true);
  await retry.race();
  await retry.probe();
  await retry.say('下雨等公交在便利店躲雨');
  ok(retry.sent.length === 2 && retry.sent.every(text => text.includes(stories[0])) && retry.cards[0].primedCount === 1,
    '10) 心跳与回合结束并发重试仅成功一次，后续单轮遵守冷却');

  for (const lines of [1, 2]) {
    const trial = chat();
    trial.cfg.preactivateLines = lines;
    trial.store.update(trial.cards[0].id, { basis: 'inferred' });
    trial.store.add({ kind: 'fact', text: '早餐爱喝豆浆', basis: 'said' });
    await trial.say(rain);
    await trial.say(bus);
    await trial.say(shop + '，早餐爱喝豆浆');
    const text = trial.sent.join('');
    ok(trial.sent.length === 1 && text.includes('早餐爱喝豆浆') && (text.match(/· /g) ?? []).length === lines
      && (lines === 1 ? !trial.cards[0].primedCount : text.includes(stories[0] + '（这是我的推测，主人没确认过）'))
      && trial.cards[0].basis === 'inferred' && !trial.cards[0].uses, '10) 明确卡优先，跨轮占原有名额并保留推测保护 ' + lines);
  }
  mock.timers.reset();
}

/* 11) 关掉预激活就一条都不推 */
{
  const dataDir = mkdtempSync(join(tmpdir(), 'mcore-primeoff-'));
  const events: Array<Record<string, unknown>> = [];
  const pushed: Array<Record<string, unknown>> = [];
  const host = {
    log: { info: () => {}, warn: () => {}, error: () => {} },
    store: { range: ({ origin }: { origin?: string }) => (origin === 'external' ? events : []) },
    pushEvent: async (e: Record<string, unknown>) => {
      pushed.push(e);
      return true;
    },
  } as never;
  const world = new MemoryCoreWorld({
    cfg: { ...MEMORY_CORE_DEFAULTS, enabled: true, siteEnabled: false, memoryEnabled: true, preactivateLines: 0 },
    dataDir,
    timezone: 'Asia/Shanghai',
    botDir: dataDir,
  } as never);
  await world.start(host);
  const write = world.tools().find((t) => t.name === 'mcore_write')!;
  const internals = world as unknown as { lastUserProbe: number; probeLastUser(n: number): number | null; maybePreactivate(d: Date): Promise<void> };
  await write.handler({ kind: 'fact', text: '她不吃香菜，点外卖别放香菜', weight: 0.7 });
  events.push({ cursor: 9, ts: new Date().toISOString(), senderKey: 'private:1', text: '晚上点外卖吧' });
  internals.lastUserProbe = 0;
  internals.probeLastUser(Date.now());
  await internals.maybePreactivate(new Date());
  ok(pushed.length === 0, '11) preactivateLines=0 时完全不推');
  await world.stop();
}

/* 12) 单字噪音要被 minBigrams 挡住；缺配置键时回落到默认 2 条 */
{
  const dir = mkdtempSync(join(tmpdir(), 'mcore-bigram-'));
  const store = new CardStore(dir);
  store.add({ kind: 'fact', text: '今天心情不错，适合出门' });
  const onlyChar = rankCards(store.active(), { query: '今', limit: 5, requireHit: true });
  const noChar = rankCards(store.active(), { query: '今', limit: 5, requireHit: true, minBigrams: 1 });
  ok(onlyChar.length === 1, '12) 单字也能命中（requireHit 不管长度）');
  ok(noChar.length === 0, '12) minBigrams=1 把单字噪音挡掉');

  const dataDir = mkdtempSync(join(tmpdir(), 'mcore-predef-'));
  const cfg = { ...MEMORY_CORE_DEFAULTS, enabled: true, siteEnabled: false, memoryEnabled: true } as Record<string, unknown>;
  delete cfg.preactivateLines;
  const world = new MemoryCoreWorld({ cfg, dataDir, timezone: 'Asia/Shanghai', botDir: dataDir } as never);
  await world.start({ log: { info: () => {}, warn: () => {}, error: () => {} }, store: { range: () => [] } } as never);
  const count = (world as unknown as { preactivateCount(): number }).preactivateCount();
  ok(count === 2, `12) config 里没有这个键时回落到 2（实际 ${count}）`);
  await world.stop();
}

/* 13) 冷层：只沉该沉的，能捞回来 */
{
  const dir = mkdtempSync(join(tmpdir(), 'mcore-cold-'));
  const store = new CardStore(dir);
  const old = new Date(Date.now() - 200 * 86_400_000).toISOString();
  const plain = store.add({ kind: 'episode', text: '两百天前的一条低权重记忆', weight: 0.4, createdAt: old }).card;
  const heavy = store.add({ kind: 'episode', text: '两百天前但权重很高的一条', weight: 0.9, createdAt: old }).card;
  const prom = store.add({ kind: 'promise', text: '两百天前没做完的承诺', weight: 0.4, createdAt: old, dueAt: '2026-01-01T10:00' }).card;
  const fresh = store.add({ kind: 'fact', text: '昨天刚记的一条', weight: 0.4 }).card;

  const eligible = store.chillEligible(180).map((c) => c.id);
  ok(eligible.includes(plain.id), '13) 久的低权重经历 → 进候选');
  ok(!eligible.includes(heavy.id), '13) 高权重不沉');
  ok(!eligible.includes(prom.id), '13) 没做完的承诺不沉');
  ok(!eligible.includes(fresh.id), '13) 新的不沉');
  const factOld = store.add({ kind: 'fact', text: '两百天前的一条低权重事实', weight: 0.4, createdAt: old }).card;
  ok(!store.chillEligible(180).some((c) => c.id === factOld.id), '13) 低权重的事实也不沉（只沉流水账）');

  ok(store.chill([plain.id]) === 1, '13) 能沉到冷层');
  ok(!store.recallable().some((c) => c.id === plain.id), '13) 冷层不进 recallable');
  ok(store.active().some((c) => c.id === plain.id), '13) 但还在 active 里（没删）');
  ok(store.warm([plain.id]) === 1 && store.recallable().some((c) => c.id === plain.id), '13) 能一键回暖');
  ok(store.chillEligible(0).length === 0, '13) chillAfterDays=0 时没有候选');

  store.chill([plain.id]);
  store.update(plain.id, { keepLongTerm: true });
  ok(plain.keepLongTerm === true && !plain.coldAt && plain.weight === 0.4, '13) 长期保留不加权，冷卡立即回暖');
  ok(store.chill([plain.id]) === 0 && !store.chillEligible().some((c) => c.id === plain.id), '13) 长期保留不在冷层候选中，底层也不会下沉');
  const revised = store.revise(plain.id, '两百天前的一条低权重记忆（补充）')!;
  ok(revised.keepLongTerm === true, '13) 网页改正文继承长期保留');
  const target = store.add({ kind: 'episode', text: '另一张可合并的冷层记忆', weight: 0.4, createdAt: old }).card;
  store.chill([target.id]);
  store.merge(target.id, [revised.id]);
  ok(target.keepLongTerm === true && !target.coldAt, '13) 合并保留标记并回暖');
  const restored = new CardStore(mkdtempSync(join(tmpdir(), 'mcore-keep-restore-')));
  restored.importCards(JSON.parse(JSON.stringify([{ ...target, coldAt: old }])));
  ok(restored.find(target.id)?.keepLongTerm === true && !restored.find(target.id)?.coldAt, '13) 导入恢复保留标记，且不恢复冲突的冷层状态');
}

/* 14) 冷层在召回里的表现：搜索还能找到并标 ❄，「最近」不带它 */
{
  const dataDir = mkdtempSync(join(tmpdir(), 'mcore-coldrecall-'));
  const world = new MemoryCoreWorld({
    cfg: { ...MEMORY_CORE_DEFAULTS, enabled: true, siteEnabled: false, memoryEnabled: true, recallMaxChars: 120 },
    dataDir,
    timezone: 'Asia/Shanghai',
    botDir: dataDir,
  } as never);
  await world.start({ log: { info: () => {}, warn: () => {}, error: () => {} }, store: { range: () => [] } } as never);
  const write = world.tools().find((t) => t.name === 'mcore_write')!;
  const recall = world.tools().find((t) => t.name === 'mcore_recall')!;
  await write.handler({ kind: 'fact', text: '很久以前的一条无关记忆，说要去修自行车', weight: 0.4, basis: 'said' });
  const store = (world as unknown as { store: CardStore }).store;
  const id = store.active()[0].id;
  store.chill([id]);

  const recent = String(await recall.handler({}));
  ok(!recent.includes('自行车'), '14) 「最近」不带冷层');
  const weak = String(await recall.handler({ query: '土星轨道' }));
  ok(weak.includes('下面只是沾边') && weak.includes('自行车'), '14) 弱匹配仍会作为线索返回');
  ok(Boolean(store.find(id)?.coldAt) && store.find(id)?.uses === 0 && !store.find(id)?.lastUsedAt, '14) 弱匹配不计数、不刷新时间、不回暖');
  const punctuation = String(await recall.handler({ mode: 'search', query: '？！' }));
  ok(punctuation.includes('有效的关键词') && Boolean(store.find(id)?.coldAt), '14) 无有效词的搜索不退化成最近召回');
  const searched = String(await recall.handler({ mode: 'search', query: '自行车' }));
  ok(searched.includes('❄'), '14) 搜索仍然找得到冷层，并标 ❄');
  ok(!store.find(id)?.coldAt, '14) 真被用上一次就自动回暖');

  const strong = Array.from({ length: 3 }, (_, ix) => store.add({
    kind: 'episode', text: `唯一码银河望远镜记录 ${ix} ${'长'.repeat(140)}`,
  }).card);
  store.chill(strong.map((c) => c.id));
  const limited = String(await recall.handler({ query: '银河望远镜' }));
  ok(strong.some((c) => limited.includes(c.id.slice(0, 8))) && strong.some((c) => !limited.includes(c.id.slice(0, 8))), '14) 输出预算使部分强匹配没有返回');
  ok(strong.every((c) => limited.includes(c.id.slice(0, 8)) ? c.uses === 1 && !c.coldAt : c.uses === 0 && Boolean(c.coldAt)), '14) 只计数并回暖实际返回的强匹配');

  const hooks = (world as unknown as { siteHooks(): SiteHooks }).siteHooks();
  const old = new Date(Date.now() - 45 * 86_400_000).toISOString();
  const a = store.add({ kind: 'episode', text: '候选甲，留在普通记忆', createdAt: old, weight: 0.2 }).card;
  const b = store.add({ kind: 'note', text: '候选乙，确认前设为长期保留', createdAt: old, weight: 0.2 }).card;
  const c = store.add({ kind: 'episode', text: '候选丙，留待下次整理', createdAt: old, weight: 0.2 }).card;
  const preview = hooks.chillPreview();
  ok([a, b, c].every((card) => preview.some((row) => row.id === card.id && row.lastActivityAt === old && row.idleDays >= 45 && row.text === card.text && row.weight === card.weight)), '14) 候选预览提供逐条依据');
  ok(hooks.chillCards([]) === 0 && hooks.chillCards(['invalid']) === 0, '14) 空选或无效 ID 不执行整理');
  hooks.updateCard(b.id, { keepLongTerm: true });
  ok(!hooks.health().deadIds.includes(b.id), '14) 长期保留不进体检的批量退休名单');
  ok(hooks.chillCards([a.id, b.id, id]) === 1 && Boolean(a.coldAt) && !b.coldAt && !c.coldAt, '14) 只沉选中的实时合格卡，跳过改为长期保留或原本不合格的卡');
  hooks.updateCard(b.id, { keepLongTerm: false });
  ok(!b.keepLongTerm && hooks.chillPreview().some((row) => row.id === b.id), '14) 网页取消长期保留后恢复正常候选判定');
  await world.stop();
}

/* 15) 夜间整理：夜里备料，下次开口才交付 */
{
  const dataDir = mkdtempSync(join(tmpdir(), 'mcore-nightly-'));
  const pushed: Array<Record<string, any>> = [];
  const host = {
    log: { info: () => {}, warn: () => {}, error: () => {} },
    store: { range: () => [] },
    pushEvent: async (e: Record<string, unknown>) => {
      pushed.push(e as Record<string, any>);
      return true;
    },
  } as never;
  const world = new MemoryCoreWorld({
    cfg: { ...MEMORY_CORE_DEFAULTS, enabled: true, siteEnabled: false, memoryEnabled: true, nightlyConsolidate: true, nightlyHour: 1 },
    dataDir,
    timezone: 'Asia/Shanghai',
    botDir: dataDir,
  } as never);
  await world.start(host);

  const internals = world as unknown as {
    maybeNightly(d: Date): Promise<void>;
    deliverNightly(): Promise<void>;
    state: { nightlyPending?: { day: string; text: string }; lastNightlyDay?: string };
    raw: RawLog;
  };
  // 夜间整理只在过了 nightlyHour 之后跑，测试得显式构造那个时刻——
  // 用 new Date() 的话，凌晨 0 点跑测试就会因为 0 < 1 直接返回，跟被测逻辑无关地挂掉
  const now = new Date();
  now.setHours(2, 30, 0, 0);
  const iso = now.toISOString();

  // 只有两句：不整
  internals.raw.add([
    { cursor: 1, ts: iso, sender: 'private:1', text: '今天出去走了走' },
    { cursor: 2, ts: iso, sender: 'private:1', text: '有点累' },
  ]);
  await internals.maybeNightly(now);
  ok(!internals.state.nightlyPending, '15) 一天不到四句不备料');

  internals.state.lastNightlyDay = undefined;
  internals.raw.add([
    { cursor: 3, ts: iso, sender: 'private:1', text: '明天记得帮我把简历改一下' },
    { cursor: 4, ts: iso, sender: 'private:1', text: '还有那家店周三要订位' },
    { cursor: 5, ts: iso, sender: 'private:1', text: '晚上想吃点热的' },
  ]);
  await internals.maybeNightly(now);
  ok(Boolean(internals.state.nightlyPending), '15) 够料时先备着，不立刻推');
  ok(pushed.length === 0, '15) 凌晨推送的问题没了：备料阶段不 push');

  await internals.deliverNightly();
  ok(pushed.length === 1 && pushed[0].type === 'mcore.nightly', '15) 下次开口时交付');
  ok(String(pushed[0]?.text ?? '').includes('不用凑数'), '15) 交付时不逼产出（记过的不用再记，不用凑数）');
  ok(!String(pushed[0]?.text ?? '').includes('最多写 3 条'), '15) 去掉了「最多写 3 条」这种数量压力');
  ok(!internals.state.nightlyPending, '15) 交付后清掉备料');

  await internals.deliverNightly();
  ok(pushed.length === 1, '15) 不会重复交付');
  await world.stop();
}

/* 16) 日程参数改平 + 常驻体积守门 */
{
  const dataDir = mkdtempSync(join(tmpdir(), 'mcore-plan-'));
  const world = new MemoryCoreWorld({
    cfg: { ...MEMORY_CORE_DEFAULTS, enabled: true, siteEnabled: false, memoryEnabled: true },
    dataDir,
    timezone: 'Asia/Shanghai',
    botDir: dataDir,
  } as never);
  await world.start({ log: { info: () => {}, warn: () => {}, error: () => {} }, store: { range: () => [] } } as never);
  const plan = world.tools().find((t) => t.name === 'mcore_plan')!;

  const flat = String(await plan.handler({ action: 'add', time: '09:30', title: '吃早饭' }));
  ok(flat.includes('加了 1 项'), '16) 扁平参数（time/title）能加日程');
  const legacy = String(await plan.handler({ action: 'add', items: [{ time: '10:00', title: '看医生' }] }));
  ok(legacy.includes('加了 1 项'), '16) 老的 items 数组仍然兼容');
  const list = String(await plan.handler({ action: 'list' }));
  ok(list.includes('吃早饭') && list.includes('看医生'), '16) 两条都在');
  await world.stop();

  const write = TOOL_SPECS.find((t) => t.name === 'mcore_write')!;
  const required = (write.parameters as { required?: string[] }).required ?? [];
  ok(required.includes('kind') && required.includes('text'), '16) 写入的必填项没丢');
  for (const tool of TOOL_SPECS.filter((t) => t.name === 'mcore_write' || t.name === 'mcore_update')) {
    const schema = tool.parameters as { required: string[]; properties: { basis?: { enum: string[] } } };
    ok(!schema.required.includes('basis') && schema.properties.basis?.enum.join() === 'said,inferred', `16) ${tool.name} 可选 basis`);
  }

  // 常驻成本守门：改 schema 时别不知不觉又胖回去
  const schemaChars = TOOL_SPECS.reduce((n, t) => n + JSON.stringify(t).length, 0);
  // 统一换行再数：Windows 检出是 CRLF，会多算一倍换行
  const promptChars = readFileSync(join(root, 'ENV_PROMPT.md'), 'utf8').replace(/\r\n/g, '\n').trim().length;
  // basis 的说明值这份钱，上限从 3150 抬到 3200；再涨就该挤掉别的废话
  ok(schemaChars <= 3200, `16) schema ≤ 3200 字符（现在 ${schemaChars}）`);
  ok(promptChars <= 520, `16) 提示词 ≤ 520 字（现在 ${promptChars}）`);
}

/* 17) 召回分两档口气：对得上的 / 只是沾边 */
{
  const dataDir = mkdtempSync(join(tmpdir(), 'mcore-tier-'));
  const world = new MemoryCoreWorld({
    cfg: { ...MEMORY_CORE_DEFAULTS, enabled: true, siteEnabled: false, memoryEnabled: true },
    dataDir,
    timezone: 'Asia/Shanghai',
    botDir: dataDir,
  } as never);
  await world.start({ log: { info: () => {}, warn: () => {}, error: () => {} }, store: { range: () => [] } } as never);
  const write = world.tools().find((t) => t.name === 'mcore_write')!;
  const recall = world.tools().find((t) => t.name === 'mcore_recall')!;

  await write.handler({ kind: 'fact', text: '她不吃香菜，点外卖千万别放香菜', weight: 0.7, basis: 'said' });
  await write.handler({ kind: 'note', text: '完全无关的一条高权重记忆', weight: 1, basis: 'said' });

  const out = String(await recall.handler({ mode: 'search', query: '香菜' }));
  const iStrong = out.indexOf('【对得上】');
  const iWeak = out.indexOf('【可能沾边');
  const iCilantro = out.indexOf('不吃香菜');
  const iUnrelated = out.indexOf('完全无关');
  ok(iStrong >= 0 && iCilantro > iStrong, '17) 真命中的卡归到「对得上」');
  ok(iWeak >= 0 && iUnrelated > iWeak, '17) 只靠权重浮上来的卡归到「可能沾边」');
  ok(iCilantro < iWeak, '17) 两档顺序：先对得上，后沾边');
  await world.stop();
}

/* 18) 泛标签不算命中：出现在三成以上卡里的标签要被剔除 */
{
  const dir = mkdtempSync(join(tmpdir(), 'mcore-tagidf-'));
  const store = new CardStore(dir);
  for (let i = 0; i < 5; i += 1) store.add({ kind: 'fact', text: `第 ${i} 条内容互不相干的记忆`, tags: ['日常'], weight: 0.5 });
  store.add({ kind: 'fact', text: '一条讲发帖节奏的记忆', tags: ['小黑盒'], weight: 0.5 });

  const scored = rankCardsScored(store.active(), { query: '日常', limit: 5 });
  const tagged = scored.find((x) => x.card.tags.includes('日常'));
  ok(!tagged || tagged.tagHit === 0, '18) 「日常」这种泛标签不参与 tagHit');

  const rare = rankCardsScored(store.active(), { query: '小黑盒', limit: 5 });
  const hit = rare.find((x) => x.card.tags.includes('小黑盒'));
  ok(Boolean(hit) && hit.tagHit > 0 && hit.tier === 'strong', '18) 罕见标签仍然能顶上来');
}

/* 19) 同一话题堆到 4 条以上，写的时候要提醒 */
{
  const dataDir = mkdtempSync(join(tmpdir(), 'mcore-pile-'));
  const world = new MemoryCoreWorld({
    cfg: { ...MEMORY_CORE_DEFAULTS, enabled: true, siteEnabled: false, memoryEnabled: true },
    dataDir,
    timezone: 'Asia/Shanghai',
    botDir: dataDir,
  } as never);
  await world.start({ log: { info: () => {}, warn: () => {}, error: () => {} }, store: { range: () => [] } } as never);
  const write = world.tools().find((t) => t.name === 'mcore_write')!;

  const lines = [
    '今天小黑盒发了一篇讲旅行的帖',
    '中午又在小黑盒补了一条评论',
    '傍晚小黑盒那篇被推了首页',
    '晚上在小黑盒回复了三条留言',
  ];
  let last = '';
  for (const text of lines) last = String(await write.handler({ kind: 'episode', text, weight: 0.4 }));
  ok(!last.includes('这个话题已经有'), '19) 第 4 条时还没到阈值');

  last = String(await write.handler({ kind: 'episode', text: '睡前又刷了一遍小黑盒的数据', weight: 0.4 }));
  ok(last.includes('这个话题已经有 4 条'), '19) 第 5 条触发堆积提醒');
  ok(last.includes('写成 fact'), '19) 提醒里给了「改成 fact」的出口');

  const fact = String(await write.handler({ kind: 'fact', text: '小黑盒每天发一篇，不用问', weight: 0.7 }));
  ok(!fact.includes('这个话题已经有'), '19) fact 不触发堆积提醒（只有 episode 才提醒）');
  await world.stop();
}

/* 20) 冷层配额：一次最多 4 条，沉到 25% 就停 */
{
  const dataDir = mkdtempSync(join(tmpdir(), 'mcore-quota-'));
  const world = new MemoryCoreWorld({
    cfg: { ...MEMORY_CORE_DEFAULTS, enabled: true, siteEnabled: false, memoryEnabled: true, chillAfterDays: 30 },
    dataDir,
    timezone: 'Asia/Shanghai',
    botDir: dataDir,
  } as never);
  await world.start({ log: { info: () => {}, warn: () => {}, error: () => {} }, store: { range: () => [] } } as never);
  const store = (world as unknown as { store: CardStore }).store;
  const old = new Date(Date.now() - 60 * 86_400_000).toISOString();
  for (let i = 0; i < 40; i += 1) {
    store.add({ kind: 'episode', text: `很久以前的第 ${i} 条流水账`, weight: 0.4, createdAt: old });
  }
  const internals = world as unknown as { maybeChill(d: Date): void; state: { lastChillDay?: string } };
  const run = () => {
    internals.state.lastChillDay = undefined;
    internals.maybeChill(new Date());
    return store.cold().length;
  };
  ok(run() === 4, '20) 第一次沉 4 条（配额）');
  ok(run() === 8, '20) 第二次再沉 4 条');
  ok(run() === 10, '20) 第三次只补到 25% 地板（10）');
  ok(run() === 10, '20) 到地板后不再沉');
  await world.stop();
}

/* 21) 出处：卡片带当时那句原话，能查回前后文 */
{
  const dataDir = mkdtempSync(join(tmpdir(), 'mcore-src-'));
  const now = new Date();
  const events = [
    { cursor: 9, ts: new Date(now.getTime() - 60_000).toISOString(), senderKey: 'qq.private.1001', text: '晚饭吃啥' },
    { cursor: 10, ts: new Date(now.getTime() - 30_000).toISOString(), senderKey: 'qq.private.1001', text: '我不吃香菜，电话 13800138000' },
  ];
  const host = {
    log: { info: () => {}, warn: () => {}, error: () => {} },
    store: {
      range: (q: { origin?: string; limit?: number; fromCursor?: number; toCursor?: number } = {}) => {
        if (q.origin && q.origin !== 'external') return [];
        let list = events;
        if (typeof q.fromCursor === 'number') list = list.filter((e) => e.cursor >= q.fromCursor!);
        if (typeof q.toCursor === 'number') list = list.filter((e) => e.cursor <= q.toCursor!);
        if (q.limit) list = list.slice(-q.limit);
        return list;
      },
    },
    pushEvent: async () => true,
  };
  const world = new MemoryCoreWorld({
    cfg: { ...MEMORY_CORE_DEFAULTS, enabled: true, siteEnabled: false, memoryEnabled: true },
    dataDir,
    timezone: 'Asia/Shanghai',
    botDir: dataDir,
  } as never);
  await world.start(host as never);
  const store = (world as unknown as { store: CardStore; raw: RawLog }).store;
  const raw = (world as unknown as { raw: RawLog }).raw;
  raw.add([
    { cursor: 9, ts: events[0].ts, sender: 'qq.*', text: '晚饭吃啥' },
    { cursor: 10, ts: events[1].ts, sender: 'qq.*', text: '我不吃香菜，电话 13800138000' },
  ]);

  const write = world.tools().find((t) => t.name === 'mcore_write')!;
  const recall = world.tools().find((t) => t.name === 'mcore_recall')!;
  await write.handler({ kind: 'fact', text: '她不吃香菜', weight: 0.8 });
  const card = store.active().find((c) => c.text.includes('香菜'))!;

  ok(Boolean(card.src?.text), '21) 写卡时把原话存进了 src');
  ok(String(card.src?.text).includes('[号码]'), '21) 原话里的长号码被抹掉');
  ok(!String(card.src?.text).includes('13800138000'), '21) 原始号码没有落进卡片');

  const src = String(await recall.handler({ id: card.id.slice(0, 8) }));
  ok(src.includes('原话：「我不吃香菜'), '21) 出处视图给出当时的原话');
  ok(src.includes('就是这句'), '21) 前后文里标出是哪一句');
  ok(src.includes('晚饭吃啥'), '21) 前后文带上了上一句');
  await world.stop();
}

/* 22) captureAll：关着只记白名单，开着谁的话都记 */
{
  const makeWorld = async (captureAll: boolean) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'mcore-cap-'));
    const now = new Date().toISOString();
    const events = [
      { cursor: 1, ts: now, senderKey: 'group.stranger', text: '群里路人说的一句挺长的话' },
    ];
    const host = {
      log: { info: () => {}, warn: () => {}, error: () => {} },
      store: { range: (q: { limit?: number } = {}) => (q.limit ? events.slice(-1) : events) },
      pushEvent: async () => true,
    };
    const world = new MemoryCoreWorld({
      cfg: { ...MEMORY_CORE_DEFAULTS, enabled: true, siteEnabled: false, memoryEnabled: true, captureAll },
      dataDir,
      timezone: 'Asia/Shanghai',
      botDir: dataDir,
    } as never);
    await world.start(host as never);
    (world as unknown as { capture(backfill: boolean): void }).capture(true);
    return world;
  };

  const off = await makeWorld(false);
  ok((off as unknown as { raw: RawLog }).raw.size === 0, '22) 白名单关着时，路人的话不落盘');
  await off.stop();

  const on = await makeWorld(true);
  ok((on as unknown as { raw: RawLog }).raw.size === 1, '22) captureAll 打开后，路人的话也落盘');
  await on.stop();
}

/* 23) 顶部指标：24 小时新写入 */
{
  const dataDir = mkdtempSync(join(tmpdir(), 'mcore-badge-'));
  const world = new MemoryCoreWorld({
    cfg: { ...MEMORY_CORE_DEFAULTS, enabled: true, siteEnabled: false, memoryEnabled: true },
    dataDir,
    timezone: 'Asia/Shanghai',
    botDir: dataDir,
  } as never);
  await world.start({ log: { info: () => {}, warn: () => {}, error: () => {} }, store: { range: () => [] } } as never);
  const store = (world as unknown as { store: CardStore }).store;
  store.add({ kind: 'fact', text: '刚写下的一条', weight: 0.6 });
  store.add({ kind: 'fact', text: '三天前的旧卡', weight: 0.6, createdAt: new Date(Date.now() - 3 * 86_400_000).toISOString() });

  const ui = world.webUi() as unknown as { badges: { label: string; value: unknown }[] };
  const badge = ui.badges.find((b) => b.label === '24 小时新写入');
  ok(Boolean(badge), '23) 顶部有「24 小时新写入」指标');
  ok(Number(badge?.value) === 1, '23) 只算 24 小时内的，旧卡不算');
  ok(ui.badges[0].label === '记忆', '23) 记忆总数排第一');
  await world.stop();
}

/* 24) 听语气：返回对方原话，且滤掉太短/太长的 */
{
  const dataDir = mkdtempSync(join(tmpdir(), 'mcore-voice-'));
  const world = new MemoryCoreWorld({
    cfg: { ...MEMORY_CORE_DEFAULTS, enabled: true, siteEnabled: false, memoryEnabled: true },
    dataDir,
    timezone: 'Asia/Shanghai',
    botDir: dataDir,
  } as never);
  await world.start({ log: { info: () => {}, warn: () => {}, error: () => {} }, store: { range: () => [] } } as never);
  const raw = (world as unknown as { raw: RawLog }).raw;
  const now = new Date().toISOString();
  raw.add([
    { cursor: 1, ts: now, sender: 'private:…1', text: '嗯' },
    { cursor: 2, ts: now, sender: 'private:…1', text: '今天真的累死了，一点都不想动，先躺会儿再说吧' },
    { cursor: 3, ts: now, sender: 'private:…1', text: '你上次说的那个事，我想了想还是算了吧，太麻烦了' },
    { cursor: 4, ts: now, sender: 'group.other', text: '这是别人的话，不该出现在语气样本里啊啊啊' },
  ]);
  const recall = world.tools().find((t) => t.name === 'mcore_recall')!;
  const out = String(await recall.handler({ mode: 'voice', limit: 3 }));
  ok(out.includes('听语气'), '24) voice 模式有说明');
  ok(out.includes('今天真的累死了'), '24) 给出对方原话');
  ok(!out.includes('嗯\n'), '24) 太短的不算');
  ok(!out.includes('这是别人的话'), '24) 不抓白名单外的人');
  await world.stop();
}

/* 25) 体检页：近 7 天按类型分类 */
{
  const dataDir = mkdtempSync(join(tmpdir(), 'mcore-week-'));
  const world = new MemoryCoreWorld({
    cfg: { ...MEMORY_CORE_DEFAULTS, enabled: true, siteEnabled: false, memoryEnabled: true },
    dataDir,
    timezone: 'Asia/Shanghai',
    botDir: dataDir,
  } as never);
  await world.start({ log: { info: () => {}, warn: () => {}, error: () => {} }, store: { range: () => [] } } as never);
  const store = (world as unknown as { store: CardStore }).store;
  const old = new Date(Date.now() - 30 * 86_400_000).toISOString();
  store.add({ kind: 'fact', text: '这周记下的一条事实', weight: 0.6 });
  store.add({ kind: 'episode', text: '这周记下的一条经历', weight: 0.4 });
  store.add({ kind: 'fact', text: '一个月前的旧事实', weight: 0.6, createdAt: old });

  const h = (world as unknown as { healthReport(): { recent: { days: number; byKind: Record<string, number> } } })
    .healthReport();
  ok(h.recent.days === 7, '25) 窗口是 7 天');
  ok(h.recent.byKind.fact === 1, '25) 只算 7 天内的（旧事实不算）');
  ok(h.recent.byKind.episode === 1, '25) 经历分开计数');
  await world.stop();
}

/* 26) 沉淀：自我意识想的东西能进预激活，同一条只推一次 */
{
  const dataDir = mkdtempSync(join(tmpdir(), 'mcore-selfthink-'));
  const saDir = join(dataDir, 'self-awareness');
  mkdirSync(saDir, { recursive: true });
  const thoughtTs = new Date(Date.now() - 30 * 60_000).toISOString();
  writeFileSync(join(saDir, 'thoughts.jsonl'), [
    JSON.stringify({ id: 't1aaaaaa', ts: thoughtTs, mode: 'wonder', text: '小黑盒那篇帖子他到底满不满意，也没说', importance: 6, seeds: [] }),
  ].join('\n') + '\n', 'utf8');

  const pushed: string[] = [];
  const host = {
    log: { info: () => {}, warn: () => {}, error: () => {} },
    store: { range: () => [] },
    pushEvent: async (e: { text?: string }) => {
      pushed.push(String(e.text ?? ''));
      return true;
    },
  };
  const world = new MemoryCoreWorld({
    cfg: { ...MEMORY_CORE_DEFAULTS, enabled: true, siteEnabled: false, memoryEnabled: true },
    dataDir,
    timezone: 'Asia/Shanghai',
    botDir: dataDir,
  } as never);
  await world.start(host as never);

  const store = (world as unknown as { store: CardStore }).store;
  store.add({ kind: 'episode', text: '今天在小黑盒发了一篇讲旅行的帖', weight: 0.5 });
  const internals = world as unknown as {
    lastTurn: { at: number; text: string; cursor: number };
    state: { lastSelfThoughtId?: string };
    primedFor: string;
    maybePreactivate(now: Date): Promise<void>;
  };
  internals.lastTurn = { at: Date.now() - 30_000, text: '小黑盒那篇帖子你觉得怎么样', cursor: 99 };

  await internals.maybePreactivate(new Date());
  const first = pushed.join('\n');
  ok(first.includes('你一个人时在本子上写过'), '26) 想法被带进预激活');
  ok(first.includes('不一定是你现在的想法'), '26) 明确标了「不一定是你现在的想法」');
  ok(/（\d{2}:\d{2} 你一个人时/.test(first), '26) 带上了写下那句话的时间');
  ok(first.includes('也没说'), '26) 带的是那条想法的正文');
  ok(internals.state.lastSelfThoughtId === 't1aaaaaa', '26) 记住了已经推过哪条');

  // 换一轮对话，同一条想法不该再推
  pushed.length = 0;
  internals.primedFor = '';
  internals.lastTurn = { at: Date.now() - 20_000, text: '那换个话题，晚饭吃啥', cursor: 100 };
  await internals.maybePreactivate(new Date());
  ok(!pushed.join('\n').includes('也没说'), '26) 同一条想法不重复推');

  // 换一句完全不沾边的话题：陈旧的想法不该硬塞进来
  pushed.length = 0;
  internals.primedFor = '';
  internals.state.lastSelfThoughtId = undefined;
  internals.lastTurn = { at: Date.now() - 10_000, text: '明天天气怎么样', cursor: 101 };
  await internals.maybePreactivate(new Date());
  ok(!pushed.join('\n').includes('也没说'), '26) 不沾边的旧想法不硬塞');
  await world.stop();
}

{
  const dataDir = mkdtempSync(join(tmpdir(), 'mcore-change-'));
  const dir = join(dataDir, 'self-awareness');
  const now = new Date('2026-11-24T11:00:00Z');
  const before = { id: 'early', ts: '2026-11-21T18:00:00Z', text: '他加班时，我想多发几句陪陪他。' };
  const after = { id: 'later', ts: '2026-11-23T10:00:00Z', text: '他加班时说消息太多会分心。我改主意了，等他忙完再聊。' };
  const change = { beforeId: before.id, afterId: after.id, whyQuote: '消息太多会分心' };
  const entry = { topic: '加 班', text: '整理摘要', sources: [before.id, after.id], change };
  const review = (item: unknown) => ({ id: 'r1', ts: '2026-11-24T02:00:00Z', review: { through: { ts: after.ts, id: after.id }, entries: [item] } });
  const write = (file: string, ...rows: unknown[]) => writeFileSync(join(dir, file), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const topicId = createHash('sha256').update(JSON.stringify(['topic', '加班'])).digest('hex');
  const cfg = { ...MEMORY_CORE_DEFAULTS, enabled: true, siteEnabled: false, memoryEnabled: true };
  const world = new MemoryCoreWorld({ cfg, dataDir, timezone: 'Asia/Shanghai', botDir: dataDir } as never);
  const internals = world as unknown as {
    lastTurn: { at: number; text: string; cursor: number };
    state: { lastSelfThoughtId?: string };
    store: CardStore;
    maybePreactivate(now: Date): Promise<void>;
  };
  const pushed: string[] = [];
  let accepted = true;
  await world.start({
    log: { info: () => {}, warn: () => {}, error: () => {} }, store: { range: () => [] },
    pushEvent: async (event: { type: string; text: string }, options: { trigger: string }) => {
      if (event.type === 'mcore.prime' && options.trigger === 'piggyback') pushed.push(event.text);
      return accepted;
    },
  } as never);
  let cursor = 0;
  const prime = async (text = '今晚又要加班') => {
    pushed.length = 0;
    internals.lastTurn = { at: now.getTime(), text, cursor: ++cursor };
    await internals.maybePreactivate(now);
    return pushed.join('\n');
  };
  internals.store.add({ kind: 'episode', text: '上次去了海边露营' });
  ok((await prime('还记得海边露营吗')).includes('海边露营'), '26) 没有自我意识仍能预激活普通卡片');
  mkdirSync(dir);
  write('thoughts.jsonl', before, after);
  write('reflections.jsonl', review({ ...entry, change: undefined }));
  ok(!await prime(), '26) 旧格式的整理不推断转变');
  write('reflections.jsonl', review(entry));
  ok(!await prime('今晚又要逛街') && !await prime('消息太多怎么办'), '26) 只碰到时间或原因词不算话题命中');
  cfg.shareSelfThought = false;
  ok(!await prime(), '26) 分享关闭不带转变');
  cfg.shareSelfThought = true;
  cfg.preactivateLines = 0;
  ok(!await prime(), '26) 预激活关闭不带转变');
  cfg.preactivateLines = 2;
  for (const text of [null, '已经更正']) {
    write('growth-edits.json', [{ id: topicId, version: '旧版本', text }]);
    ok(!await prime(), `26) 按规范化话题档案 ID 排除${text ?? '已隐藏'}的整理`);
  }
  writeFileSync(join(dir, 'growth-edits.json'), '{');
  ok(!await prime(), '26) 更正文件损坏时不冒险使用旧结论');
  write('growth-edits.json', []);
  write('thoughts.jsonl', after);
  ok(!await prime(), '26) 来源已删不带转变');
  write('thoughts.jsonl', before, after, before);
  ok(!await prime(), '26) 来源 ID 不唯一不带转变');
  write('thoughts.jsonl', before, { ...after, text: '他加班时到底想不想聊天，我不确定。' });
  ok(!await prime(), '26) 仅有矛盾的原文不带转变');
  write('thoughts.jsonl', before, { ...after, text: '他加班时，我改了主意吗？' });
  ok(!await prime(), '26) 重查原文时排除反问');
  write('thoughts.jsonl', before, after);
  write('reflections.jsonl', review(entry), review({ topic: '加班', sources: [after.id], text: '现在又拿不准了。' }));
  ok(!await prime(), '26) 同话题后续整理推翻旧结论，不往前捞');
  write('reflections.jsonl', review({ ...entry, sources: [after.id] }));
  ok(!await prime(), '26) 不能越过本条来源拼接前后想法');
  writeFileSync(join(dir, 'reflections.jsonl'), '{');
  internals.store.add({ kind: 'episode', text: '加班回家坐地铁' });
  ok((await prime()).includes('坐地铁'), '26) 整理文件损坏仍预激活普通卡片');
  accepted = false;
  for (const whyQuote of [undefined, '伪造原因']) {
    write('reflections.jsonl', review({ ...entry, change: { ...change, whyQuote } }));
    const text = await prime();
    ok(text.includes(before.text) && text.includes(after.text) && !/原因|伪造/.test(text),
      `26) ${whyQuote ?? '缺少原因'}时只给前后想法`);
  }
  accepted = true;
  write('reflections.jsonl', review(entry));
  const fresh = { id: 'fresh', ts: '2026-11-24T10:55:00Z', text: '刚才在想晚饭' };
  write('thoughts.jsonl', before, after, fresh);
  const [text] = await Promise.all([prime(), internals.maybePreactivate(now)]);
  ok(pushed.length === 1, '26) 同一轮并发预激活只投递一次转变');
  ok(text.includes('2026-11-22') && text.includes('2026-11-23') && !text.includes('2026-11-24')
    && text.includes(before.text) && text.indexOf(after.text) > text.indexOf(before.text) && text.includes('原因：消息太多会分心')
    && text.includes('主人未确认') && !text.includes(entry.text), '26) 投递失败后可重试，按想法本地日期给出前后和原文原因');
  ok(!text.includes(fresh.text) && !internals.state.lastSelfThoughtId, '26) 转变与普通想法只占一个位置，互不冒用 ID');
  ok((await prime('今天晚饭吃什么')).includes(fresh.text) && internals.state.lastSelfThoughtId === fresh.id
    && !await prime(), '26) 未命中仍走普通想法，隔轮回到同一话题也不重推');
  await world.stop();
}

{
  const base = Date.parse('2026-12-23T04:00:00Z');
  mock.timers.enable({ apis: ['Date'], now: base });
  const dataDir = mkdtempSync(join(tmpdir(), 'mcore-work-'));
  const dir = join(dataDir, 'self-awareness');
  mkdirSync(dir);
  const write = (name: string, ...rows: unknown[]) => writeFileSync(join(dir, name), rows.map(row => JSON.stringify(row)).join('\n'));
  const cfg = { ...MEMORY_CORE_DEFAULTS, enabled: true, siteEnabled: false, captureTurns: false, nightlyConsolidate: false,
    sleepStart: '', sleepEnd: '', quietStart: '', quietEnd: '', proactiveDailyCap: 1, idleGateMin: 6 };
  const context = { cfg, dataDir, timezone: 'Asia/Shanghai', botDir: dataDir } as never;
  const stamp = (offset: number) => new Date(base + offset * 60_000).toISOString();
  const raw = { cursor: 7, ts: stamp(-3000), sender: 'desktop-pet.chat', text: '以后我抱怨工作时，先听我说完，也不用追着问。' };
  const thought = { id: 'source', ts: stamp(-2000), text: '工作抱怨时我想先听他说。', seeds: ['r:7'] };
  const topic = '工作抱怨';
  const topicId = createHash('sha256').update(JSON.stringify(['topic', topic])).digest('hex');
  const review = (row = raw, action = 'listen-wait') => {
    const ref = 'r:' + row.cursor;
    const proof = createHash('sha256').update(JSON.stringify([thought.id, thought.ts, thought.text, ref, row.ts, row.sender, null, row.text, action])).digest('hex');
    const workVent = { thoughtId: thought.id, ref, action, proof };
    return { ts: stamp(-1440), review: { entries: [{ topic, text: '只用于测试', sources: [thought.id], workVent }] } };
  };
  const complaint = '今天加班又被临时改需求，真的很烦';
  const events: { cursor: number; ts: string; text: string; senderKey: string; meta?: { userId: string } }[] = [];
  const pushed: { type: string; text: string }[] = [];
  const deferred: (() => string | null)[] = [];
  const host = {
    store: { range: (query: { source?: string }) => query.source ? [{ cursor: 999, type: 'desktop-pet.self',
      text: '你愿意再讲讲吗？', meta: { kind: 'say' } }] : events },
    pushEvent: async (event: typeof pushed[number]) => { pushed.push(event); return true; },
    pushDeferred: (event: { render(): string | null }) => deferred.push(event.render),
  } as never;
  let world = new MemoryCoreWorld(context);
  const core = () => world as unknown as {
    raw: RawLog; store: CardStore; maybePreactivate(now: Date): Promise<void>; maybeProactive(now: Date): Promise<void>; maybeRemind(now: Date): Promise<void>;
    state: { chatFollowUp?: { cursor: number; userAt: string; endedAt: string }; proactiveCount?: number; proactiveDay?: string; proactiveDueAt?: string };
  };
  let cursor = 50;
  const say = async (text = complaint, senderKey = 'desktop-pet.chat', userId?: string) => {
    pushed.length = 0;
    mock.timers.setTime(Date.now() + 1000);
    events.push({ cursor: ++cursor, ts: new Date().toISOString(), text, senderKey, ...(userId ? { meta: { userId } } : {}) });
    world.onTurnEnded();
    await core().maybePreactivate(new Date());
    return pushed.filter(event => event.type === 'mcore.prime' && event.text.includes('当下意愿优先')).map(event => event.text).join('');
  };
  try {
    core().raw.add([raw]);
    await world.start(host);
    write('thoughts.jsonl', thought);
    ok(!await say() && !!core().state.chatFollowUp, '相处：缺失整理沿用原行为');
    write('reflections.jsonl', { ts: stamp(-1440), text: '旧格式' });
    ok(!await say() && !!core().state.chatFollowUp, '相处：旧格式不补推偏好');
    write('reflections.jsonl', review());
    ok((await say()).includes('先听') && !core().state.chatFollowUp, '相处：证据匹配时先听且不追问');
    for (const text of ['这次你帮我想想怎么办', '今天加班很烦，你帮我分析一下', '加班很烦，直接给建议吧',
      '今天加班很烦，你可以追问我', '天气很烦', '工作工作工作', '很烦很烦很烦', '朋友说加班很烦', '工作不是很烦', '换个话题，工作很烦，陪我聊电影']) {
      ok(!await say(text) && !!core().state.chatFollowUp, '相处：不拿旧经验约束新诉求或弱线索 ' + text);
    }
    ok(!await say(complaint, 'private:12345') && !await say(complaint, 'desktop-pet.chat', 'other')
      && !!core().state.chatFollowUp, '相处：换渠道、换人都不借用');
    ok(!await say('今晚想静静') && !core().state.chatFollowUp && !!await say(), '相处：临时要安静只影响当时，工作经验仍在');
    cfg.shareSelfThought = false;
    ok(!await say() && !!core().state.chatFollowUp, '相处：关闭分享后提示和接话一起回退');
    cfg.shareSelfThought = true;
    cfg.preactivateLines = 0;
    ok(!await say() && !!core().state.chatFollowUp, '相处：关掉预激活不使用经验');
    cfg.preactivateLines = 2;
    for (const text of [null, '更正原来的理解']) {
      write('growth-edits.json', [{ id: topicId, text, version: 'old' }]);
      ok(!await say() && !!core().state.chatFollowUp, '相处：隐藏或更正后不用旧经验 ' + text);
    }
    write('growth-edits.json', []);
    for (const rows of [[], [thought, thought], [{ ...thought, seeds: ['r:8'] }], [{ ...thought, text: '我猜的' }]]) {
      write('thoughts.jsonl', ...rows);
      ok(!await say() && !!core().state.chatFollowUp, '相处：想法删除、重复、错引或被改写时回退 ' + rows.length);
    }
    write('thoughts.jsonl', thought);
    const broken = review();
    broken.review.entries[0].workVent.ref = 'r:8';
    write('reflections.jsonl', review(), broken);
    ok(!await say() && !!core().state.chatFollowUp, '相处：最新依据不成立时不能捞回更早经验');
    write('reflections.jsonl', review(), { review: { entries: '坏数据' } });
    ok(!await say(), '相处：新整理结构损坏不回捞');
    write('reflections.jsonl', review(), { review: { entries: [{ topic, text: '现在有冲突', sources: [thought.id] }] } });
    ok(!await say(), '相处：同话题新整理有冲突不回捞');
    writeFileSync(join(dir, 'reflections.jsonl'), JSON.stringify(review()) + '\n{');
    ok(!await say() && !!core().state.chatFollowUp, '相处：整理损坏不沿用旧经验');
    write('reflections.jsonl', review());
    core().raw.remove(raw.cursor);
    ok(!await say() && !!core().state.chatFollowUp, '相处：原话删除立即失效');
    const expiring = { ...raw, cursor: 6, ts: stamp(-14 * 1440 + 1) };
    core().raw.add([expiring]);
    write('thoughts.jsonl', { ...thought, seeds: ['r:6'] });
    write('reflections.jsonl', review(expiring));
    ok(!!await say(), '相处：有效期从主人原话算起');
    mock.timers.setTime(base + 60_000);
    ok(!await say() && !!core().state.chatFollowUp, '相处：原话满 14 天后不再生效');
    const listen = { ...raw, cursor: 8, text: '以后我抱怨工作时，先听我说完。' };
    const wait = { ...raw, cursor: 9, text: '以后我抱怨工作时，别追问。' };
    core().raw.add([raw, listen, wait]);
    write('thoughts.jsonl', { ...thought, seeds: ['r:9'] });
    write('reflections.jsonl', review(wait, 'wait'));
    ok((await say()).includes('不追问') && !pushed.some(event => event.text.includes('先听')) && !core().state.chatFollowUp,
      '相处：不追问不等同于先听');
    write('thoughts.jsonl', { ...thought, seeds: ['r:8'] });
    write('reflections.jsonl', review(listen, 'listen'));
    ok((await say()).includes('先听') && !!core().state.chatFollowUp, '相处：只说先听仍保留话头');
    const follow = core().state.chatFollowUp!;
    mock.timers.setTime(Date.now() + 7 * 60_000);
    write('urges.jsonl', { id: 'pending', type: 'chat-follow-up', ts: new Date().toISOString(), text: complaint,
      chatCursor: follow.cursor, activityAt: follow.userAt, chatEndedAt: follow.endedAt });
    core().state.proactiveDay = '2026-12-23';
    core().state.proactiveCount = 1;
    await core().maybeProactive(new Date());
    ok(!deferred.length, '相处：先听不绕过主动上限');
    core().state.proactiveCount = 0;
    cfg.sleepStart = '11:00';
    cfg.sleepEnd = '13:00';
    await core().maybeProactive(new Date());
    ok(!deferred.length, '相处：在睡眠时间不排队');
    cfg.sleepStart = cfg.sleepEnd = '';
    await core().maybeProactive(new Date());
    write('thoughts.jsonl', thought);
    write('reflections.jsonl', review());
    ok(deferred.length === 1 && deferred[0]() === null && !core().state.proactiveCount, '相处：排队后新增不追问依据，投递前拦住且不扣次数');
    core().store.add({ kind: 'promise', text: '到点提醒喝水', dueAt: stamp(0) });
    await core().maybeRemind(new Date());
    ok(pushed.some(event => event.type === 'mcore.due' && event.text.includes('喝水')), '相处：安静时仍照常发约定提醒');
    await say('这次你帮我想想怎么办');
    ok(!!await say(), '相处：单次求助不撤销下次经验');
    await say('这次你帮我想想怎么办');
    await say('以后这种事你直接给建议就好');
    ok(!await say() && !!core().state.chatFollowUp, '相处：明确长期改口立即生效');
    await world.stop();
    events.length = 0;
    world = new MemoryCoreWorld(context);
    await world.start(host);
    ok(!await say() && core().state.chatFollowUp?.cursor === cursor, '相处：重启且历史事件已不可见也不恢复旧偏好');
  } finally {
    await world.stop();
    mock.timers.reset();
  }
}

/* 27) 只带 2 小时内的；开关关掉就一条都不带 */
{
  const build = async (ageHours: number, share: boolean) => {
    const dataDir = mkdtempSync(join(tmpdir(), 'mcore-stw-'));
    const saDir = join(dataDir, 'self-awareness');
    mkdirSync(saDir, { recursive: true });
    writeFileSync(join(saDir, 'thoughts.jsonl'), [
      JSON.stringify({
        id: 'z9', ts: new Date(Date.now() - ageHours * 3_600_000).toISOString(),
        mode: 'wonder', text: '小黑盒那篇帖子他到底满不满意', importance: 5, seeds: [],
      }),
    ].join('\n') + '\n', 'utf8');

    const pushed: string[] = [];
    const host = {
      log: { info: () => {}, warn: () => {}, error: () => {} },
      store: { range: () => [] },
      pushEvent: async (e: { text?: string }) => { pushed.push(String(e.text ?? '')); return true; },
    };
    const world = new MemoryCoreWorld({
      cfg: { ...MEMORY_CORE_DEFAULTS, enabled: true, siteEnabled: false, memoryEnabled: true, shareSelfThought: share },
      dataDir,
      timezone: 'Asia/Shanghai',
      botDir: dataDir,
    } as never);
    await world.start(host as never);
    (world as unknown as { store: CardStore }).store
      .add({ kind: 'episode', text: '今天在小黑盒发了一篇帖', weight: 0.5 });
    const internals = world as unknown as {
      lastTurn: { at: number; text: string; cursor: number };
      primedFor: string;
      maybePreactivate(now: Date): Promise<void>;
    };
    internals.lastTurn = { at: Date.now() - 20_000, text: '小黑盒那篇帖子怎么样', cursor: 700 };
    await internals.maybePreactivate(new Date());
    await world.stop();
    return pushed.join('\n');
  };

  const fresh = await build(1, true);
  ok(fresh.includes('本子上写过'), '27) 1 小时前的想法会带进去');

  const stale = await build(3, true);
  ok(!stale.includes('本子上写过'), '27) 3 小时前的想法不带了（窗口 2 小时）');

  const off = await build(1, false);
  ok(!off.includes('本子上写过'), '27) 开关关掉后一条都不带');
}

/* 28) 重要度 8 以上的想法收成 self 卡片，且只收一次 */
{
  const dataDir = mkdtempSync(join(tmpdir(), 'mcore-absorb-'));
  const saDir = join(dataDir, 'self-awareness');
  mkdirSync(saDir, { recursive: true });
  const now = new Date().toISOString();
  writeFileSync(join(saDir, 'thoughts.jsonl'), [
    JSON.stringify({ id: 'h1', ts: now, mode: 'doubt', text: '我一直在等的是一句准话', importance: 9, seeds: [] }),
    JSON.stringify({ id: 'h2', ts: now, mode: 'wonder', text: '这茶有点凉了', importance: 4, seeds: [] }),
    // 坏数据：text 不是字符串，绝不该变成一张卡片
    JSON.stringify({ id: 'bad', ts: now, mode: 'plan', text: { oops: 1 }, importance: 10, seeds: [] }),
    JSON.stringify({ id: 'blank', ts: now, mode: 'plan', text: '   ', importance: 10, seeds: [] }),
  ].join('\n') + '\n', 'utf8');

  const world = new MemoryCoreWorld({
    cfg: { ...MEMORY_CORE_DEFAULTS, enabled: true, siteEnabled: false, memoryEnabled: true },
    dataDir,
    timezone: 'Asia/Shanghai',
    botDir: dataDir,
  } as never);
  await world.start({
    log: { info: () => {}, warn: () => {}, error: () => {} },
    store: { range: () => [] },
    pushEvent: async () => true,
  } as never);

  const store = (world as unknown as { store: CardStore }).store;
  const internals = world as unknown as { absorbThoughts(now: Date): void; state: { absorbedThoughtIds?: string[] } };

  internals.absorbThoughts(new Date());
  const selfCards = store.active().filter((c) => c.kind === 'self');
  ok(selfCards.length === 1, '28) 9 分那条收成了卡片，4 分的不收');
  ok(selfCards[0]?.basis === 'inferred', '28) 独处想法收成推测卡');
  ok(String(selfCards[0]?.text ?? '').startsWith('独处时写下：'), '28) 卡片带「独处时写下」，不会被当成此刻的想法');
  ok(String(selfCards[0]?.text ?? '').includes('准话'), '28) 收的是正文');
  ok(store.active().length === 1, '28) 只写了一张');
  ok(selfCards[0]?.tags.includes('独处'), '28) 打了「独处」标签，星图上认得出');

  internals.absorbThoughts(new Date());
  ok(store.active().filter((c) => c.kind === 'self').length === 1, '28) 再跑一次不重复收');
  ok((internals.state.absorbedThoughtIds ?? []).length === 1, '28) 只给收下的那条记 id');
  ok(!store.active().some((c) => String(c.text).includes('object Object')), '28) 坏数据不会变成 [object Object] 卡片');
  ok(store.active().length === 1, '28) 空字符串那条也没进库');
  await world.stop();
}

/* 29) 降噪：技术操作不占 episode 的位置，生活记录不受影响 */
{
  const tech = [
    '11-04 的两条都发了：B站动态和小黑盒帖子 link_id 196024900',
    '11-04 用月那张图（20261101-173144-479589cc.png）发了帖子',
    '11-15 额度从1改到4，但 stroll_act post 仍报 DAILY_CAP(4)',
    '11-14 测出图接口：返回 502「no available upstream」',
    '路径在 F:\\Coopanion\\data\\memory-core 下面',
  ];
  const life = [
    '11-02 从兰州坐十个半小时车到西安，住进一间有潮味的老式招待所。',
    '11-04 深夜情绪低落，月一句句贴过来，哄完才睡。',
    '夜里单刷魔戒（A/16），把戒指带了出来，收在怀里。',
  ];
  for (const t of tech) ok(demoteTech('episode', t) === 'note', `29) 技术日志降级：${t.slice(0, 16)}…`);
  for (const t of life) ok(demoteTech('episode', t) === 'episode', `29) 生活记录保留：${t.slice(0, 16)}…`);
  ok(demoteTech('fact', 'link_id 196024900') === 'fact', '29) 别的类型不参与降噪');

  // 导入的历史数据不动
  const dataDir = mkdtempSync(join(tmpdir(), 'mcore-scrub-'));
  const store = new CardStore(dataDir);
  store.add({ kind: 'episode', text: '旧导入：用那张图发了帖子 link_id 123', source: 'import' });
  store.add({ kind: 'episode', text: '新写的：用那张图发了帖子 link_id 456', source: 'tool' });
  const all = store.active();
  ok(all.find((c) => c.text.includes('123'))?.kind === 'episode', '29) 导入的旧数据不被改');
  ok(all.find((c) => c.text.includes('456'))?.kind === 'note', '29) 模型新写的会被降级');
}

/* 30) 配置、工具列表、README/package/describe 与代码同步 */
{
  const props = MEMORY_CORE_CONFIG_GROUP.schema.properties as Record<string, { type?: string }>;
  ok(props['worlds.memory-core.synonyms']?.type === 'string', '30) 设置页有 synonyms');
  ok(props['worlds.memory-core.shareSelfThought']?.type === 'boolean', '30) 设置页有 shareSelfThought');
  ok(props['worlds.memory-core.absorbSelfThought']?.type === 'boolean', '30) 设置页有 absorbSelfThought');
  ok(MEMORY_CORE_DEFAULTS.synonyms === '', '30) synonyms 默认空');
  ok(MEMORY_CORE_DEFAULTS.shareSelfThought === true, '30) shareSelfThought 默认开');
  ok(MEMORY_CORE_DEFAULTS.absorbSelfThought === true, '30) absorbSelfThought 默认开');
  ok(String(MEMORY_CORE_CONFIG_GROUP.schema.description ?? '').includes('5 个工具'), '30) 设置页简介写 5 个工具');

  ok(TOOL_SPECS.length === 5, `30) 工具数是 5（现在 ${TOOL_SPECS.length}）`);
  ok(TOOL_SPECS.some((t) => t.name === 'mcore_update'), '30) 工具列表含 mcore_update');

  const describe = JSON.parse(readFileSync(join(root, 'describe.json'), 'utf8')) as {
    tools?: Array<{ name?: string }>;
    prompts?: Array<{ content?: string }>;
  };
  const describeNames = (describe.tools ?? []).map((t) => String(t.name ?? ''));
  const specNames = TOOL_SPECS.map((t) => t.name);
  ok(describeNames.length === specNames.length, `30) describe 工具数同步（${describeNames.length}/${specNames.length}）`);
  ok(describeNames.join('|') === specNames.join('|'), '30) describe 工具顺序与 TOOL_SPECS 一致');
  ok(describeNames.includes('mcore_update'), '30) describe 含 mcore_update');

  const envPrompt = readFileSync(join(root, 'ENV_PROMPT.md'), 'utf8').replace(/\r\n/g, '\n').trim();
  const describePrompt = String(describe.prompts?.[0]?.content ?? '');
  ok(describePrompt === envPrompt, '30) describe 提示词与 ENV_PROMPT 同步');
  ok(describePrompt.length <= 520, `30) describe 提示词 ≤ 520 字（现在 ${describePrompt.length}）`);

  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  ok(readme.includes('五个工具'), '30) README 写的是五个工具');
  ok(readme.includes('mcore_update'), '30) README 列出 mcore_update');
  ok(!readme.includes('四个工具') && !readme.includes('4 个工具'), '30) README 没有旧的工具数');
  ok(readme.includes('3150') && readme.includes('520'), '30) README 的预算数字是当前的');

  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
    description?: string;
    cortico?: { locales?: { zh?: { description?: string }; en?: { description?: string } } };
  };
  const zh = String(pkg.cortico?.locales?.zh?.description ?? '');
  const en = String(pkg.cortico?.locales?.en?.description ?? '');
  ok(String(pkg.description ?? '').includes('五个工具'), '30) package 中文简介写五个工具');
  ok(zh.includes('五个工具'), '30) package zh 简介写五个工具');
  ok(en.includes('Five tools'), '30) package en 简介写 Five tools');
  ok(!String(pkg.description ?? '').includes('四个工具') && !zh.includes('四个工具'), '30) package 没有旧的四个工具');
  ok(!en.includes('Four tools'), '30) package en 没有旧的 Four tools');
}

{
  const dataDir = mkdtempSync(join(tmpdir(), 'mcore-proposals-'));
  const thoughtDir = join(dataDir, 'self-awareness');
  mkdirSync(thoughtDir);
  const cfg = { ...MEMORY_CORE_DEFAULTS, memoryEnabled: true, siteEnabled: false };
  const context = { cfg, dataDir, timezone: 'Asia/Shanghai' } as never;
  const world = new MemoryCoreWorld(context) as unknown as { siteHooks(): SiteHooks; store: CardStore };
  const hooks = world.siteHooks();
  const landmark = world.store.add({ kind: 'episode', text: '周末第一次在北坡看流星', weight: 0.2 }).card;
  const park = world.store.add({ kind: 'episode', text: '周末去了南边公园', weight: 0.3 }).card;
  const sea = world.store.add({ kind: 'episode', text: '周末在海边放风筝', weight: 0.3 }).card;
  world.store.chill([landmark.id]);
  const suggestion = (id: string, cardId: string, text: string) => ({
    id, ts: new Date().toISOString(), text: '一条独处想法', importance: 5,
    memoryKeep: { cardId, reason: '这段经历值得纪念', textHash: createHash('sha256').update(text).digest('hex') },
  });
  const thoughtFile = join(thoughtDir, 'thoughts.jsonl');
  const thoughts = [suggestion('landmark', landmark.id, landmark.text), suggestion('park', park.id, park.text), suggestion('sea', sea.id, sea.text), suggestion('bad', sea.id, '别的内容')];
  const writeThoughts = () => writeFileSync(thoughtFile, thoughts.map((thought) => JSON.stringify(thought)).join('\n'));
  const tick = () => (world as unknown as { tick(force: boolean): Promise<void> }).tick(true);
  writeThoughts();
  ok(!hooks.keepSuggestions().length && landmark.coldAt && !landmark.keepLongTerm, '32) tick 之前不写卡');
  await tick();
  ok(landmark.keepLongTerm === true && !landmark.coldAt && landmark.weight === 0.2, '32) 她觉得重要就直接保留并回暖，不改权重');
  ok(park.keepLongTerm === true && sea.keepLongTerm === true, '32) 同轮其他有效建议也直接保留');
  ok(hooks.keepSuggestions().length === 3, '32) 记录列出她保留的三条，过滤内容不符条目');
  world.store.update(landmark.id, { keepLongTerm: false });
  await tick();
  ok(landmark.keepLongTerm !== true, '32) 你手动取消后不会被她自动加回');
  cfg.memoryEnabled = false;
  const extra = world.store.add({ kind: 'episode', text: '和朋友在山顶看了一次云海' }).card;
  thoughts.push(suggestion('extra', extra.id, extra.text));
  writeThoughts();
  await tick();
  ok(!extra.keepLongTerm && !hooks.keepSuggestions().length, '32) 记忆关闭时不处理');
  cfg.memoryEnabled = true;
  await tick();
  ok(extra.keepLongTerm === true && hooks.keepSuggestions().some(({ id }) => id === 'extra'), '32) 重新开启后补上');
  world.store.revise(sea.id, '周末改成了在海边看日落');
  await tick();
  ok(hooks.keepSuggestions().every(({ id }) => id !== 'sea'), '32) 改口后旧建议不再出现在记录里');
  thoughts.pop();
  writeThoughts();
  ok(hooks.keepSuggestions().every(({ id }) => id !== 'extra'), '32) 想法撤回后记录里不再显示');
}

console.log(bad ? `\n${bad} 项失败` : '\n全部通过');
process.exit(bad ? 1 : 0);
