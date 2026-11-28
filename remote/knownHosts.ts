import crypto from "crypto";

// ~/.ssh/known_hosts parsing and the host-key decision, in the OpenSSH
// format (plain patterns with * ? and !negation, hashed |1| entries,
// @revoked and @cert-authority markers). Pure: the file is read elsewhere.

export interface KnownHostEntry {
    marker: "revoked" | "cert-authority" | null;
    hosts: string;
    keyType: string;
    key: Buffer;
}

export const parseKnownHosts = (text: string): KnownHostEntry[] => {
    const out: KnownHostEntry[] = [];
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.trim();
        if (line === "" || line.startsWith("#")) continue;
        const parts = line.split(/\s+/);
        let marker: KnownHostEntry["marker"] = null;
        if (parts[0] === "@revoked") marker = "revoked";
        else if (parts[0] === "@cert-authority") marker = "cert-authority";
        if (marker) parts.shift();
        if (parts.length < 3) continue;
        const key = Buffer.from(parts[2], "base64");
        if (key.length === 0) continue;
        out.push({ marker, hosts: parts[0], keyType: parts[1], key });
    }
    return out;
};

// How OpenSSH names a host in known_hosts: the bare name for port 22.
export const hostLabel = (host: string, port: number): string => (port === 22 ? host : `[${host}]:${port}`);

const globMatch = (pattern: string, text: string): boolean => {
    const re = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
    return new RegExp(`^${re}$`, "i").test(text);
};

const hashedMatches = (spec: string, label: string): boolean => {
    const [, version, salt, hash] = spec.split("|");
    if (version !== "1" || !salt || !hash) return false;
    const mine = crypto.createHmac("sha1", Buffer.from(salt, "base64")).update(label.toLowerCase()).digest();
    const theirs = Buffer.from(hash, "base64");
    return mine.length === theirs.length && crypto.timingSafeEqual(mine, theirs);
};

export const entryMatchesHost = (entry: KnownHostEntry, host: string, port: number): boolean => {
    const label = hostLabel(host, port);
    if (entry.hosts.startsWith("|")) return hashedMatches(entry.hosts, label);
    let positive = false;
    for (const pattern of entry.hosts.split(",")) {
        if (pattern.startsWith("!")) { if (globMatch(pattern.slice(1), label)) return false; continue; }
        if (globMatch(pattern, label)) positive = true;
    }
    return positive;
};

// The SSH wire string at the start of a key blob: "ssh-ed25519", "ssh-rsa"...
export const keyTypeOfBlob = (blob: Buffer): string | null => {
    if (blob.length < 4) return null;
    const len = blob.readUInt32BE(0);
    return len > 0 && 4 + len <= blob.length ? blob.subarray(4, 4 + len).toString("latin1") : null;
};

export type HostKeyStatus = "match" | "unknown" | "changed" | "revoked";
export interface HostKeyVerdict { status: HostKeyStatus; knownTypes: string[] }
export type HostVerdict = HostKeyVerdict;

export const checkHostKey = (entries: KnownHostEntry[], host: string, port: number, keyBlob: Buffer): HostKeyVerdict => {
    const mine = entries.filter(e => e.marker !== "cert-authority" && entryMatchesHost(e, host, port));
    const knownTypes = [...new Set(mine.filter(e => e.marker === null).map(e => e.keyType))];
    if (mine.some(e => e.marker === "revoked" && e.key.equals(keyBlob))) return { status: "revoked", knownTypes };
    const normal = mine.filter(e => e.marker === null);
    if (normal.length === 0) return { status: "unknown", knownTypes };
    const type = keyTypeOfBlob(keyBlob);
    const same = normal.some(e => e.keyType === type && e.key.equals(keyBlob));
    return { status: same ? "match" : "changed", knownTypes };
};

// The server host key algorithms to offer, so the server shows a key type we
// have on file (otherwise it may present another type and look "changed").
export const serverHostKeyAlgorithms = (knownTypes: string[]): string[] => {
    const out: string[] = [];
    for (const t of knownTypes) {
        const algs = t === "ssh-rsa" ? ["rsa-sha2-512", "rsa-sha2-256", "ssh-rsa"] : [t];
        for (const a of algs) if (!out.includes(a)) out.push(a);
    }
    return out;
};
