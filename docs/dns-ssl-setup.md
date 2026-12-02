# DNS + SSL setup

One DNS record and one TLS certificate. No wildcard needed. The examples use
`portal.example.com` on a domain whose DNS is hosted on Cloudflare, and a
Let's Encrypt certificate issued by the hosting panel; any DNS provider and
any ACME client work the same way.

## The record to add

| Field        | Value                                                                   |
| ------------ | ----------------------------------------------------------------------- |
| Type         | **A**                                                                   |
| Name         | **portal** (the DNS provider expands it to `portal.example.com`)        |
| IPv4 address | **`<your-server-ip>`** — the public IP of the server hosting the portal |
| Proxy status | **DNS only** (Cloudflare grey cloud) during setup — see why below       |
| TTL          | **Auto** (or 5 min during setup for faster propagation)                 |

That single A record is all DNS needs. (No `www`, no AAAA required.)

## Why DNS only (grey cloud) for setup

Leave any CDN proxy off so Let's Encrypt can validate the domain (HTTP-01)
and the server can serve TLS directly. If you later want Cloudflare's proxy
(orange cloud) for edge caching or WAF, turn it on AFTER the certificate is
issued **and** set the Cloudflare SSL mode to **Full (strict)** — never
"Flexible" (that causes redirect loops against a server that already
terminates TLS).

## Step by step

### 1. Find the server IP

Take the public IP from your hosting panel (on a Cloudways-style managed
server: **Servers → your server → Server Management → Public IP**) or from
the server itself. The portal must run as its own app on that server — see
[deploy-runbook.md](deploy-runbook.md) §1.

### 2. Add the DNS record

On Cloudflare (example):

1. Dashboard → select your domain's zone.
2. **DNS → Records → Add record**.
3. Set **Type** = A · **Name** = `portal` · **IPv4 address** = the server
   IP · **Proxy status** = **DNS only** · **TTL** = Auto.
4. **Save**.

### 3. Point the domain at the app

Add `portal.example.com` to the app in your hosting panel (on a
Cloudways-style server: **Application → Domain Management**, optionally as
the primary domain), or as the `ServerName` / `server_name` of the vhost.

### 4. Issue the certificate

- Panel: **SSL Certificate → Let's Encrypt** → enter the domain and an admin
  email → **Install**. Managed panels usually renew automatically.
- Self-managed: use certbot (or another ACME client) for the domain and make
  sure renewal is scheduled.
- Validation needs DNS to have propagated first (step 2). If it fails
  immediately, wait a few minutes and retry.

### 5. Verify

```bash
nslookup portal.example.com          # resolves to the server IP
curl -I https://portal.example.com/api/health   # 200 + valid cert once the app is deployed
```

DNS usually propagates in minutes; allow up to an hour in the worst case.

## After this resolves with valid TLS

Continue with the first deploy in [deploy-runbook.md](deploy-runbook.md).
If you turn on the optional AI orchestrator, its MCP callback URL is
`https://portal.example.com/api/mcp` — see
[devjock-orchestrator.md](devjock-orchestrator.md).
