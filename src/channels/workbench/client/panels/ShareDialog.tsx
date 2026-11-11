import { useEffect, useState } from "react";
import { CheckList, CheckRow } from "@/components/CheckRow";
import { Dialog } from "@/components/Dialog";
import { BUTTON, BUTTON_PRIMARY, Hint, Section } from "@/components/field";
import { t } from "@/lib/i18n";
import { isAbortError } from "../transport/api.ts";
import type { ShareConfig } from "../transport/types.ts";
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
  onSave: (choice: { groupIds: string[]; pluginIds: string[] }) => Promise<void>;
  onClose: () => void;
}

/** Which groups may use the Agent and with which of the owner's connected accounts. */
export function ShareDialog({ name, config, onSave, onClose }: ShareDialogProps) {
  const [groups, setGroups] = useState<ReadonlySet<string>>(() => new Set(config.groupIds));
  const [accounts, setAccounts] = useState<ReadonlySet<string>>(() => new Set(config.pluginIds));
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
