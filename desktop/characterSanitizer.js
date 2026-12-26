/**
 * Companion Desktop — SVG Asset Sanitizer
 *
 * Sanitizes local or downloaded SVG character assets before injecting them
 * into the Electron renderer DOM:
 *   - Strips <script>, <foreignObject>, <iframe>, <object>, <embed>
 *   - Strips inline event handlers (on*="...", on*='...')
 *   - Strips javascript:, vbscript:, and data:text/html URIs
 *   - Allows safe raster data:image/(png|jpeg|webp);base64 URIs inside <image>
 */

function sanitizeSvg(rawSvg) {
  if (typeof rawSvg !== "string") {
    throw new Error("SVG content must be a string");
  }
  const trimmed = rawSvg.trim();
  if (!/<svg[\s>]/i.test(trimmed)) {
    throw new Error("Invalid SVG asset: missing <svg> root element");
  }

  let safe = trimmed;
  // Remove XML/DOCTYPE declarations that can carry entity expansions
  safe = safe.replace(/<!DOCTYPE[\s\S]*?>/gi, "");
  // Remove dangerous executable or embedded-HTML elements
  safe = safe.replace(/<(script|foreignObject|iframe|object|embed|applet)\b[\s\S]*?<\/\1>/gi, "");
  safe = safe.replace(/<(script|foreignObject|iframe|object|embed|applet)\b[^>]*\/?>/gi, "");
  // Remove inline event handlers (onload, onclick, onmouseover, etc.)
  safe = safe.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
  // Neutralize javascript:/vbscript:/data:text/html in href/xlink:href/src attributes
  safe = safe.replace(
    /((?:xlink:)?href|src)\s*=\s*(["'])\s*(?:javascript:|vbscript:|data:(?!image\/(?:png|jpeg|jpg|webp);base64,))[^"']*\2/gi,
    '$1=$2#$2'
  );
  // Strip external <use href="http(s)://..."> references
  safe = safe.replace(/<use\b[^>]*?(?:xlink:)?href\s*=\s*(["'])\s*https?:\/\/[^"']*\1[^>]*\/?>/gi, "");

  return safe;
}

module.exports = { sanitizeSvg };
