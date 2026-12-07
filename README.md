# homelab-career-app

A roadmap page with shared, server-side progress and certificate-based roles, for a self-hosted
homelab (`https://career.lab.internal`).

- **The roadmap is not in this repository.** It is one HTML file given by `ROADMAP_FILE` (in the
  homelab, a ConfigMap kept in a private repository). The file is re-read when it changes, so
  editing the roadmap needs no new image. Without `ROADMAP_FILE` the example
  `public/roadmap.example.html` is served; its header comment lists what a roadmap page must keep.
- Ticks are stored on the server (SQLite) and shared by every device. Each item is identified by
  its text (plus an occurrence number), so reordering or editing other items keeps progress;
  changing an item's own text unticks it.
- **Who can do what** comes from the client certificate checked by the reverse proxy (Traefik
  mTLS): its `passTLSClientCert` middleware sends the certificate's OU (role) and CN (user) in
  `X-Forwarded-Tls-Client-Cert-Info`. Role `admin` ticks and unticks, `member` reads.
  `WRITERS=name1,name2` lets named members edit. Certificates without a role only get the page.
  The header is trusted only with `IDENTITY_REQUIRED=true`, which must come with a network policy
  letting only the proxy reach the app port.
- Progress saved in a browser by an older static version of the page can be imported once (panel
  at the bottom, admins only).

## Operations

- `GET /healthz`; Prometheus metrics on `METRICS_PORT` when set, otherwise `/metrics` on the app
  port: `homelab_career_items_checked`, `homelab_career_users{role}`, `homelab_career_db_*`.
- JSON logs (`progress_changed`, `progress_imported` with the user); OpenTelemetry traces through
  `tracing.mjs` when `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is set.
- Data: `DB_PATH` (default `data/career.sqlite`; `/data/career.sqlite` in the image).

## Develop

```bash
npm ci
DEV_IDENTITY=admin:alice npm start      # or member:bob for the read-only view
npm test
```

`DEV_IDENTITY` stands in for the certificate and is ignored when `IDENTITY_REQUIRED=true`.
