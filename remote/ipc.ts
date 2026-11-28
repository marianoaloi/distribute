import type { BrowserWindow, OpenDialogOptions, OpenDialogReturnValue } from "electron";
import type { RemotePlanResult, RemoteError, RemoteProgress, RemoteState, RemoteSummary } from "../types/remote";
import { toRemoteError } from "./errors";
import { buildPlan } from "./planner";
import type { PlannerDeps } from "./planner";
import type { InternalPlan } from "./plan";
import type { Runner } from "./runner";
import type { SessionFactory } from "./sshSession";
import { validateRequest } from "./validate";

// The IPC surface of the Remote Duplication Resolver. The repo pattern is
// request via `send`, answer via an event, so there is no invoke here. The
// renderer never sends a server path: a run takes only the planId of the
// plan this module is holding.

export interface WindowLike { webContents: { send(channel: string, payload?: unknown): void } }

export interface RemoteIpcDeps {
    ipcMain: { on(channel: string, listener: (event: unknown, payload?: unknown) => void): unknown };
    dialog: { showOpenDialog(win: BrowserWindow, options: OpenDialogOptions): Promise<OpenDialogReturnValue> };
    shell: { openPath(p: string): Promise<string> };
    getWindow: () => WindowLike | null;
    isBusy: () => boolean; // another long operation (the pipeline) is running
    onStateChange: () => void; // rebuild the menu
    connect: SessionFactory;
    runner: Runner;
    plannerDeps: PlannerDeps;
}

export interface RemoteIpcHandle {
    isRunning(): boolean;
    cancelForQuit(): void;
}

const BUSY_MESSAGE = "A remote transfer is running";

const failedSummary = (error: RemoteError, destFolder: string): RemoteSummary => ({
    runId: "", outcome: "failed", error, destFolder, groups: 0, filesVerified: 0, bytesVerified: 0, mediaRowsImported: 0,
    cacheFilesCopied: 0, cacheDeleted: 0, serverDeleted: 0, serverKept: 0, skipped: [], skippedTotal: 0, notes: ["Nothing was deleted on the server."],
    warnings: [], durationMs: 0,
});

export const registerRemoteIpc = (deps: RemoteIpcDeps): RemoteIpcHandle => {
    const { runner } = deps;
    let stored: InternalPlan | null = null;
    let planning = false;
    let lastSummary: RemoteSummary | null = null;
    let lastProgress: RemoteProgress | null = null;
    const send = (channel: string, payload?: unknown): void => { deps.getWindow()?.webContents.send(channel, payload); };
    const busy = (): boolean => deps.isBusy() || runner.isRunning() || planning;

    const chooseFolder = async (): Promise<void> => {
        const win = deps.getWindow();
        const result = await deps.dialog.showOpenDialog(win as unknown as BrowserWindow, {
            title: "Destination folder for the remote files", properties: ["openDirectory", "createDirectory"],
        });
        send("remoteFolderChosen", { path: result.canceled || result.filePaths.length === 0 ? null : result.filePaths[0] });
    };

    const plan = async (raw: unknown): Promise<void> => {
        const reply = (r: RemotePlanResult): void => send("remotePlanResult", r);
        if (busy()) return reply({ ok: false, error: { code: "busy", message: BUSY_MESSAGE } });
        const v = validateRequest(raw);
        if (!v.ok) return reply({ ok: false, error: v.error });
        planning = true;
        stored = null;
        deps.onStateChange();
        let session: Awaited<ReturnType<SessionFactory>> | null = null;
        try {
            session = await deps.connect(v.value);
            const built = await buildPlan(session, v.value, deps.plannerDeps);
            stored = built.internal;
            reply({ ok: true, plan: built.plan });
        } catch (e) {
            reply({ ok: false, error: toRemoteError(e) });
        } finally {
            session?.close();
            planning = false;
            deps.onStateChange();
        }
    };

    const finish = (summary: RemoteSummary): void => {
        lastSummary = summary;
        lastProgress = null;
        send("remoteFinished", summary);
        deps.onStateChange();
    };

    const run = async (raw: unknown): Promise<void> => {
        const req = (raw ?? {}) as { planId?: unknown; confirmDelete?: unknown };
        const held = stored;
        const dest = held?.request.destFolder ?? "";
        if (busy()) return send("remoteFinished", failedSummary({ code: "busy", message: BUSY_MESSAGE }, dest));
        if (req.confirmDelete !== true) {
            return send("remoteFinished", failedSummary({ code: "invalid-request", message: "The deletion of the originals was not confirmed" }, dest));
        }
        if (!held || typeof req.planId !== "string" || held.plan.planId !== req.planId) {
            return send("remoteFinished", failedSummary({ code: "invalid-request", message: "The plan is no longer valid: send the request again" }, dest));
        }
        stored = null;
        lastSummary = null;
        try {
            // The runner emits progress events and, last, the summary.
            let finished = false;
            const running = runner.run(held, (e) => {
                if ("outcome" in e) { finished = true; finish(e); } else { lastProgress = e; send("remoteProgress", e); }
            });
            deps.onStateChange();
            const summary = await running;
            if (!finished) finish(summary);
        } catch (e) {
            finish(failedSummary(toRemoteError(e), dest));
        }
    };

    const state = (): RemoteState => ({ running: runner.isRunning(), progress: runner.progress() ?? lastProgress, summary: lastSummary });

    const showInFolder = (p: unknown): void => {
        if (typeof p !== "string" || !lastSummary || p !== lastSummary.destFolder) return;
        void deps.shell.openPath(p);
    };

    const on = (channel: string, handler: (payload?: unknown) => unknown): void => {
        deps.ipcMain.on(channel, (_event, payload) => { void Promise.resolve(handler(payload)).catch((e) => console.error(`${channel} failed`, e)); });
    };
    on("remoteChooseFolder", chooseFolder);
    on("remotePlan", plan);
    on("remoteRun", run);
    on("remoteCancel", () => { stored = null; runner.cancel(); });
    on("remoteStatus", () => send("remoteState", state()));
    on("remoteShowInFolder", showInFolder);

    return { isRunning: () => runner.isRunning() || planning, cancelForQuit: () => runner.cancel(true) };
};
