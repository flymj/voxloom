import type { PersonalExternalIdentity, PersonalHealthResult } from '../accounts/personal-tools/model.ts';
import type { PersonalProcessOutcome } from '../accounts/personal-tools/process-host.ts';
import type { PluginId } from './model.ts';
export type PluginAuthPrompt = {
    kind: 'credential_input';
    label: string;
    description: string;
    expiresAt: number;
} | {
    kind: 'browser_authorization';
    authorizationUrl: string;
    acceptsCallback: boolean;
    expiresAt: number;
} | {
    kind: 'device_code';
    verificationUrl: string;
    userCode: string;
    verificationUriComplete?: string;
    expiresAt: number;
};
export type PluginAuthStep = PluginAuthPrompt & {
    id: string;
    revision: number;
};
export interface PluginAuthSessionView {
    sessionId: string;
    pluginId: PluginId;
    status: 'starting' | 'awaiting_user' | 'verifying' | 'connected' | 'failed' | 'cancelled' | 'expired';
    expiresAt: number;
    errorCode: string | null;
    step: PluginAuthStep | null;
}
/** Trusted, bounded synchronous code, never an in-process JavaScript sandbox. */
export type PluginAuthInputValidator = (value: string) => void;
export interface PluginAuthContext {
    signal: AbortSignal;
    deadline: number;
    config: Record<string, string | boolean>;
    credentialGeneration: number;
    run(argv: readonly string[], onOutput?: (stream: 'stdout' | 'stderr', chunk: string) => void): Promise<PersonalProcessOutcome>;
    publishStep(prompt: PluginAuthPrompt): PluginAuthStep;
    consumeInput(stepId: string, revision: number, validate?: PluginAuthInputValidator): Promise<string>;
    credentials: {
        readText(relativePath: string): Promise<string | null>;
        writeText(relativePath: string, text: string): Promise<void>;
        mkdir(relativePath: string): Promise<void>;
    };
}
export interface PluginAuthAdapter {
    login(ctx: PluginAuthContext): Promise<PersonalExternalIdentity & { organizationName?: string }>;
    check(ctx: PluginAuthContext): Promise<PersonalHealthResult>;
    disconnect(ctx: PluginAuthContext): Promise<{
        providerRevoked: boolean;
    }>;
}
