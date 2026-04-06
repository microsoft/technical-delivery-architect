/* ============================================================
   Draw.io diagram helpers — generates embeddable draw.io URLs
   from raw draw.io XML content using the same compression
   approach as @drawio/mcp (pako deflateRaw + base64).
   ============================================================ */

const pako = require("pako");

/**
 * Encode draw.io XML into a compressed string suitable for
 * embedding in a draw.io viewer/editor URL.
 *
 * @param {string} xml — raw draw.io mxGraphModel XML
 * @returns {string} — deflated + base64-encoded string
 */
function encodeDrawioXml(xml) {
  const compressed = pako.deflateRaw(xml, { to: "string", level: 9 });
  return Buffer.from(compressed, "binary").toString("base64");
}

/**
 * Build a draw.io viewer URL that renders the diagram in
 * read-only lightbox mode.
 *
 * @param {string} xml — raw draw.io mxGraphModel XML
 * @returns {string} — full viewer URL
 */
function buildViewerUrl(xml) {
  const encoded = encodeDrawioXml(xml);
  return `https://viewer.diagrams.net/?lightbox=1&highlight=0000ff&nav=1&title=Architecture#R${encoded}`;
}

/**
 * Build a draw.io editor URL for opening / editing the diagram.
 *
 * @param {string} xml — raw draw.io mxGraphModel XML
 * @returns {string} — full editor URL
 */
function buildEditorUrl(xml) {
  const encoded = encodeDrawioXml(xml);
  return `https://embed.diagrams.net/?embed=1&spin=1&proto=json&title=Architecture#R${encoded}`;
}

module.exports = { encodeDrawioXml, buildViewerUrl, buildEditorUrl };
