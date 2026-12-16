/** Use the same account-menu path as a person opening header preferences. */
export async function clickUserControl(page, selector) {
  if(!await page.locator('#user-menu').evaluate(element=>element.open))await page.locator('#user-menu>summary').click();
  await page.locator(selector).click();
}

/** Open a route of the five-space UI the way the bottom bar or rail does, or by hash for Advanced pages. */
export async function showRoute(page, route) {
  if(['home','telescopes','mounts','cameras','bridge'].includes(route))await page.locator('#nav-'+route).click();
  else await page.evaluate(hash=>{location.hash='#'+hash;},route);
}

/** Press one item of a device card's menu (edit, lock, move, night, nights, details, remove). */
export async function useCardMenu(page, id, item) {
  await page.locator(`#instrument-${id}-menu>summary`).click();
  await page.locator(`#instrument-${id}-menu-${item}`).click();
}

/** Touch one segment of "Your phone reaches the bridge through": the page asks, then saves at once. */
export async function chooseMode(page, mode) {
  page.once('dialog',dialog=>dialog.accept());
  await page.locator(`#connection-mode-segments [data-mode="${mode}"]`).click();
  await page.waitForFunction(mode=>state.config.connection_mode===mode,mode);
}

/** Pick an interface language through the header menu; the selector no longer exists. */
export async function chooseLocale(page, locale) {
  await clickUserControl(page, '#locale-menu summary');
  await page.locator(`#locale-options [data-locale="${locale}"]`).click();
  // Each language is its own catalog file since 1.3.0: wait until it is applied.
  await page.waitForFunction(tag=>BridgeI18n.locale===tag,locale);
}
