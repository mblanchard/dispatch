# Configuration

Dispatch config is loaded in this order:

1. `DISPATCH_*` environment variables
2. `config.json` in the project root
3. built-in defaults

The server entrypoint loads config from the Dispatch project root (the directory containing `config.json` for this service), not from the target repo you dispatch work against.
Relative paths such as `data_dir: "./data"` are resolved relative to that config location.

## `config.json`

Example:

```json
{
  "port": 3001,
  "max_concurrent_sessions": 5,
  "max_queue_depth": 100,
  "data_dir": "./data",
  "claude_path": "claude",
  "codex_path": "codex",
  "default_timeout_minutes": 60,
  "log_level": "info",
  "shutdown_timeout_seconds": 30,
  "default_repo": "C:/path/to/repo"
}
```

## App Config Keys

- `port` number, default `3001`
- `max_concurrent_sessions` number, default `5`
- `max_queue_depth` number, default `100`
- `data_dir` string, default `./data`
- `claude_path` string, optional
- `codex_path` string, optional
- `default_timeout_minutes` number, default `60`
- `log_level` one of `debug|info|warn|error`, default `info`
- `shutdown_timeout_seconds` number, optional, default `30` in shutdown service
- `default_repo` string, optional

## Dispatch Environment Variables

- `DISPATCH_PORT`
- `DISPATCH_MAX_CONCURRENT_SESSIONS`
- `DISPATCH_MAX_QUEUE_DEPTH`
- `DISPATCH_DATA_DIR`
- `DISPATCH_CLAUDE_PATH`
- `DISPATCH_CODEX_PATH`
- `DISPATCH_DEFAULT_TIMEOUT_MINUTES`
- `DISPATCH_LOG_LEVEL`
- `DISPATCH_DEBUG`
- `DISPATCH_SHUTDOWN_TIMEOUT_SECONDS`
- `DISPATCH_DEFAULT_REPO`
- `DISPATCH_API_TOKEN` for auth middleware

Notes:

- `DISPATCH_DEBUG=1` forces `log_level=debug`.
- `DISPATCH_API_TOKEN` is not read by `ConfigService`; it is consumed directly by auth middleware.

## Logging Environment Variables

- `LOG_LEVEL` used by pino logger factory
- `LOG_FORMAT` values: `json` (default) or `pretty`

`DISPATCH_LOG_LEVEL` config and `LOG_LEVEL` logger env are both supported in code paths. Keep them consistent in deployment.

## Telemetry Environment Variables

Telemetry is optional and disabled by default.

- `OTEL_EXPORTER` values: `none` (default), `console`, `otlp`
- `OTEL_EXPORTER_OTLP_ENDPOINT` default `http://localhost:4318`
- `OTEL_SERVICE_NAME` default `dispatch`
- `OTEL_METRIC_EXPORT_INTERVAL` default `60000`
- `OTEL_DEBUG` set `true` or `1` for OpenTelemetry debug logs

## Validation Rules

Config validation enforces:

- `port` in range `1..65535`
- `max_concurrent_sessions >= 1`
- `max_queue_depth >= 1`
- `default_timeout_minutes >= 1`
- `log_level` must be valid enum value
- `shutdown_timeout_seconds >= 0` if provided

Invalid config fails startup with `ConfigError`.
