import { createHash, randomUUID } from "node:crypto";
import type { Chapter, ChapterFeedbackResult, ChapterId, ChapterList, NatureFeedback } from "@peermindful/contracts";
import {
  LIBRARY_CHAPTERS, chapterFactors, chapterWords, fallbackChapter, generateChapter, libraryChapter, libraryTraits, readingMinutes,
  LIBRARY_PROMPT_VERSION, type ChapterFactor, type ChapterText, type LibraryChapter, type LibraryTrait, type LibraryVerdict,
} from "@peermindful/intelligence";
import type { UserTx } from "../db/database.js";
import { AppError, notFound } from "../errors.js";
import { userScope } from "./agent.js";
import { audit } from "./common.js";
import { isNotAdmitted, type Release } from "./model-admission.js";
import type { PersonalDeps } from "./personal.js";
import { consumerThemeId, natureVerdicts, readLayers, type Layers } from "./personal-layers.js";
import { localDateIn } from "./user-context.js";

/**
 * "Your nature, in depth". A chapter is written when it is first opened (the first two ahead of time, once the member's
 * profile is ready), stored, and reused until the answers about the traits it rests on change, or the birth details do.
 * Gating is the nature page's (personal_timing consent and a ready calculation). The model call holds no transaction.
 * Cost (rule 18): at most two model calls per chapter (`generateChapter`), a per-member daily cap on chapters written,
 * and the shared daily token budget.
 */

/** Chapters written for one member in one UTC day, rewrites and ahead-of-time writes included. */
export const CHAPTERS_PER_DAY = 16;
/** A stored authored page is served this long before writing is tried again. */
export const CATALOGUE_RETRY_MS = 6 * 60 * 60 * 1000;
/** Chapters written ahead of time. */
export const PREWARM_CHAPTERS: readonly ChapterId[] = ["heart", "thinking"];
const MIN_OUTPUT_TOKENS = 2000;
const MIN_TIMEOUT_MS = 45_000;
const USAGE_EVENT = "library.chapter";

export interface ChapterDeps extends PersonalDeps {
  /** Errors from ahead-of-time writing: the error name only. */
  onError?: (name: string) => void;
}

interface Row {
  chapter_id: string;
  birth_input_version: number;
  inputs_hash: string;
  source: "generated" | "catalogue";
  content: ChapterText;
  word_count: number;
  verdict: NatureFeedback | null;
  written_at: Date;
}

interface Inputs {
  readonly version: number;
  readonly traits: readonly LibraryTrait[];
  readonly verdicts: ReadonlyMap<string, LibraryVerdict>;
  readonly ruleset: string;
}

type Ready = Extract<Layers, { state: "ready" }>;

async function layersToday(tx: UserTx, d: ChapterDeps): Promise<Layers> {
  const zone = (await tx.query<{ timezone: string }>("SELECT timezone FROM user_profiles WHERE user_id=$1", [tx.userId]))[0]?.timezone ?? "UTC";
  return readLayers(tx, d, localDateIn(zone, d.now()));
}

async function inputsOf(tx: UserTx, d: ChapterDeps, layers: Ready): Promise<Inputs> {
  const { entry, version } = layers;
  const traits = libraryTraits(entry.nature, entry.natureAll ?? entry.nature);
  const stored = await natureVerdicts(tx, version);
  const verdicts = new Map<string, LibraryVerdict>();
  for (const t of traits) {
    const v = stored.get(consumerThemeId(t.id));
    if (v !== undefined) verdicts.set(t.id, v);
  }
  await d.engine.ready();
  return { version, traits, verdicts, ruleset: d.engine.profileMeta(entry.profile as Parameters<typeof d.engine.profileMeta>[0]).rulesetVersion };
}

/** Changes when what this chapter is written from changes, and only then. */
function inputsHash(chapter: LibraryChapter, inputs: Inputs, factors: readonly ChapterFactor[]): string {
  const material = [LIBRARY_PROMPT_VERSION, chapter.id, inputs.version, inputs.ruleset, ...factors.map((f) => `${f.id}:${f.feedback}`)];
  return createHash("sha256").update(material.join("|")).digest("hex").slice(0, 32);
}

async function rowsOf(tx: UserTx): Promise<Map<string, Row>> {
  const rows = await tx.query<Row>(
    "SELECT chapter_id, birth_input_version, inputs_hash, source, content, word_count, verdict, written_at FROM library_chapters WHERE user_id=$1",
    [tx.userId],
  );
  return new Map(rows.map((r) => [r.chapter_id, r]));
}

const view = (chapter: LibraryChapter, row: Pick<Row, "source" | "content" | "word_count" | "verdict">): Chapter => ({
  id: chapter.id,
  title: chapter.title,
  copy: row.source,
  reading_minutes: readingMinutes(row.word_count),
  word_count: row.word_count,
  highlight: row.content.highlight,
  sections: row.content.sections.map((s) => ({ heading: s.heading, paragraphs: [...s.paragraphs] })),
  question: row.content.question,
  feedback: row.verdict,
});

/** Whether a model may be asked to write one more chapter for this member today. */
async function writingAllowed(tx: UserTx, d: ChapterDeps): Promise<boolean> {
  if (d.gateway === undefined) return false;
  const used = (await tx.query<{ n: string }>(
    "SELECT count(*)::text AS n FROM usage_events WHERE user_id=$1 AND event_type=$2 AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'",
    [tx.userId, USAGE_EVENT],
  ))[0];
  if (Number(used?.n ?? 0) >= CHAPTERS_PER_DAY) return false;
  try {
    await d.governor.assertAllowed(tx);
    return true;
  } catch (e) {
    if (e instanceof AppError && e.code === "rate_limited") return false;
    throw e;
  }
}

function fresh(row: Row, hash: string, now: Date): boolean {
  return row.inputs_hash === hash && (row.source === "generated" || now.getTime() - row.written_at.getTime() < CATALOGUE_RETRY_MS);
}

export class ChapterService {
  private readonly writing = new Map<string, Promise<Chapter>>();
  private readonly background = new Set<Promise<void>>();

  constructor(private readonly d: ChapterDeps) {}

  /** Ahead-of-time writes still running. */
  async idle(): Promise<void> {
    while (this.background.size > 0) await Promise.all(this.background);
  }

  /** GET /v1/chapters. Never waits for a model; starts writing the first two chapters when they are missing. */
  async list(userId: string): Promise<ChapterList> {
    const now = this.d.now();
    const out = await this.d.db.withUser(userId, async (tx): Promise<{ list: ChapterList; prewarm: ChapterId[] }> => {
      const layers = await layersToday(tx, this.d);
      if (layers.state === "consent_required") return { list: { state: "consent_required" }, prewarm: [] };
      if (layers.state !== "ready") return { list: { state: "timing_unavailable", reason: layers.reason }, prewarm: [] };
      const inputs = await inputsOf(tx, this.d, layers);
      const rows = await rowsOf(tx);
      const prewarm = this.d.gateway === undefined ? [] : PREWARM_CHAPTERS.filter((id) => !rows.has(id));
      return {
        prewarm,
        list: {
          state: "ready",
          chapters: LIBRARY_CHAPTERS.map((c) => {
            const row = rows.get(c.id);
            const hash = inputsHash(c, inputs, chapterFactors(c, inputs.traits, inputs.verdicts));
            const current = row !== undefined && row.inputs_hash === hash;
            return {
              id: c.id,
              title: c.title,
              line: c.line,
              reading_minutes: readingMinutes(row?.word_count ?? 390),
              status: row === undefined ? ("not_written" as const) : current ? ("ready" as const) : ("updating" as const),
              feedback: current ? row.verdict : null,
            };
          }),
        },
      };
    });
    if (out.prewarm.length > 0) this.prewarm(userId, out.prewarm);
    return out.list;
  }

  private prewarm(userId: string, ids: readonly ChapterId[]): void {
    const job: Promise<void> = (async () => {
      for (const id of ids) await this.get(userId, id);
    })()
      .catch((e: unknown) => this.d.onError?.((e as Error).name))
      .finally(() => this.background.delete(job));
    this.background.add(job);
  }

  /** GET /v1/chapters/{id}. Stored page when current; otherwise written now, or the authored page. */
  async get(userId: string, id: ChapterId): Promise<Chapter> {
    const key = `${userId}|${id}`;
    const running = this.writing.get(key);
    if (running !== undefined) return running;
    const job = this.read(userId, id).finally(() => this.writing.delete(key));
    this.writing.set(key, job);
    return job;
  }

  private async read(userId: string, id: ChapterId): Promise<Chapter> {
    const d = this.d;
    const chapter = libraryChapter(id);
    if (chapter === undefined) throw notFound("Chapter");
    const first = await d.db.withUser(userId, async (tx) => {
      const layers = await layersToday(tx, d);
      if (layers.state === "consent_required") throw new AppError("consent_required", "Consent for personal timing is required", { consent: "personal_timing" });
      if (layers.state !== "ready") throw notFound("Chapter");
      const inputs = await inputsOf(tx, d, layers);
      const factors = chapterFactors(chapter, inputs.traits, inputs.verdicts);
      const hash = inputsHash(chapter, inputs, factors);
      const row = (await rowsOf(tx)).get(id);
      if (row !== undefined && fresh(row, hash, d.now())) return { done: view(chapter, row) };
      if (!(await writingAllowed(tx, d))) {
        if (row !== undefined && row.inputs_hash === hash) return { done: view(chapter, row) };
        return { done: view(chapter, await this.save(tx, id, inputs.version, hash, "catalogue", fallbackChapter(chapter, factors))) };
      }
      // Counted before the call, so a failed or abandoned write still counts towards the daily cap.
      const counted = (await tx.query<{ id: string }>("INSERT INTO usage_events (user_id, event_type, units) VALUES ($1,$2,1) RETURNING id", [userId, USAGE_EVENT]))[0]!.id;
      // A stored page written from the same inputs (an authored one due a retry) can stand in when the model is busy.
      return { inputs, factors, hash, counted, kept: row !== undefined && row.inputs_hash === hash ? view(chapter, row) : undefined };
    }, { write: true });
    if ("done" in first) return first.done;

    const { inputs, factors, hash, counted, kept } = first;
    let release: Release;
    try {
      release = await d.admission.acquire(userId, "chapter", d.budget);
    } catch (e) {
      // Nothing was called, so it does not count towards the day's chapters.
      await d.db.withUser(userId, (tx) => tx.query("DELETE FROM usage_events WHERE user_id=$1 AND id=$2", [userId, counted]));
      if (isNotAdmitted(e) && kept !== undefined) return kept;
      throw e;
    }
    try {
      return await this.write(userId, chapter, inputs, factors, hash);
    } finally {
      release();
    }
  }

  /** The model call and the store that follows it, under an admission permit. */
  private async write(userId: string, chapter: LibraryChapter, inputs: Inputs, factors: readonly ChapterFactor[], hash: string): Promise<Chapter> {
    const d = this.d;
    const id = chapter.id;
    const result = await generateChapter(chapter, factors, {
      gateway: d.gateway!,
      budget: { ...d.budget, maxOutputTokens: Math.max(d.budget.maxOutputTokens, MIN_OUTPUT_TOKENS), timeoutMs: Math.max(d.budget.timeoutMs, MIN_TIMEOUT_MS) },
      attribution: { feature: "personal_layers", userScope: userScope(userId, d.pseudonymSalt), requestId: randomUUID() },
    });
    if (result.text === null) d.onRejected?.("nature", [...result.codes]);
    return d.db.withUser(userId, async (tx) => {
      const units = result.usage.inputTokens + result.usage.outputTokens;
      if (units > 0) await d.governor.record(tx, { feature: "personal_layers", units, costMicros: result.usage.costMicros ?? null, provider: result.provider ?? "unknown", modelId: result.modelId ?? "unknown" });
      const source = result.text === null ? ("catalogue" as const) : ("generated" as const);
      const content = result.text ?? fallbackChapter(chapter, factors);
      // The birth details may have been erased or corrected while the model was writing: then nothing is kept. The row
      // is share-locked so an erase waits for this write and removes it with the rest.
      const current = (await tx.vault((q) => q.query<{ version: number }>("SELECT version FROM vault.birth_profiles WHERE user_id=$1 FOR SHARE", [userId])))[0];
      if (current?.version !== inputs.version) throw notFound("Chapter");
      return view(chapter, await this.save(tx, id, inputs.version, hash, source, content));
    }, { write: true });
  }

  private async save(tx: UserTx, id: ChapterId, version: number, hash: string, source: "generated" | "catalogue", content: ChapterText): Promise<Row> {
    const rows = await tx.query<Row>(
      `INSERT INTO library_chapters (user_id, chapter_id, birth_input_version, inputs_hash, source, content, word_count, written_at)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8)
       ON CONFLICT (user_id, chapter_id) DO UPDATE SET birth_input_version = EXCLUDED.birth_input_version, inputs_hash = EXCLUDED.inputs_hash,
         source = EXCLUDED.source, content = EXCLUDED.content, word_count = EXCLUDED.word_count, written_at = EXCLUDED.written_at,
         verdict = CASE WHEN library_chapters.content = EXCLUDED.content THEN library_chapters.verdict ELSE NULL END, updated_at = now()
       RETURNING chapter_id, birth_input_version, inputs_hash, source, content, word_count, verdict, written_at`,
      [tx.userId, id, version, hash, source, JSON.stringify(content), chapterWords(content), this.d.now().toISOString()],
    );
    return rows[0]!;
  }

  /** POST /v1/chapters/{id}/feedback. The answer belongs to the stored page; a rewritten page starts unanswered. */
  async feedback(tx: UserTx, id: ChapterId, verdict: NatureFeedback): Promise<ChapterFeedbackResult> {
    const rows = await tx.query<{ chapter_id: string }>(
      "UPDATE library_chapters SET verdict=$3, updated_at=now() WHERE user_id=$1 AND chapter_id=$2 RETURNING chapter_id",
      [tx.userId, id, verdict],
    );
    if (rows.length === 0) throw notFound("Chapter");
    await audit(tx, tx.userId, "chapter.feedback");
    return { id, feedback: verdict };
  }
}
