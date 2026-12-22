# Security

## Report a problem

Do not open a public issue for a security problem.

Use GitHub's private vulnerability reporting: open the **Security** tab of this repository, then
**Report a vulnerability**. Tell us the version, the steps to show the problem, and what an attacker can do.

You get an answer within 7 days. We fix confirmed problems in a new release, and we credit you if you want.

## Supported versions

Only the newest release gets security fixes.

## What the server protects

- Device and agent tokens are stored only as SHA-256 hashes.
- Each agent token has scopes. Agent routes can be limited to local requests (`UPLINK_AGENT_ROUTES_LOCAL_ONLY`).
- The APNs key file must be mode 0600. It never reaches the database, a log line or an error text.
- Logs never hold tokens, coordinates, SSIDs, file contents or alert text.

The README section "Privacy and retention" has the full rules.
