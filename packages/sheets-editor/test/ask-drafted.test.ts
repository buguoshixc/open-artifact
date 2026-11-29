import assert from 'node:assert/strict';
import { test } from 'node:test';
import { draftedText } from '@open-artifact/editor-kit';
import { askSentToChatWords, isAskTaken } from '../src/messages/charts.ts';

test('a chart ask put in the conversation for the person to send says so, in the other editors’ words', () => {
  // The shared drafted words in either language: the page follows its own.
  const shared = [draftedText(undefined, false).sent, draftedText(undefined, true).sent];
  assert.ok(shared.includes(askSentToChatWords('drafted')));
  assert.equal(askSentToChatWords('taken'), 'Continue in your chat with Agent.');
  assert.ok(isAskTaken('drafted') && isAskTaken('taken'));
  assert.ok(!isAskTaken('failed') && !isAskTaken(null));
});
