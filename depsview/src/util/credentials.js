/**
 * Removes user names, passwords and tokens from an address before it is shown.
 * Example: "https://me:secret@corp.invalid/a.git?token=x" → "https://corp.invalid/a.git?…"
 * @param {string} url
 * @returns {string}
 */
export function hideCredentials(url) {
  return url
    .replace(/:\/\/[^/\s]*@/g, "://")
    .replace(/([?&])(?!(?:rev|tag|branch|subdirectory|egg)=)[^&#\s]+/g, "$1…");
}
