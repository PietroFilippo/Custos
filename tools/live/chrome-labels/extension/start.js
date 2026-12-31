document.getElementById('start').addEventListener('click', async () => {
  const tab = await chrome.tabs.getCurrent();
  await chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  await chrome.tabs.update(tab.id, { url: 'https://x.com/home' });
});
