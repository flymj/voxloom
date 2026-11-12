import { useEffect } from "react";
import { t } from "@/lib/i18n";
import { restoreSession } from "../state/actions.ts";
import { StoreProvider, useStore } from "../state/StoreProvider.tsx";
import { LoginScreen } from "./LoginScreen.tsx";
import { Shell } from "./Shell.tsx";

function Root() {
  const { state, context } = useStore();
  useEffect(() => {
    restoreSession(context).catch(() => {});
  }, [context]);
  const { phase } = state.auth;
  return (
    <>
      <Shell inert={phase !== "signed-in"} />
      {phase === "signed-out" && <LoginScreen />}
      {phase === "restoring" && <p role="status" className="sr-only">{t("wb.auth.restoring")}</p>}
    </>
  );
}

export function App({ runtime }: { runtime?: Parameters<typeof StoreProvider>[0]["runtime"] }) {
  return (
    <StoreProvider {...(runtime === undefined ? {} : { runtime })}>
      <Root />
    </StoreProvider>
  );
}
