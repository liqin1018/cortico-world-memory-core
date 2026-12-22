/**
 * 成长档案更正 → 聊天召回：只读桥接、过期失效、坏文件不崩。
 * 跑法：node --experimental-transform-types --no-warnings tools/test-growth-sync.ts
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryCoreWorld } from '../src/world.ts';
import { MEMORY_CORE_DEFAULTS } from '../src/config.ts';

let bad = 0;
let total = 0;
function ok(cond: boolean, label: string): void {
  total += 1;
  if (!cond) { bad += 1; console.log(`FAIL ${label}`); } else { console.log(`OK   ${label}`); }
}

function boot() {
  const root = mkdtempSync(join(tmpdir(), 'mcore-growth-'));
  mkdirSync(join(root, 'memory-core'), { recursive: true });
  writeFileSync(join(root, 'memory-core', 'cards.jsonl'), '', 'utf8');
  writeFileSync(join(root, 'memory-core', 'turns.jsonl'), '', 'utf8');
  writeFileSync(join(root, 'memory-core', 'state.json'), JSON.stringify({ energy: 50, mood: 50, activity: '待着', sleeping: false }), 'utf8');
  const world = new MemoryCoreWorld({
    cfg: { ...MEMORY_CORE_DEFAULTS, enabled: true, memoryEnabled: true, siteEnabled: false, proactiveEnabled: false },
    dataDir: root, timezone: 'Asia/Shanghai', botDir: root,
  } as never);
  return { world, root };
}

const editsFile = (root: string) => join(root, 'self-awareness', 'growth-edits.json');
const writeEdits = (root: string, body: unknown) => {
  mkdirSync(join(root, 'self-awareness'), { recursive: true });
  writeFileSync(editsFile(root), JSON.stringify(body), 'utf8');
};

async function main() {
  const { world, root } = boot();
  await world.start({ log: { info: () => {}, warn: () => {}, error: () => {} }, store: { range: () => [] } } as never);
  try {
    const call = async (name: string, args: Record<string, unknown>) =>
      String(await world.tools().find((t) => t.name === name)!.handler(args));
    await call('mcore_write', { kind: 'fact', text: '主人喜欢晚上散步。', weight: 0.6 });
    const card = (world as unknown as { store: { all(): Array<{ id: string; text: string }> } })
      .store.all().find((c) => c.text.includes('散步'))!;
    const recall = () => call('mcore_recall', { query: '散步' });

    writeEdits(root, [{ id: 'g1', version: 'v1', text: '主人喜欢清早散步。', cardId: card.id, cardText: card.text }]);
    const fixed = await recall();
    ok(fixed.includes('清早') && fixed.includes('〔成长档案更正〕'), '01) 更正进入召回，并标明来源');
    ok((world as unknown as { store: { find(id: string): { text: string } } }).store.find(card.id).text === '主人喜欢晚上散步。',
      '02) 只改召回，卡片原文不动');

    writeEdits(root, [{ id: 'g1', version: 'v1', text: '主人喜欢清早散步。', cardId: card.id, cardText: '后来改过的文案' }]);
    ok(!(await recall()).includes('清早'), '03) 卡片文案已变 → 旧更正失效');

    writeEdits(root, [{ id: 'g1', version: 'v1', text: null, cardId: card.id, cardText: card.text }]);
    ok(!(await recall()).includes('清早'), '04) 更正被移除 → 回到原文');

    writeFileSync(editsFile(root), '{坏掉的 json', 'utf8');
    ok((await recall()).includes('晚上'), '05) 文件损坏 → 跳过，不影响召回');

    rmSync(editsFile(root));
    ok((await recall()).includes('晚上') && !(await recall()).includes('成长档案更正'), '06) 文件不存在 → 正常召回');
  } finally {
    await world.stop();
  }
  console.log(bad ? `\n${bad} 项失败（共 ${total}）` : `\n全部通过（共 ${total} 项）`);
  if (bad) process.exitCode = 1;
}

await main();
