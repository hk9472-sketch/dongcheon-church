"use client";

import { useEffect, useState } from "react";

interface Stats {
  currentService: { code: string; label: string; inProgress: boolean; currentCount: number };
  youtube: { enabled: boolean; concurrent: number; cumulative: number };
  pollIntervalSec?: number;
}

export default function LiveViewerCount() {
  const [data, setData] = useState<Stats | null>(null);
  // 갱신 주기는 관리자 설정(yt_poll_interval_sec)을 따름. 첫 응답에서 받은 값으로 재설정.
  const [intervalMs, setIntervalMs] = useState(10_000);

  useEffect(() => {
    let stopped = false;
    const fetchOnce = () => {
      fetch("/api/live/stats?view=now")
        .then((r) => r.json())
        .then((d) => {
          if (stopped) return;
          setData(d);
          if (typeof d?.pollIntervalSec === "number" && d.pollIntervalSec >= 3) {
            setIntervalMs(d.pollIntervalSec * 1000);
          }
        })
        .catch(() => {});
    };
    fetchOnce();
    const t = setInterval(fetchOnce, intervalMs);
    return () => {
      stopped = true;
      clearInterval(t);
    };
  }, [intervalMs]);

  if (!data) return null;
  const { inProgress, currentCount } = data.currentService;
  const yt = data.youtube;

  return (
    <span
      className={`flex flex-col items-end px-3 py-1 rounded-lg border leading-tight ${
        inProgress ? "bg-emerald-50 border-emerald-200" : "bg-blue-50 border-blue-200"
      }`}
    >
      <span className="flex items-center gap-1.5">
        <svg
          className={`w-3.5 h-3.5 ${inProgress ? "text-emerald-600" : "text-blue-500"}`}
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          viewBox="0 0 24 24"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M15 19.128a9.38 9.38 0 002.625.372 9.337 9.337 0 004.121-.952 4.125 4.125 0 00-7.533-2.493M15 19.128v-.003c0-1.113-.285-2.16-.786-3.07M15 19.128v.106A12.318 12.318 0 018.624 21c-2.331 0-4.512-.645-6.374-1.766l-.001-.109a6.375 6.375 0 0111.964-3.07M12 6.375a3.375 3.375 0 11-6.75 0 3.375 3.375 0 016.75 0zm8.25 2.25a2.625 2.625 0 11-5.25 0 2.625 2.625 0 015.25 0z"
          />
        </svg>
        <span className={`text-xs font-bold ${inProgress ? "text-emerald-700" : "text-blue-700"}`}>
          현재 {currentCount}명
        </span>
      </span>
      {yt.enabled && (
        <span className="text-[11px] text-red-600 font-semibold mt-0.5">
          유튜브: {yt.concurrent}
        </span>
      )}
    </span>
  );
}
