/**
 * 서버 공유 캐시 — 같은 키의 요청은 TTL 동안 한 번만 계산하고 결과를 나눠 쓴다.
 *
 *  · 화면(요청) 수가 늘어도 DB 조회는 TTL 마다 한 번 → 부하가 접속 수에 비례하지 않음.
 *  · 계산 중에 들어온 같은 키 요청은 그 계산을 같이 기다린다 (중복 계산 없음).
 *  · tag 단위 무효화: 글·댓글 저장처럼 내용이 바뀌는 곳에서 bumpSharedCache(tag) 를 부르면
 *    그 tag 의 캐시는 다음 요청에서 바로 새로 계산된다 (TTL 을 기다리지 않음).
 *  · 상태는 globalThis 에 둔다 — 라우트마다 번들이 달라도 같은 Node 프로세스 안에서는 하나.
 *  · 결과 객체는 여러 요청이 공유하므로, 받은 쪽에서 고치지(mutate) 말 것.
 */

interface Entry {
  at: number;
  ver: number;
  data?: unknown;
  inflight?: Promise<unknown>;
}

interface Store {
  entries: Map<string, Entry>;
  versions: Map<string, number>;
}

const STORE_KEY = "__dcSharedCache";
const MAX_ENTRIES = 200;

function store(): Store {
  const g = globalThis as unknown as Record<string, Store | undefined>;
  if (!g[STORE_KEY]) g[STORE_KEY] = { entries: new Map(), versions: new Map() };
  return g[STORE_KEY]!;
}

/** tag 에 속한 캐시를 무효화 (다음 요청에서 새로 계산) */
export function bumpSharedCache(tag: string): void {
  const s = store();
  s.versions.set(tag, (s.versions.get(tag) ?? 0) + 1);
}

export async function sharedCached<T>(
  key: string,
  tag: string,
  ttlMs: number,
  compute: () => Promise<T>,
): Promise<T> {
  const s = store();
  const fullKey = `${tag}|${key}`;
  const ver = s.versions.get(tag) ?? 0;
  const now = Date.now();
  const hit = s.entries.get(fullKey);
  if (hit && hit.ver === ver) {
    if (hit.data !== undefined && now - hit.at < ttlMs) return hit.data as T;
    if (hit.inflight) return hit.inflight as Promise<T>;
  }

  if (s.entries.size >= MAX_ENTRIES) {
    for (const [k, v] of s.entries) {
      if (!v.inflight) s.entries.delete(k);
      if (s.entries.size < MAX_ENTRIES / 2) break;
    }
  }

  const p = compute()
    .then((data) => {
      // 계산 중에 무효화됐으면 저장하지 않음 (다음 요청이 새로 계산)
      if ((s.versions.get(tag) ?? 0) === ver) s.entries.set(fullKey, { at: Date.now(), ver, data });
      else s.entries.delete(fullKey);
      return data;
    })
    .catch((e) => {
      s.entries.delete(fullKey);
      throw e;
    });
  s.entries.set(fullKey, { at: hit?.at ?? 0, ver, inflight: p });
  return p;
}
