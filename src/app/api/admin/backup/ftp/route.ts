import { NextRequest, NextResponse } from "next/server";
import prisma from "@/lib/db";
import { execFile } from "child_process";
import { promisify } from "util";
import path from "path";
import fs from "fs";

const execFileAsync = promisify(execFile);

// 백업 동시 실행 방지 플래그 (단일 Node 프로세스 전역)
function isBackupRunning(): boolean {
  return (globalThis as Record<string, unknown>).__dcFtpBackupRunning === true;
}
function setBackupRunning(v: boolean): void {
  (globalThis as Record<string, unknown>).__dcFtpBackupRunning = v;
}

async function verifyAdmin(request: NextRequest) {
  const sessionToken = request.cookies.get("dc_session")?.value;
  if (!sessionToken) return null;
  const session = await prisma.session.findUnique({ where: { sessionToken } });
  if (!session || session.expires < new Date()) return null;
  const user = await prisma.user.findUnique({ where: { id: session.userId } });
  if (!user || user.isAdmin > 2) return null;
  return user;
}

/**
 * cron 호출용 인증 — 서버 .env 의 BACKUP_SECRET 와 일치하는 토큰을
 * Authorization: Bearer <token> 또는 X-Backup-Token 헤더로 받으면 통과.
 * 환경변수 미설정 또는 헤더 불일치면 false.
 */
function verifyBackupToken(request: NextRequest): boolean {
  const expected = process.env.BACKUP_SECRET;
  if (!expected || expected.length < 16) return false; // 너무 짧은 비밀은 거부

  const auth = request.headers.get("authorization") || "";
  const bearerMatch = auth.match(/^Bearer\s+(.+)$/i);
  const provided = bearerMatch ? bearerMatch[1].trim() : (request.headers.get("x-backup-token") || "").trim();

  if (!provided) return false;
  // 타이밍 공격 방지용 단순 길이 비교 + 상수시간 비교
  if (provided.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

// 시스템 TZ 와 무관하게 KST 문자열을 만든다.
// 이전 구현은 new Date(Date.now()+9h) 로 epoch 를 미리 당겨 놓은 뒤 .getHours() 등을 호출해
// 시스템이 UTC 일 때만 정상 동작했다. 시스템을 KST 로 바꾸면 표준 메서드가 한 번 더
// +9h 를 적용해 총 +18h 오차가 생긴다. 아래처럼 toLocaleString 에 timeZone 을
// 명시하면 시스템 TZ 무관하게 KST 시간을 얻을 수 있다.
function kstParts() {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = fmt.formatToParts(new Date());
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  // hour 가 "24" 로 나올 수 있는 엣지 케이스 방어
  const hour = get("hour") === "24" ? "00" : get("hour");
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour,
    minute: get("minute"),
    second: get("second"),
  };
}

function kstISOString() {
  const p = kstParts();
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}+09:00`;
}

function kstDateStr() {
  const p = kstParts();
  return `${p.year}-${p.month}-${p.day}`;
}

function kstDateTimeStr() {
  const p = kstParts();
  return `${p.year}${p.month}${p.day}_${p.hour}${p.minute}${p.second}`;
}

function fmtBytes(b: number): string {
  if (b < 1024) return `${b}B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)}KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / 1024 / 1024).toFixed(1)}MB`;
  return `${(b / 1024 / 1024 / 1024).toFixed(2)}GB`;
}

function parseDatabaseUrl(url: string) {
  // 쿼리스트링(?key=val&...) 은 데이터베이스 이름에서 제외
  const m = url.match(/mysql:\/\/([^:]+):([^@]+)@([^:]+):(\d+)\/([^?]+)/);
  if (!m) return null;
  return { user: m[1], password: m[2], host: m[3], port: m[4], database: m[5] };
}

async function getSetting(key: string): Promise<string | null> {
  const row = await prisma.siteSetting.findUnique({ where: { key } });
  return row?.value ?? null;
}

async function setSetting(key: string, value: string) {
  await prisma.siteSetting.upsert({
    where: { key },
    update: { value },
    create: { key, value },
  });
}

async function getFtpSettings() {
  const keys = [
    "ftp_host", "ftp_port", "ftp_user", "ftp_password", "ftp_remote_path",
    "ftp_enabled", "ftp_schedule_hour", "ftp_schedule_minute", "ftp_backup_type",
    "ftp_keep_days", "ftp_schedule_freq", "ftp_schedule_dow", "ftp_schedule_dom",
  ];
  const settings: Record<string, string> = {};
  for (const key of keys) {
    settings[key] = (await getSetting(key)) ?? "";
  }
  return {
    host: settings.ftp_host,
    port: settings.ftp_port || "21",
    user: settings.ftp_user,
    password: settings.ftp_password,
    remotePath: settings.ftp_remote_path || "/backup/dongcheon",
    enabled: settings.ftp_enabled === "true",
    scheduleHour: settings.ftp_schedule_hour || "2",
    scheduleMinute: settings.ftp_schedule_minute || "0",
    backupType: settings.ftp_backup_type || "full",
    keepDays: settings.ftp_keep_days || "30",
    // 백업 주기: daily(매일) | weekly(매주 dow요일) | monthly(매월 dom일)
    scheduleFreq: settings.ftp_schedule_freq || "daily",
    scheduleDow: settings.ftp_schedule_dow || "0",   // 0=일 .. 6=토
    scheduleDom: settings.ftp_schedule_dom || "1",   // 1..28
  };
}

async function uploadFileViaCurl(
  localPath: string,
  remoteFileName: string,
  ftp: { host: string; port: string; user: string; password: string; remotePath: string }
) {
  // remotePath 정규화: 선행 / 없으면 추가, 후행 / 제거 → "/HDD1/realtime"
  let p = ftp.remotePath || "";
  if (!p.startsWith("/")) p = "/" + p;
  if (p.length > 1 && p.endsWith("/")) p = p.replace(/\/+$/, "");
  const remoteUrl = `ftp://${ftp.host}:${ftp.port}${p}/${remoteFileName}`;
  // execFile로 argv 배열 직접 전달 → 쉘 해석 없음, 주입 불가
  const args = [
    "-T", localPath,
    remoteUrl,
    "--user", `${ftp.user}:${ftp.password}`,
    "--ftp-create-dirs",
    "--connect-timeout", "30",
    "--max-time", "600",
    "-s", "-S",
  ];
  await execFileAsync("curl", args, { maxBuffer: 10 * 1024 * 1024 });
}

function ensureTmpDir(): string {
  const tmpDir = path.join(process.cwd(), "data", "backup-tmp");
  if (!fs.existsSync(tmpDir)) {
    fs.mkdirSync(tmpDir, { recursive: true });
  }
  return tmpDir;
}

function cleanupFile(filePath: string) {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore cleanup errors
  }
}

// GET: return FTP settings + last backup info
export async function GET(request: NextRequest) {
  const admin = await verifyAdmin(request);
  if (!admin) {
    return NextResponse.json({ message: "관리자 권한이 필요합니다." }, { status: 403 });
  }

  const ftp = await getFtpSettings();
  const lastBackup = await getSetting("ftp_last_backup");
  const lastResult = await getSetting("ftp_last_result");

  return NextResponse.json({
    host: ftp.host,
    port: ftp.port,
    user: ftp.user,
    password: ftp.password ? "********" : "",
    remotePath: ftp.remotePath,
    enabled: ftp.enabled,
    scheduleHour: ftp.scheduleHour,
    scheduleMinute: ftp.scheduleMinute,
    backupType: ftp.backupType,
    keepDays: ftp.keepDays,
    scheduleFreq: ftp.scheduleFreq,
    scheduleDow: ftp.scheduleDow,
    scheduleDom: ftp.scheduleDom,
    lastBackup,
    lastResult,
  });
}

// PUT: save FTP settings
export async function PUT(request: NextRequest) {
  const admin = await verifyAdmin(request);
  if (!admin) {
    return NextResponse.json({ message: "관리자 권한이 필요합니다." }, { status: 403 });
  }

  const body = await request.json();
  const { host, port, user, password, remotePath, enabled, scheduleHour, scheduleMinute, backupType, keepDays, scheduleFreq, scheduleDow, scheduleDom } = body;

  await setSetting("ftp_host", host || "");
  await setSetting("ftp_port", String(port || "21"));
  await setSetting("ftp_user", user || "");
  if (password && password !== "********") {
    await setSetting("ftp_password", password);
  }
  await setSetting("ftp_remote_path", remotePath || "/backup/dongcheon");
  await setSetting("ftp_enabled", enabled ? "true" : "false");
  await setSetting("ftp_schedule_hour", String(scheduleHour ?? "2"));
  await setSetting("ftp_schedule_minute", String(scheduleMinute ?? "0"));
  await setSetting("ftp_backup_type", backupType || "full");
  await setSetting("ftp_keep_days", String(keepDays ?? "30"));
  // 백업 주기 — 유효값만 저장 (daily|weekly|monthly), dow 0..6, dom 1..28
  const freq = ["daily", "weekly", "monthly"].includes(scheduleFreq) ? scheduleFreq : "daily";
  const dow = String(Math.min(6, Math.max(0, parseInt(scheduleDow, 10) || 0)));
  const dom = String(Math.min(28, Math.max(1, parseInt(scheduleDom, 10) || 1)));
  await setSetting("ftp_schedule_freq", freq);
  await setSetting("ftp_schedule_dow", dow);
  await setSetting("ftp_schedule_dom", dom);

  return NextResponse.json({ message: "FTP 설정이 저장되었습니다." });
}

// POST: execute FTP backup
//
// 인증 두 갈래:
//   1) 관리자 세션 — UI 에서 클릭한 경우
//   2) BACKUP_SECRET 토큰 — cron 등 서버 측 자동 호출 (관리자 세션 없음)
//      Authorization: Bearer <secret>  또는  X-Backup-Token: <secret>
export async function POST(request: NextRequest) {
  const admin = await verifyAdmin(request);
  const tokenAuth = !admin && verifyBackupToken(request);
  if (!admin && !tokenAuth) {
    return NextResponse.json({ message: "관리자 권한이 필요합니다." }, { status: 403 });
  }

  const body = await request.json();
  const type: string = body.type || "full";
  // 첨부파일 backup subtype: all | added | modified | incremental(=added+modified)
  const subtype: string = body.subtype || "incremental";
  const scheduled: boolean = body.scheduled === true; // cron 호출 여부

  const ftp = await getFtpSettings();

  // 정기 백업 호출인데 기능이 꺼져있으면 건너뜀
  if (scheduled && !ftp.enabled) {
    return NextResponse.json({ message: "FTP 백업이 비활성 상태입니다.", skipped: true });
  }

  if (!ftp.host || !ftp.user || !ftp.password) {
    return NextResponse.json(
      { message: "FTP 설정이 완료되지 않았습니다. 호스트, 사용자, 비밀번호를 확인해주세요." },
      { status: 400 }
    );
  }

  // Retrieve actual password (not masked)
  const actualPassword = await getSetting("ftp_password");
  if (!actualPassword) {
    return NextResponse.json({ message: "FTP 비밀번호가 설정되지 않았습니다." }, { status: 400 });
  }
  const ftpWithPassword = { ...ftp, password: actualPassword };

  // 동시 실행 방지 — 단일 Node 프로세스이므로 전역 플래그로 충분
  if (isBackupRunning()) {
    return NextResponse.json(
      { message: "이미 백업이 진행 중입니다. 완료 후 다시 시도해 주세요.", running: true },
      { status: 409 }
    );
  }

  // BackupHistory 시작 행 — endedAt=null 이면 "진행 중". 백그라운드 작업이 종료 시 update.
  const startedAt = new Date();
  const historyRow = await prisma.backupHistory.create({
    data: {
      startedAt,
      type,
      trigger: scheduled ? "scheduled" : "manual",
      success: false,
    },
  });

  // 백그라운드로 실행하고 요청은 즉시 반환한다. 자식 프로세스(mysqldump/tar/curl)는
  // 비동기 execFile 로 돌리므로 백업이 수 분 걸려도 이벤트 루프(=사이트)가 멈추지 않는다.
  // 진행/결과는 BackupHistory(= /api/admin/backup/history)에서 확인.
  setBackupRunning(true);
  void runBackupJob({
    historyId: historyRow.id,
    type,
    subtype,
    startedAt,
    ftpWithPassword,
  });

  return NextResponse.json({
    started: true,
    historyId: historyRow.id,
    message: "백업을 시작했습니다. 완료까지 수 분 걸릴 수 있어요. (아래 이력에서 진행·결과 확인)",
  });
}

// ─── 실제 백업 작업 (백그라운드에서 비동기 실행) ───
async function runBackupJob(opts: {
  historyId: number;
  type: string;
  subtype: string;
  startedAt: Date;
  ftpWithPassword: { host: string; port: string; user: string; password: string; remotePath: string };
}): Promise<void> {
  const { historyId, type, subtype, startedAt, ftpWithPassword } = opts;
  const tmpDir = ensureTmpDir();
  const timestamp = kstDateTimeStr();
  const results: string[] = [];
  const filesToCleanup: string[] = [];
  let historyFilesCount = 0;

  try {
    // ─── DB backup ───
    if (type === "db" || type === "full") {
      const dbUrl = process.env.DATABASE_URL;
      const db = dbUrl ? parseDatabaseUrl(dbUrl) : null;
      if (!dbUrl) {
        results.push("DB 백업 실패: DATABASE_URL 미설정");
      } else if (!db) {
        results.push("DB 백업 실패: DATABASE_URL 형식 파싱 불가");
      } else {
        // 압축된 단일 파일 .sql.gz 로 업로드
        const dumpFileName = `dongcheon-db-${timestamp}.sql.gz`;
        const dumpFilePath = path.join(tmpDir, dumpFileName);
        const sqlPath = path.join(tmpDir, `dongcheon-db-${timestamp}.sql`);

        try {
          const dumpArgs = [
            `-h${db.host}`,
            `-P${db.port}`,
            `-u${db.user}`,
            db.database,
            "--single-transaction",
            "--routines",
            "--triggers",
            "--no-tablespaces",
          ];
          const { stdout: dump } = await execFileAsync("mysqldump", dumpArgs, {
            maxBuffer: 512 * 1024 * 1024,
            env: { ...process.env, MYSQL_PWD: db.password },
          });
          await fs.promises.writeFile(sqlPath, dump);
          filesToCleanup.push(sqlPath);

          // gzip 압축 (sqlPath → sqlPath + ".gz", 원본은 사라짐)
          await execFileAsync("gzip", ["-f", sqlPath]);
          filesToCleanup.push(dumpFilePath);

          await uploadFileViaCurl(dumpFilePath, dumpFileName, ftpWithPassword);
          const stat = fs.statSync(dumpFilePath);
          results.push(`DB 덤프 업로드: ${dumpFileName} (${fmtBytes(stat.size)})`);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          results.push(`DB 백업 실패: ${msg}`);
        }
      }
    }

    // ─── File backup (단일 tar.gz) ───
    if (type === "files" || type === "full") {
      const dataDir = path.join(process.cwd(), "data");
      if (!fs.existsSync(dataDir)) {
        results.push("첨부파일 백업 건너뜀: data 디렉토리 없음");
      } else {
        try {
          // 1. 현 인벤토리 수집
          const currInv: Record<string, { mtime: number; size: number }> = {};
          const walk = (dir: string, base: string) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
              const full = path.join(dir, entry.name);
              const rel = path.posix.join(base, entry.name);
              if (entry.isDirectory()) {
                if (entry.name === "backup-tmp") continue;
                walk(full, rel);
              } else if (entry.isFile()) {
                try {
                  const s = fs.statSync(full);
                  currInv[rel] = { mtime: Math.floor(s.mtimeMs), size: s.size };
                } catch { /* skip */ }
              }
            }
          };
          walk(dataDir, "");

          // 2. 이전 인벤토리 와 diff
          //    인벤토리(전체 파일 목록 JSON)는 파일 수가 많으면 수백 KB 로 커져
          //    site_settings.value(@db.Text = 64KB) 를 초과한다. 그래서 DB 가 아닌
          //    파일에 저장한다. (data/backup-tmp 는 walk 에서 제외되어 백업 대상에도 안 들어감)
          const invPath = path.join(tmpDir, "ftp_file_inventory.json");
          let prevInv: Record<string, { mtime: number; size: number }> = {};
          try {
            if (fs.existsSync(invPath)) {
              prevInv = JSON.parse(fs.readFileSync(invPath, "utf-8"));
            } else {
              // 과거 버전이 DB 에 저장해 둔 인벤토리가 있으면 1회 승계 (마이그레이션)
              const legacy = await getSetting("ftp_file_inventory");
              if (legacy) prevInv = JSON.parse(legacy);
            }
          } catch { prevInv = {}; }

          const added: string[] = [];
          const modified: string[] = [];
          for (const [p, meta] of Object.entries(currInv)) {
            if (!(p in prevInv)) added.push(p);
            else if (prevInv[p].mtime !== meta.mtime || prevInv[p].size !== meta.size) modified.push(p);
          }

          // 3. subtype 별 파일 선택
          let pathsToBackup: string[];
          let subtypeLabel: string;
          if (subtype === "all") {
            pathsToBackup = Object.keys(currInv);
            subtypeLabel = "전체";
          } else if (subtype === "added") {
            pathsToBackup = added;
            subtypeLabel = "신규";
          } else if (subtype === "modified") {
            pathsToBackup = modified;
            subtypeLabel = "수정";
          } else {
            // incremental
            pathsToBackup = [...added, ...modified];
            subtypeLabel = "증분";
          }

          if (pathsToBackup.length === 0) {
            results.push(`첨부 ${subtypeLabel}: 변경분 없음`);
          } else {
            // 4. 파일 리스트를 임시 파일로 (tar --files-from)
            const listFile = path.join(tmpDir, `_filelist-${timestamp}.txt`);
            fs.writeFileSync(listFile, pathsToBackup.join("\n"));
            filesToCleanup.push(listFile);

            // 5. tar -czf 로 압축 아카이브 생성
            const archiveName = `dongcheon-files-${subtype}-${timestamp}.tar.gz`;
            const archivePath = path.join(tmpDir, archiveName);
            await execFileAsync(
              "tar",
              ["-czf", archivePath, "-C", dataDir, `--files-from=${listFile}`],
              { maxBuffer: 100 * 1024 * 1024 }
            );
            filesToCleanup.push(archivePath);

            // 6. 단일 아카이브 업로드
            await uploadFileViaCurl(archivePath, archiveName, ftpWithPassword);
            const stat = fs.statSync(archivePath);
            results.push(
              `첨부 ${subtypeLabel} 업로드: ${archiveName} (${pathsToBackup.length}개, ${fmtBytes(stat.size)})`
            );
          }

          historyFilesCount = pathsToBackup.length;

          // 7. 인벤토리 갱신 (subtype 무관, 다음 diff 의 기준) — 파일로 저장 (DB 컬럼 크기 제한 회피)
          fs.writeFileSync(invPath, JSON.stringify(currInv));
          // 과거 DB 에 남아있던(실패로 미저장되었거나 작던) 레거시 값은 정리
          await prisma.siteSetting.deleteMany({ where: { key: "ftp_file_inventory" } }).catch(() => {});
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          results.push(`첨부파일 백업 실패: ${msg}`);
        }
      }
    }

    // Save backup result
    const allSuccess = !results.some((r) => r.includes("실패"));
    const resultSummary = allSuccess
      ? `성공 - ${results.join("; ")}`
      : `일부 실패 - ${results.join("; ")}`;

    await setSetting("ftp_last_backup", kstISOString());
    await setSetting("ftp_last_result", resultSummary);

    // 이력 종료 갱신
    const endedAt = new Date();
    await prisma.backupHistory.update({
      where: { id: historyId },
      data: {
        endedAt,
        durationMs: endedAt.getTime() - startedAt.getTime(),
        success: allSuccess,
        filesCount: historyFilesCount,
        details: results.join("\n"),
      },
    }).catch(() => { /* 로깅 실패는 무시 */ });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "FTP 백업 중 오류가 발생했습니다.";
    await setSetting("ftp_last_result", `실패 - ${msg}`).catch(() => { /* ignore */ });

    // 이력 종료 갱신 — 예외 시 errorMessage 기록
    const endedAt = new Date();
    await prisma.backupHistory.update({
      where: { id: historyId },
      data: {
        endedAt,
        durationMs: endedAt.getTime() - startedAt.getTime(),
        success: false,
        filesCount: historyFilesCount,
        details: results.join("\n"),
        errorMessage: msg,
      },
    }).catch(() => { /* 로깅 실패는 무시 */ });
  } finally {
    setBackupRunning(false);
    // Cleanup temp files
    for (const f of filesToCleanup) {
      cleanupFile(f);
    }
  }
}
