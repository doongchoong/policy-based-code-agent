import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { withTimeout } from '../src/core/async';
import { isAbortError } from '../src/core/types';

const never = new Promise<string>(() => {});

describe('withTimeout', () => {
  it('제때 끝나면 그 값을 돌려준다', async () => {
    assert.equal(await withTimeout(Promise.resolve('ok'), 100, '늦음'), 'ok');
  });

  it('끝나지 않으면 정한 메시지로 실패한다', async () => {
    await assert.rejects(withTimeout(never, 20, '늦음'), /늦음/);
  });

  it('원래 오류는 그대로 넘긴다', async () => {
    await assert.rejects(withTimeout(Promise.reject(new Error('원래 오류')), 100, '늦음'), /원래 오류/);
  });

  it('중단하면 AbortError로 바로 실패한다', async () => {
    const ac = new AbortController();
    const p = withTimeout(never, 10_000, '늦음', ac.signal);
    ac.abort();
    await assert.rejects(p, (e) => isAbortError(e));
  });

  it('이미 중단된 신호면 기다리지 않는다', async () => {
    const ac = new AbortController();
    ac.abort();
    await assert.rejects(withTimeout(never, 10_000, '늦음', ac.signal), (e) => isAbortError(e));
  });
});
