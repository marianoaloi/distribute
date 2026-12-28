import fs from "fs";
import path from "path";
import type { BrowserWindow, OpenDialogOptions, OpenDialogReturnValue } from "electron";
import type {
    RemoteConnection, RemotePlan, RemotePlanResult, RemoteError, RemoteProgress, RemoteState, RemoteSummary,
} from "../types/remote";
import { toRemoteError } from "./errors";
import { buildFetchPlan, readServerDbInfo } from "./fetchPlanner";
import type { FetchPlannerDeps } from "./fetchPlanner";
import { buildPlan } from "./planner";
import type { InternalPlan } from "./plan";
import type { Runner } from "./runner";
import type { RemoteSession, SessionFactory } from "./sshSession";
import { validateFetchRequest, validateRequest, validDbPath } from "./validate";

// The IPC surface of the Remote menu. The repo pattern is request via `send`,
// answer via an event, so there is no invoke here. A run takes only the planId
// of the plan this module is holding: the server paths it may touch come from
// the plan, never from the run message.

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
    plannerDeps: FetchPlannerDeps;
}

export interface RemoteIpcHandle {
    isRunning(): boolean;
    cancelForQuit(): void;
}

const BUSY_MESSAGE = "A remote transfer is running";

const failedSummary = (error: RemoteError, held: InternalPlan | null): RemoteSummary => ({
    runId: "", source: held?.plan.source ?? "algorithm", outcome: "failed", error, destFolder: held?.request.destFolder ?? "", groups: 0, filesVerified: 0, bytesVerified: 0, mediaRowsImported: 0,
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

    const sendDbInfo = async (file: string): Promise<void> => send("remoteDbInfo", await readServerDbInfo(deps.plannerDeps, file));

    // Opens where the resolver saves its copies: <destination>/tmp/hashIndex.
    const chooseDb = async (raw: unknown): Promise<void> => {
        const { destFolder } = (raw ?? {}) as { destFolder?: unknown };
        const saved = validDbPath(destFolder) !== null ? path.join(destFolder as string, "tmp", "hashIndex") : null;
        const options: OpenDialogOptions = {
            title: "Saved copy of the server database", properties: ["openFile"],
            filters: [{ name: "Server database", extensions: ["db"] }, { name: "All files", extensions: ["*"] }],
        };
        if (saved !== null && fs.existsSync(saved)) options.defaultPath = saved;
        const result = await deps.dialog.showOpenDialog(deps.getWindow() as unknown as BrowserWindow, options);
        if (!result.canceled && result.filePaths.length > 0) await sendDbInfo(result.filePaths[0]);
    };

    const readDb = async (raw: unknown): Promise<void> => {
        const file = validDbPath((raw as { path?: unknown } | null)?.path);
        if (file !== null) await sendDbInfo(file);
    };

    // One plan at a time, whatever it was built from.
    const makePlan = async <T extends RemoteConnection>(
        v: { ok: true; value: T } | { ok: false; error: RemoteError },
        build: (session: RemoteSession, req: T) => Promise<{ plan: RemotePlan; internal: InternalPlan }>,
    ): Promise<void> => {
        const reply = (r: RemotePlanResult): void => send("remotePlanResult", r);
        if (busy()) return reply({ ok: false, error: { code: "busy", message: BUSY_MESSAGE } });
        if (!v.ok) return reply({ ok: false, error: v.error });
        planning = true;
        stored = null;
        deps.onStateChange();
        let session: RemoteSession | null = null;
        try {
            session = await deps.connect(v.value);
            const built = await build(session, v.value);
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
        if (busy()) return send("remoteFinished", failedSummary({ code: "busy", message: BUSY_MESSAGE }, held));
        const copyOnly = held !== null && held.plan.source !== "algorithm";
        if (!copyOnly && req.confirmDelete !== true) {
            return send("remoteFinished", failedSummary({ code: "invalid-request", message: "The deletion of the originals was not confirmed" }, held));
        }
        if (!held || typeof req.planId !== "string" || held.plan.planId !== req.planId) {
            return send("remoteFinished", failedSummary({ code: "invalid-request", message: "The plan is no longer valid: send the request again" }, held));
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
            finish(failedSummary(toRemoteError(e), held));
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
    on("remoteChooseDb", chooseDb);
    on("remoteReadDb", readDb);
    on("remotePlan", (raw) => makePlan(validateRequest(raw), (session, req) => buildPlan(session, req, deps.plannerDeps)));
    on("remoteFetchPlan", (raw) => makePlan(validateFetchRequest(raw), (session, req) => buildFetchPlan(session, req, deps.plannerDeps)));
    on("remoteRun", run);
    on("remoteCancel", () => { stored = null; runner.cancel(); });
    on("remoteStatus", () => send("remoteState", state()));
    on("remoteShowInFolder", showInFolder);

    return { isRunning: () => runner.isRunning() || planning, cancelForQuit: () => runner.cancel(true) };
};
