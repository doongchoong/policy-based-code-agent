// 서브에이전트(하위 에이전트). 넓게 찾아봐야 하는 조사를 새 대화로 따로 돌리고 결론만 돌려받는다.
// 조사하며 읽은 파일 내용은 하위 대화에만 남고 본 대화에는 보고만 들어가서, 본 대화가 짧게 유지된다.
// 하위 에이전트는 읽기 전용 툴(Tool.readOnly)만 쓰고, 파일을 고치거나 다시 하위 에이전트를 부르지 못한다.
// IDE에 의존하지 않는다.
import { Agent, type ChatFn, type Tool } from './agent';
import { guideSections, type SystemPromptParts } from './harness';
import { abortError, type ToolCall } from './types';

export const SUBAGENT_TOOL = 'explore';
/** 하위 에이전트 한 번이 모델을 부르는 최대 횟수(설정의 maxIterations가 더 작으면 그것) */
export const SUBAGENT_MAX_ITERATIONS = 20;

export const SUBAGENT_HARNESS = `당신은 상위 코드 에이전트가 맡긴 조사를 하는 하위 에이전트입니다. 워크스페이스의 코드를 찾아보고 결론을 보고합니다.

규칙
- 파일을 고칠 수 없다. 주어진 읽기·검색 툴만 쓴다.
- 맡은 질문에 답하는 데 필요한 만큼만 찾아본다. 같은 파일을 여러 번 통째로 읽지 않는다.
- 끝나면 보고만 쓴다: 찾은 사실과 근거 위치(경로:줄), 확인하지 못한 것. 파일 내용은 꼭 필요한 몇 줄만 옮긴다.
- 상위 에이전트는 이 보고만 본다. 상위 대화의 내용은 모르므로, 맡은 글에 없는 것은 추측하지 말고 모른다고 쓴다.
- 보고는 한국어로 간결하게 한다.`;

export function buildSubagentPrompt(workspaceName: string, agentsMd?: string, profile?: SystemPromptParts['profile']): string {
  return [SUBAGENT_HARNESS, `작업 폴더: ${workspaceName}`, ...guideSections(profile, agentsMd)].join('\n\n');
}

/** 하위 에이전트가 쓸 툴: 읽기 전용이고, 하위 에이전트 툴 자신은 뺀다. */
export function subagentTools(tools: readonly Tool[]): Tool[] {
  return tools.filter((t) => t.readOnly === true && t.name !== SUBAGENT_TOOL);
}

export interface SubagentOptions {
  /** 모델 요청. 본 대화와 같은 함수를 쓴다(실행 기록·로그에 같이 남는다). 부를 때 정해지므로 함수로 받는다. */
  chat: () => ChatFn;
  /** 하위 에이전트가 쓸 툴(subagentTools로 고른 것) */
  tools: Tool[];
  systemPrompt: string;
  maxIterations: number;
  maxToolResultChars: number;
  /** 화면 진행 표시와 실행 기록용 */
  onToolStart?(call: ToolCall): void;
  onToolEnd?(call: ToolCall, result: string, isError: boolean): void;
}

export function createSubagentTool(o: SubagentOptions): Tool {
  const names = o.tools.map((t) => t.name).join(', ');
  return {
    name: SUBAGENT_TOOL,
    description: `넓게 찾아봐야 하는 조사를 하위 에이전트에게 맡기고 결론만 받는다. 예: 어떤 값이 어디서 만들어져 어디까지 전달되는지, 어떤 규칙이 구현된 곳을 모두 찾기. 하위 에이전트는 읽기·검색 툴(${names})만 쓰고 파일을 고치지 않는다. 이 대화를 모르므로 task에 배경(관련 경로·이름, 찾을 것, 원하는 보고 형식)을 모두 적는다. 파일 한두 개만 보면 되는 일은 맡기지 말고 직접 한다. 조사하며 읽은 내용은 이 대화에 남지 않고 보고만 남아 대화가 짧게 유지된다.`,
    parameters: {
      type: 'object',
      properties: {
        task: { type: 'string', description: '맡길 조사. 배경과 찾을 것, 보고 형식을 구체적으로' },
      },
      required: ['task'],
    },
    async run(args, signal) {
      const task = typeof args.task === 'string' ? args.task.trim() : '';
      if (!task) throw new Error('task 인자(맡길 조사 내용)가 필요합니다.');
      const agent = new Agent(o.systemPrompt);
      let report = '';
      let calls = 0;
      const outcome = await agent.run(task, {
        chat: o.chat(),
        tools: o.tools,
        maxIterations: Math.min(o.maxIterations, SUBAGENT_MAX_ITERATIONS),
        maxToolResultChars: o.maxToolResultChars,
        signal,
        events: {
          onTurnEnd: (content) => {
            report = content;
          },
          onToolStart: (c) => {
            calls++;
            o.onToolStart?.(c);
          },
          onToolEnd: (c, result, isError) => o.onToolEnd?.(c, result, isError),
        },
      });
      if (outcome === 'aborted') throw abortError();
      const body = report.trim() || '(하위 에이전트가 보고를 쓰지 못했습니다.)';
      const cut =
        outcome === 'max_iterations'
          ? `\n(하위 에이전트가 반복 상한 ${Math.min(o.maxIterations, SUBAGENT_MAX_ITERATIONS)}회에 닿아 멈췄습니다. 보고가 불완전할 수 있습니다.)`
          : '';
      return `[하위 에이전트 보고 · 툴 ${calls}번 사용]\n${body}${cut}`;
    },
  };
}
