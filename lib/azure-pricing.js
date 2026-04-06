/* ============================================================
   Azure Retail Pricing API — cost validation helper.
   Uses the same public API that the Microsoft Azure MCP
   pricing tool wraps (https://prices.azure.com).
   No authentication required.
   ============================================================ */

const https = require("https");

const BASE_URL = "https://prices.azure.com/api/retail/prices";
const DEFAULT_CURRENCY = "USD";

/**
 * Common Azure service name → Retail Pricing API "serviceName" mapping.
 * The AI model puts friendly names in the table; we map to the API filter value.
 */
const SERVICE_NAME_MAP = {
  // Compute
  "virtual machines": "Virtual Machines",
  "vm": "Virtual Machines",
  "vms": "Virtual Machines",
  "app service": "Azure App Service",
  "app services": "Azure App Service",
  "app service plan": "Azure App Service",
  "function apps": "Functions",
  "functions": "Functions",
  "azure functions": "Functions",
  "container apps": "Azure Container Apps",
  "container instances": "Container Instances",
  "aci": "Container Instances",
  "kubernetes": "Azure Kubernetes Service",
  "aks": "Azure Kubernetes Service",

  // Databases
  "sql database": "SQL Database",
  "azure sql": "SQL Database",
  "azure sql database": "SQL Database",
  "cosmos db": "Azure Cosmos DB",
  "azure cosmos db": "Azure Cosmos DB",
  "cosmosdb": "Azure Cosmos DB",
  "cache for redis": "Redis Cache",
  "redis cache": "Redis Cache",
  "redis": "Redis Cache",
  "postgresql": "Azure Database for PostgreSQL",
  "postgres": "Azure Database for PostgreSQL",
  "azure database for postgresql": "Azure Database for PostgreSQL",
  "mysql": "Azure Database for MySQL",
  "azure database for mysql": "Azure Database for MySQL",

  // Storage
  "storage": "Storage",
  "storage accounts": "Storage",
  "blob storage": "Storage",
  "data lake storage": "Storage",

  // Networking
  "application gateway": "Application Gateway",
  "load balancer": "Load Balancer",
  "cdn": "Content Delivery Network",
  "front door": "Azure Front Door Service",
  "dns": "Azure DNS",
  "virtual network": "Virtual Network",
  "vpn gateway": "VPN Gateway",
  "nat gateway": "NAT Gateway",

  // Security
  "key vault": "Key Vault",
  "key vaults": "Key Vault",
  "microsoft entra id": "Azure Active Directory",
  "entra id": "Azure Active Directory",
  "azure ad": "Azure Active Directory",
  "firewall": "Azure Firewall",
  "ddos protection": "Azure DDoS Protection",

  // Integration
  "api management": "API Management",
  "apim": "API Management",
  "service bus": "Service Bus",
  "event grid": "Event Grid",
  "logic apps": "Logic Apps",

  // AI/ML
  "azure openai": "Azure OpenAI Service",
  "openai": "Azure OpenAI Service",
  "cognitive services": "Cognitive Services",
  "bot service": "Azure Bot Service",
  "machine learning": "Azure Machine Learning",
  "ai foundry": "Azure OpenAI Service",
  "ai search": "Azure Cognitive Search",

  // Containers
  "container registry": "Container Registry",
  "container registries": "Container Registry",
  "acr": "Container Registry",

  // Monitoring
  "monitor": "Azure Monitor",
  "log analytics": "Log Analytics",
  "application insights": "Application Insights",

  // IoT
  "iot hub": "IoT Hub",
  "digital twins": "Azure Digital Twins",

  // Analytics
  "synapse analytics": "Azure Synapse Analytics",
  "data factory": "Data Factory v2",
  "event hubs": "Event Hubs",
  "databricks": "Azure Databricks",

  // Web
  "static web apps": "Azure Static Web Apps",
  "static apps": "Azure Static Web Apps",
  "signalr": "SignalR",

  // DevOps
  "azure devops": "Azure DevOps",
};

/**
 * HTTP GET with JSON parsing — no external deps needed.
 */
function fetchJSON(url) {
  return new Promise((resolve, reject) => {
    https.get(url, (res) => {
      let body = "";
      res.on("data", (chunk) => { body += chunk; });
      res.on("end", () => {
        try {
          resolve(JSON.parse(body));
        } catch (e) {
          reject(new Error("Invalid JSON from Azure Pricing API"));
        }
      });
      res.on("error", reject);
    }).on("error", reject);
  });
}

/**
 * Build an OData $filter string for the Azure Retail Pricing API.
 */
function buildFilter({ serviceName, skuName, region }) {
  const parts = [];
  if (serviceName) parts.push(`serviceName eq '${serviceName}'`);
  if (skuName) parts.push(`armSkuName eq '${skuName}'`);
  if (region) parts.push(`armRegionName eq '${region}'`);
  // Only consumption pricing (pay-as-you-go)
  parts.push("priceType eq 'Consumption'");
  return parts.join(" and ");
}

/**
 * Resolve a friendly service name to the API serviceName value.
 */
function resolveServiceName(name) {
  if (!name) return null;
  const lower = name.toLowerCase().trim();
  return SERVICE_NAME_MAP[lower] || name;
}

/**
 * Look up pricing for a single service row from the generated plan table.
 * Uses a two-phase approach: first tries exact SKU match, then falls back to
 * service-only search with fuzzy SKU matching from the results.
 * Returns { service, sku, estimatedCost, retailPrice, unit, currency, productName, match }.
 */
async function lookupServicePrice({ service, sku, estimatedCost, region }) {
  const serviceName = resolveServiceName(service);

  // Phase 1: Try with SKU if provided
  let items = [];
  if (sku) {
    const filter = buildFilter({ serviceName, skuName: sku, region });
    const url = `${BASE_URL}?$filter=${encodeURIComponent(filter)}&$top=5&currencyCode=${DEFAULT_CURRENCY}`;
    const data = await fetchJSON(url).catch(() => ({ Items: [] }));
    items = data.Items || [];
  }

  // Phase 2: Fallback — search by service name only, find best SKU match from results
  if (items.length === 0) {
    const filter = buildFilter({ serviceName, region });
    const url = `${BASE_URL}?$filter=${encodeURIComponent(filter)}&$top=20&currencyCode=${DEFAULT_CURRENCY}`;

    try {
      const data = await fetchJSON(url);
      items = data.Items || [];

      // If we have a SKU hint, try to fuzzy-match it against results
      if (sku && items.length > 0) {
        const skuLower = sku.toLowerCase().replace(/[_\s-]/g, "");
        const scored = items.map((item) => {
          const armLower = (item.armSkuName || "").toLowerCase().replace(/[_\s-]/g, "");
          const prodLower = (item.productName || "").toLowerCase().replace(/[_\s-]/g, "");
          const meterLower = (item.meterName || "").toLowerCase().replace(/[_\s-]/g, "");
          let score = 0;
          if (armLower.includes(skuLower) || skuLower.includes(armLower)) score += 10;
          if (prodLower.includes(skuLower)) score += 5;
          if (meterLower.includes(skuLower)) score += 3;
          // Partial token match (e.g., "P1v3" matches "P1_v3" or "Standard_P1_v3")
          const skuTokens = sku.toLowerCase().split(/[_\s-]+/);
          for (const t of skuTokens) {
            if (t.length >= 2 && (armLower.includes(t) || prodLower.includes(t))) score += 2;
          }
          return { item, score };
        });
        scored.sort((a, b) => b.score - a.score);
        if (scored[0].score > 0) {
          items = [scored[0].item];
        }
      }
    } catch (err) {
      console.error(`[AzurePricing] Error looking up ${service}:`, err.message);
      return {
        service,
        sku: sku || "—",
        estimatedCost,
        retailPrice: null,
        match: "error",
        error: err.message,
      };
    }
  }

  if (items.length === 0) {
    return {
      service,
      sku: sku || "—",
      estimatedCost,
      retailPrice: null,
      unit: null,
      currency: DEFAULT_CURRENCY,
      productName: null,
      match: "not_found",
    };
  }

  // Pick the first non-zero priced item, prefer "1 Hour" unit for compute
  const hourly = items.find((i) => i.unitOfMeasure === "1 Hour" && i.retailPrice > 0);
  const best = hourly || items.find((i) => i.retailPrice > 0) || items[0];

  // Estimate monthly cost: hourly × 730 hours, or per unit × 1M for transaction-based
  let monthlyEstimate = null;
  if (best.unitOfMeasure === "1 Hour") {
    monthlyEstimate = +(best.retailPrice * 730).toFixed(2);
  } else if (best.unitOfMeasure === "1/Month") {
    monthlyEstimate = +best.retailPrice.toFixed(2);
  } else if (best.unitOfMeasure === "1 GB/Month") {
    monthlyEstimate = +best.retailPrice.toFixed(4); // per-GB, show unit price
  }

  return {
    service,
    sku: best.armSkuName || sku || "—",
    estimatedCost,
    retailPrice: monthlyEstimate,
    retailUnitPrice: best.retailPrice,
    unit: best.unitOfMeasure,
    currency: best.currencyCode || DEFAULT_CURRENCY,
    productName: best.productName,
    match: "found",
    meterName: best.meterName,
  };
}

/**
 * Parse the "Microsoft Technology Stack" markdown table from the plan
 * and return structured rows: { service, purpose, sku, estimatedCost, priority }.
 */
function parseTechStackTable(planMarkdown) {
  if (!planMarkdown) return [];

  const lines = planMarkdown.split("\n");
  const rows = [];

  // Find tables that look like the technology stack (contain "Service" and "Cost" headers)
  let inTable = false;
  let colMap = {};

  for (const rawLine of lines) {
    const line = rawLine.trim();

    // Detect header row
    if (!inTable && line.startsWith("|") && /service/i.test(line) && /cost/i.test(line)) {
      const headers = line.split("|").map((h) => h.trim().toLowerCase()).filter(Boolean);
      headers.forEach((h, i) => {
        if (/service|servicio/i.test(h)) colMap.service = i;
        if (/purpose|prop[oó]sito|uso/i.test(h)) colMap.purpose = i;
        if (/sku|tier|nivel/i.test(h)) colMap.sku = i;
        if (/cost|coste|costo|precio/i.test(h)) colMap.cost = i;
        if (/prior/i.test(h)) colMap.priority = i;
      });
      inTable = true;
      continue;
    }

    // Skip separator row
    if (inTable && /^\|[\s\-:|]+\|$/.test(line)) continue;

    // Data row
    if (inTable && line.startsWith("|")) {
      const cells = line.split("|").map((c) => c.trim()).filter(Boolean);
      if (cells.length >= 2) {
        rows.push({
          service: cells[colMap.service ?? 0] || "",
          purpose: cells[colMap.purpose ?? 1] || "",
          sku: cells[colMap.sku ?? 2] || "",
          estimatedCost: cells[colMap.cost ?? 3] || "",
          priority: cells[colMap.priority ?? 4] || "",
        });
      }
      continue;
    }

    // End of table
    if (inTable && !line.startsWith("|")) {
      // Only break if we already captured rows; otherwise keep scanning
      if (rows.length > 0) break;
      inTable = false;
      colMap = {};
    }
  }

  return rows;
}

/**
 * Validate the cost structure from the generated plan.
 * @param {string} planMarkdown — full plan text
 * @param {string} [region] — Azure region (default: eastus)
 * @returns {Promise<{ validated: object[], summary: object }>}
 */
async function validateCosts(planMarkdown, region = "eastus") {
  const services = parseTechStackTable(planMarkdown);

  if (services.length === 0) {
    return { validated: [], summary: { total: 0, found: 0, notFound: 0 } };
  }

  // Query pricing for each service (max 3 concurrent to be polite to the API)
  const results = [];
  for (let i = 0; i < services.length; i += 3) {
    const batch = services.slice(i, i + 3);
    const batchResults = await Promise.all(
      batch.map((s) => lookupServicePrice({ ...s, region }))
    );
    results.push(...batchResults);
  }

  const found = results.filter((r) => r.match === "found");
  const totalRetail = found.reduce((sum, r) => sum + (r.retailPrice || 0), 0);

  return {
    validated: results,
    summary: {
      totalEstimatedRetail: +totalRetail.toFixed(2),
      currency: DEFAULT_CURRENCY,
      found: found.length,
      notFound: results.filter((r) => r.match === "not_found").length,
      errors: results.filter((r) => r.match === "error").length,
      total: results.length,
      region,
    },
  };
}

module.exports = { validateCosts, parseTechStackTable, lookupServicePrice };
