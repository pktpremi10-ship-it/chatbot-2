import { getDb } from './db.ts';

export interface ConversationMemoryRecord {
  conversation_id: string;
  summary: string;
  facts: Record<string, unknown>;
  updated_at: string;
}

export function loadConversationMemory(conversationId: string): ConversationMemoryRecord {
  const db = getDb();
  const row = db
    .prepare(`SELECT conversation_id, summary, facts_json, updated_at FROM conversation_memory WHERE conversation_id = ?`)
    .get(conversationId) as
    | { conversation_id: string; summary: string; facts_json: string; updated_at: string }
    | undefined;

  if (!row) {
    return {
      conversation_id: conversationId,
      summary: '',
      facts: {},
      updated_at: new Date().toISOString(),
    };
  }

  let facts: Record<string, unknown> = {};
  try {
    facts = JSON.parse(row.facts_json || '{}');
  } catch {
    facts = {};
  }

  return {
    conversation_id: row.conversation_id,
    summary: row.summary || '',
    facts,
    updated_at: row.updated_at,
  };
}

export function updateConversationMemory(params: {
  conversationId: string;
  workspaceId: string;
  userMessage: string;
  assistantResponse: string;
  newFacts?: Record<string, unknown>;
}) {
  const db = getDb();
  const existing = loadConversationMemory(params.conversationId);
  const mergedFacts = { ...existing.facts, ...(params.newFacts || {}) };

  const snippet = `User asked: "${params.userMessage.slice(0, 120)}" -> Assistant: "${params.assistantResponse.slice(0, 140)}"`;
  const combinedSummary = existing.summary
    ? `${existing.summary}\n${snippet}`.split('\n').slice(-6).join('\n')
    : snippet;

  const now = new Date().toISOString();
  db.prepare(
    `INSERT INTO conversation_memory (conversation_id, workspace_id, summary, facts_json, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(conversation_id) DO UPDATE SET
       summary = excluded.summary,
       facts_json = excluded.facts_json,
       updated_at = excluded.updated_at`
  ).run(
    params.conversationId,
    params.workspaceId,
    combinedSummary,
    JSON.stringify(mergedFacts),
    now
  );
}
