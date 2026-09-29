import { staleScope } from "./errors.ts";

export interface ScopeSnapshot {
  readonly assertCurrent: () => void;
}

export function createScope() {
  let generation = 0;
  return {
    invalidate() { generation++; },
    capture(additionalGuard?: () => void): ScopeSnapshot {
      const epoch = generation;
      return Object.freeze({
        assertCurrent() {
          if (epoch !== generation) throw staleScope();
          additionalGuard?.();
        },
      });
    },
  };
}
