import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { normalizePersonaSkills, readStoredSkills, resolveActiveSkills } from '@/lib/persona/personaSkills';
import { installSupabasePersonasStub, type StoredPersonaRow } from '@/lib/testing/supabasePersonasStub';
import { PATCH } from './route';

// Spec 5.9 / AC11: an edit without `skills` keeps the stored choice. The `personas` table lives
// in memory (supabasePersonasStub); no test reaches a database or the network.

const USER_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_USER_ID = '00000000-0000-4000-8000-000000000002';
const PERSONA_ID = 7;

type RouteBody = { error?: string; details?: string; persona?: StoredPersonaRow };

const storedSkills = () => ({ humanize: true, conversationContext: false, knowledgeAnswer: true });

/** A persona that saved a choice: one skill is deliberately off. */
const rowWithSkills = (userId = USER_ID): StoredPersonaRow => ({
  id: PERSONA_ID,
  userId,
  data: { personality: { name: 'Old name' }, skills: storedSkills() },
});

/** A persona from before skills existed. */
const rowWithoutSkills = (): StoredPersonaRow => ({
  id: PERSONA_ID,
  userId: USER_ID,
  data: { personality: { name: 'Old name' } },
});

/** What the dashboard from before skills sends: no `skills` key at all. */
const editWithoutSkills = () => ({
  personality: { name: 'New name' },
  productLinks: [],
  transparencyMode: true,
});

function patchRequest(body: Record<string, unknown>): NextRequest {
  return new NextRequest('https://example.test/api/edit-persona', {
    method: 'PATCH',
    headers: { authorization: 'Bearer test-bearer', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** Runs the route with `console.error` muted: the failure paths log on purpose. */
async function patchQuietly(body: Record<string, unknown>): Promise<Response> {
  const originalError = console.error;
  console.error = () => {};
  try {
    return await PATCH(patchRequest(body));
  } finally {
    console.error = originalError;
  }
}

function onlyRow(rows: StoredPersonaRow[]): StoredPersonaRow {
  const [row] = rows;
  assert.ok(row !== undefined && rows.length === 1, 'the table holds exactly one row');
  return row;
}

const methodsOf = (requests: Array<{ method: string }>) => requests.map((request) => request.method);

test('edit without skills keeps the stored skills next to the incoming data', async () => {
  const stub = installSupabasePersonasStub({ userId: USER_ID, rows: [rowWithSkills()] });
  try {
    const data = editWithoutSkills();
    const response = await PATCH(patchRequest({ personaId: PERSONA_ID, userId: USER_ID, data }));
    const body = (await response.json()) as RouteBody;

    assert.equal(response.status, 200);
    const row = onlyRow(stub.rows);
    assert.deepEqual(row.data, { ...data, skills: storedSkills() });
    assert.deepEqual(body.persona, row);
    // A stored `false` is still `false` for the next paid reply.
    const active = resolveActiveSkills(normalizePersonaSkills(readStoredSkills(row.data)), 'pro');
    assert.equal(active.conversationContext, false);
    assert.deepEqual(stub.unexpectedRequests, []);
  } finally {
    stub.restore();
  }
});

test('edit with skills stores the skills that were sent', async () => {
  const stub = installSupabasePersonasStub({ userId: USER_ID, rows: [rowWithSkills()] });
  try {
    const data = {
      ...editWithoutSkills(),
      skills: { humanize: true, conversationContext: true, knowledgeAnswer: true },
    };
    const response = await PATCH(patchRequest({ personaId: PERSONA_ID, userId: USER_ID, data }));

    assert.equal(response.status, 200);
    assert.deepEqual(onlyRow(stub.rows).data, data);
    assert.deepEqual(stub.unexpectedRequests, []);
  } finally {
    stub.restore();
  }
});

test('edit without skills of a persona that never stored skills adds no skills key', async () => {
  const stub = installSupabasePersonasStub({ userId: USER_ID, rows: [rowWithoutSkills()] });
  try {
    const data = editWithoutSkills();
    const response = await PATCH(patchRequest({ personaId: PERSONA_ID, userId: USER_ID, data }));

    assert.equal(response.status, 200);
    const stored = onlyRow(stub.rows).data as Record<string, unknown>;
    assert.deepEqual(stored, data);
    assert.equal('skills' in stored, false);
    assert.deepEqual(stub.unexpectedRequests, []);
  } finally {
    stub.restore();
  }
});

test('skills sent by hand are stored without any plan lookup', async () => {
  const stub = installSupabasePersonasStub({ userId: USER_ID, rows: [rowWithoutSkills()] });
  try {
    const data = {
      ...editWithoutSkills(),
      skills: { humanize: false, conversationContext: true, knowledgeAnswer: false },
    };
    const response = await PATCH(patchRequest({ personaId: PERSONA_ID, userId: USER_ID, data }));

    assert.equal(response.status, 200);
    assert.deepEqual(onlyRow(stub.rows).data, data);
    // The helper refuses and records everything except auth and personas.
    assert.deepEqual(stub.unexpectedRequests, []);
    assert.ok(stub.requests.length > 0);
    for (const request of stub.requests) {
      assert.equal(new URL(request.url).pathname, '/rest/v1/personas');
    }
  } finally {
    stub.restore();
  }
});

test('a persona of another user with the same id is neither read nor written', async () => {
  const foreignRow = rowWithSkills(OTHER_USER_ID);
  const before = structuredClone(foreignRow);
  const stub = installSupabasePersonasStub({ userId: USER_ID, rows: [foreignRow] });
  try {
    const response = await patchQuietly({ personaId: PERSONA_ID, userId: USER_ID, data: editWithoutSkills() });
    const body = (await response.json()) as RouteBody;

    assert.equal(response.status, 500);
    assert.equal(body.error, 'Failed to edit persona');
    assert.ok(!methodsOf(stub.requests).includes('PATCH'));
    assert.deepEqual(onlyRow(stub.rows), before);
    assert.deepEqual(stub.unexpectedRequests, []);
  } finally {
    stub.restore();
  }
});

test('a failed read answers 500 and writes nothing', async () => {
  const row = rowWithSkills();
  const before = structuredClone(row);
  const stub = installSupabasePersonasStub({ userId: USER_ID, rows: [row], failRead: true });
  try {
    const response = await patchQuietly({ personaId: PERSONA_ID, userId: USER_ID, data: editWithoutSkills() });
    const body = (await response.json()) as RouteBody;

    assert.equal(response.status, 500);
    assert.equal(body.error, 'Failed to edit persona');
    assert.ok(!methodsOf(stub.requests).includes('PATCH'));
    assert.deepEqual(onlyRow(stub.rows), before);
    assert.deepEqual(stub.unexpectedRequests, []);
  } finally {
    stub.restore();
  }
});

test('the route reads once and then writes once, both filtered by id and userId', async () => {
  const stub = installSupabasePersonasStub({ userId: USER_ID, rows: [rowWithSkills()] });
  try {
    const response = await PATCH(
      patchRequest({ personaId: PERSONA_ID, userId: USER_ID, data: editWithoutSkills() })
    );

    assert.equal(response.status, 200);
    assert.deepEqual(methodsOf(stub.requests), ['GET', 'PATCH']);
    for (const request of stub.requests) {
      const params = new URL(request.url).searchParams;
      assert.equal(params.get('id'), `eq.${PERSONA_ID}`);
      assert.equal(params.get('userId'), `eq.${USER_ID}`);
    }
    assert.deepEqual(stub.unexpectedRequests, []);
  } finally {
    stub.restore();
  }
});

test('a missing personaId or missing data answers 400 without touching personas', async () => {
  const row = rowWithSkills();
  const before = structuredClone(row);
  const stub = installSupabasePersonasStub({ userId: USER_ID, rows: [row] });
  try {
    const noPersonaId = await PATCH(patchRequest({ userId: USER_ID, data: editWithoutSkills() }));
    assert.equal(noPersonaId.status, 400);
    assert.deepEqual(await noPersonaId.json(), { error: 'Missing personaId or data' });

    const noData = await PATCH(patchRequest({ personaId: PERSONA_ID, userId: USER_ID }));
    assert.equal(noData.status, 400);
    assert.deepEqual(await noData.json(), { error: 'Missing personaId or data' });

    assert.deepEqual(stub.requests, []);
    assert.deepEqual(onlyRow(stub.rows), before);
    assert.deepEqual(stub.unexpectedRequests, []);
  } finally {
    stub.restore();
  }
});
