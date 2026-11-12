import { useEffect, useState } from "react";
import { CheckList, CheckRow } from "@/components/CheckRow";
import { Dialog } from "@/components/Dialog";
import { BUTTON, BUTTON_PRIMARY, FIELD, Field, Hint, Section } from "@/components/field";
import { t } from "@/lib/i18n";
import { enterIsComposing } from "../composer/ime-guard.ts";
import { isAbortError } from "../transport/api.ts";
import type { RoomOptions, SessionRoom } from "../transport/types.ts";
import { reportError } from "../state/actions.ts";
import { cardCaption, roomAgents } from "../state/cards.ts";
import { loadRoomEditor, saveDefaultAgent, saveRoom, showRoom, type EditableRoom, type NewRoom } from "../state/panel-actions.ts";
import { useStore } from "../state/StoreProvider.tsx";

export const ROOM_TITLE_MAX = 120;
export const ROOM_MEMBERS_MAX = 64;
export const ROOM_AGENTS_MAX = 16;

const agentKey = (ref: { ownerAccountId: string; agentId: string }) => `${ref.ownerAccountId}\u0000${ref.agentId}`;

export interface RoomDialogProps {
  options: RoomOptions;
  /** Present when editing the members of an existing room. */
  room: EditableRoom | null;
  /** The signed-in account: always a member of a room it creates, never removable. */
  me: string;
  onSave: (input: NewRoom) => Promise<void>;
  /** Sets or clears the room's default addressee (a change takes effect at once, apart from the roster form). */
  onDefault?: (agentRef: { ownerAccountId: string; agentId: string } | null) => Promise<SessionRoom>;
  onClose: () => void;
}

/** Create a discussion in one of the account's groups, or change who is in one the account manages. */
export function RoomDialog({ options, room, me, onSave, onDefault, onClose }: RoomDialogProps) {
  const editable = room === null || room.canManage;
  const [title, setTitle] = useState(room?.displayName ?? "");
  const [groupId, setGroupId] = useState(room?.groupId ?? options.groups[0]?.groupId ?? "");
  const [members, setMembers] = useState<ReadonlySet<string>>(() => new Set(room?.memberIds ?? []));
  const [agents, setAgents] = useState<ReadonlySet<string>>(() => new Set((room?.agentRefs ?? []).map(agentKey)));
  const [saving, setSaving] = useState(false);
  const [answerer, setAnswerer] = useState(room?.defaultAgentRef ?? null);
  const [answererBusy, setAnswererBusy] = useState(false);
  const [error, setError] = useState(options.groups.length ? "" : t("wb.room.noGroups"));
  const group = options.groups.find((item) => item.groupId === groupId);
  const withMe = new Set(members).add(me);
  const pick = (set: ReadonlySet<string>, id: string): Set<string> => {
    const next = new Set(set);
    if (!next.delete(id)) next.add(id);
    return next;
  };
  const submit = async () => {
    if (!editable || !group || (room === null && !title.trim())) return;
    setSaving(true);
    setError("");
    try {
      await onSave({
        groupId: group.groupId,
        title: title.trim(),
        memberIds: group.members.filter((member) => withMe.has(member.userId)).map((member) => member.userId),
        agentRefs: group.agents.filter((agent) => agents.has(agentKey(agent))).map((agent) => ({ ownerAccountId: agent.ownerAccountId, agentId: agent.agentId })),
      });
    } catch (cause) {
      if (isAbortError(cause)) return;
      setError(cause instanceof Error && cause.message ? cause.message : t("wb.room.saveFailed"));
      setSaving(false);
    }
  };
  const candidates = room === null ? [] : roomAgents({ members: room.members ?? [] });
  const chosen = candidates.find((member) => answerer !== null && member.ownerAccountId === answerer.ownerAccountId && member.agentId === answerer.agentId);
  const changeAnswerer = async (id: string) => {
    if (!onDefault || answererBusy) return;
    const member = candidates.find((item) => item.id === id);
    setAnswererBusy(true);
    setError("");
    try {
      const updated = await onDefault(member === undefined ? null : { ownerAccountId: member.ownerAccountId!, agentId: member.agentId! });
      setAnswerer(updated.defaultAgentRef ?? null);
    } catch (cause) {
      if (!isAbortError(cause)) setError(t("wb.room.defaultFailed"));
    } finally {
      setAnswererBusy(false);
    }
  };
  const membersFull = withMe.size >= ROOM_MEMBERS_MAX;
  const agentsFull = agents.size >= ROOM_AGENTS_MAX;
  return (
    <Dialog
      title={room ? t("wb.room.membersTitle", { name: room.displayName }) : t("wb.room.createTitle")}
      closeLabel={t("wb.dialog.close")}
      onClose={onClose}
      onSubmit={submit}
      width="max-w-[520px]"
      footer={
        <>
          <button type="button" className={BUTTON} onClick={onClose}>{t("wb.dialog.cancel")}</button>
          {editable && <button type="submit" className={BUTTON_PRIMARY} disabled={saving || !group}>{room ? t("wb.room.saveMembers") : t("wb.room.create")}</button>}
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Field label={t("wb.room.titleLabel")}>
          <input
            required
            autoFocus={room === null}
            maxLength={ROOM_TITLE_MAX}
            autoComplete="off"
            disabled={room !== null}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            onKeyDownCapture={(event) => { if (enterIsComposing(event.nativeEvent)) event.preventDefault(); }}
            className={FIELD}
          />
        </Field>
        <Field label={t("wb.room.group")}>
          <select
            required
            disabled={room !== null}
            value={groupId}
            onChange={(event) => { setGroupId(event.target.value); setMembers(new Set()); setAgents(new Set()); }}
            className={FIELD}
          >
            {options.groups.map((item) => <option key={item.groupId} value={item.groupId}>{item.name}</option>)}
          </select>
        </Field>
        <Hint>{t("wb.room.intro")}</Hint>
        <Section label={t("wb.room.people")}>
          {group ? (
            <CheckList label={t("wb.room.people")} empty="">
              {group.members.map((member) => {
                const mine = member.userId === me;
                return (
                  <CheckRow
                    key={member.userId}
                    label={member.displayName + (mine ? t("wb.room.me") : "")}
                    checked={withMe.has(member.userId)}
                    disabled={!editable || mine || (membersFull && !withMe.has(member.userId))}
                    onToggle={() => setMembers((set) => pick(set, member.userId))}
                  />
                );
              })}
            </CheckList>
          ) : (
            <Hint>{t("wb.room.noGroupYet")}</Hint>
          )}
          {membersFull && <Hint>{t("wb.room.limitMembers", { count: ROOM_MEMBERS_MAX })}</Hint>}
        </Section>
        <Section label={t("wb.room.agents")}>
          <CheckList label={t("wb.room.agents")} empty={t("wb.room.noAgents")}>
            {(group?.agents ?? []).map((agent) => (
              <CheckRow
                key={agentKey(agent)}
                label={`${agent.name} · ${agent.ownerDisplayName}`}
                {...(cardCaption(agent.card, 3) ? { caption: cardCaption(agent.card, 3) } : {})}
                checked={agents.has(agentKey(agent))}
                disabled={!editable || (agentsFull && !agents.has(agentKey(agent)))}
                onToggle={() => setAgents((set) => pick(set, agentKey(agent)))}
              />
            ))}
          </CheckList>
          {agentsFull && <Hint>{t("wb.room.limitAgents", { count: ROOM_AGENTS_MAX })}</Hint>}
        </Section>
        {room !== null && (
          <Section label={t("wb.room.defaultAgent")}>
            <select
              aria-label={t("wb.room.defaultAgent")}
              data-room-default=""
              disabled={!room.canManage || answererBusy}
              value={chosen?.id ?? ""}
              onChange={(event) => { changeAnswerer(event.target.value).catch(() => {}); }}
              className={FIELD}
            >
              <option value="">{t("wb.room.defaultNone")}</option>
              {candidates.map((member) => <option key={member.id} value={member.id}>{member.displayName}</option>)}
            </select>
            <Hint>{t("wb.room.defaultHint")}{room.canManage ? ` ${t("wb.room.defaultNow")}` : ""}</Hint>
          </Section>
        )}
        <Hint tone="danger" live>{error}</Hint>
      </div>
    </Dialog>
  );
}

/**
 * Loads the options (and, for an existing room, the room) first and opens the dialog only when that worked; a failure is a
 * toast. Saving closes the dialog, reloads the session and opens the room.
 */
export function RoomDialogHost({ room, onClose }: { room: { roomId: string } | null; onClose: () => void }) {
  const { state, context } = useStore();
  const [loaded, setLoaded] = useState<{ options: RoomOptions; room: EditableRoom | null } | null>(null);
  const roomId = room?.roomId ?? null;
  useEffect(() => {
    let live = true;
    loadRoomEditor(context, roomId).then(
      (result) => { if (live) setLoaded(result); },
      (error: unknown) => {
        if (!live) return;
        reportError(context, error);
        onClose();
      },
    );
    return () => { live = false; };
  }, [context, roomId]);
  if (loaded === null || state.auth.user === null) return null;
  const save = async (input: NewRoom) => {
    const agentId = await saveRoom(context, loaded.room, input);
    onClose();
    showRoom(context, agentId).catch((error: unknown) => reportError(context, error));
  };
  const setDefault = (agentRef: { ownerAccountId: string; agentId: string } | null) => saveDefaultAgent(context, loaded.room!.roomId, agentRef);
  return <RoomDialog options={loaded.options} room={loaded.room} me={state.auth.user.userId} onSave={save} {...(loaded.room === null ? {} : { onDefault: setDefault })} onClose={onClose} />;
}
