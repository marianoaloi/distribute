import type { RemoteError, RemoteErrorCode, RemoteSkipReason } from "../types/remote";

// The exception every remote module throws: carries the code the renderer
// shows, so callers never string-match on messages.
export class RemoteFailure extends Error {
    readonly code: RemoteErrorCode;

    constructor(code: RemoteErrorCode, message: string) {
        super(message);
        this.name = "RemoteFailure";
        this.code = code;
    }

    toError(): RemoteError {
        return { code: this.code, message: this.message };
    }
}

// A failure of ONE file: the run goes on, the summary lists the reason.
export class RemoteSkipError extends Error {
    readonly reason: RemoteSkipReason;

    constructor(reason: RemoteSkipReason, message: string) {
        super(message);
        this.name = "RemoteSkipError";
        this.reason = reason;
    }
}

// Any thrown value as a RemoteError (an unknown one becomes "internal").
export const toRemoteError = (error: unknown): RemoteError => {
    if (error instanceof RemoteFailure) return error.toError();
    return { code: "internal", message: error instanceof Error ? error.message : String(error) };
};
