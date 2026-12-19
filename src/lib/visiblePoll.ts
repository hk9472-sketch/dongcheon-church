/**
 * 화면에 보이는 동안만 주기적으로 실행하는 폴링.
 *  · 다른 탭으로 가거나 창을 내리면(hidden) 멈춘다 — 켜 두기만 한 창이 서버를 계속 부르지 않게.
 *  · 다시 보이면 즉시 한 번 실행하고 주기를 재개한다 (밀린 내용 바로 반영).
 * 반환값: 정리 함수 (useEffect cleanup 에서 호출)
 */
export function startVisiblePolling(fn: () => void, intervalMs: number): () => void {
  let timer: ReturnType<typeof setInterval> | null = null;
  const start = () => {
    if (timer) return;
    fn();
    timer = setInterval(fn, intervalMs);
  };
  const stop = () => {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };
  const onVisibility = () => (document.visibilityState === "hidden" ? stop() : start());
  if (document.visibilityState !== "hidden") start();
  document.addEventListener("visibilitychange", onVisibility);
  return () => {
    stop();
    document.removeEventListener("visibilitychange", onVisibility);
  };
}
