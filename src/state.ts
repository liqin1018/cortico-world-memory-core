/** 角色自己的状态推进：精力随时间掉、睡觉回血、心情缓慢回归平静。 */
import type { MemoryCoreConfig } from './config.ts';
import type { CoreState } from './store.ts';
import { inWindow, localParts } from './time.ts';

export function createInitialState(now: Date, tz: string, cfg: MemoryCoreConfig): CoreState {
  const p = localParts(now, tz);
  const sleeping = inWindow(p.minutes, cfg.sleepStart, cfg.sleepEnd);
  const iso = now.toISOString();
  return {
    energy: sleeping ? 68 : 74,
    mood: 62,
    activity: sleeping ? '睡觉' : '发呆',
    location: '房间',
    sleeping,
    createdAt: iso,
    updatedAt: iso,
  };
}

/** 原地推进；返回是否有变化。 */
export function advance(state: CoreState, now: Date, tz: string, cfg: MemoryCoreConfig): boolean {
  const p = localParts(now, tz);
  const last = Date.parse(state.updatedAt);
  const hours = Math.min(12, Math.max(0, (now.getTime() - (Number.isFinite(last) ? last : now.getTime())) / 3_600_000));
  const before = `${state.energy.toFixed(1)}|${state.mood.toFixed(1)}|${state.sleeping}|${state.activity}|${state.location}`;
  const shouldSleep = inWindow(p.minutes, cfg.sleepStart, cfg.sleepEnd);

  if (shouldSleep) {
    if (!state.sleeping) {
      state.sleeping = true;
      state.activity = '睡觉';
    }
    state.energy = Math.min(100, state.energy + hours * 9);
    state.mood = Math.min(100, state.mood + hours * 0.5);
  } else {
    if (state.sleeping) {
      state.sleeping = false;
      state.activity = '刚醒';
    }
    state.energy = Math.max(6, state.energy - hours * Math.max(0, cfg.energyDecayPerHour));
    state.mood = state.mood + (58 - state.mood) * Math.min(0.5, hours * 0.12);
  }
  state.updatedAt = now.toISOString();
  return before !== `${state.energy.toFixed(1)}|${state.mood.toFixed(1)}|${state.sleeping}|${state.activity}|${state.location}`;
}

export function moodLabel(mood: number): string {
  if (mood >= 78) return '很好';
  if (mood >= 62) return '还行';
  if (mood >= 45) return '一般';
  if (mood >= 30) return '有点低落';
  return '很难过';
}

export function ownerNeedsSpace(text: string): boolean {
  if (/(?:^|[，,。])我?(?:今晚|今天|这次|现在|暂时)?我?(?:想静静|想安静一会儿?|(?:别|不要|不用)(?:再)?(?:追问|追着问)我?)(?:$|[，,。！!])/.test(text)) return true;
  return /^(?:我|主人)?(?:现在|暂时|这会儿)?(?:先|要|得|等我)?(?:去忙|去上班|忙(?:一下|完)?|有点忙|开会|去开会|去睡|睡了|晚安|下线|待会儿?聊|晚点聊|回头聊|先不聊|不聊了|别催|别打扰|不要打扰|先别说|让我静静)(?:$|[\s，。…！？、,.!?呢了吧哈]|[一会下])/.test(text);
}

export function applyConversationMood(state: CoreState, text: string): boolean {
  if (state.sleeping || ownerNeedsSpace(text)) return false;
  const warm = /^(?:(?:真的|太)?谢谢(?:你|啦|了|啊)?|辛苦了|有你真好|我(?:今天|现在|真的)?(?:好|很|特别|真)?开心|我?(?:今天)?(?:终于)?(?:成功|通过|做成)了)(?:$|[\s，。！!、～~,.]|[呢呀吧])/.test(text);
  const difficult = /^(?:我(?:今天|现在|真的)?(?:好|很|有点|特别|真)?(?:难过|伤心|失落|焦虑|撑不住)|(?:我(?:今天|现在)?|今天)?(?:好|很|有点|特别|太)?累(?:了|死了)?)(?:$|[\s，。！!、～~,.]|[呢呀吧])/.test(text);
  if (!warm && !difficult) return false;
  state.mood = Math.max(0, Math.min(100, state.mood + (warm ? 6 : -3)));
  state.energy = Math.max(0, Math.min(100, state.energy + (warm ? 2 : -4)));
  return true;
}
