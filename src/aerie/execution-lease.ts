export class AerieExecutionLease {
  readonly #tails = new Map<string, Promise<void>>();

  async run<T>(identity: string, operation: () => Promise<T>): Promise<T> {
    if (identity.trim() === "") throw new Error("Aerie data identity must not be empty");

    const previous = this.#tails.get(identity) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.catch(() => {}).then(() => current);
    this.#tails.set(identity, tail);

    await previous.catch(() => {});
    try {
      return await operation();
    } finally {
      release();
      if (this.#tails.get(identity) === tail) {
        await tail;
        if (this.#tails.get(identity) === tail) this.#tails.delete(identity);
      }
    }
  }
}
