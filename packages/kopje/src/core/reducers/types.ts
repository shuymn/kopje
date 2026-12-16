// Pure ActivityPub state-transition reducer contracts.
// Modules in src/core/reducers/** are strictly pure functions (no SQL, no HTTP, no Cloudflare runtime imports).

export type ReducerStep<State, Effect> = {
  readonly next: State;
  readonly changed: boolean;
  readonly effects: readonly Effect[];
};

export function unchanged<State, Effect = never>(state: State): ReducerStep<State, Effect> {
  return { next: state, changed: false, effects: [] };
}

export function transitioned<State, Effect = never>(
  next: State,
  effects: readonly Effect[] = [],
): ReducerStep<State, Effect> {
  return { next, changed: true, effects };
}
