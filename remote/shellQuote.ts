// The only two commands ever sent to the server, with every argument
// escaped: media paths contain spaces and quotes.

export const shellQuote = (s: string): string => {
    if (s.includes("\0")) throw new Error("shellQuote: NUL in argument");
    return `'${s.replace(/'/g, `'\\''`)}'`;
};

export const md5sumCommand = (p: string): string => `md5sum -- ${shellQuote(p)}`;

// First line of md5sum's output: "<32 hex>  <name>", prefixed by "\" when the
// name needed escaping.
export const parseMd5sum = (stdout: string): string | null => {
    const first = stdout.split("\n", 1)[0] ?? "";
    const m = /^\\?([0-9a-f]{32})[ \t]/.exec(first);
    return m ? m[1] : null;
};

export const psCommand = (pid: number): string => {
    if (!Number.isInteger(pid) || pid <= 0) throw new Error("psCommand: pid must be a positive integer");
    return `ps -p ${pid} -o pid=`;
};
