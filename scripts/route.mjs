export async function view(page, route) {
  if (await page.locator('.studio[data-view="' + route + '"]').count()) return;
  await page.locator('.rail a[href="#' + route + '"]').click();
  await page.locator('.studio[data-view="' + route + '"]').waitFor();
}
