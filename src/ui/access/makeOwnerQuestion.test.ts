import { describe, expect, it } from 'vitest';
import { makeOwnerQuestion, type OwnerNow } from './makeOwnerQuestion';

const chloe = (over: Partial<Extract<OwnerNow, { who: 'somebody' }>> = {}): OwnerNow => ({
  who: 'somebody',
  name: 'Chloé',
  left: false,
  afterwards: 'none',
  ...over,
});

describe('the question before somebody else becomes a document’s owner', () => {
  it.each<[string, OwnerNow, string, string | undefined]>([
    [
      'your own',
      { who: 'you', afterwards: 'editor' },
      'Ben becomes this document’s owner instead of you.',
      'You can still edit it, but no longer share, publish or delete it. Only Ben or the workspace’s owner can make you its owner again.',
    ],
    [
      'your own, in your workspace',
      { who: 'you', afterwards: 'owner' },
      'Ben becomes this document’s owner instead of you.',
      'You can still manage it, because you own the workspace.',
    ],
    [
      'somebody else’s',
      chloe(),
      'Ben becomes this document’s owner instead of Chloé.',
      'Chloé can’t open it any more, unless you share it with them.',
    ],
    [
      'somebody else’s, shared with them as well, to edit',
      chloe({ afterwards: 'editor' }),
      'Ben becomes this document’s owner instead of Chloé.',
      'Chloé can still edit it, but no longer share, publish or delete it.',
    ],
    [
      'or to read',
      chloe({ afterwards: 'viewer' }),
      'Ben becomes this document’s owner instead of Chloé.',
      'Chloé can still open it, but no longer change it.',
    ],
    [
      'the document of somebody who has left',
      chloe({ left: true }),
      'Ben becomes this document’s owner instead of Chloé.',
      'Chloé has left the workspace, so nothing changes for them.',
    ],
    [
      'the document of somebody nobody knows by name',
      chloe({ name: null }),
      'Ben becomes this document’s owner.',
      'Its owner until now can’t open it any more, unless you share it with them.',
    ],
    [
      'one without an owner, which the whole workspace has until then',
      { who: 'nobody' },
      'Ben becomes this document’s owner.',
      'Everybody in the workspace can open it now. After this, only the people listed here can.',
    ],
    ['one an integration made', { who: 'integration' }, 'Ben becomes this document’s owner.', undefined],
  ])('%s', (_, now, message, details) => {
    const question = makeOwnerQuestion('Ben', now, false);
    expect(question).toMatchObject({ title: 'Make Ben the owner?', message, confirmLabel: 'Make owner' });
    expect(question.details).toBe(details);
  });

  it('says that unsaved changes are lost, where they can’t be saved afterwards', () => {
    const lost = 'The changes you haven’t saved here are lost.';
    expect(makeOwnerQuestion('Ben', { who: 'you', afterwards: 'editor' }, true).details).toContain(lost);
    expect(makeOwnerQuestion('Ben', { who: 'you', afterwards: 'owner' }, true).details).not.toContain(lost);
    expect(makeOwnerQuestion('Ben', chloe(), true).details).not.toContain(lost);
  });
});
