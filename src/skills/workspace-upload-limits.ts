export const SKILL_UPLOAD_MAX_BYTES = 32 * 1024 * 1024;
export const SKILL_UPLOAD_MAX_FILES = 256;
export const SKILL_UPLOAD_MAX_BASE64 = 4 * Math.ceil(SKILL_UPLOAD_MAX_BYTES / 3);
// Allow for per-file padding, escaped paths and the JSON envelope.
export const HOST_SKILLS_BODY_LIMIT = SKILL_UPLOAD_MAX_BASE64 + 2 * 1024 * 1024;
