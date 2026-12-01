import { callLLM, getModel } from "../../utils/ai-client";
import { prismaApp } from "../../utils/prisma-app";
import { parseLlmJson } from "./ai-json";
import { testStartOn } from "./common";
import type { TemplateQuestion } from "./defaults";
import { isVisible, type Answers, type AnswerValue } from "./templates";

type Status = "pass" | "warn" | "fail";

export interface SurveyCheck {
  key: "survey_speed" | "survey_effort" | "survey_consistency";
  label: string;
  status: Status;
  note: string;
}

export interface SurveyQualityFlag {
  /** Mã câu (Q5) hoặc "chung" */
  question: string;
  note: string;
}

export interface SurveyQuality {
  quality: "ok" | "suspicious" | "low_effort";
  /** Giây làm thực tế (tab mở + có thao tác) do FE đo; null với bài nộp trước khi có đo thời gian */
  activeSeconds: number | null;
  /** Từ lúc mở form tới lúc nộp */
  wallSeconds: number | null;
  /** Thời gian tối thiểu ước theo loại câu đã trả lời */
  expectedSeconds: number;
  answered: number;
  checks: SurveyCheck[];
  flags: SurveyQualityFlag[];
  summary: string;
  model: string | null;
}

/** Giây tối thiểu để đọc + trả lời 1 câu theo loại. */
const SECONDS_PER_TYPE: Record<string, number> = {
  long_text: 20,
  short_text: 8,
  number: 4,
  scale: 3,
  yes_no: 3,
  single: 3,
  multiple: 5,
  file: 5,
};

const LABEL: Record<SurveyCheck["key"], string> = {
  survey_speed: "Tốc độ làm survey",
  survey_effort: "Nội dung survey có đầu tư",
  survey_consistency: "Survey nhất quán",
};

const RANK: Record<Status, number> = { pass: 0, warn: 1, fail: 2 };
const worst = (...xs: Status[]): Status => xs.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), "pass");

function textOf(v: AnswerValue): string {
  if (v == null) return "";
  return Array.isArray(v) ? v.join(", ") : String(v);
}

function normText(s: string): string {
  return s.toLowerCase().normalize("NFC").replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim();
}

const GENERIC = /^(ok|oke|okay|good|great|nice|fine|tốt|ổn|được|đc|hay|bình thường|bt|không|ko|k|no|none|nothing|không có|ko có|n\/?a|chưa|nope|yes|có)$/i;

/** Lý do câu văn bản trông như trả lời cho có; null khi ổn. */
export function lowEffortReason(raw: string): string | null {
  const t = normText(raw);
  const letters = t.replace(/\s/g, "");
  if (letters.length < 3) return "quá ngắn";
  if (GENERIC.test(t)) return "trả lời chung chung";
  if (/(.)\1{4,}/u.test(letters)) return "lặp ký tự";
  if (letters.length >= 8 && new Set(letters).size / letters.length < 0.2) return "ít ký tự khác nhau";
  if (/^[a-z]{6,}$/.test(letters) && !/[aeiouy]/.test(letters)) return "giống gõ bừa";
  return null;
}

function shingles(s: string): Set<string> {
  const w = normText(s).split(" ").filter(Boolean);
  const out = new Set<string>();
  for (let i = 0; i + 2 < w.length; i++) out.add(`${w[i]} ${w[i + 1]} ${w[i + 2]}`);
  return out;
}

/** Jaccard trên cụm 3 từ — 1 = giống hệt. */
export function textSimilarity(a: string, b: string): number {
  const x = shingles(a);
  const y = shingles(b);
  if (x.size === 0 || y.size === 0) return normText(a) === normText(b) ? 1 : 0;
  let inter = 0;
  for (const s of x) if (y.has(s)) inter++;
  return inter / (x.size + y.size - inter);
}

function minutes(sec: number): string {
  return sec < 90 ? `${Math.round(sec)} giây` : `${Math.round(sec / 60)} phút`;
}

export interface SurveySignalsInput {
  questions: TemplateQuestion[];
  answers: Answers;
  activeSeconds: number | null;
  wallSeconds: number | null;
  claimedHours: number | null;
  requiredHours: number;
  /** Giờ từ lúc game test bắt đầu tới lúc nộp */
  elapsedHours: number | null;
  testDays: number | null;
  evalFormat: string | null;
  peers: Array<{ email: string; answers: Answers }>;
}

export interface SurveySignals {
  checks: SurveyCheck[];
  flags: SurveyQualityFlag[];
  expectedSeconds: number;
  answered: number;
  /** Ghi chú tiếng Việt từng tín hiệu (đưa vào prompt) */
  notes: string[];
}

/** Tín hiệu tất định: tốc độ, trả lời giống nhau, văn bản cho có, chép bài tester khác, giờ khai / nộp quá sớm. */
export function surveySignals(input: SurveySignalsInput): SurveySignals {
  const { questions, answers } = input;
  const visible = questions.filter((q) => isVisible(q, questions, answers) && answers[q.id] != null);
  const expectedSeconds = visible.reduce((s, q) => s + (SECONDS_PER_TYPE[q.type] ?? 4), 0);
  const flags: SurveyQualityFlag[] = [];
  const notes: string[] = [];

  let speed: Status = "pass";
  let speedNote: string;
  const spent = input.activeSeconds;
  if (spent == null || spent <= 0) {
    speed = "warn";
    speedNote = input.wallSeconds
      ? `Không đo được thời gian làm thực tế (mở form tới lúc nộp ${minutes(input.wallSeconds)})`
      : "Không có dữ liệu thời gian làm survey";
  } else {
    const ratio = expectedSeconds > 0 ? spent / expectedSeconds : 1;
    if (ratio < 0.25) speed = "fail";
    else if (ratio < 0.5) speed = "warn";
    speedNote = `Làm ${minutes(spent)} cho ${visible.length} câu (tối thiểu ~${minutes(expectedSeconds)})`;
    const typed = visible.filter((q) => q.type === "long_text" || q.type === "short_text").reduce((s, q) => s + textOf(answers[q.id]).length, 0);
    if (typed >= 300 && typed / spent > 6) {
      speed = worst(speed, "warn");
      speedNote += ` · gõ ${Math.round(typed / spent)} ký tự/giây — có thể dán sẵn`;
    }
  }
  notes.push(`Tốc độ: ${speedNote}`);

  const effortNotes: string[] = [];
  let effort: Status = "pass";
  const scales = visible.filter((q) => q.type === "scale").map((q) => Number(answers[q.id]));
  if (scales.length >= 5) {
    const counts = new Map<number, number>();
    for (const v of scales) counts.set(v, (counts.get(v) ?? 0) + 1);
    const top = Math.max(...counts.values());
    if (top === scales.length) {
      effort = worst(effort, "warn");
      effortNotes.push(`${scales.length}/${scales.length} câu chấm điểm cùng ${scales[0]}`);
    } else if (top / scales.length >= 0.85) {
      effortNotes.push(`${top}/${scales.length} câu chấm điểm cùng một mức`);
    }
  }
  const texts = visible
    .filter((q) => (q.type === "long_text" || q.type === "short_text") && q.required && q.key !== "red_flag")
    .map((q) => ({ q, text: textOf(answers[q.id]).trim() }));
  const longs = texts.filter((t) => t.q.type === "long_text");
  const weak = texts.map((t) => ({ ...t, why: lowEffortReason(t.text) })).filter((t) => t.why);
  for (const w of weak.slice(0, 6)) flags.push({ question: w.q.code, note: `"${w.text.slice(0, 60)}" — ${w.why}` });
  const shortLongs = longs.filter((t) => normText(t.text).length < 20);
  if (longs.length >= 2 && shortLongs.length / longs.length >= 0.5) {
    effort = worst(effort, longs.length >= 3 && shortLongs.length / longs.length >= 0.8 ? "fail" : "warn");
    effortNotes.push(`${shortLongs.length}/${longs.length} câu tự luận dưới 20 ký tự`);
  }
  if (weak.length >= 2) {
    effort = worst(effort, "warn");
    effortNotes.push(`${weak.length} câu trả lời cho có`);
  }
  const byText = new Map<string, string[]>();
  for (const t of texts) {
    const k = normText(t.text);
    if (k.length < 5) continue;
    byText.set(k, [...(byText.get(k) ?? []), t.q.code]);
  }
  const repeated = [...byText.values()].filter((codes) => codes.length >= 2);
  if (repeated.length > 0) {
    effort = worst(effort, "warn");
    effortNotes.push(`Cùng một câu trả lời ở ${repeated.map((c) => c.join("/")).join(", ")}`);
  }
  const copied: string[] = [];
  for (const t of longs) {
    if (normText(t.text).length < 40) continue;
    for (const p of input.peers) {
      const other = textOf(p.answers[t.q.id]);
      if (other && textSimilarity(t.text, other) >= 0.7) {
        copied.push(`${t.q.code} giống bài ${p.email}`);
        flags.push({ question: t.q.code, note: `Gần như trùng câu trả lời của ${p.email}` });
        break;
      }
    }
  }
  if (copied.length > 0) {
    effort = "fail";
    effortNotes.push(copied.slice(0, 3).join("; "));
  }
  const effortNote = effortNotes.join(" · ") || "Không thấy dấu hiệu trả lời cho có";
  notes.push(`Nội dung: ${effortNote}`);

  const consistencyNotes: string[] = [];
  let consistency: Status = "pass";
  const required = input.requiredHours;
  if (input.claimedHours != null && required > 0) {
    const r = input.claimedHours / required;
    if (r < 0.25) consistency = "fail";
    else if (r < 0.5) consistency = worst(consistency, "warn");
    if (r < 0.5) consistencyNotes.push(`Khai chơi ${input.claimedHours} giờ, yêu cầu ${required} giờ`);
  }
  const need = Math.min(input.claimedHours ?? required, required);
  if (input.elapsedHours != null && need > 0) {
    if (input.elapsedHours < need) {
      consistency = "fail";
      consistencyNotes.push(`Nộp ${Math.max(0, Math.round(input.elapsedHours * 10) / 10)} giờ sau khi test bắt đầu nhưng cần/khai ${need} giờ chơi`);
    } else if (input.evalFormat === "daily" && input.testDays && input.elapsedHours / 24 < input.testDays * 0.5) {
      consistency = worst(consistency, "warn");
      consistencyNotes.push(`Nộp sau ${Math.round(input.elapsedHours / 24)} ngày / đợt test ${input.testDays} ngày`);
    }
  }
  const consistencyNote = consistencyNotes.join(" · ") || "Giờ khai và thời điểm nộp hợp lý";
  notes.push(`Nhất quán: ${consistencyNote}`);

  return {
    checks: [
      { key: "survey_speed", label: LABEL.survey_speed, status: speed, note: speedNote },
      { key: "survey_effort", label: LABEL.survey_effort, status: effort, note: effortNote },
      { key: "survey_consistency", label: LABEL.survey_consistency, status: consistency, note: consistencyNote },
    ],
    flags,
    expectedSeconds,
    answered: visible.length,
    notes,
  };
}

const SYSTEM = `You review a game tester's questionnaire answers for a test build, to help an admin decide whether to approve the submission.
Look for low-effort submissions: generic or template answers that could fit any game, no concrete detail from this game, AI-generated filler, contradictions (high scores but negative reasons, or the reverse), answers that ignore the question, copy-paste.
Be fair: short but specific answers are fine; testers are Vietnamese players writing casually. Never reject; you only flag doubts.
Write every note and the summary in Vietnamese.`;

interface LlmOut {
  quality?: string;
  effort?: string;
  effort_note?: string;
  consistency?: string;
  consistency_note?: string;
  flags?: Array<{ question?: string; note?: string }>;
  summary?: string;
}

async function llmReview(
  ctx: { gameName: string; genre: string | null },
  questions: TemplateQuestion[],
  answers: Answers,
  signals: SurveySignals,
): Promise<{ out: LlmOut; model: string } | null> {
  const visible = questions.filter((q) => isVisible(q, questions, answers) && q.type !== "file");
  let budget = 9000;
  const lines: string[] = [];
  for (const q of visible) {
    const v = answers[q.id];
    const a = v == null ? "(bỏ trống)" : q.type === "scale" ? `${v}/${q.scaleMax ?? 5}` : textOf(v).slice(0, 700);
    const line = `${q.code} [${q.type}${q.tag ? ` · ${q.tag}` : ""}] ${q.text}\n→ ${a}`;
    if (budget - line.length < 0) break;
    budget -= line.length;
    lines.push(line);
  }
  const prompt = `Game: ${ctx.gameName}${ctx.genre ? ` · genre ${ctx.genre}` : ""}
System signals (already measured, do not recompute):
${signals.notes.map((n) => `- ${n}`).join("\n")}

Questionnaire answers:
${lines.join("\n\n")}

Answer ONLY this JSON:
{
  "quality": "ok | suspicious | low_effort",
  "effort": "ok | weak | low_effort",
  "effort_note": "",
  "consistency": "consistent | minor_issues | contradictory",
  "consistency_note": "",
  "flags": [{ "question": "question code like Q5, or chung", "note": "what is doubtful, short" }],
  "summary": "1–2 Vietnamese sentences for the admin"
}
Rules: at most 6 flags, only real doubts; "low_effort" only when most answers are empty of substance; "ok" when answers are specific to this game.`;
  try {
    const res = await callLLM(SYSTEM, prompt, 3000, { temperature: 0.1 });
    return { out: parseLlmJson<LlmOut>(res.content), model: res.model || getModel() };
  } catch (err) {
    console.warn("[testgame] survey quality LLM failed:", (err as Error).message);
    return null;
  }
}

/** Chất lượng survey của 1 bài nộp: tín hiệu tất định + 1 lượt LLM đọc nội dung. Chỉ để Admin tham khảo, không tự reject. */
export async function surveyQuality(a: {
  id: string;
  campaignId: string;
  answers: unknown;
  surveyActiveSeconds: number | null;
  surveyStartedAt: Date | null;
  submittedAt: Date | null;
  respondedAt: Date | null;
  campaign: { gameName: string; genre: string | null; startDate: Date | null; testDays: number | null; evalFormat: string | null };
}, questions: TemplateQuestion[], claimedHours: number | null, requiredHours: number): Promise<SurveyQuality> {
  const answers = (a.answers ?? {}) as Answers;
  const peers = await prismaApp.testAssignment.findMany({
    where: { campaignId: a.campaignId, id: { not: a.id }, status: "submitted" },
    select: { email: true, answers: true },
  });
  const submitted = a.submittedAt ?? new Date();
  const from = testStartOn(a.campaign, a);
  const startAt = from ? new Date(`${from}T00:00:00+07:00`) : a.respondedAt;
  const signals = surveySignals({
    questions,
    answers,
    activeSeconds: a.surveyActiveSeconds,
    wallSeconds: a.surveyStartedAt ? Math.max(0, (submitted.getTime() - a.surveyStartedAt.getTime()) / 1000) : null,
    claimedHours: claimedHours != null && Number.isFinite(claimedHours) ? claimedHours : null,
    requiredHours,
    elapsedHours: startAt ? (submitted.getTime() - startAt.getTime()) / 3_600_000 : null,
    testDays: a.campaign.testDays,
    evalFormat: a.campaign.evalFormat,
    peers: peers.map((p) => ({ email: p.email, answers: (p.answers ?? {}) as Answers })),
  });

  const llm = await llmReview(a.campaign, questions, answers, signals);
  const checks = signals.checks.map((c) => ({ ...c }));
  const flags = [...signals.flags];
  if (llm) {
    const effort = checks.find((c) => c.key === "survey_effort")!;
    const llmEffort: Status = llm.out.effort === "low_effort" ? "fail" : llm.out.effort === "weak" ? "warn" : "pass";
    if (RANK[llmEffort] > RANK[effort.status]) effort.status = llmEffort;
    if (llm.out.effort_note && llmEffort !== "pass") effort.note = `${effort.note} · AI: ${llm.out.effort_note}`;
    const cons = checks.find((c) => c.key === "survey_consistency")!;
    const llmCons: Status = llm.out.consistency === "contradictory" ? "warn" : llm.out.consistency === "minor_issues" ? "warn" : "pass";
    if (RANK[llmCons] > RANK[cons.status]) cons.status = llmCons;
    if (llm.out.consistency_note && llmCons !== "pass") cons.note = `${cons.note} · AI: ${llm.out.consistency_note}`;
    for (const f of (llm.out.flags ?? []).slice(0, 6)) {
      if (f.note) flags.push({ question: String(f.question ?? "chung").slice(0, 20), note: String(f.note).slice(0, 300) });
    }
  }
  const fails = checks.filter((c) => c.status === "fail").length;
  const warns = checks.filter((c) => c.status === "warn").length;
  const llmQuality = llm?.out.quality;
  const quality: SurveyQuality["quality"] =
    fails > 0 || llmQuality === "low_effort" ? "low_effort" : warns >= 2 || llmQuality === "suspicious" ? "suspicious" : "ok";

  return {
    quality,
    activeSeconds: a.surveyActiveSeconds,
    wallSeconds: a.surveyStartedAt ? Math.round(Math.max(0, (submitted.getTime() - a.surveyStartedAt.getTime()) / 1000)) : null,
    expectedSeconds: signals.expectedSeconds,
    answered: signals.answered,
    checks,
    flags: flags.slice(0, 10),
    summary: String(llm?.out.summary ?? "").slice(0, 600),
    model: llm?.model ?? null,
  };
}
