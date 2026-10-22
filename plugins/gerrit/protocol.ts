export interface GerritConnection { baseUrl: string; username: string }
export interface GerritCredentials extends GerritConnection { token: string }
export function parseConnection(config: Readonly<Record<string, unknown>>): GerritConnection {
    const { baseUrl, username } = config;
    if (typeof baseUrl !== 'string' || !baseUrl || /[\\\s\x00-\x1f\x7f]/.test(baseUrl)
        || typeof username !== 'string' || !username || username.length > 256 || /[:\s\x00-\x1f\x7f]/.test(username))
        throw Error('gerrit_config_invalid');
    let url: URL;
    try { url = new URL(baseUrl); } catch { throw Error('gerrit_config_invalid'); }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)
        throw Error('gerrit_config_invalid');
    url.pathname = url.pathname.replace(/\/+$/, '') + '/';
    return { baseUrl: url.href, username };
}
export function validateToken(value: string): void {
    if (!value || value.length > 4096 || /[^\x21-\x7e]/.test(value)) throw Error('gerrit_token_invalid');
}
export function parseCredentials(text: string): GerritCredentials {
    let value;
    try { value = JSON.parse(text); } catch { throw Error('gerrit_credentials_invalid'); }
    if (!value || typeof value.token !== 'string') throw Error('gerrit_credentials_invalid');
    validateToken(value.token);
    return { ...parseConnection(value), token: value.token };
}
export function apiUrl(baseUrl: string, endpoint: string): URL {
    if (!endpoint || endpoint.length > 8192 || /^[a-z][a-z0-9+.-]*:/i.test(endpoint) || endpoint.startsWith('//') || /[\\#\s\x00-\x1f\x7f]/.test(endpoint))
        throw Error('gerrit_endpoint_invalid');
    const path = endpoint.replace(/^\//, '');
    let decoded = path.split('?', 1)[0]!;
    try {
        for (let i = 0; i < 4; i++) {
            if (decoded.split('/').some(part => part === '.' || part === '..') || /[\\\x00-\x1f\x7f]/.test(decoded)) throw Error();
            // Validate the caller's encoding once. Later passes inspect nested
            // escapes without treating a legitimate decoded '%' as malformed.
            const next = i === 0 ? decodeURIComponent(decoded)
                : decoded.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
            if (next === decoded) break;
            decoded = next;
            if (i === 3) throw Error();
        }
    } catch { throw Error('gerrit_endpoint_invalid'); }
    const root = new URL('a/', baseUrl), url = new URL(path, root);
    if (url.origin !== root.origin || !url.pathname.startsWith(root.pathname) || url.username || url.password)
        throw Error('gerrit_endpoint_invalid');
    for (const key of url.searchParams.keys())
        if (['access_token', '$m', '$ct'].includes(key)) throw Error('gerrit_endpoint_invalid');
    return url;
}
export interface GerritRequest { endpoint: string; method: string; body?: string }
export function parseArguments(argv: readonly string[]): GerritRequest | null {
    if (argv.length === 0 || (argv.length === 1 && ['--help', 'help'].includes(argv[0]!))) return null;
    if (argv[0] !== 'api' || !argv[1]) throw Error('gerrit_arguments_invalid');
    const result: GerritRequest = { endpoint: argv[1], method: 'GET' };
    const seen = new Set<string>();
    for (let i = 2; i < argv.length; i += 2) {
        const key = argv[i]!, value = argv[i + 1];
        if (seen.has(key) || value === undefined || !['--method', '--data'].includes(key)) throw Error('gerrit_arguments_invalid');
        seen.add(key);
        if (key === '--method') {
            if (!['GET', 'POST', 'PUT', 'DELETE'].includes(value)) throw Error('gerrit_arguments_invalid');
            result.method = value;
        } else {
            try { JSON.parse(value); } catch { throw Error('gerrit_json_invalid'); }
            result.body = value;
        }
    }
    if (result.body !== undefined && result.method === 'GET') throw Error('gerrit_arguments_invalid');
    return result;
}
