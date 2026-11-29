/** Turns raw SDK errors into short messages a visitor can understand. */
export function friendlyError(msg = "") {
  const s = String(msg);
  if (/LanguageModel API not available|api-not-enabled/i.test(s)) return "on-device model not available in this browser";
  if (/App Check|401|403/i.test(s)) return "cloud blocked: App Check token missing (use Set test token)";
  if (/network|failed to fetch|offline/i.test(s)) return "network unavailable";
  return s.slice(0, 120);
}
