import { NextRequest, NextResponse } from "next/server";
import { SERVICE_CODES } from "@/lib/liveService";
import { getLiveNow, getLiveHistory, kstYmd } from "@/lib/liveSnapshot";

/**
 * GET /api/live/stats
 * 공개 — 현재 진행 예배 정보 + 오늘 예배별 unique IP 합계 + 최근 N일(기본 14일) 일자×예배 카운트.
 *
 * ★ 부하 구조: 화면이 몇 개 열려 있든 DB · 유튜브 조회는 서버의 갱신 작업 하나만 한다
 *   (src/lib/liveSnapshot.ts). 이 API 는 저장된 결과를 돌려줄 뿐이다.
 *
 * ?view=now  → 현재 현황만 (실시간 예배 화면의 접속자 표시 · 방송 대기 확인용, 가벼움)
 * 그 외      → 현재 현황 + recent(일자별 · 시간대별, 같은 기간은 1분 공유)
 *   days=N | from=YYYY-MM-DD & to=YYYY-MM-DD (KST)
 *
 * Response:
 * {
 *   currentService: { code, label, inProgress, start, end, currentCount },
 *   nextService: { code, label, start },
 *   today: { date, perService: { dawn:N, eve:N, ... }, total },
 *   recent: [ { date, perService, total, youtubePerService, ..., hourly, youtubeHourly } ],
 *   serviceCodes, youtube, pollIntervalSec, combined, snapshotAt
 * }
 */
export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;

  let live;
  try {
    live = await getLiveNow();
  } catch (e) {
    console.error("[live/stats] 현황 계산 실패:", e instanceof Error ? e.message : e);
    return NextResponse.json({ error: "실시간 현황을 불러오지 못했습니다." }, { status: 503 });
  }

  const { at, ...nowFields } = live;
  const base = { ...nowFields, serviceCodes: SERVICE_CODES, snapshotAt: at };

  if (sp.get("view") === "now") {
    return NextResponse.json(base);
  }

  // 일자×예배 통계 기간 — from/to 우선, 없으면 최근 N일
  const days = Math.max(1, Math.min(365, parseInt(sp.get("days") || "14", 10) || 14));
  const fromStr = sp.get("from");
  const toStr = sp.get("to");
  const ymdOk = (v: string | null) => !!v && /^\d{4}-\d{2}-\d{2}$/.test(v);
  const now = new Date();
  const todayKst = kstYmd(now);
  let sinceDayStr: string;
  let untilDayStr: string;
  if (fromStr || toStr) {
    sinceDayStr = ymdOk(fromStr) ? fromStr! : "2009-01-01";
    untilDayStr = ymdOk(toStr) ? toStr! : todayKst;
  } else {
    sinceDayStr = kstYmd(new Date(now.getTime() - (days - 1) * 24 * 3600 * 1000));
    untilDayStr = todayKst;
  }

  try {
    const recent = await getLiveHistory(sinceDayStr, untilDayStr);
    return NextResponse.json({ ...base, recent });
  } catch (e) {
    console.error("[live/stats] 통계 집계 실패:", e instanceof Error ? e.message : e);
    return NextResponse.json({ ...base, recent: [] });
  }
}
