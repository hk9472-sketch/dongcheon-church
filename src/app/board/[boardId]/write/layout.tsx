import type { Metadata } from "next";

// 글쓰기·답글 화면은 검색엔진 수집 대상이 아님 (robots.txt 에서도 Disallow)
export const metadata: Metadata = {
  robots: { index: false, follow: false },
};

export default function WriteLayout({ children }: { children: React.ReactNode }) {
  return children;
}
