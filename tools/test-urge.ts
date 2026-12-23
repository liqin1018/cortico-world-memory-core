/**
 * 冲动链路：自我意识写下的「想说话」，记忆核心要能读出来、提前开口、并且只用一次。
 * 跑法：node --experimental-transform-types --no-warnings tools/test-urge.ts
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { mock } from 'node:test';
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

for (const scenario of ['send', 'new-message', 'no-more-questions', 'busy', 'quiet', 'incomplete', 'finished']) {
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
  if (scenario === 'no-more-questions') events.push({ ...owner, cursor: 23, ts: at(0), text: '这次不用追问我' });
  const rendered = deferred[0]?.();
  if (scenario === 'send') {
    ok(deferred.length === 1 && Boolean(rendered?.includes('海边') && rendered.includes('pet_say')), '桌宠接话：重启后送出一次原话题，目标为桌宠');
    await restarted.maybeProactive(new Date());
    ok(deferred.length === 1 && restarted.state.lastUrgeId === 'chat-next', '桌宠接话：发送后不再排队');
  } else if (scenario === 'new-message') {
    ok(deferred.length === 1 && rendered === null && !restarted.state.lastUrgeId, '桌宠接话：排队后收到新消息，取消且不扣次数');
  } else if (scenario === 'no-more-questions') {
    ok(deferred.length === 1 && rendered === null && !restarted.state.proactiveCount && !restarted.state.lastUrgeId,
      '相处：排队后主人明确不用追问，投递前取消且不扣次数');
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

const sibling = new URL('../../cortico-world-self-awareness/src/world.ts', import.meta.url);
if (existsSync(sibling)) {
  const { SelfAwarenessWorld } = await import(sibling.href);
  const originalFetch = globalThis.fetch;
  const now = Date.parse('2026-12-23T04:00:00Z');
  const minute = 60_000;
  const stamp = (offset: number) => new Date(now + offset * minute).toISOString();
  mock.timers.enable({ apis: ['Date'], now: now - 1440 * minute });
  try {
    for (const history of [false, true]) {
      mock.timers.setTime(now - 1440 * minute);
      const root = makeRoot(false);
      const cfg = { ...MEMORY_CORE_DEFAULTS, enabled: true, siteEnabled: false, nightlyConsolidate: false, sleepStart: '', sleepEnd: '',
        quietStart: '', quietEnd: '', proactiveDailyCap: 2, proactiveMinGapMin: 90, idleGateMin: 6, captureBackfill: false };
      const context = { cfg, dataDir: root, timezone: 'Asia/Shanghai', botDir: root };
      const advice = '以后我抱怨工作时，先听我说完，别急着给建议，也不用追着问。';
      const source = { cursor: 11, ts: stamp(-2400), senderKey: 'desktop-pet.chat', text: advice, meta: { userId: 'local-owner' } };
      const events = history ? [source] : [];
      const answer = { cursor: 22, ts: stamp(0), type: 'desktop-pet.self', meta: { kind: 'say' }, text: '我听着，你还想接着说说吗？' };
      const pushed: { type: string; text: string }[] = [];
      const deferred: (() => string | null)[] = [];
      const host = {
        log: { info() {}, warn() {} },
        store: { range: (query: { source?: string; limit?: number; fromCursor?: number }) => query.source ? [answer]
          : events.filter(event => event.cursor >= (query.fromCursor ?? 0)).slice(-(query.limit ?? 80)) },
        pushEvent: async (event: typeof pushed[number]) => { pushed.push(event); return true; },
        pushDeferred: (event: { render(): string | null }) => deferred.push(event.render),
      };
      const core = new MemoryCoreWorld(context as never);
      const memory = core as unknown as {
        state: { proactiveCount?: number; proactiveDueAt?: string; chatFollowUp?: unknown };
        maybePreactivate(now: Date): Promise<void>; maybeProactive(now: Date): Promise<void>;
      };
      await core.start(host as never);
      const fish = new SelfAwarenessWorld({ ...context, cfg: { enabled: true, provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1',
        apiKey: 'k', model: 'fake', siteEnabled: false, probeOnStart: false, urgeEnabled: true } });
      await fish.start(host);
      const thought = fish.pool.add({ text: '我在想他抱怨工作的那次。', ts: stamp(-2200), seeds: history ? ['r:11'] : [], mode: 'wonder', importance: 5 });
      let requests = 0;
      globalThis.fetch = async (_url, init) => {
        const { messages, max_tokens } = JSON.parse(String(init?.body));
        requests++;
        ok(max_tokens === 600 && messages[1].content.includes(advice) === history, '相处：只在有原话时提供依据，沿用 600 上限');
        const workVent = { thoughtId: thought.id, ref: 'r:11', action: 'listen-wait' };
        const content = JSON.stringify([{ topic: '工作抱怨', text: '我想先听他说。', sources: [thought.id], workVent }]);
        return Response.json({ choices: [{ message: { content } }], usage: { prompt_tokens: 100, completion_tokens: 30 } });
      };
      fish.budget.nextDueAt = stamp(-1441);
      await fish.tick();
      const written = JSON.parse(readFileSync(join(root, 'self-awareness', 'reflections.jsonl'), 'utf8'));
      ok(!!written.review.entries[0].workVent === history && fish.budget.tokens === 130 && fish.budget.count === 1,
        '相处：读取隔夜整理实际落盘结果和预算，历史=' + history);
      mock.timers.setTime(now);
      pushed.length = 0;
      events.push({ ...source, cursor: 21, ts: stamp(0), text: '今天加班又被临时改需求，真的很烦' });
      core.onTurnEnded();
      await memory.maybePreactivate(new Date());
      const primes = pushed.filter(event => event.type === 'mcore.prime');
      ok(primes.length === Number(history) && (!history || (primes[0].text.includes('先听') && primes[0].text.includes('当下')
        && !primes[0].text.includes(advice))), '相处：回合结束与心跳只送一次有条件的回应提示，历史=' + history);
      ok(!!memory.state.chatFollowUp !== history, '相处：相同话头是否保留取决于经历，历史=' + history);
      mock.timers.setTime(now + 7 * minute);
      fish.pool.add({ ts: stamp(5), text: '在想他加班的事，想再问问。', mode: 'wonder', seeds: [], importance: 6 });
      fish.budget.nextDueAt = stamp(90);
      await fish.tick();
      const urge = JSON.parse(readFileSync(join(root, 'self-awareness', 'urges.jsonl'), 'utf8'));
      ok(urge.type === (history ? 'silence' : 'chat-follow-up'), '相处：实际覆盖普通主动与桌宠接话两条路径，历史=' + history);
      memory.state.proactiveDueAt = stamp(6);
      await memory.maybeProactive(new Date());
      const sent = deferred[0]?.();
      ok(!pushed.some(event => event.type === 'mcore.wake') && (history ? deferred.length === 0 && !memory.state.proactiveCount
        : deferred.length === 1 && !!sent?.includes('加班') && memory.state.proactiveCount === 1),
        history ? '相处：实验组无额外追问，普通主动不绕回，不扣次数' : '相处：对照组实际延迟投递一次，并扣一次');
      if (history) {
        mock.timers.setTime(now + 21 * minute);
        await memory.maybeProactive(new Date());
        ok(!pushed.some(event => event.type === 'mcore.wake') && !memory.state.proactiveCount, '相处：接话窗口过后同一工作冲动也不会补发');
        events.push({ ...source, cursor: 23, ts: stamp(22), text: '换个话题，聊聊海边的照片' });
        mock.timers.setTime(now + 22 * minute);
        core.onTurnEnded();
        mock.timers.setTime(now + 30 * minute);
        memory.state.proactiveDueAt = stamp(29);
        await memory.maybeProactive(new Date());
        ok(pushed.some(event => event.type === 'mcore.wake') && memory.state.proactiveCount === 1, '相处：换题后普通主动恢复');
      }
      ok(requests === 1, '相处：隔夜一次，聊天及接话零请求，历史=' + history);
      await fish.stop();
      await core.stop();
    }
  } finally {
    globalThis.fetch = originalFetch;
    mock.timers.reset();
  }
} else console.log('跳过双插件对照：未安装同级自我意识源码');

console.log(bad ? `\n${bad} 项失败（共 ${total}）` : `\n全部通过（共 ${total} 项）`);
if (bad) process.exitCode = 1;
