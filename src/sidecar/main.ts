// 사이드카: IDE(이클립스 플러그인)가 띄우는 Node 프로세스. stdio로 JSON-RPC를 주고받으며 VS Code와 같은 채팅 호스트를 돌린다.
//   IDE → 사이드카: initialize, panel/message(화면이 보낸 메시지), 편집기·설정·문서 상태 알림
//   사이드카 → IDE: panel/post(화면에 보낼 메시지), log, 문서·비교 화면·토큰 같은 IDE 기능 요청
// 규격: docs/sidecar-protocol.md. stdout은 프로토콜만 쓰므로 콘솔 출력은 stderr로 돌린다.
import { ChangeSet } from '../host/changeSet';
import { ChatHost } from '../host/chatHost';
import { createRemoteIde, type InitializeParams } from './remoteIde';
import { RpcPeer } from './rpc';

/** 사이드카 규격 버전. 바뀌면 IDE 쪽도 함께 바꾼다. */
export const PROTOCOL_VERSION = 1;

/** 이보다 낮은 Node에서는 돌지 않는다(ES2022, AbortSignal 등). IDE는 stderr의 이 글을 사용자에게 보여 준다. */
const MIN_NODE = 18;
if (Number(process.versions.node.split('.')[0]) < MIN_NODE) {
  process.stderr.write(`Node ${MIN_NODE} 이상이 필요합니다(지금 ${process.version}).\n`);
  process.exit(3);
}

for (const k of ['log', 'info', 'debug', 'warn'] as const) {
  console[k] = (...args: unknown[]) => process.stderr.write(`${args.map(String).join(' ')}\n`);
}

const peer = new RpcPeer(process.stdin, process.stdout);
let host: ChatHost | undefined;

peer
  .onRequest('initialize', (p) => {
    if (host) throw new Error('이미 initialize를 받았습니다.');
    const ide = createRemoteIde(peer, p as InitializeParams);
    const changes = new ChangeSet(ide.docs, ide.workbench);
    host = new ChatHost(ide, changes);
    // 화면은 IDE가 들고 있다. 화면에 보낼 메시지는 모두 panel/post로 넘긴다.
    host.connect((msg) => peer.notify('panel/post', { message: msg }));
    ide.log.info(`사이드카 시작: Node ${process.version}, 작업 폴더 ${ide.folder()?.root ?? '없음'}`);
    return { protocol: PROTOCOL_VERSION, node: process.version };
  })
  .onNotification('panel/message', (p) => host?.onMessage(p.message))
  // 화면을 새로 만들었으면(뷰를 닫았다 열기 등) 다시 붙인다. 화면이 ready를 보내면 지금 상태를 다시 그린다.
  .onNotification('panel/reset', () => host?.connect((msg) => peer.notify('panel/post', { message: msg })))
  .onRequest('host/newChat', () => host?.newChat())
  .onRequest('host/attachFromEditor', () => host?.attachFromEditor())
  .onRequest('shutdown', () => {
    host?.dispose();
    host = undefined;
    setImmediate(() => process.exit(0));
    return {};
  });

// IDE가 죽으면(stdin이 닫힘) 같이 끝난다.
process.stdin.on('end', () => process.exit(0));
