import {z} from 'zod';

/**
 * The client command contract shared by the `/ws` transport and the HTTP queue.
 * Field sets are named because the mobile client spreads the same project and
 * attachment fields across thread and turn commands.
 */
const requestFields={requestId:z.string().optional()};
export const projectFields={projectPath:z.string().optional(),model:z.string().optional(),effort:z.string().optional(),mode:z.enum(['plan','default']).optional(),fast:z.boolean().optional(),permission:z.enum(['ask','auto','full','custom']).optional()};
export const fileSchema=z.object({id:z.string().uuid(),name:z.string().max(160),mime:z.string().max(120),size:z.number().int().nonnegative()});
const imageFields={images:z.array(z.object({id:z.string(),name:z.string().max(160)})).optional(),files:z.array(fileSchema).max(8).optional()};
export const clientCommandSchema=z.discriminatedUnion('type',[
  z.object({type:z.literal('thread.start'),...requestFields,...projectFields,...imageFields,initialText:z.string().optional()}),
  z.object({type:z.literal('thread.resume'),...requestFields,...projectFields,threadId:z.string().min(1)}),
  z.object({type:z.literal('turn.start'),...requestFields,...projectFields,...imageFields,threadId:z.string().min(1),text:z.string().trim(),queueIfBusy:z.boolean().optional(),replaceTurnId:z.string().min(1).max(160).optional(),keepAttachmentPaths:z.array(z.string().max(8192)).max(100).optional()}),
  z.object({type:z.literal('turn.interrupt'),...requestFields,threadId:z.string().min(1),expectedTurnId:z.string().min(1).max(512).optional()}),
  z.object({type:z.literal('approval.resolve'),...requestFields,approvalId:z.string().min(1),decision:z.enum(['accept','decline'])}),
  z.object({type:z.literal('debug.echo'),...requestFields,threadId:z.string().optional(),text:z.string()}),
]);
