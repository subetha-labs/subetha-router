# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately by email to **contact@subethalabs.com**, with
`[security]` at the start of the subject line. Do not open a public issue or pull request for
anything that could put funds, keys or credentials at risk.

A useful report says what an attacker gains, under which configuration, and how to reproduce
it. Please do not include real secrets (private keys, passphrases, API tokens) in the report.

We aim to acknowledge a report within 7 days. This is a small project: no response time is
guaranteed, and there is no bug bounty.

## Scope

In scope:

- The code in this repository: the Router (`src/`), the payer (`packages/payer`, published to
  npm as `@subetha/payer`) and the tools and deployment files kept here.
- The hosted Router at `router.subethalabs.com`, which is a testnet deployment.

Of particular interest:

- A purchase that moves funds without the human approval the payer is meant to require.
- A payment that goes to a recipient, for an amount or on a network other than the one shown in
  the quote subject.
- A private key or wallet passphrase disclosed outside the payer, or an authentication token or
  payment credential exposed to an unintended recipient, log, error message or tool result.
- A paid response delivered to someone other than the payer, or a way to obtain a paid response
  without paying.
- A duplicate payment caused by a retry, a restart or a replayed request.
- Server-side request forgery (SSRF) or a bypass of the destination restrictions.
- Unauthorized access to another payer's orders, status or saved results.
- Forged payment evidence, incorrect binding between the two payment legs, or a bypass of
  spending limits that causes unauthorized Router spending.

Out of scope:

- Vulnerabilities solely in third-party protocols or services (x402, MPP, providers,
  facilitators, wallets, chains), rather than in this repository's integration with them.
  Please report those to their maintainers; integration vulnerabilities remain in scope here.
- The accuracy of, or opinions in, a provider's response. Vulnerabilities in how the Router or
  the payer handles untrusted responses remain in scope.
- Denial of service against the hosted testnet Router, and automated scanning of it.
- Findings that need a compromised local machine or a user who shares their passphrase.

## Testing

Use testnet funds and your own wallets. Do not test against other people's orders or payments,
and do not try to degrade the hosted Router for other users.

## Supported versions

Security maintenance targets `main` and the latest release of `@subetha/payer`. Payer fixes are
distributed in new releases; older releases do not receive backports. No fix or release
timeline is guaranteed.
