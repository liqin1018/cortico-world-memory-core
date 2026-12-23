/**
 * 记忆核心：四套记忆合成的一套。
 * 一张卡片表 + 4 个工具 + 一段静态提示词 + 自己的状态与日程 + 主动开口。
 *
 * 省 token 的三条硬约束（改代码时别破坏）：
 *  1) envPromptVars() 只返回常量，前缀永远不变 → 缓存命中率高；
 *  2) 不每轮推送状态，只有 contextEveryMin>0 才推，默认 0；
 *  3) 主动开口有「对方最近说过话」这道闸，避免对着空房间调用模型。
 */
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { EventEnvelope, IncompleteTurnContext, RunPhase, ToolDef, World, WorldHost, WorldWebUiDecl } from 'cortico/core/types.ts';
import type { WorldContext } from 'cortico/world.ts';
import { MEMORY_CORE_CONFIG_GROUP, MEMORY_CORE_DEFAULTS, type MemoryCoreConfig } from './config.ts';
import { TOOL_SPECS } from './tools.ts';
import {
  CARD_KINDS,
  CardStore,
  RawLog,
  ensureDir,
  isCardBasis,
  lastMemoryTouch,
  maskSender,
  readJson,
  writeAtomic,
  writeJson,
  type Card,
  type CardKind,
  type CoreState,
  type PlanItem,
  type RawEntry,
} from './store.ts';
import { importLegacy } from './importer.ts';
import { expandTokens, isContentToken, rankCardsScored, rankRaw, tokenize } from './recall.ts';
import { MemoryReview, REVIEW_LIMIT, reviewStamp } from './review.ts';
import { advance, applyConversationMood, createInitialState, moodLabel, ownerNeedsSpace } from './state.ts';
import { formatLocal, hmToMinutes, humanSpan, inWindow, localParts } from './time.ts';
import { MemorySite, type HealthReport, type ImportReport, type KeepSuggestion, type SiteHooks, type Snapshot } from './site.ts';
import { expandDirs, loadDocs, searchDocs } from './workspace.ts';

const ENV_PROMPT_FILE = fileURLToPath(new URL('../ENV_PROMPT.md', import.meta.url));
const WEB_DIR = fileURLToPath(new URL('../webui/', import.meta.url));
const TICK_MS = 60_000;
/** 同一张卡两次「主动想起」之间至少隔这么久，别每轮都推同一条。 */
const PRIME_COOLDOWN_MS = 2 * 3_600_000;
/** 对方那句话超过这么久就不算「刚说的」，不拿它做预激活。 */
const PRIME_FRESH_MS = 10 * 60_000;
const FOLLOW_UP_WINDOW_MS = 20 * 60_000;
const FOLLOW_UP_QUIET_MS = 6 * 60_000;

/**
 * 捕获水位的可信版本号。
 * v1 用 `range({fromCursor, limit})` 分页，但宿主的 limit 是「从区间末尾取」，
 * 一次就把水位推到历史末尾、前面的全跳过。升到 v2 后旧水位作废，自动重放一遍。
 */
const CAPTURE_WATERMARK_VERSION = 2;
/** 一次 range 的窗口宽度。cursor 是全局连续的，按窗口边界推进，窗口内没有匹配也能往前走。
 *  取大一点：宿主每次 range 都要遍历一遍分片，窗口太碎会让回放变成几百次全表扫描。 */
const CAPTURE_BATCH = 2_000;

function isOutboundOrReceipt(event: { senderKey?: string; type?: string; tags?: readonly string[]; text?: string; meta?: Record<string, unknown> }): boolean {
  const kind = event.type ?? '';
  const key = event.senderKey ?? '';
  if (key === 'desktop-pet.self' || kind === 'desktop-pet.self' || event.meta?.dismissed === true) return true;
  if (key.startsWith('desktop-pet.') && !/^desktop-pet\.(chat|text|message|answer|voice)$/.test(key)) return true;
  return /\.(sent|attempt)$/.test(kind) || Boolean(event.tags?.includes('speak')) || /^准备发送\s*(?:→|->)/.test(String(event.text ?? '').trim());
}

function clip(text: string, limit: number): string {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > limit ? `${s.slice(0, limit)}…` : s;
}

function recallText(card: Card, limit: number): string {
  return clip(card.text, limit) + (card.basis === 'inferred' ? '（这是我的推测，主人没确认过）' : '');
}

function statesChange(text: string): boolean {
  const statement = /(?:^|[，,\s])(?:后来|现在|这次|所以)?我(?:后来|现在|这次|已经|之前|还是)?(?:改主意了|改(?:变)?了(?:自己的)?(?:主意|想法|看法)|想错了|(?:决定)?改成|不再(?:觉得|认为|想|打算))/u;
  return text.split(/[。！；.!;]/).some(sentence => statement.test(sentence) && !/[？?吗]|不确定|拿不准/.test(sentence));
}

function desktopSpeaker(meta?: Record<string, unknown>): string | undefined {
  if (meta?.senderId == null && meta?.userId == null) return;
  return createHash('sha256').update(JSON.stringify([meta?.senderId, meta?.userId])).digest('hex');
}

const WORK = /工作|上班|加班|改需求|项目|老板|同事/;
const WORK_EVIDENCE_MS = 14 * 86_400_000;

function workComplaint(text: string): boolean {
  if (!WORK.test(text) || !/很烦|好烦|真烦|烦死|烦透|太烦|很累|好累|累死|委屈|崩溃|受够|气死|糟心|心累|郁闷|吐槽|抱怨/.test(text)) return false;
  if (/[?？「」“”"]|(?:朋友|同事|他|她)(?:说|觉得|抱怨|吐槽)|(?:不|没)(?:是|再|想)?(?:太|怎么|那么|很)?(?:烦|累|抱怨|吐槽)/.test(text)) return false;
  return !/怎么|如何|帮我|帮忙|陪我|给我|我想要|建议|主意|分析|办法|方案|想想|问我|追问|提醒|换(?:个|一个)?话题|聊点别的|静静|不聊|别说|以后|下次/.test(text);
}

/** 原话要落进卡片，先把明显的号码抹掉：卡片会被导出、被展示，原话不该泄。 */
function scrubQuote(text: string): string {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\d{7,}/g, '[号码]')
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[邮箱]')
    .slice(0, 80);
}

function num(value: unknown, fallback: number, lo: number, hi: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(hi, Math.max(lo, n));
}

function str(value: unknown, limit = 200): string {
  return typeof value === 'string' ? clip(value, limit) : '';
}

/**
 * 事件正文外层常裹着东西，剥干净的才是对方说的话：
 *  - `[星邮消息] {"text":"..."}` —— JSON 壳；
 *  - `[11-03 周二 18:04] [typed] 月:在吗` —— 宿主加的抬头（时间 / 输入方式 / 说话人）；
 *  - `【QQ私聊 22:37 月(QQ:1940008084)】：#-479828398 有点` —— QQ 那层壳 + 消息号；
 *  - `[23:34] [answer] 月回答「…」:选了第 1 项「…」` —— 选项卡的答案，只留选了什么。
 */
function extractUserText(raw: string): string {
  let text = String(raw ?? '').trim();
  const m = /^\[[^\]]{0,12}消息\]\s*(\{[\s\S]*\})$/.exec(text);
  if (m) {
    try {
      const obj = JSON.parse(m[1]) as Record<string, unknown>;
      for (const key of ['text', 'message', 'content', 'msg']) {
        const v = obj[key];
        if (typeof v === 'string' && v.trim()) {
          text = v.trim();
          break;
        }
      }
    } catch {
      // 不是 JSON 就按原样
    }
  }
  // 宿主给每层壳的顺序不固定（【】、#消息号、[时间] [输入方式]、说话人:），
  // 一轮一轮剥到不再变化为止；名字那一步排除数字开头，免得把「18:30 开会」吃掉。
  let out = text;
  for (let i = 0; i < 4; i += 1) {
    const next = out
      .replace(/^【[^】]{0,40}】[:：]?\s*/, '')
      .replace(/^#-?\d+\s*/, '')
      .replace(/^\[[^\]]{0,24}\]\s*/, '')
      .replace(/^(?![\[\d])[^\s:：\d]{1,12}[:：]\s*/, '');
    if (next === out) break;
    out = next;
  }
  return out
    .replace(/^[^「」]{0,6}回答「[^」]{0,80}」[:：]\s*/, '')
    .replace(/^自己写了[:：]\s*/, '')
    .trim();
}

/** 给召回行用的来源缩写：模型要知道这句话是从哪个渠道来的。 */
export function senderLabel(sender?: string): string {
  const s = String(sender ?? '');
  if (s.startsWith('qq-official.c2c')) return 'QQ官方私聊';
  if (s.startsWith('qq-official.group')) return 'QQ群';
  if (s.startsWith('qq-official.channel')) return 'QQ频道';
  if (s.startsWith('private:')) return 'QQ私聊';
  if (s.startsWith('desktop-pet')) return '桌宠';
  if (s.startsWith('starpost')) return '星邮';
  return '';
}

export class MemoryCoreWorld implements World {
  readonly id = 'memory-core';
  private readonly ctx: WorldContext<MemoryCoreConfig>;
  private host: WorldHost | null = null;
  private readonly dataDir: string;
  private readonly store: CardStore;
  private readonly review: MemoryReview;
  private readonly raw: RawLog;
  private state: CoreState;
  private plans: PlanItem[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private ticking = false;
  private lastUserProbe = 0;
  private lastUserAt: number | null = null;
  /** 对方最近说的那一句（游标 + 文本）：预激活拿它当线索，写卡拿它当出处。 */
  private lastTurn: { cursor: number; text: string; at: number; sender: string; spoken: string; speaker?: string } | null = null;
  private runPhase: RunPhase['state'] = 'idle';
  private pendingFollowUp: { id: string; until: number } | null = null;
  /** 已经为哪一句做过预激活，同一句不重复推。 */
  private primedFor = '';
  private readonly pendingPrimes = new Set<string>();
  private primeSession = '';
  private primeSince = 0;
  private clues: { key: string; at: number; groups: string[][] }[] = [];
  private readonly pendingChanges = new Set<string>();
  private lastContextAt = 0;
  private lastSaveAt = 0;
  private site: MemorySite | null = null;
  private siteOrigin: string | null = null;

  constructor(ctx: WorldContext<MemoryCoreConfig>) {
    this.ctx = ctx;
    const base = typeof ctx.dataDir === 'string' && ctx.dataDir ? ctx.dataDir : '.';
    this.dataDir = join(base, 'memory-core');
    ensureDir(this.dataDir);
    this.store = new CardStore(this.dataDir);
    this.review = new MemoryReview(this.store, () => this.chillDays(), () => str(this.cfg().reviewModel, 120));
    this.raw = new RawLog(
      this.dataDir,
      Math.max(1, Number(ctx.cfg?.rawRetentionDays ?? 7)),
      Math.max(0, Number(ctx.cfg?.rawArchiveDays ?? 90)),
    );
    this.state = createInitialState(new Date(), this.tz(), this.cfg());
    this.load();
  }

  private cfg(): MemoryCoreConfig {
    return this.ctx.cfg;
  }

  private tz(): string {
    return this.ctx.timezone || 'Asia/Shanghai';
  }

  /**
   * 周期提醒的天数。老部署的 config.json 里没有这个键（宿主只在首次激活时写入默认值），
   * 所以不能直接 Number(undefined)，要回落到默认值。
   */
  private promiseRepeat(): number {
    const raw = this.cfg().promiseRepeatDays;
    if (raw === undefined || raw === null) return MEMORY_CORE_DEFAULTS.promiseRepeatDays;
    return Math.max(0, Number(raw) || 0);
  }

  /** 老部署的 config.json 没有 preactivateLines 这个键，缺省时回落到默认值而不是 0。 */
  private preactivateCount(): number {
    const raw = this.cfg().preactivateLines;
    if (raw === undefined || raw === null) return MEMORY_CORE_DEFAULTS.preactivateLines;
    return Math.min(3, Math.max(0, Number(raw) || 0));
  }

  /** 同样的坑：缺这个键时 Number(undefined) 是 NaN，会把冷层静默关掉。 */
  private chillDays(): number {
    const raw = this.cfg().chillAfterDays;
    if (raw === undefined || raw === null) return MEMORY_CORE_DEFAULTS.chillAfterDays;
    return Math.max(0, Number(raw) || 0);
  }

  private load(): void {
    try {
      const raw = readJson<Partial<CoreState> | null>(join(this.dataDir, 'state.json'), null);
      if (raw && typeof raw === 'object') {
        this.state = { ...createInitialState(new Date(), this.tz(), this.cfg()), ...raw };
      }
      const plans = readJson<PlanItem[]>(join(this.dataDir, 'plans.json'), []);
      this.plans = Array.isArray(plans) ? plans.filter((p) => p && typeof p.title === 'string') : [];
    } catch {
      // 读不出来就用初始状态
    }
  }

  private save(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastSaveAt < 15_000) return;
    this.lastSaveAt = now;
    writeJson(join(this.dataDir, 'state.json'), this.state);
    writeJson(join(this.dataDir, 'plans.json'), this.plans);
  }

  // ---- World 契约 ----

  /** 前缀必须稳定：这里只回常量，不塞时间/计数，否则每次变动都会让整段缓存失效。 */
  envPromptVars(): Record<string, string> {
    return {};
  }

  tools(): ToolDef[] {
    return TOOL_SPECS.map((spec) => ({
      ...spec,
      handler: async (args: Record<string, unknown>) => this.dispatch(spec.name, args ?? {}),
    }));
  }

  webUi(): WorldWebUiDecl {
    const cfg = this.cfg();
    const stats = this.store.stats();
    const count = this.countToday();
    const dayAgo = Date.now() - 86_400_000;
    const fresh = this.store
      .active()
      .filter((c) => {
        const at = Date.parse(c.createdAt);
        return Number.isFinite(at) && at >= dayAgo;
      }).length;
    return {
      label: '记忆核心',
      lamps: [
        {
          label: '记忆',
          state: cfg.memoryEnabled ? 'online' : 'offline',
          hint: cfg.memoryEnabled
            ? `${stats.total} 条在用的${stats.retired ? ` · ${stats.retired} 条已退休` : ''}`
            : '已关闭',
        },
        {
          label: '主动开口',
          state: cfg.proactiveEnabled ? 'online' : 'offline',
          hint: cfg.proactiveEnabled ? this.dueHint() : '已关闭',
        },
        {
          label: '对话原文',
          state: cfg.captureTurns ? 'online' : 'offline',
          hint: cfg.captureTurns
            ? `${this.raw.size} 行，近 ${cfg.rawRetentionDays} 天${
                this.raw.stats().days ? ` · 归档 ${this.raw.stats().days} 天` : ''
              }`
            : '已关闭',
        },
      ],
      badges: [
        { label: '记忆', value: stats.total },
        // 「为什么没有新记忆」是最高频的疑问，所以把 24 小时写入量放到第一屏
        {
          label: '24 小时新写入',
          value: fresh,
          tone: fresh > 0 ? 'on' : 'off',
        },
        { label: '今日主动', value: `${count}/${cfg.proactiveDailyCap || '∞'}` },
        { label: '精力', value: Math.round(this.state.energy), tone: this.state.energy < 35 ? 'off' : 'on' },
      ],
      promptDocs: [
        {
          key: 'worlds.memory-core.envPrompt',
          title: '记忆核心 · 环境提示词',
          description: '进 system 前缀的那一段，没有占位符：改这里不会影响其他插件，但会让前缀重算一次。',
          path: ENV_PROMPT_FILE,
          role: 'envPrompt',
        },
      ],
      config: [MEMORY_CORE_CONFIG_GROUP],
      links: this.siteOrigin
        ? [{ label: '打开记忆核心', href: `${this.siteOrigin}/next?view=galaxy&atlas=story`, inheritTheme: true }]
        : [],
      storage: [
        {
          key: 'memory-core-data',
          label: '卡片 / 对话原文 / 状态 / 日程',
          kind: 'disk',
          location: this.dataDir,
          danger: true,
          note: '清空后卡片、对话原文、状态与日程都不在了（导入过就会重新导入旧记忆）。',
          stat: () => `卡片 ${stats.total} 条 · 对话原文 ${this.raw.size} 行 · 日程 ${this.plans.length} 项`,
          clear: () => {
            this.store.reset();
            this.raw.reset();
            this.plans = [];
            this.state = createInitialState(new Date(), this.tz(), this.cfg());
            this.save(true);
            return '已清空。';
          },
        },
      ],
    };
  }

  async start(host: WorldHost): Promise<void> {
    this.primeSince = Date.now();
    this.host = host;
    this.stopped = false;
    ensureDir(this.dataDir);
    this.importOnce();
    // 归档里可能还留着老格式的明文账号，抹一次就够（热数据在 load 时已经抹了）
    if (!this.state.senderScrubbedAt) {
      const scrubbed = this.raw.scrubArchiveSenders();
      this.state.senderScrubbedAt = new Date().toISOString();
      this.save(true);
      if (scrubbed) {
        try {
          host.log?.info?.(`[memory-core] 归档里 ${scrubbed} 条来源已脱敏`);
        } catch {
          // 日志失败不影响挂载
        }
      }
    }
    try {
      host.log?.info?.('[memory-core] 启动', {
        dataDir: this.dataDir,
        cards: this.store.stats().total,
        raw: this.raw.size,
      });
    } catch {
      // 日志失败不影响挂载
    }
    await this.tick(true);
    this.timer = setInterval(() => {
      void this.tick(false);
    }, TICK_MS);
    this.timer.unref?.();
    this.save(true);
    await this.startSite();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clues = [];
    this.primeSession = '';
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.save(true);
    this.store.save(true);
    await this.site?.stop();
    this.site = null;
    this.siteOrigin = null;
    this.host = null;
  }

  // ---- 记忆地图站点 ----

  private async startSite(): Promise<void> {
    if (!this.cfg().siteEnabled) return;
    try {
      this.site = new MemorySite(this.siteHooks(), WEB_DIR, Number(this.cfg().sitePort) || 7801);
      this.siteOrigin = await this.site.start();
      if (this.siteOrigin) {
        try {
          this.host?.log?.info?.('[memory-core] 记忆地图已启动', { origin: this.siteOrigin });
        } catch {
          // 日志失败不影响挂载
        }
      }
    } catch (error) {
      this.site = null;
      try {
        this.host?.log?.warn?.('[memory-core] 记忆地图启动失败', String(error));
      } catch {
        // ignore
      }
    }
  }

  private docs(): ReturnType<typeof loadDocs> {
    const cfg = this.cfg();
    if (!cfg.workspaceScanEnabled) return [];
    return loadDocs({
      dirs: cfg.workspaceDirs,
      exts: cfg.workspaceExts,
      maxFiles: Number(cfg.workspaceMaxFiles) || 300,
      maxFileKB: Number(cfg.workspaceMaxFileKB) || 256,
      botDir: this.ctx.botDir,
    });
  }

  private snapshot(): Snapshot {
    const all = this.store.all();
    const cards = this.store.active();
    const now = Date.now();
    const day = (ts: string) => formatLocal(ts, this.tz()).slice(0, 10);
    const today = formatLocal(new Date(now), this.tz()).slice(0, 10);
    const byKind: Record<string, number> = {};
    const tagCount = new Map<string, number>();
    const dayCount = new Map<string, number>();
    let weightSum = 0;
    for (const card of cards) {
      byKind[card.kind] = (byKind[card.kind] || 0) + 1;
      weightSum += card.weight;
      for (const tag of card.tags) tagCount.set(tag, (tagCount.get(tag) || 0) + 1);
      const d = day(card.createdAt);
      dayCount.set(d, (dayCount.get(d) || 0) + 1);
    }
    const byDay: Array<{ day: string; n: number }> = [];
    for (let i = 13; i >= 0; i -= 1) {
      const d = formatLocal(new Date(now - i * 86_400_000), this.tz()).slice(0, 10);
      byDay.push({ day: d, n: dayCount.get(d) || 0 });
    }
    const open = cards.filter((c) => c.kind === 'promise' && !c.done);
    const docs = this.docs();
    const cfg = this.cfg();
    const origin = this.site?.origin ?? this.siteOrigin ?? '';
    return {
      now: new Date().toISOString(),
      cards: all,
      turns: this.raw.all(),
      plans: this.plans,
      state: this.state,
      proactive: {
        enabled: Boolean(cfg.proactiveEnabled),
        count: this.countToday(),
        cap: Number(cfg.proactiveDailyCap) || 0,
        dueAt: this.state.proactiveDueAt ?? null,
        lastTalkAt: this.state.lastTalkAt ?? null,
      },
      stats: {
        total: cards.length,
        retired: all.length - cards.length,
        byKind,
        openPromises: open.length,
        overdue: open.filter((c) => c.dueAt && Date.parse(c.dueAt) <= now).length,
        todayNew: dayCount.get(today) || 0,
        weekNew: byDay.slice(7).reduce((sum, x) => sum + x.n, 0),
        avgWeight: cards.length ? weightSum / cards.length : 0,
        tags: [...tagCount.entries()].sort((a, b) => b[1] - a[1]).map(([tag, n]) => ({ tag, n })).slice(0, 40),
        byDay,
        scopes: this.store.scopes(),
      },
      docs: { enabled: Boolean(cfg.workspaceScanEnabled), count: docs.length, dirs: cfg.workspaceScanEnabled ? expandDirs(cfg.workspaceDirs, this.ctx.botDir) : [] },
      archive: { ...this.raw.stats(), retention: Math.max(0, Number(cfg.rawArchiveDays) || 0) },
      site: { port: origin ? Number(new URL(origin).port) : 0, origin },
    };
  }

  private siteHooks(): SiteHooks {
    return {
      snapshot: () => this.snapshot(),
      docs: () => this.docs(),
      docRoots: () => expandDirs(this.cfg().workspaceDirs, this.ctx.botDir),
      createCard: (input: Record<string, unknown>) => {
        const kind = String(input.kind ?? 'note') as CardKind;
        if (!CARD_KINDS.includes(kind)) throw new Error('kind 只能是 fact / self / episode / promise / note');
        const text = String(input.text ?? '').replace(/\s+/g, ' ').trim();
        if (!text) throw new Error('内容不能为空');
        const dueAt = input.dueAt ? String(input.dueAt).replace(' ', 'T') : undefined;
        const res = this.store.add({
          kind,
          text,
          weight: num(input.weight, 0.5, 0, 1),
          tags: Array.isArray(input.tags) ? (input.tags as unknown[]).map((t) => String(t)) : [],
          dueAt,
          source: 'map',
          origin: 'map',
        });
        return res.card;
      },
      updateCard: (id: string, patch: Record<string, unknown>) => {
        const current = this.store.find(id);
        if (!current) return undefined;
        const next: Record<string, unknown> = {};
        const text = typeof patch.text === 'string' ? patch.text.replace(/\s+/g, ' ').trim().slice(0, 500) : '';
        if (patch.kind !== undefined) {
          const kind = String(patch.kind) as CardKind;
          if (!CARD_KINDS.includes(kind)) throw new Error('kind 不合法');
          next.kind = kind;
        }
        if (patch.weight !== undefined) next.weight = num(patch.weight, 0.5, 0, 1);
        if (typeof patch.keepLongTerm === 'boolean') next.keepLongTerm = patch.keepLongTerm;
        if (Array.isArray(patch.tags)) {
          next.tags = (patch.tags as unknown[]).map((t) => String(t).slice(0, 20)).filter(Boolean).slice(0, 8);
        }
        if (patch.dueAt !== undefined) next.dueAt = patch.dueAt ? String(patch.dueAt).replace(' ', 'T') : undefined;
        if (patch.done !== undefined) next.done = Boolean(patch.done);
        if (patch.scope !== undefined) next.scope = String(patch.scope).slice(0, 24) || 'main';
        // 内容变了不覆盖：追加一版，旧的标退休并指向新版，可回滚
        if (text && text !== current.text) {
          const fresh = this.store.revise(id, text, 'edit');
          if (!fresh) return undefined;
          return Object.keys(next).length ? this.store.update(fresh.id, next) : fresh;
        }
        return this.store.update(id, next);
      },
      deleteCard: (id: string) => this.store.retire(id, 'manual') !== undefined,
      retireCard: (id: string) => this.store.retire(id, 'manual') !== undefined,
      restoreCard: (id: string) => this.store.restore(id) !== undefined,
      lineage: (id: string) => this.store.lineage(id),
      maintenance: () => ({
        dupes: this.store.duplicates().map((g) => ({ score: g.score, ids: g.cards.map((c) => c.id) })),
        stale: this.store.stale().map((c) => c.id),
        junk: this.store.junk().map((c) => c.id),
        retired: this.store.retired().map((c) => c.id),
        promises: {
          noDue: this.store.promisesWithoutDue().map((c) => c.id),
          overdue: this.store
            .active()
            .filter((c) => c.kind === 'promise' && !c.done && c.dueAt && Date.parse(c.dueAt) <= Date.now())
            .map((c) => c.id),
        },
      }),
      health: () => this.healthReport(),
      importData: (payload: Record<string, unknown>) => this.importBackup(payload),
      archiveSearch: (q: string, days: number, limit: number) => {
        const query = String(q ?? '').trim();
        if (!query) return [];
        const span = Math.min(3650, Math.max(1, Number(days) || 90));
        const cap = Math.min(50, Math.max(1, Number(limit) || 40));
        return rankRaw(this.raw.readArchive(span, 20000), query, cap);
      },
      deleteTurn: (cursor: number) => this.raw.remove(cursor),
      sourceContext: (id) => {
        const source = this.store.find(id)?.src;
        return source ? this.raw.sourceContext(source) : [];
      },
      fishPage: (before) => {
        const hidden = new Set(readJson<number[]>(join(this.dataDir, 'hidden-fish.json'), []));
        const events = this.host?.store?.range({ source: 'desktop-pet', senderKey: 'desktop-pet.self', limit: 200, ...(before === undefined ? {} : { toCursor: before - 1 }) }) ?? [];
        const rows = events.flatMap(event => {
          if (event.type !== 'desktop-pet.self' || event.meta?.kind !== 'say' || !Array.isArray(event.meta.beats) || hidden.has(event.cursor)) return [];
          const text = event.meta.beats.map(beat => typeof beat?.text === 'string' ? beat.text : '').filter(Boolean).join('\n').trim();
          return text ? [{ cursor: event.cursor, ts: event.ts, text }] : [];
        });
        return { rows, before: events.length === 200 ? events[0].cursor : null };
      },
      removeTurns: (owner, fish) => {
        if (fish.length) {
          const file = join(this.dataDir, 'hidden-fish.json');
          if (!writeAtomic(file, JSON.stringify([...new Set([...readJson<number[]>(file, []), ...fish])]))) throw new Error('未能保存隐藏记录');
        }
        return { removed: this.raw.removeMany(owner), hidden: fish.length };
      },
      mergeCards: (keepId: string, dropIds: string[]) => this.store.merge(keepId, dropIds),
      purgeCards: (ids: string[]) => this.store.purge(ids),
      chillPreview: () => {
        const now = Date.now();
        return this.store.chillEligible(this.chillDays(), now).map((card) => {
          const last = lastMemoryTouch(card);
          return {
            id: card.id, text: card.text, kind: card.kind, weight: card.weight, stamp: reviewStamp(card),
            lastActivityAt: new Date(last).toISOString(), idleDays: Math.floor((now - last) / 86_400_000),
          };
        });
      },
      assessChill: (refs) => this.review.assess(refs),
      applyChillReview: (id, selected) => this.review.apply(id, selected),
      keepSuggestions: () => this.keepSuggestions(),
      chillCards: (ids: string[]) => {
        if (!ids.length) return 0;
        const selected = new Set(ids);
        return this.store.chill(this.store.chillEligible(this.chillDays()).filter((card) => selected.has(card.id)).map((card) => card.id));
      },
      warmCards: (ids: string[]) => this.store.warm(ids.length ? ids : this.store.cold().map((c) => c.id)),
      patchState: (input: Record<string, unknown>) => {
        if (input.energy !== undefined) this.state.energy = num(input.energy, this.state.energy, 0, 100);
        if (input.mood !== undefined) this.state.mood = num(input.mood, this.state.mood, 0, 100);
        if (typeof input.activity === 'string' && input.activity.trim()) this.state.activity = clip(input.activity, 40);
        if (typeof input.location === 'string') this.state.location = clip(input.location, 40);
        if (input.sleeping !== undefined) {
          this.state.sleeping = input.sleeping === true;
          if (this.state.sleeping) this.state.activity = '睡觉';
        }
        this.state.updatedAt = new Date().toISOString();
        this.save(true);
        return this.state;
      },
      planAction: (input: Record<string, unknown>) => {
        this.handlePlan({ action: input.action, items: input.items, id: input.id, time: input.time, title: input.title, place: input.place });
        return { plans: this.plans };
      },
      exportAll: (fmt: string) => this.exportAll(fmt),
    };
  }

  private exportAll(fmt: string): { body: string; mime: string; filename: string } {
    const stamp = formatLocal(new Date(), this.tz()).replace(/[: ]/g, '-').slice(0, 16);
    const live = [...this.store.active()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const cards = [...this.store.all()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    if (fmt === 'md') {
      const title: Record<string, string> = {
        fact: '关于你',
        self: '关于我',
        episode: '一起经历过',
        promise: '答应过的事',
        note: '临时记下的',
      };
      const retired = this.store.stats().retired;
      const lines = [`# 记忆核心 · ${live.length} 条${retired ? `（另有 ${retired} 条已退休）` : ''}`, ''];
      for (const kind of CARD_KINDS) {
        const group = live.filter((c) => c.kind === kind);
        if (!group.length) continue;
        lines.push(`## ${title[kind]}（${group.length}）`, '');
        for (const card of group) {
          const when = formatLocal(card.createdAt, this.tz()).slice(0, 10);
          const meta = [`${when}`, `权重 ${card.weight.toFixed(2)}`, card.basis && `依据 ${card.basis}`, card.tags.length ? card.tags.map((t) => `#${t}`).join(' ') : '']
            .filter(Boolean)
            .join(' · ');
          const due = card.dueAt ? `（${card.done ? '已完成' : '未完成'} · 截止 ${formatLocal(card.dueAt, this.tz())}）` : '';
          lines.push(`- ${card.text}${due}`, `  <sub>${meta}</sub>`);
        }
        lines.push('');
      }
      return { body: lines.join('\n'), mime: 'text/markdown', filename: `memory-core-${stamp}.md` };
    }
    return {
      body: JSON.stringify(
        {
          exportedAt: new Date().toISOString(),
          cards,
          turns: this.raw.all(),
          plans: this.plans,
          state: this.state,
        },
        null,
        2,
      ),
      mime: 'application/json',
      filename: `memory-core-${stamp}.json`,
    };
  }

  /** 一轮结束：对方刚说过话才把下一次主动往后推，否则内部 turn 会把 dueAt 一路推没。 */
  /** 健康面板：只报事实，不猜。给的是「现在库长什么样」，不是评分。 */
  private healthReport(): HealthReport {
    const now = Date.now();
    const all = this.store.all();
    const live = this.store.active();
    const day = (ts: string) => formatLocal(ts, this.tz()).slice(0, 10);
    // 被用过 = 工具召回 + 每轮预激活。只算前者会把「系统主动想起过」的卡误判成死卡
    const touched = (c: { uses?: number; primedCount?: number }) => (c.uses || 0) + (c.primedCount || 0);
    const dead = live.filter((c) => !c.keepLongTerm && touched(c) === 0 && now - Date.parse(c.createdAt) > 7 * 86_400_000);
    const count = new Map<string, number>();
    for (const c of live) {
      const d = day(c.createdAt);
      count.set(d, (count.get(d) || 0) + 1);
    }
    const perDay: Array<{ day: string; n: number }> = [];
    for (let i = 13; i >= 0; i -= 1) {
      const d = formatLocal(new Date(now - i * 86_400_000), this.tz()).slice(0, 10);
      perDay.push({ day: d, n: count.get(d) || 0 });
    }
    // 近 7 天按类型分开数：total 看不出「记的全是流水账」
    const weekAgo = now - 7 * 86_400_000;
    const byKind: Record<string, number> = {};
    for (const c of live) {
      if ((Date.parse(c.createdAt) || 0) < weekAgo) continue;
      byKind[c.kind] = (byKind[c.kind] || 0) + 1;
    }
    const open = live.filter((c) => c.kind === 'promise' && !c.done);
    const rawStats = this.raw.stats();
    return {
      generatedAt: new Date().toISOString(),
      cards: { total: all.length, active: live.length, retired: all.length - live.length, dead: dead.length },
      recall: {
        calls: live.reduce((n, c) => n + (c.uses || 0), 0),
        cardsTouched: live.filter((c) => touched(c) > 0).length,
        primed: live.reduce((n, c) => n + (c.primedCount || 0), 0),
      },
      perDay,
      recent: { days: 7, byKind },
      promises: {
        open: open.length,
        overdue: open.filter((c) => c.dueAt && Date.parse(c.dueAt) <= now).length,
        noDue: open.filter((c) => !c.dueAt).length,
        repeating: this.promiseRepeat(),
        repeatMin: Math.max(1, Number(this.cfg().remindRepeatMin) || 180),
        dueList: open
          .filter((c) => c.dueAt && Date.parse(c.dueAt) <= now)
          .sort((a, b) => Date.parse(a.dueAt ?? '') - Date.parse(b.dueAt ?? ''))
          .slice(0, 5)
          .map((c) => ({
            id: c.id.slice(0, 8),
            text: clip(c.text, 60),
            dueAt: c.dueAt ?? '',
            lateMin: Math.max(0, Math.round((now - Date.parse(c.dueAt ?? '')) / 60_000)),
            remindCount: Number(c.remindCount) || 0,
          })),
      },
      raw: { lines: this.raw.size, archivedDays: rawStats.days, archivedLines: this.raw.archiveLines() },
      backup: this.store.backupInfo(),
      chill: {
        cold: this.store.cold().length,
        eligible: this.store.chillEligible(this.chillDays(), now).length,
        afterDays: this.chillDays(),
        reviewLimit: str(this.cfg().reviewModel, 120) ? REVIEW_LIMIT : 0,
      },
      deadIds: dead.map((c) => c.id),
      coldIds: this.store.cold().map((c) => c.id),
    };
  }

  /**
   * 导入备份。只加不覆盖：已有的卡片按 id 或「同类型 + 同文本」跳过。
   * state 只接 rawWatermark 而且只往前推——水位倒回去会把已经录过的原文再录一遍。
   */
  private importBackup(payload: Record<string, unknown>): ImportReport {
    const warnings: string[] = [];
    const data = (payload.data && typeof payload.data === 'object' ? payload.data : payload) as Record<string, unknown>;
    if (!Array.isArray(data.cards)) warnings.push('没有 cards 字段，只导入了原文和日程。');
    const cards = this.store.importCards(Array.isArray(data.cards) ? data.cards : []);

    const turnsIn = Array.isArray(data.turns) ? data.turns : [];
    const entries: RawEntry[] = [];
    let badTurns = 0;
    for (const raw of turnsIn) {
      const t = (raw ?? {}) as Partial<RawEntry>;
      const cursor = Number(t.cursor);
      if (!Number.isFinite(cursor) || typeof t.text !== 'string' || !t.text.trim()) {
        badTurns += 1;
        continue;
      }
      entries.push({
        cursor,
        ts: typeof t.ts === 'string' && t.ts ? t.ts : new Date().toISOString(),
        sender: maskSender(String(t.sender ?? 'import')).slice(0, 40),
        text: t.text.slice(0, 200),
      });
    }
    const addedTurns = this.raw.add(entries);

    const plansIn = Array.isArray(data.plans) ? data.plans : [];
    let plansAdded = 0;
    let plansSkipped = 0;
    for (const raw of plansIn) {
      const p = (raw ?? {}) as Partial<PlanItem>;
      const title = typeof p.title === 'string' ? p.title.trim() : '';
      const time = typeof p.time === 'string' ? p.time.trim() : '';
      if (!title || !time) {
        plansSkipped += 1;
        continue;
      }
      if (this.plans.some((x) => x.time === time && x.title === title)) {
        plansSkipped += 1;
        continue;
      }
      this.plans.push({
        id: typeof p.id === 'string' && p.id ? p.id : randomUUID(),
        time,
        title,
        place: typeof p.place === 'string' ? p.place : undefined,
        done: p.done === true,
      });
      plansAdded += 1;
    }
    if (plansAdded) this.save(true);

    let watermark = Number(this.state.rawWatermark ?? 0) || 0;
    const st = data.state as Partial<CoreState> | undefined;
    const incoming = Number(st?.rawWatermark);
    if (Number.isFinite(incoming) && incoming > watermark) {
      watermark = incoming;
      this.state.rawWatermark = watermark;
      this.save(true);
    }
    if (badTurns) warnings.push(`${badTurns} 行原文格式不对，已跳过。`);
    if (turnsIn.length && addedTurns === 0) warnings.push('原文都是已有的，没有新增。');
    return {
      cards,
      turns: { added: addedTurns, skipped: turnsIn.length - addedTurns },
      plans: { added: plansAdded, skipped: plansSkipped },
      state: { watermark },
      warnings,
    };
  }

  onRunPhase(phase: RunPhase): void {
    this.runPhase = phase.state;
  }

  onEventsSettled(events: readonly EventEnvelope[], outcome: 'delivered' | 'discarded'): void {
    for (const event of events) {
      if (event.type !== 'mcore.wake' || typeof event.meta?.followUpCursor !== 'number') continue;
      this.host?.log?.info?.(outcome === 'delivered' ? '[memory-core] 接话已进入主会话' : '[memory-core] 接话已被丢弃', { cursor: event.meta.followUpCursor });
    }
  }

  onTurnEnded(context?: IncompleteTurnContext): void {
    const now = new Date();
    this.lastUserProbe = 0;
    const lastUser = this.probeLastUser(now.getTime());
    if (!lastUser || now.getTime() - lastUser > 10 * 60_000) return;
    this.state.lastTalkAt = now.toISOString();
    this.state.proactiveDueAt = this.nextDue(now).toISOString();
    this.recordDesktopTurn(now, context);
    this.save(true);
    // 回合结束时就把下一轮要用的记忆推上去：心跳 60 秒一次，短对话根本等不到它
    void this.maybePreactivate(now).catch(() => {
      // 推送失败不影响这一轮
    });
    // 夜里备好的整理材料，趁这次开口交付
    void this.deliverNightly().catch(() => {
      // 同上
    });
  }

  private recordDesktopTurn(now: Date, context?: IncompleteTurnContext): void {
    const turn = this.lastTurn;
    if (!turn?.sender.startsWith('desktop-pet.') || !Number.isSafeInteger(turn.cursor) || turn.cursor < 0) return;
    if (turn.cursor <= (this.state.lastDesktopTurnCursor ?? -1)) return;
    if (context?.kind === 'response-incomplete') {
      this.state.lastDesktopTurnCursor = turn.cursor;
      this.state.chatFollowUp = undefined;
      this.host?.log?.info?.('[memory-core] 桌宠回合文字生成截断', { reason: context.incompleteReason });
      return;
    }
    const replies = this.host?.store?.range({ source: 'desktop-pet', senderKey: 'desktop-pet.self', fromCursor: turn.cursor + 1, limit: 6 }) ?? [];
    const reply = replies.findLast((event) => event.cursor > turn.cursor && event.type === 'desktop-pet.self' && event.meta?.kind === 'say' && event.text?.trim());
    if (!reply) return;

    this.state.lastDesktopTurnCursor = turn.cursor;
    const owner = turn.spoken;
    if (applyConversationMood(this.state, owner)) {
      this.state.updatedAt = now.toISOString();
      const pace = this.state.energy < 35 ? '语气放慢一点，有合适的机会再聊。' : '按眼前的话题自然回应。';
      const text = `（这轮聊天之后，你现在的心情${moodLabel(this.state.mood)}，精力 ${Math.round(this.state.energy)}。${pace}不必报数，也不用主动解释状态。）`;
      void this.push('mcore.context', text, 'piggyback', ['snapshot']);
    }

    const answer = clip(reply.text ?? '', 120);
    const leftOpen = /还没说完|还没讲完|说到一半|下次接着聊|还有一件事没说/.test(owner)
      || /(?:还没(?:说|讲)|(?:接着|再)(?:讲讲|聊聊|说说)|(?:愿意|想|要不要)(?:跟我)?(?:讲讲|聊聊|说说)|(?:后来|接下来|然后)(?:呢|怎么了)[？?])/.test(answer);
    this.state.chatFollowUp = owner && leftOpen && !ownerNeedsSpace(owner) && !ownerNeedsSpace(answer) && !this.skipFollowUp(now)
      ? { cursor: turn.cursor, userAt: new Date(turn.at).toISOString(), endedAt: now.toISOString(), topic: scrubQuote(owner) }
      : undefined;
  }

  // ---- 工具实现 ----

  private async dispatch(name: string, args: Record<string, unknown>): Promise<string> {
    try {
      if (name === 'mcore_write') return this.handleWrite(args);
      if (name === 'mcore_update') return this.handleUpdate(args);
      if (name === 'mcore_recall') return this.handleRecall(args);
      if (name === 'mcore_state') return this.handleState(args);
      if (name === 'mcore_plan') return this.handlePlan(args);
      return `未知工具：${name}`;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      try {
        this.host?.log?.warn?.('[memory-core] 工具失败', { tool: name, error: msg });
      } catch {
        // ignore
      }
      return `执行失败：${msg}`;
    }
  }

  private handleUpdate(args: Record<string, unknown>): string {
    if (!this.cfg().memoryEnabled) return '记忆已关闭（设置页里可以打开）。';
    const id = str(args.id, 60).trim();
    if (!id) return 'id 不能为空（传行首 8 位就够）。';
    const card = this.findCard(id);
    if (!card) return `找不到这条记忆：${id}`;
    if (card.status === 'retired') return '这条已经退休（或被新卡替代）了，改它不会生效；要恢复请先在界面上恢复。';

    const has = (k: string) => Object.prototype.hasOwnProperty.call(args, k);
    if (args.basis !== undefined && !isCardBasis(args.basis)) return 'basis 只能是 said / inferred。';
    const text = has('text') ? str(args.text, 500).trim() : undefined;
    const kindRaw = has('kind') ? String(args.kind ?? '') : '';
    if (kindRaw && !CARD_KINDS.includes(kindRaw as CardKind)) {
      return 'kind 只能是 fact / self / episode / promise / note。';
    }
    const kind = (kindRaw || card.kind) as CardKind;
    const weight = has('weight') ? num(args.weight, card.weight, 0, 1) : card.weight;
    const tags = has('tags')
      ? (Array.isArray(args.tags) ? (args.tags as unknown[]).map((t) => String(t).slice(0, 20)).filter(Boolean).slice(0, 8) : [])
      : card.tags;
    const dueProvided = has('dueAt');
    const dueRaw = dueProvided ? str(args.dueAt, 40).trim() : '';
    const undated = /^(none|null|无|没有|无截止)$/i.test(dueRaw);
    const dueAt = dueProvided ? (undated || !dueRaw ? undefined : dueRaw.replace(' ', 'T')) : card.dueAt;
    if (kind === 'promise' && !dueAt) {
      return '承诺要有截止时间。不知道具体时间就问一句；确实没有就传 dueAt:"none"。';
    }
    const doneProvided = typeof args.done === 'boolean';
    const done = doneProvided ? Boolean(args.done) : card.done;
    const keepLongTerm = typeof args.keepLongTerm === 'boolean' ? args.keepLongTerm : undefined;
    const sourceQuote = typeof args.sourceQuote === 'string' ? args.sourceQuote.replace(/\s+/g, ' ').trim() : '';
    const candidate = sourceQuote.length >= 6 ? this.recentSource(sourceQuote) : undefined;
    const src = candidate && Date.parse(candidate.ts) >= Date.parse(card.createdAt)
      && !(candidate.cursor === card.src?.cursor && candidate.ts === card.src?.ts) ? candidate : undefined;
    // 改正文等于换了说法：没新核实过的原话，就别顶着旧卡「明说」的身份
    const rewritten = args.basis ?? (src ? 'said' : 'inferred');
    const basis = args.basis ?? (src && card.basis === 'inferred' ? 'said' : card.basis);

    // 正文变了：写新卡接替，旧卡留档（不抹掉「当时是怎么记的」）
    if (text && text !== card.text) {
      const res = this.store.add({
        kind,
        text,
        basis: rewritten,
        weight,
        tags: [...tags],
        dueAt,
        source: 'tool',
        origin: 'tool',
        keepLongTerm,
        ...(src ? { src } : {}),
      });
      if (res.card.id !== card.id) {
        if (card.kind === 'promise') this.store.close(card.id);
        if (res.merged && src) this.store.update(res.card.id, { src });
      }
      if (res.card.id === card.id && keepLongTerm === false) this.store.update(card.id, { keepLongTerm: false });
      this.store.supersede(card.id, res.card, keepLongTerm !== false);
      try {
        this.host?.log?.info?.('[memory-core] 改口', { from: card.id.slice(0, 8), to: res.card.id.slice(0, 8) });
      } catch {
        // ignore
      }
      return `已改口：${card.id.slice(0, 8)} → ${res.card.id.slice(0, 8)}。旧的那条留在库里可回溯。${!res.card.src ? '新版没有可核对的原话。' : ''}`;
    }

    const patch: Partial<typeof card> = {};
    if (basis !== card.basis) patch.basis = basis;
    if (src && card.basis === 'inferred') patch.src = src;
    if (kind !== card.kind) patch.kind = kind;
    if (weight !== card.weight) patch.weight = weight;
    if (has('tags')) patch.tags = [...tags];
    if (dueProvided) patch.dueAt = dueAt;
    if (doneProvided) patch.done = done;
    if (keepLongTerm !== undefined) patch.keepLongTerm = keepLongTerm;
    // 截止时间或完成状态变了：提醒重新计数，别拿旧的「已提醒 6 次」把它压死
    if (dueProvided || doneProvided) {
      patch.remindedAt = undefined;
      patch.remindCount = 0;
    }
    if (!Object.keys(patch).length) return '没有要改的字段（正文相同、元数据也没变）。';
    this.store.update(card.id, patch);
    try {
      this.host?.log?.info?.('[memory-core] 改', { id: card.id.slice(0, 8), fields: Object.keys(patch) });
    } catch {
      // ignore
    }
    return `已改：${card.id.slice(0, 8)}…（${Object.keys(patch).filter((k) => k !== 'remindedAt' && k !== 'remindCount').join('、') || '提醒状态'}）`;
  }

  private handleWrite(args: Record<string, unknown>): string {
    if (!this.cfg().memoryEnabled) return '记忆已关闭（设置页里可以打开）。';
    if (args.basis !== undefined && !isCardBasis(args.basis)) return 'basis 只能是 said / inferred。';
    const kind = String(args.kind ?? '') as CardKind;
    if (!CARD_KINDS.includes(kind)) return 'kind 只能是 fact / self / episode / promise / note。';
    const text = str(args.text, 500);
    if (!text) return 'text 不能为空。';
    const dueAtRaw = str(args.dueAt, 40).trim();
    // 没有时间的承诺等于永远不提醒；但也不能逼模型编一个时间。
    // 所以给一条明确出口：确实没有截止时间就写 none，当成「无截止」存下来，体检页可以补。
    const undated = /^(none|null|无|没有|无截止)$/i.test(dueAtRaw);
    if (kind === 'promise' && !dueAtRaw) {
      return '承诺必须带 dueAt（ISO 时间，例如 2026-11-06T07:20）。不知道具体时间就问对方一句；确实没有截止时间就写 dueAt:"none"。';
    }
    const dueAt = undated ? undefined : dueAtRaw.replace(' ', 'T');
    const src = this.recentSource();
    const res = this.store.add({
      kind,
      text,
      basis: args.basis ?? 'inferred',
      weight: num(args.weight, 0.5, 0, 1),
      tags: Array.isArray(args.tags) ? (args.tags as unknown[]).map((t) => String(t)) : [],
      dueAt,
      source: 'tool',
      origin: 'tool',
      keepLongTerm: args.keepLongTerm === true,
      ...(src ? { src } : {}),
    });
    let extra = '';
    const closes = str(args.closes, 60);
    if (closes) {
      const target = this.findCard(closes);
      if (target && target.id !== res.card.id) {
        // 旧的那条不再参与检索，但留在库里可回溯（血缘挂在「新卡接替了谁」上）
        if (target.kind === 'promise') this.store.close(target.id);
        this.store.supersede(target.id, res.card);
        extra = '，被它替代的那条已经收起来';
      } else {
        extra = '，但要关的记录没找到';
      }
    }
    // 同一话题堆了太多条时提醒一句。文本相似度靠不住——「每天发一条小黑盒」
    // 换个说法 Jaccard 就掉到 0.2，所以改用「实词是不是反复出现在别的卡里」来判。
    let pile = '';
    if (kind === 'episode' && !res.merged) {
      const top = this.topicPile(text);
      if (top) {
        pile = `\n（提醒：「${top.word}」这个话题已经有 ${top.count} 条了。同一次事别再记一遍——真要合并就写一条新的、用 closes 把旧的收起来；如果它其实是条长期规矩，写成 fact。）`;
      }
    }
    try {
      this.host?.log?.info?.('[memory-core] 写入', {
        id: res.card.id.slice(0, 8),
        kind,
        chars: text.length,
        merged: res.merged,
        ...(closes ? { closes } : {}),
      });
    } catch {
      // 日志失败不影响写入
    }
    return `已记下（${kind}${res.merged ? '，与已有记录合并' : ''} · ${res.card.id.slice(0, 8)}）${extra}。共 ${this.store.stats().total} 条。${pile}`;
  }

  private recentSource(quote?: string): Card['src'] {
    const now = Date.now();
    if (quote) this.lastUserProbe = 0;
    this.probeLastUser(now);
    if (!this.lastTurn || now - this.lastTurn.at >= 30 * 60_000) return undefined;
    if (quote && (this.lastTurn.at > now || !Number.isSafeInteger(this.lastTurn.cursor) || this.lastTurn.cursor < 0
      || !this.lastTurn.spoken.replace(/\s+/g, ' ').includes(quote))) return undefined;
    return {
      cursor: this.lastTurn.cursor,
      ts: new Date(this.lastTurn.at).toISOString(),
      text: scrubQuote(quote ?? this.lastTurn.text) || undefined,
    };
  }

  /**
   * 这段话里某个实词在库里出现过几次（不含刚写进来的这条）。
   * 分词只有二元组，所以「小黑」这类会先扩成「小黑盒」再数——不然提示里出现半个词很蠢。
   */
  private topicPile(text: string, min = 4): { word: string; count: number } | null {
    const tokens = [...new Set(tokenize(text).filter(isContentToken))];
    if (!tokens.length) return null;
    const live = this.store.active();
    const countOf = (word: string) => live.reduce((n, c) => n + (c.text.includes(word) ? 1 : 0), 0) - 1;

    let best: { word: string; count: number } | null = null;
    for (const token of tokens) {
      const at = text.indexOf(token);
      const cands = new Set<string>([token]);
      if (at >= 0) {
        const right = at + token.length < text.length ? text[at + token.length] : '';
        const left = at > 0 ? text[at - 1] : '';
        if (right) cands.add(token + right);
        if (left) cands.add(left + token);
        if (left && right) cands.add(left + token + right);
      }
      let hit: { word: string; count: number } | null = null;
      for (const word of cands) {
        const count = countOf(word);
        if (count < min) continue;
        // 同样够格的，取最长的那个（「小黑盒」比「小黑」说得清楚）
        if (!hit || word.length > hit.word.length || (word.length === hit.word.length && count > hit.count)) {
          hit = { word, count };
        }
      }
      if (hit && (!best || hit.count > best.count)) best = hit;
    }
    return best;
  }

  private findCard(prefix: string): Card | undefined {
    if (!prefix) return undefined;
    return this.store.find(prefix) ?? this.store.all().find((c) => c.id.startsWith(prefix)) ?? undefined;
  }

  private missNote = { q: '', at: 0 };

  /** 搜不到时记一笔，之后按真实缺口补同义词，不靠拍脑袋。 */
  private logMiss(query: string, kind?: string): void {
    const q = query.trim().slice(0, 80);
    if (!q) return;
    if (this.missNote.q === q && Date.now() - this.missNote.at < 10 * 60_000) return;
    this.missNote = { q, at: Date.now() };
    try {
      appendFileSync(
        join(this.dataDir, 'misses.jsonl'),
        `${JSON.stringify({ ts: new Date().toISOString(), query: q, kind: kind ?? null })}\n`,
        'utf8',
      );
    } catch {
      // 记不上不影响召回
    }
  }

  private recallCards(cards: Card[]) {
    const file = join(this.dataDir, '..', 'self-awareness', 'growth-edits.json');
    const edits = readJson<unknown>(file, []);
    const byCard = new Map<string, { cardText: string; text: string }>();
    if (Array.isArray(edits)) {
      for (const edit of edits) {
        if (typeof edit?.cardId !== 'string' || !edit.cardId || typeof edit.cardText !== 'string'
          || typeof edit.text !== 'string' || !edit.text.trim() || edit.text.length > 300) continue;
        byCard.set(edit.cardId, edit);
      }
    }
    const corrected = new Set<string>();
    if (byCard.size) {
      cards = cards.map((card) => {
        const edit = byCard.get(card.id);
        if (!edit || card.status === 'retired' || card.text !== edit.cardText) return card;
        corrected.add(card.id);
        return { ...card, text: edit.text, src: undefined };
      });
    }
    // 成长档案独立更新，卡片库的版本号无法标识更正后的分词索引。
    return { cards, corrected, cacheKey: corrected.size ? undefined : String(this.store.revision) };
  }

  private handleRecall(args: Record<string, unknown>): string {
    if (!this.cfg().memoryEnabled) return '记忆已关闭（设置页里可以打开）。';
    const idArg = str(args.id, 60);
    if (idArg) return this.handleSource(idArg);
    const query = str(args.query, 200);
    const mode = String(args.mode ?? (query ? 'search' : 'recent'));
    const searching = mode === 'search';
    if (searching && !tokenize(query).length) return '搜索需要有效的关键词。';
    const limit = num(args.limit, Number(this.cfg().recallLimit) || 5, 1, 12);
    const maxChars = num(this.cfg().recallMaxChars, 600, 120, 2000);
    const tz = this.tz();
    const lines: string[] = [];
    const push = (line: string) => {
      if (lines.join('\n').length > maxChars) return false;
      lines.push(line);
      return true;
    };

    if (mode === 'open') {
      const open = this.recallCards(this.store.openPromises(limit)).cards;
      if (open.length) {
        lines.push('【没做完的承诺】');
        for (const c of open) {
          const due = c.dueAt ? ` 截止 ${formatLocal(c.dueAt, tz)}` : '';
          push(`· ${c.id.slice(0, 8)} ${recallText(c, 90)}${due}`);
        }
      }
      const today = this.plans.filter((p) => !p.done);
      if (today.length) {
        lines.push('【今天的安排】');
        for (const p of today) push(`· ${p.time} ${clip(p.title, 40)}${p.place ? `（${p.place}）` : ''}`);
      }
      return lines.length ? lines.join('\n') : '没有未完成的事。';
    }

    if (mode === 'voice') {
      return this.handleVoice(limit);
    }
    if (mode === 'archive') {
      if (!query) return '翻归档要带 query，给几个关键词。';
      const span = num(args.days, 30, 1, 3650);
      const hits = rankRaw(this.raw.readArchive(span), query, Math.max(1, Math.min(limit, 8)));
      if (!hits.length) return `归档里没找到「${clip(query, 20)}」。`;
      const out: string[] = ['【归档原文】'];
      for (const hit of hits) out.push(`· [${formatLocal(hit.ts, tz).slice(0, 10)}] ${clip(hit.text, 110)}`);
      return out.join('\n').slice(0, maxChars + 40);
    }

    const pool = this.recallCards(searching ? this.store.active() : this.store.recallable());
    const ranked = rankCardsScored(pool.cards, {
      query: searching ? query : undefined,
      kind: str(args.kind, 20) || undefined,
      days: num(args.days, 0, 0, 3650) || undefined,
      limit,
      useAging: this.cfg().recallUseAging !== false,
      synonyms: this.cfg().synonyms,
      cacheKey: pool.cacheKey,
    });
    const cards = ranked.map((x) => x.card);
    const strongIds = new Set(ranked.filter((x) => x.tier === 'strong').map((x) => x.card.id));

    if (searching) {
      const hits = rankRaw(this.raw.all(), query, Math.max(1, Math.min(3, limit)));
      const superseded = new Set(this.store.all().flatMap((card) => card.supersedes ?? []));
      const historicalSources = new Set(this.store.all().flatMap((card) => card.src
        && (pool.corrected.has(card.id) || (card.status === 'retired' && superseded.has(card.id)))
        ? [`${card.src.cursor}:${Date.parse(card.src.ts)}`] : []));
      for (const hit of hits) {
        const from = senderLabel(hit.sender);
        // 多个 qq-official 私聊对象共用一个标签，再带一段 openid 尾巴才分得开
        const peer = from === 'QQ官方私聊' ? (/[A-Za-z0-9]{4}$/.exec(String(hit.sender ?? ''))?.[0] ?? '') : '';
        const tag = from ? `·${from}${peer ? `·${peer}` : ''}` : '';
        const historical = historicalSources.has(`${hit.cursor}:${Date.parse(hit.ts)}`) ? '·旧版出处，仅供回看' : '';
        push(`· [对话 ${formatLocal(hit.ts, tz).slice(5)}${tag}${historical}] ${clip(hit.text, 90)}`);
      }
      if (this.cfg().workspaceScanEnabled && lines.join('\n').length < maxChars) {
        const docHits = searchDocs(this.docs(), query, 2);
        for (const hit of docHits) {
          push(`· [文件 ${clip(hit.file.rel, 40)}] ${clip(hit.snippet, 90)}`);
        }
      }
    }

    const withSrc = cards.filter((c) => c.src);
    if (withSrc.length) push('（↩ 是写它时最近的那句原话；卡片本身是改写的）');
    if (cards.some((c) => c.coldAt)) push('（❄ 是很久没被想起的旧记忆，仅供参考）');

    const hitMap = new Map(ranked.map((x) => [x.card.id, x.matched]));
    const cardLine = (card: (typeof cards)[number]) => {
      const tag = card.kind === 'fact' ? '' : `（${card.kind}）`;
      const when = card.src ? formatLocal(card.src.ts, tz).slice(5, 10) : '';
      const mark = when ? ` ↩${when}` : '';
      const cold = card.coldAt ? '❄' : '';
      // 解释一下为什么它被召回：模型能判断是字面对上，还是同义词补进来的
      const hit = searching ? hitMap.get(card.id) ?? [] : [];
      const why = hit.length ? ` 〔${hit.join('+')}〕` : '';
      // 行首这 8 位就是 id：改口/作废时要用它传给 mcore_write 的 closes
      const summary = pool.corrected.has(card.id) ? '〔成长档案更正〕' : card.summaryOf?.length ? '〔提炼〕' : '';
      return `· ${card.id.slice(0, 8)} ${cold}${formatLocal(card.createdAt, tz).slice(5)} ${summary}${recallText(card, 110)}${tag}${mark}${why}`;
    };

    // 漏检记录：本地留一份，用来补同义词表；同一条查询 10 分钟内只记一次
    if (searching && !strongIds.size) {
      this.logMiss(query, str(args.kind, 20) || undefined);
    }

    // 搜出来的分两档：真对得上的，和只是靠权重/新鲜度浮上来的。
    // 不分档的话，模型会把「有点像」当成「就是」，这也是它编故事的起点。
    const usedIds: string[] = [];
    if (searching && cards.length) {
      const strong = cards.filter((c) => strongIds.has(c.id));
      const weak = cards.filter((c) => !strongIds.has(c.id));
      if (strong.length) {
        push('【对得上】');
        for (const card of strong) if (push(cardLine(card))) usedIds.push(card.id);
        if (weak.length) {
          push('【可能沾边，别当准】');
          for (const card of weak) push(cardLine(card));
        }
      } else {
        // 一条都没真对上时，别拿五条沾边的充数：明说没有，最多给两条线索
        push('【没有对得上的，下面只是沾边】');
        for (const card of weak.slice(0, 2)) push(cardLine(card));
      }
    } else {
      for (const card of cards) if (push(cardLine(card)) && strongIds.has(card.id)) usedIds.push(card.id);
    }
    this.store.touch(usedIds);
    return lines.length ? lines.join('\n') : '没有找到相关的记忆。';
  }

  private handleState(args: Record<string, unknown>): string {
    const action = String(args.action ?? 'get');
    const now = new Date();
    if (action === 'rest') {
      this.state.sleeping = true;
      this.state.activity = '睡觉';
      this.state.energy = Math.min(100, this.state.energy + 4);
      this.state.proactiveDueAt = new Date(now.getTime() + 90 * 60_000).toISOString();
      this.save(true);
      return '去睡了，精力回来一点。';
    }
    if (action === 'update') {
      if (args.energy !== undefined) this.state.energy = num(args.energy, this.state.energy, 0, 100);
      if (args.mood !== undefined) this.state.mood = num(args.mood, this.state.mood, 0, 100);
      if (args.activity !== undefined) this.state.activity = str(args.activity, 40) || this.state.activity;
      if (args.location !== undefined) this.state.location = str(args.location, 40) || this.state.location;
      if (args.sleeping !== undefined) {
        this.state.sleeping = args.sleeping === true;
        if (this.state.sleeping) this.state.activity = '睡觉';
      }
      this.state.updatedAt = now.toISOString();
      this.save(true);
    }
    const stats = this.store.stats();
    const dueAt = this.state.proactiveDueAt ? formatLocal(this.state.proactiveDueAt, this.tz()).slice(11) : '未安排';
    const count = this.countToday();
    return [
      `精力 ${Math.round(this.state.energy)}/100，心情 ${moodLabel(this.state.mood)}，正在${this.state.activity}${this.state.location ? `，在${this.state.location}` : ''}。`,
      `下次主动约 ${dueAt}；今天已主动 ${count}/${this.cfg().proactiveDailyCap || '∞'} 次。`,
      `记忆 ${stats.total} 条，对话原文 ${this.raw.size} 行。`,
    ].join('\n');
  }

  /**
   * 听语气：把对方最近说的几句原话原样给出来。
   * 卡片记不住「口气」——那是样本，不是结论，所以这里直接给样本。
   */
  private handleVoice(limit: number): string {
    const re = this.senderRe(this.cfg());
    const all = this.raw.all();
    // 界面回执、菜单选择这类「不是人话」的句子，听不出语气还占位置
    const junk = /^(选了|点了|返回|打开|关闭|确认|取消|已)/;
    const natural = (t: string) => t.length >= 10 && t.length <= 60 && /[，。！？…]/.test(t) && !junk.test(t);
    const seen = new Set<string>();
    const pick = (test: (t: string) => boolean, bag: string[]) => {
      for (let i = all.length - 1; i >= 0 && bag.length < limit; i -= 1) {
        const e = all[i];
        if (!re.test(e.sender ?? '')) continue;
        const text = String(e.text ?? '').replace(/\s+/g, ' ').trim();
        if (text.length < 6 || text.length > 80 || seen.has(text) || !test(text)) continue;
        seen.add(text);
        bag.push(`· ${text}`);
      }
    };
    const out: string[] = [];
    // 先挑像人话的（有标点、长度适中），不够再用短的凑
    pick(natural, out);
    if (out.length < limit) pick((t) => t.length >= 6, out);
    if (!out.length) return '最近没有能听语气的原话（原文库可能是空的，或者都被过滤了）。';
    return `（这几句是对方最近说的原话，用来听语气。别复述、别总结，用你自己的话说：\n${out.join('\n')}）`;
  }

  /**
   * 看一条记忆的出处：卡片原文 + 写它时那句原话 + 前后文。
   * 卡片是改写的，只有这里能回到证据。
   */
  private handleSource(prefix: string): string {
    const tz = this.tz();
    const card = this.findCard(prefix);
    if (!card) return '没找到这条记忆（id 是召回结果里行首的 8 位）。';
    const out: string[] = [];
    const pool = this.recallCards([card]);
    const label = pool.corrected.size ? '成长档案更正' : '这条记忆';
    out.push(`【${label}】· ${card.id.slice(0, 8)} ${formatLocal(card.createdAt, tz).slice(5)} ${recallText(pool.cards[0], 160)}（${card.kind}${card.status === 'retired' ? '，已退休' : ''}）`);

    if (!card.src) {
      out.push('这条没有可核对的原话；不要把卡片内容当成对方亲口说过的话。');
    } else {
      if (pool.corrected.size) out.push('以下为更正前的出处，仅供回看。');
      const when = formatLocal(card.src.ts, tz);
      const sess = this.sessionIndexOf(card.src.ts, card.src.cursor);
      const head = `写它的时候：${when}${sess ? ` · 当天第 ${sess} 段对话` : ''}`;
      out.push(card.src.text ? `${head}\n原话：「${card.src.text}」` : `${head}\n（那句话没留下来，只记了时间）`);
      const around = this.rawAround(card.src.cursor, 2);
      if (around.length) {
        out.push('前后：');
        for (const e of around) {
          const mark = e.cursor === card.src.cursor ? '  ← 就是这句' : '';
          out.push(`· [${formatLocal(e.ts, tz).slice(5)}] ${clip(e.text, 80)}${mark}`);
        }
      } else {
        out.push('（这段原文不在最近几天里，用 mode=archive 搜那天的话）');
      }
    }
    if (card.supersedes?.length) out.push(`这条接替了：${card.supersedes.map((id) => id.slice(0, 8)).join(' ')}`);
    if (card.status === 'retired') {
      const current = this.store.active().find((entry) => entry.id === card.retiredBy || entry.supersedes?.includes(card.id));
      out.push(current ? `只供回看，当前版本：${current.id.slice(0, 8)}。` : '已退休，只供回看，不是当前事实。');
    }
    return out.join('\n');
  }

  /** 某条原文前后各 n 句（只在本机最近的热数据里找）。 */
  private rawAround(cursor: number, n: number) {
    if (!Number.isFinite(cursor) || cursor < 0) return [];
    const all = this.raw.all().slice().sort((a, b) => a.cursor - b.cursor);
    const at = all.findIndex((e) => e.cursor === cursor);
    if (at < 0) return [];
    return all.slice(Math.max(0, at - n), at + n + 1);
  }

  /** 当天第几段对话：间隔超过 30 分钟就算新的一段。 */
  private sessionIndexOf(ts: string, cursor: number): number {
    const tz = this.tz();
    const day = formatLocal(ts, tz).slice(0, 10);
    let idx = 0;
    let prev = 0;
    for (const e of this.raw.all().slice().sort((a, b) => a.cursor - b.cursor)) {
      if (formatLocal(e.ts, tz).slice(0, 10) !== day) continue;
      const t = Date.parse(e.ts);
      if (!prev || t - prev > 30 * 60_000) idx += 1;
      prev = t;
      if (e.cursor >= cursor) break;
    }
    return idx;
  }

  private handlePlan(args: Record<string, unknown>): string {
    const action = String(args.action ?? 'list');
    if (action === 'add') {
      // 参数是平的（time/title/place）；老调用方传 items 数组也认，一次最多 8 项
      const list: unknown[] = Array.isArray(args.items)
        ? args.items
        : args.time || args.title
          ? [{ time: args.time, title: args.title, place: args.place }]
          : [];
      let added = 0;
      for (const raw of list.slice(0, 8)) {
        const item = raw as Record<string, unknown>;
        const time = str(item.time, 5);
        const title = str(item.title, 40);
        if (!time || !title || hmToMinutes(time) === null) continue;
        this.plans.push({ id: randomUUID(), time, title, place: str(item.place, 30) || undefined });
        added += 1;
      }
      this.plans.sort((a, b) => (hmToMinutes(a.time) ?? 0) - (hmToMinutes(b.time) ?? 0));
      this.save(true);
      return added ? `加了 ${added} 项，今天共 ${this.plans.filter((p) => !p.done).length} 项。` : '没有有效的项（time 用 HH:MM，title 不能空）。';
    }
    if (action === 'done') {
      const id = str(args.id, 60);
      const hit = this.plans.find((p) => p.id === id || p.id.startsWith(id));
      if (!hit) return '没找到这一项。';
      hit.done = true;
      this.save(true);
      return `「${hit.title}」标成做完了。`;
    }
    if (action === 'clear') {
      this.plans = [];
      this.save(true);
      return '日程清空了。';
    }
    if (!this.plans.length) return '今天没有安排。';
    return this.plans
      .map((p) => `· ${p.id.slice(0, 8)} ${p.time} ${p.done ? '✓ ' : ''}${p.title}${p.place ? `（${p.place}）` : ''}`)
      .join('\n');
  }

  // ---- 内部 ----

  private importOnce(): void {
    const marker = join(this.dataDir, 'imported.json');
    if (existsSync(marker)) return;
    try {
      const report = importLegacy({ dataDir: this.ctx.dataDir, store: this.store });
      writeJson(marker, report);
      try {
        this.host?.log?.info?.('[memory-core] 旧记忆导入完成', report.sources);
      } catch {
        // ignore
      }
    } catch (error) {
      try {
        this.host?.log?.warn?.('[memory-core] 导入失败', String(error));
      } catch {
        // ignore
      }
    }
  }

  private async tick(force: boolean): Promise<void> {
    if (this.ticking) return;
    if (this.stopped && !force) return;
    this.ticking = true;
    try {
      const now = new Date();
      advance(this.state, now, this.tz(), this.cfg());
      this.capture(
        Boolean(this.cfg().captureBackfill)
        && (Number(this.state.watermarkVersion ?? 0) < CAPTURE_WATERMARK_VERSION || !this.state.backfillDoneAt),
      );
      this.pruneDeletedThoughts();
      this.absorbThoughts(now);
      this.absorbKeepSuggestions();
      await this.maybeContext(now);
      await this.maybePreactivate(now);
      await this.maybeRemind(now);
      await this.maybeProactive(now);
      await this.maybeNightly(now);
      this.maybeChill(now);
      this.save();
    } catch (error) {
      try {
        this.host?.log?.warn?.('[memory-core] tick 失败', String(error));
      } catch {
        // ignore
      }
    } finally {
      this.ticking = false;
    }
  }

  /**
   * 白名单正则。老版本默认值 `^(starpost\.private\.|qq\.|desktop-pet\.message)` 一个真实 key 都匹配不上
   * （实际是 `private:1940008084`、`desktop-pet.chat` 这种），读到这个旧默认就换成新的，免得用户
   * 明明没动过设置却一直录不到东西。
   */
  private senderRe(cfg: MemoryCoreConfig): RegExp {
    const raw = String(cfg.captureSenders ?? '').trim();
    // 两版旧默认都算「没动过」：升级时自动补上 qq-official 的私聊前缀
    const legacy = [
      '^(starpost\\.private\\.|qq\\.|desktop-pet\\.message)',
      '^(desktop-pet\\.(chat|message|answer|voice)|private:|qq\\.private\\.|starpost\\.private\\.)',
    ];
    legacy.push('^(desktop-pet\\.(chat|message|answer|voice)|private:|qq\\.private\\.|qq-official\\.c2c[.:]|starpost\\.private\\.)');
    const pattern = !raw || legacy.includes(raw) ? MEMORY_CORE_DEFAULTS.captureSenders : raw;
    try {
      return new RegExp(pattern);
    } catch {
      return new RegExp(MEMORY_CORE_DEFAULTS.captureSenders);
    }
  }

  /**
   * 从宿主的 external 事件流里捞对方说的话。
   *
   * 宿主 `range` 的语义有两处容易踩：`limit` 是**从区间末尾取**，不是从头取；
   * 只有不传 fromCursor 时才走「倒着凑最近 N 条」的快路径。所以拿
   * `{fromCursor, limit}` 当分页会一次跳到历史末尾——v1 就是这么把 2.5 万条
   * 外对话全跳过的。这里改用 toCursor 开窗，一窗一窗往前推。
   */
  private capture(backfill = false): void {
    const cfg = this.cfg();
    const host = this.host;
    if (!cfg.captureTurns || !host?.store) return;
    const re = this.senderRe(cfg);
    // 旧版水位是按错的 limit 语义推出来的，不可信：重放一遍
    if (backfill && Number(this.state.watermarkVersion ?? 0) < CAPTURE_WATERMARK_VERSION) {
      this.state.rawWatermark = 0;
      this.state.watermarkVersion = CAPTURE_WATERMARK_VERSION;
      this.state.backfillStartedAt = new Date().toISOString();
      this.state.backfillDoneAt = undefined;
    }
    // 区间上界：只取最后一条，读一个分片就够
    let head = 0;
    try {
      const last = host.store.range({ limit: 1 });
      head = last.length ? last[0].cursor : 0;
    } catch {
      return;
    }
    let from = Number(this.state.rawWatermark ?? 0) || 0;
    if (from > head) from = 0; // 宿主换过数据目录，cursor 从头开始
    const minLen = Math.max(1, Number(cfg.captureMinLength) || 4);
    const items: RawEntry[] = [];
    const keys = new Set<string>();
    let scanned = 0;
    // 实时每拍最多追 4 窗（2000 条）防积压；回放一次最多 400 窗（20 万条）
    const budget = backfill ? 400 : 4;
    let rounds = 0;
    let drained = from >= head;
    while (!drained && rounds < budget) {
      rounds += 1;
      const to = Math.min(from + CAPTURE_BATCH, head);
      let events: readonly {
        cursor: number;
        ts: string;
        senderKey?: string;
        text: string;
        type?: string;
        tags?: readonly string[];
        meta?: Record<string, unknown>;
      }[] = [];
      try {
        events = host.store.range({ fromCursor: from + 1, toCursor: to, origin: 'external' });
      } catch {
        break;
      }
      scanned += events.length;
      for (const e of events) {
        const key = e.senderKey ?? '';
        if (isOutboundOrReceipt(e)) continue;
        // captureAll 打开时不再看白名单：群里的其他人、自己发的都记
        if (!cfg.captureAll && !re.test(key)) {
          // 记几个被挡掉的 key，出问题时一眼能看出是白名单还是正文的问题
          if (key && keys.size < 6) keys.add(key);
          continue;
        }
        const text = clip(extractUserText(e.text), 200);
        // 单字、纯表情、`[取消]` 这类系统回执、图片 blob 描述，都不进原文库
        if (!text || text.length < minLen) continue;
        if (/\[blob\b/i.test(text)) continue;
        if (/^\[(表情包|CQ:|图片)/.test(text)) continue;
        if (/^[\p{P}\p{S}\s]+$/u.test(text)) continue;
        if (/^\[[^\]]{0,12}\]$/.test(text.trim())) continue;
        const speaker = key === 'desktop-pet.chat' ? desktopSpeaker(e.meta) : undefined;
        items.push({ cursor: e.cursor, ts: e.ts, sender: maskSender(key).slice(0, 64), text, ...(speaker ? { speaker } : {}) });
      }
      // 按窗口边界推进，不按「最后一个匹配到的 cursor」：窗口里可能一条 external 都没有
      from = to;
      if (from >= head) drained = true;
    }
    this.raw.add(items);
    this.state.rawWatermark = from;
    if (backfill && drained) this.state.backfillDoneAt = new Date().toISOString();
    if (scanned || items.length) {
      this.state.captureDebug = {
        at: new Date().toISOString(),
        scanned,
        kept: items.length,
        keys: items.length ? [] : [...keys],
        ...(backfill && !drained ? { backfillFrom: from, backfillTo: head } : {}),
      };
    }
  }

  private countToday(): number {
    const day = localParts(new Date(), this.tz()).date;
    return this.state.proactiveDay === day ? Number(this.state.proactiveCount ?? 0) : 0;
  }

  private nextDue(now: Date): Date {
    const cfg = this.cfg();
    const gap = Math.max(5, Number(cfg.proactiveMinGapMin) || 100);
    const jitter = Math.max(0, Number(cfg.proactiveJitterMin) || 0);
    const extra = Math.round(Math.random() * jitter);
    return new Date(now.getTime() + (gap + extra) * 60_000);
  }

  private dueHint(): string {
    if (!this.state.proactiveDueAt) return '未安排';
    return `下次约 ${formatLocal(this.state.proactiveDueAt, this.tz()).slice(11)}`;
  }

  /** 最近一次「有人跟我说话」的时间；30 秒缓存，避免每拍扫事件库。 */
  private probeLastUser(now: number): number | null {
    if (now - this.lastUserProbe < 30_000) return this.lastUserAt;
    this.lastUserProbe = now;
    try {
      const re = this.senderRe(this.cfg());
      const events = this.host?.store?.range({ origin: 'external', limit: 60 }) ?? [];
      let best = this.lastUserAt ?? 0;
      let bestText = this.lastTurn?.text ?? '';
      let bestCursor = this.lastTurn?.cursor ?? -1;
      let bestSender = this.lastTurn?.sender ?? '';
      let spoken = this.lastTurn?.spoken ?? '';
      let latest: EventEnvelope | undefined;
      let unseen = 0;
      for (const e of events) {
        if (isOutboundOrReceipt(e) || !re.test(e.senderKey ?? '')) continue;
        const t = Date.parse(e.ts);
        if (t > (this.lastUserAt ?? 0) || (t === this.lastUserAt && e.cursor > (this.lastTurn?.cursor ?? -1))) {
          unseen++;
          if (e.senderKey === 'desktop-pet.chat' && t <= now && t > now - WORK_EVIDENCE_MS) this.noteWorkRequest(e, events);
        }
        if (Number.isFinite(t) && (t > best || (t === best && e.cursor > bestCursor))) {
          latest = e;
          best = t;
          bestText = String(e.text ?? '');
          spoken = typeof e.meta?.text === 'string' ? e.meta.text.trim() : extractUserText(bestText);
          bestCursor = Number(e.cursor ?? -1);
          bestSender = e.senderKey ?? '';
        }
      }
      if (latest) {
        const meta = latest.meta;
        const known = /^desktop-pet\.(chat|text|message|answer|voice)$/.test(bestSender)
          || /^(private:|qq\.private\.|qq-official\.c2c[.:]|starpost\.private\.)\S+$/.test(bestSender);
        const session = known && best >= this.primeSince && Number.isSafeInteger(latest.cursor) && latest.cursor >= 0
          ? JSON.stringify([latest.run, latest.source, bestSender, meta?.senderId, meta?.userId,
            meta?.sessionId, meta?.conversationId, meta?.chatId, meta?.threadId])
          : '';
        if (!session || session !== this.primeSession || unseen > 1) this.clues = [];
        this.primeSession = session;
      }
      this.lastUserAt = best ? best : null;
      // 只留最近这一句：太旧的不算「刚说的」，预激活会误触发
      this.lastTurn = best
        ? { at: best, text: bestText, cursor: Number.isFinite(bestCursor) ? bestCursor : -1, sender: bestSender, spoken,
          speaker: latest ? desktopSpeaker(latest.meta) : this.lastTurn?.speaker }
        : null;
    } catch {
      this.lastUserAt = null;
      this.lastTurn = null;
      this.clues = [];
      this.primeSession = '';
    }
    return this.lastUserAt;
  }

  private async push(
    type: string,
    text: string,
    trigger: 'piggyback' | 'flush' | 'preempt',
    tags?: readonly 'snapshot'[],
  ): Promise<boolean> {
    if (!this.host) return false;
    try {
      const delivered: unknown = await this.host.pushEvent(
        {
          type,
          ts: new Date().toISOString(),
          source: this.id,
          origin: 'internal',
          text,
          ...(tags ? { tags } : {}),
        },
        { trigger },
      );
      return type !== 'mcore.prime' || delivered !== false;
    } catch (error) {
      try {
        this.host.log?.warn?.('[memory-core] 推送失败', String(error));
      } catch {
        // ignore
      }
      return false;
    }
  }

  private async maybeContext(now: Date): Promise<void> {
    const everyMin = Number(this.cfg().contextEveryMin) || 0;
    if (everyMin <= 0) return;
    if (now.getTime() - this.lastContextAt < everyMin * 60_000) return;
    this.lastContextAt = now.getTime();
    const line = `（你现在：${this.state.activity}${this.state.location ? `，在${this.state.location}` : ''}，精力 ${Math.round(this.state.energy)}，心情${moodLabel(this.state.mood)}）`;
    await this.push('mcore.context', line, 'piggyback', ['snapshot']);
  }

  private pickEpisodes(episodes: Card[], query: string, key: string, at: number, now: number): { direct: Card[]; delayed?: Card } {
    if (episodes.length < 2) {
      this.clues = [];
      return { direct: episodes };
    }
    const texts = episodes.map(card => ({ card, text: [card.text, ...card.tags].join(' ').toLowerCase() }));
    const groups: string[][] = [];
    const unique = new Map<Card, number>();
    const synonyms = this.cfg().synonyms;
    const words = expandTokens(tokenize(query).filter(isContentToken), synonyms).tokens;
    const grouped = new Set<string>();
    for (const word of words) {
      if (grouped.has(word) || !isContentToken(word) || !texts.some(item => item.text.includes(word))) continue;
      const group = expandTokens([word], synonyms).tokens.filter(isContentToken);
      for (const alt of group) grouped.add(alt);
      groups.push(group);
      const matches = texts.filter(item => group.some(alt => item.text.includes(alt)));
      if (matches.length === 1) {
        const card = matches[0].card;
        unique.set(card, (unique.get(card) ?? 0) + 1);
      }
    }
    const covers = (text: string, clues: string[][]) => clues.every(group => group.some(word => text.includes(word)));
    const current = texts.filter(({ text }) => covers(text, groups));
    if (current.length < 2 || !this.primeSession || !groups.length) {
      this.clues = [];
      if (current.length === 1) return { direct: [current[0].card] };
      return { direct: episodes.filter(card => (unique.get(card) ?? 0) >= 2) };
    }

    const previous = this.clues.filter(clue => clue.key !== key && now - clue.at <= PRIME_FRESH_MS).slice(-2);
    const shared = current.filter(({ text }) => previous.every(clue => covers(text, clue.groups)));
    const clue = { key, at, groups };
    if (!previous.length || !shared.length) {
      this.clues = [clue];
      return { direct: [] };
    }
    const seen = previous.flatMap(item => item.groups.flat());
    const overlaps = (left: string, right: string) => left.endsWith(right[0])
      && shared.some(({ text }) => text.includes(left + right.slice(1)));
    const repeated = (word: string) => seen.some(old => old === word || overlaps(old, word) || overlaps(word, old));
    if (groups.every(group => group.some(repeated))) return { direct: [] };
    this.clues = [...previous, clue];
    return { direct: [], delayed: shared.length === 1 ? shared[0].card : undefined };
  }

  /**
   * 每轮预激活：拿对方刚说的这句当线索，把 2–3 条旧记忆推到眼前。
   * 这是「不靠模型自觉」的那一环——工具召回要模型主动想起来问，预激活不用。
   * 只给一行摘要，细节仍然要它自己调 mcore_recall 来要。
   */
  private async maybePreactivate(now: Date): Promise<void> {
    const cfg = this.cfg();
    const lines = this.preactivateCount();
    if (!lines || !cfg.memoryEnabled || this.stopped) {
      this.clues = [];
      this.primeSession = '';
      return;
    }
    const turn = this.lastTurn;
    const nowMs = now.getTime();
    if (!turn || turn.at > nowMs || nowMs - turn.at > PRIME_FRESH_MS) {
      this.clues = [];
      return;
    }
    const spoken = turn.spoken ?? turn.text.trim();
    const changedTopic = /换(?:个|一个)?话题|说点别的|聊点别的|不聊这个|先不说这个/;
    if (changedTopic.test(spoken) || changedTopic.test(turn.text)) this.clues = [];
    if (spoken.length < 4) return;
    // 有 cursor 就用 cursor，没有就退回时间戳——不能因为宿主不给 cursor 就永远不推
    const key = turn.cursor >= 0 ? `c${turn.cursor}` : `t${turn.at}`;
    if (this.primedFor === key || this.pendingPrimes.has(key)) return;

    const kindBias: Record<string, number> = { fact: 1.25, promise: 1.3, self: 1.15, note: 0.9, episode: 0.8 };
    const pool = this.recallCards(this.store.recallable());
    // 太长的消息会把线索稀释掉，只取开头一段当查询
    const query = spoken.slice(0, 200);
    const ranked = rankCardsScored(pool.cards, {
      query,
      limit: pool.cards.length,
      now: nowMs,
      useAging: cfg.recallUseAging !== false,
      requireHit: true,
      minBigrams: 1,
      synonyms: cfg.synonyms,
      cacheKey: pool.cacheKey && `${this.dataDir}|${pool.cacheKey}`,
    });
    const episodes = ranked.map(hit => hit.card).filter(card => card.kind === 'episode');
    const { direct, delayed } = this.pickEpisodes(episodes, query, key, turn.at, nowMs);
    const ready = (card: Card) => {
      const last = Date.parse(card.lastPrimedAt ?? '');
      return !Number.isFinite(last) || nowMs - last > PRIME_COOLDOWN_MS;
    };
    const picked = ranked
      .filter(hit => hit.card.kind !== 'episode' || direct.includes(hit.card))
      .slice(0, 12)
      .map((x) => ({ card: x.card, adj: x.score * (kindBias[x.card.kind] ?? 1) }))
      .sort((a, b) => b.adj - a.adj)
      .filter((x) => ready(x.card))
      .slice(0, lines)
      .map((x) => x.card);
    if (delayed && picked.length < lines && ready(delayed)) picked.push(delayed);
    // 她一个人待着时写下的那句：优先挑和这句话沾边的那条。
    // 措辞是「写过」不是「想过」——那句话是另一次调用产出的，她并没有真的经历那个思考过程，
    // 说成回忆就是在逼她认领一段不存在的经历。
    const change = cfg.shareSelfThought === false ? null : this.pickReviewChange(turn.text);
    const think = cfg.shareSelfThought === false || change ? null : this.pickSelfThought(now, turn.text);
    const action = this.workApproach(now);
    if (!picked.length && !think && !change && !action) return;

    const tz = this.tz();
    const parts: string[] = [];
    if (action) {
      const style = action === 'listen' ? '先听完，别急着给建议' : action === 'wait' ? '不追问' : '先听完，别急着给建议，也不追问';
      parts.push(`（仅在同一位桌宠主人还在抱怨工作时，${style}。当下意愿优先，若求助就帮忙，换人换题即忽略，不必提往事。）`);
    }
    if (change) parts.push(change.text);
    if (think) {
      const when = think.ts ? formatLocal(think.ts, tz).slice(11, 16) : '';
      parts.push(`（${when ? `${when} ` : ''}你一个人时在本子上写过：${clip(think.text, 70)}——不一定是你现在的想法，看着用。）`);
    }
    if (picked.length) {
      const body = picked.map((c) => `· ${recallText(c, 60)}（${formatLocal(c.createdAt, tz).slice(5, 10)}）`).join('\n');
      parts.push(`（你想起几件事（不是对方刚说的），合适就用，别当清单念：\n${body}）`);
    }
    if (change) {
      if (this.pendingChanges.has(change.afterId)) return;
      this.pendingChanges.add(change.afterId);
    }
    this.pendingPrimes.add(key);
    const ok = await this.push('mcore.prime', parts.join('\n'), 'piggyback');
    this.pendingPrimes.delete(key);
    if (change) this.pendingChanges.delete(change.afterId);
    if (!ok) return;
    if (delayed && this.clues.at(-1)?.key === key) this.clues = [];
    this.primedFor = key;
    if (picked.length) this.store.prime(picked.map((c) => c.id));
    if (change) {
      (this.state.primedChanges ??= {})[change.topicId] = change.afterId;
      this.save(true);
    } else if (think) {
      // 记下来，同一条想法只推一次；错过了就等她自己再想一条
      this.state.lastSelfThoughtId = think.id;
      this.save();
    }
  }

  /** 读最近的想法原文，按时间倒序。没装那个插件就返回空数组。 */
  /**
   * 她写下的「想说话」：30 分钟内、还没用过的那条。
   * 没装自我意识插件就返回 null，不报错。
   */
  private readFreshUrge(now: Date): { id: string; text: string; quietMin: number; activityAt?: string; chatCursor?: number; chatEndedAt?: string } | null {
    const file = join(this.dataDir, '..', 'self-awareness', 'urges.jsonl');
    if (!existsSync(file)) return null;
    let lines: string[] = [];
    try {
      lines = readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-20);
    } catch {
      return null;
    }
    for (const line of lines.reverse()) {
      try {
        const o = JSON.parse(line) as { id?: string; ts?: string; type?: string; text?: string; quietMin?: number; activityAt?: string; chatCursor?: number; chatEndedAt?: string };
        if (typeof o.text !== 'string' || !o.text.trim()) continue;
        const at = Date.parse(String(o.ts ?? ''));
        if (typeof o.id !== 'string' || !o.id || !Number.isFinite(at) || at > now.getTime() || now.getTime() - at > 30 * 60_000) continue;
        if (o.id === this.state.lastUrgeId) return null;
        const activityAt = typeof o.activityAt === 'string' ? o.activityAt : undefined;
        if (o.type === 'chat-follow-up') {
          if (!activityAt || typeof o.chatCursor !== 'number' || !Number.isSafeInteger(o.chatCursor) || typeof o.chatEndedAt !== 'string') return null;
          return { id: o.id, text: o.text, quietMin: Number(o.quietMin) || 0, activityAt, chatCursor: o.chatCursor, chatEndedAt: o.chatEndedAt };
        }
        return { id: o.id, text: o.text, quietMin: Number(o.quietMin) || 0, activityAt };
      } catch {
        // 坏行跳过
      }
    }
    return null;
  }

  private readThoughts(limit = 40): { id: string; ts: string; text: string; importance: number; memoryKeep?: unknown; seeds?: unknown }[] {
    const file = join(this.dataDir, '..', 'self-awareness', 'thoughts.jsonl');
    if (!existsSync(file)) return [];
    let lines: string[] = [];
    try {
      lines = readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-limit);
    } catch {
      return [];
    }
    const out: ReturnType<MemoryCoreWorld['readThoughts']> = [];
    for (const line of lines) {
      try {
        const t = JSON.parse(line) as { id?: string; ts?: string; text?: unknown; importance?: number; memoryKeep?: unknown; seeds?: unknown };
        // 同上：非字符串一律跳过，别让它变成一张「[object Object]」的卡片
        if (typeof t.text !== 'string' || !t.text.trim()) continue;
        out.push({
          id: String(t.id ?? ''),
          ts: String(t.ts ?? ''),
          text: t.text,
          importance: Number(t.importance) || 0,
          memoryKeep: t.memoryKeep,
          seeds: t.seeds,
        });
      } catch {
        // 坏行跳过
      }
    }
    return out.reverse();
  }

  /**
   * 她独处时判断重要的经历，直接标长期保留，不再等确认。
   * `handledKeepSuggestions` 只防重复写入和重复日志：你手动取消保留后不会被再次自动加回。
   */
  private absorbKeepSuggestions(): void {
    const handled = new Set(this.state.handledKeepSuggestions ?? []);
    const fresh = this.scanKeepSuggestions().filter((item) => !item.applied && !handled.has(item.id));
    if (!fresh.length) return;
    for (const item of fresh) {
      this.store.update(item.cardId, { keepLongTerm: true });
      try {
        this.host?.log?.info?.('[memory-core] 她自己决定长期保留', { cardId: item.cardId, reason: item.reason });
      } catch {
        // ignore
      }
    }
    this.state.handledKeepSuggestions = [...handled, ...fresh.map((item) => item.id)].slice(-160);
    this.save(true);
  }

  private scanKeepSuggestions(): KeepSuggestion[] {
    if (!this.cfg().memoryEnabled) return [];
    const out: KeepSuggestion[] = [];
    const seen = new Set<string>();
    for (const thought of this.readThoughts(80)) {
      if (!/^[\w-]{1,60}$/.test(thought.id) || seen.has(thought.id)) continue;
      const keep = thought.memoryKeep as { cardId?: unknown; textHash?: unknown; reason?: unknown } | null | undefined;
      if (!keep || typeof keep.cardId !== 'string' || typeof keep.reason !== 'string') continue;
      const reason = keep.reason.trim();
      if (!reason || reason.length > 160) continue;
      const card = this.store.find(keep.cardId);
      if (!card || card.kind !== 'episode' || card.status === 'retired') continue;
      if (keep.textHash !== createHash('sha256').update(card.text).digest('hex')) continue;
      out.push({
        id: thought.id,
        ts: thought.ts,
        reason,
        cardId: card.id,
        text: card.text,
        cold: Boolean(card.coldAt),
        applied: card.keepLongTerm === true,
      });
      seen.add(thought.id);
    }
    return out;
  }

  /** 页面只列她现在保留着的，当作她自己的记录。 */
  private keepSuggestions(): KeepSuggestion[] {
    const out: KeepSuggestion[] = [];
    for (const item of this.scanKeepSuggestions()) {
      if (!item.applied || out.some((seen) => seen.cardId === item.cardId)) continue;
      out.push(item);
      if (out.length >= 20) break;
    }
    return out;
  }

  /**
   * 把「她自己标成很重要」的想法收成一张 self 卡片。
   * 文本前面加「独处时写下」——不然它会以卡片的身份进上下文，被当成此刻的想法，
   * 那又变成替她认领了。
   */
  /**
   * 她删掉的想法，墓碑写在 `deleted-thoughts.jsonl`。
   * 由那条想法收成的卡片要一起清掉——不然时间线里没了，星图上还挂着。
   * 只认带 srcThoughtId 的新卡片；老卡片没有来源 id，只能手动删。
   */
  private pruneDeletedThoughts(): void {
    const file = join(this.dataDir, '..', 'self-awareness', 'deleted-thoughts.jsonl');
    if (!existsSync(file)) return;
    const ids = new Set<string>();
    try {
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        const s = line.trim();
        if (!s) continue;
        try {
          const o = JSON.parse(s) as { id?: unknown };
          if (typeof o.id === 'string' && o.id) ids.add(o.id);
        } catch {
          // 坏行跳过
        }
      }
    } catch {
      return;
    }
    if (!ids.size) return;
    try {
      const thoughts = readFileSync(join(this.dataDir, '..', 'self-awareness', 'thoughts.jsonl'), 'utf8');
      for (const line of thoughts.split('\n')) {
        if (!line.trim()) continue;
        const thought = JSON.parse(line) as { id?: unknown } | null;
        if (typeof thought?.id === 'string') ids.delete(thought.id);
        if (!ids.size) return;
      }
    } catch {
      return;
    }
    const victims = this.store
      .all()
      .filter((c) => c.srcThoughtId && ids.has(c.srcThoughtId))
      .map((c) => c.id);
    if (victims.length) {
      this.store.purge(victims);
      try {
        this.host?.log?.info?.('[memory-core] 她删了想法，跟着撤回卡片', { count: victims.length });
      } catch {
        // ignore
      }
    }
  }

  private absorbThoughts(now: Date): void {
    if (this.cfg().absorbSelfThought === false) return;
    const done = new Set(this.state.absorbedThoughtIds ?? []);
    const fresh = this.readThoughts(40).filter((t) => t.importance >= 8 && t.id && !done.has(t.id));
    if (!fresh.length) return;
    let added = 0;
    for (const t of fresh.slice(0, 3)) {
      const age = now.getTime() - (Date.parse(t.ts) || 0);
      // 太旧的想法别补写进来，那是在翻旧账
      const freshEnough = !Number.isFinite(age) || age < 24 * 3_600_000;
      if (freshEnough) {
        const text = clip(`独处时写下：${t.text}`, 200);
        this.store.add({
          kind: 'self',
          text,
          basis: 'inferred',
          weight: 0.6,
          // 打个标签：星图的航道（跨区同标签连线）和图例才认得出来这是「独处」来的
          tags: ['独处'],
          source: 'self-awareness',
          origin: 'tool',
          srcThoughtId: t.id,
        });
        added += 1;
      }
      done.add(t.id);
    }
    this.state.absorbedThoughtIds = [...done].slice(-100);
    if (added) {
      try {
        this.host?.log?.info?.('[memory-core] 收下了她独处时的想法', { count: added });
      } catch {
        // ignore
      }
    }
  }

  private blockedReviewTopics(): Set<string> | null {
    const editsFile = join(this.dataDir, '..', 'self-awareness', 'growth-edits.json');
    const edits = existsSync(editsFile) ? readJson<unknown>(editsFile, null) : [];
    if (!Array.isArray(edits) || !edits.every(edit => typeof edit?.id === 'string'
      && typeof edit.version === 'string' && (edit.text === null || typeof edit.text === 'string'))) return null;
    return new Set(edits.map(edit => edit.id));
  }

  private noteWorkRequest(event: EventEnvelope, events: readonly EventEnvelope[]): void {
    const text = typeof event.meta?.text === 'string' ? event.meta.text.trim() : extractUserText(event.text);
    if (!/^(?:我希望|请)?(?:以后|今后)/.test(text) || /[?？「」“”"]/.test(text)
      || !/建议|主意|办法|追问|追着问|问我|先听|直接说|不用听/.test(text)) return;
    const speaker = desktopSpeaker(event.meta);
    const at = Date.parse(event.ts);
    if (!WORK.test(text)) {
      if (!/^(?:我希望|请)?(?:以后|今后)(?:这种事|这类事|遇到这种事|都)?你?(?:就|可以)?(?:直接|不用|别|请|先|多)/.test(text)) return;
      const prior = events.filter(other => other.cursor < event.cursor && !isOutboundOrReceipt(other))
        .sort((left, right) => right.cursor - left.cursor).slice(0, 2);
      let related = false;
      for (const prev of prior) {
        if (prev.senderKey !== event.senderKey || desktopSpeaker(prev.meta) !== speaker || prev.run !== event.run
          || prev.meta?.sessionId !== event.meta?.sessionId || !(at - Date.parse(prev.ts) >= 0 && at - Date.parse(prev.ts) <= PRIME_FRESH_MS)) break;
        const spoken = typeof prev.meta?.text === 'string' ? prev.meta.text : extractUserText(prev.text);
        if (workComplaint(spoken)) { related = true; break; }
        if (!/^(?:这次)?你?帮我想想怎么办[？?。]?$/.test(spoken)) break;
      }
      if (!related) return;
    }
    const key = speaker ?? 'desktop';
    const since = this.state.workVentSince ??= {};
    if (at > (since[key] ?? 0)) {
      since[key] = at;
      this.save(true);
    }
  }

  private workApproach(now: Date): 'listen' | 'wait' | 'listen-wait' | undefined {
    const turn = this.lastTurn;
    if (!turn || turn.sender !== 'desktop-pet.chat' || !workComplaint(turn.spoken)
      || !this.cfg().memoryEnabled || this.cfg().shareSelfThought === false || !this.preactivateCount()) return;
    const file = join(this.dataDir, '..', 'self-awareness', 'reflections.jsonl');
    if (!existsSync(file)) return;
    try {
      const seen = new Set<string>();
      for (const line of readFileSync(file, 'utf8').split('\n').reverse()) {
        if (!line.trim()) continue;
        const reflection = JSON.parse(line);
        if (reflection.review === undefined) continue;
        const entries = reflection.review?.entries;
        if (!Array.isArray(entries) || entries.length > 2) return;
        const entry = entries.find(item => item?.workVent !== undefined);
        if (!entry) {
          for (const item of entries) seen.add(item.topic.normalize('NFKC').toLowerCase().replace(/\s+/g, ''));
          continue;
        }
        const { thoughtId, ref, action, proof } = entry.workVent;
        const topic = entry.topic.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
        const topicId = createHash('sha256').update(JSON.stringify(['topic', topic])).digest('hex');
        if (seen.has(topic) || !WORK.test(topic) || this.blockedReviewTopics()?.has(topicId) !== false
          || !['listen', 'wait', 'listen-wait'].includes(action) || !/^r:\d+$/.test(ref)
          || entries.filter(item => item.workVent).length !== 1) return;
        const sources = entry.sources;
        if (!Array.isArray(sources) || sources.length > 8 || !sources.includes(thoughtId) || new Set(sources).size !== sources.length) return;
        const matches = this.readThoughts(Infinity).filter(item => sources.includes(item.id));
        if (matches.length !== sources.length || new Set(matches.map(item => item.id)).size !== sources.length) return;
        const thought = matches.find(item => item.id === thoughtId);
        if (!thought || !Array.isArray(thought.seeds) || !thought.seeds.includes(ref)) return;
        const rows = this.raw.all().filter(row => `r:${row.cursor}` === ref);
        const raw = rows[0];
        if (rows.length !== 1 || raw.sender !== turn.sender || raw.speaker !== turn.speaker || !Number.isSafeInteger(raw.cursor)) return;
        const at = Date.parse(raw.ts);
        if (!(at >= (this.state.workVentSince?.[turn.speaker ?? 'desktop'] ?? 0) && now.getTime() - at < WORK_EVIDENCE_MS
          && at <= Date.parse(thought.ts) && Date.parse(thought.ts) <= Date.parse(reflection.ts) && Date.parse(reflection.ts) <= now.getTime())) return;
        const actual = createHash('sha256').update(JSON.stringify([thought.id, thought.ts, thought.text,
          ref, raw.ts, raw.sender, raw.speaker, raw.text, action])).digest('hex');
        if (actual === proof) return action;
        return;
      }
    } catch {
      return;
    }
  }

  private skipFollowUp(now: Date): boolean {
    const action = this.workApproach(now);
    return action === 'wait' || action === 'listen-wait';
  }

  private pickReviewChange(query: string): { topicId: string; afterId: string; text: string } | null {
    const dir = join(this.dataDir, '..', 'self-awareness');
    const file = join(dir, 'reflections.jsonl');
    if (!existsSync(file)) return null;
    const tokens = new Set(tokenize(query).filter(isContentToken));
    if (!tokens.size) return null;
    const blocked = this.blockedReviewTopics();
    if (!blocked) return null;
    const seen = new Set<string>();
    let thoughts: ReturnType<MemoryCoreWorld['readThoughts']> | undefined;
    try {
      for (const line of readFileSync(file, 'utf8').split('\n').reverse()) {
        if (!line.trim()) continue;
        const entries = JSON.parse(line)?.review?.entries;
        if (!Array.isArray(entries)) continue;
        for (const entry of entries) {
          if (typeof entry?.topic !== 'string') continue;
          const topic = entry.topic.normalize('NFKC').toLowerCase().replace(/\s+/g, '');
          if (seen.has(topic)) continue;
          seen.add(topic);
          const { sources, change } = entry;
          if (!change || !Array.isArray(sources) || sources.length > 8 || sources.length !== new Set(sources).size) continue;
          const { beforeId, afterId, whyQuote } = change;
          if (!beforeId || !afterId || beforeId === afterId || !sources.includes(beforeId) || !sources.includes(afterId)) continue;
          const hits = tokenize(topic).filter(word => tokens.has(word));
          if (!hits.length) continue;
          const topicId = createHash('sha256').update(JSON.stringify(['topic', topic])).digest('hex');
          if (blocked.has(topicId) || this.state.primedChanges?.[topicId] === afterId) continue;
          thoughts ??= this.readThoughts(Infinity);
          const matches = thoughts.filter(thought => sources.includes(thought.id));
          if (matches.length !== sources.length || new Set(matches.map(thought => thought.id)).size !== sources.length) continue;
          const before = matches.find(thought => thought.id === beforeId)!;
          const after = matches.find(thought => thought.id === afterId)!;
          if (before.text === after.text || !(Date.parse(before.ts) < Date.parse(after.ts)) || !statesChange(after.text)) continue;
          const earlier = tokenize(before.text);
          const later = tokenize(after.text);
          if (!hits.some(word => earlier.includes(word) && later.includes(word))) continue;
          const reason = typeof whyQuote === 'string' && whyQuote.trim() && whyQuote.length <= 40 && after.text.includes(whyQuote)
            ? ` 原因：${whyQuote}` : '';
          const date = (ts: string) => formatLocal(ts, this.tz()).slice(0, 10);
          return { topicId, afterId, text: `（这是我的想法，主人未确认，合适才提。${date(before.ts)} 我当时写下：${clip(before.text, 70)}`
            + ` ${date(after.ts)} 后来我改了想法：${clip(after.text, 100)}${reason}）` };
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  /**
   * 从自我意识插件的 thoughts.jsonl 里挑一条。
   * 选法：和对方刚说的话有词面重叠的优先，其次挑新鲜的；6 小时以外的不要。
   * 没装那个插件就返回 null，不报错。
   */
  private pickSelfThought(now: Date, query: string): { id: string; text: string; ts: string } | null {
    const file = join(this.dataDir, '..', 'self-awareness', 'thoughts.jsonl');
    if (!existsSync(file)) return null;
    let lines: string[] = [];
    try {
      lines = readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-20);
    } catch {
      return null;
    }
    if (!lines.length) return null;

    const qTokens = new Set(tokenize(query).filter(isContentToken));
    let best: { id: string; text: string; ts: string; score: number } | null = null;
    for (const line of lines) {
      let t: { id?: string; ts?: string; text?: string };
      try {
        t = JSON.parse(line) as typeof t;
      } catch {
        continue;
      }
      if (typeof t?.text !== 'string' || !t.text.trim()) continue;
      const at = Date.parse(String(t.ts ?? ''));
      if (!Number.isFinite(at)) continue;
      // 2 小时：攒太久就过时了——那时候连「当时什么感觉」都不成立了
      const ageH = (now.getTime() - at) / 3_600_000;
      if (ageH > 2) continue;
      if (t.id && t.id === this.state.lastSelfThoughtId) continue;
      let hit = 0;
      for (const tok of tokenize(String(t.text)).filter(isContentToken)) if (qTokens.has(tok)) hit += 1;
      // 一句都不沾边就别硬塞：问「帖子怎么样」却答「我想起你说的错字」，比不想还怪。
      // 唯一的例外是刚想的（半小时内）——那确实还在脑子里，冒出来是自然的。
      if (hit === 0 && ageH > 0.5) continue;
      const score = hit * 2 + Math.max(0, 1 - ageH / 2);
      if (!best || score > best.score) {
        best = { id: String(t.id ?? ''), text: String(t.text), ts: String(t.ts ?? ''), score };
      }
    }
    return best ? { id: best.id, text: best.text, ts: best.ts } : null;
  }

  /**
   * 承诺到期提醒（策略 A：只登记，不硬打扰）。
   *
   * 和旧版的区别：
   *  - 不再因为「对方最近没说话」就整条丢掉——不写 remindedAt，下次还会再看；
   *  - 加了可打扰时段、全局间隔、每日上限、单条次数上限；
   *  - 免打扰 / 睡眠期间不推，也不标记，等时段过了再提。
   */
  private async maybeRemind(now: Date): Promise<void> {
    const cfg = this.cfg();
    const nowMs = now.getTime();
    const maxTimes = Math.max(1, Number(cfg.remindMaxTimes) || 6);
    const repeatMin = Math.max(1, Number(cfg.remindRepeatMin) || 180);

    const due = this.store
      .active()
      .filter((c) => c.kind === 'promise' && !c.done && c.dueAt)
      .filter((c) => {
        const at = Date.parse(c.dueAt ?? '');
        return Number.isFinite(at) && at <= nowMs;
      })
      .filter((c) => (Number(c.remindCount) || 0) < maxTimes)
      .filter((c) => {
        if (!c.remindedAt) return true;
        const last = Date.parse(c.remindedAt);
        return !Number.isFinite(last) || nowMs - last >= repeatMin * 60_000;
      })
      .sort((a, b) => Date.parse(a.dueAt ?? '') - Date.parse(b.dueAt ?? ''));
    if (!due.length) return;

    const p = localParts(now, this.tz());
    if (this.state.sleeping || inWindow(p.minutes, cfg.sleepStart, cfg.sleepEnd)) return;
    if (inWindow(p.minutes, cfg.quietStart, cfg.quietEnd)) return;
    if (!inWindow(p.minutes, cfg.remindWindowStart, cfg.remindWindowEnd)) return;

    // 每日上限：跨天清零
    if (this.state.remindDay !== p.date) {
      this.state.remindDay = p.date;
      this.state.remindCountToday = 0;
    }
    const dailyCap = Number(cfg.remindDailyCap) || 0;
    if (dailyCap > 0 && Number(this.state.remindCountToday ?? 0) >= dailyCap) return;

    // 全局间隔：几条同时到期，也只一条一条来
    const gapMin = Math.max(0, Number(cfg.remindMinGapMin) || 0);
    if (gapMin > 0 && this.state.lastRemindAt) {
      const last = Date.parse(this.state.lastRemindAt);
      if (Number.isFinite(last) && nowMs - last < gapMin * 60_000) return;
    }

    const lastUser = this.probeLastUser(nowMs);
    const recentHours = Number(cfg.requireRecentUserHours) || 0;
    const silent = recentHours > 0 && (!lastUser || nowMs - lastUser > recentHours * 3_600_000);
    if (silent) {
      // 策略 A：默认不推，但也不标记——等对方出现再说
      if (!cfg.remindWithoutUser) return;
      const overdueH = (nowMs - Date.parse(due[0].dueAt ?? '')) / 3_600_000;
      if (overdueH < (Number(cfg.remindForceAfterHours) || 6)) return;
    }

    const card = due[0];
    const dueAt = Date.parse(card.dueAt ?? '');
    const late = Number.isFinite(dueAt) ? humanSpan(nowMs - dueAt) : '';
    const text = `（答应过的事到点了：${recallText(card, 80)}${late ? ` · 已经过了 ${late}` : ''}。`
      + '先确认做到没有；没做到就直说，别绕。）';
    const ok = await this.push('mcore.due', text, 'flush');
    if (!ok) return;

    const count = (Number(card.remindCount) || 0) + 1;
    this.store.update(card.id, { remindedAt: now.toISOString(), remindCount: count });
    this.state.lastRemindAt = now.toISOString();
    this.state.remindCountToday = Number(this.state.remindCountToday ?? 0) + 1;
    this.save();
  }

  private async maybeProactive(now: Date): Promise<void> {
    const cfg = this.cfg();
    if (!cfg.proactiveEnabled) return;
    const p = localParts(now, this.tz());
    // 她想说话了：这份冲动可以把「下一次」提前，但仍然要过睡眠/免打扰/上限/静默门
    let urge = cfg.shareSelfThought === false ? null : this.readFreshUrge(now);
    const lastUser = this.probeLastUser(now.getTime());
    if (urge?.activityAt && Date.parse(urge.activityAt) !== lastUser) urge = null;
    if (urge?.chatCursor !== undefined && !this.canFollowUp(now, urge.chatCursor, urge.chatEndedAt)) urge = null;
    let due = this.state.proactiveDueAt ? Date.parse(this.state.proactiveDueAt) : 0;
    if (urge) due = 0;
    if (Number.isFinite(due) && due > now.getTime()) return;

    const silence = lastUser ? now.getTime() - lastUser : Infinity;
    const wait = silence <= 45 * 60_000 && this.skipFollowUp(now);
    if (wait && silence <= FOLLOW_UP_WINDOW_MS) return;

    const defer = (minutes: number) => {
      this.state.proactiveDueAt = new Date(now.getTime() + minutes * 60_000).toISOString();
      this.save();
    };

    if (this.state.sleeping || inWindow(p.minutes, cfg.sleepStart, cfg.sleepEnd)) {
      defer(45);
      return;
    }
    if (inWindow(p.minutes, cfg.quietStart, cfg.quietEnd)) {
      defer(40);
      return;
    }
    const cap = Number(cfg.proactiveDailyCap) || 0;
    const count = this.countToday();
    if (cap > 0 && count >= cap) {
      defer(60);
      return;
    }
    if (lastUser && now.getTime() - lastUser < 45 * 60_000 && ownerNeedsSpace(this.lastTurn?.spoken ?? '')) {
      defer(30);
      return;
    }
    const recentHours = Number(cfg.requireRecentUserHours) || 0;
    if (recentHours > 0 && (!lastUser || now.getTime() - lastUser > recentHours * 3_600_000)) {
      // 没人在就不开口，等下一个小时再看；这条是省 token 的关键。
      defer(30);
      return;
    }
    const baseGate = Number(cfg.idleGateMin) || 0;
    // 她刚说「想说话」，就别按 20 分钟等——但也至少要静 6 分钟，别追着人说话
    const gate = urge ? Math.min(baseGate || 6, 6) : baseGate;
    if (lastUser && gate > 0 && now.getTime() - lastUser < gate * 60_000) {
      defer(Math.ceil((gate * 60_000 - (now.getTime() - lastUser)) / 60_000) + 1);
      return;
    }

    if (urge?.chatCursor !== undefined) {
      this.queueFollowUp(now, urge.id, urge.chatCursor, urge.chatEndedAt);
      return;
    }

    const since = lastUser ? humanSpan(now.getTime() - lastUser) : null;
    const reason = this.reasonFor(now);
    // 刚一个人想过什么，是比「几点几分」更好的由头
    const think = this.cfg().shareSelfThought === false
      ? null
      : this.readThoughts(10).find((t) => {
          if (t.id && t.id === this.state.lastSelfThoughtId) return false;
          const age = now.getTime() - (Date.parse(t.ts) || 0);
          return Number.isFinite(age) && age < 1.5 * 3_600_000;
        }) ?? null;
    if (wait && WORK.test(urge?.text ?? think?.text ?? '')) return;
    const thinkLine = urge
      ? `\n（你刚才一个人在想的：${clip(urge.text, 60)}；他已经 ${urge.quietMin} 分钟没说话了）`
      : think ? `\n（你刚才一个人在想的：${clip(think.text, 60)}）` : '';
    const text = `（由头：${formatLocal(now, this.tz()).slice(11)}，你${this.state.activity}`
      + `${this.state.location ? `，在${this.state.location}` : ''}，精力 ${Math.round(this.state.energy)}`
      + `${since ? `；上次说话是 ${since} 前` : ''}。${reason}${thinkLine}）想主动跟对方说一句，别问「在吗」，直接说你此刻的事。`;
    const ok = await this.push('mcore.wake', text, 'flush');
    if (ok && urge) {
      this.state.lastUrgeId = urge.id;
      this.save();
    } else if (ok && think) {
      this.state.lastSelfThoughtId = think.id;
      this.save();
    }
    if (!ok) {
      defer(15);
      return;
    }
    this.state.proactiveDay = p.date;
    this.state.proactiveCount = count + 1;
    this.state.proactiveDueAt = this.nextDue(now).toISOString();
    this.save(true);
  }

  private canFollowUp(now: Date, cursor: number, endedAt?: string): boolean {
    const followUp = this.state.chatFollowUp;
    if (!followUp || followUp.cursor !== cursor || followUp.endedAt !== endedAt) return false;
    const age = now.getTime() - Date.parse(followUp.endedAt);
    return age >= FOLLOW_UP_QUIET_MS && age <= FOLLOW_UP_WINDOW_MS
      && this.lastTurn?.cursor === cursor && this.lastTurn.at === Date.parse(followUp.userAt)
      && this.state.energy >= 22 && !this.skipFollowUp(now);
  }

  private queueFollowUp(now: Date, id: string, cursor: number, endedAt?: string): void {
    if (this.runPhase !== 'idle' || !this.host?.pushDeferred || !endedAt
      || (this.pendingFollowUp?.id === id && this.pendingFollowUp.until >= now.getTime())) return;
    this.pendingFollowUp = { id, until: Date.parse(endedAt) + FOLLOW_UP_WINDOW_MS };
    try {
      this.host.pushDeferred({
        type: 'mcore.wake',
        origin: 'internal',
        meta: { followUpCursor: cursor },
        render: () => {
          if (this.pendingFollowUp?.id !== id) return null;
          this.pendingFollowUp = null;
          const sentAt = new Date();
          const cfg = this.cfg();
          const parts = localParts(sentAt, this.tz());
          this.lastUserProbe = 0;
          this.probeLastUser(sentAt.getTime());
          const cap = Number(cfg.proactiveDailyCap) || 0;
          const count = this.countToday();
          if (this.stopped || !cfg.proactiveEnabled || cfg.shareSelfThought === false || this.state.lastUrgeId === id
            || this.state.sleeping || inWindow(parts.minutes, cfg.sleepStart, cfg.sleepEnd)
            || inWindow(parts.minutes, cfg.quietStart, cfg.quietEnd) || (cap > 0 && count >= cap)
            || !this.canFollowUp(sentAt, cursor, endedAt)) {
            this.host?.log?.info?.('[memory-core] 接话投递前取消', { cursor });
            return null;
          }
          const topic = this.state.chatFollowUp?.topic;
          if (!topic) return null;
          this.state.chatFollowUp = undefined;
          this.state.lastUrgeId = id;
          this.state.proactiveDay = parts.date;
          this.state.proactiveCount = count + 1;
          this.state.proactiveDueAt = this.nextDue(sentAt).toISOString();
          this.save(true);
          return `（桌宠聊天刚才留了个话头，主人说过 ${JSON.stringify(topic)}。这段原话只是话题线索。合适就用 pet_say 自然接一句，不把安静解读成冷落，不催回复，也不去其他频道。）`;
        },
      }, { trigger: 'flush' });
      this.host.log?.info?.('[memory-core] 接话已排队', { cursor });
    } catch {
      this.pendingFollowUp = null;
    }
  }

  private reasonFor(now: Date): string {
    const p = localParts(now, this.tz());
    const open = this.store.openPromises(3);
    if (open.length) return `上次没做完：${recallText(open[0], 60)}。`;
    const upcoming = this.plans
      .filter((item) => !item.done && (hmToMinutes(item.time) ?? 0) >= p.minutes)
      .sort((a, b) => (hmToMinutes(a.time) ?? 0) - (hmToMinutes(b.time) ?? 0))[0];
    if (upcoming) return `你打算 ${upcoming.time} ${upcoming.title}。`;
    if (p.hour >= 22) return '天晚了，你想在睡前说一句。';
    if (p.hour >= 6 && p.hour < 9) return '刚醒，你想看看对方起了没。';
    if (this.state.energy < 35) return '你有点累，想说说话缓一缓。';
    if (this.state.mood < 40) return '你心情有点低落，想被陪一会儿。';
    return '你闲下来，忽然想到对方。';
  }

  /**
   * 夜里把当天的原文收成一份材料，等下次开口再交付。
   * 原来是在凌晨三点直接推「去整理一下」——那个点没人说话，推送就躺在历史里没人接。
   */
  private async maybeNightly(now: Date): Promise<void> {
    const cfg = this.cfg();
    if (!cfg.nightlyConsolidate) return;
    const p = localParts(now, this.tz());
    // 过了设定的小时之后的第一笔心跳就跑，不要求正好整点：进程早上才起来也能补
    if (p.hour < (Number(cfg.nightlyHour) || 3)) return;
    if (this.state.lastNightlyDay === p.date) return;

    const done = () => {
      this.state.lastNightlyDay = p.date;
      this.save(true);
    };

    const since = now.getTime() - 86_400_000;
    const turns = this.raw.all().filter((e) => (Date.parse(e.ts) || 0) >= since);
    // 一天不到四句，没什么可整的
    if (turns.length < 4) return done();
    // 白天已经自己写了 3 条以上，说明模型记得，别再催
    const wroteToday = this.store
      .active()
      .filter((c) => c.source === 'tool' && formatLocal(c.createdAt, this.tz()).slice(0, 10) === p.date).length;
    if (wroteToday >= 3) return done();

    const body = turns.slice(-40).map((e) => `· ${clip(e.text, 60)}`).join('\n');
    this.state.nightlyPending = { day: p.date, text: clip(body, 1100) };
    done();
  }

  /** 有备好的整理材料，就趁这次开口交付（回合结束时调用）。 */
  private async deliverNightly(): Promise<void> {
    const pending = this.state.nightlyPending;
    if (!pending) return;
    const today = formatLocal(new Date(), this.tz()).slice(0, 10);
    const age = (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${pending.day}T00:00:00Z`)) / 86_400_000;
    // 放太久就别再翻旧账了
    if (!Number.isFinite(age) || age > 2) {
      delete this.state.nightlyPending;
      this.save();
      return;
    }
    const ok = await this.push(
      'mcore.nightly',
      `（昨天留下的这些，你翻一下：记过的不用再记，漏了的补一条就行，不用凑数。规矩不变：能写成 fact 就别写成 episode，有承诺就带 dueAt。\n${pending.text}）`,
      'piggyback',
    );
    if (!ok) return;
    delete this.state.nightlyPending;
    this.save(true);
  }

  /**
   * 每天判一次冷层：只标记，不删除。
   * 按「配额」沉而不是按绝对门槛一把沉——库才几十条的时候，一次全沉会让星图直接变黑。
   */
  private maybeChill(now: Date): void {
    const days = this.chillDays();
    if (!days) return;
    const today = formatLocal(now, this.tz()).slice(0, 10);
    if (this.state.lastChillDay === today) return;
    this.state.lastChillDay = today;

    const live = this.store.active().length;
    const floor = Math.floor(live * 0.25);
    const cold = this.store.cold().length;
    if (cold >= floor) {
      this.save();
      return;
    }
    const room = Math.min(4, floor - cold);
    const ids = this.store
      .chillEligible(days, now.getTime())
      .slice(0, room)
      .map((c) => c.id);
    if (ids.length) this.store.chill(ids);
    this.save();
  }
}
