import { createHash } from "node:crypto";
import { PollyClient, SynthesizeSpeechCommand } from "@aws-sdk/client-polly";

/**
 * Read-aloud voice (DEC-086): Amazon Polly. Only text the server itself wrote (a listen script segment) reaches it; a
 * client cannot send its own text. Audio is kept in memory only, never on disk, because a daily page is personal.
 */
export interface Synthesizer {
  readonly voice: string;
  synthesize(text: string): Promise<Uint8Array>;
}

export function createPollySynthesizer(o: { region: string; voice: string; engine: "neural" | "generative"; client?: Pick<PollyClient, "send"> }): Synthesizer {
  const client = o.client ?? new PollyClient({ region: o.region, maxAttempts: 2 });
  return {
    voice: o.voice,
    async synthesize(text) {
      const out = await client.send(new SynthesizeSpeechCommand({ Text: text, TextType: "text", OutputFormat: "mp3", SampleRate: "24000", VoiceId: o.voice as never, Engine: o.engine }), { abortSignal: AbortSignal.timeout(8000) });
      if (!out.AudioStream) throw new Error("no audio returned");
      return out.AudioStream.transformToByteArray();
    },
  };
}

/** Repeats cost nothing, and one account cannot spend more than `dailyChars` of synthesis in a UTC day. */
export class SpeechService {
  private readonly cache = new Map<string, Uint8Array>();
  private readonly used = new Map<string, number>();
  private day = "";

  constructor(private readonly synth: Synthesizer, private readonly o: { dailyChars: number; maxCached?: number; now: () => Date }) {}

  get voice(): string {
    return this.synth.voice;
  }

  /** Audio for one segment, or `null` when the account has used its allowance for today. */
  async audio(userId: string, text: string): Promise<Uint8Array | null> {
    const key = createHash("sha256").update(`${this.synth.voice}\n${text}`).digest("hex");
    const hit = this.cache.get(key);
    if (hit) return hit;
    const today = this.o.now().toISOString().slice(0, 10);
    if (today !== this.day) {
      this.day = today;
      this.used.clear();
    }
    const spent = this.used.get(userId) ?? 0;
    if (spent + text.length > this.o.dailyChars) return null;
    // Counted before the call, so parallel requests cannot all pass the check.
    this.used.set(userId, spent + text.length);
    const bytes = await this.synth.synthesize(text);
    this.cache.set(key, bytes);
    if (this.cache.size > (this.o.maxCached ?? 300)) this.cache.delete(this.cache.keys().next().value as string);
    return bytes;
  }
}
