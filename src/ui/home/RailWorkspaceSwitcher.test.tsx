import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { CloudSignInHost } from '../cloud/CloudSignInHost';
import { useCloudSignInStore } from '../cloud/cloudSignInStore';
import { RailWorkspaceSwitcher } from './RailWorkspaceSwitcher';

afterEach(() => {
  cleanup();
  useCloudSignInStore.getState().close();
});

describe('the workspace menu', () => {
  it('has the keyboard again when the sign-in window it opened closes', async () => {
    render(
      <>
        <RailWorkspaceSwitcher signedIn={false} isConnectedToHost={false} onOpenWebAccount={vi.fn()} />
        <CloudSignInHost />
      </>,
    );
    const menu = screen.getByTitle('Sign in to DocuShark Cloud');
    fireEvent.click(menu);
    const item = screen.getByRole('menuitem', { name: 'Sign in to DocuShark Cloud' });
    item.focus();
    fireEvent.click(item);
    fireEvent.click(await screen.findByLabelText('Close'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(menu);
  });
});
