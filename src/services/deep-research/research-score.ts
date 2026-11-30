import { callLLM } from "../../utils/ai-client";
import type {
  MarketReport,
  ResearchCriterion,
  ResearchCriterionKey,
  ResearchScore,
  RunScores,
  SteamReport,
  TapTapSnapshot,
  WebReport,
} from "./types";

const CRITERIA: Array<{ key: ResearchCriterionKey; label: string; weight: number; guide: string }> = [
  {
    key: "revenue",
    label: "Doanh thu / tài chính",
    weight: 0.35,
    guide:
      "revenue / 流水 / grossing figures of this game, or company revenue clearly driven by it. Anchors (China mobile): monthly 流水 ≥ 1 亿元 (~US$14M) 85–100; 3000万–1亿元 70–85; 1000万–3000万元 55–70; below 1000万元 35–55; clear decline or shutdown below 30.",
  },
  {
    key: "players",
    label: "Người chơi / tăng trưởng",
    weight: 0.3,
    guide:
      "downloads, pre-registrations (预约), DAU / MAU / CCU and their growth; TapTap reserve / fans count counts as evidence. Anchors: ≥ 10M pre-registrations or downloads 90–100; 3–10M 75–90; 1–3M 60–75; 300k–1M 45–60; below 300k 25–45; shrinking player base lowers the score.",
  },
  {
    key: "rankings",
    label: "Bảng xếp hạng / sự kiện",
    weight: 0.2,
    guide:
      "chart ranks (iOS / Google Play grossing and free, TapTap 热门 / 预约榜) and events with measurable impact. Anchors: sustained top 10 grossing 85–100; top 11–50 65–85; top 51–100 50–65; brief or minor chart presence 35–50; not charting 20–35.",
  },
  {
    key: "publisher",
    label: "Sức khoẻ NPH / NPT",
    weight: 0.15,
    guide:
      "financial health and track record of the developer / publisher. Anchors: large profitable listed company with growing game revenue 80–95; profitable mid-size or well-funded studio 60–80; small or unknown studio 40–60; losses, layoffs, delisting or studio closure 15–40.",
  },
];

const SYSTEM = `Bạn chấm điểm tiềm năng thương mại của một game chỉ dựa trên bằng chứng được cung cấp (web finding có nguồn và số liệu TapTap).
Trả về đúng một JSON object, không markdown:
{"criteria":[{"key":"revenue|players|rankings|publisher","score":0-100 hoặc null,"refs":["F1","taptap.reserve"],"note":"..."}],"confidence":"high|medium|low","summary":"..."}
Quy tắc:
- Mỗi tiêu chí cần ít nhất 1 ref từ "Allowed refs" chứa số liệu liên quan; không có bằng chứng thì score = null, refs = [].
- Không dùng kiến thức huấn luyện. Không tự ước số. Số liệu cũ (> 18 tháng) hoặc chỉ là dự báo thì chấm thận trọng hơn.
- note: 1 câu tiếng Việt nêu số liệu chính đã dùng. summary: 1–2 câu tiếng Việt.
- confidence: high khi có số liệu doanh thu và người chơi từ nguồn đáng tin; low khi chỉ có 1–2 finding hoặc nguồn yếu.`;

function parseJson(content: string): Record<string, unknown> | null {
  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(content.slice(start, end + 1)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function weighted(parts: Array<{ score: number | null; weight: number }>): { score: number | null; coverage: number } {
  const scored = parts.filter((p) => p.score !== null);
  const coverage = scored.reduce((s, p) => s + p.weight, 0);
  if (coverage === 0) return { score: null, coverage: 0 };
  return { score: Math.round((scored.reduce((s, p) => s + p.score! * p.weight, 0) / coverage) * 10) / 10, coverage: Math.round(coverage * 100) / 100 };
}

const emptyCriteria = (): ResearchCriterion[] => CRITERIA.map((c) => ({ key: c.key, label: c.label, weight: c.weight, score: null, refs: [], note: "" }));

/** Điểm research 0–100 từ finding web (ưu tiên finding có số) + số TapTap; tiêu chí không có bằng chứng = null. */
export async function scoreResearch(taptap: TapTapSnapshot | null, web: WebReport | null, ctx: { genre: string | null }): Promise<ResearchScore> {
  const findings = web?.findings ?? [];
  const refs = new Set<string>(findings.map((f) => f.id));
  const taptapLines: string[] = [];
  if (taptap) {
    const add = (key: string, label: string, v: number | string | null) => {
      if (v === null || v === "") return;
      refs.add(`taptap.${key}`);
      taptapLines.push(`- taptap.${key} ${label}: ${typeof v === "number" ? v.toLocaleString("en-US") : v}`);
    };
    add("reserve", "lượt đặt trước TapTap", taptap.reserveCount);
    add("fans", "người theo dõi TapTap", taptap.fans);
    add("downloads", "lượt tải TapTap", taptap.downloadCount);
    add("rating", "điểm TapTap", taptap.rating);
  }
  if (findings.length === 0) {
    return { score: null, confidence: "low", coverage: 0, criteria: emptyCriteria(), summary: "Không có finding nào có nguồn để chấm điểm research.", model: null };
  }

  const prompt = [
    `Game: ${taptap?.title ?? "?"}${ctx.genre ? ` · thể loại ${ctx.genre}` : ""}${taptap?.releaseDate ? ` · ra mắt TapTap ${taptap.releaseDate}` : " · chưa ra mắt / không rõ ngày"}`,
    "",
    "## Tiêu chí (key: nội dung · mốc điểm)",
    ...CRITERIA.map((c) => `- ${c.key} (trọng số ${c.weight}): ${c.guide}`),
    "",
    "## TapTap",
    ...(taptapLines.length ? taptapLines : ["Không có"]),
    "",
    "## Web findings",
    ...findings.map(
      (f) => `- ${f.id} [${f.subject}/${f.category}] ${f.date}${f.metric ? ` · ${f.metric.kind}: ${f.metric.value}${f.metric.period ? ` (${f.metric.period})` : ""}` : ""}: ${f.claim}`,
    ),
    "",
    `Allowed refs: ${[...refs].join(", ")}`,
  ].join("\n");

  const response = await callLLM(SYSTEM, prompt, 3000, { temperature: 0.1 });
  const j = parseJson(response.content) ?? {};
  const raw = Array.isArray(j.criteria) ? (j.criteria as Array<Record<string, unknown>>) : [];
  const criteria = CRITERIA.map((c): ResearchCriterion => {
    const hit = raw.find((x) => x && x.key === c.key);
    const cited = (Array.isArray(hit?.refs) ? hit!.refs : []).filter((r): r is string => typeof r === "string" && refs.has(r)).slice(0, 6);
    const n = Number(hit?.score);
    const score = hit && hit.score !== null && Number.isFinite(n) && cited.length > 0 ? Math.max(0, Math.min(100, Math.round(n))) : null;
    return { key: c.key, label: c.label, weight: c.weight, score, refs: score === null ? [] : cited, note: typeof hit?.note === "string" ? hit.note.slice(0, 300) : "" };
  });
  const { score, coverage } = weighted(criteria);
  const stated = j.confidence === "high" || j.confidence === "medium" || j.confidence === "low" ? j.confidence : "low";
  const confidence: ResearchScore["confidence"] = coverage < 0.5 ? "low" : coverage < 0.8 && stated === "high" ? "medium" : stated;
  return {
    score,
    confidence,
    coverage,
    criteria,
    summary: typeof j.summary === "string" ? j.summary.slice(0, 500) : "",
    model: response.model,
  };
}

/**
 * Điểm tổng: có số liệu Sensor Tower → market 0.5, research 0.3, steam 0.2; không có → research 0.7, steam 0.3.
 * Phần không có điểm bị bỏ và chia lại trọng số.
 */
export function overallScores(market: MarketReport | null, steam: SteamReport | null, research: ResearchScore | null): RunScores {
  const parts = { market: market?.marketScore ?? null, steam: steam?.steamScore ?? null, research: research?.score ?? null };
  const mode: RunScores["mode"] = parts.market !== null ? "market" : "research_focus";
  const base: Partial<Record<keyof typeof parts, number>> = mode === "market" ? { market: 0.5, research: 0.3, steam: 0.2 } : { research: 0.7, steam: 0.3 };
  const used = (Object.keys(base) as Array<keyof typeof parts>).filter((k) => parts[k] !== null);
  const total = used.reduce((s, k) => s + base[k]!, 0);
  const weights = Object.fromEntries(used.map((k) => [k, Math.round((base[k]! / total) * 100) / 100])) as RunScores["weights"];
  const overall = total > 0 ? Math.round((used.reduce((s, k) => s + parts[k]! * base[k]!, 0) / total) * 10) / 10 : null;
  const note =
    mode === "research_focus"
      ? "Không có số liệu Sensor Tower — điểm tổng dựa chủ yếu vào research online"
      : parts.research === null
        ? "Không chấm được research — điểm tổng chỉ từ số liệu thị trường"
        : null;
  return { mode, overall, weights, parts, research, note };
}
