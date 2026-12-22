/**
 * 同义词扩展、索引缓存失效、命中解释、漏检记录。
 * 跑法：node --experimental-transform-types --no-warnings tools/test-recall.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryCoreWorld } from '../src/world.ts';
import { MEMORY_CORE_DEFAULTS } from '../src/config.ts';
import { rankCardsScored } from '../src/recall.ts';
import { CardStore } from '../src/store.ts';
import type { SiteHooks } from '../src/site.ts';

let bad = 0;
let total = 0;
function ok(cond: boolean, label: string): void {
  total += 1;
  if (!cond) { bad += 1; console.log(`FAIL ${label}`); } else { console.log(`OK   ${label}`); }
}

function boot(over: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mcore-recall-'));
  mkdirSync(join(root, 'memory-core'), { recursive: true });
  writeFileSync(join(root, 'memory-core', 'cards.jsonl'), '', 'utf8');
  writeFileSync(join(root, 'memory-core', 'turns.jsonl'), '', 'utf8');
  writeFileSync(join(root, 'memory-core', 'state.json'), JSON.stringify({ energy: 50, mood: 50, activity: '待着', sleeping: false }), 'utf8');
  const world = new MemoryCoreWorld({
    cfg: { ...MEMORY_CORE_DEFAULTS, enabled: true, memoryEnabled: true, siteEnabled: false, proactiveEnabled: false, ...over },
    dataDir: root, timezone: 'Asia/Shanghai', botDir: root,
  } as never);
  return { world, root };
}

async function start(world: MemoryCoreWorld) {
  await world.start({ log: { info: () => {}, warn: () => {}, error: () => {} }, store: { range: () => [] } } as never);
}

async function main() {
  {
    const { world, root } = boot();
    await start(world);
    const call = async (name: string, args: Record<string, unknown>) =>
      String(await world.tools().find((t) => t.name === name)!.handler(args));

    await call('mcore_write', { kind: 'fact', text: '帮我把快递取回来，放在门口就行。', weight: 0.7 });
    const syn = await call('mcore_recall', { query: '拿包裹' });
    ok(syn.includes('快递'), '01) 换个说法（包裹）也能搜到快递');
    ok(syn.includes('〔') && syn.includes('快递'), '02) 召回行给出命中解释');

    const miss = await call('mcore_recall', { query: '量子纠缠塌缩实验' });
    ok(miss.includes('没有对得上'), '03) 搜不到时明确说没有');
    const missFile = join(root, 'memory-core', 'misses.jsonl');
    ok(existsSync(missFile) && readFileSync(missFile, 'utf8').includes('量子纠缠'), '04) 漏检写入 misses.jsonl');

    // 缓存失效：写入新卡后，新词必须立刻能搜到（如果索引没失效会漏）
    await call('mcore_write', { kind: 'fact', text: '她喜欢喝乌龙茶，不加糖。', weight: 0.6 });
    ok((await call('mcore_recall', { query: '乌龙' })).includes('乌龙'), '05) 新写入的卡立即可搜（索引已失效）');

    const firstId = (world as unknown as { store: { all(): Array<{ id: string; text: string }> } }).store
      .all().find((c) => c.text.includes('乌龙'))!.id;
    await call('mcore_update', { id: firstId.slice(0, 8), text: '她喜欢喝普洱，不加糖。' });
    ok((await call('mcore_recall', { query: '普洱' })).includes('普洱'), '06) 改口后新版本可搜');
    ok(!(await call('mcore_recall', { query: '乌龙' })).includes('她喜欢喝乌龙'), '07) 旧版本不再冒出');
    await world.stop();
  }

  {
    const { world } = boot({ synonyms: '奶茶=波霸,珍珠' });
    await start(world);
    const call = async (name: string, args: Record<string, unknown>) =>
      String(await world.tools().find((t) => t.name === name)!.handler(args));
    await call('mcore_write', { kind: 'fact', text: '下午想喝奶茶。', weight: 0.5 });
    ok((await call('mcore_recall', { query: '珍珠' })).includes('奶茶'), '08) 自定义同义词生效');
    await world.stop();
  }

  {
    const { world } = boot();
    await start(world);
    const { store } = world as unknown as { store: CardStore };
    const tools = world.tools();
    const write = tools.find((t) => t.name === 'mcore_write')!;
    const recall = async (args: Record<string, unknown>) => String(await tools.find((t) => t.name === 'mcore_recall')!.handler(args));
    const mark = '（这是我的推测，主人没确认过）';
    const old = store.add({ kind: 'fact', text: '她养了一只橘猫', createdAt: '2026-05-01T01:30:00Z' }).card;
    ok(await recall({}) === `· ${old.id.slice(0, 8)} 05-01 09:30 ${old.text}`, '09) 老卡最近召回文案逐字不变');
    const query = '蓝莓芝士蛋糕';
    await write.handler({ kind: 'fact', text: '她喜欢蓝莓芝士蛋糕', weight: 0.6 });
    const guess = store.active().find((card) => card.text.includes(query))!;
    ok(!guess.src && guess.basis === 'inferred', '10) 无原话且未指定时写成推测');
    for (let i = 0; i < 3; i++) {
      const hit = await recall({ query });
      ok(hit.includes('【没有对得上的，下面只是沾边】') && hit.includes(guess.text + mark), `11) 第 ${i + 1} 次精确命中仍标推测、只进弱档`);
      await recall({});
    }
    ok(guess.basis === 'inferred' && guess.weight === 0.6 && !guess.uses && !guess.lastUsedAt, '12) 重复搜索和最近召回不强化推测');
    const opts = { query, limit: 1, useAging: true, now: Date.now() };
    const hit = rankCardsScored([guess], opts)[0];
    const touched = rankCardsScored([{ ...guess, lastUsedAt: new Date(opts.now).toISOString() }], opts)[0];
    ok(hit.tier === 'weak' && hit.score === touched.score && rankCardsScored([guess], { limit: 1 })[0].tier === 'weak',
      '13) 推测在搜索和最近都不进 strong，旧使用时间也不加分');
    ok((await recall({ id: guess.id })).includes(guess.text + mark), '14) 查出处也标推测');
    await write.handler({ kind: 'fact', text: '她买过蓝莓芝士蛋糕', basis: 'said' });
    const said = store.active().find((card) => card.text.includes('买过'))!;
    const mixed = await recall({ query });
    const [strong, weak] = mixed.split('【可能沾边，别当准】');
    ok(said.basis === 'said' && strong.includes(said.text) && !strong.includes(mark) && weak?.includes(guess.text + mark),
      '15) 明说进强档且不误标，同词推测进弱档');
    await write.handler({ kind: 'promise', text: '周末陪她去野餐', dueAt: 'none', basis: 'inferred' });
    ok((await recall({ mode: 'open' })).includes('周末陪她去野餐' + mark), '16) 未完承诺也标推测');

    const hooks = (world as unknown as { siteHooks(): SiteHooks }).siteHooks();
    const backup = JSON.parse(hooks.exportAll('json').body);
    const md = hooks.exportAll('md').body;
    ok(md.includes('inferred') && md.includes('said'), '17) Markdown 导出带两种依据');
    const restored = boot();
    await start(restored.world);
    (restored.world as unknown as { siteHooks(): SiteHooks }).siteHooks().importData(backup);
    const disk = new CardStore(join(restored.root, 'memory-core'));
    ok(disk.find(guess.id)?.basis === 'inferred' && disk.find(said.id)?.basis === 'said' && !('basis' in disk.find(old.id)!),
      '18) JSON 导出、恢复和重读保留两种依据，老卡仍未标注');
    await restored.world.stop();
    await world.stop();
  }

  console.log(bad ? `\n${bad} 项失败（共 ${total}）` : `\n全部通过（共 ${total} 项）`);
  if (bad) process.exitCode = 1;
}

await main();
