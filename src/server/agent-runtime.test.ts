import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tempDbFile = path.join(
  os.tmpdir(),
  `kresna-agent-test-${Date.now()}-${Math.random().toString(16).slice(2)}.db`
);
process.env.KRESNA_DB_PATH = tempDbFile;

test('Azure OpenAI URL builders format deployment and embeddings endpoints cleanly', async () => {
  const { buildAzureOpenAIChatUrl, buildAzureOpenAIEmbeddingsUrl } = await import('./llm-gateway.ts');
  const chatUrl = buildAzureOpenAIChatUrl({
    endpoint: 'https://my-kresna-res.openai.azure.com/',
    deployment: 'gpt-4o-mini',
    apiVersion: '2024-10-21',
  });
  assert.equal(
    chatUrl,
    'https://my-kresna-res.openai.azure.com/openai/deployments/gpt-4o-mini/chat/completions?api-version=2024-10-21'
  );

  const embedUrl = buildAzureOpenAIEmbeddingsUrl({
    endpoint: 'https://my-kresna-res.openai.azure.com',
    deployment: 'text-embedding-3-small',
    apiVersion: '2024-10-21',
  });
  assert.equal(
    embedUrl,
    'https://my-kresna-res.openai.azure.com/openai/deployments/text-embedding-3-small/embeddings?api-version=2024-10-21'
  );
});

test('SSRF guard blocks private localhost and RFC1918 IP addresses', async () => {
  const { assertSafeExternalUrl } = await import('./ssrf.ts');
  await assert.rejects(() => assertSafeExternalUrl('http://127.0.0.1:8080/internal'), /SSRF/i);
  await assert.rejects(() => assertSafeExternalUrl('http://10.0.0.5/api'), /SSRF/i);
  await assert.rejects(() => assertSafeExternalUrl('http://192.168.1.10/status'), /SSRF/i);
  const safe = await assertSafeExternalUrl('https://api.example.com/v1/status');
  assert.equal(safe.hostname, 'api.example.com');
});

test('runAgentTurn executes Azure OpenAI tool calls, retains conversation memory, and emits CS followups', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(`${tempDbFile}${suffix}`)) {
        fs.rmSync(`${tempDbFile}${suffix}`, { force: true });
      }
    }
  });

  const { getDb } = await import('./db.ts');
  const { encryptSecret } = await import('./crypto.ts');
  const { ingestManualKnowledgeRecord } = await import('./knowledge-pipeline.ts');
  const { runAgentTurn } = await import('./agent-runtime.ts');
  const { loadConversationMemory } = await import('./agent-memory.ts');

  const db = getDb();
  const ws = db.prepare(`SELECT id FROM workspaces LIMIT 1`).get() as { id: string };
  const botRow = db
    .prepare(`SELECT * FROM chatbots WHERE chatbot_type = 'knowledge_faq' LIMIT 1`)
    .get() as Record<string, unknown>;

  await ingestManualKnowledgeRecord({
    workspaceId: ws.id,
    chatbotId: String(botRow.id),
    title: 'UJP Waiting Process From SAP',
    sourceType: 'faq',
    content: [
      'Q: UJP tidak cair atau pending.',
      'A: Beberapa penyebab yang sering terjadi:',
      '- Status masih Waiting Process From SAP.',
      '- Rekening bank driver bermasalah atau nama tidak sesuai.',
      '- POD belum di-approve di menu Operation.',
    ].join('\n'),
  });

  await ingestManualKnowledgeRecord({
    workspaceId: ws.id,
    chatbotId: String(botRow.id),
    title: 'Mengapa nomor kontrak kosong?',
    sourceType: 'faq',
    content: 'Contract No hanya muncul untuk unit bertipe Dedicated. Untuk unit Non-Dedicated, kolom Contract No memang kosong.',
  });

  // Mock Azure OpenAI chat completion response
  let capturedApiKeyHeader = '';
  let capturedPromptSystem = '';
  let mockReply =
    'Saya bantu cek ya. Biasanya UJP tertahan karena status masih Waiting Process From SAP atau POD belum di-approve.\n\nSaat ini di menu Finance -> UJP Monitoring, status yang tampil apa?';
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const hdrs = (init?.headers || {}) as Record<string, string>;
    capturedApiKeyHeader = hdrs['api-key'] || '';
    const body = JSON.parse(String(init?.body || '{}')) as {
      messages?: Array<{ role: string; content: string }>;
    };
    capturedPromptSystem = body.messages?.[0]?.content || '';
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: mockReply } }],
        usage: { prompt_tokens: 120, completion_tokens: 45 },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  }) as typeof fetch;

  const azureConn = {
    id: 'azure-test-conn',
    provider: 'azure_openai',
    auth_mode: 'byok',
    encrypted_api_key: encryptSecret('test-azure-secret-key'),
    endpoint: 'https://demo-azure.openai.azure.com',
    default_model: 'gpt-4o-mini',
    capabilities_json: JSON.stringify({ apiVersion: '2024-10-21' }),
  };

  const turn = await runAgentTurn({
    workspaceId: ws.id,
    chatbot: {
      id: String(botRow.id),
      workspace_id: ws.id,
      public_bot_id: String(botRow.public_bot_id),
      name: String(botRow.name),
      purpose: String(botRow.purpose),
      preset: 'customer_support',
      chatbot_type: 'knowledge_faq',
      language: 'Indonesian',
      style: String(botRow.style),
      escalation_mode: String(botRow.escalation_mode),
      system_instructions: '',
      welcome_message: '',
      model_connection_id: azureConn.id,
      model_id: 'gpt-4o-mini',
      max_output_tokens: 1024,
    },
    connection: azureConn,
    userMessage: 'UJP saya belum cair padahal sudah diajukan',
    channelType: 'playground',
    externalUserId: 'tester@kresna.local',
  });

  assert.equal(capturedApiKeyHeader, 'test-azure-secret-key');
  assert.match(capturedPromptSystem, /PROGRESSIVE DISCLOSURE/i);
  assert.match(capturedPromptSystem, /DIAGNOSTIC_MULTICAUSE/);
  assert.match(turn.assistantMessage.content, /Waiting Process From SAP/);
  assert.ok(turn.trace.retrievalSources.length > 0);
  assert.ok(turn.assistantMessage.suggestedFollowups.length > 0);

  const mem = loadConversationMemory(turn.conversationId);
  assert.match(mem.summary, /UJP saya belum cair/);

  // Short factual QnA should emit DIRECT_SHORT directive and NO forced follow-up suggestions
  mockReply = 'Contract No hanya terisi untuk unit bertipe Dedicated, sehingga untuk unit Non-Dedicated kolom tersebut memang dibiarkan kosong.';
  const shortTurn = await runAgentTurn({
    workspaceId: ws.id,
    chatbot: {
      id: String(botRow.id),
      workspace_id: ws.id,
      public_bot_id: String(botRow.public_bot_id),
      name: String(botRow.name),
      purpose: String(botRow.purpose),
      preset: 'customer_support',
      chatbot_type: 'knowledge_faq',
      language: 'Indonesian',
      style: String(botRow.style),
      escalation_mode: String(botRow.escalation_mode),
      system_instructions: '',
      welcome_message: '',
      model_connection_id: azureConn.id,
      model_id: 'gpt-4o-mini',
      max_output_tokens: 1024,
    },
    connection: azureConn,
    userMessage: 'Kenapa nomor kontrak kosong?',
    channelType: 'playground',
    externalUserId: 'tester@kresna.local',
  });
  assert.match(capturedPromptSystem, /DIRECT_SHORT/);
  assert.equal(shortTurn.assistantMessage.suggestedFollowups.length, 0);
});
