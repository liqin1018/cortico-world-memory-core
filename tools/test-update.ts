/**
 * mcore_update：正文改动走改口（旧卡留档），元数据原地改。
 * 跑法：node --experimental-transform-types --no-warnings tools/test-update.ts
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryCoreWorld } from '../src/world.ts';
import { MEMORY_CORE_DEFAULTS } from '../src/config.ts';
import type { CardStore, RawLog } from '../src/store.ts';

let bad = 0;
let total = 0;
function ok(cond: boolean, label: string): void {
  total += 1;
  if (!cond) { bad += 1; console.log(`FAIL ${label}`); } else { console.log(`OK   ${label}`); }
}

const root = mkdtempSync(join(tmpdir(), 'mcore-upd-'));
mkdirSync(join(root, 'memory-core'), { recursive: true });
writeFileSync(join(root, 'memory-core', 'cards.jsonl'), '', 'utf8');
writeFileSync(join(root, 'memory-core', 'turns.jsonl'), '', 'utf8');
writeFileSync(join(root, 'memory-core', 'state.json'), JSON.stringify({ energy: 50, mood: 50, activity: '待着', sleeping: false }), 'utf8');

const world = new MemoryCoreWorld({
  cfg: { ...MEMORY_CORE_DEFAULTS, enabled: true, memoryEnabled: true, siteEnabled: false, proactiveEnabled: false },
  dataDir: root, timezone: 'Asia/Shanghai', botDir: root,
} as never);
const logs: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
let sourceEvent = {
  cursor: 10, ts: new Date().toISOString(), origin: 'external', senderKey: 'private:123',
  text: '请记住我喜欢乌龙茶。',
};
await world.start({
  log: {
    info: (msg: string, meta?: Record<string, unknown>) => logs.push({ msg, meta }),
    warn: () => {},
    error: () => {},
  },
  store: { range: () => sourceEvent ? [sourceEvent] : [] },
} as never);

const tools = world.tools();
const call = async (name: string, args: Record<string, unknown>) =>
  String(await tools.find((t) => t.name === name)!.handler(args));
const { store, raw } = world as unknown as { store: CardStore; raw: RawLog };

const wrote = await call('mcore_write', { kind: 'fact', text: '主人喜欢喝乌龙茶。', weight: 0.5 });
const first = store.all()[0]!;
raw.add([{ cursor: sourceEvent.cursor, ts: sourceEvent.ts, sender: sourceEvent.senderKey, text: sourceEvent.text }]);
ok(/· [0-9a-f]{8}）/.test(wrote), '01) 写入回执带 8 位编号');
ok(logs.some((l) => l.msg.includes('写入') && l.meta?.id === first.id.slice(0, 8)), '02) 写入成功会记日志');
ok(first.basis === 'inferred', '02a) 有原话但没传 basis 时按推测');

await call('mcore_update', { id: first.id.slice(0, 8), weight: 0.9 });
const weighted = store.find(first.id) as { weight: number };
ok(weighted.weight === 0.9, '03) 只改权重 → 原地生效');
ok(logs.some((l) => l.msg.includes('改') && l.meta?.id === first.id.slice(0, 8)), '04) 元数据修改会记日志');

sourceEvent = {
  cursor: 11, ts: new Date().toISOString(), origin: 'external', senderKey: 'private:123',
  text: '更正一下，我不喜欢乌龙茶，喜欢普洱。',
};
await call('mcore_update', { id: first.id.slice(0, 8), text: '主人喜欢喝普洱，不喜欢乌龙茶。', sourceQuote: sourceEvent.text });
const old = store.find(first.id)!;
const fresh = store.active().find((card) => card.text.includes('不喜欢乌龙茶'))!;
ok(Boolean(fresh) && old.status === 'retired' && old.retiredBy === fresh?.id, '05) 改正文 → 新卡接替，旧卡留档');
ok(logs.some((l) => l.msg.includes('改口') && l.meta?.from === first.id.slice(0, 8)), '06) 改口会记日志');
ok(Boolean(fresh?.supersedes?.includes(first.id)), '07) 新卡记下了它接替谁');
ok(old.src?.text === '请记住我喜欢乌龙茶。' && fresh?.src?.cursor === 11
  && fresh.src?.text === sourceEvent.text, '07a) 更正版本挂新原话，旧版本保留原证据');
const historical = await call('mcore_recall', { id: first.id });
ok(historical.includes('只供回看，当前版本：') && historical.includes(fresh.id.slice(0, 8)), '07b) 查旧版出处时标出当前版本');
const normalRecall = await call('mcore_recall', { query: '乌龙茶' });
ok(!normalRecall.includes(first.id.slice(0, 8)) && normalRecall.includes(fresh.id.slice(0, 8)), '07c) 常规召回只返回在用版本');
ok(normalRecall.includes('旧版出处，仅供回看'), '07d) 搜到被更正的原话时标出历史用途');

const blocked = await call('mcore_update', { id: first.id.slice(0, 8), text: '再改一次' });
ok(blocked.includes('已经退休'), '08) 已退休的旧卡不能再改');

await call('mcore_update', { id: fresh.id, text: '主人平时喝熟普洱。', sourceQuote: sourceEvent.text });
const noNewSource = store.active().find((card) => card.text === '主人平时喝熟普洱。')!;
ok(!noNewSource.src, '08a) 同一句旧出处不能给下一次更正作证');
await call('mcore_update', { id: noNewSource.id, text: '主人平时喝生普洱。', sourceQuote: '我只喝生普洱。' });
const mismatched = store.active().find((card) => card.text === '主人平时喝生普洱。')!;
ok(!mismatched.src && (await call('mcore_recall', { id: mismatched.id })).includes('没有可核对的原话'), '08b) 无法核实的摘录不入库，也不当作原话');

await call('mcore_write', { kind: 'promise', text: '明早七点二十叫她起床。', dueAt: '2026-11-22T07:20' });
const prom = (store.all() as Array<{ id: string; kind: string; remindCount?: number }>).find((c) => c.kind === 'promise')!;
store.update?.(prom.id, { remindCount: 5 });
await call('mcore_update', { id: prom.id.slice(0, 8), dueAt: '2026-11-23T07:20' });
const after = store.find(prom.id) as { dueAt: string; remindCount?: number };
ok(after.dueAt.startsWith('2026-11-23') && (after.remindCount ?? 0) === 0, '09) 改截止时间 → 提醒次数清零');

const miss = await call('mcore_update', { id: 'deadbeef', weight: 0.5 });
ok(miss.includes('找不到'), '10) 找不到的 id 会明说');

const keep = await call('mcore_write', { kind: 'episode', text: '旧版观星手记，记录四月第一次登山', keepLongTerm: true, weight: 0.2 });
const kept = store.active().find((card) => keep.includes(card.id.slice(0, 8)))!;
ok(kept.keepLongTerm === true && kept.weight === 0.2, '11) 新写支持长期保留，不抬权重');
await call('mcore_write', { kind: kept.kind, text: kept.text, weight: 0.2 });
ok(kept.keepLongTerm === true, '11) 重复写入没传标记，不取消长期保留');
const edit = await call('mcore_update', { id: kept.id, text: '登山日期更正为五月，第一次在山顶观星' });
const replacement = store.active().find((card) => edit.includes(card.id.slice(0, 8)))!;
ok(replacement.keepLongTerm === true && kept.status === 'retired', '12) 工具改口继承长期保留');
const rewrite = await call('mcore_write', { kind: 'episode', text: '五月初的首次登山是在石门峰', closes: replacement.id, weight: 0.2 });
const successor = store.active().find((card) => rewrite.includes(card.id.slice(0, 8)))!;
ok(successor.keepLongTerm === true, '12) 工具用 closes 接替时也继承长期保留');
const cancelled = await call('mcore_update', { id: successor.id, text: '五月初去的是北坡步道', keepLongTerm: false });
const unkept = store.active().find((card) => cancelled.includes(card.id.slice(0, 8)))!;
ok(!unkept.keepLongTerm && successor.keepLongTerm === true, '13) 正文改口时显式取消只作用于新版');
await call('mcore_update', { id: unkept.id, keepLongTerm: true });
ok(unkept.keepLongTerm === true, '13) 工具可原地设为长期保留');
await call('mcore_update', { id: unkept.id, keepLongTerm: false });
ok(!unkept.keepLongTerm && unkept.status === 'active', '13) 取消只改标记，不删除');

await call('mcore_write', { kind: 'fact', text: '主人喜欢茉莉花茶。', basis: 'inferred' });
const guess = store.active().find((card) => card.text.includes('茉莉'))!;
ok(guess.basis === 'inferred' && guess.src?.cursor === 11, '14) 有原话指针仍可明确标推测');
await call('mcore_update', { id: guess.id, sourceQuote: sourceEvent.text });
ok(guess.basis === 'inferred', '15) 旧出处不能确认推测');
sourceEvent = { ...sourceEvent, cursor: 12, ts: new Date().toISOString(), text: '没错，我喜欢茉莉花茶。' };
await call('mcore_update', { id: guess.id, sourceQuote: '我喜欢桂花乌龙茶。' });
ok(guess.basis === 'inferred' && guess.src?.cursor === 11, '16) 摘录未核实不升级、不替换出处');
await call('mcore_update', { id: guess.id, sourceQuote: '我喜欢茉莉花茶' });
ok(guess.basis === 'said' && guess.src?.cursor === 12, '17) 仅凭核实的原话可原地确认推测');
await call('mcore_update', { id: guess.id, basis: 'inferred' });
ok(guess.basis === 'inferred', '18) 显式修改依据生效');
await call('mcore_update', { id: guess.id, text: '主人平日喜欢茉莉花茶。' });
const revised = store.active().find((card) => card.text.includes('茉莉'))!;
ok(revised.basis === 'inferred' && !revised.src, '19) 无新依据改写仍为推测');
sourceEvent = { ...sourceEvent, cursor: 13, ts: new Date().toISOString(), text: '我只在周末喝茉莉花茶。' };
await call('mcore_update', { id: revised.id, text: '主人只在周末喝茉莉花茶。', sourceQuote: sourceEvent.text });
const confirmed = store.active().find((card) => card.text.includes('茉莉'))!;
ok(confirmed.basis === 'said' && confirmed.src?.cursor === 13 && revised.basis === 'inferred', '20) 改口核对成功只升级新版');
const invalidWrite = await call('mcore_write', { kind: 'fact', text: '无效依据', basis: 'maybe' });
const invalidEdit = await call('mcore_update', { id: confirmed.id, basis: 'maybe' });
ok(invalidWrite.includes('basis') && invalidEdit.includes('basis') && confirmed.basis === 'said', '21) 工具拒绝非法依据');

await call('mcore_write', { kind: 'fact', text: '主人周六去爬山。', basis: 'said' });
const hiked = store.active().find((card) => card.text.includes('爬山'))!;
await call('mcore_update', { id: hiked.id, text: '主人周六去徒步。' });
const hikedNew = store.active().find((card) => card.text.includes('徒步'))!;
ok(hikedNew.basis === 'inferred' && hiked.status === 'retired', '22) 明说卡改正文且无新原话 → 新版按推测');
const basisBefore = hikedNew.basis;
await call('mcore_update', { id: hikedNew.id, weight: 0.8 });
ok(store.find(hikedNew.id)!.basis === basisBefore, '23) 只改元数据不动依据');

await world.stop();
console.log(bad ? `\n${bad} 项失败（共 ${total}）` : `\n全部通过（共 ${total} 项）`);
if (bad) process.exitCode = 1;
