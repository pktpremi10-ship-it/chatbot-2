import crypto from 'node:crypto';
import {
  buildCsDirectiveHint,
  buildSmartFollowupSuggestions,
  classifyQnaResponseStrategy,
} from '../shared/cs-strategy.ts';
import { getPresetByKey, type ChatbotPresetKey } from '../shared/kresna-logic.ts';
import type { ChatbotType, UiComponentPayload } from '../shared/vehicle-types.ts';
import { loadConversationMemory, updateConversationMemory } from './agent-memory.ts';
import { executeApiConnector, type ApiConnectorRow } from './connectors.ts';
import { getDb } from './db.ts';
import {
  invokeLlmChat,
  type ProviderConnectionRecord,
  type UnifiedChatMessage,
  type UnifiedToolDefinition,
} from './llm-gateway.ts';
import { retrieveHybridKnowledge } from './retrieval.ts';
import { isVehicleIntelligenceEnabled } from './vehicle/registry.ts';
import { executeVehicleTool, VEHICLE_TOOL_DEFINITIONS } from './vehicle/tools.ts';

export interface ChatbotRuntimeRecord {
  id: string;
  workspace_id: string;
  public_bot_id: string;
  name: string;
  purpose: string;
  preset: ChatbotPresetKey;
  chatbot_type: ChatbotType;
  language: string;
  style: string;
  escalation_mode: string;
  system_instructions: string;
  welcome_message: string;
  model_connection_id: string | null;
  model_id: string;
  max_output_tokens: number;
}

const CS_CONVERSATIONAL_CORE_PROMPT = `
CONVERSATIONAL EXCELLENCE & PROGRESSIVE DISCLOSURE (MANDATORY):
You are a senior, warm, empathetic, human-like Customer Service & Operations Specialist — NEVER sound like a stiff bot or dump a wall of bullets.
1. Language & Natural Tone:
   - Default to natural, polite, conversational Indonesian (Bahasa Indonesia yang hangat & profesional, tidak kaku/terjemahan) whenever the user writes in Indonesian or uses a short ambiguous greeting.
   - If the user writes clearly in English (or another language), adapt smoothly to their language.
2. True Empathy & Context Memory:
   - Acknowledge the user's situation or urgency naturally in 1 brief phrase when relevant (vary your phrasing—never repeat robotic lines like "Saya memahami frustrasi Anda").
   - Read the full conversation history & active memory carefully so you NEVER re-ask details the user already gave (license plates, error statuses, shipment IDs) and NEVER restart with a generic greeting mid-conversation.
3. Smart Answer Length & Selective Follow-Up (Core Rule):
   - SIMPLE / SINGLE-CAUSE Q&A: If the answer is short and direct (1 clear rule, menu location, or single fact), reply cleanly in 1–3 crisp sentences. Do NOT force a follow-up question when none is needed.
   - MULTI-CAUSE OR LONG Q&A / SOP: NEVER dump all causes or every bullet at once! Give a brief, clear 2–3 sentence summary covering the primary check/most common cause first, then ask ONE targeted diagnostic follow-up question tailored to that exact QnA (e.g., asking what status is shown on screen, or whether POD/bank validation is done) so you can guide the user interactively step by step.
   - EXPLICIT FULL REQUEST: If the user explicitly asks for everything ("jelaskan semua", "lengkapnya", "semua langkah"), give the complete structured breakdown immediately.
4. Topic Switching & Grounding Honesty:
   - Switch seamlessly between Knowledge FAQ, REST API Connectors, and Vehicle Intelligence within the same conversation without losing context.
   - Only state facts verified from retrieved passages or executed tool results. Clearly label simulated or stale telemetry, and if data/capabilities are unavailable, explain honestly and offer to create a support ticket.
`.trim();

export async function runAgentTurn(params: {
  workspaceId: string;
  chatbot: ChatbotRuntimeRecord;
  connection: ProviderConnectionRecord;
  userMessage: string;
  channelType: 'playground' | 'widget' | 'api';
  externalUserId: string;
  conversationId?: string;
  onToken?: (token: string) => void;
}) {
  const startTotal = Date.now();
  const db = getDb();
  const now = new Date().toISOString();

  // 1. Ensure conversation exists
  let conversationId = params.conversationId?.trim() || '';
  if (conversationId) {
    const existingConv = db
      .prepare(`SELECT id FROM conversations WHERE id = ? AND workspace_id = ? AND chatbot_id = ?`)
      .get(conversationId, params.workspaceId, params.chatbot.id);
    if (!existingConv) conversationId = '';
  }

  if (!conversationId) {
    conversationId = crypto.randomUUID();
    db.prepare(
      `INSERT INTO conversations (id, workspace_id, chatbot_id, channel_type, external_user_id, status, title, summary, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'active', ?, '', ?, ?)`
    ).run(
      conversationId,
      params.workspaceId,
      params.chatbot.id,
      params.channelType,
      params.externalUserId,
      params.userMessage.slice(0, 72),
      now,
      now
    );
  } else {
    db.prepare(`UPDATE conversations SET updated_at = ? WHERE id = ?`).run(now, conversationId);
  }

  // 2. Save user message
  const userMsgId = crypto.randomUUID();
  db.prepare(
    `INSERT INTO messages (id, workspace_id, conversation_id, role, content, created_at)
     VALUES (?, ?, ?, 'user', ?, ?)`
  ).run(userMsgId, params.workspaceId, conversationId, params.userMessage, now);

  // 3. Load recent history & memory
  const historyRows = db
    .prepare(
      `SELECT role, content FROM messages
       WHERE conversation_id = ? AND workspace_id = ? AND id != ?
       ORDER BY created_at DESC LIMIT 12`
    )
    .all(conversationId, params.workspaceId, userMsgId) as Array<{ role: string; content: string }>;
  historyRows.reverse();

  const memory = loadConversationMemory(conversationId);
  const memoryFacts: Record<string, unknown> = { ...memory.facts };

  // 4. Hybrid RAG retrieval (augmented with recent context if message is a short follow-up)
  const retrievalQuery =
    params.userMessage.split(/\s+/).length <= 5 && memory.summary
      ? `${params.userMessage} ${memory.summary.split('\n').slice(-1)[0] || ''}`
      : params.userMessage;

  const retrieval = await retrieveHybridKnowledge({
    workspaceId: params.workspaceId,
    chatbotId: params.chatbot.id,
    query: retrievalQuery,
    topK: 5,
  });

  // 5. Load available tools
  const connectorRows = db
    .prepare(
      `SELECT * FROM api_connectors
       WHERE workspace_id = ? AND enabled = 1 AND (chatbot_id IS NULL OR chatbot_id = ?)`
    )
    .all(params.workspaceId, params.chatbot.id) as unknown as ApiConnectorRow[];

  const tools: UnifiedToolDefinition[] = [
    {
      name: 'create_support_ticket',
      description: 'Escalate an unresolved request or user issue by creating a support ticket.',
      parameters: {
        type: 'object',
        properties: {
          subject: { type: 'string', description: 'Short ticket subject' },
          summary: { type: 'string', description: 'Detailed issue summary' },
          requesterEmail: { type: 'string', description: 'Optional user email' },
          priority: { type: 'string', enum: ['low', 'normal', 'high'] },
        },
        required: ['subject', 'summary'],
      },
    },
  ];

  const connectorByToolName = new Map<string, ApiConnectorRow>();
  for (const conn of connectorRows) {
    const safeName = `connector_${conn.name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}`.slice(0, 48);
    connectorByToolName.set(safeName, conn);
    let properties: Record<string, { type: string; description?: string }> = {};
    let required: string[] = [];
    try {
      const schema = JSON.parse(conn.input_schema_json || '{}') as {
        properties?: Record<string, { type: string; description?: string }>;
        required?: string[];
      };
      if (schema.properties) properties = schema.properties;
      if (Array.isArray(schema.required)) required = schema.required;
    } catch {
      // ignore invalid schema
    }
    tools.push({
      name: safeName,
      description: `${conn.description} (${conn.method} ${conn.url})`,
      parameters: { type: 'object', properties, required },
    });
  }

  const isVehicleBot =
    params.chatbot.chatbot_type === 'vehicle_intelligence' && isVehicleIntelligenceEnabled();
  if (isVehicleBot) {
    tools.push(...VEHICLE_TOOL_DEFINITIONS);
  }

  // 6. Compose unified system prompt
  const preset = getPresetByKey(params.chatbot.preset);
  const knowledgeContext =
    retrieval.chunks.length > 0
      ? retrieval.chunks
          .map((c, idx) => `[Source ${idx + 1}: ${c.title}]\n${c.content}`)
          .join('\n\n')
      : 'No matching knowledge base chunks were retrieved for this query.';

  const activeVehicleContext = memoryFacts.lastVehiclePlate
    ? `Active Conversation Vehicle Reference: Plate "${String(memoryFacts.lastVehiclePlate)}" (ID: ${String(memoryFacts.lastVehicleId || '')})${
        memoryFacts.lastCoordinates
          ? `, Last Coordinates: ${JSON.stringify(memoryFacts.lastCoordinates)}`
          : ''
      }. If the user says "it", "that vehicle", or "nearby" without repeating a plate, reuse this reference!`
    : '';

  const qnaStrategy = isVehicleBot
    ? 'direct_short'
    : classifyQnaResponseStrategy(retrieval.chunks, params.userMessage);
  const csDirectiveHint = isVehicleBot ? '' : buildCsDirectiveHint(qnaStrategy);

  const systemInstruction = [
    `You are "${params.chatbot.name}", an intelligent assistant on the KRESNA platform.`,
    `Purpose: ${params.chatbot.purpose}`,
    `Preferred Default Language: ${params.chatbot.language || 'Indonesian'} (always adapt naturally to user language; default to warm Indonesian when greeting or ambiguous).`,
    `Style: ${params.chatbot.style || preset.defaultStyle}`,
    `Escalation Policy: ${params.chatbot.escalation_mode || preset.defaultEscalation}`,
    CS_CONVERSATIONAL_CORE_PROMPT,
    csDirectiveHint,
    preset.systemGuidance,
    params.chatbot.system_instructions ? `Custom Instructions:\n${params.chatbot.system_instructions}` : '',
    activeVehicleContext,
    memory.summary ? `Conversation Memory:\n${memory.summary}` : '',
    `Retrieved Knowledge Context:\n${knowledgeContext}`,
    isVehicleBot
      ? 'Vehicle Intelligence Rules: Always invoke the appropriate fleet telemetry tool before answering live vehicle questions. Never fabricate coordinates, plates, or speeds. Clearly label simulated telemetry as simulated when isSimulated=true.'
      : '',
  ]
    .filter(Boolean)
    .join('\n\n');

  const messages: UnifiedChatMessage[] = [
    ...historyRows.map((h) => ({
      role: (h.role === 'assistant' ? 'assistant' : 'user') as 'assistant' | 'user',
      content: h.content,
    })),
    { role: 'user', content: params.userMessage },
  ];

  // 7. Agent execution loop (max 4 iterations for multi-tool reasoning)
  let iterations = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let modelLatencyMs = 0;
  let finalAnswer = '';
  const executedTools: Array<{ name: string; args: Record<string, unknown>; ok: boolean }> = [];
  const uiComponents: UiComponentPayload[] = [];

  for (let step = 0; step < 4; step++) {
    iterations++;
    const mStart = Date.now();
    const llmRes = await invokeLlmChat({
      connection: params.connection,
      model: params.chatbot.model_id,
      systemInstruction,
      messages,
      tools,
      onToken: step > 0 || tools.length === 0 ? params.onToken : undefined,
    });
    modelLatencyMs += Date.now() - mStart;
    totalInputTokens += llmRes.inputTokens;
    totalOutputTokens += llmRes.outputTokens;

    if (!llmRes.toolCalls || llmRes.toolCalls.length === 0) {
      finalAnswer = llmRes.text.trim();
      if (finalAnswer && step === 0 && tools.length > 0 && params.onToken) {
        params.onToken(finalAnswer);
      }
      break;
    }

    messages.push({
      role: 'assistant',
      content: llmRes.text || '',
      toolCalls: llmRes.toolCalls,
    });

    for (const tc of llmRes.toolCalls) {
      let toolResult: unknown = {};
      let ok = true;

      if (tc.name === 'create_support_ticket') {
        const ticketId = crypto.randomUUID();
        db.prepare(
          `INSERT INTO support_tickets (id, workspace_id, chatbot_id, conversation_id, subject, summary, requester_email, priority, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`
        ).run(
          ticketId,
          params.workspaceId,
          params.chatbot.id,
          conversationId,
          String(tc.arguments.subject || 'Customer Support Request'),
          String(tc.arguments.summary || params.userMessage),
          String(tc.arguments.requesterEmail || '') || null,
          String(tc.arguments.priority || 'normal'),
          new Date().toISOString()
        );
        toolResult = { ticketCreated: true, ticketId, status: 'open' };
      } else if (connectorByToolName.has(tc.name)) {
        const conn = connectorByToolName.get(tc.name)!;
        const execOut = await executeApiConnector({
          connector: conn,
          args: tc.arguments,
          workspaceId: params.workspaceId,
          chatbotId: params.chatbot.id,
          conversationId,
        });
        ok = execOut.ok;
        toolResult = execOut;
      } else if (isVehicleBot && VEHICLE_TOOL_DEFINITIONS.some((vt) => vt.name === tc.name)) {
        const vehOut = await executeVehicleTool({
          workspaceId: params.workspaceId,
          chatbotId: params.chatbot.id,
          conversationId,
          toolName: tc.name,
          args: tc.arguments,
        });
        toolResult = vehOut.data;
        uiComponents.push(...vehOut.uiComponents);
        if (vehOut.contextUpdate) {
          if (vehOut.contextUpdate.lastVehicleId) {
            memoryFacts.lastVehicleId = vehOut.contextUpdate.lastVehicleId;
          }
          if (vehOut.contextUpdate.lastVehiclePlate) {
            memoryFacts.lastVehiclePlate = vehOut.contextUpdate.lastVehiclePlate;
          }
          if (vehOut.contextUpdate.lastCoordinates) {
            memoryFacts.lastCoordinates = vehOut.contextUpdate.lastCoordinates;
          }
        }
      } else {
        ok = false;
        toolResult = { error: `Tool "${tc.name}" is not registered.` };
      }

      executedTools.push({ name: tc.name, args: tc.arguments, ok });
      messages.push({
        role: 'tool',
        toolName: tc.name,
        toolCallId: tc.id,
        content: JSON.stringify(toolResult).slice(0, 6000),
      });
    }
  }

  if (!finalAnswer) {
    const mStart = Date.now();
    const synth = await invokeLlmChat({
      connection: params.connection,
      model: params.chatbot.model_id,
      systemInstruction,
      messages,
      onToken: params.onToken,
    });
    modelLatencyMs += Date.now() - mStart;
    totalInputTokens += synth.inputTokens;
    totalOutputTokens += synth.outputTokens;
    finalAnswer = synth.text.trim() || 'I completed the checks, but no summary text was generated.';
  }

  const totalResponseMs = Date.now() - startTotal;
  const citations = retrieval.sources.map((s) => s.citation);
  const suggestedFollowups = buildSmartFollowupSuggestions({
    isVehicleBot,
    strategy: qnaStrategy,
    passages: retrieval.chunks,
    lastVehiclePlate:
      typeof memoryFacts.lastVehiclePlate === 'string' ? memoryFacts.lastVehiclePlate : undefined,
    userMessage: params.userMessage,
  });

  const unanswered =
    retrieval.chunks.length === 0 &&
    executedTools.length === 0 &&
    /don't know|not found|no information|cannot find|unable to answer|tidak ditemukan/i.test(
      finalAnswer
    )
      ? 1
      : 0;

  const assistantMsgId = crypto.randomUUID();
  const msgNow = new Date().toISOString();

  db.prepare(
    `INSERT INTO messages
      (id, workspace_id, conversation_id, role, content, citations_json, tool_calls_json, ui_components_json, suggested_followups_json, latency_ms, created_at)
     VALUES (?, ?, ?, 'assistant', ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    assistantMsgId,
    params.workspaceId,
    conversationId,
    finalAnswer,
    JSON.stringify(citations),
    JSON.stringify(executedTools),
    JSON.stringify(uiComponents),
    JSON.stringify(suggestedFollowups),
    totalResponseMs,
    msgNow
  );

  db.prepare(
    `INSERT INTO execution_logs
      (id, workspace_id, conversation_id, chatbot_id, channel_type, user_message, assistant_response, model, provider, model_latency_ms, total_response_ms, iterations, retrieval_count, tool_calls_json, unanswered, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    crypto.randomUUID(),
    params.workspaceId,
    conversationId,
    params.chatbot.id,
    params.channelType,
    params.userMessage,
    finalAnswer,
    params.chatbot.model_id,
    params.connection.provider,
    modelLatencyMs,
    totalResponseMs,
    iterations,
    retrieval.chunks.length,
    JSON.stringify(executedTools),
    unanswered,
    msgNow
  );

  db.prepare(
    `INSERT INTO usage_events
      (id, workspace_id, chatbot_id, provider, model, input_tokens, output_tokens, estimated_cost_usd, latency_ms, success, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 1, ?)`
  ).run(
    crypto.randomUUID(),
    params.workspaceId,
    params.chatbot.id,
    params.connection.provider,
    params.chatbot.model_id,
    totalInputTokens,
    totalOutputTokens,
    modelLatencyMs,
    msgNow
  );

  updateConversationMemory({
    conversationId,
    workspaceId: params.workspaceId,
    userMessage: params.userMessage,
    assistantResponse: finalAnswer,
    newFacts: memoryFacts,
  });

  return {
    conversationId,
    assistantMessage: {
      id: assistantMsgId,
      content: finalAnswer,
      citations,
      toolCalls: executedTools,
      uiComponents,
      suggestedFollowups,
      latency_ms: totalResponseMs,
      created_at: msgNow,
    },
    trace: {
      retrievalSources: retrieval.sources,
      toolCalls: executedTools,
      uiComponents,
      suggestedFollowups,
      modelLatencyMs,
      totalResponseMs,
      iterations,
      unanswered: unanswered === 1,
    },
  };
}
