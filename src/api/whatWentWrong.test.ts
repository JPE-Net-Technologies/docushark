import { describe, expect, it } from 'vitest';
import { RelayError } from './relayClient';
import { WebClientError } from './webClient';
import { whatWentWrong, whatWentWrongWithDocument } from './whatWentWrong';

const UNREACHABLE = 'DocuShark can’t be reached. Check your connection and try again.';
const SIGNED_OUT = 'You’re signed out of the workspace. Sign in again.';
const server = (status: number, said = 'refused: ws=9f doc=3') => new RelayError(status, '/api/docs/3', said);

describe('what to say when a call about a document failed', () => {
  it.each<[string, unknown, string]>([
    ['there’s no connection', new TypeError('Failed to fetch'), UNREACHABLE],
    ['no answer comes in time', server(504, 'Request timed out after 30000ms'), UNREACHABLE],
    ['the session is over', server(401), SIGNED_OUT],
    ['the server can’t tell yet who is asking', server(401, 'jwks unavailable (fail-open grace expired)'), 'Try again.'],
    ['it’s refused', server(403), 'Only its owner can.'],
    ['the document is deleted', server(410), 'This document has been deleted.'],
    ['the server says something for developers', server(500), 'Try again.'],
    ['anything else', new Error('no'), 'Try again.'],
    ['the website was asked, and can’t be reached', new WebClientError(0, 'network_error', 'Failed to fetch'), UNREACHABLE],
    ['the website refuses it', new WebClientError(403, 'forbidden'), 'Only its owner can.'],
  ])('%s', (_, error, said) => {
    expect(whatWentWrongWithDocument(error, 'Try again.', 'Only its owner can.')).toBe(said);
  });
});

it('a refusal by the website is about being in the workspace, unless the caller says otherwise', () => {
  const refusal = new WebClientError(403, 'forbidden');
  expect(whatWentWrong(refusal, 'Try again.')).toBe('You aren’t in this workspace any more.');
  expect(whatWentWrong(refusal, 'Try again.', 'Only its owner can.')).toBe('Only its owner can.');
});
