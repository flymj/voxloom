/** Host-neutral capabilities. VoxLoom remains the account, room, and task authority. */
export const VOXLOOM_PLUGIN_ID = "voxloom";

export const VOXLOOM_PLUGIN_CAPABILITIES = [
  "conversation",
  "agents",
  "discussion",
  "task-board",
] as const;

export type VoxLoomPluginCapability = (typeof VOXLOOM_PLUGIN_CAPABILITIES)[number];

export type TaskStatus =
  | "queued"
  | "running"
  | "waiting"
  | "cancelling"
  | "completed"
  | "failed"
  | "cancelled";

export interface TaskCard {
  id: string;
  roomId: string;
  title: string;
  status: TaskStatus;
  assignee: string | null;
}

export interface BoardColumn {
  status: TaskStatus;
  tasks: TaskCard[];
}

const COLUMN_ORDER: readonly TaskStatus[] = [
  "queued",
  "running",
  "waiting",
  "cancelling",
  "completed",
  "failed",
  "cancelled",
];

export function groupTasks(tasks: readonly TaskCard[]): BoardColumn[] {
  return COLUMN_ORDER.map((status) => ({
    status,
    tasks: tasks.filter((task) => task.status === status),
  }));
}
