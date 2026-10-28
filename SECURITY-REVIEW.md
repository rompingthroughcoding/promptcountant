# Promptcountant Security Review

**Reviewed:** 2026-10-28
**Extension:** `smaglio81.promptcountant`
**Reviewed release:** `0.2.0`
**Source tag checkout:** [`v0.2.0`](https://github.com/smaglio81/promptcountant/tree/v0.2.0), commit `a1e9de886e6dcb693f805be337ac23d790a5230c`

## Summary

The static review found one **MEDIUM** supply-chain weakness in the Marketplace publishing workflow. It did not find evidence that the extension sends Copilot prompts or chat contents to the publisher. It does make an outbound request to GitHub for public model-pricing data, and it reads Copilot session files across VS Code workspaces and stores message text in its local database.

This is a static review, not a guarantee of safety. The extension was not installed or executed, and no runtime network capture was performed.

## Findings

| Severity | Location | Finding | Confidence |
|---|---|---|---:|
| MEDIUM | [`.github/workflows/publish.yml`](.github/workflows/publish.yml#L74-L76) | The release workflow invokes `HaaLeo/publish-vscode-extension@v2` using a mutable tag and supplies it the Marketplace publishing secret. If the action or tag is compromised or retargeted, code in the publishing job could access the token and publish a malicious release. This is a release-pipeline exposure, not evidence that release `0.2.0` is compromised. Pin the action to a reviewed immutable commit SHA. | 9/10 |

No confirmed exploitable vulnerability in the reviewed extension runtime was established. This does not mean that all dependencies, runtime behaviors, or future releases are vulnerability-free.

## Network behavior

The reviewed code fetches the public Copilot model-pricing YAML from:

`https://raw.githubusercontent.com/github/docs/main/data/tables/copilot/models-and-pricing.yml`

See [`src/pricing/PricingService.ts`](src/pricing/PricingService.ts#L6-L8) and the request at [line 97](src/pricing/PricingService.ts#L97). The request uses HTTPS, has no application-supplied request body or authentication token, and is guarded by a 24-hour cache and a timeout. It does not include prompt text, workspace names, or session data in the request. The remote service still receives ordinary connection metadata such as the requester’s public IP address. A bundled price fallback is used if fetching fails.

The code review identified no other first-party network implementation. A static search cannot prove the absence of all runtime network activity; no packet capture or dynamic instrumentation was performed.

## Local data access and storage

- The extension activates after VS Code startup ([`package.json`](package.json#L22-L23)).
- It discovers Copilot chat workspaces in the current VS Code instance and existing sibling stable/Insiders installations. See [`src/utils/pathUtils.ts`](src/utils/pathUtils.ts#L89-L119).
- It reads Copilot chat-session files and associated debug telemetry when available. See [`src/providers/copilot/chatSessionsParser.ts`](src/providers/copilot/chatSessionsParser.ts#L394-L402).
- It creates `promptcountant.db` under VS Code’s extension global-storage directory ([`src/extension.ts`](src/extension.ts#L23-L33)). The schema includes workspace paths, session metadata, token/cost data, and a `message_text` column ([`src/storage/schema.ts`](src/storage/schema.ts#L4-L33)).

This is a meaningful privacy and trust consideration: another installed extension can read and persist potentially confidential Copilot conversation content locally. The review found no evidence that the content is uploaded by this extension.

## Dependencies and injection review

The package inspection reported runtime dependencies `js-yaml` 4.1.1, `sql.js` 1.14.1, and `argparse` 2.0.1. The inspected SQL inputs use bound parameters; rendered message previews are HTML-escaped. No exploitable injection path was established. The dependency review was not a comprehensive audit of every development or transitive dependency, and advisory status may change.

## Artifact and source limitations

The Marketplace VSIX downloaded for this follow-up has SHA-256:

`278f85ed32bed811f47628d60d5af967f854bdeba5cf0e361d7938a4b8e3c262`

The release tag `v0.2.0` resolves to `a1e9de886e6dcb693f805be337ac23d790a5230c`. The separate branch also named `v0.2.0` resolves to `3780bfe542417a1c8fc62e1acb97b3d65b23b8ce`; an earlier shallow checkout followed that branch rather than the release tag, creating the apparent source-commit discrepancy.

I checked out the exact release tag, installed its locked dependencies with `npm ci --ignore-scripts`, and built with Node.js 24.22.1, TypeScript 5.9.3, and `@vscode/vsce` 3.9.1. All **18 of 18** compiled first-party JavaScript files match the published VSIX after normalizing CRLF/LF line endings; 11 match byte-for-byte and the other 7 differ only in line endings. All **18 of 18** source maps match byte-for-byte.

I also rebuilt the VSIX and compared every archive entry with the Marketplace VSIX: both contain **115 files**, with no missing or extra entries. **102 files are byte-identical**; the other 13 become identical after normalizing CRLF/LF line endings. This includes the packaged dependencies, manifest, and resources. The manifest and bundled pricing fallback also match the release-tag source semantically as JSON.

**Conclusion:** The release-tag source corresponds to the complete published VSIX payload with high confidence. The archive containers themselves are not byte-identical; this comparison establishes file-content correspondence rather than a byte-for-byte reproducible VSIX archive.

The extension was not installed or run. For the source-to-package comparison only, build dependencies were installed with lifecycle scripts disabled, then the source was compiled and packaged. The user-provided vscan.dev analysis was not consulted for this review.
