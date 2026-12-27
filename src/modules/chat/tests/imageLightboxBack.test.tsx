import assert from 'node:assert/strict';

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, test } from 'vitest';

import '@/modules/i18n';
import ChatMessageImages from '@/modules/chat/transcript/ChatMessageImages';

const desktopWidth = window.innerWidth;
const isOpen = () => screen.queryByRole('dialog') !== null;

const openImage = () => {
  render(<ChatMessageImages images={[{ name: 'shot.png', data: 'data:image/png;base64,AAAA' }]} />);
  fireEvent.click(screen.getByRole('button'));
  assert.equal(isOpen(), true);
};

beforeEach(() => {
  window.innerWidth = 390;
  window.history.pushState({ chat: 'a' }, '');
});

afterEach(() => {
  window.innerWidth = desktopWidth;
});

test('back closes the image and stays in the chat', async () => {
  openImage();
  assert.deepEqual(window.history.state, { chat: 'a', openChatImage: 1 });
  act(() => window.history.back());
  await waitFor(() => assert.equal(isOpen(), false));
  assert.deepEqual(window.history.state, { chat: 'a' });
});

test('closing by a tap beside the image leaves no extra back press behind', async () => {
  openImage();
  fireEvent.click(screen.getByRole('dialog'));
  assert.equal(isOpen(), false);
  await waitFor(() => assert.deepEqual(window.history.state, { chat: 'a' }));
});

test('on desktop the history is left alone', () => {
  window.innerWidth = 1280;
  openImage();
  assert.deepEqual(window.history.state, { chat: 'a' });
});
