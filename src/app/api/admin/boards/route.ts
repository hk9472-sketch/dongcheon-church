import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/db";

/** 숫자 칸 — 문자열("99")도 숫자로. 숫자가 아니거나 범위 밖이면 undefined(그 칸은 저장 안 함) */
function toInt(v: unknown, min: number, max: number): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) return undefined;
  return n;
}
/** 권한 레벨: 1(최고관리자) ~ 99(비회원 포함 누구나) */
const grant = (v: unknown) => toInt(v, 1, 99);

// 관리자 인증 헬퍼
async function verifyAdmin(request: NextRequest) {
  const sessionToken = request.cookies.get("dc_session")?.value;
  if (!sessionToken) return null;
  const session = await prisma.session.findUnique({ where: { sessionToken } });
  if (!session || session.expires < new Date()) return null;
  const user = await prisma.user.findUnique({ where: { id: session.userId } });
  if (!user || user.isAdmin > 2) return null;
  return user;
}

// GET /api/admin/boards - 전체 게시판 목록
export async function GET(request: NextRequest) {
  const admin = await verifyAdmin(request);
  if (!admin) return NextResponse.json({ message: "권한 없음" }, { status: 403 });

  const boards = await prisma.board.findMany({
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    include: { group: { select: { name: true } } },
  });
  return NextResponse.json(boards);
}

// POST /api/admin/boards - 게시판 생성
export async function POST(request: NextRequest) {
  const admin = await verifyAdmin(request);
  if (!admin) return NextResponse.json({ message: "권한 없음" }, { status: 403 });

  try {
    const body = await request.json();

    // slug 중복 확인
    const existing = await prisma.board.findUnique({ where: { slug: body.slug } });
    if (existing) {
      return NextResponse.json({ message: "이미 존재하는 게시판 ID입니다." }, { status: 409 });
    }

    // 기본 그룹
    let group = await prisma.group.findFirst();
    if (!group) {
      group = await prisma.group.create({
        data: { name: "동천교회", isOpen: true, useJoin: true, joinLevel: 9 },
      });
    }

    const board = await prisma.board.create({
      data: {
        slug: body.slug,
        title: body.title,
        boardType: body.boardType || "BBS",
        skinName: body.skinName || null,
        groupId: group.id,
        postsPerPage: toInt(body.postsPerPage, 1, 1000) ?? 15,
        pagesPerBlock: toInt(body.pagesPerBlock, 1, 100) ?? 8,
        useCategory: body.useCategory ?? false,
        useComment: body.useComment ?? true,
        defaultCommentPolicy: body.defaultCommentPolicy || "ALLOW_EDIT",
        useSecret: body.useSecret ?? true,
        useReply: body.useReply ?? true,
        useHtml: body.useHtml ?? true,
        useFileUpload: body.useFileUpload ?? false,
        useAutolink: body.useAutolink ?? true,
        useShowIp: body.useShowIp ?? false,
        maxUploadSize: toInt(body.maxUploadSize, 1, 2147483647) ?? 2097152,
        grantList: grant(body.grantList) ?? 99,
        grantView: grant(body.grantView) ?? 99,
        grantWrite: grant(body.grantWrite) ?? 10,
        grantComment: grant(body.grantComment) ?? 10,
        grantReply: grant(body.grantReply) ?? 10,
        grantDelete: grant(body.grantDelete) ?? 1,
        grantNotice: grant(body.grantNotice) ?? 1,
        grantViewSecret: grant(body.grantViewSecret) ?? 1,
        sortOrder: toInt(body.sortOrder, -100000, 100000) ?? 0,
        showInMenu: body.showInMenu ?? true,
        showOnMain: body.showOnMain ?? true,
        requireLogin: body.requireLogin ?? false,
      },
    });

    // 카테고리 생성
    if (body.categories && Array.isArray(body.categories) && body.categories.length > 0) {
      await prisma.category.createMany({
        data: body.categories.map((name: string, idx: number) => ({
          boardId: board.id,
          name,
          sortOrder: idx,
        })),
      });
    }

    return NextResponse.json({ id: board.id, slug: board.slug });
  } catch (error) {
    console.error("Board create error:", error);
    return NextResponse.json({ message: "서버 오류" }, { status: 500 });
  }
}
