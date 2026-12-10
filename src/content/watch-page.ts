chrome.runtime.onMessage.addListener((message: unknown, sender, sendResponse) => {
  if (
    sender.id !== chrome.runtime.id
    || !message
    || typeof message !== 'object'
    || !('type' in message)
    || message.type !== 'watch-video-identity'
  ) {
    return;
  }

  const url = new URL(location.href);
  const videoId = url.pathname === '/watch' ? url.searchParams.get('v') : null;
  sendResponse({ videoId: videoId && /^[A-Za-z0-9_-]{11}$/.test(videoId) ? videoId : null });
});
