# Authentication incident runbook

## Triage

1. Record the alert time, affected endpoint, correlation IDs, and the observed response codes. Do not record passwords, access tokens, refresh tokens, or request bodies.
2. Check whether login failures are concentrated by source IP or broadly distributed. Treat client IP attribution cautiously when traffic passes through proxies; the application must only trust proxy headers when deployment configuration is controlled.
3. The login route currently applies a process-local limit of five attempts per IP per 15-minute window. A `429` response includes `Retry-After`. A `503 RATE_LIMIT_UNAVAILABLE` means the local limiter could not safely identify or track the caller; escalate as a service protection failure.
4. Preserve relevant application and edge logs through approved logging controls. Avoid copying sensitive authentication material into tickets.

## Containment and recovery

1. Escalate suspected credential stuffing or account compromise to the security/on-call owner. Apply edge/WAF controls through the normal change process if the event spans instances or addresses.
2. If account compromise is confirmed, follow the established credential/session revocation procedure and notify affected account owners as required by policy.
3. Restore service only after the traffic pattern is understood and protective controls are healthy. Do not raise or disable the rate limit as a first response.
4. Document impact, time range, evidence sources, actions, and follow-up work. The current limiter is in-memory and resets on restart; it is not a distributed control and is not a substitute for edge protection.

## Safe exercise

Run `scripts/simulate-auth-incident.ps1` to produce a file-only synthetic timeline. It does not contact services or databases. Use the resulting event sequence to rehearse triage and documentation; do not treat it as an alert delivery test.
