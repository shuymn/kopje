# Observability

Kopje emits structured JSON log events (`console.log` / `console.warn` / `console.error` via `src/platform/log.ts`) to
Cloudflare Workers Logs and enables sampled Workers Traces.

## Default `wrangler.jsonc` configuration

```jsonc
"observability": {
  "enabled": true,
  "redact_query_string": true,
  "logs": { "enabled": true, "invocation_logs": false, "head_sampling_rate": 1 },
  "traces": { "enabled": true, "head_sampling_rate": 0.05 }
}
```

- **`redact_query_string: true`**: prevents OAuth authorization codes (`?code=...`) and tokens in URLs from being
  recorded by platform logs.
- **`logs.invocation_logs: false`**: suppresses noisy per-request invocation logs so your Workers Paid monthly
  observability allowance is reserved for Kopje's structured JSON `event` entries (`kopje.*`).
- **`traces.head_sampling_rate: 0.05`**: samples 5% of traces in production for low-cost latency diagnosis; raise to `1`
  temporarily when debugging a specific federation or client issue.

## Viewing logs

In the Cloudflare dashboard, open **Workers & Pages -> your Worker -> Observability**, or stream live logs locally from
your instance repository with:

```sh
npx wrangler tail
```

Every server log line is a JSON object carrying an `"event"` key (such as `"kopje.worker.error"` or
`"kopje.queue.unknown"`). Secrets, access tokens, cookies, and private keys are never logged.
