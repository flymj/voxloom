import { useEffect, useState } from "react";
import { CheckList, CheckRow } from "@/components/CheckRow";
import { Dialog } from "@/components/Dialog";
import { BUTTON, BUTTON_PRIMARY, Hint, Section } from "@/components/field";
import { t } from "@/lib/i18n";
import { isAbortError } from "../transport/api.ts";
import type { ShareChoice, ShareConfig } from "../transport/types.ts";
import { reportError } from "../state/actions.ts";
import { loadShare, saveShare } from "../state/panel-actions.ts";
import { useStore } from "../state/StoreProvider.tsx";

function toggled(set: ReadonlySet<string>, id: string): Set<string> {
  const next = new Set(set);
  if (!next.delete(id)) next.add(id);
  return next;
}

export interface ShareDialogProps {
  name: string;
  config: ShareConfig;
  onSave: (choice: ShareChoice) => Promise<void>;
  onClose: () => void;
}

function Lent({ names }: { names: string[] }) {
  return names.length === 0 ? null : (
    <ul className="flex max-h-24 flex-col gap-0.5 overflow-y-auto px-2 text-[12px] text-ink-secondary">
      {names.map((entry, index) => <li key={index} className="break-words">{entry}</li>)}
    </ul>
  );
}

/** Which groups may use the Agent, with which of the owner's connected accounts, and whether its knowledge and read tools go along. */
export function ShareDialog({ name, config, onSave, onClose }: ShareDialogProps) {
  const [groups, setGroups] = useState<ReadonlySet<string>>(() => new Set(config.groupIds));
  const [accounts, setAccounts] = useState<ReadonlySet<string>>(() => new Set(config.pluginIds));
  const knowledgeNames = config.capabilities?.knowledge ?? [];
  const tools = config.capabilities?.tools ?? [];
  const [knowledge, setKnowledge] = useState(config.knowledge === true);
  const [readTools, setReadTools] = useState(config.readTools === true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const submit = async () => {
    setSaving(true);
    setError("");
    try {
      // Only what the dialog lists is sent: a group or account that is no longer offered drops out.
      await onSave({
        groupIds: config.groups.filter((group) => groups.has(group.groupId)).map((group) => group.groupId),
        pluginIds: config.accounts.filter((account) => accounts.has(account.provider)).map((account) => account.provider),
        // Nothing is shared that the Agent no longer has.
        knowledge: knowledge && knowledgeNames.length > 0,
        readTools: readTools && tools.length > 0,
      });
    } catch (cause) {
      if (isAbortError(cause)) return;
      setError(cause instanceof Error && cause.message ? cause.message : t("wb.share.saveFailed"));
      setSaving(false);
    }
  };
  return (
    <Dialog
      title={t("wb.share.title", { name })}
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
        <Hint>{t("wb.share.intro")}</Hint>
        <Section label={t("wb.share.groups")}>
          <CheckList label={t("wb.share.groups")} empty={t("wb.share.noGroups")}>
            {config.groups.map((group) => (
              <CheckRow key={group.groupId} label={group.name} checked={groups.has(group.groupId)} onToggle={() => setGroups((set) => toggled(set, group.groupId))} />
            ))}
          </CheckList>
        </Section>
        <Section label={t("wb.share.accounts")}>
          <CheckList label={t("wb.share.accounts")} empty={t("wb.share.noAccounts")}>
            {config.accounts.map((account) => (
              <CheckRow key={account.provider} label={account.label} checked={accounts.has(account.provider)} onToggle={() => setAccounts((set) => toggled(set, account.provider))} />
            ))}
          </CheckList>
        </Section>
        <Section label={t("wb.share.capabilities")}>
          <Hint>{t("wb.share.capabilitiesHint")}</Hint>
          <CheckRow label={t("wb.share.knowledge")} {...(knowledgeNames.length === 0 ? { caption: t("wb.share.noKnowledge") } : {})}
            checked={knowledge && knowledgeNames.length > 0} disabled={knowledgeNames.length === 0} onToggle={() => setKnowledge((on) => !on)} />
          <Hint>{t("wb.share.knowledgeHint")}</Hint>
          <Lent names={knowledgeNames} />
          <CheckRow label={t("wb.share.readTools")} {...(tools.length === 0 ? { caption: t("wb.share.noReadTools") } : {})}
            checked={readTools && tools.length > 0} disabled={tools.length === 0} onToggle={() => setReadTools((on) => !on)} />
          <Hint>{t("wb.share.readToolsHint")}</Hint>
          <Lent names={tools.map((tool) => tool.readTools === null ? t("wb.share.toolUnknown", { label: tool.label }) : t("wb.share.toolCount", { label: tool.label, count: tool.readTools }))} />
        </Section>
        <Hint>{t("wb.share.note")}</Hint>
        <Hint tone="danger" live>{error}</Hint>
      </div>
    </Dialog>
  );
}

/** Loads the Agent's share choice first and opens the dialog only when that worked; a failure is a toast. */
export function ShareDialogHost({ agentId, name, onClose }: { agentId: string; name: string; onClose: () => void }) {
  const { context } = useStore();
  const [config, setConfig] = useState<ShareConfig | null>(null);
  useEffect(() => {
    let live = true;
    loadShare(context, agentId).then(
      (loaded) => { if (live) setConfig(loaded); },
      (error: unknown) => {
        if (!live) return;
        reportError(context, error);
        onClose();
      },
    );
    return () => { live = false; };
  }, [context, agentId]);
  if (config === null) return null;
  return <ShareDialog name={name} config={config} onClose={onClose} onSave={async (choice) => { await saveShare(context, agentId, choice); onClose(); }} />;
}
