import { abortError } from './types';

/**
 * p가 ms 안에 끝나지 않으면 message로 실패하고, signal이 중단되면 AbortError로 실패한다.
 * p 자체를 취소하지는 않는다. 응답이 없는 단계에서 패널이 멈춘 채로 남지 않게 하려고 쓴다.
 */
export function withTimeout<T>(p: PromiseLike<T>, ms: number, message: string, signal?: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => finish(() => reject(abortError()));
    const finish = (f: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      f();
    };
    if (signal?.aborted) return finish(() => reject(abortError()));
    timer = setTimeout(() => finish(() => reject(new Error(message))), ms);
    signal?.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(p).then(
      (v) => finish(() => resolve(v)),
      (e) => finish(() => reject(e)),
    );
  });
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
