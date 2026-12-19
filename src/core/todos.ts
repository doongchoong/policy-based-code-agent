// 할 일 목록 툴. 모델이 여러 단계 작업의 할 일을 적고 진행하며 갱신한다. IDE에 의존하지 않는다.
// 목록은 매번 통째로 받는다(일부만 고치는 방식보다 모델이 덜 헷갈린다). 화면에는 호스트가 'todos'로 보낸다.

import type { Tool } from './agent';

export type TodoStatus = 'pending' | 'in_progress' | 'done';

export interface TodoItem {
  text: string;
  status: TodoStatus;
}

export const TODO_MAX_ITEMS = 30;
const TEXT_MAX = 200;
const STATUSES: readonly TodoStatus[] = ['pending', 'in_progress', 'done'];

/** 툴 인자 → 할 일 목록. 잘못되면 모델이 고쳐 다시 보낼 수 있게 이유를 담아 던진다. */
export function parseTodos(args: Record<string, unknown>): TodoItem[] {
  const items = args.items;
  if (!Array.isArray(items)) throw new Error('items 인자(배열)가 필요합니다.');
  if (items.length > TODO_MAX_ITEMS) throw new Error(`할 일은 ${TODO_MAX_ITEMS}개까지입니다. 큰 단계로 묶으세요.`);
  return items.map((x, i) => {
    const it = (x ?? {}) as Record<string, unknown>;
    const text = typeof it.text === 'string' ? it.text.replace(/\s+/g, ' ').trim() : '';
    if (!text) throw new Error(`items[${i}].text가 비어 있습니다.`);
    const status = it.status as TodoStatus;
    if (!STATUSES.includes(status)) throw new Error(`items[${i}].status는 ${STATUSES.join(', ')} 중 하나여야 합니다.`);
    return { text: text.length > TEXT_MAX ? `${text.slice(0, TEXT_MAX)}…` : text, status };
  });
}

const MARK: Record<TodoStatus, string> = { pending: '[ ]', in_progress: '[>]', done: '[x]' };

/** 모델에게 돌려줄 글: 갱신한 목록 그대로 */
export function formatTodos(items: TodoItem[]): string {
  if (!items.length) return '할 일 목록을 비웠습니다.';
  const done = items.filter((t) => t.status === 'done').length;
  const lines = [`할 일 목록을 갱신했습니다(완료 ${done}/${items.length}).`, ...items.map((t) => `${MARK[t.status]} ${t.text}`)];
  const working = items.filter((t) => t.status === 'in_progress').length;
  if (working > 1) lines.push(`진행 중이 ${working}개입니다. 지금 하는 일 하나만 in_progress로 두세요.`);
  return lines.join('\n');
}

/** @param onChange 목록이 바뀔 때(화면에 보여 주기) */
export function todoTool(onChange: (items: TodoItem[]) => void): Tool {
  return {
    name: 'todo_write',
    description:
      '여러 단계로 나뉘는 작업(세 단계 이상)이면 시작할 때 이 툴로 할 일 목록을 만들고 진행하면서 갱신한다. 개발자 화면에 그대로 보인다. 매번 목록 전체를 보낸다. 지금 하는 일 하나만 in_progress로, 끝난 일은 바로 done으로 바꾼다. 한두 단계로 끝나는 일에는 쓰지 않는다.',
    parameters: {
      type: 'object',
      properties: {
        items: {
          type: 'array',
          maxItems: TODO_MAX_ITEMS,
          items: {
            type: 'object',
            properties: {
              text: { type: 'string', description: '할 일(짧은 명령문)' },
              status: { type: 'string', enum: [...STATUSES] },
            },
            required: ['text', 'status'],
          },
        },
      },
      required: ['items'],
    },
    async run(args) {
      const items = parseTodos(args);
      onChange(items);
      return formatTodos(items);
    },
  };
}
