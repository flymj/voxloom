export const LLM_PROXY_ENVIRONMENT = Object.freeze({
  url: "VOXLOOM_LLM_PROXY_URL",
  token: "VOXLOOM_LLM_PROXY_TOKEN",
} as const);

/** The executor link and relay accept only an HTTP loopback origin with an explicit port. */
export const LOOPBACK_ORIGIN = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):[1-9][0-9]{0,4}$/u;
