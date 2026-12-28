import type { RemoteError, RemoteErrorCode } from "../types/remote";
import { RemoteFailure } from "./errors";
import type { HostKeyVerdict } from "./knownHosts";

// Turns what ssh2 / the socket throw into the errors the screen shows.
// Pure. The messages name only what the user typed (user, host, port).

export interface SshErrorContext { host: string; port: number; username: string; keyPath?: string }

const NETWORK_CODES = ["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "ENOTFOUND", "EAI_AGAIN", "ECONNRESET"];
const SFTP_PERMISSION_DENIED = 3;

const fail = (code: RemoteErrorCode, message: string): RemoteError => ({ code, message });

export const mapSshError = (err: unknown, verdict: HostKeyVerdict | null, ctx: SshErrorContext): RemoteError => {
    if (err instanceof RemoteFailure) return err.toError();
    const where = `${ctx.host}:${ctx.port}`;
    // The host key verdict explains a failed handshake better than ssh2's generic text.
    if (verdict?.status === "unknown") {
        return fail("host-unknown",
            `${ctx.host} is not in known_hosts. Run "ssh ${ctx.username}@${ctx.host}" once to trust it, then retry (use the same host name or IP you typed there).`);
    }
    if (verdict?.status === "changed" || verdict?.status === "revoked") {
        return fail("host-changed",
            `HOST KEY CHANGED for ${ctx.host} - refusing to connect (possible man-in-the-middle). Remove the old line from known_hosts only if you know the server was reinstalled.`);
    }
    const e = err as { code?: string | number; message?: string } | null;
    const message = e?.message ?? String(err);
    if (typeof e?.code === "string" && NETWORK_CODES.includes(e.code)) return fail("network", `Cannot reach ${where}`);
    if (e?.code === "ETIMEDOUT" || /timed out/i.test(message)) return fail("timeout", `Timed out talking to ${where}`);
    if (/all configured authentication methods failed/i.test(message)) {
        const keys = ctx.keyPath ? `key ${ctx.keyPath}` : "the available key or agent";
        return fail("auth-failed", `${keys} not accepted for ${ctx.username}@${ctx.host}`);
    }
    if (e?.code === SFTP_PERMISSION_DENIED) return fail("permission", "Permission denied on the server");
    if (/channel open failure|subsystem|sftp/i.test(message) && !/no such file/i.test(message)) {
        return fail("sftp-unavailable", `The server did not provide SFTP (${message})`);
    }
    return fail("internal", message);
};
