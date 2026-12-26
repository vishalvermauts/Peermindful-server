import { GatewayError, type ModelGateway, type ModelRequest, type ModelResponse } from "@peermindful/intelligence";

/**
 * DEVELOPMENT ONLY (config rejects it when NODE_ENV=production). Deterministic, schema-valid sample output so layouts can be
 * checked without a model key. The text says plainly that it is sample copy; it names no astrology term, uses no number
 * about the user, no streak, no greeting, no emoji and no arrow (rules 16 and 17). The only user words it repeats are a
 * short phrase from the user's own goal or note, because the card must quote one.
 */
export const DEV_FAKE_MODEL_ID = "dev-fake-1";

const CARD = {
  headline: "Sample text for checking the layout",
  teaserLead: "This is sample text for checking the layout, not a real note. Your own words about",
  teaserTail: "might be a fair place to begin, and a small first step could be enough for today.",
  story: [
    "This is sample text, shown only so you can check how the layout reads. It was not written from your notes and it is not a real reflection. The words from your own goal appear in the opening lines, and everything else here is placeholder copy meant to fill the space calmly.",
    "A second screen gives the layout some more room to breathe. In a real reading this would describe what keeps coming up in the things you wrote down. Here it only holds the place of that paragraph, so the spacing, line breaks and scrolling can be looked at properly.",
    "The third screen is where a real note might offer one gentle idea for the day, phrased as a suggestion and never as a certainty. This sample only shows where that idea would sit, and how a longer paragraph wraps on a narrow screen or a wide one.",
    "The last screen always ends with a single open question, so the sample does the same and nothing more. It exists to test how the closing line and its spacing look on a phone. What would you like to look at first when you read the real version of this text?",
  ],
  try: ["Sample first step", "Short walk", "Quiet break"],
  skip: ["Sample distraction", "Late scrolling", "Rushing"],
  areaLines: {
    work: "Sample line for work, shown only to test the layout.",
    people: "Sample line for people, shown only to test the layout.",
    home: "Sample line for home, shown only to test the layout.",
    energy: "Sample line for energy, shown only to test the layout.",
  },
} as const;

const REPLY = [
  "This is a sample reply from the development model, shown only so you can check how a reply looks on screen.",
  "What would you like to look at first?",
];

/** The sample quotes the member's message, so it passes the same voice check as a real reply and is shown as a sample. */
function sampleReply(user: string): { text: string; evidence: string[] }[] {
  const m = /<untrusted_user_data>([\s\S]*?)<\/untrusted_user_data>/.exec(user);
  const data = m ? (JSON.parse(m[1] as string) as { message?: unknown; message_key?: unknown }) : {};
  const [label, question] = REPLY.map((text) => ({ text, evidence: [] as string[] })) as [{ text: string; evidence: string[] }, { text: string; evidence: string[] }];
  if (typeof data.message !== "string" || typeof data.message_key !== "string") return [label, question];
  const said = data.message.replace(/["“”.!?]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  return [label, { text: `You wrote “${said}”.`, evidence: [data.message_key] }, question];
}

type UserRecord = { key?: unknown; goal?: unknown; next_step?: unknown; text?: unknown };

/** Reads the keyed user records out of the untrusted block of a prompt built by the intelligence package. */
function userRecords(user: string): UserRecord[] {
  const m = /<untrusted_user_data>([\s\S]*?)<\/untrusted_user_data>/.exec(user);
  if (!m) return [];
  try {
    const data = JSON.parse(m[1] as string) as { action?: UserRecord; observations?: UserRecord[] };
    return [...(data.action ? [data.action] : []), ...(Array.isArray(data.observations) ? data.observations : [])];
  } catch {
    return [];
  }
}

/** The area the day brief asks for, when the prompt has one (KI-081); the sample card must follow it like a real one. */
function briefArea(user: string): string {
  const m = /<context>([\s\S]*?)<\/context>/.exec(user);
  if (!m) return "work";
  try {
    const area = (JSON.parse(m[1] as string) as { day_brief?: { area?: unknown } }).day_brief?.area;
    return typeof area === "string" ? area : "work";
  } catch {
    return "work";
  }
}

/** A short run of words copied from the user's own text, with edge punctuation removed. */
function phraseFrom(text: string): string {
  return text.split(/\s+/).filter(Boolean).slice(0, 5).join(" ").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

function todayCard(request: ModelRequest<unknown>): unknown {
  const schema = request.output.jsonSchema as { properties?: { highlight_source?: { enum?: string[] } } };
  const keys = schema.properties?.highlight_source?.enum ?? [];
  const records = userRecords(request.user);
  for (const key of keys) {
    for (const record of records.filter((r) => r.key === key)) {
      const source = [record.goal, record.next_step, record.text].find((t): t is string => typeof t === "string" && phraseFrom(t).length > 0);
      if (source === undefined) continue;
      const phrase = phraseFrom(source);
      return {
        area: briefArea(request.user), headline: CARD.headline, teaser: `${CARD.teaserLead} ${phrase} ${CARD.teaserTail}`, highlight_phrase: phrase,
        highlight_source: key, story: [...CARD.story], try: [...CARD.try], skip: [...CARD.skip], area_lines: { ...CARD.areaLines },
      };
    }
  }
  throw new GatewayError("invalid_output", "dev_fake found no user text to quote");
}

/** Sample pattern: needs two records from different days; quotes are the first three words of each. Text says it is sample copy. */
function samplePatterns(user: string): unknown {
  const m = /<untrusted_user_data>([\s\S]*?)<\/untrusted_user_data>/.exec(user);
  let records: { key?: unknown; date?: unknown; text?: unknown }[] = [];
  try { records = (JSON.parse(m?.[1] ?? "{}") as { records?: typeof records }).records ?? []; } catch { /* no records */ }
  const usable = records.filter((r) => typeof r.key === "string" && typeof r.date === "string" && typeof r.text === "string" && phraseFrom(r.text).split(" ").length >= 2);
  const first = usable[0];
  const second = usable.find((r) => r.date !== first?.date);
  if (!first || !second) return { patterns: [] };
  const quote = (r: { text?: unknown }) => phraseFrom(String(r.text)).split(" ").slice(0, 3).join(" ");
  return {
    patterns: [{
      title: "Sample theme for checking the layout",
      summary: "This is sample text from the development model, shown only so you can check how an echo reads. It was not written from your notes and it may not describe anything real about you.",
      reading: "In a real reading this would offer one possible meaning, kept tentative, and it could be wrong. Here it only holds the place of that paragraph.",
      question: "What would you like to look at first in the real version?",
      evidence: [{ key: first.key, quote: quote(first) }, { key: second.key, quote: quote(second) }],
    }],
  };
}

export class DevFakeGateway implements ModelGateway {
  async generate<T>(request: ModelRequest<T>): Promise<ModelResponse<T>> {
    if (request.signal?.aborted) throw new GatewayError("aborted", "Request was aborted");
    let raw: unknown;
    switch (request.output.name) {
      case "peermindful_today_card":
        raw = todayCard(request);
        break;
      case "peermindful_patterns":
        raw = samplePatterns(request.user);
        break;
      case "peermindful_reply":
        raw = { sentences: sampleReply(request.user) };
        break;
      default:
        throw new GatewayError("unavailable", `dev_fake has no sample for the output spec "${request.output.name}"`);
    }
    const parsed = request.output.parse(raw);
    if (!parsed.ok) throw new GatewayError("invalid_output", `dev_fake sample rejected: ${parsed.error}`);
    return {
      output: parsed.value,
      usage: { inputTokens: Math.ceil((request.system.length + request.user.length) / 4), outputTokens: Math.ceil(JSON.stringify(raw).length / 4) },
      modelId: DEV_FAKE_MODEL_ID, provider: "dev_fake",
    };
  }
}
