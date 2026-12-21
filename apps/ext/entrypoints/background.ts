// Clicking the toolbar icon opens the wallet in the browser's side panel, full height beside the page,
// instead of a popup.
export default defineBackground(() => {
  void browser.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true });
});
