// Cancel switch of one run. "soft": stop scheduling new work and let the
// files in flight finish verifying. "hard" (second press, or app quit):
// destroy the streams in flight too.
export class CancelToken {
    private softRequested = false;
    private hardRequested = false;
    private readonly hardListeners = new Set<() => void>();

    get soft(): boolean { return this.softRequested || this.hardRequested; }
    get hard(): boolean { return this.hardRequested; }

    requestSoft(): void { this.softRequested = true; }

    requestHard(): void {
        this.hardRequested = true;
        for (const cb of [...this.hardListeners]) cb();
    }

    // Registers a callback for a hard cancel; returns the unregister function.
    onHard(cb: () => void): () => void {
        if (this.hardRequested) { cb(); return () => undefined; }
        this.hardListeners.add(cb);
        return () => { this.hardListeners.delete(cb); };
    }
}
