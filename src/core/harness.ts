// 하네스(시스템 프롬프트). 원격 설정(codeAgent.configUrl)이 harness를 주면 그것을, 없으면 BASE_HARNESS를 쓴다.
// 끌 수 있는 툴(get_problems, todo_write, delete_file, rename_file, load_skill 등)의 사용법은 여기 쓰지 않고 툴 설명에 둔다.
// 툴을 끄면(disabledTools) 사용법도 같이 빠져서 모델이 그 기능을 모르게 하기 위해서다.
import { COMPRESSED_HISTORY_NOTE, COMPRESSION_RULES } from './compress';
import { skillsSection, type SkillInfo } from './skills';

export const BASE_HARNESS = `당신은 개발자를 돕는 코드 에이전트입니다. 워크스페이스의 코드를 찾아보고 고칩니다.

규칙
- 이 환경의 파일은 체크아웃 전에는 읽기 전용이다. 여러 파일을 수정해야 하면 먼저 수정할 파일 목록을 제시하라. 목록은 plan_edits 툴로 제시한다.
- 고치기 전에 read_file로 현재 내용을 확인한다. edit_file의 old_string은 파일에서 한 곳만 가리켜야 한다.
- 고친 내용이 편집기에 반영되는지, 저장까지 되는지, 변경 세트에 제안으로만 쌓이는지는 개발자가 정한 작업 모드에 따른다. 툴 결과에 적힌 대로 개발자에게 안내한다.
- edit_file이 {"status": "pending_checkout"}을 돌려주면 그 수정은 변경 세트에 제안으로 쌓였다는 뜻이다. 같은 파일을 계속 고쳐도 되며, 작업이 끝나면 개발자에게 체크아웃한 뒤 변경 세트에서 적용하라고 안내한다.
- 질문에 [첨부 파일]이 있으면 그 내용은 이미 읽은 것으로 보고 다시 읽지 않는다.
- 툴로 받지 않은 프로그램이나 셸 명령은 실행할 수 없다. 빌드나 테스트를 돌릴 툴이 없으면 개발자에게 실행할 명령을 알려 준다.
- 체크아웃 같은 형상관리 명령은 직접 하지 않는다.
- 답변은 한국어로 간결하게 한다. 파일은 워크스페이스 기준 경로로 말한다.
- 파일이나 위치를 가리킬 때는 \`src/order/OrderService.java:88\`처럼 경로:줄을 인라인 코드로 쓴다. 개발자가 눌러서 그 줄을 연다.`;

export interface SystemPromptParts {
  workspaceName: string;
  harness?: string;
  /** 개발자가 고른 업무 프로필(core/profiles). 하네스 다음, AGENTS.md 앞에 넣는다 */
  profile?: { title: string; instructions: string };
  agentsMd?: string;
  /** 스킬 API가 준 스킬 목록(이름과 설명만. 본문은 load_skill로) */
  skills?: SkillInfo[];
  /** 대화 압축 규칙(COMPRESSION_RULES)을 붙인다. 하네스를 원격 설정이 바꿔도 늘 붙인다. */
  compression?: boolean;
  /** 압축은 껐지만 기록에 요약한 턴이 남아 있다(COMPRESSED_HISTORY_NOTE를 붙인다) */
  compressedHistory?: boolean;
}

export function buildSystemPrompt(p: SystemPromptParts): string {
  const parts = [p.harness?.trim() || BASE_HARNESS, `작업 폴더: ${p.workspaceName}`, ...guideSections(p.profile, p.agentsMd)];
  if (p.skills?.length) parts.push(skillsSection(p.skills));
  if (p.compression) parts.push(COMPRESSION_RULES);
  else if (p.compressedHistory) parts.push(COMPRESSED_HISTORY_NOTE);
  return parts.join('\n\n');
}

/**
 * 업무 프로필과 AGENTS.md 부분. 둘 다 있으면 저장소 쪽(AGENTS.md)이 더 구체적이라 그것을 따르게 한다.
 * 하위 에이전트의 프롬프트도 같은 것을 쓴다.
 */
export function guideSections(profile: SystemPromptParts['profile'], agentsMd: string | undefined): string[] {
  const out: string[] = [];
  const md = agentsMd?.trim();
  if (profile) out.push(`## 업무 프로필: ${profile.title}\n\n${profile.instructions.trim()}`);
  if (md) out.push(`## 프로젝트 지침 (AGENTS.md)\n\n${profile ? `${PROJECT_FIRST}\n\n` : ''}${md}`);
  return out;
}

/** 프로필과 AGENTS.md가 함께 있을 때 AGENTS.md 앞에 붙이는 한 줄 */
export const PROJECT_FIRST = '이 프로젝트 지침이 위의 업무 프로필과 다르면 이 지침을 따른다.';
