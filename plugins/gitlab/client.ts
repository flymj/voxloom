import { apiUrl, parseArguments, type GitLabCredentials } from './protocol.ts';
export const HELP = 'GitLab REST API\nUsage: gitlab api <endpoint> [--method GET|HEAD|POST|PUT|PATCH|DELETE] [--data JSON]\nEndpoints are relative to the connected instance API v4. Method defaults to GET. Pagination is returned with the response. Credentials are managed in VoxLoom accounts.\n';
export async function requestGitLab(credentials: GitLabCredentials, argv: readonly string[], transport: (url: URL, init: RequestInit) => Promise<Response> = fetch): Promise<unknown> {
    const request = parseArguments(argv);
    if (!request) return HELP;
    const url = apiUrl(credentials.baseUrl, request.endpoint);
    const writing = !['GET', 'HEAD'].includes(request.method);
    let response: Response;
    try {
        response = await transport(url, { method: request.method, redirect: 'error', signal: AbortSignal.timeout(60000),
            headers: { 'PRIVATE-TOKEN': credentials.token, Accept: 'application/json', ...(request.body === undefined ? {} : { 'Content-Type': 'application/json' }) },
            ...(request.body === undefined ? {} : { body: request.body }) });
    } catch { throw Error(writing ? 'gitlab_write_outcome_unknown' : 'gitlab_request_failed'); }
    if (!response.ok) { await response.body?.cancel().catch(() => {}); throw Error(writing && (response.status === 408 || response.status >= 500) ? 'gitlab_write_outcome_unknown' : `gitlab_http_${response.status}`); }
    const pagination: Record<string, string> = {};
    for (const [header, key] of [['x-next-page', 'nextPage'], ['link', 'link']] as const) {
        const value = response.headers.get(header); if (value && value.length <= 8192) pagination[key] = value;
    }
    let data: unknown = null;
    try {
        const reader = response.body?.getReader();
        if (reader) {
            const chunks: Uint8Array[] = []; let length = 0;
            try { for (;;) { const {done, value} = await reader.read(); if (done) break; length += value.length; if (length > 4 * 1024 * 1024) throw Error('gitlab_response_too_large'); chunks.push(value); } }
            finally { await reader.cancel().catch(() => {}); }
            const text = Buffer.concat(chunks).toString('utf8');
            if (text) {
                if (response.headers.get('content-type')?.includes('application/json')) {
                    try { data = JSON.parse(text); } catch { throw Error('gitlab_response_invalid'); }
                } else data = text;
            }
        }
    } catch (error) {
        if (writing) throw Error('gitlab_write_outcome_unknown');
        if (error instanceof Error && /^gitlab_response_/.test(error.message)) throw error;
        throw Error('gitlab_request_failed');
    }
    const result = { data, pagination };
    // The command host caps stdout at 900,000 bytes; JSON escaping can expand the body.
    if (Buffer.byteLength(JSON.stringify(result)) > 850_000) throw Error(writing ? 'gitlab_write_outcome_unknown' : 'gitlab_response_too_large');
    return result;
}
