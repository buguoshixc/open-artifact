import assert from 'node:assert/strict';
import { test } from 'node:test';
import { draftedText } from '@open-artifact/editor-kit';
import { askStatusLabel } from '../src/collab/ask-status.ts';

test('a request drafted into the conversation is labelled as waiting for the person to send it', () => {
  // The Shell's label in either language: the page follows its own.
  const shared = [draftedText(undefined, false).label, draftedText(undefined, true).label];
  assert.ok(shared.includes(askStatusLabel('delivered', true, true)));
  assert.equal(askStatusLabel('delivered', true), 'Sent');
  assert.equal(askStatusLabel('queued', false, true), 'Queued for its next turn', 'only a delivered request is drafted');
});
