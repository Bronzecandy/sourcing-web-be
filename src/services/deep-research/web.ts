import { callLLM } from "../../utils/ai-client";
import { compassWebSearch } from "../../utils/compass-web-search";
import type { TapTapFacts } from "./taptap";
import type { FindingCategory, FindingMetric, GameIdentity, MetricKind, WebFinding, WebReport } from "./types";

const CN_HINT = "Market: China and global. Prefer official sites, TapTap, App Store, Google Play, Steam, Wikipedia, company investor-relations pages, and gaming press in English or Chinese.";
const NUMBERS_HINT =
  "Market: China and global. Prefer sources that publish numbers: Sensor Tower, AppMagic, 点点数据 (DianDian), 七麦数据 (Qimai), 游戏工委 / CNG reports, App Store and TapTap charts, company results announcements and filings (HKEX, SSE, SZSE, NASDAQ, NYSE, TSE, KRX), investor-relations pages, and gaming industry press (GameLook, 游戏葡萄, 竞核, 游戏陀螺, 36氪, 新浪财经, PocketGamer.biz, GamesIndustry.biz).";
const CN_PASS_HINT =
  "搜索中文来源：游戏葡萄、GameLook、竞核、游戏陀螺、手游那点事、17173、新浪财经、东方财富、巨潮资讯、港交所披露易、知乎、NGA、TapTap、点点数据、七麦数据。只保留有具体数字、日期和链接的内容。";

function parseJson(content: string): Record<string, unknown> | null {
  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const v = JSON.parse(content.slice(start, end + 1)) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean) : []);
const text = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

function developerLine(facts: TapTapFacts): string {
  return facts.developers.map((d) => `${d.name}${d.type ? ` (${d.type})` : ""}`).join(", ") || "unknown";
}

const IDENTITY_SYSTEM = `You turn a web-search brief about one game into JSON. Return one JSON object only, no markdown:
{"internationalNames":["..."],"otherNames":["..."],"developerEn":"...","publisherEn":"...","steamUrl":"https://store.steampowered.com/app/...","released":"cn|global|both|unreleased|unknown","note":"..."}
Rules:
- Every name must appear verbatim in the brief. Do not translate, romanise, or invent names.
- internationalNames: official English/global titles of this exact game. otherNames: other regional titles (Japanese, Korean, Traditional Chinese). Do not repeat the Chinese title the user gave.
- developerEn / publisherEn: English company names from the brief, or null.
- steamUrl: copy exactly from the allowed URL list when the game has a Steam page, else null.
- released: where the game is released today according to the brief.
- note: one Vietnamese sentence on release status and any ambiguity (e.g. a different game with a similar name). null if nothing to add.`;

export async function researchIdentity(facts: TapTapFacts): Promise<GameIdentity> {
  const at = new Date().toISOString();
  const empty: GameIdentity = { internationalNames: [], otherNames: [], developerEn: null, publisherEn: null, steamAppId: null, released: "unknown", note: null, grounded: false, queries: [], sources: [], at };
  const question = `Identify the mobile game listed on TapTap China as 《${facts.title}》 (TapTap app id ${facts.appId}; developer/publisher on TapTap: ${developerLine(facts)}${facts.releaseDate ? `; TapTap release date ${facts.releaseDate}` : ""}).
Find: its official English / international title and other regional titles (Japanese, Korean, Traditional Chinese); the developer and publisher names in English; whether it is released in China, globally, or not yet; and whether it has a Steam (PC) store page — give the Steam store URL if it exists.`;
  const search = await compassWebSearch(question, { sourceHint: CN_HINT, maxOutputTokens: 3072 });
  if (!search.grounded || !search.brief) return { ...empty, queries: search.queries, sources: search.sources };

  const response = await callLLM(IDENTITY_SYSTEM, ["Allowed URLs:", ...search.sources, "", `Chinese title given by the user: ${facts.title}`, "", "Brief:", search.brief].join("\n"), 1500);
  const json = parseJson(response.content) ?? {};
  const brief = search.brief.toLowerCase();
  const inBrief = (n: string) => n.length >= 2 && brief.includes(n.toLowerCase()) && n !== facts.title;
  const steamUrl = text(json.steamUrl);
  const steamMatch = steamUrl && search.sources.some((s) => s.split("?")[0] === steamUrl.split("?")[0]) ? /store\.steampowered\.com\/app\/(\d+)/.exec(steamUrl) : null;
  const released = text(json.released);
  return {
    internationalNames: [...new Set(strings(json.internationalNames).filter(inBrief))].slice(0, 4),
    otherNames: [...new Set(strings(json.otherNames).filter(inBrief))].slice(0, 4),
    developerEn: text(json.developerEn) && inBrief(text(json.developerEn)!) ? text(json.developerEn) : null,
    publisherEn: text(json.publisherEn) && inBrief(text(json.publisherEn)!) ? text(json.publisherEn) : null,
    steamAppId: steamMatch ? Number(steamMatch[1]) : null,
    released: released && ["cn", "global", "both", "unreleased"].includes(released) ? (released as GameIdentity["released"]) : "unknown",
    note: text(json.note),
    grounded: true,
    queries: search.queries,
    sources: search.sources,
    at,
  };
}

const CATEGORIES: FindingCategory[] = ["performance", "launch", "reception", "company_financial", "company_news", "risk"];
const METRIC_KINDS: MetricKind[] = ["revenue", "downloads", "players", "preregistration", "ranking", "financial", "other"];
const MAX_FINDINGS = 20;
const MAX_PER_BRIEF = 14;
const MAX_TEXT_PER_BRIEF = 4;

const FINDINGS_SYSTEM = `You turn a web-search brief into JSON. Return one JSON object only, no markdown:
{"findings":[{"category":"performance|launch|reception|company_financial|company_news|risk","claim":"...","date":"YYYY-MM-DD","url":"https://...","sentiment":"positive|neutral|negative","metric":{"kind":"revenue|downloads|players|preregistration|ranking|financial|other","value":"...","period":"..."}}]}
Rules:
- Numbers first: extract every claim that carries a concrete figure — revenue / 流水 / grossing estimates, downloads, pre-registrations (预约), DAU / MAU / CCU / player counts, chart ranks (畅销榜, 免费榜, TapTap 热门榜) with the date, company revenue / profit / game-segment revenue / YoY growth, funding or deal amounts, event-driven spikes (launch day, anniversary, collaboration, version update) with their numbers.
- metric: kind as listed; value copies the figure with its unit and currency exactly as in the brief (e.g. "1.2 亿元", "US$35 million", "Top 3 iOS grossing", "5,000,000 pre-registrations"); period is the time the figure covers ("2025-03", "Q2 2025", "FY2024", "first 30 days") or null. Dates, launch days, test dates and version numbers are not figures — those findings get "metric": null.
- Never output a finding that only says something was not found, not disclosed or unavailable.
- At most ${MAX_TEXT_PER_BRIEF} findings with "metric": null (launch dates, licence 版号, regions, controversies, shutdowns) — keep only the most material.
- claim is one sentence written in Vietnamese restating a claim already in the brief, keeping its numbers, currency and period. Translate Chinese or English source wording into Vietnamese; keep only proper names (game titles, companies, 版号) in their original script. Do not add facts, estimates, conversions or opinions.
- date is the publication date of that claim copied from the brief (YYYY-MM-DD). Omit the finding when the brief gives no date.
- url is copied exactly from the allowed URL list. Omit the finding when its URL is not in that list.
- performance = revenue, downloads, rankings, player counts; launch = test/launch dates, licence (版号), regions; reception = player/critic reception and ratings; company_financial = earnings, revenue, profit, guidance, filings; company_news = pipeline, M&A, funding, layoffs, leadership; risk = regulation, controversy, shutdowns.
- sentiment is for the game/company's commercial outlook.
- At most ${MAX_PER_BRIEF} findings, findings with numbers first, then most recent. If nothing qualifies, return {"findings":[]}.`;

const DATE_LIKE = /\d{4}\s*[-/.年]\s*\d{1,2}(\s*[-/.月]\s*\d{1,2}\s*日?)?|\d{1,2}\s*月\s*\d{1,2}\s*日|\d+\s*(天|小时|分钟)前|\d+\s*days?\s+ago|\d{1,2}:\d{2}/gi;
const NOT_FOUND = /không tìm thấy|chưa tìm thấy|không có (số liệu|dữ liệu|thông tin|báo cáo|hồ sơ)[^.]*công khai|not (been )?(found|disclosed)|no (public )?(data|figures|filings|reports) (were )?found/i;

function metricOf(v: unknown, brief: string): FindingMetric | null {
  if (!v || typeof v !== "object") return null;
  const m = v as Record<string, unknown>;
  const kind = text(m.kind) as MetricKind | null;
  const value = text(m.value);
  if (!kind || !METRIC_KINDS.includes(kind) || !value || !/\d/.test(value.replace(DATE_LIKE, ""))) return null;
  const digits = value.match(/\d[\d.,]*/)?.[0].replace(/[.,]$/, "");
  if (digits && !brief.includes(digits)) return null;
  return { kind, value: value.slice(0, 80), period: text(m.period)?.slice(0, 40) ?? null };
}

async function structureFindings(brief: string, sources: string[], subject: "game" | "company"): Promise<WebFinding[]> {
  const allowed = new Set(sources);
  const response = await callLLM(
    FINDINGS_SYSTEM,
    ["Allowed URLs (copy exactly, or omit the finding):", ...sources, "", "Brief:", brief, "", "Write every claim in Vietnamese."].join("\n"),
    5000,
  );
  const items = (parseJson(response.content)?.findings as unknown[]) ?? [];
  const out: WebFinding[] = [];
  const seen = new Set<string>();
  let textOnly = 0;
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== "object") continue;
    const f = item as Record<string, unknown>;
    const category = text(f.category) as FindingCategory | null;
    const claim = text(f.claim);
    const date = text(f.date);
    const url = text(f.url);
    const sentiment = text(f.sentiment);
    if (!category || !CATEGORIES.includes(category) || !claim || !url || !allowed.has(url) || NOT_FOUND.test(claim)) continue;
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !brief.includes(date)) continue;
    const metric = metricOf(f.metric, brief);
    if (!metric && ++textOnly > MAX_TEXT_PER_BRIEF) continue;
    const key = `${url}\n${claim.slice(0, 60)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: "",
      subject,
      category,
      claim: claim.slice(0, 400),
      date,
      url,
      sentiment: sentiment === "positive" || sentiment === "negative" ? sentiment : "neutral",
      metric,
    });
  }
  return out.slice(0, MAX_PER_BRIEF);
}

export interface ResearchNames {
  title: string;
  international: string | null;
  developer: string | null;
  publisher: string | null;
}

/**
 * Web research ưu tiên số liệu: game (doanh thu, BXH, tải, đặt trước, người chơi, sự kiện có số), công ty (báo cáo tài chính, hồ sơ niêm yết),
 * và thêm 1 lượt tìm tiếng Trung khi không có số liệu Sensor Tower.
 */
export async function researchWeb(names: ResearchNames, opts: { researchFocus?: boolean } = {}): Promise<WebReport> {
  const game = names.international ? `"${names.international}" (Chinese title 《${names.title}》)` : `《${names.title}》`;
  const company = [names.developer, names.publisher].filter((v, i, a): v is string => Boolean(v) && a.indexOf(v) === i).join(" / ") || null;
  const gameQ = `Find hard numbers on the commercial performance of the game ${game}${company ? ` by ${company}` : ""} from the last 24 months.
Prioritise quantitative data and quote every figure with its source, publication date and the period it covers:
- revenue / 流水 estimates: first-month, monthly, quarterly, lifetime (Sensor Tower, AppMagic, 点点数据, 七麦数据, 游戏工委 reports, company disclosures);
- chart positions: App Store / Google Play grossing and free charts, TapTap 热门榜 / 预约榜 — rank, country and date, peak and how long it stayed;
- downloads, pre-registrations (预约), DAU / MAU / peak CCU, player milestones;
- test and launch milestones with numbers (test rounds and their sign-ups, launch-day ranks, first-week revenue);
- events with measurable impact: anniversaries, collaborations, major version updates, marketing campaigns and the revenue / rank change they caused.
After the numbers, briefly: licence (版号), regions launched, rating scores, controversies or shutdown news.`;
  const companyQ = company
    ? `Find the latest financial reports and filings of ${company}, the developer/publisher of the game ${game}.
Quote numbers with period and source: annual / interim / quarterly results (total revenue, online-game revenue, profit, YoY growth, margins), results announcements and filings on HKEX, SSE, SZSE, NASDAQ, NYSE, TSE or KRX, investor presentations, revenue disclosed for this game or its main titles, guidance, funding or M&A amounts and dates, layoffs or studio closures in the last 24 months.`
    : null;
  const cnQ = `请搜索游戏《${names.title}》${company ? `（${company}）` : ""}近24个月的商业数据，每个数字都要注明来源、发布日期和统计周期：
- 流水 / 收入预估（首月、月流水、季度、累计），来源如 Sensor Tower、点点数据、七麦数据、游戏工委、公司财报；
- iOS 畅销榜 / 免费榜、TapTap 热门榜 / 预约榜的排名和日期，最高排名及持续时间；
- 预约量、下载量、DAU / MAU、同时在线；
- 测试与公测节点的数据（测试招募人数、首日排名、首周流水）；
- 带数据的活动：周年庆、联动、大版本更新带来的流水或排名变化；
- 研发商 / 发行商财报中与该游戏相关的收入、利润、同比增速。`;

  const errors: string[] = [];
  const run = async (q: string, subject: "game" | "company", hint: string) => {
    try {
      const search = await compassWebSearch(q, { sourceHint: hint, maxOutputTokens: 7000 });
      if (!search.grounded || !search.brief || !search.sources.length) return { queries: search.queries, grounded: search.grounded, findings: [] as WebFinding[] };
      return { queries: search.queries, grounded: true, findings: await structureFindings(search.brief, search.sources, subject) };
    } catch (err) {
      errors.push(`${subject}: ${(err as Error).message.slice(0, 200)}`);
      return { queries: [] as string[], grounded: false, findings: [] as WebFinding[] };
    }
  };
  const passes = await Promise.all([
    run(gameQ, "game", NUMBERS_HINT),
    companyQ ? run(companyQ, "company", NUMBERS_HINT) : Promise.resolve(null),
    opts.researchFocus ? run(cnQ, "game", CN_PASS_HINT) : Promise.resolve(null),
  ]);
  const seen = new Set<string>();
  const merged: WebFinding[] = [];
  for (const p of passes) {
    for (const f of p?.findings ?? []) {
      const key = `${f.url}\n${f.metric?.value ?? f.claim.slice(0, 60)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(f);
    }
  }
  const rank = (f: WebFinding) => (f.metric ? 0 : 1) * 2 + (f.subject === "game" ? 0 : 1);
  const findings = merged
    .map((f, i) => ({ f, i }))
    .sort((a, b) => rank(a.f) - rank(b.f) || b.f.date.localeCompare(a.f.date) || a.i - b.i)
    .slice(0, MAX_FINDINGS)
    .map(({ f }, i) => ({ ...f, id: `F${i + 1}` }));
  return {
    grounded: passes.some((p) => p?.grounded),
    queries: passes.flatMap((p) => p?.queries ?? []),
    findings,
    errors,
    chinesePass: Boolean(opts.researchFocus),
  };
}

