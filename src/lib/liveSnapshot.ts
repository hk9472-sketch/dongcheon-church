import prisma from "@/lib/db";
import { classifyService, nextServiceStart, loadWindows } from "@/lib/liveService";
import { pollYoutubeViewers, getPollIntervalSec } from "@/lib/youtubeViewers";

/**
 * 실시간 예배 현황 — 화면 수와 무관하게 서버에서 한 번만 계산해 두고 나눠 준다.
 *
 *  · 현재 현황(접속자 수 · 유튜브 시청자 · 다음 예배 · 오늘 합계)
 *      서버 안의 갱신 작업 하나가 관리자 설정 간격(yt_poll_interval_sec)마다 계산해 메모리에 저장.
 *      화면이 부르는 API 는 저장된 결과를 그대로 돌려줄 뿐 DB · 유튜브를 건드리지 않는다.
 *      갱신 작업은 첫 요청 때 켜지고, 2분 동안 아무도 보지 않으면 스스로 멈춘다(밤새 DB 조용).
 *  · 일자별 · 시간대별 통계(무거운 집계)
 *      같은 기간 요청은 1분 동안 한 번 계산한 결과를 공유한다.
 *
 * 상태는 globalThis 에 둔다 — 라우트마다 번들이 달라도 같은 Node 프로세스 안에서는 하나만 존재.
 */

export interface LiveNow {
  at: number;
  currentService: {
    code: string;
    label: string;
    inProgress: boolean;
    start: Date | null;
    end: Date | null;
    currentCount: number;
  };
  nextService: { code: string; label: string; start: Date } | null;
  today: { date: string; perService: Record<string, number>; total: number };
  youtube: {
    enabled: boolean;
    concurrent: number;
    cumulative: number;
    polledAt: number;
    reason: string;
    hasApiKey: boolean;
    hasUrl: boolean;
    videoId: string | null;
  };
  pollIntervalSec: number;
  combined: { currentNow: number; cumulativeToday: number };
}

export interface LiveHistoryDay {
  date: string;
  perService: Record<string, number>;
  total: number;
  youtubePerService: Record<string, { peak: number; delta: number }>;
  youtubeTotalPeak: number;
  youtubeTotalDelta: number;
  hourly: Record<number, number>;
  youtubeHourly: Record<number, { peak: number; delta: number }>;
}

interface HistEntry {
  at: number;
  data?: LiveHistoryDay[];
  inflight?: Promise<LiveHistoryDay[]>;
}

interface State {
  snap: LiveNow | null;
  inflight: Promise<LiveNow> | null;
  timer: ReturnType<typeof setTimeout> | null;
  lastDemand: number;
  hist: Map<string, HistEntry>;
}

const STATE_KEY = "__dcLiveSnapshot";
const MIN_TICK_SEC = 3;
const IDLE_STOP_MS = 2 * 60 * 1000; // 2분간 요청이 없으면 갱신 작업 멈춤
const HIST_TTL_MS = 60 * 1000; // 통계 집계 공유 시간
const HIST_KEEP_MS = 10 * 60 * 1000;
const HIST_MAX_KEYS = 50;

function state(): State {
  const g = globalThis as unknown as Record<string, State | undefined>;
  if (!g[STATE_KEY]) {
    g[STATE_KEY] = { snap: null, inflight: null, timer: null, lastDemand: 0, hist: new Map() };
  }
  return g[STATE_KEY]!;
}

export function kstYmd(d: Date): string {
  return new Date(d.getTime() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

// ------------------------------------------------------------
// 현재 현황 계산 (갱신 작업만 호출)
// ------------------------------------------------------------
async function computeNow(): Promise<LiveNow> {
  const now = new Date();
  const windows = await loadWindows();
  const svc = classifyService(now, windows);
  const next = nextServiceStart(now, windows);

  // 진행 중인 예배면 그 시간대 unique IP, 아니면 최근 30초(heartbeat 30초 간격 → 지금 보는 사람)
  let currentCount = 0;
  if (svc.inProgress && svc.start && svc.end) {
    const r = await prisma.$queryRaw<{ cnt: bigint }[]>`
      SELECT COUNT(DISTINCT ip) AS cnt
      FROM live_service_visits
      WHERE serviceCode = ${svc.code}
        AND createdAt >= ${svc.start}
        AND createdAt < ${svc.end}
    `;
    currentCount = r[0] ? Number(r[0].cnt) : 0;
  } else {
    const cutoff = new Date(now.getTime() - 30 * 1000);
    const r = await prisma.$queryRaw<{ cnt: bigint }[]>`
      SELECT COUNT(DISTINCT ip) AS cnt
      FROM live_service_visits
      WHERE createdAt >= ${cutoff}
    `;
    currentCount = r[0] ? Number(r[0].cnt) : 0;
  }

  // 오늘 예배별 unique IP (serviceDate 는 DATE — UTC 자정 기준 Date 로 비교)
  const todayYmd = kstYmd(now);
  const dayStart = new Date(todayYmd + "T00:00:00.000Z");
  const dayEnd = new Date(todayYmd + "T23:59:59.999Z");
  const rows = await prisma.$queryRaw<{ serviceCode: string; cnt: bigint }[]>`
    SELECT serviceCode, COUNT(DISTINCT ip) AS cnt
    FROM live_service_visits
    WHERE serviceDate >= ${dayStart} AND serviceDate <= ${dayEnd}
    GROUP BY serviceCode
  `;
  const perService: Record<string, number> = {};
  for (const r of rows) perService[r.serviceCode] = Number(r.cnt);
  const webTotalToday = Object.values(perService).reduce((s, n) => s + n, 0);

  // 유튜브 시청자 — 이 갱신 작업만 부른다 (화면 수와 무관)
  const yt = await pollYoutubeViewers().catch(() => null);
  const pollIntervalSec = await getPollIntervalSec().catch(() => 10);

  return {
    at: Date.now(),
    currentService: {
      code: svc.code,
      label: svc.label,
      inProgress: svc.inProgress,
      start: svc.start ?? null,
      end: svc.end ?? null,
      currentCount,
    },
    nextService: next ? { code: next.code, label: next.label, start: next.start } : null,
    today: { date: todayYmd, perService, total: webTotalToday },
    youtube: yt
      ? {
          enabled: yt.hasApiKey && yt.hasUrl,
          concurrent: yt.concurrent,
          cumulative: yt.cumulative,
          polledAt: yt.polledAt,
          reason: yt.reason,
          hasApiKey: yt.hasApiKey,
          hasUrl: yt.hasUrl,
          videoId: yt.videoId,
        }
      : {
          enabled: false,
          concurrent: 0,
          cumulative: 0,
          polledAt: 0,
          reason: "error",
          hasApiKey: false,
          hasUrl: false,
          videoId: null,
        },
    pollIntervalSec,
    combined: {
      currentNow: currentCount + (yt?.concurrent ?? 0),
      cumulativeToday: webTotalToday + (yt?.cumulative ?? 0),
    },
  };
}

/** 계산은 동시에 하나만 — 진행 중이면 그 결과를 같이 기다린다 */
function refresh(): Promise<LiveNow> {
  const s = state();
  if (s.inflight) return s.inflight;
  s.inflight = computeNow()
    .then((snap) => {
      s.snap = snap;
      return snap;
    })
    .finally(() => {
      s.inflight = null;
    });
  return s.inflight;
}

function intervalMs(s: State): number {
  return Math.max(MIN_TICK_SEC, s.snap?.pollIntervalSec ?? 10) * 1000;
}

/** 갱신 작업 — 타이머 하나만 존재. 최근 요청이 없으면 다음 주기를 잡지 않고 멈춘다 */
function scheduleTick(s: State) {
  if (s.timer) return;
  s.timer = setTimeout(async () => {
    s.timer = null;
    if (Date.now() - s.lastDemand > IDLE_STOP_MS) return;
    try {
      await refresh();
    } catch (e) {
      console.error("[liveSnapshot] 갱신 실패:", e instanceof Error ? e.message : e);
    }
    scheduleTick(s);
  }, intervalMs(s));
}

/** 화면용 — 저장된 현재 현황. 처음이거나 오래 멈춰 있던 뒤에만 이번 한 번 계산을 기다린다. */
export async function getLiveNow(): Promise<LiveNow> {
  const s = state();
  s.lastDemand = Date.now();
  let snap = s.snap;
  if (!snap || Date.now() - snap.at > intervalMs(s) * 3) {
    snap = await refresh();
  }
  scheduleTick(s);
  return snap;
}

// ------------------------------------------------------------
// 일자별 · 시간대별 통계 (기간별 1분 공유)
// ------------------------------------------------------------
async function computeHistory(sinceDayStr: string, untilDayStr: string): Promise<LiveHistoryDay[]> {
  // DATE 컬럼 비교용 — UTC 자정 기준으로 통일 (저장 시점과 일치)
  const sinceDay = new Date(sinceDayStr + "T00:00:00.000Z");
  const untilDay = new Date(untilDayStr + "T23:59:59.999Z");

  const rows = await prisma.$queryRaw<{ d: Date; serviceCode: string; cnt: bigint }[]>`
    SELECT serviceDate AS d, serviceCode, COUNT(DISTINCT ip) AS cnt
    FROM live_service_visits
    WHERE serviceDate >= ${sinceDay} AND serviceDate <= ${untilDay}
    GROUP BY serviceDate, serviceCode
    ORDER BY serviceDate DESC, serviceCode ASC
  `;
  const byDay = new Map<string, Record<string, number>>();
  for (const r of rows) {
    const ymd = new Date(r.d).toISOString().slice(0, 10);
    if (!byDay.has(ymd)) byDay.set(ymd, {});
    byDay.get(ymd)![r.serviceCode] = Number(r.cnt);
  }

  // 시간대별 (KST hour) unique IP
  const hourly = await prisma.$queryRaw<{ d: Date; h: number; cnt: bigint }[]>`
    SELECT
      DATE(CONVERT_TZ(createdAt, '+00:00', '+09:00')) AS d,
      HOUR(CONVERT_TZ(createdAt, '+00:00', '+09:00')) AS h,
      COUNT(DISTINCT ip) AS cnt
    FROM live_service_visits
    WHERE serviceDate >= ${sinceDay} AND serviceDate <= ${untilDay}
    GROUP BY d, h
  `;
  const hourlyByDay = new Map<string, Record<number, number>>();
  for (const r of hourly) {
    const ymd = new Date(r.d).toISOString().slice(0, 10);
    if (!hourlyByDay.has(ymd)) hourlyByDay.set(ymd, {});
    hourlyByDay.get(ymd)![Number(r.h)] = Number(r.cnt);
  }

  // YouTube 예배별 — 누적 (cumulativeEnd - cumulativeStart) = 그 예배 동안 시청한 사람
  const ytStats = await prisma.liveYoutubeServiceStat.findMany({
    where: { serviceDate: { gte: sinceDay, lte: untilDay } },
    select: {
      serviceCode: true,
      serviceDate: true,
      peakConcurrent: true,
      cumulativeStart: true,
      cumulativeEnd: true,
    },
  });
  const ytByDay = new Map<string, Record<string, { peak: number; delta: number }>>();
  for (const st of ytStats) {
    const ymd = new Date(st.serviceDate).toISOString().slice(0, 10);
    if (!ytByDay.has(ymd)) ytByDay.set(ymd, {});
    ytByDay.get(ymd)![st.serviceCode] = {
      peak: st.peakConcurrent,
      delta: Math.max(0, st.cumulativeEnd - st.cumulativeStart),
    };
  }

  // YouTube 시간대별
  const ytHourStats = await prisma.liveYoutubeHourStat.findMany({
    where: { serviceDate: { gte: sinceDay, lte: untilDay } },
    select: { serviceDate: true, hourKst: true, peakConcurrent: true, cumulativeStart: true, cumulativeEnd: true },
  });
  const ytHourlyByDay = new Map<string, Record<number, { peak: number; delta: number }>>();
  for (const st of ytHourStats) {
    const ymd = new Date(st.serviceDate).toISOString().slice(0, 10);
    if (!ytHourlyByDay.has(ymd)) ytHourlyByDay.set(ymd, {});
    ytHourlyByDay.get(ymd)![st.hourKst] = {
      peak: st.peakConcurrent,
      delta: Math.max(0, st.cumulativeEnd - st.cumulativeStart),
    };
  }

  // sinceDay → untilDay 일자 시퀀스 (DESC). UTC 정오 기준으로 timezone 안전.
  const recentDates: string[] = [];
  const startDate = new Date(sinceDayStr + "T12:00:00.000Z");
  const cursor = new Date(untilDayStr + "T12:00:00.000Z");
  while (cursor.getTime() >= startDate.getTime()) {
    recentDates.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() - 1);
    if (recentDates.length > 366) break;
  }

  return recentDates.map((d) => {
    const per = byDay.get(d) ?? {};
    const yt = ytByDay.get(d) ?? {};
    return {
      date: d,
      perService: per,
      total: Object.values(per).reduce((s, n) => s + n, 0),
      youtubePerService: yt,
      youtubeTotalPeak: Object.values(yt).reduce((s, v) => Math.max(s, v.peak), 0),
      youtubeTotalDelta: Object.values(yt).reduce((s, v) => s + v.delta, 0),
      hourly: hourlyByDay.get(d) ?? {},
      youtubeHourly: ytHourlyByDay.get(d) ?? {},
    };
  });
}

/** 같은 기간 요청은 1분 동안 한 번 계산한 결과를 공유 (계산 중이면 같이 기다림) */
export async function getLiveHistory(sinceDayStr: string, untilDayStr: string): Promise<LiveHistoryDay[]> {
  const s = state();
  const key = `${sinceDayStr}|${untilDayStr}`;
  const now = Date.now();
  const hit = s.hist.get(key);
  if (hit?.data && now - hit.at < HIST_TTL_MS) return hit.data;
  if (hit?.inflight) return hit.inflight;

  // 오래된 기간 정리 (관리자 화면에서 기간을 이것저것 바꿔도 메모리가 쌓이지 않게)
  for (const [k, v] of s.hist) {
    if (!v.inflight && now - v.at > HIST_KEEP_MS) s.hist.delete(k);
  }
  if (s.hist.size >= HIST_MAX_KEYS) {
    for (const [k, v] of s.hist) {
      if (!v.inflight) {
        s.hist.delete(k);
        if (s.hist.size < HIST_MAX_KEYS) break;
      }
    }
  }

  const p = computeHistory(sinceDayStr, untilDayStr)
    .then((data) => {
      s.hist.set(key, { at: Date.now(), data });
      return data;
    })
    .catch((e) => {
      s.hist.delete(key);
      throw e;
    });
  s.hist.set(key, { at: hit?.at ?? 0, data: hit?.data, inflight: p });
  return p;
}
