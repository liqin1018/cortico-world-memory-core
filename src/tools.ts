/**
 * 四个工具的声明（只给模型看的 schema）。handler 在 world.ts 里按名字分发。
 *
 * 这里的每一个字都要每一轮付一次钱，所以只留「模型必须知道才用得对」的东西：
 * 参数含义、枚举值、边界。写法和分寸放在 ENV_PROMPT 里，两边不重复。
 */
import type { ToolSpec } from 'cortico/core/types.ts';

const obj = (properties: Record<string, unknown>, required: string[]): Record<string, unknown> => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required,
});

const basis = {
  type: 'string',
  enum: ['said', 'inferred'],
  description: '主人明说或确实发生填 said，自己猜的填 inferred，拿不准按 inferred',
};

export const TOOL_SPECS: ToolSpec[] = [
  {
    name: 'mcore_write',
    description:
      '写记忆。fact 对方事实/self 自己/episode 经历/promise 须带 dueAt/note 临时。'
      + '要求记住时必调，一条一事 40-80 字，问起才给编号。漏填 basis 按推测。',
    parameters: obj(
      {
        kind: {
          type: 'string',
          enum: ['fact', 'self', 'episode', 'promise', 'note'],
        },
        text: { type: 'string' },
        basis,
        weight: { type: 'number', description: '0-1，0.3 琐事 / 0.8 重要' },
        tags: { type: 'array', items: { type: 'string' } },
        dueAt: { type: 'string', description: 'promise 用：ISO 或 YYYY-MM-DD HH:MM；没有截止时间写 none' },
        closes: { type: 'string', description: '要关掉的旧 id' },
        keepLongTerm: { type: 'boolean', description: '明确要求长期保留才传 true' },
      },
      ['kind', 'text'],
    ),
    tags: ['write'],
  },
  {
    name: 'mcore_update',
    description:
      '改记忆。id 取行首 8 位；改正文留旧版，没核对原话就按推测，其余原地改。',
    parameters: obj(
      {
        id: { type: 'string' },
        text: { type: 'string' },
        basis: { type: 'string', enum: ['said', 'inferred'] },
        sourceQuote: { type: 'string', description: '逐字摘录主人本句确认或更正原话' },
        kind: { type: 'string', enum: ['fact', 'self', 'episode', 'promise', 'note'] },
        weight: { type: 'number' },
        tags: { type: 'array', items: { type: 'string' } },
        dueAt: { type: 'string', description: 'promise 用；none 清空' },
        done: { type: 'boolean' },
        keepLongTerm: { type: 'boolean', description: '按对方要求开关长期保留' },
      },
      ['id'],
    ),
    tags: ['write'],
  },
  {
    name: 'mcore_recall',
    description:
      'query 搜记忆、近 7 天原文和工作区笔记；不传看最近。'
      + 'open 查未完承诺和日程，archive 搜归档（须 query），id 查出处。提到旧事先查再答。',
    parameters: obj(
      {
        query: { type: 'string', description: '关键词就够' },
        id: { type: 'string', description: '看某条出处：行首 8 位，给原话和前后文' },
        kind: { type: 'string', enum: ['fact', 'self', 'episode', 'promise', 'note'], description: '只看某一类' },
        mode: { type: 'string', enum: ['search', 'recent', 'open', 'archive', 'voice'], description: '默认 search；voice = 给几句对方原话听语气' },
        days: { type: 'integer', description: '只看最近这么多天' },
        limit: { type: 'integer', description: '最多几条，默认 5' },
      },
      [],
    ),
    tags: ['read'],
  },
  {
    name: 'mcore_state',
    description: '你的状态：精力、心情、在做什么、在哪、睡没睡。别念成清单给对方听。',
    parameters: obj(
      {
        action: { type: 'string', enum: ['get', 'update', 'rest'], description: 'get 读 / update 改 / rest 睡' },
        energy: { type: 'number', description: '精力 0-100' },
        mood: { type: 'number', description: '心情 0-100' },
        activity: { type: 'string', description: '正在做什么' },
        location: { type: 'string', description: '在哪' },
        sleeping: { type: 'boolean', description: '在睡' },
      },
      ['action'],
    ),
    tags: ['read', 'write', 'snapshot'],
  },
  {
    name: 'mcore_plan',
    description: '你今天的安排。日程是你开口的由头，不用讲给对方听。',
    parameters: obj(
      {
        action: { type: 'string', enum: ['list', 'add', 'done', 'clear'], description: 'list 看 / add 加 / done 完成 / clear 清空' },
        time: { type: 'string', description: 'add 用，HH:MM' },
        title: { type: 'string', description: 'add 用，做什么' },
        place: { type: 'string', description: 'add 用，在哪（可省）' },
        id: { type: 'string', description: 'done 用，日程 id' },
      },
      ['action'],
    ),
    tags: ['read', 'write'],
  },
];
