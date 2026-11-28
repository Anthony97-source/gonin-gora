#!/usr/bin/env node

import fs from 'fs';

interface K6Metric {
  values: {
    [key: string]: number;
  };
}

interface K6Metrics {
  [key: string]: K6Metric;
}

interface K6Summary {
  metrics: K6Metrics;
}

interface ParsedResult {
  timestamp: string;
  metrics: {
    p95_response_time: number;
    p99_response_time: number;
    avg_response_time: number;
    error_rate: number;
    throughput: number;
    total_requests: number;
    total_errors: number;
    successful_requests: number;
  };
}

const summaryFile = process.argv[2];

if (!summaryFile || !fs.existsSync(summaryFile)) {
  console.error('Usage: parse-k6-results.ts <summary.json>');
  process.exit(1);
}

const summary: K6Summary = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));

const totalRequests = summary.metrics?.['http_reqs']?.values?.['count'] || 0;
const totalErrors = summary.metrics?.['http_req_failed']?.values?.['count'] || 0;
const successfulRequests = Math.max(totalRequests - totalErrors, 0);

const parsed: ParsedResult = {
  timestamp: new Date().toISOString(),
  metrics: {
    p95_response_time: summary.metrics?.['http_req_duration']?.values?.['p(95)'] || 0,
    p99_response_time: summary.metrics?.['http_req_duration']?.values?.['p(99)'] || 0,
    avg_response_time: summary.metrics?.['http_req_duration']?.values?.['avg'] || 0,
    error_rate: (summary.metrics?.['http_req_failed']?.values?.['rate'] || 0) * 100,
    throughput: summary.metrics?.['http_reqs']?.values?.['rate'] || 0,
    total_requests: totalRequests,
    total_errors: totalErrors,
    successful_requests: successfulRequests,
  },
};

process.stdout.write(JSON.stringify(parsed, null, 2) + '\n');

if (successfulRequests === 0) {
  console.error(
    'ERROR: No successful (200) responses recorded. ' +
    'This usually indicates the load tests are hitting wrong or non-existent paths ' +
    '(e.g. missing the /api/v1 prefix). Refusing to produce a valid baseline.'
  );
  process.exit(1);
}
