/**
 * 게시판 IP 표시 (Board.useShowIp) — 제로보드의 'IP 보이기' 대응.
 *
 *  · 관리자(isAdmin <= 2): 전체 IP  (예: 121.162.33.4)
 *  · 그 외: 앞 두 자리만            (예: 121.162.*.*)
 *    개인정보 보호 — 전체 IP 는 화면/응답에 싣지 않는다(서버에서 가려서 보냄).
 */
export function displayIp(ip: string | null | undefined, full: boolean): string | null {
  if (!ip) return null;
  let v = ip.trim();
  if (!v || v === "unknown") return null;
  // IPv4-mapped IPv6 (::ffff:1.2.3.4) → IPv4
  const mapped = v.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (mapped) v = mapped[1];
  if (full) return v;

  const v4 = v.match(/^(\d+)\.(\d+)\.\d+\.\d+$/);
  if (v4) return `${v4[1]}.${v4[2]}.*.*`;
  if (v.includes(":")) {
    const groups = v.split(":").filter(Boolean);
    return `${groups.slice(0, 2).join(":")}:*`;
  }
  return null;
}
