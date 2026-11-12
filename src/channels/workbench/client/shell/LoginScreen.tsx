import { useEffect, useRef, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { useModalDialog } from "@/hooks/use-modal-dialog";
import { cn } from "@/lib/cn";
import { t, type LocaleKey } from "@/lib/i18n";
import { enterIsComposing } from "../composer/ime-guard.ts";
import { reportError, setAuthScreen, submitLogin } from "../state/actions.ts";
import { useStore } from "../state/StoreProvider.tsx";

const FIELD =
  "w-full min-w-0 rounded-lg border border-hairline/60 bg-inset px-3 py-2 text-[14px] text-ink outline-none placeholder:text-ink-tertiary focus:border-accent disabled:opacity-60";
const LABEL = "flex flex-col gap-1 text-[12px] font-medium text-ink-secondary";

const TITLE: Record<"login" | "register" | "operator", LocaleKey> = {
  login: "wb.auth.title.login",
  register: "wb.auth.title.register",
  operator: "wb.auth.title.operator",
};
const SUBMIT: Record<"login" | "register" | "operator", LocaleKey> = {
  login: "wb.auth.submit.login",
  register: "wb.auth.submit.register",
  operator: "wb.auth.submit.operator",
};

function noop(): void {}

export function LoginScreen() {
  const { state, context } = useStore();
  const { screen, busy, error, formEpoch, draftToken } = state.auth;
  const dialog = useRef<HTMLDivElement>(null);
  const form = useRef<HTMLFormElement>(null);
  useModalDialog(dialog, noop);
  useEffect(() => {
    form.current?.querySelector<HTMLInputElement>("input")?.focus();
  }, [formEpoch, screen]);
  const operator = screen === "operator";
  const register = screen === "register";

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const element = event.currentTarget;
    if (busy || !element.reportValidity()) return;
    const data = new FormData(element);
    const text = (name: string) => String(data.get(name) ?? "");
    submitLogin(context, { username: text("username"), password: text("password"), displayName: text("displayName"), token: text("token") })
      .catch((cause: unknown) => reportError(context, cause));
  };

  return (
    <div
      ref={dialog}
      role="dialog"
      aria-modal="true"
      aria-labelledby="login-title"
      tabIndex={-1}
      className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-app p-4 text-ink outline-none"
    >
      <form
        ref={form}
        key={formEpoch}
        onSubmit={submit}
        onKeyDownCapture={(event) => { if (enterIsComposing(event.nativeEvent)) event.preventDefault(); }}
        aria-busy={busy}
        className="flex w-full max-w-[420px] flex-col gap-3.5 rounded-2xl border border-hairline/50 bg-menu p-6 shadow-xl"
      >
        <p className="text-[11px] font-semibold tracking-[0.12em] text-ink-tertiary">{t("wb.auth.eyebrow")}</p>
        <h1 id="login-title" className="text-[20px] font-semibold">{t(TITLE[screen])}</h1>
        <p role="status" className={cn("text-[13px] leading-snug", error ? "text-danger" : "text-ink-secondary")}>
          {error || t(operator ? "wb.auth.hint.operator" : "wb.auth.hint.account")}
        </p>
        {operator ? (
          <label className={LABEL}>
            <span>{t("wb.auth.token")}</span>
            <input
              name="token"
              type="password"
              required
              autoComplete="off"
              spellCheck={false}
              placeholder={t("wb.auth.tokenPlaceholder")}
              defaultValue={draftToken}
              className={FIELD}
            />
          </label>
        ) : (
          <>
            <label className={LABEL}>
              <span>{t("wb.auth.username")}</span>
              <input name="username" required autoComplete="username" autoCapitalize="none" spellCheck={false} className={FIELD} />
            </label>
            <label className={LABEL}>
              <span>{t("wb.auth.password")}</span>
              <input
                name="password"
                type="password"
                required
                minLength={register ? 10 : 1}
                autoComplete={register ? "new-password" : "current-password"}
                className={FIELD}
              />
            </label>
            {register && (
              <>
                <label className={LABEL}>
                  <span>{t("wb.auth.displayName")}</span>
                  <input name="displayName" autoComplete="nickname" className={FIELD} />
                </label>
                <p className="text-[12px] text-ink-tertiary">{t("wb.auth.passwordHint")}</p>
              </>
            )}
          </>
        )}
        <button type="submit" disabled={busy} className="ui-button ui-button-lg ui-button-primary mt-1">
          {busy && <Loader2 size={14} aria-hidden="true" className="animate-spin" />}
          {t(SUBMIT[screen])}
        </button>
        {!operator && (
          <button type="button" disabled={busy} onClick={() => setAuthScreen(context, register ? "login" : "register")} className="ui-button ui-button-md border-transparent bg-transparent text-ink-secondary">
            {t(register ? "wb.auth.toggle.login" : "wb.auth.toggle.register")}
          </button>
        )}
        <button type="button" disabled={busy} onClick={() => setAuthScreen(context, operator ? "login" : "operator")} className="ui-button ui-button-md border-transparent bg-transparent text-ink-secondary">
          {t(operator ? "wb.auth.toggle.account" : "wb.auth.toggle.operator")}
        </button>
      </form>
    </div>
  );
}
