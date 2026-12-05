// Keep microphone requests inside the video page matches declared by the extension.
function lmShadowSender(sender) {
  if (!sender?.tab || sender.frameId !== 0 || typeof sender.url !== "string") return false;
  let url;
  try { url = new URL(sender.url); } catch (_) { return false; }
  if (url.protocol !== "https:") return false;
  if (/^(?:(?:www|m)\.)?youtube\.com$/.test(url.hostname)) return /^\/(?:watch|shorts\/[^/]+)$/.test(url.pathname);
  if (/^(?:www\.)?primevideo\.com$/.test(url.hostname)) return true;
  return /(?:^|\.)amazon\.(?:com|co\.jp|co\.uk|de|fr|ca|com\.au|in|it|es|com\.mx|com\.br|sg)$/.test(url.hostname) &&
    url.pathname.startsWith("/gp/video/");
}
