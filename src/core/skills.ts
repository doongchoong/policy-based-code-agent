// 스킬 API(Agent Skills 형식, SKILL.md). vscode에 의존하지 않는다.
//   GET {skillsUrl}          → { version, skills: [{ name, description }] }   시스템 프롬프트에는 이름과 설명만 넣는다.
//   GET {skillsUrl}/{name}   → SKILL.md 본문(글, 또는 { content })              모델이 load_skill로 필요할 때 읽는다.
// 확장은 스킬의 글만 읽고, 스킬에 딸린 스크립트 같은 것은 내려받거나 실행하지 않는다.
import { resolveToken } from './auth';
import type { Tool } from './agent';
import type { HttpOptions } from './mcp';

export interface SkillInfo {
  name: string;
  description: string;
}

export interface SkillIndex {
  version?: string;
  skills: SkillInfo[];
}

/** Agent Skills 이름 규칙(소문자·숫자·하이픈, 64자까지). URL에도 그대로 들어간다. */
export function isSkillName(v: unknown): v is string {
  return typeof v === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/.test(v);
}

const DESCRIPTION_MAX = 1024;

export function parseSkillIndex(raw: unknown): SkillIndex {
  const r = (raw ?? {}) as { version?: unknown; skills?: unknown };
  const skills: SkillInfo[] = [];
  const seen = new Set<string>();
  for (const s of Array.isArray(r.skills) ? (r.skills as Array<{ name?: unknown; description?: unknown }>) : []) {
    if (!isSkillName(s?.name) || seen.has(s.name) || typeof s.description !== 'string') continue;
    seen.add(s.name);
    skills.push({ name: s.name, description: s.description.trim().slice(0, DESCRIPTION_MAX) });
  }
  return { version: typeof r.version === 'string' ? r.version : undefined, skills };
}

/** 시스템 프롬프트에 넣는 스킬 목록 */
export function skillsSection(skills: SkillInfo[]): string {
  return [
    '## 스킬',
    '아래는 쓸 수 있는 스킬 목록입니다. 질문이 스킬 설명에 해당하면 답하기 전에 load_skill로 본문을 읽고 그 지침을 따르세요. 한 대화에서 같은 스킬을 다시 읽을 필요는 없습니다.',
    '',
    ...skills.map((s) => `- ${s.name}: ${s.description.replace(/\s+/g, ' ')}`),
  ].join('\n');
}

function timeout(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const t = AbortSignal.timeout(ms);
  return signal ? AbortSignal.any([signal, t]) : t;
}

async function headersFor(o: HttpOptions, accept: string): Promise<Record<string, string>> {
  const h: Record<string, string> = { Accept: accept, ...(o.headers ?? {}) };
  const token = await resolveToken(o.token);
  if (token) h.Authorization = `Bearer ${token}`;
  if (o.userAgent) h['User-Agent'] = o.userAgent;
  return h;
}

export async function fetchSkillIndex(skillsUrl: string, o: HttpOptions, signal?: AbortSignal): Promise<SkillIndex> {
  const res = await fetch(skillsUrl.replace(/\/+$/, ''), {
    headers: await headersFor(o, 'application/json'),
    signal: timeout(signal, o.timeoutMs),
  });
  if (!res.ok) throw new Error(`스킬 목록을 받지 못했습니다(${res.status}).`);
  return parseSkillIndex(await res.json());
}

export async function fetchSkillBody(skillsUrl: string, name: string, o: HttpOptions, signal?: AbortSignal): Promise<string> {
  if (!isSkillName(name)) throw new Error(`잘못된 스킬 이름입니다: ${String(name).slice(0, 80)}`);
  const res = await fetch(`${skillsUrl.replace(/\/+$/, '')}/${encodeURIComponent(name)}`, {
    headers: await headersFor(o, 'text/markdown, text/plain, application/json'),
    signal: timeout(signal, o.timeoutMs),
  });
  if (!res.ok) throw new Error(`스킬 본문을 받지 못했습니다(${res.status}): ${name}`);
  const text = await res.text();
  if ((res.headers.get('content-type') ?? '').includes('application/json')) {
    const j = JSON.parse(text) as { content?: unknown };
    if (typeof j?.content === 'string') return j.content;
  }
  return text;
}

/** load_skill 툴. 목록에 있는 스킬만 읽고, 한 대화 안에서는 한 번 받은 본문을 다시 쓴다. */
export function loadSkillTool(skills: SkillInfo[], fetchBody: (name: string, signal: AbortSignal) => Promise<string>): Tool {
  const names = new Set(skills.map((s) => s.name));
  const cache = new Map<string, string>();
  return {
    name: 'load_skill',
    description: '스킬의 본문(SKILL.md)을 읽습니다. 시스템 프롬프트의 "스킬" 목록에 있는 이름만 쓸 수 있습니다.',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', description: '스킬 이름(목록에 있는 그대로)' } },
      required: ['name'],
    },
    async run(args, signal) {
      const name = args.name;
      if (typeof name !== 'string' || !names.has(name)) {
        throw new Error(`없는 스킬입니다: ${String(name).slice(0, 80)}. 쓸 수 있는 스킬: ${[...names].join(', ')}`);
      }
      let body = cache.get(name);
      if (body === undefined) {
        body = await fetchBody(name, signal);
        cache.set(name, body);
      }
      return `# 스킬: ${name}\n\n${body}`;
    },
  };
}
