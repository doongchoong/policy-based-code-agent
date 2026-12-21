#!/usr/bin/env python3
"""정책 기반 코드 에이전트 서버 샘플: 게이트웨이. 파이썬 표준 라이브러리만 쓴다.

한 출처에서 확장의 요청과 개발자의 로그인 페이지를 받는다.
  GET  /login, POST /login      포털: SSO로 로그인한 개발자에게 개인 토큰을 발급한다
  GET  /config                  C1 원격 설정: 팀의 JSON 파일을 그대로 돌려준다
  GET  /v1/models               L1 모델 목록: LiteLLM에 묻고 모델 크기를 붙인다
  POST /v1/chat/completions     L2 모델 요청: 툴 이름을 정책과 맞춰 본 뒤 LiteLLM으로 넘기고 SSE를 흘려보낸다.
                                응답의 툴 호출도 정책과 맞춰 보고, 밖이면 확장에 넘기지 않는다
  GET  /skills, /skills/{name}  S1·S2 스킬: data/skills의 SKILL.md 가운데 팀에 허용한 것만

규격은 docs/server-spec.md와 docs/server-api.md, 쓰는 법은 server-sample/README.md에 있다.
"""

from __future__ import annotations

import argparse
import hashlib
import html
import http.client
import json
import os
import re
import secrets
import sys
import threading
import time
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

HERE = Path(__file__).resolve().parent
TOKEN_PREFIX = 'pca_'
SKILL_NAME = re.compile(r'^[a-z0-9][a-z0-9-]{0,63}$')
MAX_BODY = 32 * 1024 * 1024
LOOPBACK = {'127.0.0.1', 'localhost', '::1'}


# ───────────── 설정 ─────────────


@dataclass
class Settings:
    """환경 변수로 정하는 값(README "환경 변수")."""

    host: str = '127.0.0.1'
    port: int = 8080
    upstream: str = 'http://127.0.0.1:4000'
    upstream_key: str = ''
    data: Path = HERE / 'data'
    state: Path = HERE / 'state'
    sso_header: str = ''
    dev_login: bool = False
    token_days: int = 30
    public_url: str = ''
    upstream_session_header: str = ''
    upstream_timeout: float = 300.0

    @classmethod
    def from_env(cls, env: dict[str, str] | None = None) -> Settings:
        e = os.environ if env is None else env
        return cls(
            host=e.get('GATEWAY_HOST', '127.0.0.1'),
            port=int(e.get('GATEWAY_PORT', '8080')),
            upstream=e.get('UPSTREAM_URL', 'http://127.0.0.1:4000').rstrip('/'),
            upstream_key=e.get('UPSTREAM_KEY', ''),
            data=Path(e.get('DATA_DIR') or HERE / 'data'),
            state=Path(e.get('STATE_DIR') or HERE / 'state'),
            sso_header=e.get('SSO_USER_HEADER', '').strip(),
            dev_login=e.get('DEV_LOGIN', '') == '1',
            token_days=int(e.get('TOKEN_DAYS', '30')),
            public_url=e.get('PUBLIC_URL', '').rstrip('/'),
            upstream_session_header=e.get('UPSTREAM_SESSION_HEADER', '').strip(),
        )


def read_json(path: Path):
    return json.loads(path.read_text(encoding='utf-8'))


def token_hash(token: str) -> str:
    return hashlib.sha256(token.encode('utf-8')).hexdigest()


def error(kind: str, message: str, **extra) -> dict:
    """OpenAI 형식 오류 본문. 정책으로 막을 때 kind는 'policy'(확장이 사유와 "새 대화" 버튼을 보여 줌)."""
    return {'error': {'type': kind, 'message': message, **extra}}


# ───────────── 정책과 토큰 ─────────────


class Store:
    """정책 파일(data/)과 발급한 토큰(state/tokens.json).

    정책은 요청마다 읽는다. 파일을 고치면 게이트웨이는 바로 따르고, 확장은 새 대화부터 따른다.
    """

    def __init__(self, settings: Settings):
        self.s = settings
        self.lock = threading.Lock()

    # ---------- 정책: 사용자 → 팀 → 원격 설정·스킬 ----------

    def policy(self) -> dict:
        return read_json(self.s.data / 'policy.json')

    def member(self, user_id: str) -> dict | None:
        """사용자와 팀. policy.json에 없으면 None(목록에서 빼면 그 사람의 토큰도 바로 막힌다)."""
        p = self.policy()
        user = (p.get('users') or {}).get(user_id)
        if not isinstance(user, dict):
            return None
        team = (p.get('teams') or {}).get(user.get('team'))
        if not isinstance(team, dict):
            return None
        return {'id': user_id, 'name': user.get('name') or user_id, 'team': user['team'], 'policy': team}

    def config(self, member: dict) -> dict:
        """그 팀의 원격 설정(C1에 그대로 내려 주는 JSON 객체)."""
        data = self.s.data.resolve()
        path = (data / str(member['policy'].get('config', ''))).resolve()
        if data not in path.parents:
            raise ValueError(f"팀 {member['team']}의 config가 data 폴더 밖을 가리킵니다")
        cfg = read_json(path)
        if not isinstance(cfg, dict):
            raise ValueError(f'{path.name}: 원격 설정은 JSON 객체여야 합니다')
        return cfg

    def skills(self, member: dict) -> list[tuple[str, str, str]]:
        """팀에 허용한 스킬의 (이름, 설명, 본문). 팀에 skills가 없으면 하나도 주지 않는다."""
        allowed = member['policy'].get('skills') or []
        root = self.s.data / 'skills'
        if not root.is_dir():
            return []
        out = []
        for d in sorted(p for p in root.iterdir() if p.is_dir()):
            f = d / 'SKILL.md'
            if not f.is_file() or not SKILL_NAME.match(d.name):
                continue
            if allowed != '*' and d.name not in allowed:
                continue
            meta, body = read_skill(f)
            out.append((d.name, meta.get('description', ''), body))
        return out

    def check(self) -> list[str]:
        """정책 파일의 문제(띄울 때와 `check` 명령이 알린다)."""
        problems: list[str] = []
        try:
            p = self.policy()
        except (OSError, ValueError) as e:
            return [f'policy.json을 읽지 못했습니다: {e}']
        teams = p.get('teams') or {}
        for name, team in teams.items():
            try:
                self.config({'team': name, 'policy': team})
            except (OSError, ValueError) as e:
                problems.append(f'팀 {name}: {e}')
            skills = team.get('skills', [])
            if skills != '*' and not (isinstance(skills, list) and all(isinstance(x, str) for x in skills)):
                problems.append(f'팀 {name}: skills는 "*"나 이름 목록이어야 합니다')
        for user, info in (p.get('users') or {}).items():
            if not isinstance(info, dict) or info.get('team') not in teams:
                problems.append(f'사용자 {user}: 없는 팀입니다')
        return problems

    # ---------- 토큰: 파일에는 해시만 남긴다 ----------

    @property
    def tokens_file(self) -> Path:
        return self.s.state / 'tokens.json'

    def _tokens(self) -> dict:
        try:
            return read_json(self.tokens_file)
        except FileNotFoundError:
            return {}

    def _save_tokens(self, tokens: dict) -> None:
        self.s.state.mkdir(parents=True, exist_ok=True)
        tmp = self.tokens_file.with_suffix('.tmp')
        tmp.write_text(json.dumps(tokens, ensure_ascii=False, indent=2), encoding='utf-8')
        os.replace(tmp, self.tokens_file)

    def issue(self, user_id: str) -> tuple[str, int]:
        """새 토큰을 발급한다. 그 사람의 이전 토큰은 거둔다(한 사람에 토큰 하나). 돌려준 토큰은 다시 볼 수 없다."""
        token = TOKEN_PREFIX + secrets.token_urlsafe(32)
        now = int(time.time())
        expires = now + self.s.token_days * 86400
        with self.lock:
            kept = {h: t for h, t in self._tokens().items() if t.get('user') != user_id and t.get('expires', 0) > now}
            kept[token_hash(token)] = {'user': user_id, 'issued': now, 'expires': expires}
            self._save_tokens(kept)
        return token, expires

    def revoke(self, user_id: str) -> int:
        """그 사람의 토큰을 모두 거둔다. 거둔 개수를 돌려준다."""
        with self.lock:
            tokens = self._tokens()
            kept = {h: t for h, t in tokens.items() if t.get('user') != user_id}
            self._save_tokens(kept)
        return len(tokens) - len(kept)

    def user_of(self, token: str) -> str | None:
        if not token.startswith(TOKEN_PREFIX):
            return None
        entry = self._tokens().get(token_hash(token))
        if not isinstance(entry, dict) or entry.get('expires', 0) <= time.time():
            return None
        return entry.get('user')


def read_skill(path: Path) -> tuple[dict, str]:
    """SKILL.md의 머리말(--- 사이의 `키: 값`)과 본문."""
    text = path.read_text(encoding='utf-8')
    meta: dict[str, str] = {}
    body = text
    if text.startswith('---'):
        end = text.find('\n---', 3)
        if end != -1:
            for line in text[3:end].splitlines():
                key, sep, value = line.partition(':')
                if sep:
                    meta[key.strip()] = value.strip().strip('"').strip("'")
            body = text[end + 4 :].lstrip('\n')
    return meta, body


# ───────────── 정책 검사(서버 규격 7장) ─────────────


def tool_names(request: dict) -> set[str]:
    """요청의 툴 목록과 대화 기록의 툴 호출에 나온 이름."""
    names: set[str] = set()

    def add(fn) -> None:
        if isinstance(fn, dict) and isinstance(fn.get('name'), str):
            names.add(fn['name'])

    for t in request.get('tools') or []:
        if isinstance(t, dict):
            add(t.get('function'))
    for m in request.get('messages') or []:
        if isinstance(m, dict):
            for c in m.get('tool_calls') or []:
                if isinstance(c, dict):
                    add(c.get('function'))
    return names


def tool_allowed(name: str, cfg: dict) -> bool:
    """확장이 툴을 고르는 규칙과 같다: allowedTools(있으면) 안이고 disabledTools 밖. run_task는 exec가 켰을 때만."""
    if name in (cfg.get('disabledTools') or []):
        return False
    allowed = cfg.get('allowedTools')
    if allowed is not None and name not in allowed:
        return False
    if name == 'run_task' and (cfg.get('exec') or {}).get('level', 'off') == 'off':
        return False
    return True


class CallNames:
    """모델 응답의 툴 호출 이름을 확장과 같은 규칙으로 모은다(src/core/sse.ts의 CompletionAccumulator).

    확장이 실제로 돌릴 이름과 어긋나면 검사를 비켜 갈 수 있으므로 모으는 규칙을 그대로 따른다:
    index로 호출을 가리고, 없으면 id로, id도 없으면 바로 앞 호출의 이어지는 조각으로 본다.
    이름 조각은 앞 조각과 다를 때만 이어 붙인다. 확장이 보지 않는 choices[1] 이후도 따로 모아 같이 검사한다(더 엄격하게).
    """

    def __init__(self) -> None:
        self.choices: dict[int, dict] = {}
        self.invalid = False
        # 지금까지 본 툴 호출 조각 수(게이트웨이가 언제부터 모아 둘지 정할 때 쓴다)
        self.deltas = 0

    def push(self, chunk: object) -> None:
        if not isinstance(chunk, dict):
            return
        choices = chunk.get('choices')
        if isinstance(choices, dict):  # 확장(JS)의 choices?.[0]은 {"0": …} 모양도 읽는다
            choices = [choices.get('0')]
        if not isinstance(choices, list):
            return
        for n, choice in enumerate(choices):
            if not isinstance(choice, dict):
                continue
            delta = choice.get('delta')
            if delta is None:
                delta = choice.get('message')
            if isinstance(delta, dict) and isinstance(delta.get('tool_calls'), list):
                self._calls(self.choices.setdefault(n, {}), delta['tool_calls'])

    def _calls(self, calls: dict, deltas: list) -> None:
        def length() -> int:
            return max((k for k in calls if isinstance(k, int)), default=-1) + 1

        for tc in deltas:
            if not isinstance(tc, dict):
                continue
            self.deltas += 1
            idx = tc.get('index')
            if isinstance(idx, (int, float)) and not isinstance(idx, bool) and idx >= 0:
                key: object = int(idx) if float(idx).is_integer() else ('frac', idx)
            else:
                tid = tc.get('id')
                if isinstance(tid, str) and tid:
                    key = next((k for k in range(length()) if k in calls and calls[k]['id'] == tid), -1)
                else:
                    key = length() - 1
                if key == -1:
                    key = length()
            slot = calls.setdefault(key, {'id': '', 'name': ''})
            if isinstance(tc.get('id'), str) and tc['id']:
                slot['id'] = tc['id']
            fn = tc.get('function')
            name = fn.get('name') if isinstance(fn, dict) else None
            if name in (None, '', 0, False):
                continue
            if not isinstance(name, str):
                self.invalid = True  # 이름이 글이 아니면 정상적인 호출이 아니다
                continue
            if name != slot['name']:
                slot['name'] += name

    def names(self) -> list[str]:
        return sorted({c['name'] for calls in self.choices.values() for c in calls.values() if c['name']})


def sse_data(event: list[bytes]) -> str | None:
    """SSE 이벤트 하나의 data 값. 확장(src/core/sse.ts의 sseData)처럼 data: 줄만 모아 줄바꿈으로 잇는다."""
    data = []
    for raw in event:
        line = raw.decode('utf-8', 'replace').rstrip('\n').rstrip('\r')
        if line.startswith('data:'):
            value = line[5:]
            data.append(value[1:] if value.startswith(' ') else value)
    return '\n'.join(data) if data else None


# 모델의 답을 막았다는 오류 코드. 요청을 막을 때(tool_not_allowed)와 달리 확장은 '없는 툴'로 모델에게 알리고 다시 묻는다.
TOOL_CALL_BLOCKED = 'tool_call_blocked'


def blocked_message(blocked: list[str]) -> str:
    return f"허용되지 않은 툴({', '.join(blocked)})을 부르려 했습니다. 질문을 바꿔 다시 보내세요."


def response_blocked(watch: CallNames, cfg: dict) -> list[str]:
    """응답의 툴 호출 가운데 정책 밖인 것(서버 규격 7장 5번)."""
    blocked = [n for n in watch.names() if not tool_allowed(n, cfg)]
    if watch.invalid:
        blocked.append('(이름이 글이 아닌 호출)')
    return blocked


def usage_of(line: bytes) -> dict | None:
    """SSE 한 줄(또는 JSON 응답)에서 usage."""
    text = line.decode('utf-8', 'replace').strip()
    if text.startswith('data:'):
        text = text[5:].strip()
    try:
        obj = json.loads(text)
    except ValueError:
        return None
    usage = obj.get('usage') if isinstance(obj, dict) else None
    return usage if isinstance(usage, dict) else None


# ───────────── 게이트웨이 ─────────────


class Gateway:
    def __init__(self, settings: Settings):
        self.s = settings
        self.store = Store(settings)
        self.audit_lock = threading.Lock()

    def connect(self, timeout: float) -> tuple[http.client.HTTPConnection, str]:
        u = urlsplit(self.s.upstream)
        cls = http.client.HTTPSConnection if u.scheme == 'https' else http.client.HTTPConnection
        return cls(u.hostname, u.port, timeout=timeout), u.path.rstrip('/')

    def upstream_headers(self, extra: dict | None = None) -> dict:
        """LiteLLM에는 개발자의 토큰이 아니라 게이트웨이의 키를 보낸다."""
        headers = {'Accept': 'application/json'}
        if self.s.upstream_key:
            headers['Authorization'] = f'Bearer {self.s.upstream_key}'
        headers.update(extra or {})
        return headers

    def upstream_get(self, path: str) -> tuple[int, object]:
        conn, base = self.connect(10)
        try:
            conn.request('GET', base + path, headers=self.upstream_headers())
            resp = conn.getresponse()
            raw = resp.read()
            try:
                return resp.status, json.loads(raw)
            except ValueError:
                return resp.status, None
        except OSError:
            return 0, None
        finally:
            conn.close()

    def model_sizes(self) -> dict[str, int]:
        """모델 이름 → 모델 크기. LiteLLM의 /model/info(litellm.yaml의 model_info)에서 읽는다. 없으면 빈 사전."""
        status, body = self.upstream_get('/model/info')
        sizes: dict[str, int] = {}
        if status == 200 and isinstance(body, dict):
            for item in body.get('data') or []:
                info = item.get('model_info') or {} if isinstance(item, dict) else {}
                size = info.get('max_input_tokens') or info.get('max_tokens')
                name = item.get('model_name') if isinstance(item, dict) else None
                if isinstance(name, str) and isinstance(size, int) and size > 0:
                    sizes.setdefault(name, size)
        return sizes

    def audit(self, record: dict) -> None:
        """요청마다 한 줄: 누가, 어느 대화, 어떤 툴, 결과, 사용량. 본문(코드)은 남기지 않는다."""
        line = json.dumps({'time': time.strftime('%Y-%m-%dT%H:%M:%S%z'), **record}, ensure_ascii=False)
        with self.audit_lock:
            self.s.state.mkdir(parents=True, exist_ok=True)
            with open(self.s.state / 'audit.jsonl', 'a', encoding='utf-8') as f:
                f.write(line + '\n')


class Handler(BaseHTTPRequestHandler):
    server_version = 'pca-sample-gateway'

    @property
    def app(self) -> Gateway:
        return self.server.app  # type: ignore[attr-defined]

    def log_message(self, fmt: str, *args) -> None:
        # 요청 줄만 찍는다(헤더의 토큰은 찍지 않는다).
        sys.stderr.write('[gateway] %s %s\n' % (self.address_string(), fmt % args))

    def url(self, path: str) -> str:
        base = self.app.s.public_url or f"http://{self.headers.get('Host') or f'{self.app.s.host}:{self.app.s.port}'}"
        return base + path

    # ---------- 길 나누기 ----------

    def do_GET(self) -> None:
        path = urlsplit(self.path).path
        if path in ('/', '/login'):
            return self.login_page()
        if path == '/config':
            return self.authed(lambda m: self.send_json(200, self.app.store.config(m)))
        if path == '/v1/models':
            return self.authed(self.models)
        if path == '/skills':
            return self.authed(self.skill_list)
        if path.startswith('/skills/'):
            return self.authed(lambda m: self.skill_body(m, path[len('/skills/') :]))
        self.send_json(404, error('not_found', f'없는 경로입니다: {path}'))

    def do_POST(self) -> None:
        path = urlsplit(self.path).path
        if path == '/login':
            return self.login_issue()
        if path == '/v1/chat/completions':
            return self.authed(self.chat)
        self.send_json(404, error('not_found', f'없는 경로입니다: {path}'))

    def authed(self, handle) -> None:
        """토큰으로 사용자와 팀을 찾고 handle(member)을 부른다. 토큰이 없거나 틀리면 401."""
        auth = self.headers.get('Authorization', '')
        token = auth[7:].strip() if auth.startswith('Bearer ') else ''
        user = self.app.store.user_of(token) if token else None
        member = self.app.store.member(user) if user else None
        if member is None:
            return self.send_json(401, error('auth', f"토큰이 없거나 만료됐습니다. {self.url('/login')}에서 새 토큰을 발급하세요."))
        try:
            handle(member)
        except (OSError, ValueError, KeyError) as e:
            if not getattr(self, 'started', False):
                self.send_json(500, error('server', f'서버의 정책 파일을 읽지 못했습니다: {e}'))

    # ---------- 보내기 ----------

    def send_json(self, status: int, body: object, headers: dict | None = None) -> None:
        data = json.dumps(body, ensure_ascii=False).encode('utf-8')
        self.send_bytes(status, data, 'application/json; charset=utf-8', headers)

    def send_bytes(self, status: int, data: bytes, ctype: str, headers: dict | None = None) -> None:
        self.started = True
        self.send_response(status)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(data)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    # ---------- L1 모델 목록 ----------

    def models(self, member: dict) -> None:
        cfg = self.app.store.config(member)
        status, body = self.app.upstream_get('/v1/models')
        if status != 200 or not isinstance(body, dict):
            return self.send_json(502, error('upstream', f'모델 서버(LiteLLM)에서 모델 목록을 받지 못했습니다({status or "연결 실패"})'))
        sizes = self.app.model_sizes()
        fixed = cfg.get('model') if isinstance(cfg.get('model'), str) and cfg.get('model') else None
        data = []
        for item in body.get('data') or []:
            if not isinstance(item, dict) or not isinstance(item.get('id'), str):
                continue
            if fixed and item['id'] != fixed:
                continue  # 정책이 모델을 정했으면 그 모델만 보인다
            if 'context_length' not in item and item['id'] in sizes:
                item = {**item, 'context_length': sizes[item['id']]}
            data.append(item)
        self.send_json(200, {'object': 'list', 'data': data})

    # ---------- L2 모델 요청 ----------

    def chat(self, member: dict) -> None:
        length = int(self.headers.get('Content-Length') or 0)
        if length <= 0 or length > MAX_BODY:
            return self.send_json(413 if length > MAX_BODY else 400, error('invalid_request', '요청 본문이 없거나 너무 큽니다'))
        try:
            request = json.loads(self.rfile.read(length))
        except ValueError:
            return self.send_json(400, error('invalid_request', '요청 본문이 JSON이 아닙니다'))
        if not isinstance(request, dict):
            return self.send_json(400, error('invalid_request', '요청 본문은 JSON 객체여야 합니다'))

        cfg = self.app.store.config(member)
        session_header = cfg.get('sessionHeader') if isinstance(cfg.get('sessionHeader'), str) else ''
        session = self.headers.get(session_header) if session_header else None
        names = tool_names(request)
        record = {'user': member['id'], 'team': member['team'], 'session': session, 'model': request.get('model'), 'tools': sorted(names)}

        # 1~3. 토큰으로 찾은 정책과 툴 이름을 맞춰 본다. 응답 헤더를 보내기 전에 막아야 확장이 정책 차단으로 알아본다.
        blocked = sorted(n for n in names if not tool_allowed(n, cfg))
        if blocked:
            self.app.audit({**record, 'status': 403, 'blocked': blocked})
            return self.send_json(
                403,
                error('policy', f"허용되지 않은 툴입니다: {', '.join(blocked)}", code='tool_not_allowed', tools=blocked),
            )

        # 정책이 모델을 정했으면 그 모델로 바꾸고, LiteLLM이 사용량을 사람별로 남기게 user를 넣는다.
        if isinstance(cfg.get('model'), str) and cfg['model']:
            request['model'] = cfg['model']
            record['model'] = cfg['model']
        request['user'] = member['id']
        extra = {'Content-Type': 'application/json', 'Accept': self.headers.get('Accept') or 'application/json'}
        if session:
            # LiteLLM의 forward_client_headers_to_llm_api가 모델 서버까지 넘긴다.
            # 모델 서버가 다른 이름을 원하면(OpenCode Go는 x-opencode-session) 그 이름으로 바꿔 넘긴다.
            extra[self.app.s.upstream_session_header or session_header] = session

        conn, base = self.app.connect(self.app.s.upstream_timeout)
        try:
            try:
                body = json.dumps(request, ensure_ascii=False).encode('utf-8')
                conn.request('POST', base + '/v1/chat/completions', body=body, headers=self.app.upstream_headers(extra))
                resp = conn.getresponse()
            except OSError as e:
                self.app.audit({**record, 'status': 502})
                return self.send_json(502, error('upstream', f'모델 서버(LiteLLM)에 연결하지 못했습니다: {e}'))

            if resp.status >= 400:
                # 429·503의 Retry-After는 그대로 넘긴다(확장이 기다렸다가 다시 보냄).
                raw = resp.read()
                self.app.audit({**record, 'status': resp.status})
                retry = resp.getheader('Retry-After')
                return self.send_bytes(
                    resp.status, raw, resp.getheader('Content-Type') or 'application/json', {'Retry-After': retry} if retry else None
                )

            ctype = resp.getheader('Content-Type') or 'application/json'
            if 'text/event-stream' not in ctype:
                return self.relay_whole(resp, ctype, cfg, record)
            self.relay_stream(resp, ctype, cfg, record)
        finally:
            conn.close()

    def relay_whole(self, resp, ctype: str, cfg: dict, record: dict) -> None:
        """스트리밍이 아닌 응답: 다 받아 툴 호출을 보고, 정책 밖이면 헤더를 보내기 전이라 403으로 막는다."""
        raw = resp.read()
        watch = CallNames()
        try:
            watch.push(json.loads(raw))
        except ValueError:
            pass
        record['calls'] = watch.names()
        blocked = response_blocked(watch, cfg)
        if blocked:
            self.app.audit({**record, 'status': 403, 'blocked_response': blocked})
            return self.send_json(403, error('policy', blocked_message(blocked), code=TOOL_CALL_BLOCKED, tools=blocked))
        self.app.audit({**record, 'status': resp.status, 'usage': usage_of(raw)})
        self.send_bytes(resp.status, raw, ctype)

    def relay_stream(self, resp, ctype: str, cfg: dict, record: dict) -> None:
        """SSE 중계(서버 규격 7장 5번). 글은 바로 넘기고, 툴 호출 조각이 나온 뒤로는 응답 끝까지 모아 둔다.
        끝에서 툴 이름이 모두 정책 안이면 모은 것을 그대로 넘기고, 하나라도 밖이면 버리고 error 한 줄로 끝낸다.
        확장은 응답이 다 끝난 뒤에 툴을 돌리고, 중간에 error가 오면 그 응답을 통째로 버린다."""
        self.started = True
        self.send_response(resp.status)
        self.send_header('Content-Type', ctype)
        self.send_header('Cache-Control', 'no-cache')
        self.end_headers()
        watch = CallNames()
        held: list[bytes] = []
        usage = None
        last_write = time.monotonic()

        def write(data: bytes) -> None:
            nonlocal last_write
            self.wfile.write(data)
            self.wfile.flush()
            last_write = time.monotonic()

        def finish(done_event: list[bytes]) -> None:
            record['calls'] = watch.names()
            blocked = response_blocked(watch, cfg)
            if blocked:
                record['blocked_response'] = blocked
                body = json.dumps(error('policy', blocked_message(blocked), code=TOOL_CALL_BLOCKED, tools=blocked), ensure_ascii=False)
                write(f'data: {body}\n\ndata: [DONE]\n\n'.encode('utf-8'))
                return
            write(b''.join(held) + b''.join(done_event))

        try:
            holding = False
            done = False
            event: list[bytes] = []
            while not done:
                line = resp.readline()
                if line:
                    event.append(line)
                    if line.strip(b'\r\n'):
                        continue  # 빈 줄이 와야 이벤트 하나가 끝난다
                elif not event:
                    break
                data = sse_data(event)
                if data == '[DONE]':
                    # 확장은 [DONE] 뒤를 읽지 않는다. 게이트웨이도 여기서 검사하고 끝낸다.
                    finish(event)
                    done = True
                    break
                if data is not None:
                    try:
                        chunk = json.loads(data)
                    except ValueError:
                        chunk = None
                    seen = watch.deltas
                    watch.push(chunk)
                    if isinstance(chunk, dict) and isinstance(chunk.get('usage'), dict):
                        usage = chunk['usage']
                    holding = holding or watch.deltas > seen  # 첫 툴 호출 조각부터 끝까지 모은다
                if holding:
                    held.extend(event)
                    # 모으는 동안 확장의 '응답 없음' 시간 한도가 차지 않게 SSE 주석을 보낸다(확장은 읽지 않음).
                    if time.monotonic() - last_write > 5:
                        write(b':\n\n')
                else:
                    write(b''.join(event))
                event = []
                if not line:
                    break  # 끝에 빈 줄 없이 끊긴 이벤트까지 처리했다
            if not done:
                finish([])  # [DONE] 없이 끝난 응답도 모아 둔 것을 검사한 뒤 넘긴다
        except (BrokenPipeError, ConnectionResetError):
            record['disconnected'] = True
        self.app.audit({**record, 'status': resp.status, 'usage': usage})

    # ---------- S1·S2 스킬 ----------

    def skill_list(self, member: dict) -> None:
        skills = self.app.store.skills(member)
        digest = hashlib.sha256('\n'.join(n + '\0' + b for n, _, b in skills).encode('utf-8')).hexdigest()[:12]
        self.send_json(200, {'version': f'sample-{digest}', 'skills': [{'name': n, 'description': d} for n, d, _ in skills]})

    def skill_body(self, member: dict, name: str) -> None:
        for n, _, body in self.app.store.skills(member):
            if n == name:
                return self.send_bytes(200, body.encode('utf-8'), 'text/markdown; charset=utf-8')
        self.send_json(404, error('not_found', f'없는 스킬이거나 허용하지 않은 스킬입니다: {name}'))

    # ---------- 포털: 로그인과 토큰 발급 ----------

    def login_user(self, form: dict) -> tuple[str | None, str | None]:
        """(사용자 ID, 막는 까닭). SSO 헤더를 정했으면 그 헤더만 믿고, 아니면 DEV_LOGIN=1일 때만 폼 값을 쓴다."""
        s = self.app.s
        if s.sso_header:
            user = (self.headers.get(s.sso_header) or '').strip()
            return (user, None) if user else (None, '회사 SSO를 거치지 않은 요청입니다. SSO로 로그인한 뒤 다시 여세요.')
        if s.dev_login:
            return (form.get('user') or None, None)
        return None, '로그인 방법이 정해지지 않았습니다. 관리자는 SSO_USER_HEADER를 정하세요(이 PC에서 시험할 때는 DEV_LOGIN=1).'

    def login_page(self) -> None:
        user, why = self.login_user({})
        if why:
            return self.send_page(403, '로그인할 수 없습니다', f'<p>{html.escape(why)}</p>')
        if user:  # SSO
            member = self.app.store.member(user)
            if member is None:
                return self.send_page(403, '등록되지 않은 사용자입니다', f'<p>{html.escape(user)}은(는) 정책에 없습니다. 관리자에게 등록을 요청하세요.</p>')
            body = (
                f"<p><b>{html.escape(member['name'])}</b>({html.escape(member['team'])})님, 에이전트에 넣을 개인 토큰을 발급합니다.</p>"
                '<form method="post" action="/login"><button>토큰 발급</button></form>'
            )
            return self.send_page(200, '에이전트 토큰 발급', body + ISSUE_NOTE)
        users = self.app.store.policy().get('users') or {}
        options = ''.join(
            f'<option value="{html.escape(uid)}">{html.escape(info.get("name") or uid)} ({html.escape(str(info.get("team")))})</option>'
            for uid, info in users.items()
            if isinstance(info, dict)
        )
        body = (
            '<p class="warn">시험용 로그인입니다(DEV_LOGIN=1). 운영에서는 끄고 회사 SSO를 앞에 두세요.</p>'
            f'<form method="post" action="/login"><select name="user">{options}</select> <button>토큰 발급</button></form>'
        )
        self.send_page(200, '에이전트 토큰 발급', body + ISSUE_NOTE)

    def login_issue(self) -> None:
        origin = self.headers.get('Origin')
        if origin and urlsplit(origin).netloc != (self.headers.get('Host') or ''):
            return self.send_page(403, '발급할 수 없습니다', '<p>다른 사이트에서 보낸 발급 요청입니다.</p>')
        length = min(int(self.headers.get('Content-Length') or 0), 4096)
        form = {k: v[0] for k, v in parse_qs(self.rfile.read(length).decode('utf-8', 'replace')).items()}
        user, why = self.login_user(form)
        if why:
            return self.send_page(403, '발급할 수 없습니다', f'<p>{html.escape(why)}</p>')
        member = self.app.store.member(user) if user else None
        if member is None:
            return self.send_page(403, '등록되지 않은 사용자입니다', '<p>정책에 없는 사용자입니다. 관리자에게 등록을 요청하세요.</p>')
        token, expires = self.app.store.issue(member['id'])
        until = time.strftime('%Y-%m-%d', time.localtime(expires))
        settings = ''.join(
            f'<tr><td><code>{k}</code></td><td><code>{html.escape(v)}</code></td></tr>'
            for k, v in (('llmUrl', self.url('')), ('configUrl', self.url('/config')), ('skillsUrl', self.url('/skills')))
        )
        body = f"""
<p><b>{html.escape(member['name'])}</b>({html.escape(member['team'])})님의 토큰입니다. {until}까지 씁니다.</p>
<p><input id="t" readonly value="{html.escape(token)}"> <button onclick="navigator.clipboard.writeText(document.getElementById('t').value);this.textContent='복사함'">복사</button></p>
<p class="warn">이 화면을 닫으면 토큰을 다시 볼 수 없습니다. 새로 발급하면 이전 토큰은 바로 막힙니다.</p>
<h2>에이전트에 넣기</h2>
<ol>
  <li>VS Code는 명령 팔레트의 <b>정책 기반 코드 에이전트: API 토큰 설정</b>, 이클립스는 <b>환경설정 → 정책 기반 코드 에이전트 → API 토큰 설정…</b>에 붙여 넣습니다.</li>
  <li>주소가 비어 있으면 아래 값을 넣습니다(관리자가 배포했으면 건너뜁니다).</li>
</ol>
<table>{settings}</table>
<p>붙여 넣은 뒤에는 클립보드를 비우세요.</p>"""
        self.send_page(200, '토큰을 발급했습니다', body)

    def send_page(self, status: int, title: str, body: str) -> None:
        page = PAGE.format(title=html.escape(title), body=body)
        self.send_bytes(
            status,
            page.encode('utf-8'),
            'text/html; charset=utf-8',
            # no-referrer는 쓰지 않는다: 크롬 계열이 같은 사이트 폼 POST에도 Origin: null을 보내 발급이 막힌다.
            {'Cache-Control': 'no-store', 'Referrer-Policy': 'same-origin', 'X-Frame-Options': 'DENY'},
        )


ISSUE_NOTE = '<p class="note">토큰은 이 서버의 /config, /v1, /skills에만 씁니다. 다른 사람에게 주지 마세요.</p>'

PAGE = """<!doctype html>
<html lang="ko"><head><meta charset="utf-8"><title>{title}</title>
<style>
body {{ font-family: system-ui, sans-serif; max-width: 640px; margin: 48px auto; padding: 0 16px; line-height: 1.6; color: #222; }}
h1 {{ font-size: 20px; }} h2 {{ font-size: 16px; margin-top: 28px; }}
input {{ width: 70%; font-family: monospace; padding: 6px; }}
button, select {{ padding: 6px 12px; }}
.warn {{ background: #fff4d6; padding: 8px 12px; border-radius: 6px; }}
.note {{ color: #666; font-size: 13px; }}
td {{ padding: 2px 12px 2px 0; }}
</style></head>
<body><h1>{title}</h1>{body}</body></html>
"""


# ───────────── 띄우기와 명령 ─────────────


def make_server(app: Gateway) -> ThreadingHTTPServer:
    httpd = ThreadingHTTPServer((app.s.host, app.s.port), Handler)
    httpd.daemon_threads = True
    httpd.app = app  # type: ignore[attr-defined]
    return httpd


def serve(app: Gateway) -> None:
    s = app.s
    if s.dev_login and s.host not in LOOPBACK:
        sys.exit('[gateway] DEV_LOGIN=1(시험용 로그인)은 이 PC에서만 씁니다. GATEWAY_HOST를 127.0.0.1로 두세요.')
    for p in app.store.check():
        print(f'[gateway] 정책 파일 문제: {p}', file=sys.stderr)
    httpd = make_server(app)
    print(f'[gateway] http://{s.host}:{httpd.server_address[1]} 에서 받습니다. 모델 요청은 {s.upstream}로 넘깁니다.', flush=True)
    if s.dev_login:
        print('[gateway] 시험용 로그인(DEV_LOGIN=1)이 켜져 있습니다. 운영에서는 끄고 SSO_USER_HEADER를 쓰세요.', flush=True)
    elif s.sso_header:
        print(f'[gateway] 로그인 사용자를 {s.sso_header} 헤더로 받습니다. SSO 프록시를 거쳐서만 닿게 하세요.', flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description='정책 기반 코드 에이전트 서버 샘플: 게이트웨이')
    sub = parser.add_subparsers(dest='cmd')
    sub.add_parser('serve', help='게이트웨이를 띄운다(기본)')
    sub.add_parser('check', help='정책 파일을 검사한다')
    issue = sub.add_parser('issue', help='토큰을 발급해 출력한다(시험·관리용)')
    issue.add_argument('user')
    revoke = sub.add_parser('revoke', help='그 사용자의 토큰을 모두 거둔다')
    revoke.add_argument('user')
    args = parser.parse_args(argv)

    app = Gateway(Settings.from_env())
    if args.cmd == 'check':
        problems = app.store.check()
        for p in problems:
            print(p)
        print('문제 없음' if not problems else f'문제 {len(problems)}개')
        return 1 if problems else 0
    if args.cmd == 'issue':
        if app.store.member(args.user) is None:
            print(f'정책에 없는 사용자입니다: {args.user}', file=sys.stderr)
            return 1
        token, _ = app.store.issue(args.user)
        print(token)
        return 0
    if args.cmd == 'revoke':
        print(f'{app.store.revoke(args.user)}개를 거뒀습니다')
        return 0
    serve(app)
    return 0


if __name__ == '__main__':
    sys.exit(main())
