/**
 * 冲动链路：自我意识写下的「想说话」，记忆核心要能读出来、提前开口、并且只用一次。
 * 跑法：node --experimental-transform-types --no-warnings tools/test-urge.ts
 */
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryCoreWorld } from '../src/world.ts';
import { MEMORY_CORE_DEFAULTS } from '../src/config.ts';

let bad = 0;
let total = 0;
function ok(cond: boolean, label: string): void {
  total += 1;
  if (!cond) {
    bad += 1;
    console.log(`FAIL ${label}`);
  } else {
    console.log(`OK   ${label}`);
  }
}

function makeRoot(withUrge: boolean): string {
  const root = mkdtempSync(join(tmpdir(), 'mcore-urge-'));
  mkdirSync(join(root, 'memory-core'), { recursive: true });
  mkdirSync(join(root, 'self-awareness'), { recursive: true });
  writeFileSync(join(root, 'memory-core', 'cards.jsonl'), '', 'utf8');
  writeFileSync(join(root, 'memory-core', 'turns.jsonl'), '', 'utf8');
  writeFileSync(join(root, 'memory-core', 'state.json'), JSON.stringify({
    energy: 60, mood: 60, activity: '在窗边坐着', location: '房间', sleeping: false,
  }), 'utf8');
  if (withUrge) {
    writeFileSync(join(root, 'self-awareness', 'urges.jsonl'), JSON.stringify({
      id: 'u1234567',
      ts: new Date(Date.now() - 2 * 60_000).toISOString(),
      type: 'silence',
      text: '他刚才那句话我还没答完',
      importance: 8,
      quietMin: 10,
    }) + '\n', 'utf8');
  }
  return root;
}

async function run(withUrge: boolean): Promise<{ pushed: string; lastUrgeId?: string }> {
  const root = makeRoot(withUrge);
  const world = new MemoryCoreWorld({
    cfg: {
      ...MEMORY_CORE_DEFAULTS,
      enabled: true,
      proactiveEnabled: true,
      siteEnabled: false,
      captureTurns: false,
      nightlyConsolidate: false,
      proactiveMinGapMin: 100,
      idleGateMin: 20,
      quietStart: '03:00', quietEnd: '04:00',
      sleepStart: '05:00', sleepEnd: '06:00',
      proactiveDailyCap: 3,
    },
    dataDir: root,
    timezone: 'Asia/Shanghai',
    botDir: root,
  } as never);

  let pushed = '';
  await world.start({
    log: { info: () => {}, warn: () => {}, error: () => {} },
    store: {
      range: () => [{
        ts: new Date(Date.now() - 10 * 60_000).toISOString(),
        origin: 'external',
        senderKey: 'desktop-pet.chat',
        text: '海边那张照片还在',
      }],
    },
    pushEvent: async (event: { text?: string }) => {
      pushed = String(event?.text ?? '');
      return true;
    },
  } as never);

  // 把「下一次」推到一小时后：没有冲动的话，这一轮绝不该开口
  world.state.proactiveDueAt = new Date(Date.now() + 3_600_000).toISOString();
  await world.maybeProactive(new Date());
  const lastUrgeId = world.state.lastUrgeId;
  await world.stop();
  return { pushed, lastUrgeId };
}

for (const scenario of ['send', 'new-message', 'busy', 'quiet', 'incomplete', 'finished']) {
  const root = makeRoot(false);
  const now = Date.now();
  const at = (minutes: number) => new Date(now + minutes * 60_000).toISOString();
  const owner = {
    cursor: 21, ts: at(-8), senderKey: 'desktop-pet.chat', type: 'desktop-pet.message',
    text: scenario === 'busy' ? '我先去忙了，晚点聊' : '我今天终于成功了，海边的照片找到了',
  };
  const reply = {
    cursor: 22, ts: at(-7), senderKey: 'desktop-pet.self', type: 'desktop-pet.self',
    meta: { kind: 'say' }, text: scenario === 'finished' ? '找到就好。' : '你想讲讲照片里的故事吗？',
  };
  const events = [owner];
  const deferred: (() => string | null)[] = [];
  const pushed: string[] = [];
  const logs: string[] = [];
  const config = {
    ...MEMORY_CORE_DEFAULTS, enabled: true, siteEnabled: false, captureTurns: false, nightlyConsolidate: false,
    proactiveEnabled: true, proactiveDailyCap: 2, sleepStart: '', sleepEnd: '', quietStart: '', quietEnd: '',
  };
  const context = { cfg: config, dataDir: root, timezone: 'Asia/Shanghai', botDir: root } as never;
  const fakeHost = {
    log: { info: (text: string) => { logs.push(text); }, warn: () => {} },
    store: { range: (query: { source?: string }) => query.source === 'desktop-pet' ? [reply] : events },
    pushEvent: async (event: { text: string }) => { pushed.push(event.text); },
    pushDeferred: (event: { render: () => string | null }) => { deferred.push(event.render); },
  } as never;
  const world = new MemoryCoreWorld(context);
  await world.start(fakeHost);
  world.onTurnEnded(scenario === 'incomplete' ? { kind: 'response-incomplete', responseId: 'r1', incompleteReason: 'max_output_tokens' } : undefined);
  world.onTurnEnded();
  const stateFile = join(root, 'memory-core', 'state.json');
  const saved = JSON.parse(readFileSync(stateFile, 'utf8'));
  const follow = saved.chatFollowUp;
  if (scenario === 'busy' || scenario === 'incomplete' || scenario === 'finished') {
    ok(!follow && deferred.length === 0, `桌宠接话：${scenario} 不留待接话`);
    if (scenario === 'incomplete') ok(logs.some((line) => line.includes('文字生成截断')), '桌宠接话：记录宿主确认的文字截断');
    if (scenario !== 'finished') ok(pushed.length === 0, `桌宠心情：${scenario} 不触发心情变化`);
    await world.stop();
    continue;
  }
  ok(follow?.cursor === 21 && follow.topic.includes('海边'), `桌宠接话：${scenario} 保留当前回合话头`);
  ok(saved.mood > 64 && pushed.filter((text) => text.includes('这轮聊天之后')).length === 1, '桌宠心情：具体互动只改变一次状态并交给下轮');
  await world.stop();
  if (!follow) continue;
  follow.endedAt = at(-7);
  saved.proactiveDueAt = at(90);
  writeFileSync(stateFile, JSON.stringify(saved), 'utf8');
  writeFileSync(join(root, 'self-awareness', 'urges.jsonl'), JSON.stringify({
    id: 'chat-next', ts: at(-1), type: 'chat-follow-up', text: follow.topic, quietMin: 8,
    activityAt: follow.userAt, chatCursor: follow.cursor, chatEndedAt: follow.endedAt,
  }) + '\n', 'utf8');
  if (scenario === 'quiet') {
    config.quietStart = '00:00';
    config.quietEnd = '23:59';
  }
  const restarted = new MemoryCoreWorld(context);
  await restarted.start(fakeHost);
  await restarted.maybeProactive(new Date());
  if (scenario === 'new-message') events.push({ ...owner, cursor: 23, ts: at(0), text: '我回来了' });
  const rendered = deferred[0]?.();
  if (scenario === 'send') {
    ok(deferred.length === 1 && Boolean(rendered?.includes('海边') && rendered.includes('pet_say')), '桌宠接话：重启后送出一次原话题，目标为桌宠');
    await restarted.maybeProactive(new Date());
    ok(deferred.length === 1 && restarted.state.lastUrgeId === 'chat-next', '桌宠接话：发送后不再排队');
  } else if (scenario === 'new-message') {
    ok(deferred.length === 1 && rendered === null && !restarted.state.lastUrgeId, '桌宠接话：排队后收到新消息，取消且不扣次数');
  } else {
    ok(deferred.length === 0, '桌宠接话：免打扰时不排队');
  }
  await restarted.stop();
}

{
  const root = makeRoot(false);
  const world = new MemoryCoreWorld({ cfg: MEMORY_CORE_DEFAULTS, dataDir: root } as never);
  const baseline = world.state.mood;
  const { advance, applyConversationMood } = await import('../src/state.ts');
  world.state.sleeping = false;
  ok(!applyConversationMood(world.state, '嗯') && world.state.mood === baseline, '桌宠心情：普通表达不改变心情');
  const before = world.state.energy;
  ok(applyConversationMood(world.state, '我今天好累。') && world.state.energy === before - 4, '桌宠心情：明确疲惫会影响精力');
  world.state.updatedAt = '2026-11-18T04:00:00.000Z';
  world.state.mood = 80;
  advance(world.state, new Date('2026-11-18T06:00:00.000Z'), 'Asia/Shanghai', MEMORY_CORE_DEFAULTS);
  ok(world.state.mood > 58 && world.state.mood < 80, '桌宠心情：逐渐回到平静，不突然归零');
}

{
  const withUrge = await run(true);
  ok(Boolean(withUrge.pushed), '01) 有冲动时，就算下一次还在一小时后也会开口');
  ok(withUrge.pushed.includes('他刚才那句话我还没答完'), '02) 由头里带上了她写的那句话');
  ok(withUrge.pushed.includes('10 分钟没说话'), '03) 由头里说清对方安静了多久');
  ok(withUrge.lastUrgeId === 'u1234567', '04) 用过的冲动被记下来');

  const without = await run(false);
  ok(!without.pushed, '05) 没有冲动时，不会提前开口');
}

console.log(bad ? `\n${bad} 项失败（共 ${total}）` : `\n全部通过（共 ${total} 项）`);
if (bad) process.exitCode = 1;
