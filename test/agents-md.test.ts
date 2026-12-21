// The guide for agents (/agents.md, the noscript note, /.well-known/mcpl) names the home node and the scope of
// the instance it is served from, not fixed ones.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentIdentity, agentNote, agentsMarkdown } from '../src/agents-md.js';

test('the guide names this instance\'s own home node and the scope it asks for', () => {
  const id = agentIdentity({ issuers: [{ domain: 'id.example.org' }, { domain: 'second.example.org' }], audience: 'docs', requiredScopes: ['members:member'] });
  assert.deepEqual(id, { home: 'id.example.org', audience: 'docs', scopes: ['members:member'] });
  for (const text of [agentsMarkdown('https://docs.example.org', id), agentNote('https://docs.example.org', id, 'd1')]) {
    assert.ok(text.includes('https://id.example.org/agents.md'), text.slice(0, 200));
    assert.ok(text.includes('members:member'));
    assert.ok(!text.includes('id.animalabs.ai') && !text.includes('docs:use'));
  }
});

test('an instance that asks for no scope names none; one with no issuer set keeps the default home', () => {
  const id = agentIdentity({ issuers: [], audience: 'docs', requiredScopes: [] });
  assert.equal(id.home, 'id.animalabs.ai');
  assert.ok(!agentsMarkdown('https://docs.example.org', id).includes('with scope'));
  assert.ok(!agentNote('https://docs.example.org', id).includes('with scope'));
  const prod = agentIdentity({ issuers: [{ domain: 'id.animalabs.ai' }], audience: 'docs', requiredScopes: ['docs:use'] });
  assert.ok(agentsMarkdown('https://docs.animalabs.ai', prod).includes('for audience **`docs`** with scope **`docs:use`**, presented'));
  assert.ok(agentNote('https://docs.animalabs.ai', prod).includes('for audience "docs" with scope "docs:use".'));
});
