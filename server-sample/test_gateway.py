"""게이트웨이 시험. 가짜 LiteLLM을 띄우고, 샘플 데이터(data/)로 게이트웨이를 돌린다.

    python3 -m unittest -v test_gateway.py      (server-sample 폴더에서)
"""

from __future__ import annotations

import http.client
import json
import shutil
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlencode

import gateway

HERE = Path(__file__).resolve().parent
MASTER = 'sk-test-master'


class FakeLiteLLM(BaseHTTPRequestHandler):
    """LiteLLM 흉내: 받은 요청을 남기고 정해 둔 답을 한다."""

    seen: list[dict] = []

    def log_message(self, *args) -> None:
        pass

    def reply(self, status: int, body: object, headers: dict | None = None) -> None:
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self) -> None:
        self.seen.append({'path': self.path, 'headers': dict(self.headers)})
        if self.headers.get('Authorization') != f'Bearer {MASTER}':
            return self.reply(401, {'error': {'message': 'bad key'}})
        if self.path == '/v1/models':
            return self.reply(200, {'object': 'list', 'data': [{'id': 'coder', 'object': 'model'}, {'id': 'other', 'object': 'model'}]})
        if self.path == '/model/info':
            return self.reply(200, {'data': [{'model_name': 'coder', 'model_info': {'max_input_tokens': 131072}}]})
        self.reply(404, {})

    def do_POST(self) -> None:
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        self.seen.append({'path': self.path, 'headers': dict(self.headers), 'body': body})
        if body['messages'][0]['content'] == 'busy':
            return self.reply(429, {'error': {'message': 'slow down'}}, {'Retry-After': '3'})
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        for chunk in (
            {'choices': [{'index': 0, 'delta': {'content': '안녕'}}]},
            {'choices': [], 'usage': {'prompt_tokens': 11, 'completion_tokens': 2, 'total_tokens': 13}},
        ):
            self.wfile.write(f'data: {json.dumps(chunk, ensure_ascii=False)}\n\n'.encode())
        self.wfile.write(b'data: [DONE]\n\n')


def start(server: ThreadingHTTPServer) -> ThreadingHTTPServer:
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


class GatewayTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.upstream = start(ThreadingHTTPServer(('127.0.0.1', 0), FakeLiteLLM))

    @classmethod
    def tearDownClass(cls) -> None:
        cls.upstream.shutdown()

    def setUp(self) -> None:
        FakeLiteLLM.seen = []
        self.tmp = Path(tempfile.mkdtemp(prefix='gateway-test-'))
        self.data = self.tmp / 'data'
        shutil.copytree(HERE / 'data', self.data)
        self.servers: list[ThreadingHTTPServer] = []

    def tearDown(self) -> None:
        for s in self.servers:
            s.shutdown()
            s.server_close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def gateway(self, **env: str) -> gateway.Gateway:
        settings = gateway.Settings.from_env(
            {
                'GATEWAY_PORT': '0',
                'UPSTREAM_URL': f'http://127.0.0.1:{self.upstream.server_address[1]}',
                'UPSTREAM_KEY': MASTER,
                'DATA_DIR': str(self.data),
                'STATE_DIR': str(self.tmp / 'state'),
                **env,
            }
        )
        app = gateway.Gateway(settings)
        server = gateway.make_server(app)
        self.servers.append(start(server))
        self.port = server.server_address[1]
        return app

    def call(self, method: str, path: str, token: str | None = None, body: object = None, headers: dict | None = None):
        conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=10)
        h = dict(headers or {})
        data = None
        if token:
            h['Authorization'] = f'Bearer {token}'
        if isinstance(body, (dict, list)):
            data = json.dumps(body).encode()
            h['Content-Type'] = 'application/json'
        elif isinstance(body, str):
            data = body.encode()
            h['Content-Type'] = 'application/x-www-form-urlencoded'
        conn.request(method, path, body=data, headers=h)
        resp = conn.getresponse()
        raw = resp.read()
        conn.close()
        return resp.status, dict(resp.getheaders()), raw

    def json_call(self, *args, **kw):
        status, headers, raw = self.call(*args, **kw)
        return status, json.loads(raw)

    def chat(self, token: str, tools=(), messages=None, content='안녕', headers=None):
        body = {
            'model': 'whatever',
            'stream': True,
            'messages': messages or [{'role': 'user', 'content': content}],
            'tools': [{'type': 'function', 'function': {'name': n, 'parameters': {'type': 'object'}}} for n in tools],
        }
        return self.call('POST', '/v1/chat/completions', token, body, headers)

    # ---------- 시험 ----------

    def test_토큰이_없거나_틀리면_401(self) -> None:
        app = self.gateway()
        for method, path in (('GET', '/config'), ('GET', '/v1/models'), ('GET', '/skills'), ('POST', '/v1/chat/completions')):
            status, body = self.json_call(method, path, 'pca_wrong', {} if method == 'POST' else None)
            self.assertEqual(status, 401, path)
            self.assertEqual(body['error']['type'], 'auth')
            self.assertIn('/login', body['error']['message'])
        token, _ = app.store.issue('dev-user')
        self.assertEqual(self.call('GET', '/config', token)[0], 200)

    def test_C1_팀의_원격_설정을_그대로_돌려준다(self) -> None:
        app = self.gateway()
        for user, file in (('dev-user', 'dev.json'), ('partner-user', 'partner.json')):
            token, _ = app.store.issue(user)
            status, body = self.json_call('GET', '/config', token)
            self.assertEqual(status, 200)
            self.assertEqual(body, json.loads((self.data / 'config' / file).read_text(encoding='utf-8')))

    def test_L1_정책의_모델만_모델_크기를_붙여_보인다(self) -> None:
        app = self.gateway()
        token, _ = app.store.issue('dev-user')
        status, body = self.json_call('GET', '/v1/models', token)
        self.assertEqual(status, 200)
        self.assertEqual(body['data'], [{'id': 'coder', 'object': 'model', 'context_length': 131072}])

    def test_L2_게이트웨이_키로_넘기고_모델과_사용자를_정하고_SSE와_사용량을_남긴다(self) -> None:
        app = self.gateway()
        token, _ = app.store.issue('dev-user')
        status, headers, raw = self.chat(token, tools=['read_file', 'run_task'], headers={'x-session-id': 'code-agent-1', 'Accept': 'text/event-stream'})
        self.assertEqual(status, 200)
        self.assertIn('text/event-stream', headers['Content-Type'])
        self.assertTrue(raw.decode().rstrip().endswith('data: [DONE]'))
        sent = FakeLiteLLM.seen[-1]
        self.assertEqual(sent['headers']['Authorization'], f'Bearer {MASTER}', '개발자 토큰이 아니라 게이트웨이 키')
        self.assertNotIn(token, json.dumps(sent))
        self.assertEqual(sent['headers']['x-session-id'], 'code-agent-1', '대화 ID 헤더를 넘긴다')
        self.assertEqual(sent['body']['model'], 'coder', '정책의 모델로 바꾼다')
        self.assertEqual(sent['body']['user'], 'dev-user')
        audit = [json.loads(line) for line in (self.tmp / 'state' / 'audit.jsonl').read_text(encoding='utf-8').splitlines()]
        self.assertEqual(audit[-1]['usage']['total_tokens'], 13)
        self.assertEqual((audit[-1]['user'], audit[-1]['session'], audit[-1]['status']), ('dev-user', 'code-agent-1', 200))
        self.assertEqual(audit[-1]['model'], 'coder', '실제로 보낸 모델을 남긴다')

    def test_L2_대화_ID를_모델_서버가_원하는_헤더_이름으로_넘긴다(self) -> None:
        app = self.gateway(UPSTREAM_SESSION_HEADER='x-opencode-session')
        token, _ = app.store.issue('dev-user')
        status, _, _ = self.chat(token, headers={'x-session-id': 'code-agent-2'})
        self.assertEqual(status, 200)
        sent = {k.lower(): v for k, v in FakeLiteLLM.seen[-1]['headers'].items()}
        self.assertEqual(sent.get('x-opencode-session'), 'code-agent-2')
        self.assertNotIn('x-session-id', sent)

    def test_L2_목록_밖_툴은_툴_목록이든_지난_호출이든_403_policy(self) -> None:
        app = self.gateway()
        partner, _ = app.store.issue('partner-user')
        status, _, raw = self.chat(partner, tools=['read_file', 'run_task'])
        body = json.loads(raw)
        self.assertEqual(status, 403)
        self.assertEqual(body['error']['type'], 'policy')
        self.assertEqual(body['error']['tools'], ['run_task'], 'exec가 없는 팀의 run_task')
        history = [
            {'role': 'user', 'content': 'x'},
            {'role': 'assistant', 'content': None, 'tool_calls': [{'id': 'c1', 'type': 'function', 'function': {'name': 'delete_file', 'arguments': '{}'}}]},
            {'role': 'tool', 'tool_call_id': 'c1', 'content': 'ok'},
        ]
        status, _, raw = self.chat(partner, tools=['read_file'], messages=history)
        self.assertEqual((status, json.loads(raw)['error']['tools']), (403, ['delete_file']))
        self.assertEqual(len([s for s in FakeLiteLLM.seen if s['path'].endswith('/completions')]), 0, 'LiteLLM까지 가지 않는다')

    def test_L2_LiteLLM의_429는_Retry_After와_함께_넘긴다(self) -> None:
        app = self.gateway()
        token, _ = app.store.issue('dev-user')
        status, headers, _ = self.chat(token, content='busy')
        self.assertEqual((status, headers.get('Retry-After')), (429, '3'))

    def test_S1_S2_팀에_허용한_스킬만(self) -> None:
        app = self.gateway()
        dev, _ = app.store.issue('dev-user')
        partner, _ = app.store.issue('partner-user')
        self.assertEqual([s['name'] for s in self.json_call('GET', '/skills', dev)[1]['skills']], ['java-review', 'test-first'])
        status, body = self.json_call('GET', '/skills', partner)
        self.assertEqual([s['name'] for s in body['skills']], ['java-review'])
        self.assertTrue(body['version'].startswith('sample-'))
        status, headers, raw = self.call('GET', '/skills/java-review', partner)
        self.assertEqual(status, 200)
        self.assertIn('text/markdown', headers['Content-Type'])
        self.assertTrue(raw.decode().startswith('# 자바 코드 규칙'), '머리말은 빼고 본문만')
        self.assertEqual(self.call('GET', '/skills/test-first', partner)[0], 404)

    def test_토큰_다시_발급하면_이전_토큰은_막히고_파일에는_해시만_남는다(self) -> None:
        app = self.gateway(TOKEN_DAYS='1')
        old, _ = app.store.issue('dev-user')
        new, _ = app.store.issue('dev-user')
        self.assertEqual(self.call('GET', '/config', old)[0], 401)
        self.assertEqual(self.call('GET', '/config', new)[0], 200)
        stored = (self.tmp / 'state' / 'tokens.json').read_text(encoding='utf-8')
        self.assertNotIn(new, stored)
        self.assertEqual(app.store.revoke('dev-user'), 1)
        self.assertEqual(self.call('GET', '/config', new)[0], 401)
        # 만료
        token, _ = app.store.issue('dev-user')
        tokens = json.loads((self.tmp / 'state' / 'tokens.json').read_text(encoding='utf-8'))
        for t in tokens.values():
            t['expires'] = int(time.time()) - 1
        (self.tmp / 'state' / 'tokens.json').write_text(json.dumps(tokens), encoding='utf-8')
        self.assertEqual(self.call('GET', '/config', token)[0], 401)

    def test_정책에서_사용자를_빼면_토큰도_바로_막힌다(self) -> None:
        app = self.gateway()
        token, _ = app.store.issue('partner-user')
        policy = json.loads((self.data / 'policy.json').read_text(encoding='utf-8'))
        del policy['users']['partner-user']
        (self.data / 'policy.json').write_text(json.dumps(policy), encoding='utf-8')
        self.assertEqual(self.call('GET', '/config', token)[0], 401)

    def test_로그인_방법을_정하지_않으면_발급하지_않는다(self) -> None:
        self.gateway()
        self.assertEqual(self.call('GET', '/login')[0], 403)
        self.assertEqual(self.call('POST', '/login', body=urlencode({'user': 'dev-user'}))[0], 403)

    def test_시험용_로그인으로_발급한_토큰이_통한다(self) -> None:
        self.gateway(DEV_LOGIN='1')
        status, _, page = self.call('GET', '/login')
        self.assertEqual(status, 200)
        self.assertIn('시험용 로그인', page.decode())
        status, headers, page = self.call('POST', '/login', body=urlencode({'user': 'dev-user'}))
        self.assertEqual((status, headers['Cache-Control']), (200, 'no-store'))
        token = page.decode().split('value="')[1].split('"')[0]
        self.assertTrue(token.startswith('pca_'))
        self.assertEqual(self.call('GET', '/config', token)[0], 200)
        self.assertEqual(self.call('POST', '/login', body=urlencode({'user': 'nobody'}))[0], 403)

    def test_SSO_헤더를_정하면_그_헤더만_믿는다(self) -> None:
        self.gateway(SSO_USER_HEADER='X-SSO-User', DEV_LOGIN='1')
        self.assertEqual(self.call('GET', '/login')[0], 403, 'SSO를 거치지 않음')
        self.assertEqual(self.call('POST', '/login', body=urlencode({'user': 'dev-user'}))[0], 403, '폼 값은 믿지 않는다')
        status, _, page = self.call('GET', '/login', headers={'X-SSO-User': 'partner-user'})
        self.assertEqual(status, 200)
        self.assertIn('협력사 시험 사용자', page.decode())
        status, _, page = self.call('POST', '/login', body='', headers={'X-SSO-User': 'partner-user'})
        token = page.decode().split('value="')[1].split('"')[0]
        status, body = self.json_call('GET', '/config', token)
        self.assertEqual(body['editMode'], 'suggest')
        self.assertEqual(self.call('POST', '/login', body='', headers={'X-SSO-User': 'stranger'})[0], 403)
        same = {'X-SSO-User': 'dev-user', 'Origin': f'http://127.0.0.1:{self.port}'}
        self.assertEqual(self.call('POST', '/login', body='', headers=same)[0], 200, '발급 화면의 폼에서 보낸 요청')
        for origin in ('https://evil.example', 'null'):
            foreign = {'X-SSO-User': 'dev-user', 'Origin': origin}
            self.assertEqual(self.call('POST', '/login', body='', headers=foreign)[0], 403, f'Origin {origin}')

    def test_화면은_캐시하지_않고_같은_사이트_폼이_Origin을_보내게_한다(self) -> None:
        self.gateway(DEV_LOGIN='1')
        status, headers, _ = self.call('GET', '/login')
        self.assertEqual((headers['Cache-Control'], headers['X-Frame-Options']), ('no-store', 'DENY'))
        self.assertNotEqual(headers['Referrer-Policy'], 'no-referrer', 'no-referrer면 크롬이 Origin: null을 보낸다')

    def test_샘플_정책_파일에_문제가_없다(self) -> None:
        self.assertEqual(self.gateway().store.check(), [])


if __name__ == '__main__':
    unittest.main()
