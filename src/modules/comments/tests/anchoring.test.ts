import assert from 'node:assert/strict';

import { test } from 'vitest';

import { createQuoteAnchor, findAnchorRange } from '@/modules/comments/anchoring';

/**
 * A comment is anchored by the passage it quotes, so it has to find the same
 * passage again after a re-render, pick the right one of two repeats, and
 * report a passage that is gone.
 */

function render(html: string): HTMLElement {
  const container = document.createElement('div');
  container.innerHTML = html;
  document.body.appendChild(container);
  return container;
}

function selectText(container: HTMLElement, text: string, occurrence = 0): Range {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let seen = 0;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    let at = node.nodeValue?.indexOf(text) ?? -1;
    while (at >= 0) {
      if (seen++ === occurrence) {
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + text.length);
        return range;
      }
      at = node.nodeValue?.indexOf(text, at + 1) ?? -1;
    }
  }
  throw new Error(`"${text}" not found`);
}

test('a selection across elements finds its passage again in a fresh render', () => {
  const html = '<h2>Step one</h2><p>Add the <code>comments</code> table to the schema.</p>';
  const first = render(html);
  const range = document.createRange();
  range.setStart(selectText(first, 'the ').startContainer, 4);
  range.setEnd(selectText(first, ' table').endContainer, 6);
  const anchor = createQuoteAnchor(first, range);
  assert.equal(anchor?.exact, 'the comments table');

  const second = render(html);
  assert.equal(findAnchorRange(second, anchor!)?.toString(), 'the comments table');
});

test('of two equal passages, the one with matching surroundings is picked', () => {
  const container = render('<p>Run the tests first.</p><p>Then run the tests again.</p>');
  const anchor = createQuoteAnchor(container, selectText(container, 'the tests', 1));
  const found = findAnchorRange(container, anchor!);
  assert.equal(found?.toString(), 'the tests');
  assert.equal(found?.startContainer.parentElement?.textContent, 'Then run the tests again.');
});

test('a passage that no longer exists finds nothing', () => {
  const container = render('<p>Keep the old button.</p>');
  const anchor = createQuoteAnchor(container, selectText(container, 'old button'));
  assert.equal(findAnchorRange(render('<p>Keep the new switch.</p>'), anchor!), null);
});
