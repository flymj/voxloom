import { readFileSync } from 'node:fs';
import { HELP, requestGitLab } from '../client.ts';
import { parseArguments, parseCredentials } from '../protocol.ts';
try {
    const argv = process.argv.slice(2);
    if (!parseArguments(argv)) process.stdout.write(HELP);
    else {
        const path = process.env.GITLAB_CREDENTIAL_FILE;
        if (!path) throw Error('gitlab_credentials_missing');
        const credentials = parseCredentials(readFileSync(path, 'utf8'));
        console.log(JSON.stringify(await requestGitLab(credentials, argv)));
    }
} catch (error) {
    const code = error instanceof Error && /^gitlab_[a-z0-9_]+$/.test(error.message) ? error.message : 'gitlab_request_failed';
    console.error(code); process.exitCode = 1;
}
