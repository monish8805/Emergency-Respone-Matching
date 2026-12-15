#!/usr/bin/env node
// Builds elk/kibana/dashboard.ndjson, the Kibana data view, saved search, visualizations and the dashboard
// that visualize the application logs. Edit the panels here and run:
//
//   node elk/kibana/build-dashboard.mjs
//
// The .ndjson is imported automatically on every deploy (Ansible role "elk", or the kibana-setup service of
// Docker Compose); by hand it is Stack Management > Saved Objects > Import.
//
// The fields come from the JSON request log of shared/src/log.ts (level, service, method, path, status,
// durationMs, errorText, detail) plus "route", which elk/logstash.conf makes from path by replacing ids with :id.
import { writeFileSync } from "node:fs";

const INDEX = "emergency-logs";
const objects = [];

const ref = (name, type, id) => ({ name, type, id });
const indexRef = ref("kibanaSavedObjectMeta.searchSourceJSON.index", "index-pattern", INDEX);
const searchSource = (query) =>
  JSON.stringify({ query: { query, language: "kuery" }, filter: [], indexRefName: indexRef.name });

objects.push({
  id: INDEX,
  type: "index-pattern",
  attributes: { title: "emergency-logs-*", timeFieldName: "@timestamp" },
  references: [],
});

// ---- helpers for the aggregation based visualizations ----
const agg = (id, type, schema, params = {}) => ({ id, enabled: true, type, params, schema });
const count = (id = "1") => agg(id, "count", "metric");
const metricOf = (id, type, field) => agg(id, type, "metric", { field });
const overTime = (id) =>
  agg(id, "date_histogram", "segment", {
    field: "@timestamp",
    useNormalizedEsInterval: true,
    scaleMetricValues: false,
    interval: "auto",
    drop_partials: false,
    min_doc_count: 1,
    extended_bounds: {},
  });
const terms = (id, field, schema, { size = 10, orderBy = "1", order = "desc" } = {}) =>
  agg(id, "terms", schema, {
    field,
    orderBy,
    order,
    size,
    otherBucket: false,
    otherBucketLabel: "Other",
    missingBucket: false,
    missingBucketLabel: "Missing",
  });

function visualization(id, title, type, aggs, params, query) {
  objects.push({
    id,
    type: "visualization",
    attributes: {
      title,
      visState: JSON.stringify({ title, type, aggs, params }),
      uiStateJSON: "{}",
      description: "",
      version: 1,
      kibanaSavedObjectMeta: { searchSourceJSON: searchSource(query) },
    },
    references: [indexRef],
  });
}

const metricParams = (fontSize = 48) => ({
  addTooltip: true,
  addLegend: false,
  type: "metric",
  metric: {
    percentageMode: false,
    useRanges: false,
    colorSchema: "Green to Red",
    metricColorMode: "None",
    colorsRange: [{ from: 0, to: 10000 }],
    labels: { show: true },
    invertColors: false,
    style: { bgFillType: "Background", bgColor: false, labelColor: false, subText: "", fontSize },
  },
});

const axes = {
  grid: { categoryLines: false },
  categoryAxes: [
    {
      id: "CategoryAxis-1",
      type: "category",
      position: "bottom",
      show: true,
      style: {},
      scale: { type: "linear" },
      labels: { show: true, filter: true, truncate: 100 },
      title: {},
    },
  ],
  addTooltip: true,
  addLegend: true,
  legendPosition: "right",
  times: [],
  addTimeMarker: false,
  labels: { show: false },
  thresholdLine: { show: false, value: 10, width: 1, style: "full", color: "#E7664C" },
};
const valueAxes = (title) => [
  {
    id: "ValueAxis-1",
    name: "LeftAxis-1",
    type: "value",
    position: "left",
    show: true,
    style: {},
    scale: { type: "linear", mode: "normal" },
    labels: { show: true, rotate: 0, filter: false, truncate: 100 },
    title: { text: title },
  },
];
const series = (type, mode, label, id) => [
  {
    show: true,
    type,
    mode,
    data: { label, id },
    valueAxis: "ValueAxis-1",
    drawLinesBetweenPoints: true,
    lineWidth: 2,
    showCircles: true,
  },
];
const pieParams = {
  type: "pie",
  addTooltip: true,
  addLegend: true,
  legendPosition: "right",
  isDonut: true,
  labels: { show: false, values: true, last_level: true, truncate: 100 },
};
const tableParams = {
  perPage: 10,
  showPartialRows: false,
  showMetricsAtAllLevels: false,
  showTotal: false,
  showToolbar: false,
  totalFunc: "sum",
  percentageCol: "",
  autoFitRowToContent: false,
};

// ---- the four numbers on top ----
visualization("emergency-total-requests", "Requests", "metric", [count()], metricParams(), "status:*");
visualization(
  "emergency-client-errors",
  "Client errors (4xx)",
  "metric",
  [count()],
  metricParams(),
  "status >= 400 and status < 500",
);
visualization("emergency-server-errors", "Server errors (5xx)", "metric", [count()], metricParams(), "status >= 500");
visualization(
  "emergency-avg-response",
  "Average response time (ms)",
  "metric",
  [metricOf("1", "avg", "durationMs")],
  metricParams(),
  "status:*",
);

// ---- charts ----
visualization(
  "emergency-requests-over-time",
  "Requests over time, by level",
  "histogram",
  [count(), overTime("2"), terms("3", "level.keyword", "group", { size: 5 })],
  { type: "histogram", ...axes, valueAxes: valueAxes("Requests"), seriesParams: series("histogram", "stacked", "Count", "1") },
  "level:*",
);
visualization(
  "emergency-status-codes",
  "Responses by status code",
  "pie",
  [count(), terms("2", "status", "segment")],
  pieParams,
  "status:*",
);
visualization(
  "emergency-per-service",
  "Requests per service",
  "pie",
  [count(), terms("2", "service.keyword", "segment")],
  pieParams,
  "status:*",
);
visualization(
  "emergency-latency",
  "Average response time by service (ms)",
  "line",
  [metricOf("1", "avg", "durationMs"), overTime("2"), terms("3", "service.keyword", "group", { size: 5 })],
  { type: "line", ...axes, valueAxes: valueAxes("Milliseconds"), seriesParams: series("line", "normal", "Average durationMs", "1") },
  "status:*",
);
visualization(
  "emergency-slowest-endpoints",
  "Slowest endpoints",
  "table",
  [
    count(),
    metricOf("3", "avg", "durationMs"),
    metricOf("4", "max", "durationMs"),
    terms("2", "route.keyword", "bucket", { orderBy: "3" }),
  ],
  tableParams,
  "status:*",
);
visualization(
  "emergency-top-errors",
  "Most frequent errors",
  "table",
  [count(), terms("2", "errorText.keyword", "bucket"), terms("3", "status", "bucket", { size: 3 })],
  tableParams,
  "status >= 400",
);

// ---- the log lines themselves ----
objects.push({
  id: "emergency-application-logs",
  type: "search",
  attributes: {
    title: "Application logs",
    description: "Every log line; click a row to see all its fields.",
    columns: ["service", "level", "method", "route", "status", "durationMs", "errorText", "detail", "message"],
    sort: [["@timestamp", "desc"]],
    version: 1,
    kibanaSavedObjectMeta: { searchSourceJSON: searchSource("") },
  },
  references: [indexRef],
});

// ---- the dashboard ----
const panels = [
  ["emergency-total-requests", "visualization", 0, 0, 12, 8],
  ["emergency-client-errors", "visualization", 12, 0, 12, 8],
  ["emergency-server-errors", "visualization", 24, 0, 12, 8],
  ["emergency-avg-response", "visualization", 36, 0, 12, 8],
  ["emergency-requests-over-time", "visualization", 0, 8, 32, 16],
  ["emergency-status-codes", "visualization", 32, 8, 16, 16],
  ["emergency-per-service", "visualization", 0, 24, 16, 16],
  ["emergency-latency", "visualization", 16, 24, 32, 16],
  ["emergency-slowest-endpoints", "visualization", 0, 40, 24, 16],
  ["emergency-top-errors", "visualization", 24, 40, 24, 16],
  ["emergency-application-logs", "search", 0, 56, 48, 20],
];
objects.push({
  id: "emergency-overview",
  type: "dashboard",
  attributes: {
    title: "Emergency Response Matching: application logs",
    description: "Requests, errors and response times of every service, from the logs shipped by Filebeat and Logstash.",
    hits: 0,
    timeRestore: true,
    timeFrom: "now-24h",
    timeTo: "now",
    refreshInterval: { pause: false, value: 30000 },
    optionsJSON: JSON.stringify({ useMargins: true, syncColors: false, syncCursor: true, syncTooltips: false, hidePanelTitles: false }),
    panelsJSON: JSON.stringify(
      panels.map(([, , x, y, w, h], i) => ({
        version: "8.17.0",
        type: panels[i][1],
        gridData: { x, y, w, h, i: String(i) },
        panelIndex: String(i),
        embeddableConfig: {},
        panelRefName: `panel_${i}`,
      })),
    ),
    version: 1,
    kibanaSavedObjectMeta: { searchSourceJSON: JSON.stringify({ query: { query: "", language: "kuery" }, filter: [] }) },
  },
  references: panels.map(([id, type], i) => ref(`panel_${i}`, type, id)),
});

const out = new URL("./dashboard.ndjson", import.meta.url);
writeFileSync(out, objects.map((o) => JSON.stringify(o)).join("\n") + "\n");
console.log(`wrote ${objects.length} saved objects to elk/kibana/dashboard.ndjson`);
