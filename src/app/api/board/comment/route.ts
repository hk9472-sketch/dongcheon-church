import { NextRequest, NextResponse } from "next/server";
import { bumpSharedCache } from "@/lib/sharedCache";
import prisma from "@/lib/db";
import { hashPassword, verifyPassword } from "@/lib/auth";
import { sanitizeHtml, stripAllHtml } from "@/lib/sanitize";
import { verifyCaptcha } from "@/lib/captcha";
import { getClientIp } from "@/lib/rateLimit";

/** 세션 쿠키에서 사용자 정보를 가져오는 헬퍼 */
async function getSessionUser(request: NextRequest) {
  const sessionToken = request.cookies.get("dc_session")?.value;
  if (!sessionToken) return null;
  const session = await prisma.session.findUnique({ where: { sessionToken } });
  if (!session || session.expires <= new Date()) return null;
  return prisma.user.findUnique({ where: { id: session.userId } });
}

// POST /api/board/comment - 댓글 작성
export async function POST(request: NextRequest) {
  try {
    const { postId, parentId, name, password, content, isSecret, captchaAnswer, captchaToken } = await request.json();

    if (!postId || !content?.trim()) {
      return NextResponse.json({ message: "필수 항목을 입력하세요." }, { status: 400 });
    }

    const post = await prisma.post.findUnique({ where: { id: postId } });
    if (!post) {
      return NextResponse.json({ message: "게시글이 존재하지 않습니다." }, { status: 404 });
    }

    // 댓글 정책 확인
    if (post.commentPolicy === "DISABLED") {
      return NextResponse.json({ message: "이 게시글은 댓글이 허용되지 않습니다." }, { status: 403 });
    }

    // 대댓글: parentId 검증 — 존재 확인 + 같은 게시글 소속 확인. 깊이 제한 없음(손자·증손자 허용).
    let normalizedParentId: number | null = null;
    if (parentId != null && parentId !== 0) {
      const parent = await prisma.comment.findUnique({ where: { id: Number(parentId) } });
      if (!parent || parent.postId !== postId) {
        return NextResponse.json({ message: "원본 댓글을 찾을 수 없습니다." }, { status: 400 });
      }
      normalizedParentId = parent.id;
    }

    // 세션 확인
    const sessionUser = await getSessionUser(request);

    // 게시판 권한 체크 (grantComment)
    const board = await prisma.board.findUnique({ where: { id: post.boardId } });
    if (!board) {
      return NextResponse.json({ message: "게시판이 존재하지 않습니다." }, { status: 404 });
    }

    const effectiveUserLevel = sessionUser ? sessionUser.level : 99;
    const isAdminUser = !!sessionUser && sessionUser.isAdmin <= 2;
    // grantComment === 99면 비회원도 허용. 그 외에는 userLevel <= grantComment 필요.
    if (!isAdminUser && effectiveUserLevel > board.grantComment) {
      return NextResponse.json({ message: "댓글 작성 권한이 없습니다." }, { status: 403 });
    }

    let authorId: number | null = null;
    let authorName = name || "익명";
    let hashedPw: string | null = null;

    if (sessionUser) {
      // 로그인 사용자: authorId 는 세션 회원 id 로 저장.
      // 이름은 입력값 있으면 그것 우선, 비어 있으면 회원명 (예: "주교" 같은 단체/역할명 허용).
      // authorId 가 저장돼 있어 도용 시 추적 가능.
      authorId = sessionUser.id;
      authorName = name?.trim() || sessionUser.name;
    } else {
      // 비로그인: 이름·비밀번호 + CAPTCHA 필수
      if (!name?.trim() || !password) {
        return NextResponse.json({ message: "이름과 비밀번호를 입력하세요." }, { status: 400 });
      }
      if (!captchaAnswer || !captchaToken || !verifyCaptcha(String(captchaAnswer), String(captchaToken))) {
        return NextResponse.json({ message: "자동 입력 방지 숫자가 올바르지 않습니다." }, { status: 400 });
      }
      hashedPw = await hashPassword(password);
    }

    // 게시글 본문과 동일한 리치 텍스트 규칙으로 안전화 — <p>/<br>/<strong>/<a> 등 허용,
    // 스크립트·위험 요소는 제거. 빈 판정은 태그 제거 기준.
    const safeContent = sanitizeHtml(content);
    if (!stripAllHtml(safeContent).trim()) {
      return NextResponse.json({ message: "내용을 입력하세요." }, { status: 400 });
    }

    const comment = await prisma.comment.create({
      data: {
        postId,
        parentId: normalizedParentId,
        authorId,
        authorName,
        password: hashedPw,
        content: safeContent,
        isSecret: !!isSecret,
        authorIp: (() => {
          const ip = getClientIp(request);
          return ip !== "unknown" ? ip.slice(0, 45) : null;
        })(),
      },
    });

    // 댓글 수 업데이트 — Prisma 5+ 는 updateMany 에서도 @updatedAt 이 갱신되므로
    // 원시 SQL 로 updatedAt 건드리지 않고 totalComment 만 증가시킨다.
    await prisma.$executeRaw`UPDATE posts SET totalComment = totalComment + 1 WHERE id = ${postId}`;

    bumpSharedCache("home"); // 첫 화면 위젯 즉시 갱신
    return NextResponse.json({ id: comment.id });
  } catch (error) {
    console.error("Comment error:", error);
    return NextResponse.json({ message: "서버 오류" }, { status: 500 });
  }
}

// PUT /api/board/comment - 댓글 수정
export async function PUT(request: NextRequest) {
  try {
    const { commentId, password, content } = await request.json();

    if (!commentId || !content?.trim()) {
      return NextResponse.json({ message: "필수 항목을 입력하세요." }, { status: 400 });
    }

    const comment = await prisma.comment.findUnique({ where: { id: commentId } });
    if (!comment) {
      return NextResponse.json({ message: "댓글이 존재하지 않습니다." }, { status: 404 });
    }

    // 해당 게시글의 commentPolicy 확인 (관리자는 예외)
    const post = await prisma.post.findUnique({ where: { id: comment.postId } });

    // 세션 기반 권한 확인
    const sessionUser = await getSessionUser(request);
    let hasEditPermission = false;

    if (sessionUser) {
      if (sessionUser.isAdmin <= 2) {
        hasEditPermission = true; // 관리자
      } else if (comment.authorId && comment.authorId === sessionUser.id) {
        // 작성자 본인: DISABLED 만 차단, ALLOW/ALLOW_EDIT 모두 허용
        if (post?.commentPolicy === "DISABLED") {
          return NextResponse.json({ message: "이 게시글에서는 댓글 수정이 허용되지 않습니다." }, { status: 403 });
        }
        hasEditPermission = true;
      } else {
        // 게시판 수정 권한 확인
        if (post) {
          const perm = await prisma.boardUserPermission.findUnique({
            where: { userId_boardId: { userId: sessionUser.id, boardId: post.boardId } },
          });
          if (perm?.canEdit) hasEditPermission = true;
        }
      }
    }

    if (!hasEditPermission) {
      if (comment.authorId === null && comment.password) {
        // 비회원 댓글: 비밀번호 확인 + commentPolicy 확인
        if (!post || post.commentPolicy !== "ALLOW_EDIT") {
          return NextResponse.json({ message: "이 게시글에서는 댓글 수정이 허용되지 않습니다." }, { status: 403 });
        }
        const valid = await verifyPassword(password, comment.password);
        if (!valid) {
          return NextResponse.json({ message: "비밀번호가 일치하지 않습니다." }, { status: 403 });
        }
      } else {
        return NextResponse.json({ message: "수정 권한이 없습니다." }, { status: 403 });
      }
    }

    const safeContent = sanitizeHtml(content);
    if (!stripAllHtml(safeContent).trim()) {
      return NextResponse.json({ message: "내용을 입력하세요." }, { status: 400 });
    }

    await prisma.comment.update({
      where: { id: commentId },
      data: { content: safeContent },
    });

    bumpSharedCache("home"); // 첫 화면 위젯 즉시 갱신
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Edit comment error:", error);
    return NextResponse.json({ message: "서버 오류" }, { status: 500 });
  }
}

// DELETE /api/board/comment - 댓글 삭제
export async function DELETE(request: NextRequest) {
  try {
    const { commentId, password } = await request.json();

    const comment = await prisma.comment.findUnique({ where: { id: commentId } });
    if (!comment) {
      return NextResponse.json({ message: "댓글이 존재하지 않습니다." }, { status: 404 });
    }

    // 세션 기반 권한 확인
    const sessionUser = await getSessionUser(request);
    let hasDeletePermission = false;

    if (sessionUser) {
      if (sessionUser.isAdmin <= 2) {
        hasDeletePermission = true; // 관리자
      } else if (comment.authorId && comment.authorId === sessionUser.id) {
        hasDeletePermission = true; // 작성자 본인
      } else {
        // 게시판 삭제 권한 확인
        const post = await prisma.post.findUnique({ where: { id: comment.postId } });
        if (post) {
          const perm = await prisma.boardUserPermission.findUnique({
            where: { userId_boardId: { userId: sessionUser.id, boardId: post.boardId } },
          });
          if (perm?.canDelete) hasDeletePermission = true;
        }
      }
    }

    if (!hasDeletePermission) {
      if (comment.authorId === null && comment.password) {
        // 비회원 댓글: 비밀번호로 확인
        const valid = await verifyPassword(password, comment.password);
        if (!valid) {
          return NextResponse.json({ message: "비밀번호가 일치하지 않습니다." }, { status: 403 });
        }
      } else {
        return NextResponse.json({ message: "삭제 권한이 없습니다." }, { status: 403 });
      }
    }

    await prisma.comment.delete({ where: { id: commentId } });

    // 댓글 수 감소 — 원시 SQL 로 updatedAt 보존.
    await prisma.$executeRaw`UPDATE posts SET totalComment = GREATEST(totalComment - 1, 0) WHERE id = ${comment.postId}`;

    bumpSharedCache("home"); // 첫 화면 위젯 즉시 갱신
    return NextResponse.json({ success: true });
  } catch (error) {
    console.error("Delete comment error:", error);
    return NextResponse.json({ message: "서버 오류" }, { status: 500 });
  }
}
