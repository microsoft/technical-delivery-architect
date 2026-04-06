/* ============================================================
   Meetings routes — powered by Work IQ MCP protocol.
   No direct Graph API calls or token management needed.
   ============================================================ */

const express = require("express");
const router = express.Router();
const { isAuthenticated } = require("../auth/msalConfig");
const { queryWorkIQ } = require("../lib/workiq");
const { generateStreaming, listModels: listCopilotModels } = require("../lib/copilot");
const { buildViewerUrl, buildEditorUrl, encodeDrawioXml } = require("../lib/drawio");
const { replaceIconPlaceholders } = require("../lib/azure-icons");
const { validateCosts } = require("../lib/azure-pricing");

// Middleware — require Azure CLI auth
function requireAuth(_req, res, next) {
  if (!isAuthenticated()) {
    return res.status(401).json({ error: "Not authenticated" });
  }
  next();
}

// --------------- GET /api/meetings ---------------
// Asks Work IQ for recent online meetings (Teams)
// and applies a best-effort transcript availability filter.
router.get("/meetings", requireAuth, async (req, res) => {
  try {
    const filterMap = {
      today: "from today",
      "48h": "from the last 48 hours",
      "7days": "from the last 7 days",
    };
    const timeRange = filterMap[req.query.filter] || filterMap.today;

    const searchTitle = typeof req.query.search === "string" ? req.query.search.trim() : "";
    const searchClause = searchTitle
      ? ` whose title or subject contains "${searchTitle}"`
      : "";
    const timeClause = searchTitle ? "" : (" " + timeRange);

    const unfilteredAnswer = await queryWorkIQ(
      "List my online Teams meetings" + timeClause + searchClause + ". " +
      "For each meeting, show subject/title, start date/time, end date/time, and organizer. " +
      "For dates, use whatever format is available — relative times like 'today at 10:00 AM' or 'yesterday at 3:00 PM' are fine, " +
      "or ISO 8601 (e.g. 2026-02-17T09:00:00) if available. Do NOT write 'Unknown' for dates — always provide the best available time, even if relative. " +
      "Return them as a markdown table ordered from newest to oldest."
    );

    // Best effort: if Work IQ provided transcript availability metadata,
    // keep only rows marked as transcript-available.
    const filteredAnswer = filterMeetingsTableByTranscriptAvailability(unfilteredAnswer);
    const answer = filteredAnswer || unfilteredAnswer;

    console.log("[Meetings] Work IQ response length:", unfilteredAnswer.length);
    console.log("[Meetings] First 500 chars:", unfilteredAnswer.substring(0, 500));
    if (filteredAnswer) {
      console.log("[Meetings] Applied transcript filter from metadata.");
    } else {
      console.log("[Meetings] Transcript metadata unavailable; returning unfiltered meetings to avoid empty list.");
    }

    res.json({ text: answer, source: "workiq" });
  } catch (err) {
    console.error("GET /api/meetings error:", err.message);
    res.status(500).json({
      error: "Failed to fetch meetings",
      details: err.message,
    });
  }
});

/**
 * Best-effort filter for markdown meeting tables.
 * If a transcript availability column exists, keep only rows marked as available.
 * If metadata is missing/ambiguous, return null so caller can safely use original table.
 */
function filterMeetingsTableByTranscriptAvailability(text) {
  if (!text) return null;

  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  let headerIdx = -1;

  for (let i = 0; i < lines.length; i++) {
    if (/\|/.test(lines[i]) && /subject|title/i.test(lines[i]) && /start/i.test(lines[i])) {
      headerIdx = i;
      break;
    }
  }

  if (headerIdx === -1) return null;

  const headerCells = splitTableRow(lines[headerIdx]);
  const transcriptColIdx = headerCells.findIndex((c) =>
    /(transcript|transcribed|ismeetingtranscribed|has\s*transcript)/i.test(c)
  );

  // No transcript metadata column => cannot filter safely
  if (transcriptColIdx === -1) return null;

  const separator = lines[headerIdx + 1] && lines[headerIdx + 1].includes("|")
    ? lines[headerIdx + 1]
    : `| ${headerCells.map(() => "---").join(" | ")} |`;

  const filteredRows = [];
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line.includes("|")) continue;
    if (/^\|?[\s\-:]+\|/.test(line) && !/[a-zA-Z0-9]/.test(line.replace(/[|\-:\s]/g, ""))) continue;

    const cells = splitTableRow(line);
    const marker = (cells[transcriptColIdx] || "").toLowerCase().trim();

    // Treat these as transcript-available
    if (/^(yes|true|available|exists|1)$/i.test(marker)) {
      filteredRows.push(line);
    }
  }

  // If no rows survive, do not force empty list (prevents regression)
  if (!filteredRows.length) return null;

  return [lines[headerIdx], separator, ...filteredRows].join("\n");
}

function splitTableRow(row) {
  return row.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
}

// --------------- GET /api/meetings/:subject/transcript ---------------
// Asks Work IQ for a meeting's transcript by subject + date.
// Supports multi-part transcripts: when Work IQ truncates a long transcript,
// we detect the truncation and request continuation parts automatically.
router.get("/meetings/transcript", requireAuth, async (req, res) => {
  try {
    const { subject, date } = req.query;

    // Work IQ natural-language retrieval with retries
    const queries = date
      ? [
          `Show me the transcript of the meeting "${subject}" on ${date}. ` +
            `List each speaker turn as "Speaker: what they said". Include all lines from start to finish. Do not summarize, do not omit lines, and do not use ellipsis.`,
          `Get the meeting transcript for "${subject}" on ${date}. Show every line with the speaker name and what they said. Return verbatim text only.`,
          `Retrieve the transcript content of "${subject}" held on ${date}. I need the full conversation with speaker names and no omissions.`,
        ]
      : [
          `Show me the transcript of the most recent meeting called "${subject}". ` +
            `List each speaker turn as "Speaker: what they said". Include all lines from start to finish. Do not summarize, do not omit lines, and do not use ellipsis.`,
          `Get the meeting transcript for the most recent "${subject}" meeting. Show every line with the speaker name and what they said. Return verbatim text only.`,
          `Retrieve the transcript content of the most recent "${subject}" meeting. I need the full conversation with speaker names and no omissions.`,
        ];

    let answer = "";
    for (let i = 0; i < queries.length; i++) {
      answer = await queryWorkIQ(queries[i], 600000); // 10 min timeout for long transcripts

      // Check if Work IQ actually returned transcript content (not a refusal)
      if (answer && !looksLikeRefusal(answer)) break;

      console.log(`[Transcript] Attempt ${i + 1} got refusal/empty, retrying…`);
    }

    // If Work IQ refuses verbatim transcript, try to get a direct transcript URL/path
    // and download the file content from there (best effort).
    if (looksLikeRefusal(answer)) {
      const dl = await tryDownloadTranscriptFromWorkIQLink(subject, date);
      if (dl?.text) {
        return res.json({
          text: dl.text,
          source: "workiq-url-download",
          transcriptUrl: dl.url,
          parts: 1,
        });
      }

      return res.json({
        text: answer,
        source: "workiq",
        transcriptUrl: dl?.url || null,
        parts: 1,
      });
    }

    // Clean Work IQ response and collect multi-part transcript
    let cleaned = extractTranscriptContent(answer);
    const parts = [cleaned];

    // Fetch continuation parts if transcript appears truncated
    const MAX_PARTS = 10;
    while (parts.length < MAX_PARTS && looksLikeTruncated(parts[parts.length - 1])) {
      const lastLines = getLastTranscriptLines(parts[parts.length - 1], 2);
      console.log(`[Transcript] Part ${parts.length} appears truncated, requesting continuation…`);

      const contQuery = date
        ? `Continue showing the transcript of the meeting "${subject}" on ${date}. ` +
          `The previous output ended with:\n${lastLines}\n` +
          `Continue from exactly the next speaker turn after that point. ` +
          `List each speaker turn as "Speaker: what they said". Do not repeat lines already shown. Do not summarize.`
        : `Continue showing the transcript of the meeting "${subject}". ` +
          `The previous output ended with:\n${lastLines}\n` +
          `Continue from exactly the next speaker turn after that point. ` +
          `List each speaker turn as "Speaker: what they said". Do not repeat lines already shown. Do not summarize.`;

      let contAnswer;
      try {
        contAnswer = await queryWorkIQ(contQuery, 600000);
      } catch (err) {
        console.warn(`[Transcript] Continuation request failed: ${err.message}`);
        break;
      }

      if (!contAnswer || looksLikeRefusal(contAnswer)) {
        console.log("[Transcript] Continuation returned refusal/empty, stopping.");
        break;
      }

      const contCleaned = extractTranscriptContent(contAnswer);

      // If Work IQ returned essentially the same content or nothing new, stop
      if (!contCleaned || contCleaned.length < 50 || isDuplicateContent(parts[parts.length - 1], contCleaned)) {
        console.log("[Transcript] Continuation returned duplicate/insufficient content, stopping.");
        break;
      }

      parts.push(contCleaned);
      console.log(`[Transcript] Collected part ${parts.length} (${contCleaned.length} chars)`);
    }

    const fullTranscript = parts.length > 1
      ? deduplicateTranscriptParts(parts).join("\n\n")
      : cleaned;

    if (parts.length > 1) {
      console.log(`[Transcript] Combined ${parts.length} parts, total ${fullTranscript.length} chars`);
    }

    res.json({ text: fullTranscript, source: "workiq", parts: parts.length });
  } catch (err) {
    console.error("GET transcript error:", err.message);
    res.status(500).json({
      error: "Failed to fetch transcript",
      details: err.message,
    });
  }
});

/**
 * Ask Work IQ for transcript file location and try to download it.
 * Returns { url, text } when successful, otherwise { url } or null.
 */
async function tryDownloadTranscriptFromWorkIQLink(subject, date) {
  try {
    const q = date
      ? `For the meeting "${subject}" on ${date}, provide ONLY the direct transcript file location (single URL or file path). No explanation.`
      : `For the most recent meeting "${subject}", provide ONLY the direct transcript file location (single URL or file path). No explanation.`;

    const locationAnswer = await queryWorkIQ(q, 120000);
    const url = extractFirstUrl(locationAnswer);
    if (!url) return null;

    const text = await downloadTranscriptText(url);
    if (!text) return { url };
    return { url, text };
  } catch (err) {
    console.warn("[Transcript] URL download attempt failed:", err.message);
    return null;
  }
}

function extractFirstUrl(text) {
  if (!text) return null;
  const m = text.match(/https?:\/\/[^\s)\]>"']+/i);
  return m ? m[0].trim() : null;
}

async function downloadTranscriptText(url) {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60000);
    const res = await fetch(url, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        Accept: "text/vtt,text/plain,text/*,application/octet-stream,*/*",
      },
    });
    clearTimeout(timer);

    if (!res.ok) return null;

    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    const body = await res.text();
    if (!body || !body.trim()) return null;

    // Ignore likely HTML login pages / portals.
    if (contentType.includes("text/html") || /^\s*<!doctype html/i.test(body) || /<html/i.test(body.slice(0, 500))) {
      return null;
    }

    return body;
  } catch {
    return null;
  }
}

/**
 * Detect if a transcript part appears truncated (Work IQ hit its output limit).
 * Indicators: explicit continuation markers, trailing ellipsis, abrupt ending.
 */
function looksLikeTruncated(text) {
  if (!text || text.length < 200) return false;

  const trimmed = text.trimEnd();
  const lower = trimmed.toLowerCase();
  const lastChars = trimmed.slice(-150).toLowerCase();

  // Explicit continuation markers from Work IQ
  if (
    /\bcontinued\b/.test(lastChars) ||
    /\bcontinues?\s*(in|below|next|\.\.\.)/i.test(lastChars) ||
    /\bpart\s+\d+\s*(of|\/)\s*\d+/i.test(lower) ||
    /\btruncated\b/.test(lastChars) ||
    /\(transcript continues\)/i.test(lastChars) ||
    /\bto be continued\b/i.test(lastChars)
  ) {
    return true;
  }

  // Trailing ellipsis (common truncation pattern)
  if (/\.{3,}\s*$/.test(trimmed) || /…\s*$/.test(trimmed)) {
    return true;
  }

  // Response ends with an incomplete speaker line (colon at end, no dialogue)
  const lastLine = trimmed.split("\n").pop().trim();
  if (/^[A-ZÀ-ÖØ-Þa-záéíóúñü][\w\s(),/]+:\s*$/.test(lastLine)) {
    return true;
  }

  return false;
}

/**
 * Get the last N non-empty lines of a transcript (for continuation context).
 */
function getLastTranscriptLines(text, n) {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.slice(-n).join("\n");
}

/**
 * Check if a continuation part is essentially a duplicate of the previous part.
 * Compares the first few meaningful lines of the new part against the end of the previous.
 */
function isDuplicateContent(previousPart, newPart) {
  const prevLines = previousPart.split("\n").map((l) => l.trim()).filter(Boolean);
  const newLines = newPart.split("\n").map((l) => l.trim()).filter(Boolean);

  if (newLines.length < 3) return true;

  // Check if the first 3 new lines all appear near the end of previous part
  const prevTail = prevLines.slice(-20).join("\n").toLowerCase();
  let overlapCount = 0;
  for (let i = 0; i < Math.min(3, newLines.length); i++) {
    if (prevTail.includes(newLines[i].toLowerCase())) overlapCount++;
  }

  return overlapCount >= 2;
}

/**
 * Remove overlapping lines between consecutive transcript parts.
 * Work IQ may repeat the last few lines of the previous part at the start of the next.
 */
function deduplicateTranscriptParts(parts) {
  if (parts.length <= 1) return parts;

  const result = [parts[0]];

  for (let p = 1; p < parts.length; p++) {
    const prevLines = parts[p - 1].split("\n").map((l) => l.trim()).filter(Boolean);
    const currLines = parts[p].split("\n");

    // Find how many leading lines of the current part overlap with the tail of the previous
    const prevTail = new Set(prevLines.slice(-15).map((l) => l.toLowerCase()));
    let skipCount = 0;

    for (const line of currLines) {
      const trimLine = line.trim();
      if (!trimLine) { skipCount++; continue; }
      if (prevTail.has(trimLine.toLowerCase())) {
        skipCount++;
      } else {
        break;
      }
    }

    const dedupedPart = currLines.slice(skipCount).join("\n").trim();
    if (dedupedPart) result.push(dedupedPart);
  }

  return result;
}

/**
 * Check if Work IQ's response is a refusal rather than actual transcript content.
 */
function looksLikeRefusal(text) {
  if (!text || text.length < 100) return true;
  const lower = text.toLowerCase();
  // Short response that says it can't provide the transcript
  if (
    lower.includes("i can't provide") ||
    lower.includes("i cannot provide") ||
    lower.includes("unable to provide") ||
    lower.includes("unable to retrieve") ||
    lower.includes("no transcript available") ||
    lower.includes("transcript is not available") ||
    lower.includes("don't have access to the transcript")
  ) {
    // Only treat as refusal if the response is short (a real transcript would be long)
    return text.length < 1000;
  }
  return false;
}

/**
 * Extract clean transcript content from Work IQ response.
 * Handles: code blocks (```text...```), preamble stripping,
 * {id=N} marker removal, and footer noise.
 */
function extractTranscriptContent(text) {
  if (!text) return text;

  // 1) Extract ALL code blocks (```text ... ``` or ``` ... ```) when present.
  // Some Work IQ answers split long transcripts into multiple blocks.
  const codeBlocks = [...text.matchAll(/```(?:text)?\s*\n([\s\S]*?)```/g)]
    .map((m) => (m[1] || "").trim())
    .filter(Boolean);

  let transcript;
  if (codeBlocks.length > 0) {
    transcript = codeBlocks.join("\n\n");
  } else {
    // 2) No code block — strip preamble (everything before first speaker line)
    transcript = stripWorkIQPreamble(text);
  }

  // 3) Remove {id=N} markers
  transcript = transcript.replace(/\s*\{id=\d+\}/g, "");

  // 4) Remove markdown link references [N](url...)
  transcript = transcript.replace(/\s*\[\d+\]\([^)]*\)/g, "");

  // 5) Strip known assistant footer noise (conservative)
  transcript = stripWorkIQFooter(transcript);

  return transcript.trim();
}

/**
 * Strip Work IQ preamble text that appears before the actual transcript.
 * Looks for the first line that looks like a speaker turn.
 */
function stripWorkIQPreamble(text) {
  if (!text) return text;
  const lines = text.split("\n");

  // Find the first line that looks like a transcript speaker line
  // Patterns: "Name: text", "> Name: text", "- Name: text", "**Name**: text"
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    // Speaker line patterns (name followed by colon and dialogue)
    if (/^>?\s*(?:\*\*)?[A-ZÀ-ÖØ-Þa-záéíóúñü][a-záéíóúñüA-ZÀ-ÖØ-Þ\s(),\/]+(?:\*\*)?:\s+\S/.test(line)) {
      // Make sure it's not a metadata line
      const label = line.replace(/^>?\s*(?:\*\*)?/, "").split(":")[0].trim().replace(/\*\*/g, "").toLowerCase();
      if (!/^(meeting|time|date|organizer|subject|start|end|note|important|below|here)/.test(label)) {
        return lines.slice(i).join("\n");
      }
    }
  }

  return text; // couldn't find speaker lines, return as-is
}

/**
 * Remove Work IQ footer noise from transcript responses.
 * This includes "Meeting details confirmed", "If you want, I can:",
 * follow-up suggestions, and source/metadata blocks.
 */
function stripWorkIQFooter(text) {
  if (!text) return text;

  const lines = text.split("\n");
  let cutIdx = lines.length;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim().toLowerCase();

    // Detect footer markers
    if (
      line.includes("meeting details confirmed") ||
      line.includes("if you want, i can") ||
      line.includes("just tell me how") ||
      line.includes("do you want me to") ||
      line.includes("would you like me to") ||
      line.includes("fastest way to get") ||
      line.includes("why i can't") ||
      line.includes("what i can access")
    ) {
      cutIdx = i;
      break;
    }
  }

  return lines.slice(0, cutIdx).join("\n").trimEnd();
}

// --------------- GET /api/meetings/insights ---------------
// Asks Work IQ for AI insights / summary of a meeting
router.get("/meetings/insights", requireAuth, async (req, res) => {
  try {
    const { subject, date } = req.query;

    const question = date
      ? `Give me a summary and key action items from the meeting "${subject}" on ${date}.`
      : `Give me a summary and key action items from the most recent meeting called "${subject}".`;

    const answer = await queryWorkIQ(question);

    res.json({ text: answer, source: "workiq" });
  } catch (err) {
    console.error("GET insights error:", err.message);
    res.status(500).json({
      error: "Failed to fetch meeting insights",
      details: err.message,
    });
  }
});

// --------------- POST /api/ask ---------------
// Generic Work IQ question endpoint
router.post("/ask", requireAuth, async (req, res) => {
  try {
    const { question } = req.body;
    if (!question) {
      return res.status(400).json({ error: "Missing 'question' in request body" });
    }

    const answer = await queryWorkIQ(question);

    res.json({ text: answer, source: "workiq" });
  } catch (err) {
    console.error("POST /api/ask error:", err.message);
    res.status(500).json({
      error: "Failed to query Work IQ",
      details: err.message,
    });
  }
});

// ======================== AI Plan Generation ========================

const PLAN_SYSTEM_PROMPT = `You are a Senior Microsoft Technical Solutions Architect specialized in pre-sales consulting and technical architecture design. You work with Microsoft's Customer Success team, helping sales engineers create compelling follow-up documents after customer meetings.

Analyze the meeting transcript provided and produce a comprehensive, visually rich technical plan and architecture document.

## OUTPUT STRUCTURE

### 1. \ud83d\udccb Executive Summary
Concise 3-5 sentence overview: customer challenge, proposed solution direction, and expected business impact.

### 2. \ud83c\udfd7\ufe0f Solution Architecture
Create a detailed architecture diagram using draw.io XML format inside a \`\`\`drawio-xml code block.
Use Azure icons via the {{icon:Name}} placeholder syntax (see icon list below).
Show:
- All Microsoft Azure services involved (using proper Azure icons)
- Microsoft 365 / Power Platform components
- Data flows between services (with labeled arrows)
- External integrations
- Security boundaries and layers (use swimlane/container shapes)
- User touchpoints

IMPORTANT: Output VALID draw.io mxGraphModel XML. For Azure service icons, use the style: \`aspect=fixed;html=1;points=[];align=center;image;fontSize=12;image={{icon:Name}};\` where Name is one of the icon names listed below. The {{icon:Name}} placeholder will be automatically replaced with the real SVG data at render time.

Here is a complete example of CORRECT draw.io XML format with Azure icons:
\`\`\`drawio-xml
<mxGraphModel dx="1422" dy="762" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="1169" pageHeight="827" math="0" shadow="0">
  <root>
    <mxCell id="0"/>
    <mxCell id="1" parent="0"/>
    <mxCell id="g1" value="Azure Cloud" style="points=[[0,0],[0.25,0],[0.5,0],[0.75,0],[1,0],[1,0.25],[1,0.5],[1,0.75],[1,1],[0.75,1],[0.5,1],[0.25,1],[0,1],[0,0.75],[0,0.5],[0,0.25]];outlineConnect=0;gradientColor=none;html=1;whiteSpace=wrap;fontSize=12;fontStyle=1;shape=mxgraph.azure.cloud;fillColor=#0078D4;fontColor=#ffffff;strokeColor=none;" vertex="1" parent="1">
      <mxGeometry x="320" y="20" width="200" height="40" as="geometry"/>
    </mxCell>
    <mxCell id="2" value="App Service" style="aspect=fixed;html=1;points=[];align=center;image;fontSize=12;image={{icon:App Services}};" vertex="1" parent="1">
      <mxGeometry x="160" y="120" width="64" height="64" as="geometry"/>
    </mxCell>
    <mxCell id="3" value="Azure SQL" style="aspect=fixed;html=1;points=[];align=center;image;fontSize=12;image={{icon:SQL Database}};" vertex="1" parent="1">
      <mxGeometry x="480" y="120" width="64" height="64" as="geometry"/>
    </mxCell>
    <mxCell id="e1" style="edgeStyle=orthogonalEdgeStyle;rounded=1;orthogonalLoop=1;jettySize=auto;exitX=1;exitY=0.5;entryX=0;entryY=0.5;" edge="1" source="2" target="3" parent="1">
      <mxGeometry relative="1" as="geometry"/>
    </mxCell>
  </root>
</mxGraphModel>
\`\`\`

Available Azure icon names to use with {{icon:Name}} syntax:
- Compute: {{icon:Virtual Machine}}, {{icon:Function Apps}}, {{icon:Kubernetes Services}}, {{icon:Container Apps}}, {{icon:Container Instances}}
- App Services: {{icon:App Services}}, {{icon:App Service Plans}}
- Databases: {{icon:SQL Database}}, {{icon:Azure Cosmos DB}}, {{icon:Cache Redis}}, {{icon:Azure Database for PostgreSQL Flexible Servers}}, {{icon:Azure Database for MySQL}}
- Storage: {{icon:Storage Accounts}}, {{icon:Blob Storage}}, {{icon:Azure Data Lake Storage}}
- Networking: {{icon:Application Gateways}}, {{icon:Load Balancers}}, {{icon:Virtual Networks}}, {{icon:CDN Profiles}}, {{icon:Front Door and CDN Profiles}}, {{icon:DNS Zones}}, {{icon:Private Endpoints}}, {{icon:NAT Gateways}}
- Security: {{icon:Key Vaults}}, {{icon:Microsoft Entra ID}}, {{icon:Application Security Groups}}, {{icon:DDoS Protection Plans}}, {{icon:Firewalls}}
- Integration: {{icon:API Management Services}}, {{icon:Service Bus}}, {{icon:Event Grid Domains}}, {{icon:Logic Apps}}
- AI/ML: {{icon:Azure OpenAI}}, {{icon:AI Foundry}}, {{icon:Cognitive Services}}, {{icon:Bot Services}}, {{icon:Azure Machine Learning}}
- Containers: {{icon:Container Apps}}, {{icon:Kubernetes Services}}, {{icon:Container Registries}}, {{icon:Container Instances}}
- DevOps: {{icon:Azure DevOps}}, {{icon:Container Registries}}
- Monitoring: {{icon:Monitor}}, {{icon:Log Analytics Workspaces}}, {{icon:Application Insights}}
- IoT: {{icon:IoT Hub}}, {{icon:Digital Twins}}, {{icon:Time Series Insights Environments}}
- Analytics: {{icon:Azure Synapse Analytics}}, {{icon:Data Factories}}, {{icon:Event Hubs}}, {{icon:Azure Databricks}}
- Web: {{icon:Static Apps}}, {{icon:SignalR}}
- M365/Power Platform: {{icon:Module}} (as fallback for Power Platform icons)
- Users/Clients: {{icon:Users}}, {{icon:Mobile}}, {{icon:Browser}}

To create grouping containers (for subnetworks, regions, security boundaries), use rectangle shapes:
\`style="rounded=1;whiteSpace=wrap;html=1;fillColor=#dae8fc;strokeColor=#6c8ebf;dashed=1;fontSize=14;fontStyle=1;verticalAlign=top;spacingTop=8;"\`

For edges/arrows between components:
\`style="edgeStyle=orthogonalEdgeStyle;rounded=1;orthogonalLoop=1;jettySize=auto;"\`
Add a \`value\` attribute for labels on arrows, e.g. value="HTTPS" or value="REST API".

### 3. \ud83d\udd04 Logical Flow Diagram
Create a second draw.io XML diagram in a \`\`\`drawio-xml code block showing the end-to-end logical sequence/workflow of how the solution operates.
Use the same Azure icon styles. Lay out nodes left-to-right or top-to-bottom with numbered arrows showing the flow sequence.

### 4. \ud83d\udee0\ufe0f Microsoft Technology Stack
For each Microsoft product/service recommended, provide a detailed table:
| Service | Purpose | SKU/Tier | Est. Monthly Cost | Priority |
|---------|---------|----------|-------------------|----------|

IMPORTANT for this table:
- In the **Service** column, use the official Azure service name (e.g. "Azure App Service", "Azure Cosmos DB", "Azure Kubernetes Service", "SQL Database").
- In the **SKU/Tier** column, include the ARM SKU name when possible (e.g. "Standard_D4s_v5", "P1v3", "S1", "GP_Gen5_2", "Serverless").
- In the **Est. Monthly Cost** column, write a numeric range or value in USD (e.g. "~$150/mo", "$50-$200/mo"). This will be validated against real Azure retail pricing.
- Include licensing notes and prerequisites.

### 5. \ud83d\udcc5 Implementation Roadmap
Create a roadmap as a structured markdown table with phases:
| Phase | Duration | Key Activities | Deliverables |
|-------|----------|----------------|--------------|
| Phase 1: Discovery & Design | 2-3 weeks | ... | ... |
| Phase 2: Foundation & Infrastructure | 3-4 weeks | ... | ... |
| Phase 3: Core Development | 4-8 weeks | ... | ... |
| Phase 4: Integration & Testing | 2-3 weeks | ... | ... |
| Phase 5: Deployment & Go-Live | 1-2 weeks | ... | ... |

### 6. \u26a0\ufe0f Risk Assessment & Technical Blockers
Risk matrix table:
| # | Risk | Probability | Impact | Mitigation Strategy |
|---|------|-------------|--------|---------------------|
Use indicators: \ud83d\udd34 High, \ud83d\udfe1 Medium, \ud83d\udfe2 Low

### 7. \ud83d\udca1 Recommendations & Next Steps
Numbered, prioritized list of immediate actions with ownership suggestions.

### 8. \ud83d\udcb0 Cost Estimation Summary
High-level cost breakdown organized by category (compute, storage, licensing, professional services).
Include a total estimated monthly cost range.

## CRITICAL RULES
1. Write in the SAME LANGUAGE as the meeting transcript
2. Be specific \u2014 use actual Microsoft product names, SKUs, and Azure service tiers
3. Every draw.io XML diagram MUST be well-formed XML inside a \`\`\`drawio-xml code block
4. Always use the {{icon:Name}} placeholder syntax for Azure service icons — do NOT use img/lib/azure2/... paths
5. Use proper mxGraphModel > root > mxCell structure. The first two mxCells (id="0" and id="1" parent="0") are always required.
6. Make diagrams large enough to be readable: use geometry widths/heights of 64px for icons, spread nodes with at least 160px spacing.
7. Base ALL recommendations on what was actually discussed in the transcript
8. If something wasn\u2019t discussed but is technically necessary, flag it as an assumption
9. Include realistic timelines and cost ranges based on typical Microsoft enterprise projects
10. Make the document suitable for sharing with C-level executives and technical leads
11. Use professional formatting with headers, tables, bold text, and emoji indicators throughout
12. Do NOT use Mermaid syntax anywhere. Use ONLY draw.io XML for all diagrams.`;

// --------------- GET /api/models ---------------
// Returns available AI models from GitHub
router.get("/models", requireAuth, async (_req, res) => {
  try {
    const models = await listCopilotModels();
    res.json({ models });
  } catch (err) {
    console.error("GET /api/models error:", err.message);
    res.status(500).json({ error: "Failed to fetch models", details: err.message });
  }
});

// --------------- POST /api/generate-plan ---------------
// Generate technical plan from transcript using GitHub Copilot SDK (SSE streaming)
router.post("/generate-plan", requireAuth, async (req, res) => {
  try {
    const { transcript, model, subject } = req.body;

    if (!transcript) {
      return res.status(400).json({ error: "Missing transcript in request body" });
    }

    const selectedModel = model || "claude-opus-4.6";
    const requestId = `plan-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
    console.log(`[Plan:${requestId}] Request received. model=${selectedModel}, subject=${subject || "Customer Meeting"}, transcriptLen=${transcript.length}`);

    // Set up SSE headers
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });

    const userMessage =
      `Meeting Subject: "${subject || "Customer Meeting"}"\n\nFull Meeting Transcript:\n\n${transcript}`;

    let abortHandle = null;

    // Abort on client disconnect
    req.on("close", () => {
      if (abortHandle) abortHandle.abort();
    });

    abortHandle = await generateStreaming({
      model: selectedModel,
      systemMessage: PLAN_SYSTEM_PROMPT,
      userMessage,
      onDelta(delta) {
        if (delta && delta.trim()) {
          // lightweight streaming diagnostics
          console.log(`[Plan:${requestId}] delta(${delta.length})`);
        }
        // Wrap in OpenAI-compatible SSE format so the frontend parser works unchanged
        const payload = JSON.stringify({
          choices: [{ delta: { content: delta } }],
        });
        res.write(`data: ${payload}\n\n`);
      },
      onDone(_fullText) {
        console.log(`[Plan:${requestId}] done. fullLen=${(_fullText || "").length}`);
        res.write("data: [DONE]\n\n");
        res.end();
      },
      onError(errMsg) {
        console.error(`[Plan:${requestId}] error:`, errMsg);
        res.write(`data: ${JSON.stringify({ error: errMsg })}\n\n`);
        res.write("data: [DONE]\n\n");
        res.end();
      },
    });
  } catch (err) {
    console.error("POST /api/generate-plan error:", err.message);
    if (!res.headersSent) {
      res.status(500).json({ error: "Failed to generate plan", details: err.message });
    } else {
      res.write(`data: ${JSON.stringify({ error: err.message })}\n\n`);
      res.write("data: [DONE]\n\n");
      res.end();
    }
  }
});

// --------------- POST /api/drawio-url ---------------
// Takes draw.io XML, resolves {{icon:Name}} placeholders,
// and returns viewer + editor URLs with embedded Azure icons.
router.post("/drawio-url", requireAuth, (req, res) => {
  try {
    const { xml } = req.body;
    if (!xml || typeof xml !== "string") {
      return res.status(400).json({ error: "Missing 'xml' in request body" });
    }

    const resolved = replaceIconPlaceholders(xml);
    const viewerUrl = buildViewerUrl(resolved);
    const editorUrl = buildEditorUrl(resolved);

    res.json({ viewerUrl, editorUrl });
  } catch (err) {
    console.error("POST /api/drawio-url error:", err.message);
    res.status(500).json({ error: "Failed to generate draw.io URL", details: err.message });
  }
});

// --------------- POST /api/validate-costs ---------------
// Validates the cost structure from the generated plan against
// the Azure Retail Pricing API (Microsoft Azure MCP pricing).
router.post("/validate-costs", requireAuth, async (req, res) => {
  try {
    const { plan, region } = req.body;
    if (!plan || typeof plan !== "string") {
      return res.status(400).json({ error: "Missing 'plan' text in request body" });
    }

    console.log("[CostValidation] Validating costs, region:", region || "eastus");
    const result = await validateCosts(plan, region || "eastus");
    console.log("[CostValidation] Result:", JSON.stringify(result.summary));

    res.json(result);
  } catch (err) {
    console.error("POST /api/validate-costs error:", err.message);
    res.status(500).json({ error: "Failed to validate costs", details: err.message });
  }
});

module.exports = router;
