/**
 * DSK-33: a failed transfer is classified by the relay's HTTP status and error
 * code, or by the kind of error, never by the words in its message. A relay
 * that rewords a message no longer turns a clear cause into raw text.
 */
import { describe, expect, it } from 'vitest';
import { RelayError } from '../api/relayClient';
import { AssetUploadError, TransferTimeoutError, transferErrorCode, transferErrorText } from './transferErrors';
import { asNetworkError } from '../platform/relayFetch.tauri';

const relay = (status: number, message = 'whatever the relay says today', body?: unknown) =>
  new RelayError(status, '/api/docs/d1', message, body);

describe('classifying a transfer failure (DSK-33)', () => {
  it('reads a relay refusal by its status, whatever its wording', () => {
    expect(transferErrorCode(relay(401))).toBe('unauthorized');
    expect(transferErrorCode(relay(403))).toBe('forbidden');
    expect(transferErrorCode(relay(404))).toBe('not_found');
    expect(transferErrorCode(relay(409))).toBe('version_conflict');
    expect(transferErrorCode(relay(410))).toBe('deleted');
    expect(transferErrorCode(relay(413))).toBe('too_large');
    expect(transferErrorCode(relay(507))).toBe('storage_full');
    expect(transferErrorCode(relay(503))).toBe('server');
    expect(transferErrorCode(relay(400))).toBe('unknown');
  });

  it("reads the relay's own error code when its body carries one", () => {
    expect(transferErrorCode(relay(400, 'x', { errorCode: 'VERSION_CONFLICT' }))).toBe('version_conflict');
    expect(transferErrorCode(relay(400, 'x', { error_code: 'DOC_TOO_LARGE' }))).toBe('too_large');
  });

  it('a fetch that never reached the relay is a network failure; the deadline is a timeout', () => {
    expect(transferErrorCode(new TypeError('Failed to fetch'))).toBe('network');
    expect(transferErrorCode(new TransferTimeoutError('Server sync timed out'))).toBe('timeout');
  });

  it("a file that couldn't be uploaded with the document has its own cause", () => {
    expect(transferErrorCode(new AssetUploadError('Failed to upload 1 of 3 asset(s)'))).toBe('files_failed');
    expect(transferErrorText('Failed to upload 1 of 3 asset(s)', 'files_failed')).toMatch(/files couldn't be uploaded/);
  });

  it("the desktop's network failure reads as the web's (a TypeError), and an abort stays an abort", () => {
    expect(transferErrorCode(asNetworkError('error sending request for url (https://relay.test/api)'))).toBe('network');
    expect(transferErrorCode(asNetworkError(new Error('connection refused')))).toBe('network');
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    expect(asNetworkError(abort)).toBe(abort);
  });

  it('never guesses from the words of a plain message', () => {
    expect(transferErrorCode(new Error('HTTP 401 token expired'))).toBe('unknown');
    expect(transferErrorCode('409 version conflict')).toBe('unknown');
  });
});

describe("what the user is told (DSK-33)", () => {
  it('the text for a known cause, and the message itself otherwise', () => {
    expect(transferErrorText('anything', 'unauthorized')).toMatch(/sign in again/i);
    expect(transferErrorText('anything', 'version_conflict')).toMatch(/changed since/i);
    expect(transferErrorText('anything', 'timeout')).toMatch(/in time/i);
    expect(transferErrorText('weird relay glitch 555', 'unknown')).toBe('weird relay glitch 555');
    expect(transferErrorText('weird relay glitch 555', undefined)).toBe('weird relay glitch 555');
    expect(transferErrorText(undefined, undefined)).toBe('Unknown error');
  });
});
