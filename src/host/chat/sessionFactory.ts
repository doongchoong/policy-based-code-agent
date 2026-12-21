import * as fs from 'node:fs';
import { Agent, pickTools, toolAllowed, type Tool, type ToolPolicy } from '../../core/agent';
import { errorText } from '../../core/async';
import { createCodeNavTools } from '../../core/codeNav';
import { buildSystemPrompt, type SystemPromptParts } from '../../core/harness';
import { tokenGetterFor } from '../../core/llm';
import { McpClient, toAgentTools, type HttpOptions } from '../../core/mcp';
import { createOpenFileTool } from '../../core/openFile';
import { PathGuard } from '../../core/pathGuard';
import { filterByProfile, type Profile } from '../../core/profiles';
import { effectiveEditMode, type EditMode } from '../../core/policy/edit';
import { resolveContextWindow } from '../../core/settings';
import { fetchSkillBody, fetchSkillIndex, loadSkillTool, type SkillIndex } from '../../core/skills';
import { buildSubagentPrompt, createSubagentTool, SUBAGENT_TOOL, subagentTools } from '../../core/subagent';
import { todoTool } from '../../core/todos';
import { abortError } from '../../core/types';
import type { ChangeSet } from '../changeSet';
import type { CheckoutPrompter } from '../checkout';
import type { AgentConfig, LocalConfig } from '../config';
import type { Folder, Ide } from '../ide';
import { HostEditorOpener } from '../openFile';
import { createProblemsTool } from '../problems';
import { findProgram } from '../exec';
import type { RunConfirmPrompter } from '../runConfirm';
import { availableExec, createRunTool, withRunConfirm } from '../runTask';
import { createLocalTools } from '../tools';
import type { EditModeView } from './editModeView';
import type { ProfileView } from './profileView';
import type { PanelPort } from './panelPort';
import { statusMessage, type ChatState, type Conversation, type Session } from './state';
import type { UsageView } from './usageView';

const AGENTS_MD_MAX = 20000;

export interface SessionFactoryDeps {
  port: PanelPort;
  ide: Ide;
  config: LocalConfig;
  state: ChatState;
  changes: ChangeSet;
  checkout: CheckoutPrompter;
  runConfirm: RunConfirmPrompter;
  editMode: EditModeView;
  profiles: ProfileView;
  usage: UsageView;
}

/**
 * 대화의 첫 질문 때 세션을 만든다: 원격 설정 → 경로 검사 → 툴(로컬·스킬·MCP·하위 에이전트, 정책으로 거름) →
 * 시스템 프롬프트 → Agent. 다시 연 대화면 저장해 둔 기록을 잇는다.
 */
export class SessionFactory {
  constructor(private readonly d: SessionFactoryDeps) {}

  async start(folder: Folder, token: string | undefined, signal: AbortSignal, convo: Conversation): Promise<Session> {
    const { ide, editMode } = this.d;
    const { log } = ide;
    const config = await this.d.config.load(token, { signal, log: (line) => log.info(line) });
    // 업무 프로필: 새 대화는 개발자가 고른 것(워크스페이스마다 기억), 다시 연 대화는 그 대화가 시작할 때 쓴 것.
    // 지침을 더하고 보여 줄 스킬·실행 작업을 좁히기만 한다.
    const profile = this.d.profiles.pick(config.profiles ?? [], convo.profile);
    const guide = profile ? { title: profile.title, instructions: profile.instructions } : undefined;
    const guard = new PathGuard(folder.root, config.blockedPaths);
    // 할 수 있는 일: 원격 설정이 목록을 주면 그것만, 없으면 전부(끈 툴은 빼고).
    const policy: ToolPolicy = { allowed: config.allowedTools, disabled: config.disabledTools };
    const has = (name: string) => toolAllowed(name, policy);
    // 작업 모드: 이 대화의 정책을 씌워, 고칠 때마다 지금 로컬 설정을 읽는다(대화 중에 바꾸면 다음 편집부터).
    const modeBefore = editMode.adoptPolicy(config.editPolicy);
    const mode = () => effectiveEditMode(this.d.config.settings().editMode, config.editPolicy);
    const local = createLocalTools({
      guard,
      root: folder.root,
      docs: ide.docs,
      files: ide.files,
      changes: this.d.changes,
      checkout: this.d.checkout,
      suggestOnly: this.d.state.suggestOnly,
      has,
      mode,
    });
    const nav = ide.navigator(guard);
    local.push(
      createProblemsTool(ide.problems, guard),
      // 할 일 목록은 화면에 바로 보이고 대화 기록에도 남는다(다시 열면 마지막 목록이 보인다).
      todoTool((items) => this.d.port.post({ type: 'todos', items })),
      // 코드 탐색: 툴 형식은 core, 조회는 IDE 언어 지원(IDE가 못 하면 주지 않는다)
      ...(nav ? createCodeNavTools(nav, has) : []),
      // 개발자가 열어 달라고 한 파일·위치를 편집기에 띄운다(화면만 바꿈).
      createOpenFileTool(new HostEditorOpener(guard, ide.docs, ide.workbench)),
    );
    // 실행 권한(원격 설정의 exec): PC에 도구가 없는 작업은 빼고 개발자에게 알린다.
    const run = this.runTool(config, folder.root, guard, mode, profile);
    if (run) local.push(run);
    // 끈 로컬 툴과 하위 에이전트 툴의 이름도 MCP 툴이 쓰지 못하게 잡아 둔다.
    const ext = await this.loadServerTools(config, signal, convo.id, new Set([...local.map((t) => t.name), SUBAGENT_TOOL]), policy, mode, profile);
    // 허용하지 않은 툴은 모델에게 주지 않는다(툴 목록에 없으면 모델은 그런 기능이 있는 줄 모른다).
    const { tools, dropped } = pickTools([...local, ...ext.tools], policy);
    editMode.sessionTools(
      tools.some((t) => t.name === 'edit_file' || t.name === 'write_file'),
      modeBefore,
    );
    const agentsMd = readAgentsMd(guard);
    const hooks: Session['hooks'] = {};
    // 하위 에이전트: 이 대화에서 쓸 수 있는 읽기 전용 툴만 준다.
    const subTools = subagentTools(tools);
    if (has(SUBAGENT_TOOL) && subTools.length) {
      tools.push(
        createSubagentTool({
          chat: () => {
            if (!hooks.chat) throw new Error('하위 에이전트를 부를 수 없습니다(진행 중인 질문이 없음).');
            return hooks.chat;
          },
          tools: subTools,
          systemPrompt: buildSubagentPrompt(folder.name, agentsMd, guide),
          maxIterations: config.maxIterations,
          maxToolResultChars: config.maxToolResultChars,
          onToolStart: (c) => hooks.subToolStart?.(c),
          onToolEnd: (c, r, e) => hooks.subToolEnd?.(c, r, e),
        }),
      );
    }
    if (config.allowedTools) log.info(`할 수 있는 일(원격 설정): ${config.allowedTools.join(', ') || '없음'}`);
    if (dropped.length) log.info(`모델에게 주지 않는 툴: ${dropped.join(', ')}`);
    const prompt: SystemPromptParts = {
      workspaceName: folder.name,
      harness: config.harness,
      ...(guide ? { profile: guide } : {}),
      agentsMd,
      skills: ext.skills?.skills,
    };
    // 다시 연 대화면 저장해 둔 기록을 잇는다. 시스템 프롬프트는 지금 설정(하네스·AGENTS.md·압축)으로 만든다.
    const restored = convo.restored;
    const agent = new Agent(
      buildSystemPrompt({ ...prompt, compression: config.compression, compressedHistory: restored?.summarized }),
      { compress: config.compression, history: restored?.history, summarized: restored?.summarized },
    );
    if (restored) log.info(`저장해 둔 대화를 이어감: 메시지 ${restored.history.length}개`);
    const session: Session = {
      id: convo.id,
      agent,
      config,
      guard,
      folder,
      prompt,
      tools,
      skillsVersion: ext.skills?.version,
      ...(profile ? { profile: profile.name } : {}),
      toolLabels: ext.labels,
      // 다시 연 대화면 저장해 둔 크기에서 시작한다(한도를 넘은 대화면 첫 요청부터 막는다).
      usage: convo.usage,
      hooks,
    };
    // 대화가 끝까지 같은 프로필을 쓰도록 적어 둔다(저장해 두고 다시 열 때 읽는다). 칩도 이 대화의 것으로.
    convo.profile = profile?.name ?? '';
    this.d.profiles.post();
    this.d.port.post(statusMessage(session));
    // 컨텍스트 크기는 기다리지 않고 찾는다(못 찾으면 패널은 토큰 수만 보여 줌). 크기를 아는 대화는 첫 요청 전에 기다린다.
    session.usage.start(
      () => resolveContextWindow(config, token, { log: (line) => log.info(line) }),
      (limit) => {
        log.info(
          `세션 한도: ${limit.size ? `${limit.size}토큰(${{ policy: '정책', setting: '로컬 설정', model: '모델 크기', none: '' }[limit.source]})` : '모름'}` +
            (limit.modelSize ? `, 모델 크기 ${limit.modelSize}토큰` : ''),
        );
        if (this.d.state.isCurrent(session)) this.d.usage.post(convo);
      },
    );
    return session;
  }

  /** 실행 툴(run_task). 실행 권한이 꺼져 있거나 PC에 도구가 하나도 없으면 undefined */
  private runTool(config: AgentConfig, root: string, guard: PathGuard, mode: () => EditMode, profile: Profile | undefined): Tool | undefined {
    if (config.exec.level === 'off') return undefined;
    const { log } = this.d.ide;
    // 업무 프로필이 정한 작업만 보여 준다(권한은 그대로, 보이는 것만 좁힘).
    const shown = filterByProfile(config.exec.tasks, profile?.tasks);
    if (shown.missing.length) log.warn(`업무 프로필(${profile?.name})의 실행 작업 가운데 정책에 없는 것: ${shown.missing.join(', ')}`);
    const { exec, missing } = availableExec({ ...config.exec, tasks: shown.kept }, (name) => findProgram(name, root));
    for (const m of missing) {
      log.warn(`실행 권한: ${m.what}에 필요한 도구가 없음: ${m.tools.join(', ')}`);
      this.d.port.notice(`${m.what}에 필요한 도구(${m.tools.join(', ')})를 PC에서 찾지 못해 모델에게 주지 않습니다. 도구를 설치하거나 관리자에게 문의하세요.`);
    }
    const tool = createRunTool({
      root,
      guard,
      exec,
      changes: this.d.changes,
      confirm: this.d.runConfirm,
      mode,
      maxChars: config.maxToolResultChars,
      notify: (text) => this.d.port.notice(text),
    });
    log.info(
      tool
        ? `실행 권한: ${exec.level === 'tasks' ? `작업 ${exec.tasks.map((t) => t.name).join(', ')}` : `명령(${exec.allow.join(', ')})`}${exec.confirm ? ', 매번 확인' : ''}`
        : '실행 권한: 쓸 수 있는 작업이 없어 실행 툴을 주지 않음',
    );
    return tool;
  }

  /**
   * 스킬 목록(skillsUrl)과 MCP 툴 목록(mcpUrl의 tools/list)을 함께 받는다. 대화마다 첫 질문 때 한 번.
   * 받지 못하면 알리고 그것 없이 진행한다(로컬 툴은 그대로).
   */
  private async loadServerTools(
    config: AgentConfig,
    signal: AbortSignal,
    sessionId: string,
    reserved: Set<string>,
    policy: ToolPolicy,
    mode: () => EditMode,
    profile: Profile | undefined,
  ): Promise<{ skills?: SkillIndex; tools: Tool[]; labels: Record<string, string> }> {
    const { port } = this.d;
    const { log, tokens } = this.d.ide;
    const out: { skills?: SkillIndex; tools: Tool[]; labels: Record<string, string> } = { tools: [], labels: {} };
    // load_skill을 허용하지 않으면 스킬 목록도 받지 않는다(목록만 있고 읽을 툴이 없으면 모델이 헛걸음한다).
    const skillsUrl = toolAllowed('load_skill', policy) ? config.skillsUrl : '';
    if (!skillsUrl && !config.mcpUrl) return out;
    port.post({ type: 'phase', text: '스킬·MCP 툴 목록 받는 중…' });
    // 토큰은 LLM API와 같은 출처인 주소에만, 요청할 때마다 받아 보낸다(대화 중에 토큰이 바뀌어도 따라간다).
    const httpFor = (url: string): HttpOptions => ({ ...http, token: tokenGetterFor(config.llmUrl, () => tokens.get(), url) });
    const http: HttpOptions = {
      headers: config.sessionHeader ? { [config.sessionHeader]: sessionId } : undefined,
      userAgent: this.d.ide.userAgent,
      timeoutMs: config.requestTimeoutSec * 1000,
    };
    const mcp = config.mcpUrl ? new McpClient(config.mcpUrl, httpFor(config.mcpUrl)) : undefined;
    const skillsHttp = httpFor(skillsUrl);
    const t = Date.now();
    const [skills, mcpTools] = await Promise.allSettled([
      skillsUrl ? fetchSkillIndex(skillsUrl, skillsHttp, signal) : Promise.resolve(undefined),
      mcp ? mcp.listTools(signal) : Promise.resolve(undefined),
    ]);
    if (signal.aborted) throw abortError();

    if (skills.status === 'fulfilled' && skills.value) {
      // 업무 프로필이 정한 스킬만 보여 준다. load_skill도 이 목록 밖은 읽지 않는다.
      const shown = filterByProfile(skills.value.skills, profile?.skills);
      if (shown.missing.length) log.warn(`업무 프로필(${profile?.name})의 스킬 가운데 받은 목록에 없는 것: ${shown.missing.join(', ')}`);
      skills.value.skills = shown.kept;
      out.skills = skills.value;
      if (skills.value.skills.length) {
        out.tools.push(loadSkillTool(skills.value.skills, (name, s) => fetchSkillBody(skillsUrl, name, skillsHttp, s)));
        reserved.add('load_skill');
        out.labels.load_skill = '스킬 읽기';
      }
      log.info(`스킬 ${skills.value.skills.length}개 (버전 ${skills.value.version ?? '없음'})`);
    } else if (skills.status === 'rejected') {
      log.warn(`스킬 목록 실패: ${errorText(skills.reason)}`);
      port.notice('스킬 목록을 받지 못해 스킬 없이 진행합니다.');
    }

    if (mcp && mcpTools.status === 'fulfilled' && mcpTools.value) {
      const { tools, skipped } = toAgentTools(mcp, mcpTools.value, reserved);
      for (const info of mcpTools.value) if (info.title && !skipped.includes(info.name)) out.labels[info.name] = info.title;
      // 읽기 전용이라고 밝히지 않은 툴(시험 실행)은 run_task와 같은 기준으로 돌리기 전에 묻는다.
      const confirm = { confirm: this.d.runConfirm, mode, policy: config.exec.confirm };
      out.tools.push(...tools.map((t) => (t.readOnly ? t : withRunConfirm(t, out.labels[t.name] ?? t.name, confirm))));
      log.info(`MCP 툴 ${tools.length}개: ${tools.map((x) => x.name).join(', ') || '없음'}`);
      if (skipped.length) log.warn(`이름이 겹치거나 규격에 맞지 않아 뺀 MCP 툴: ${skipped.join(', ')}`);
    } else if (mcpTools.status === 'rejected') {
      log.warn(`MCP 툴 목록 실패: ${errorText(mcpTools.reason)}`);
      port.notice('MCP 툴 목록을 받지 못해 로컬 툴만으로 진행합니다.');
    }
    log.info(`스킬·MCP 목록 받음 (${Date.now() - t}ms)`);
    return out;
  }
}

function readAgentsMd(guard: PathGuard): string | undefined {
  try {
    const r = guard.resolve('AGENTS.md');
    if (!r.exists) return undefined;
    return fs.readFileSync(r.abs, 'utf8').slice(0, AGENTS_MD_MAX);
  } catch {
    return undefined;
  }
}
