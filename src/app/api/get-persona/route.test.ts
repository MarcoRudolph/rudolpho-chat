import assert from 'node:assert/strict';
import test from 'node:test';
import { NextRequest } from 'next/server';
import { normalizePersona } from '@/lib/persona/personaAi';
import { normalizePersonaSkills, resolveActiveSkills, type PersonaSkills } from '@/lib/persona/personaSkills';
import { installSupabasePersonasStub, type StoredPersonaRow } from '@/lib/testing/supabasePersonasStub';
import { PATCH } from '../edit-persona/route';
import { GET } from './route';

// Spec 8, AC6 and AC11: the editor loads `normalizePersonaSkills(persona.skills)` from this route,
// a reply uses `normalizePersona(row).skills`. Both must name the same three values for every
// stored shape. The `personas` table lives in memory (supabasePersonasStub); no test reaches a
// database or the network.

const USER_ID = '00000000-0000-4000-8000-000000000001';
const OTHER_USER_ID = '00000000-0000-4000-8000-000000000002';
const PERSONA_ID = 7;

type StoredData = Record<string, unknown>;
type GetBody = { error?: string; persona?: { skills?: unknown; personality?: { name?: unknown } } };

const personality = () => ({ name: 'Old name' });

const ALL_ON: PersonaSkills = { humanize: true, conversationContext: true, knowledgeAnswer: true };
const ALL_OFF: PersonaSkills = { humanize: false, conversationContext: false, knowledgeAnswer: false };

const rowWith = (data: StoredData, userId = USER_ID): StoredPersonaRow => ({ id: PERSONA_ID, userId, data });

function getRequest(): NextRequest {
  return new NextRequest(`https://example.test/api/get-persona?id=${PERSONA_ID}`, {
    headers: { authorization: 'Bearer test-bearer' },
  });
}

function patchRequest(data: StoredData): NextRequest {
  return new NextRequest('https://example.test/api/edit-persona', {
    method: 'PATCH',
    headers: { authorization: 'Bearer test-bearer', 'content-type': 'application/json' },
    body: JSON.stringify({ personaId: PERSONA_ID, userId: USER_ID, data }),
  });
}

/** The persona as the dashboard receives it. */
async function loadForEditor(): Promise<NonNullable<GetBody['persona']>> {
  const response = await GET(getRequest());
  const body = (await response.json()) as GetBody;
  assert.equal(response.status, 200);
  assert.ok(body.persona, 'the route answers with a persona');
  return body.persona;
}

function onlyRow(rows: StoredPersonaRow[]): StoredPersonaRow {
  const [row] = rows;
  assert.ok(row !== undefined && rows.length === 1, 'the table holds exactly one row');
  return row;
}

/** What a reply uses for the stored row. */
const replySkills = (data: unknown): PersonaSkills =>
  normalizePersona({ id: PERSONA_ID, data: data as StoredData }).skills;

const STORED_SHAPES: Array<{ name: string; data: StoredData; expected: PersonaSkills }> = [
  { name: '1 flat, no skills', data: { personality: personality() }, expected: ALL_ON },
  {
    name: '2 flat, one skill off',
    data: { personality: personality(), skills: { humanize: false } },
    expected: { ...ALL_ON, humanize: false },
  },
  {
    name: '3 flat, every skill off',
    data: {
      personality: personality(),
      skills: { humanize: false, conversationContext: false, knowledgeAnswer: false },
    },
    expected: ALL_OFF,
  },
  { name: '4 flat, skills is not an object', data: { personality: personality(), skills: 'yes' }, expected: ALL_ON },
  {
    name: '5 nested, one skill off',
    data: { data: { personality: personality(), skills: { knowledgeAnswer: false } } },
    expected: { ...ALL_ON, knowledgeAnswer: false },
  },
  {
    name: '6 nested skills and top-level skills: the nested value counts',
    data: {
      data: { personality: personality(), skills: { knowledgeAnswer: false } },
      skills: { humanize: false },
    },
    expected: { ...ALL_ON, knowledgeAnswer: false },
  },
  {
    name: '7 nested without skills, top-level skills: ignored by both',
    data: { data: { personality: personality() }, skills: { humanize: false } },
    expected: ALL_ON,
  },
  { name: '8 nested, no skills', data: { data: { personality: personality() } }, expected: ALL_ON },
];

test('editor and reply read the same skills for every stored shape', async (t) => {
  for (const shape of STORED_SHAPES) {
    await t.test(shape.name, async () => {
      const stub = installSupabasePersonasStub({ userId: USER_ID, rows: [rowWith(shape.data)] });
      try {
        const persona = await loadForEditor();

        const editor = normalizePersonaSkills(persona.skills); // what the dashboard loads
        const reply = replySkills(shape.data); // what the reply uses
        assert.deepEqual(editor, reply);
        assert.deepEqual(editor, shape.expected);
        assert.deepEqual(stub.unexpectedRequests, []);
      } finally {
        stub.restore();
      }
    });
  }
});

test('a stored false survives an edit without skills, in the editor and for the next paid reply', async () => {
  const stub = installSupabasePersonasStub({
    userId: USER_ID,
    rows: [
      rowWith({
        personality: personality(),
        productLinks: [],
        transparencyMode: true,
        skills: { humanize: true, conversationContext: false, knowledgeAnswer: true },
      }),
    ],
  });
  try {
    const edit = await PATCH(
      patchRequest({ personality: { name: 'New name' }, productLinks: [], transparencyMode: true })
    );
    assert.equal(edit.status, 200);

    const persona = await loadForEditor();
    assert.equal(normalizePersonaSkills(persona.skills).conversationContext, false);
    assert.equal(persona.personality?.name, 'New name');

    const stored = replySkills(onlyRow(stub.rows).data);
    assert.equal(resolveActiveSkills(stored, 'pro').conversationContext, false);
    assert.deepEqual(resolveActiveSkills(stored, 'free'), ALL_OFF);
    assert.deepEqual(stub.unexpectedRequests, []);
  } finally {
    stub.restore();
  }
});

test('an edit with skills is what the editor shows and the reply uses afterwards', async () => {
  const sent: PersonaSkills = { humanize: false, conversationContext: true, knowledgeAnswer: true };
  const stub = installSupabasePersonasStub({
    userId: USER_ID,
    rows: [
      rowWith({
        personality: personality(),
        productLinks: [],
        transparencyMode: true,
        skills: { humanize: true, conversationContext: false, knowledgeAnswer: true },
      }),
    ],
  });
  try {
    const edit = await PATCH(
      patchRequest({
        personality: { name: 'New name' },
        productLinks: [],
        transparencyMode: true,
        skills: sent,
      })
    );
    assert.equal(edit.status, 200);

    const persona = await loadForEditor();
    assert.deepEqual(normalizePersonaSkills(persona.skills), sent);

    const stored = replySkills(onlyRow(stub.rows).data);
    assert.deepEqual(resolveActiveSkills(stored, 'pro'), sent);
    assert.deepEqual(stub.unexpectedRequests, []);
  } finally {
    stub.restore();
  }
});

test('a persona of another user with the same id answers 404', async () => {
  const stub = installSupabasePersonasStub({
    userId: USER_ID,
    rows: [rowWith({ personality: personality(), skills: { humanize: false } }, OTHER_USER_ID)],
  });
  try {
    const response = await GET(getRequest());

    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: 'Persona not found' });
    assert.deepEqual(
      stub.requests.map((request) => new URL(request.url).searchParams.get('userId')),
      [`eq.${USER_ID}`]
    );
    assert.deepEqual(stub.unexpectedRequests, []);
  } finally {
    stub.restore();
  }
});
