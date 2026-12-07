// Certificate sign-in shared by the homelab apps (homelab-docs app-identity.md). Keep the copies
// identical across apps, like tracing.mjs.
//
// Traefik verifies the household client certificate (mTLS) and its passTLSClientCert middleware
// replaces X-Forwarded-Tls-Client-Cert-Info with the certificate's OU and CN, URL-encoded:
//   Subject%3D%22OU%3Dadmin%2CCN%3Dalice%22        (Subject="OU=admin,CN=alice")
// Personal certificates have OU admin or member and a lowercase CN; device and probe certificates
// have no OU and get no identity. The header is trusted only when IDENTITY_REQUIRED=true, which the
// homelab-app chart sets together with a network policy that lets only Traefik reach the app port.
//
// Outside the cluster (IDENTITY_REQUIRED unset) DEV_IDENTITY=<role>:<name>, e.g. "member:bob",
// stands in for the certificate, and requests may also send the header themselves (tests).

const HEADER = "x-forwarded-tls-client-cert-info";
const SUBJECT = /^Subject="OU=(admin|member),CN=([a-z][a-z0-9-]{0,31})"(?:[;,]|$)/;
const DEV = /^(admin|member):([a-z][a-z0-9-]{0,31})$/;

export const ROLES = Object.freeze(["admin", "member"]);

function parseHeader(value) {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) {
    return null;
  }
  let decoded;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return null;
  }
  const match = decoded.match(SUBJECT);
  return match ? { role: match[1], user: match[2] } : null;
}

// Returns { user, role } for the person behind the request, or null.
export function identityFromRequest(request, env = process.env) {
  const fromHeader = parseHeader(request.headers[HEADER]);
  if (env.IDENTITY_REQUIRED === "true") {
    return fromHeader;
  }
  if (fromHeader) {
    return fromHeader;
  }
  const dev = (env.DEV_IDENTITY ?? "").match(DEV);
  return dev ? { role: dev[1], user: dev[2] } : null;
}

// Comma-separated user names from an environment variable, e.g. WRITERS="alice,bob".
export function userList(value) {
  return new Set((value ?? "").split(",").map((name) => name.trim()).filter(Boolean));
}
