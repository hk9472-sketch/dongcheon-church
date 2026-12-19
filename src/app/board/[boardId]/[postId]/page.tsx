import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { cookies } from "next/headers";
import prisma from "@/lib/db";
import { formatDate } from "@/lib/utils";
import { getCurrentUser } from "@/lib/auth";
import { sanitizeHtml } from "@/lib/sanitize";
import CommentSection from "@/components/board/CommentSection";
import PostActions from "@/components/board/PostActions";
import SecretPostUnlock from "@/components/board/SecretPostUnlock";
import HitCounter from "@/components/board/HitCounter";
import FloppyIcon from "@/components/icons/FloppyIcon";
import { displayIp } from "@/lib/ipDisplay";
import BoardGuideBox from "@/components/board/BoardGuideBox";


// ============================================================
// 게시글 상세 페이지 (제로보드 view.php 대체)
// URL: /board/[boardId]/[postId]
// ============================================================

interface PageProps {
  params: Promise<{ boardId: string; postId: string }>;
}

export default async function PostDetailPage({ params }: PageProps) {
  const { boardId, postId } = await params;
  const postNo = parseInt(postId, 10);
  if (isNaN(postNo)) notFound();

  // 1. 게시판 설정
  const board = await prisma.board.findUnique({
    where: { slug: boardId },
  });
  if (!board) notFound();

  // 2. 게시글 조회 (제로보드: select * from $t_board_$id where no='$no')
  const post = await prisma.post.findFirst({
    where: { id: postNo, boardId: board.id },
    include: { attachments: { orderBy: { sortOrder: "asc" } } },
  });
  if (!post) notFound();

  // 3. 현재 사용자 확인 + 권한 체크
  const currentUser = await getCurrentUser();
  const userLevel = currentUser?.level ?? 99;

  // grantView 체크: 열람 권한 없으면 로그인 유도 또는 접근 불가
  if (userLevel > board.grantView) {
    if (!currentUser) {
      redirect(`/auth/login?redirect=/board/${boardId}/${postId}`);
    }
    return (
      <div className="bg-white rounded-lg shadow-sm border p-12 text-center">
        <p className="text-4xl mb-4">🔒</p>
        <h2 className="text-lg font-semibold text-gray-700 mb-2">접근 권한이 없습니다</h2>
        <p className="text-sm text-gray-500">이 게시판은 열람 권한이 있는 회원만 접근할 수 있습니다.</p>
        <Link prefetch={false} href={`/board/${boardId}`} className="mt-4 inline-block text-blue-600 text-sm hover:underline">
          목록으로
        </Link>
      </div>
    );
  }

  // 쿠키 스토어 (비밀글 unlock 확인용)
  const cookieStore = await cookies();
  const hasUnlockCookie = !!cookieStore.get(`dc_post_unlock_${post.id}`)?.value;

  // 비밀글 접근 권한 체크
  // - 관리자(isAdmin <= board.grantViewSecret 기준) 또는 작성자 본인만 열람 가능
  // - unlock 쿠키 보유자는 post.password 유무와 무관하게 통과.
  //   (평문 비번 매칭 후 password=null 로 reset 된 케이스 대응 — 그 사용자는
  //    이미 정당한 비번을 알고 있던 사람이므로 30분 쿠키 동안 열람 인정)
  const isSecretBlocked =
    post.isSecret &&
    !((currentUser?.isAdmin ?? 3) <= board.grantViewSecret) &&
    !(currentUser?.id !== undefined && currentUser.id === post.authorId) &&
    !hasUnlockCookie;

  // 조회수 증가는 <HitCounter /> 클라이언트 컴포넌트가 /api/board/view 를 호출해 처리.
  // Server Component 에서는 cookies().set() 이 렌더 단계에 따라 실패할 수 있어,
  // 과거에는 카운트만 증가하고 쿠키가 안 찍혀 무한 증가하는 문제가 있었다.
  // Route Handler 는 쿠키 쓰기가 항상 허용되므로 24시간 중복 방지가 확실히 걸린다.

  // 수정/삭제 권한 확인
  // isGuestPost: authorId=null 인 글 (구 비회원/이관)
  // hasPassword: 글에 비밀번호가 설정돼 있어 알면 누구나 수정/삭제 시도 가능
  const isGuestPost = post.authorId === null;
  const hasPassword = !!post.password;
  let canEdit = false;
  let canDelete = false;
  if (currentUser) {
    if (currentUser.isAdmin <= 2) {
      canEdit = true;
      canDelete = true;
    } else if (!isGuestPost && post.authorId === currentUser.id) {
      // 작성자 본인
      canEdit = true;
      canDelete = true;
    } else {
      const perm = await prisma.boardUserPermission.findUnique({
        where: { userId_boardId: { userId: currentUser.id, boardId: board.id } },
      });
      if (perm) {
        canEdit = perm.canEdit;
        canDelete = perm.canDelete;
      }
    }
  }

  // 비밀글 차단 시 안내 화면 반환
  if (isSecretBlocked) {
    return (
      <div className="space-y-4">
        <div className="flex items-center justify-between">
          <Link prefetch={false} href={`/board/${boardId}`} className="text-lg font-bold text-gray-800 hover:text-blue-700">
            {board.title}
          </Link>
        </div>
        <article className="bg-white rounded-lg shadow-sm border border-gray-400 overflow-hidden">
          <div className="border-b border-gray-300 px-6 py-4">
            <h1 className="text-lg font-bold text-gray-900 mb-3">
              <span className="mr-1 text-gray-400" title="비밀글">🔒</span>
              {post.subject}
            </h1>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-gray-500">
              <span><strong className="text-gray-700">{post.authorName}</strong></span>
              <span>{formatDate(post.createdAt)}</span>
              {post.lastEditedAt && (
                <span className="text-orange-600 text-xs">
                  수정: {formatDate(post.lastEditedAt)}
                </span>
              )}
            </div>
          </div>
          <div className="px-6 py-12 text-center text-gray-500">
            <p className="text-4xl mb-4">🔒</p>
            <p className="text-base font-medium text-gray-700 mb-1">비밀글입니다</p>
            <p className="text-sm text-gray-500">
              {post.password
                ? "작성자가 공유한 비밀번호를 입력하거나 권한 있는 계정으로 로그인하면 열람할 수 있습니다."
                : "작성자가 공유 비밀번호를 설정하지 않았습니다. 작성자 본인 또는 권한 있는 계정으로 로그인해 주세요."}
            </p>

            {/* 작성자가 공유 비번을 설정해 둔 글: 비번 입력으로 unlock 가능 */}
            {post.password && <SecretPostUnlock postId={post.id} />}

            {/* 비로그인 사용자: 로그인하면 본인 작성 글 또는 권한자 케이스 자동 통과 */}
            {!currentUser && (
              <div className="mt-4">
                <Link prefetch={false}
                  href={`/auth/login?redirect=/board/${boardId}/${postId}`}
                  className="inline-block px-5 py-2 text-sm bg-blue-700 text-white rounded hover:bg-blue-800"
                >
                  로그인하기
                </Link>
              </div>
            )}
          </div>
        </article>
        <div className="flex items-center justify-between">
          <Link prefetch={false} href={`/board/${boardId}`} className="px-5 py-2 text-sm border border-gray-400 rounded hover:bg-gray-50">
            목록
          </Link>
        </div>
      </div>
    );
  }

  // IP 표시 (게시판 설정 useShowIp) — 관리자는 전체, 그 외는 앞 두 자리만. 설정 꺼짐이면 표시 안 함.
  const ipFull = currentUser ? currentUser.isAdmin <= 2 : false;
  const showIpFor = (ip: string | null | undefined) => (board.useShowIp ? displayIp(ip, ipFull) : null);

  // 4. 댓글 조회 (제로보드: select * from $t_comment_$id where parent='$no')
  const comments = await prisma.comment.findMany({
    where: { postId: post.id },
    orderBy: { createdAt: "asc" },
  });

  // 5. 인근 게시글 목록 (목록 화면과 같은 headnum/arrangenum 순서 기준
  //    앞/뒤 각 5건). 현재글 포함, 공지 제외.
  const nearbyFields = {
    id: true, subject: true, authorName: true, createdAt: true,
    hit: true, totalComment: true, isSecret: true, depth: true,
    _count: { select: { attachments: true } },
    headnum: true, arrangenum: true,
  } as const;
  const [prevList, nextList] = await Promise.all([
    prisma.post.findMany({
      where: {
        boardId: board.id,
        isNotice: false,
        OR: [
          { headnum: { lt: post.headnum } },
          { headnum: post.headnum, arrangenum: { lt: post.arrangenum } },
        ],
      },
      orderBy: [{ headnum: "desc" }, { arrangenum: "desc" }],
      take: 5,
      select: nearbyFields,
    }),
    prisma.post.findMany({
      where: {
        boardId: board.id,
        isNotice: false,
        OR: [
          { headnum: { gt: post.headnum } },
          { headnum: post.headnum, arrangenum: { gt: post.arrangenum } },
        ],
      },
      orderBy: [{ headnum: "asc" }, { arrangenum: "asc" }],
      take: 5,
      select: nearbyFields,
    }),
  ]);
  // 출력 순서: prev 역순 (목록의 순서 = headnum/arrangenum asc) → current → next
  const nearbyPosts = [
    ...prevList.reverse().map((p) => ({ ...p, isCurrent: false })),
    {
      id: post.id,
      subject: post.subject,
      authorName: post.authorName,
      createdAt: post.createdAt,
      hit: post.hit,
      totalComment: post.totalComment,
      isSecret: post.isSecret,
      depth: post.depth,
      _count: { attachments: post.attachments.length },
      headnum: post.headnum,
      arrangenum: post.arrangenum,
      isCurrent: true,
    },
    ...nextList.map((p) => ({ ...p, isCurrent: false })),
  ];

  // 6. 관련 답글 조회 (같은 headnum 그룹)
  let replyList: { id: number; subject: string; authorName: string; depth: number; arrangenum: number; createdAt: Date }[] = [];
  if (post.headnum !== 0) {
    replyList = await prisma.post.findMany({
      where: {
        boardId: board.id,
        headnum: post.headnum,
        id: { not: post.id },
      },
      orderBy: { arrangenum: "asc" },
      take: 20,
    });
  }
  const posts = replyList;

  // 본문 렌더링 (HTML 허용 여부에 따라) + XSS 방지를 위한 sanitize
  const rawContentHtml = post.useHtml
    ? post.content
    : post.content.replace(/\n/g, "<br />");
  const contentHtml = sanitizeHtml(rawContentHtml);

  // 갤러리 유형: 첨부파일 중 이미지만 추출
  const isGallery = board.boardType === "GALLERY";
  const isImageFile = (name: string) => /\.(jpg|jpeg|png|gif|webp|bmp)$/i.test(name);
  const galleryImages: { src: string; alt: string }[] = isGallery
    ? post.attachments
        .filter((a) => isImageFile(a.fileName))
        .map((a) => ({
          src: `/api/image?attachmentId=${a.id}`,
          alt: a.origName || a.fileName,
        }))
    : [];

  return (
    <div className="space-y-4">
      {/* 조회수 증가 — 클라이언트에서 Route Handler 호출 */}
      <HitCounter postId={post.id} />

      {/* 게시판 제목 */}
      <div className="flex items-center justify-between">
        <Link prefetch={false} href={`/board/${boardId}`} className="text-lg font-bold text-gray-800 hover:text-blue-700">
          {board.title}
        </Link>
      </div>

      {/* 게시판 안내 문구 */}
      <BoardGuideBox text={board.guideText} />

      {/* 게시글 본문 */}
      <article className="bg-white rounded-lg shadow-sm border border-gray-400 overflow-hidden skin-card">
        {/* 헤더 */}
        <div className="border-b border-gray-300 px-6 py-4">
          <h1 className="text-lg font-bold text-gray-900 mb-3">
            {post.isNotice && (
              <span className="inline-block px-1.5 py-0.5 text-xs font-bold text-white bg-blue-600 rounded mr-2 align-middle">
                공지
              </span>
            )}
            {post.isSecret && (
              <span className="mr-1 text-gray-400" title="비밀글">🔒</span>
            )}
            {post.depth > 0 && <span className="text-gray-400 mr-1">Re:</span>}
            {post.subject}
          </h1>

          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-gray-500">
            <span>
              <strong className="text-gray-700">{post.authorName}</strong>
              {showIpFor(post.authorIp) && (
                <span className="ml-1.5 text-xs text-gray-400" title="작성자 IP">
                  ({showIpFor(post.authorIp)})
                </span>
              )}
            </span>
            <span>{formatDate(post.createdAt)}</span>
            {post.lastEditedAt && (
              <span className="text-orange-600 text-xs">
                수정: {formatDate(post.lastEditedAt)}
                {(post.lastEditorName || post.lastEditorUserId) && (
                  <> ({post.lastEditorName || post.lastEditorUserId})</>
                )}
              </span>
            )}
            <span>조회 {post.hit}</span>
            {post.vote > 0 && <span>추천 {post.vote}</span>}
            {post.email && (
              <a href={`mailto:${post.email}`} className="text-blue-600 hover:underline">
                {post.email}
              </a>
            )}
            {post.homepage && (
              <a
                href={post.homepage}
                target="_blank"
                rel="noopener noreferrer"
                className="text-blue-600 hover:underline"
              >
                홈페이지
              </a>
            )}

          </div>
        </div>

        {/* 본문 */}
        <div className="px-6 py-6">
          {/* 갤러리: 첨부 이미지 표시 */}
          {galleryImages.length > 0 && (
            <div className="mb-6 space-y-4">
              {galleryImages.map((img, i) => (
                <div key={i} className="text-center">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={img.src}
                    alt={img.alt}
                    className="inline-block max-w-full h-auto rounded-lg border border-gray-200"
                    style={{ maxHeight: "70vh" }}
                  />
                </div>
              ))}
            </div>
          )}

          <div
            className="prose prose-sm max-w-none text-gray-800 leading-relaxed"
            style={{ display: "flow-root" }}
            dangerouslySetInnerHTML={{ __html: contentHtml }}
          />

          {/* 링크 (제로보드: sitelink1, sitelink2) */}
          {(post.sitelink1 || post.sitelink2) && (
            <div className="mt-6 pt-4 border-t border-gray-300 text-sm space-y-1">
              {post.sitelink1 && (
                <div>
                  <span className="text-gray-500 mr-2">링크1:</span>
                  <a
                    href={post.sitelink1}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue-600 hover:underline break-all"
                  >
                    {post.sitelink1}
                  </a>
                </div>
              )}
              {post.sitelink2 && (
                <div>
                  <span className="text-gray-500 mr-2">링크2:</span>
                  <a
                    href={post.sitelink2}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-blue-600 hover:underline break-all"
                  >
                    {post.sitelink2}
                  </a>
                </div>
              )}
            </div>
          )}

          {/* 첨부파일 (다중) */}
          {post.attachments.length > 0 && (
            <div className="mt-6 pt-4 border-t border-gray-300">
              <h3 className="text-sm font-medium text-gray-700 mb-2">첨부파일</h3>
              <div className="space-y-1.5">
                {post.attachments.map((a) => (
                  <a
                    key={a.id}
                    href={`/api/download?attachmentId=${a.id}`}
                    className="flex items-center gap-2 text-sm text-blue-600 hover:underline"
                  >
                    <FloppyIcon className="w-4 h-4 text-blue-600 shrink-0" />
                    <span>{a.origName || a.fileName}</span>
                    <span className="text-gray-400 text-xs">(다운로드 {a.downloadCount})</span>
                  </a>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* 추천/액션 버튼 */}
        <PostActions boardSlug={boardId} postId={post.id} currentVote={post.vote} canEdit={canEdit} canDelete={canDelete} isGuestPost={isGuestPost} hasPassword={hasPassword} />
      </article>

      {/* 하단 버튼 — 게시글과 관련답글/댓글 사이 */}
      <div className="flex items-center justify-between">
        <Link prefetch={false}
          href={`/board/${boardId}`}
          className="px-5 py-2 text-sm border border-gray-400 rounded hover:bg-gray-50 transition-colors"
        >
          목록
        </Link>
        <div className="flex gap-2">
          {board.useReply && (
            <Link prefetch={false}
              href={`/board/${boardId}/write?mode=reply&no=${post.id}`}
              rel="nofollow"
              className="px-4 py-2 text-sm border border-gray-400 rounded hover:bg-gray-50 transition-colors"
            >
              답글
            </Link>
          )}
          <Link prefetch={false}
            href={`/board/${boardId}/write`}
            rel="nofollow"
            className="px-5 py-2 text-sm bg-blue-700 text-white rounded hover:bg-blue-800 transition-colors skin-btn-primary"
          >
            글쓰기
          </Link>
        </div>
      </div>

      {/* 답글 목록 (같은 headnum 그룹) */}
      {posts.length > 0 && (
        <div className="bg-white rounded-lg shadow-sm border border-gray-400 overflow-hidden">
          <div className="px-4 py-3 bg-gray-50 border-b border-gray-400">
            <h3 className="text-sm font-medium text-gray-700">관련 답글</h3>
          </div>
          <ul className="divide-y divide-gray-200">
            {posts.map((reply) => (
              <li key={reply.id}>
                <Link prefetch={false}
                  href={`/board/${boardId}/${reply.id}`}
                  className="flex items-center px-4 py-2.5 hover:bg-gray-50 text-sm"
                  style={{ paddingLeft: 16 + reply.depth * 16 }}
                >
                  {reply.depth > 0 && <span className="text-gray-400 mr-1">└</span>}
                  <span className="text-gray-800 flex-1 truncate">{reply.subject}</span>
                  <span className="text-gray-500 ml-3 whitespace-nowrap">{reply.authorName}</span>
                  <span className="text-gray-400 ml-3 text-xs whitespace-nowrap">
                    {formatDate(reply.createdAt)}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* 댓글 섹션 (제로보드: view_comment.php + view_write_comment.php) */}
      {board.useComment && (
        <CommentSection
          boardSlug={boardId}
          postId={post.id}
          commentPolicy={post.commentPolicy}
          isAdmin={currentUser ? currentUser.isAdmin <= 2 : false}
          currentUserId={currentUser?.id ?? null}
          postAuthorId={post.authorId}
          comments={comments.map((c) => {
            // 비밀댓글 열람 권한(서버 계산): 관리자 / 글 작성자 / 댓글 작성자 / unlock 쿠키 보유자.
            // 비인가자에겐 content 를 아예 마스킹("")해 전송 → devtools 로도 못 봄.
            const viewable =
              !c.isSecret ||
              (currentUser ? currentUser.isAdmin <= 2 : false) ||
              (currentUser?.id != null && currentUser.id === post.authorId) ||
              (currentUser?.id != null && c.authorId != null && currentUser.id === c.authorId) ||
              !!cookieStore.get(`dc_comment_unlock_${c.id}`)?.value;
            return {
              id: c.id,
              authorName: c.authorName,
              ip: showIpFor(c.authorIp),
              content: viewable ? c.content : "",
              isSecret: c.isSecret,
              locked: !viewable,
              canUnlock: !viewable && !!c.password, // 공유 비번이 설정된 잠금 댓글만 비번 열람 가능
              createdAt: c.createdAt.toISOString(),
              authorId: c.authorId,
              parentId: c.parentId,
            };
          })}
        />
      )}

      {/* 인근 게시글 목록 (앞뒤 5건씩, 현재 글은 강조) */}
      {nearbyPosts.length > 1 && (
        <div className="bg-white rounded-lg shadow-sm border border-gray-400 overflow-hidden">
          <div className="px-4 py-2 bg-gray-50 border-b border-gray-300 flex items-center justify-between">
            <h3 className="text-sm font-medium text-gray-700">게시글 목록</h3>
            <Link prefetch={false}
              href={`/board/${boardId}`}
              className="text-sm text-blue-600 hover:text-blue-800"
            >
              전체 목록 →
            </Link>
          </div>
          <table className="w-full text-sm">
            <thead>
              <tr className="bg-gray-50 border-b border-gray-200 text-gray-500">
                <th className="py-2 text-left font-medium px-3">제목</th>
                <th className="py-2 text-center font-medium w-24 hidden sm:table-cell">작성자</th>
                <th className="py-2 text-center font-medium w-20 hidden md:table-cell">날짜</th>
                <th className="py-2 text-center font-medium w-12 hidden lg:table-cell">조회</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {nearbyPosts.map((p) => {
                const depthPad = p.depth > 0 ? p.depth * 12 : 0;
                return (
                  <tr
                    key={p.id}
                    className={
                      p.isCurrent
                        ? "bg-blue-50 font-medium"
                        : "hover:bg-gray-50 transition-colors"
                    }
                  >
                    <td className="py-2.5 px-3">
                      <div style={{ paddingLeft: depthPad }} className="flex items-center gap-1">
                        {p.depth > 0 && <span className="text-gray-300 text-xs">└</span>}
                        {p.isCurrent ? (
                          <span className="text-blue-700 truncate">
                            <span className="text-blue-500 mr-1">▶</span>
                            {p.subject}
                          </span>
                        ) : (
                          <Link prefetch={false}
                            href={`/board/${boardId}/${p.id}`}
                            className="text-gray-700 hover:text-blue-700 truncate"
                          >
                            {p.subject}
                          </Link>
                        )}
                        {p.totalComment > 0 && (
                          <span className="ml-1 text-xs text-orange-500 font-bold">
                            [{p.totalComment}]
                          </span>
                        )}
                        {p.isSecret && (
                          <span className="ml-1 text-xs text-gray-400" title="비밀글">🔒</span>
                        )}
                        {p._count.attachments > 0 && <FloppyIcon className="ml-1 w-3.5 h-3.5 text-blue-600" />}
                      </div>
                    </td>
                    <td className="py-2.5 text-center text-gray-600 hidden sm:table-cell">
                      {p.authorName}
                    </td>
                    <td className="py-2.5 text-center text-gray-500 hidden md:table-cell">
                      {new Date(p.createdAt).toLocaleDateString("ko-KR", {
                        month: "2-digit",
                        day: "2-digit",
                      }).replace(/\./g, "").replace(" ", "-")}
                    </td>
                    <td className="py-2.5 text-center text-gray-500 hidden lg:table-cell">
                      {p.hit}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

    </div>
  );
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { boardId, postId } = await params;
  const postNo = parseInt(postId, 10);
  if (Number.isNaN(postNo)) {
    return { title: "동천교회" };
  }
  // boardId 필터 적용: 다른 게시판 글 제목 노출 방지
  const post = await prisma.post.findFirst({
    where: { id: postNo, board: { slug: boardId } },
    select: {
      subject: true,
      content: true,
      isSecret: true,
      createdAt: true,
      authorName: true,
      board: {
        select: {
          title: true,
          requireLogin: true,
          grantView: true,
          grantList: true,
        },
      },
    },
  });
  if (!post) {
    return { title: "동천교회" };
  }

  // 비밀글: 제목/본문 노출 금지 + 색인 차단
  if (post.isSecret) {
    return {
      title: "비공개 글",
      robots: { index: false, follow: false },
    };
  }

  // 로그인 필수 또는 회원 전용 열람 게시판의 글: 색인 차단
  const isPrivateBoard =
    post.board?.requireLogin === true ||
    (post.board?.grantView ?? 99) < 99 ||
    (post.board?.grantList ?? 99) < 99;

  // 본문에서 HTML 태그 제거 → 160자 이내 요약
  const plainContent = post.content
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const description =
    plainContent.length > 160 ? plainContent.slice(0, 160) + "..." : plainContent;

  const baseMetadata: Metadata = {
    title: `${post.subject} - ${post.board?.title || "게시판"}`,
    description,
    openGraph: {
      type: "article",
      title: post.subject,
      description,
      authors: [post.authorName],
      publishedTime: post.createdAt.toISOString(),
    },
    twitter: {
      card: "summary",
      title: post.subject,
      description,
    },
  };

  if (isPrivateBoard) {
    baseMetadata.robots = { index: false, follow: false };
  }

  return baseMetadata;
}
