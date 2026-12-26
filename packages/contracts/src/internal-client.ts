import type { z } from "zod";
import { createTransport, type CallArgs, type ClientOptions, type TransportOp } from "./client.js";
import { internalOperations, type InternalOperationId } from "./internal.js";

export type InternalClientOptions = ClientOptions;
type Ops = typeof internalOperations;
type In<T> = T extends z.ZodType ? z.input<T> : never;
type Out<T> = T extends z.ZodType ? z.output<T> : never;
type InternalArgs<K extends InternalOperationId> = (Ops[K] extends { query: z.ZodType } ? { query: In<Ops[K]["query"]> } : unknown) &
  (Ops[K] extends { body: z.ZodType } ? { body: In<Ops[K]["body"]> } : unknown) & { idempotencyKey?: string };

/**
 * Typed client for the Engine Lab. Ships in the `/internal` entry only. A consumer account gets 404 for every call:
 * the server does not reveal that the surface exists.
 */
export function createInternalClient(opts: InternalClientOptions) {
  const send = createTransport(opts);
  async function call<K extends InternalOperationId>(id: K, args?: InternalArgs<K>): Promise<Out<Ops[K]["response"]>> {
    return (await send(internalOperations[id] as TransportOp, (args ?? {}) as CallArgs)) as Out<Ops[K]["response"]>;
  }
  return { call };
}
