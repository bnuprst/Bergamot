/**
 * RefreshCoordinator serializes asynchronous refresh operations so overlapping
 * triggers (e.g., local mutations + filesystem watcher events) never race or
 * overwrite newer state with stale responses.
 *
 * At most one refresh runs at a time, and any number of triggers arriving while
 * a refresh is in flight collapse into a single follow-up rerun.
 */
export class RefreshCoordinator {
  private readonly run: () => Promise<void>
  private inFlight: Promise<void> | null = null
  private pending = false

  constructor(run: () => Promise<void>) {
    this.run = run
  }

  request(): Promise<void> {
    if (this.inFlight) {
      this.pending = true
      return this.inFlight
    }
    const cycle = this.drain()
    this.inFlight = cycle
    return cycle
  }

  private async drain(): Promise<void> {
    try {
      do {
        this.pending = false
        await this.run()
      } while (this.pending)
    } finally {
      this.inFlight = null
    }
  }
}
