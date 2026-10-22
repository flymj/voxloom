import { apiUrl, parseArguments, type GerritCredentials } from './protocol.ts';
export const HELP = 'Gerrit REST API\nUsage: gerrit api <endpoint> [--method GET|POST|PUT|DELETE] [--data JSON]\nEndpoints are relative to the connected instance (omit /a/). Method defaults to GET.\nExamples:\n  gerrit api "changes/?q=status:open"\n  gerrit api changes/42/detail\n  gerrit api changes/42/revisions/current/review --method POST --data \'{"message":"Reviewed"}\'\nCredentials are managed in VoxLoom accounts.\n';
export async function requestGerrit(credentials: GerritCredentials, argv: readonly string[], transport: (url: URL, init: RequestInit) => Promise<Response> = fetch): Promise<unknown> {
    const request = parseArguments(argv);
    if (!request) return HELP;
    const url = apiUrl(credentials.baseUrl, request.endpoint);
    const response = await transport(url, {
        method: request.method, redirect: 'error', signal: AbortSignal.timeout(60000),
        headers: { Authorization: `Basic ${Buffer.from(`${credentials.username}:${credentials.token}`).toString('base64')}`, Accept: 'application/json', ...(request.body === undefined ? {} : { 'Content-Type': 'application/json; charset=UTF-8' }) },
        ...(request.body === undefined ? {} : { body: request.body }),
    });
    if (!response.ok) { await response.body?.cancel(); throw Error(`gerrit_http_${response.status}`); }
    if (response.status === 204) return null;
    const reader = response.body?.getReader();
    if (!reader) return null;
    const chunks: Uint8Array[] = []; let length = 0;
    try {
        for (;;) {
            const {done, value} = await reader.read(); if (done) break;
            length += value.length;
            if (length > 4 * 1024 * 1024) throw Error('gerrit_response_too_large');
            chunks.push(value);
        }
    } finally { await reader.cancel(); }
    const text = Buffer.concat(chunks).toString('utf8').replace(/^\)\]\}'\r?\n/, '');
    if (!text) return null;
    if (response.headers.get('content-type')?.includes('application/json')) {
        try { return JSON.parse(text); } catch { throw Error('gerrit_response_invalid'); }
    }
    return text;
}
