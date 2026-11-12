import { useEffect, useState } from "react";
import { CheckList, CheckRow } from "@/components/CheckRow";
import { Dialog } from "@/components/Dialog";
import { BUTTON, BUTTON_PRIMARY, Hint, Section } from "@/components/field";
import { t } from "@/lib/i18n";
import { isAbortError } from "../transport/api.ts";
import type { ConsentConfig } from "../transport/types.ts";
import { reportError } from "../state/actions.ts";
import { loadConsent, saveConsent } from "../state/panel-actions.ts";
import { useStore } from "../state/StoreProvider.tsx";

export interface ConsentDialogProps {
  /** The shared Agent's name and the name of the person who owns it. */
  name: string;
  owner: string;
  config: ConsentConfig;
  onSave: (agentIds: string[]) => Promise<void>;
  onClose: () => void;
}

/** What the person lets a shared Agent do with their own Agents: ask them questions, read-only, answers going back to the shared Agent. */
export function ConsentDialog({ name, owner, config, onSave, onClose }: ConsentDialogProps) {
  const [allowed, setAllowed] = useState<ReadonlySet<string>>(() => new Set(config.agents.filter((agent) => agent.allowed).map((agent) => agent.agentId)));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const toggle = (id: string) => setAllowed((set) => {
    const next = new Set(set);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const submit = async () => {
    setSaving(true);
    setError("");
    try {
      await onSave(config.agents.filter((agent) => allowed.has(agent.agentId)).map((agent) => agent.agentId));
    } catch (cause) {
      if (isAbortError(cause)) return;
      setError(cause instanceof Error && cause.message ? cause.message : t("wb.consent.saveFailed"));
      setSaving(false);
    }
  };
  return (
    <Dialog
      title={t("wb.consent.title")}
      closeLabel={t("wb.dialog.close")}
      onClose={onClose}
      onSubmit={submit}
      width="max-w-[480px]"
      footer={
        <>
          <button type="button" className={BUTTON} onClick={onClose}>{t("wb.dialog.cancel")}</button>
          <button type="submit" className={BUTTON_PRIMARY} disabled={saving}>{t("wb.dialog.save")}</button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Hint>{t("wb.consent.intro", { name })}</Hint>
        <Hint>{t("wb.consent.where", { name, owner })}</Hint>
        <Section label={t("wb.consent.list")}>
          <CheckList label={t("wb.consent.list")} empty={t("wb.consent.none")}>
            {config.agents.map((agent) => (
              <CheckRow key={agent.agentId} label={agent.name} {...(agent.specialty === undefined ? {} : { caption: agent.specialty })}
                checked={allowed.has(agent.agentId)} onToggle={() => toggle(agent.agentId)} />
            ))}
          </CheckList>
        </Section>
        <Hint tone="danger" live>{error}</Hint>
      </div>
    </Dialog>
  );
}

/** Loads the choice first and opens the dialog only when that worked; a failure is a toast. `onSaved` receives how many Agents are now allowed. */
export function ConsentDialogHost({ sharedRef, name, owner, onSaved, onClose }: { sharedRef: string; name: string; owner: string; onSaved: (count: number) => void; onClose: () => void }) {
  const { context } = useStore();
  const [config, setConfig] = useState<ConsentConfig | null>(null);
  useEffect(() => {
    let live = true;
    loadConsent(context, sharedRef).then(
      (loaded) => { if (live) setConfig(loaded); },
      (error: unknown) => {
        if (!live) return;
        reportError(context, error);
        onClose();
      },
    );
    return () => { live = false; };
  }, [context, sharedRef]);
  if (config === null) return null;
  return <ConsentDialog name={name} owner={owner} config={config} onClose={onClose}
    onSave={async (agentIds) => { const saved = await saveConsent(context, sharedRef, agentIds); onSaved(saved.agents.filter((agent) => agent.allowed).length); onClose(); }} />;
}
