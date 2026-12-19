import { NextRequest, NextResponse } from "next/server";
import { bumpSharedCache } from "@/lib/sharedCache";
import prisma from "@/lib/db";

/** 숫자 칸 — 문자열("99")도 숫자로. 숫자가 아니거나 범위 밖이면 undefined(그 칸은 저장 안 함) */
function toInt(v: unknown, min: number, max: number): number | undefined {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) return undefined;
  return n;
}
/** 권한 레벨: 1(최고관리자) ~ 99(비회원 포함 누구나) */
const grant = (v: unknown) => toInt(v, 1, 99);

async function verifyAdmin(request: NextRequest) {
  const sessionToken = request.cookies.get("dc_session")?.value;
  if (!sessionToken) return null;
  const session = await prisma.session.findUnique({ where: { sessionToken } });
  if (!session || session.expires < new Date()) return null;
  const user = await prisma.user.findUnique({ where: { id: session.userId } });
  if (!user || user.isAdmin > 2) return null;
  return user;
}

// GET /api/admin/boards/[id]
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const admin = await verifyAdmin(request);
  if (!admin) return NextResponse.json({ message: "권한 없음" }, { status: 403 });

  const { id } = await params;
  const board = await prisma.board.findUnique({
    where: { id: parseInt(id, 10) },
    include: { categories: { orderBy: { sortOrder: "asc" } } },
  });
  if (!board) return NextResponse.json({ message: "게시판 없음" }, { status: 404 });

  return NextResponse.json(board);
}

// PUT /api/admin/boards/[id]
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const admin = await verifyAdmin(request);
  if (!admin) return NextResponse.json({ message: "권한 없음" }, { status: 403 });

  const { id } = await params;
  const body = await request.json();

  try {
    const board = await prisma.board.update({
      where: { id: parseInt(id, 10) },
      data: {
        title: body.title,
        boardType: body.boardType,
        skinName: body.skinName || null,
        postsPerPage: toInt(body.postsPerPage, 1, 1000),
        pagesPerBlock: toInt(body.pagesPerBlock, 1, 100),
        useCategory: body.useCategory,
        useComment: body.useComment,
        defaultCommentPolicy: body.defaultCommentPolicy,
        useSecret: body.useSecret,
        useReply: body.useReply,
        useHtml: body.useHtml,
        useFileUpload: body.useFileUpload,
        useAutolink: body.useAutolink,
        useShowIp: body.useShowIp,
        maxUploadSize: toInt(body.maxUploadSize, 0, 2147483647),
        grantList: grant(body.grantList),
        grantView: grant(body.grantView),
        grantWrite: grant(body.grantWrite),
        grantComment: grant(body.grantComment),
        grantReply: grant(body.grantReply),
        grantDelete: grant(body.grantDelete),
        grantNotice: grant(body.grantNotice),
        grantViewSecret: grant(body.grantViewSecret),
        sortOrder: toInt(body.sortOrder, -100000, 100000),
        showInMenu: body.showInMenu,
        showOnMain: body.showOnMain,
        requireLogin: body.requireLogin,
        guideText: body.guideText ?? null,
      },
    });

    // 카테고리 업데이트
    if (body.categories && Array.isArray(body.categories)) {
      const boardIdNum = parseInt(id, 10);
      const incoming = body.categories as { id?: number; name: string }[];

      // 기존 카테고리 ID 목록
      const existing = await prisma.category.findMany({
        where: { boardId: boardIdNum },
        select: { id: true },
      });
      const existingIds = new Set(existing.map((c) => c.id));
      const incomingIds = new Set(incoming.filter((c) => c.id).map((c) => c.id!));

      // 삭제: 기존에 있지만 incoming에 없는 카테고리
      const toDelete = [...existingIds].filter((eid) => !incomingIds.has(eid));
      if (toDelete.length > 0) {
        // 삭제되는 카테고리의 게시글은 카테고리 null로 변경 — updatedAt 보존 위해
        // 원시 SQL (Prisma.join 으로 IN 절 안전 바인딩)
        const placeholders = toDelete.map(() => "?").join(",");
        await prisma.$executeRawUnsafe(
          `UPDATE posts SET categoryId = NULL WHERE categoryId IN (${placeholders})`,
          ...toDelete
        );
        await prisma.category.deleteMany({
          where: { id: { in: toDelete } },
        });
      }

      // 업데이트/생성
      for (let idx = 0; idx < incoming.length; idx++) {
        const cat = incoming[idx];
        if (cat.id && existingIds.has(cat.id)) {
          // 기존 카테고리 업데이트
          await prisma.category.update({
            where: { id: cat.id },
            data: { name: cat.name, sortOrder: idx },
          });
        } else {
          // 새 카테고리 생성
          await prisma.category.create({
            data: { boardId: boardIdNum, name: cat.name, sortOrder: idx },
          });
        }
      }
    }

    bumpSharedCache("home"); // 첫 화면 위젯(게시판 이름·공개 범위) 즉시 반영
    return NextResponse.json(board);
  } catch (error) {
    console.error("Board update error:", error);
    return NextResponse.json({ message: "서버 오류" }, { status: 500 });
  }
}

// DELETE /api/admin/boards/[id]
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const admin = await verifyAdmin(request);
  if (!admin) return NextResponse.json({ message: "권한 없음" }, { status: 403 });

  const { id } = await params;
  const boardId = parseInt(id, 10);

  try {
    // 댓글 → 게시글 → 카테고리 → 게시판 순서로 삭제
    const posts = await prisma.post.findMany({
      where: { boardId },
      select: { id: true },
    });
    const postIds = posts.map((p) => p.id);

    if (postIds.length > 0) {
      await prisma.comment.deleteMany({ where: { postId: { in: postIds } } });
    }
    await prisma.post.deleteMany({ where: { boardId } });
    await prisma.category.deleteMany({ where: { boardId } });
    await prisma.board.delete({ where: { id: boardId } });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Board delete error:", error);
    return NextResponse.json({ message: "서버 오류" }, { status: 500 });
  }
}
