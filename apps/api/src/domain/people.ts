import { createHash, randomUUID } from "node:crypto";
import { PEOPLE_LIMIT, PersonInput, type Person, type PersonCreate, type PersonDynamicsResponse, type PersonList, type PersonRelationship, type PersonUpdate } from "@peermindful/contracts";
import {
  expressCopy, pairDynamicsFor, peopleCatalogue, peopleCopyOutput, peopleCopyPrompt, validatePeopleCopy,
  type GenerationBudget, type ModelGateway, type PeopleCopy, type PeopleCopySeed,
} from "@peermindful/intelligence";
import type { EnvelopeCrypto, Sealed } from "../crypto/envelope.js";
import type { Database, UserTx } from "../db/database.js";
import { EngineUnavailableError, type TimingEngine } from "../engine/timing-engine.js";
import { AppError, notFound } from "../errors.js";
import { engineErrorToFailure, PermanentFailure } from "../worker/failure.js";
import { audit } from "./common.js";
import { hasConsent } from "./consents.js";
import { checkBirthTime, openBirthInputs, toBirthInput, type BirthInputs } from "./birth-inputs.js";
import { userScope, type UsageGovernor } from "./agent.js";
import { isNotAdmitted, type ModelAdmission, type Release } from "./model-admission.js";
import type { ProfilePolicy } from "./engine-access.js";
import { getPeopleEntry, isCachedPeopleEntry, peopleKey, putPeopleEntry, evictUserPeople, type PeopleDynamicSeed, type PeopleEntry } from "./people-cache.js";
import { personalReason } from "./personal-layers.js";
import { readReadiness } from "./timing.js";

/**
 * People (STEP 3b): other people the user adds from birth data, and how the two of them tend to work together.
 *
 * Birth inputs of a person are sealed with the envelope crypto, purpose "people.inputs:<person id>". They are opened only
 * inside the vault role. The dynamics come from the engine's pair layer (deterministic, versioned), and the model only
 * expresses them in plain words; its output is validated before it is returned, and the catalogue text is used otherwise.
 * Nothing about a person is logged, and no one else is notified.
 */

export interface PeopleDeps {
  db: Database;
  crypto: EnvelopeCrypto;
  engine: TimingEngine;
  policy: ProfilePolicy;
  now: () => Date;
  gateway: ModelGateway | undefined;
  governor: UsageGovernor;
  admission: ModelAdmission;
  budget: GenerationBudget;
  pseudonymSalt: string;
  /** Receives validator codes only (never model text). */
  onRejected?: (codes: string[]) => void;
}

interface PersonRow {
  id: string;
  display_name: string;
  relationship: PersonRelationship;
  inputs_sealed: Sealed;
  version: number;
  updated_at: Date;
}
interface LoadedPerson {
  readonly row: PersonRow;
  readonly inputs: BirthInputs;
}

const purposeFor = (personId: string): string => `people.inputs:${personId}`;
const precisionOf = (inputs: BirthInputs): "exact" | "unknown" => (inputs.birth_time === null ? "unknown" : "exact");

/** Stored inputs for a person: the same fields as the user's birth inputs. Birth time and place go together (PersonInput). */
function inputsOf(input: PersonInput): BirthInputs {
  const place = input.birth_place;
  // Refuses a time the clocks skipped, or one that happened twice with no answer about which.
  const fold = input.birth_time !== null && place !== null ? checkBirthTime(input.birth_date, input.birth_time, place.timezone, input.time_fold) : undefined;
  return {
    ...(fold ? { birth_time_fold: fold } : {}),
    birth_date: input.birth_date,
    birth_time: input.birth_time,
    place_text: place?.text ?? "",
    latitude: place?.latitude ?? null,
    longitude: place?.longitude ?? null,
    timezone: place?.timezone ?? null,
  };
}

function placeOf(inputs: BirthInputs): Person["birth_place"] {
  if (inputs.birth_time === null || inputs.latitude === null || inputs.longitude === null || inputs.timezone === null) return null;
  return { text: inputs.place_text, latitude: inputs.latitude, longitude: inputs.longitude, timezone: inputs.timezone };
}

function toPerson(p: LoadedPerson): Person {
  return {
    id: p.row.id,
    display_name: p.row.display_name,
    relationship: p.row.relationship,
    birth_date: p.inputs.birth_date,
    birth_time: p.inputs.birth_time,
    ...(p.inputs.birth_time_fold ? { time_fold: p.inputs.birth_time_fold } : {}),
    birth_place: placeOf(p.inputs),
    version: p.row.version,
    updated_at: new Date(p.row.updated_at).toISOString(),
  };
}

async function requireConsent(tx: UserTx): Promise<void> {
  if (!(await hasConsent(tx, "personal_timing"))) throw new AppError("consent_required", "Consent for personal timing is required", { consent: "personal_timing" });
}

/** Opens the stored people of the user (all of them, or one by id) inside the vault role. */
async function readPeople(tx: UserTx, crypto: EnvelopeCrypto, personId?: string): Promise<LoadedPerson[]> {
  return tx.vault(async (q) => {
    const rows = await q.query<PersonRow>(
      personId === undefined
        ? "SELECT id, display_name, relationship, inputs_sealed, version, updated_at FROM vault.people WHERE user_id=$1 ORDER BY created_at, id"
        : "SELECT id, display_name, relationship, inputs_sealed, version, updated_at FROM vault.people WHERE user_id=$1 AND id=$2",
      personId === undefined ? [tx.userId] : [tx.userId, personId],
    );
    const out: LoadedPerson[] = [];
    for (const row of rows) out.push({ row, inputs: await crypto.open<BirthInputs>(row.inputs_sealed, tx.userId, purposeFor(row.id)) });
    return out;
  });
}

/* --------------------------------------------------------------- CRUD */

export async function listPeople(tx: UserTx, deps: Pick<PeopleDeps, "crypto">): Promise<PersonList> {
  await requireConsent(tx);
  return { items: (await readPeople(tx, deps.crypto)).map(toPerson) };
}

export async function getPerson(tx: UserTx, deps: Pick<PeopleDeps, "crypto">, personId: string): Promise<Person> {
  await requireConsent(tx);
  const [person] = await readPeople(tx, deps.crypto, personId);
  if (!person) throw notFound("Person");
  return toPerson(person);
}

/** Adds a person. The limit counts in the same transaction as the insert, and the user write lock serialises creates. */
export async function createPerson(tx: UserTx, deps: Pick<PeopleDeps, "crypto">, input: PersonCreate): Promise<Person> {
  await requireConsent(tx);
  const count = await tx.vault((q) => q.query<{ n: string }>("SELECT count(*)::text AS n FROM vault.people WHERE user_id=$1", [tx.userId]));
  if (Number(count[0]?.n ?? "0") >= PEOPLE_LIMIT) throw new AppError("limit_reached", `You can add up to ${PEOPLE_LIMIT} people`, { limit: PEOPLE_LIMIT });
  const id = randomUUID();
  const inputs = inputsOf(input);
  const sealed = await deps.crypto.seal(inputs, tx.userId, purposeFor(id));
  const rows = await tx.vault((q) =>
    q.query<PersonRow>(
      "INSERT INTO vault.people (id, user_id, display_name, relationship, inputs_sealed) VALUES ($1,$2,$3,$4,$5::jsonb) RETURNING id, display_name, relationship, inputs_sealed, version, updated_at",
      [id, tx.userId, input.display_name, input.relationship, JSON.stringify(sealed)],
    ),
  );
  const row = rows[0];
  if (!row) throw new Error("person insert returned no row");
  await audit(tx, tx.userId, "person.created", "person", id);
  evictUserPeople(tx.userId);
  return toPerson({ row, inputs });
}

/**
 * Partial correction. The server merges the patch with the stored person and validates the result with PersonInput, so
 * a patch cannot leave a place without a time. Clearing the time clears the place unless a place is sent with it.
 */
export async function updatePerson(tx: UserTx, deps: Pick<PeopleDeps, "crypto">, personId: string, patch: PersonUpdate): Promise<Person> {
  await requireConsent(tx);
  const [current] = await readPeople(tx, deps.crypto, personId);
  if (!current) throw notFound("Person");
  if (current.row.version !== patch.base_version) throw new AppError("version_conflict", "This person was changed elsewhere", { server: toPerson(current) });

  const time = patch.birth_time !== undefined ? patch.birth_time : current.inputs.birth_time;
  const placeIn = patch.birth_place !== undefined ? patch.birth_place : placeOf(current.inputs);
  // A stored answer stays only while the date, time and place it belongs to are unchanged.
  const sameMoment =
    (patch.birth_date ?? current.inputs.birth_date) === current.inputs.birth_date &&
    time === current.inputs.birth_time &&
    (placeIn?.timezone ?? null) === current.inputs.timezone;
  const fold = patch.time_fold ?? (sameMoment ? current.inputs.birth_time_fold : undefined);
  const merged = PersonInput.safeParse({
    ...(fold ? { time_fold: fold } : {}),
    display_name: patch.display_name ?? current.row.display_name,
    relationship: patch.relationship ?? current.row.relationship,
    birth_date: patch.birth_date ?? current.inputs.birth_date,
    birth_time: time,
    birth_place: time === null && patch.birth_place === undefined ? null : placeIn,
  });
  if (!merged.success) throw new AppError("validation_failed", merged.error.issues[0]?.message ?? "Invalid person details");

  const inputs = inputsOf(merged.data);
  const sealed = await deps.crypto.seal(inputs, tx.userId, purposeFor(personId));
  const rows = await tx.vault((q) =>
    q.query<PersonRow>(
      `UPDATE vault.people SET display_name=$3, relationship=$4, inputs_sealed=$5::jsonb, version=version+1, updated_at=now()
       WHERE id=$1 AND user_id=$2 AND version=$6 RETURNING id, display_name, relationship, inputs_sealed, version, updated_at`,
      [personId, tx.userId, merged.data.display_name, merged.data.relationship, JSON.stringify(sealed), patch.base_version],
    ),
  );
  const row = rows[0];
  if (!row) throw new AppError("version_conflict", "This person was changed elsewhere", { server: toPerson(current) });
  await audit(tx, tx.userId, "person.updated", "person", personId);
  evictUserPeople(tx.userId);
  return toPerson({ row, inputs });
}

/** Removes a person and every dynamic derived from them. Allowed without consent: a user can always remove someone. */
export async function deletePerson(tx: UserTx, personId: string): Promise<void> {
  const removed = await tx.vault((q) => q.query<{ id: string }>("DELETE FROM vault.people WHERE id=$1 AND user_id=$2 RETURNING id", [personId, tx.userId]));
  if (removed.length === 0) throw notFound("Person");
  evictUserPeople(tx.userId);
  await audit(tx, tx.userId, "person.deleted", "person", personId);
}

/* ---------------------------------------------------------- dynamics */

/** Opaque consumer id of an engine factor: stable for the factor, and it does not reveal the factor id. */
export const consumerDynamicId = (engineId: string): string => `dy_${createHash("sha256").update(`people:${engineId}`).digest("hex").slice(0, 10)}`;

type Unavailable = Extract<PersonDynamicsResponse, { state: "timing_unavailable" }>["reason"];
type Built = { entry: PeopleEntry } | { reason: Unavailable };

/** Both natal profiles and their pair factors. Engine refusals become plain reasons; unknown faults propagate. */
async function computeDynamics(tx: UserTx, d: PeopleDeps, profile: string, person: LoadedPerson, userId: string): Promise<Built> {
  const own = await openBirthInputs(tx, d.crypto);
  if (!own) return { reason: "no_birth_profile" };
  try {
    await d.engine.ready();
    const mine = d.engine.prepare(profile as Parameters<TimingEngine["prepare"]>[0], toBirthInput(d.engine, own.inputs, own.precision));
    if (!mine.ok) return { reason: personalReason(engineErrorToFailure(mine.code)) };
    const theirs = d.engine.prepare(profile as Parameters<TimingEngine["prepare"]>[0], toBirthInput(d.engine, person.inputs, precisionOf(person.inputs)));
    if (!theirs.ok) return { reason: personalReason(engineErrorToFailure(theirs.code)) };
    const pair = d.engine.pair(mine.value, theirs.value);
    if (!pair.ok) return { reason: "calculation_failed" };
    const ranked = pairDynamicsFor(pair.value);
    if (ranked.length === 0) return { reason: "calculation_failed" };
    const dynamics: PeopleDynamicSeed[] = ranked.map((dy) => ({ id: consumerDynamicId(dy.id), kind: dy.kind, title: dy.title, body: dy.body }));
    return { entry: { userId, computedAt: d.now().getTime(), dynamics, catalogue: peopleCatalogue(ranked) } };
  } catch (e) {
    if (e instanceof PermanentFailure) return { reason: personalReason(e.failureCode) };
    if (e instanceof EngineUnavailableError) return { reason: "calculation_failed" };
    throw e;
  }
}

type DynamicsBody = Extract<PersonDynamicsResponse, { state: "ready" }>;

/** The response for a ready entry: the validated model copy when there is one, otherwise the catalogue text. */
function readyBody(entry: PeopleEntry, copy: PeopleCopy | undefined): DynamicsBody {
  if (copy === undefined) {
    return {
      state: "ready", copy: "catalogue", summary: entry.catalogue.summary,
      dynamics: entry.dynamics.map((d) => ({ id: d.id, title: d.title, body: d.body, kind: d.kind })),
      conversation_starters: [...entry.catalogue.starters],
    };
  }
  return {
    state: "ready", copy: "generated", summary: copy.summary,
    dynamics: entry.dynamics.map((d) => {
      const written = copy.dynamics.find((c) => c.id === d.id);
      if (written === undefined) throw new Error("validated people copy is missing a dynamic id (bug)");
      return { id: d.id, title: written.title, body: written.body, kind: d.kind };
    }),
    conversation_starters: [...copy.conversation_starters],
  };
}

/** Whether a model call may be made now: a gateway is configured and today's budget is not used (rule 18). */
async function copyAllowed(tx: UserTx, d: PeopleDeps): Promise<boolean> {
  if (d.gateway === undefined) return false;
  try {
    await d.governor.assertAllowed(tx);
    return true;
  } catch (e) {
    if (e instanceof AppError && e.code === "rate_limited") return false;
    throw e;
  }
}

/**
 * GET /v1/people/{id}/dynamics. Runs between short transactions: the calculation and the consent and readiness checks in the
 * first, the model call with no transaction held, and the usage record and the cached copy in the last.
 */
export async function getPersonDynamics(d: PeopleDeps, userId: string, personId: string): Promise<PersonDynamicsResponse> {
  const first = await d.db.withUser(userId, async (tx): Promise<{ done: PersonDynamicsResponse } | { entry: PeopleEntry; key: string; relationship: PersonRelationship }> => {
    if (!(await hasConsent(tx, "personal_timing"))) return { done: { state: "consent_required" } };
    const profile = await d.policy.resolve(tx, userId);
    if (profile === null) return { done: { state: "timing_unavailable", reason: "not_enabled" } };
    const own = (await tx.vault((q) => q.query<{ version: number }>("SELECT version FROM vault.birth_profiles WHERE user_id=$1", [userId])))[0];
    if (!own) return { done: { state: "timing_unavailable", reason: "no_birth_profile" } };
    const readiness = await readReadiness(tx, { policy: d.policy }, own.version);
    if (readiness.readiness === "preparing") return { done: { state: "timing_unavailable", reason: "preparing" } };
    if (readiness.readiness === "unavailable") return { done: { state: "timing_unavailable", reason: readiness.readiness_reason ?? "calculation_failed" } };

    const [person] = await readPeople(tx, d.crypto, personId);
    if (!person) throw notFound("Person");
    const key = peopleKey(userId, own.version, personId, person.row.version, profile);
    const cached = getPeopleEntry(key, d.now().getTime());
    if (cached !== undefined && (cached.copy !== undefined || !(await copyAllowed(tx, d)))) return { done: readyBody(cached, cached.copy) };

    let entry = cached;
    if (entry === undefined) {
      const built = await computeDynamics(tx, d, profile, person, userId);
      if ("reason" in built) return { done: { state: "timing_unavailable", reason: built.reason } };
      entry = built.entry;
      putPeopleEntry(key, entry);
    }
    if (entry.copy !== undefined || !(await copyAllowed(tx, d))) return { done: readyBody(entry, entry.copy) };
    return { entry, key, relationship: person.row.relationship };
  });
  if ("done" in first) return first.done;

  // Model call, with no transaction held. Seeds carry the opaque consumer ids only (never engine factor ids).
  const { entry, key, relationship } = first;
  const seeds: PeopleCopySeed[] = entry.dynamics.map((dy) => ({ id: dy.id, kind: dy.kind, title: dy.title, body: dy.body }));
  const ids = seeds.map((s) => s.id);
  const gateway = d.gateway as ModelGateway;
  let release: Release;
  try {
    release = await d.admission.acquire(userId, "people", d.budget);
  } catch (e) {
    if (isNotAdmitted(e)) return readyBody(entry, undefined); // the authored text, not stored
    throw e;
  }
  const gen = await expressCopy(
    peopleCopyPrompt({ relationship, summary: entry.catalogue.summary, dynamics: seeds }),
    peopleCopyOutput(ids),
    (copy) => validatePeopleCopy(copy, ids),
    { gateway, budget: d.budget, attribution: { feature: "people_dynamics", userScope: userScope(userId, d.pseudonymSalt), requestId: randomUUID() } },
  ).catch((e: unknown) => { release(); throw e; });
  if (gen.value === null && gen.codes.length > 0) d.onRejected?.([...gen.codes]);
  await d.db.withUser(userId, (tx) => recordUsage(tx, d, gen.usage, gen.provider, gen.modelId)).finally(release);
  const copy = gen.value === null ? undefined : (gen.value as PeopleCopy);
  if (copy !== undefined && isCachedPeopleEntry(key, entry)) entry.copy = copy;
  return readyBody(entry, copy);
}

async function recordUsage(tx: UserTx, d: PeopleDeps, usage: { inputTokens: number; outputTokens: number; costMicros?: number }, provider?: string, modelId?: string): Promise<void> {
  const units = usage.inputTokens + usage.outputTokens;
  if (units <= 0) return;
  await d.governor.record(tx, { feature: "people_dynamics", units, costMicros: usage.costMicros ?? null, provider: provider ?? "unknown", modelId: modelId ?? "unknown" });
}
