/** T6 memory_read / memory_write / memory_message draft-07 契约 */
import { Type } from '@sinclair/typebox';
import { DRAFT_07 } from './contracts.js';

const meta = { $schema: DRAFT_07, additionalProperties: false } as const;
export const MEMORY_CATEGORIES = [
  'user_experience', 'review_method', 'agent_lesson',
  'client_preference', 'client_requirement', 'client_demand',
  'published_artifact', 'decision_reason', 'audit_history',
] as const;

const Category = Type.Union(MEMORY_CATEGORIES.map((c) => Type.Literal(c)));

export const MemoryWriteInputSchema = Type.Object({
  category: Category,
  key: Type.String({ minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._:-]+$' }),
  value: Type.String({ minLength: 1, maxLength: 20000 }),
  source_session_id: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  expected_version: Type.Optional(Type.Integer({ minimum: 1 })),
}, { ...meta, $id: 'https://opc.local/schema/memory-write-input.json' });

export const MemoryReadInputSchema = Type.Object({
  key: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  category: Type.Optional(Category),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
}, { ...meta, $id: 'https://opc.local/schema/memory-read-input.json' });

export const MemoryRecordSchema = Type.Object({
  tenant_id: Type.String(),
  category: Category,
  key: Type.String(),
  value: Type.String(),
  version: Type.Integer({ minimum: 1 }),
  source_session_id: Type.Union([Type.String(), Type.Null()]),
  created_at: Type.String(),
  updated_at: Type.String(),
}, { ...meta });

export const MemoryWriteOutputSchema = Type.Object({
  record: MemoryRecordSchema,
  created: Type.Boolean(),
  idempotent: Type.Boolean(),
}, { ...meta });

export const MemoryReadOutputSchema = Type.Object({
  memories: Type.Array(MemoryRecordSchema),
  memory_session_id: Type.String(),
}, { ...meta });

export const MemoryMessageInputSchema = Type.Object({
  type: Type.Union([Type.Literal('memory.write.request'), Type.Literal('memory.read.request')]),
  payload: Type.Record(Type.String(), Type.Unknown()),
  source_session_id: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
}, { ...meta, $id: 'https://opc.local/schema/memory-message-input.json' });
