import { useState } from "react";
import { CheckList, CheckRow } from "@/components/CheckRow";
import { Dialog } from "@/components/Dialog";
import { BUTTON, BUTTON_PRIMARY, Hint, Section } from "@/components/field";
import { t } from "@/lib/i18n";
import type { ConsentConfig } from "../transport/types.ts";
import type { ActionContext } from "../state/actions.ts";
import { saveConsent } from "../state/panel-actions.ts";
import { useStore } from "../state/StoreProvider.tsx";
import { useEditorData } from "./use-editor-data.ts";
import { useEditorSubmit } from "./use-editor-submit.ts";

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
  const { saving, error, submit } = useEditorSubmit(t("wb.consent.saveFailed"));
  const toggle = (id: string) => setAllowed((set) => {
    const next = new Set(set);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const save = () => submit(async () => {
    await onSave(config.agents.filter((agent) => allowed.has(agent.agentId)).map((agent) => agent.agentId));
  });
  return (
    <Dialog
      title={t("wb.consent.title")}
      closeLabel={t("wb.dialog.close")}
      onClose={onClose}
      onSubmit={save}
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

/** Loads the choice before opening the dialog. A read failure is a toast. */
export function ConsentDialogHost({ sharedRef, name, owner, load, onSaved, onClose }: { sharedRef: string; name: string; owner: string; load: (context: ActionContext, ref: string) => Promise<ConsentConfig>; onSaved: () => void; onClose: () => void }) {
  const { context } = useStore();
  const editor = useEditorData(context, load, sharedRef, onClose);
  if (editor === null) return null;
  const save = async (agentIds: string[]) => {
    await saveConsent(context, sharedRef, agentIds);
    // The effective revision can reset, and overlapping saves can return out of order.
    onSaved();
    if (editor.isCurrent()) onClose();
  };
  return <ConsentDialog name={name} owner={owner} config={editor.data} onClose={onClose} onSave={save} />;
}
