import { prismaApp } from "../utils/prisma-app";
import { logDiagError } from "../utils/process-diagnostics";
import { testerConfig } from "./tester-config";
import { bucketScore, finalScore } from "./tester-scoring.service";

/** Điểm cộng cho mỗi game test đã duyệt theo dòng game: dòng chính / dòng phụ, chặn tổng mỗi dòng. */
export const TEST_BONUS = { main: 5, secondary: 2, max: 20, secondaryHoursShare: 0.5 } as const;

export interface GenreTestTotals {
  hours: number;
  main: number;
  secondary: number;
}

export interface ScoreRowParts {
  source: string;
  surveyScore: number;
  hours: number;
  matches: number;
  rankScore: number;
  hasRank: boolean;
}

export interface CombinedScore {
  finalScore: number;
  testHours: number;
  testCount: number;
  testSecondaryCount: number;
  testBonus: number;
}

interface CompletedAssignment {
  workloadHours: number | null;
  campaign: { workloadHours: number | null; mainTags: string[]; secondaryTags: string[] };
}

const ZERO: GenreTestTotals = { hours: 0, main: 0, secondary: 0 };

function norm(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, "").replace(/[_-]+/g, "");
}

function canonicalGenre(tag: string): string {
  return testerConfig.genres().find((g) => norm(g.key) === norm(tag))?.key ?? tag.trim();
}

/** Gộp giờ + số game test đã duyệt theo dòng game (key chuẩn hoá); dòng phụ tính một nửa số giờ. */
export function testTotalsByGenre(assignments: CompletedAssignment[]): Map<string, GenreTestTotals & { genre: string }> {
  const out = new Map<string, GenreTestTotals & { genre: string }>();
  const add = (tag: string, hours: number, kind: "main" | "secondary") => {
    const key = norm(tag);
    if (!key) return;
    const cur = out.get(key) ?? { genre: canonicalGenre(tag), hours: 0, main: 0, secondary: 0 };
    cur.hours += hours;
    cur[kind] += 1;
    out.set(key, cur);
  };
  for (const a of assignments) {
    const hours = Math.max(0, a.workloadHours ?? a.campaign.workloadHours ?? 0);
    const main = new Set(a.campaign.mainTags.map(norm));
    for (const tag of new Set(a.campaign.mainTags)) add(tag, hours, "main");
    for (const tag of new Set(a.campaign.secondaryTags)) {
      if (!main.has(norm(tag))) add(tag, hours * TEST_BONUS.secondaryHoursShare, "secondary");
    }
  }
  return out;
}

/**
 * Điểm dòng game sau khi tính phần test:
 * - dòng chấm AI: giờ test cộng vào giờ khảo sát rồi chấm lại volume (giữ rank);
 * - dòng nhập từ sheet: lấy max(điểm sheet, điểm chỉ từ giờ test);
 * - chưa có khảo sát: chấm từ giờ test như không có rank;
 * rồi cộng điểm cố định theo số game (tối đa 20), chặn 100.
 */
export function combineScore(row: ScoreRowParts | null, t: GenreTestTotals): CombinedScore {
  const volume = testerConfig.scoring().volume;
  const testOnly = finalScore(bucketScore(t.hours, volume.hours), 0, false);
  let base: number;
  if (!row || row.source === "test") base = testOnly;
  else if (row.source === "sheet") base = Math.max(row.surveyScore, testOnly);
  else if (t.hours > 0) {
    const v = Math.max(bucketScore(row.hours + t.hours, volume.hours), bucketScore(row.matches, volume.matches));
    base = Math.max(row.surveyScore, finalScore(v, row.rankScore, row.hasRank));
  } else base = row.surveyScore;
  const flat = Math.min(TEST_BONUS.max, t.main * TEST_BONUS.main + t.secondary * TEST_BONUS.secondary);
  return {
    finalScore: Math.min(100, base + flat),
    testHours: Math.round(t.hours * 100) / 100,
    testCount: t.main,
    testSecondaryCount: t.secondary,
    testBonus: flat,
  };
}

/** Tính lại phần điểm từ game test đã duyệt cho mọi dòng game của 1 tester. Trả số dòng thay đổi. */
export async function applyTestBonus(userId: string): Promise<number> {
  const user = await prismaApp.user.findUnique({
    where: { id: userId },
    select: { email: true, testerProfile: { select: { userId: true } } },
  });
  if (!user?.testerProfile) return 0;
  const [assignments, rows] = await Promise.all([
    prismaApp.testAssignment.findMany({
      where: { completed: true, OR: [{ userId }, { email: user.email.toLowerCase() }] },
      select: { workloadHours: true, campaign: { select: { workloadHours: true, mainTags: true, secondaryTags: true } } },
    }),
    prismaApp.testerGenreScore.findMany({ where: { userId } }),
  ]);
  const totals = testTotalsByGenre(assignments);
  let changed = 0;

  for (const r of rows) {
    const t = totals.get(norm(r.genre)) ?? ZERO;
    if (r.source === "test" && t.main + t.secondary === 0) {
      await prismaApp.testerGenreScore.delete({ where: { userId_genre: { userId, genre: r.genre } } });
      changed += 1;
      continue;
    }
    const next = combineScore(r, t);
    const same =
      next.finalScore === r.finalScore &&
      next.testHours === r.testHours &&
      next.testCount === r.testCount &&
      next.testSecondaryCount === r.testSecondaryCount &&
      next.testBonus === r.testBonus;
    if (same) continue;
    await prismaApp.testerGenreScore.update({ where: { userId_genre: { userId, genre: r.genre } }, data: next });
    changed += 1;
  }

  const existing = new Set(rows.map((r) => norm(r.genre)));
  for (const [key, t] of totals) {
    if (existing.has(key)) continue;
    const next = combineScore(null, t);
    await prismaApp.testerGenreScore.create({
      data: {
        userId,
        genre: t.genre,
        rawText: "",
        rawHash: "",
        volumeScore: 0,
        rankScore: 0,
        hasRank: false,
        hours: 0,
        matches: 0,
        matchedGames: [],
        surveyScore: 0,
        source: "test",
        ...next,
      },
    });
    changed += 1;
  }
  return changed;
}

/** Như applyTestBonus nhưng tra user theo email khi phân công chưa gắn userId; không ném lỗi. */
export async function applyTestBonusFor(userId: string | null, email: string): Promise<void> {
  try {
    const id = userId ?? (await prismaApp.user.findUnique({ where: { email: email.toLowerCase() }, select: { id: true } }))?.id;
    if (id) await applyTestBonus(id);
  } catch (err) {
    logDiagError("tester-test-bonus", err, { userId: userId ?? "", email });
  }
}

/** Chạy lại cho mọi tester có hồ sơ (deploy lần đầu / sau khi import sheet). */
export async function applyTestBonusAll(): Promise<{ testers: number; changed: number }> {
  const profiles = await prismaApp.testerProfile.findMany({ select: { userId: true } });
  let changed = 0;
  for (const p of profiles) changed += await applyTestBonus(p.userId);
  return { testers: profiles.length, changed };
}
