// Built as a self-contained JavaScript asset, executed by the declared runtime slot.
export {};
declare const ECHO_WORK_FIXTURE_VERSION: '1.0.0' | '2.0.0';
const [command, ...args] = process.argv.slice(2);
if (command === 'whoami' && args.length === 0) {
    const identity = JSON.parse(process.env.ECHO_WORK_IDENTITY ?? 'null');
    if (!identity || typeof identity.subjectId !== 'string' || typeof identity.displayName !== 'string')
        throw Error('echo_work_identity_required');
    // Output only public identity fields, never arbitrary environment or credential files.
    console.log(JSON.stringify({ subjectId: identity.subjectId, displayName: identity.displayName, organizationId: identity.organizationId ?? null }));
} else if (command === 'echo') {
    console.log(args.join(' '));
} else if (ECHO_WORK_FIXTURE_VERSION === '2.0.0' && command === 'summarize' && args.length === 0) {
    console.log('summary: fixture');
} else {
    console.error('echo_work_command_unavailable');
    process.exitCode = 2;
}
