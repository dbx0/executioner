# Security Policy

## Reporting a vulnerability

Please report security issues in Executioner itself privately, through GitHub's [private vulnerability reporting](https://github.com/dbx0/executioner/security/advisories/new). Do not open a public issue, pull request or discussion for them.

Include what you can:

- The affected version (for example `v0.0.3`) and platform
- What an attacker can do, and what they need first (a malicious workflow, a crafted tool output, a hostile web page, local access, ...)
- Steps or a proof of concept to reproduce it

You should get a first response within 7 days. Once the issue is confirmed, a fix is released as soon as practical and you are credited in the advisory unless you ask not to be.

## Scope

In scope: the desktop app, the local engine, and how they handle untrusted input such as tool output, imported workflows, target data, agent output and web content. Examples: escaping the engine's bearer-token protection, running commands from imported data, leaking stored secrets, prompt injection that makes agents act outside their scope rules.

Out of scope: vulnerabilities in third-party tools Executioner runs (report those upstream), and findings that need an attacker who already controls your user account.

## What the credential vault does and does not protect

The vault lets agents use a credential without it entering the model's context. The value is typed by the operator into the app, stored encrypted, sent only to the host it is bound to (by the local proxy, or by the built-in browser), and removed from responses and tool results before an agent reads them.

It is not a sandbox. Known limits:

- Agents run as your OS user. A process that deliberately goes looking can read the vault key, the local CA key and the database on disk. Bypassing the vault that way is a finding only if it works without that local access.
- After a login, the session cookie is the agent's to use. The vault protects the credential, not the session.
- Values are removed by exact match on the raw, JSON-escaped, URL-encoded and base64 forms. A target that returns a credential hex-encoded, split or reversed is not caught.
- Commands on SSH or Docker backends do not pass through the local proxy, and neither does a tool that ignores both the proxy environment and its own proxy flag. Those requests go out without the credential.
- Hosts on `localhost` are excluded from the proxy so the engine is never proxied.
- The proxy intercepts TLS only for hosts a credential is bound to, using a CA generated on this machine and trusted only by the terminals Executioner launches. Every other host is tunnelled untouched.

## Supported versions

Only the latest release receives security fixes. Update with the in-app notice or reinstall from the [latest release](https://github.com/dbx0/executioner/releases/latest).
