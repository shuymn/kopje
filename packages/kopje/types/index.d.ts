// Public entrypoint types of the kopje package: the Worker handlers and the CoreStore & UserStream Durable Objects.

export interface KopjeWorker {
  fetch(request: Request, env: unknown, ctx: unknown): Response | Promise<Response>;
  queue(batch: unknown, env: unknown): Promise<void>;
  scheduled(controller: unknown, env: unknown, ctx: unknown): void;
}

declare const worker: KopjeWorker;
export default worker;

// The SQLite-backed Durable Object holding relational state. Bind as STORE with a `new_sqlite_classes` migration.
// oxlint-disable-next-line typescript/no-extraneous-class -- runtime Durable Object binding class
export declare class CoreStore {
  constructor(ctx: unknown, env: unknown);
}

// The per-account stateless WebSocket Hibernation Durable Object. Bind as USER_STREAM.
// oxlint-disable-next-line typescript/no-extraneous-class -- runtime Durable Object binding class
export declare class UserStream {
  constructor(ctx: unknown, env: unknown);
}
