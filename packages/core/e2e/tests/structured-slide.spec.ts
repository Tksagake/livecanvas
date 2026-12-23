import { expect, test } from '@playwright/test';

const slideId = 'structured-e2e';

const patch = {
  protocolVersion: 1 as const,
  patchId: 'structured-e2e-patch',
  baseVersion: 0,
  actor: 'ai' as const,
  complete: true,
  operations: [
    {
      id: 'structured-e2e-operation',
      kind: 'add' as const,
      component: {
        id: 'structured-note',
        kind: 'text' as const,
        props: { text: 'Draft from provider' },
        owner: 'ai' as const,
      },
    },
  ],
};

test('structured slide route receives realtime patches and supports history', async ({
  page,
  request,
}) => {
  await request.delete(`/__live/slides/${slideId}`);
  try {
    const initial = await request.get(`/__live/slides/${slideId}`);
    expect(initial.ok()).toBe(true);

    await page.goto(`/s/${slideId}/structured`);
    await expect(page.locator('[data-slide-patch-version="0"]')).toBeVisible();

    const applied = await request.post(`/__live/slides/${slideId}/patches`, {
      data: { patch },
    });
    expect(applied.ok()).toBe(true);
    await expect(page.locator('[data-slide-patch-version="1"]')).toBeVisible();
    await expect(page.getByText('Draft from provider')).toBeVisible();

    await page.getByRole('button', { name: 'Undo' }).click();
    await expect(page.locator('[data-slide-patch-version="0"]')).toBeVisible();
    await expect(page.getByText('Draft from provider')).toHaveCount(0);

    await page.getByRole('button', { name: 'Redo' }).click();
    await expect(page.locator('[data-slide-patch-version="1"]')).toBeVisible();
    await expect(page.getByText('Draft from provider')).toBeVisible();
  } finally {
    await request.delete(`/__live/slides/${slideId}`);
  }
});
