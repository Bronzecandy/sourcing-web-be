import { prismaApp } from "../../utils/prisma-app";
import { loadTapTapFacts, type TapTapFacts } from "../deep-research/taptap";
import { knownGame } from "../radar-known";
import { getRadarRecap } from "../radar-recap.service";
import { RADAR_BOARDS, priorityRank } from "../radar-types";

export type SuggestionSource = "radar" | "potential" | "ai" | "deep_research";

export interface SuggestionReason {
  /** history = đã test trước đây (trừ điểm) */
  source: SuggestionSource | "history";
  label: string;
  points: number;
  href: string | null;
}

export interface GameSuggestion {
  appId: number;
  title: string;
  titleEn: string | null;
  iconUrl: string | null;
  score: number;
  sources: SuggestionSource[];
  reasons: SuggestionReason[];
  /** Lý do Radar / tóm tắt ngắn để Admin đọc nhanh */
  note: string | null;
  /** Số lần đã test xong (không Drop) */
  previousTests: number;
}

export interface GameSuggestionList {
  generatedAt: string;
  radarDate: string | null;
  potentialDate: string | null;
  items: GameSuggestion[];
}

const CACHE_MS = 10 * 60_000;
const MAX_ITEMS = 30;
const LOOKBACK_DAYS = 180;
const POTENTIAL_NEW_DAYS = 60;
const RETEST_PENALTY = 20;
const DAY_MS = 86_400_000;

const RADAR_POINTS: Record<string, number> = {
  "Test Viable - High Potential": 40,
  "Monitor - High Potential": 30,
  "Test Viable - Medium Potential": 25,
  "Monitor - Mid Potential": 15,
  "Test Viable - Low Potential": 10,
  "Monitor - Low Potential": 5,
  Drop: -20,
};

const AI_POINTS: Record<string, number> = { must_test: 25, suitable_test: 20, consider_test: 10, no_test: -5, blocked_red_flag: -15 };
const AI_LABEL: Record<string, string> = {
  must_test: "Nên test ngay",
  suitable_test: "Phù hợp test",
  consider_test: "Cân nhắc test",
  no_test: "Không nên test",
  blocked_red_flag: "Red flag",
};

const DR_POINTS: Record<string, number> = { strong: 20, promising: 12, watch: 5, weak: -10, insufficient: 0 };
const DR_LABEL: Record<string, string> = { strong: "Mạnh", promising: "Triển vọng", watch: "Theo dõi", weak: "Yếu", insufficient: "Thiếu dữ liệu" };

const POTENTIAL_LABEL: Record<string, string> = {
  reserve_growth: "Reserve tăng trưởng",
  reserve_scale: "Reserve quy mô",
  launch_growth: "Launch tăng trưởng",
  launch_scale: "Launch quy mô",
};

interface Candidate {
  appId: number;
  title: string;
  titleEn: string | null;
  note: string | null;
  reasons: SuggestionReason[];
}

interface BaseList {
  at: number;
  radarDate: string | null;
  potentialDate: string | null;
  candidates: Array<Candidate & { iconUrl: string | null }>;
}

let cache: BaseList | null = null;

const iso = (d: Date) => d.toISOString().slice(0, 10);
const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

async function buildBase(): Promise<BaseList> {
  const byApp = new Map<number, Candidate>();
  const get = (appId: number, title: string) => {
    const cur = byApp.get(appId) ?? { appId, title, titleEn: null, note: null, reasons: [] };
    byApp.set(appId, cur);
    return cur;
  };
  const since = new Date(Date.now() - LOOKBACK_DAYS * DAY_MS);

  const radar = await getRadarRecap().catch(() => null);
  if (radar) {
    const best = new Map<number, (typeof radar.rows)[number]>();
    for (const r of radar.rows) {
      const prev = best.get(r.appId);
      if (!prev || priorityRank(r.nextAction) < priorityRank(prev.nextAction)) best.set(r.appId, r);
    }
    for (const r of best.values()) {
      const points = RADAR_POINTS[r.nextAction];
      if (points == null) continue;
      const c = get(r.appId, r.title);
      if (r.titleEn) c.titleEn = r.titleEn;
      c.note = (r.reason || r.insights || "").slice(0, 240) || null;
      const board = RADAR_BOARDS.find((b) => b.id === r.board)?.labelVi ?? r.board;
      c.reasons.push({ source: "radar", label: `Radar: ${r.nextAction} (#${r.rank} ${board})`, points, href: `/radar?date=${radar.date}` });
      if (r.playableNow) c.reasons.push({ source: "radar", label: "Chơi được ngay", points: 5, href: null });
      else if (r.releaseLabel) c.reasons.push({ source: "radar", label: r.releaseLabel, points: 0, href: null });
    }
  }

  const latest = await prismaApp.potentialBoardDay.findFirst({ orderBy: { date: "desc" }, select: { date: true } });
  if (latest) {
    const [today, history] = await Promise.all([
      prismaApp.potentialBoardDay.findMany({ where: { date: latest.date, rank: { lte: 20 } } }),
      prismaApp.potentialBoardDay.findMany({
        where: { date: { lt: latest.date, gte: new Date(latest.date.getTime() - POTENTIAL_NEW_DAYS * DAY_MS) }, rank: { lte: 20 } },
        select: { appId: true },
        distinct: ["appId"],
      }),
    ]);
    const seen = new Set(history.map((h) => h.appId));
    const best = new Map<number, (typeof today)[number]>();
    for (const r of today) {
      const prev = best.get(r.appId);
      if (!prev || r.rank < prev.rank) best.set(r.appId, r);
    }
    for (const r of best.values()) {
      const c = get(r.appId, r.title);
      const points = Math.round((25 * (21 - r.rank)) / 20);
      const boards = today.filter((x) => x.appId === r.appId).map((x) => POTENTIAL_LABEL[x.board] ?? x.board);
      c.reasons.push({ source: "potential", label: `Potential #${r.rank} ${boards.join(", ")}`, points, href: `/game/${r.appId}` });
      if (!seen.has(r.appId)) c.reasons.push({ source: "potential", label: "Mới vào top 20 Potential", points: 10, href: null });
    }
  }

  const analyses = await prismaApp.$queryRaw<Array<{ id: string; appId: number; decision: string | null; score: number | null }>>`
    SELECT DISTINCT ON ("appId") "id", "appId",
           "payload"->'rubric'->'aggregate'->>'decision' AS "decision",
           ("payload"->'rubric'->'aggregate'->>'weightedScore')::float AS "score"
      FROM "UserAiAnalysis"
     WHERE "analyzedAt" >= ${since}
     ORDER BY "appId", "analyzedAt" DESC`;
  for (const a of analyses) {
    const points = a.decision ? AI_POINTS[a.decision] : undefined;
    if (points == null) continue;
    if (!byApp.has(a.appId) && points <= 0) continue;
    const c = get(a.appId, `App #${a.appId}`);
    const score = a.score != null ? ` · ${Math.round(a.score)}` : "";
    c.reasons.push({ source: "ai", label: `AI: ${AI_LABEL[a.decision!]}${score}`, points, href: `/ai-analysis/a/${a.id}` });
  }

  const runs = await prismaApp.deepResearchRun.findMany({
    where: { status: "done", createdAt: { gte: since } },
    orderBy: { createdAt: "desc" },
    distinct: ["appId"],
    select: { id: true, appId: true, title: true, verdict: true, overallScore: true },
  });
  for (const r of runs) {
    const points = r.verdict ? DR_POINTS[r.verdict] : undefined;
    if (points == null) continue;
    if (!byApp.has(r.appId) && points <= 0) continue;
    const c = get(r.appId, r.title);
    const score = r.overallScore != null ? ` · ${Math.round(r.overallScore)}` : "";
    c.reasons.push({ source: "deep_research", label: `Deep Research: ${DR_LABEL[r.verdict!]}${score}`, points, href: `/deep-research/${r.appId}?run=${r.id}` });
  }

  const ids = [...byApp.keys()];
  const facts = await loadTapTapFacts(ids).catch(() => new Map<number, TapTapFacts>());
  const candidates = [...byApp.values()].map((c) => {
    const f = facts.get(c.appId);
    const title = c.title.startsWith("App #") && f ? f.title : c.title;
    return { ...c, title, titleEn: c.titleEn ?? knownGame(c.appId)?.titleEn ?? null, iconUrl: f?.iconUrl ?? null };
  });
  return {
    at: Date.now(),
    radarDate: radar?.date ?? null,
    potentialDate: latest ? iso(latest.date) : null,
    candidates,
  };
}

/** Game nên tạo task test: cộng điểm từ Radar, Potential, AI rubric, Deep Research; bỏ game đang test hoặc đã Drop sau test. */
export async function gameSuggestions(opts: { refresh?: boolean } = {}): Promise<GameSuggestionList> {
  if (!cache || opts.refresh || Date.now() - cache.at > CACHE_MS) cache = await buildBase();
  const campaigns = await prismaApp.testCampaign.findMany({
    where: { status: { not: "cancelled" } },
    select: { appId: true, gameName: true, originalName: true, status: true, result: true, decision: true, noTest: true },
  });
  const blocked = new Set<number>();
  const blockedNames = new Set<string>();
  const doneByApp = new Map<number, number>();
  const doneByName = new Map<string, number>();
  for (const c of campaigns) {
    const names = [c.gameName, c.originalName].filter((x): x is string => Boolean(x)).map(norm);
    const dropped = c.decision === "drop" || c.result === "unsuitable";
    if (c.status !== "done" || dropped) {
      if (c.appId != null) blocked.add(c.appId);
      for (const n of names) blockedNames.add(n);
      continue;
    }
    if (c.noTest) continue;
    if (c.appId != null) doneByApp.set(c.appId, (doneByApp.get(c.appId) ?? 0) + 1);
    for (const n of names) doneByName.set(n, (doneByName.get(n) ?? 0) + 1);
  }

  const items: GameSuggestion[] = [];
  for (const c of cache.candidates) {
    const names = [c.title, c.titleEn].filter((x): x is string => Boolean(x)).map(norm);
    if (blocked.has(c.appId) || names.some((n) => blockedNames.has(n))) continue;
    const previousTests = Math.max(doneByApp.get(c.appId) ?? 0, ...names.map((n) => doneByName.get(n) ?? 0));
    const reasons = [...c.reasons];
    if (previousTests > 0) reasons.push({ source: "history", label: `Đã test ${previousTests} lần`, points: -RETEST_PENALTY, href: null });
    const score = reasons.reduce((s, r) => s + r.points, 0);
    if (score <= 0) continue;
    items.push({
      appId: c.appId,
      title: c.title,
      titleEn: c.titleEn,
      iconUrl: c.iconUrl,
      score,
      sources: [...new Set(c.reasons.map((r) => r.source as SuggestionSource))],
      reasons,
      note: c.note,
      previousTests,
    });
  }
  items.sort((a, b) => b.score - a.score || b.sources.length - a.sources.length);
  return {
    generatedAt: new Date(cache.at).toISOString(),
    radarDate: cache.radarDate,
    potentialDate: cache.potentialDate,
    items: items.slice(0, MAX_ITEMS),
  };
}
