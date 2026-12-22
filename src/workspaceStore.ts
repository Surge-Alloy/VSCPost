/** Narrow adapter for versioned workspace metadata. */
export interface WorkspaceIndex {
  get(key: string): unknown;
  update(key: string, value: unknown): PromiseLike<void>;
}

/** Serializes writes, allowing later operations to proceed after a failed write. */
export class WriteQueue {
  private pending = Promise.resolve();

  /** Schedules one complete read-modify-write operation. */
  run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation);
    this.pending = result.then(() => {}, () => {});
    return result;
  }
}
