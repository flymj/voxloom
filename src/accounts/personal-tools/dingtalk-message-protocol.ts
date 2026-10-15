import { z } from 'zod';

export const DINGTALK_MESSAGE_OPERATIONS = ['send_dingtalk_message', 'dingtalk_message_status'] as const;
export type DingTalkMessageOperation = typeof DINGTALK_MESSAGE_OPERATIONS[number];
export const DINGTALK_MESSAGE_PREFIX = 'dingtalk-send:';
export const dingTalkMessageArgsSchema = z.object({
  user_id: z.string().regex(/^[A-Za-z0-9_.@-]{1,128}$/),
  text: z.string().min(1).max(16000).refine(value => value.trim() !== '' && value.isWellFormed() && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value)),
  idempotency_key: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
}).strict();
export const dingTalkMessageStatusArgsSchema = z.object({ delivery_id: z.string().uuid() }).strict();
export const dingTalkMessageResultSchema = z.object({
  delivery_id: z.string().uuid(), user_id: z.string().max(128), sender: z.literal('channel_robot'),
  status: z.enum(['queued', 'sending', 'sent', 'failed']), error_code: z.string().max(128).nullable(),
}).strict();
export type DingTalkMessageArgs = z.infer<typeof dingTalkMessageArgsSchema>;
export type DingTalkMessageResult = z.infer<typeof dingTalkMessageResultSchema>;
