import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryReview, reviewStamp } from '../src/review.ts';
import { CardStore } from '../src/store.ts';

const temp = mkdtempSync(join(tmpdir(), 'mcore-review-'));
const store = new CardStore(temp);
const texts = ['结婚纪念日吃了砂锅', '周末集体去北坡观星', '北坡观星当晚看到了流星', '路上收到一条旧优惠券', '轮渡当晚靠泊南码头', '轮渡当晚在北码头下船', '未勾选的第七张卡'];
const cards = texts.map((text) => store.add({
  kind: 'episode', text, weight: 0.2, createdAt: new Date(Date.now() - 60 * 86_400_000).toISOString(),
  src: { cursor: 3, ts: new Date().toISOString(), text: '不会发送的聊天原话' },
}).card);
const refs = () => cards.slice(0, 6).map((card) => ({ id: card.id, stamp: reviewStamp(card) }));
let model = '';
let answer: unknown = { suggestions: [
  { action: 'keep', sources: [1], reason: '纪念日有长期意义' },
  { action: 'summarize', sources: [2, 3], reason: '同一次北坡观星', conflict: false, summary: '周末和大家去北坡观星时看到了流星' },
  { action: 'chill', sources: [4], reason: '优惠券已经过时' },
  { action: 'summarize', sources: [5, 6], reason: '码头记载冲突', conflict: true, summary: '不应写入的解释' },
] };
let info: Record<string, unknown> = { model_info: { 'general.architecture': 'qwen' } };
let chats = 0;
let sent: Record<string, unknown>[] = [];
const originalFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  assert.ok(typeof url === 'string' && url.startsWith('http://127.0.0.1:11434/api/'));
  assert.equal(init?.redirect, 'error');
  if (url.endsWith('/show')) return Response.json(info);
  chats += 1;
  const request = JSON.parse(String(init?.body));
  sent = JSON.parse(request.messages[1].content);
  return Response.json({ message: { content: JSON.stringify(answer) } });
};

try {
  const review = new MemoryReview(store, () => 30, () => model);
  await assert.rejects(review.assess(refs()), /请先/);
  model = 'example:cloud';
  await assert.rejects(review.assess(refs()), /不支持云模型/);
  model = 'qwen3:4b';
  await assert.rejects(review.assess([...refs(), { id: cards[6].id, stamp: reviewStamp(cards[6]) }]), /请选择/);
  info = { ...info, remote_model: 'cloud-model' };
  await assert.rejects(review.assess(refs()), /不会发送/);
  delete info.remote_model;
  assert.equal(chats, 0);
  const before = structuredClone(store.all());
  const draft = await review.assess(refs());
  assert.equal(chats, 1);
  assert.deepEqual(sent.map((card) => card.text), texts.slice(0, 6));
  assert.deepEqual(Object.keys(sent[0]).sort(), ['idleDays', 'kind', 'number', 'text', 'weight']);
  assert.deepEqual(store.all(), before);
  assert.deepEqual(draft.suggestions.map(({ action }) => action), ['keep', 'summarize', 'chill', 'unsure', 'unsure']);
  assert.throws(() => review.apply(draft.id, []), /请选择/);
  assert.throws(() => review.apply(draft.id, [0, 3]), /明确/);
  assert.deepEqual(store.all(), before);
  assert.deepEqual(review.apply(draft.id, [0, 1, 1]), { kept: 1, summarized: 1, chilled: 0, duplicate: 0 });
  assert.throws(() => review.apply(draft.id, [1]), /失效/);
  assert.equal(cards[0].keepLongTerm, true);
  assert.deepEqual(cards.slice(1), before.slice(1));
  const summary = new CardStore(temp).all().find((card) => card.summaryOf?.length)!;
  assert.equal(summary.source, 'review');
  assert.equal(summary.basis, 'inferred');
  assert.equal(summary.weight, 0.2);
  assert.deepEqual(summary.summaryOf, [cards[1].id, cards[2].id]);
  const restored = new CardStore(mkdtempSync(join(tmpdir(), 'mcore-review-import-')));
  restored.importCards(JSON.parse(JSON.stringify(store.all())));
  assert.deepEqual(restored.find(summary.id)?.summaryOf, summary.summaryOf);
  assert.equal(restored.find(summary.id)?.basis, 'inferred');

  answer = { suggestions: [{ action: 'summarize', sources: [1, 2], reason: '与已有摘要重复', conflict: false, summary: summary.text }] };
  const duplicate = await review.assess(refs().slice(1, 3));
  const beforeDuplicate = structuredClone(store.all());
  assert.equal(review.apply(duplicate.id, [0]).duplicate, 1);
  assert.deepEqual(store.all(), beforeDuplicate);

  const chillRefs = [{ id: cards[3].id, stamp: reviewStamp(cards[3]) }];
  answer = { suggestions: [{ action: 'chill', sources: [2], reason: '超出范围' }] };
  await assert.rejects(review.assess(chillRefs), /有效建议/);
  answer = { suggestions: [{ action: 'chill', sources: [1], reason: '旧优惠券' }] };
  const stale = await review.assess(chillRefs);
  store.update(cards[3].id, { weight: 0.21 });
  assert.throws(() => review.apply(stale.id, [0]), /候选已变化/);
  await assert.rejects(review.assess(chillRefs), /候选已变化/);
  assert.equal(cards[3].coldAt, undefined);
  const current = await review.assess([{ id: cards[3].id, stamp: reviewStamp(cards[3]) }]);
  model = '';
  assert.throws(() => review.apply(current.id, [0]), /失效/);
  assert.equal(cards[3].coldAt, undefined);
  model = 'qwen3:4b';
  const fresh = await review.assess([{ id: cards[3].id, stamp: reviewStamp(cards[3]) }]);
  assert.equal(review.apply(fresh.id, [0]).chilled, 1);
  assert.ok(cards[3].coldAt);
  console.log('全部通过：本机限定、发送范围、拒绝非法建议、人工确认、冲突不应用、过期复核、原卡与备份溯源。');
} finally {
  globalThis.fetch = originalFetch;
}
