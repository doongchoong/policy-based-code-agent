import * as fs from 'node:fs';
import * as path from 'node:path';
import type { MessageRouter } from '../../core/messageRouter';
import { isProfileInfoList, keptProfile, pickProfile, profileInfo, type Profile, type ProfileInfo } from '../../core/profiles';
import type { Log } from '../ide';
import type { PanelPort } from './panelPort';
import type { ChatFeature, Conversation } from './state';

/** 워크스페이스마다 기억하는 것(대화 저장 폴더의 profile.json) */
interface Stored {
  /** 개발자가 고른 프로필 이름. '' = 프로필 없음, 없으면 고른 적 없음 */
  chosen?: string;
  /** 마지막으로 받은 프로필 목록(지침은 빼고). 없으면 아직 받은 적 없음 */
  known?: ProfileInfo[];
}

const FILE = 'profile.json';
/** 로그에 남길 까닭 */
const WHY: Record<string, string> = { chosen: '고름', default: '기본 프로필', only: '하나뿐', none: '프로필 없음 고름', unchosen: '고르지 않음' };

/** 프로필 칩이 보는 화면의 대화 */
export interface ProfileChat {
  /** 화면에 떠 있는 대화 */
  convo(): Conversation;
  /** 답변 중인지(답변 중에는 바꾸지 않는다) */
  busy(): boolean;
  /** 새 대화를 연다 */
  newChat(): void;
}

/**
 * 업무 프로필 칩과 고르기. 대화는 시작할 때의 프로필을 끝까지(다시 열어도) 쓰고, 칩은 화면에 떠 있는 대화의 프로필을 보여 준다.
 * 질문한 대화에서 다른 프로필을 고르면 그 프로필로 새 대화를 연다(질문 전의 빈 대화면 그 대화에 쓴다).
 * 고른 것은 워크스페이스마다 기억하고 새 대화에 쓴다.
 * 목록은 대화를 시작할 때 받은 원격 설정에서 얻고, 받은 적이 없으면 패널을 열 때 미리 받아 둔다(첫 질문 전에 고를 수 있게).
 * 원격 설정 주소나 토큰이 바뀌면 예전 목록을 버리고 다시 받는다.
 * 어떤 프로필을 쓸지는 core/profiles의 pickProfile·keptProfile이 정한다. 프로필은 권한을 바꾸지 않는다.
 */
export class ProfileView implements ChatFeature {
  private stored?: Stored;
  /** 목록을 받는 곳(원격 설정 주소·토큰)이 바뀔 때마다 늘린다. 바뀌기 전에 보낸 요청의 답은 버린다 */
  private source = 0;
  /** 미리 받는 중인 요청의 source(같은 곳에 두 번 보내지 않게) */
  private fetching?: number;
  /** 고르지 않았다는 알림은 한 번만 */
  private toldUnchosen = false;

  constructor(
    private readonly port: PanelPort,
    private readonly log: Log,
    private readonly storageDir: string | undefined,
    private readonly chat: ProfileChat,
    /** 원격 설정에서 프로필 목록만 받는다. 못 받으면 undefined */
    private readonly fetchList: () => Promise<Profile[] | undefined>,
  ) {}

  register(router: MessageRouter): void {
    router.on('setProfile', (m) => (typeof m.name === 'string' ? this.set(m.name) : undefined));
  }

  /** 패널을 새로 그릴 때. 목록을 받은 적이 없으면 미리 받아 둔다. */
  ready(): void {
    this.post();
    if (this.read().known === undefined) this.prefetch();
  }

  /** 원격 설정 주소나 토큰이 바뀌었을 때: 예전 서버(사람)의 목록을 버리고 다시 받는다. 고른 이름은 남긴다. */
  sourceChanged(): void {
    this.source++;
    const { known, ...rest } = this.read();
    if (known !== undefined) this.write(rest);
    this.post();
    this.prefetch();
  }

  private prefetch(): void {
    const source = this.source;
    if (this.fetching === source) return;
    this.fetching = source;
    void this.fetchList()
      .then((list) => {
        // 그사이 받는 곳이 바뀌었거나 대화를 시작하며 이미 받았으면 버린다.
        if (!list || source !== this.source || this.read().known !== undefined) return;
        this.remember(list);
        this.post();
      })
      .catch((e) => this.log.warn(`업무 프로필 목록을 미리 받지 못함: ${String(e)}`))
      .finally(() => {
        if (this.fetching === source) this.fetching = undefined;
      });
  }

  /**
   * 대화를 시작할 때: 받은 목록을 기억하고 이 대화에 쓸 프로필을 정한다.
   * kept는 다시 연 대화가 시작할 때 쓴 프로필 이름('' = 프로필 없이). 그 프로필이 목록에 있으면 그대로 쓴다.
   */
  pick(profiles: readonly Profile[], kept?: string): Profile | undefined {
    this.remember(profiles);
    const keep = keptProfile(profiles, kept);
    const next = pickProfile(profiles, this.read().chosen);
    const profile = keep ? keep.profile : next.profile;
    this.post();
    if (profiles.length || kept) this.log.info(`업무 프로필: ${profile?.name ?? '없음'}(${keep ? '이 대화가 쓰던 것' : WHY[next.why]})`);
    if (kept && !keep) {
      this.port.notice(`이 대화를 시작할 때 쓴 업무 프로필(${kept})을 서버가 더 주지 않아, ${profile ? `지금 고른 프로필(${profile.title})로` : '공통 지침만으로'} 이어 갑니다.`);
    } else if (!keep && next.why === 'unchosen' && !this.toldUnchosen) {
      this.toldUnchosen = true;
      this.port.notice('업무 프로필을 고르지 않아 공통 지침만으로 시작합니다. 위쪽의 "프로필 고르기"에서 고르면 그 프로필로 새 대화를 엽니다.');
    }
    return profile;
  }

  /**
   * 패널의 프로필 칩. 목록이 비면 패널은 칩을 숨긴다.
   * current는 화면의 대화가 쓰는(질문 전이면 쓸) 프로필 이름('' = 없음), started는 그 대화에서 질문했는지(고르면 새 대화를 여는지).
   */
  post(): void {
    const { known = [] } = this.read();
    const { profile, why } = this.current(known);
    this.port.post({ type: 'profiles', profiles: known, current: profile?.name ?? '', why, started: this.chat.convo().turns > 0 });
  }

  /** 화면의 대화에 쓰는 프로필: 질문한 대화는 그 대화가 시작할 때 쓴 것(목록에 남아 있으면), 아니면 고른 것 */
  private current(known: readonly ProfileInfo[]): { profile?: ProfileInfo; why: string } {
    const convo = this.chat.convo();
    const keep = convo.turns > 0 ? keptProfile(known, convo.profile) : undefined;
    return keep ? { profile: keep.profile, why: 'kept' } : pickProfile(known, this.read().chosen);
  }

  /** 패널에서 고르면 기억한다. 질문한 대화에서 다른 프로필을 골랐으면 그 프로필로 새 대화를 연다. */
  private set(name: string): void {
    const known = this.read().known ?? [];
    if (name !== '' && !known.some((p) => p.name === name)) return;
    // 답변 중에는 바꾸지 않는다(패널은 칩을 막아 둔다). 늦게 온 것이면 칩을 되돌린다.
    if (this.chat.busy()) return this.post();
    const same = (this.current(known).profile?.name ?? '') === name;
    this.write({ ...this.read(), chosen: name });
    if (this.chat.convo().turns > 0 && !same) this.chat.newChat();
    else this.post();
  }

  private remember(profiles: readonly Profile[]): void {
    const known = profiles.map(profileInfo);
    if (JSON.stringify(known) !== JSON.stringify(this.read().known)) this.write({ ...this.read(), known });
  }

  private read(): Stored {
    if (this.stored) return this.stored;
    this.stored = {};
    if (!this.storageDir) return this.stored;
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(path.join(this.storageDir, FILE), 'utf8'));
      const o = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      if (typeof o.chosen === 'string') this.stored.chosen = o.chosen;
      if (isProfileInfoList(o.known)) this.stored.known = o.known.map(profileInfo);
    } catch {
      // 없거나 깨졌으면 고른 적 없는 것으로 본다.
    }
    return this.stored;
  }

  private write(next: Stored): void {
    this.stored = next;
    if (!this.storageDir) return;
    try {
      fs.mkdirSync(this.storageDir, { recursive: true });
      fs.writeFileSync(path.join(this.storageDir, FILE), JSON.stringify(next));
    } catch (e) {
      this.log.warn(`업무 프로필을 저장하지 못함: ${String(e)}`);
    }
  }
}
